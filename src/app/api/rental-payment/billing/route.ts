import type Stripe from "stripe"
import { NextResponse } from "next/server"
import { stripeClient } from "@/lib/stripe-server"
import {
  getRentalAgreement,
  getRentalInvoices,
  setRentalBilling,
  updateBondPlan,
} from "@/lib/db"
import { ITEM_BOND, ITEM_RENT, syncBondInstalment } from "@/lib/rental-billing"
import { RENTAL_STATEMENT_SUFFIX } from "@/lib/stripe-server"

export const runtime = "nodejs"

// /rental-admin weekly billing controls for one rental. Admin-only (see
// middleware PROTECTED). GET: the subscription's state; POST: { rentalId, action, ... }.

const DAY = 24 * 60 * 60

function view(sub: Stripe.Subscription) {
  const rent = sub.items.data.find((i) => i.metadata?.kind !== ITEM_BOND)
  const bond = sub.items.data.find((i) => i.metadata?.kind === ITEM_BOND)
  return {
    id: sub.id,
    status: sub.status,
    nextChargeAt: rent?.current_period_end ? rent.current_period_end * 1000 : null,
    paused: Boolean(sub.pause_collection),
    pauseResumesAt: sub.pause_collection?.resumes_at ? sub.pause_collection.resumes_at * 1000 : null,
    weeklyRent: (rent?.price.unit_amount ?? 0) / 100,
    weeklyBond: (bond?.price.unit_amount ?? 0) / 100,
  }
}

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("rentalId") || ""
  const rental = id ? await getRentalAgreement(id) : null
  if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
  let subscription = null
  if (rental.stripeSubscriptionId) {
    try {
      subscription = view(await stripeClient().subscriptions.retrieve(rental.stripeSubscriptionId))
    } catch (e) {
      console.error("Billing GET:", e)
    }
  }
  const invoices = await getRentalInvoices(rental.id).catch(() => [])
  return NextResponse.json({ rental, subscription, invoices })
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const rental = body.rentalId ? await getRentalAgreement(String(body.rentalId)) : null
    if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
    const stripe = stripeClient()
    const action = String(body.action || "")

    // Bond plan works even without a subscription (it just records numbers).
    if (action === "bond_plan") {
      const target = Number(body.target)
      const paid = Number(body.paid)
      const instalment = Number(body.instalment || 0)
      if (![target, paid, instalment].every((n) => Number.isFinite(n) && n >= 0)) {
        return NextResponse.json({ error: "Amounts must be $0 or more." }, { status: 400 })
      }
      if (Math.round(instalment * 100) > 0 && Math.round(instalment * 100) < 50) {
        return NextResponse.json({ error: "Instalment must be at least $0.50." }, { status: 400 })
      }
      await updateBondPlan(rental.id, { target, paid, instalment })
      const msg = await syncBondInstalment(stripe, { ...rental, bondTarget: target, bondPaid: paid, bondInstalment: instalment })
      return NextResponse.json({ success: true, message: `Bond plan saved. ${msg}` })
    }

    if (!rental.stripeSubscriptionId) {
      return NextResponse.json({ error: "This rental has no weekly card/direct-debit billing." }, { status: 400 })
    }
    const sid = rental.stripeSubscriptionId
    const sub = await stripe.subscriptions.retrieve(sid)
    if (sub.status === "canceled" && action !== "status") {
      return NextResponse.json({ error: "Weekly billing for this rental is already cancelled." }, { status: 400 })
    }
    const rentItem = sub.items.data.find((i) => i.metadata?.kind !== ITEM_BOND)
    const nextCharge = rentItem?.current_period_end ?? 0

    switch (action) {
      case "change_rent": {
        const rate = Number(body.weeklyRate)
        if (!Number.isFinite(rate) || Math.round(rate * 100) < 50) {
          return NextResponse.json({ error: "Enter a weekly rent of at least $0.50." }, { status: 400 })
        }
        if (!rentItem) return NextResponse.json({ error: "Rent item missing." }, { status: 400 })
        const price = await stripe.prices.create({
          unit_amount: Math.round(rate * 100),
          currency: "aud",
          recurring: { interval: "week" },
          metadata: { kind: ITEM_RENT, rentalId: rental.id },
          product_data: {
            name: `Weekly rent — ${rental.vehicleName} (${rental.vehicleRego})`,
            statement_descriptor: RENTAL_STATEMENT_SUFFIX,
          },
        })
        // No proration: the current week stays at the old rate, the next
        // charge uses the new one.
        await stripe.subscriptionItems.update(rentItem.id, {
          price: price.id,
          metadata: { kind: ITEM_RENT },
          proration_behavior: "none",
        })
        await setRentalBilling(rental.id, { weeklyRate: rate })
        return ok(`Weekly rent is now $${rate.toFixed(2)} from the next charge (${when(nextCharge)}).`)
      }
      case "pause": {
        // Weekly invoices are voided (not owed) while paused.
        await stripe.subscriptions.update(sid, { pause_collection: { behavior: "void" } })
        await setRentalBilling(rental.id, { billingState: "paused" })
        return ok("Weekly charges paused. Nothing is charged until you resume.")
      }
      case "resume": {
        await stripe.subscriptions.update(sid, { pause_collection: "" })
        await setRentalBilling(rental.id, { billingState: "active" })
        return ok(`Weekly charges resumed. Next charge ${when(nextCharge)}.`)
      }
      case "skip_week": {
        if (sub.pause_collection) {
          return NextResponse.json({ error: "Billing is paused — resume it first." }, { status: 400 })
        }
        // Void just the next weekly invoice: collection pauses until a day
        // after the next charge date, then resumes by itself.
        await stripe.subscriptions.update(sid, {
          pause_collection: { behavior: "void", resumes_at: nextCharge + DAY },
        })
        return ok(`The charge on ${when(nextCharge)} will be skipped; billing resumes automatically after it.`)
      }
      case "charge_now": {
        if (sub.pause_collection) {
          return NextResponse.json({ error: "Billing is paused — resume it first." }, { status: 400 })
        }
        // Bills the next week now and moves the weekly billing day to today.
        if (sub.status === "trialing") {
          await stripe.subscriptions.update(sid, { trial_end: "now", proration_behavior: "none" })
        } else {
          await stripe.subscriptions.update(sid, {
            billing_cycle_anchor: "now",
            proration_behavior: "none",
          })
        }
        return ok("Charged a week now. Weekly charges now fall on today's weekday.")
      }
      case "cancel": {
        await stripe.subscriptions.cancel(sid)
        await setRentalBilling(rental.id, { billingState: "cancelled" })
        return ok("Weekly billing cancelled. The rental itself stays open until you record the return.")
      }
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Billing action error:", message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

function ok(message: string) {
  return NextResponse.json({ success: true, message })
}

function when(unix: number): string {
  return unix
    ? new Date(unix * 1000).toLocaleDateString("en-AU", {
        timeZone: "Australia/Brisbane",
        weekday: "long",
        day: "numeric",
        month: "short",
      })
    : "the next billing date"
}
