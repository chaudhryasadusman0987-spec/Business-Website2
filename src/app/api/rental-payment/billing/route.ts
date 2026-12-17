import type Stripe from "stripe"
import { NextResponse } from "next/server"
import { stripeClient } from "@/lib/stripe-server"
import {
  getRentalAgreement,
  getRentalAgreements,
  getRentalInvoices,
  linkRentalSubscription,
  setRentalBilling,
  updateBondPlan,
} from "@/lib/db"
import { syncBondInstalment, unpaidInvoices } from "@/lib/rental-billing"
import {
  ITEM_BOND,
  ITEM_RENT,
  cancelRentalSubscriptions,
  createWeeklySubscription,
  getLinkedSubscription,
  liveSubscriptions,
  weeklyPriceParams,
} from "@/lib/rental-subscription"
import { autopayEnabled } from "@/lib/rental-flags"
import type { RentalAgreement } from "@/lib/db"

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
  let stripeError = false
  if (rental.stripeSubscriptionId) {
    try {
      const sub = await getLinkedSubscription(stripeClient(), rental)
      subscription = sub ? view(sub) : null
    } catch (e) {
      console.error("Billing GET:", e)
      stripeError = true
    }
  }
  const invoices = await getRentalInvoices(rental.id).catch(() => [])
  return NextResponse.json({ rental, subscription, stripeError, invoices, autopayEnabled: autopayEnabled() })
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const rental = body.rentalId ? await getRentalAgreement(String(body.rentalId)) : null
    if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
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
      const paidWas = body.paidWas === undefined ? rental.bondPaid : Number(body.paidWas)
      if (!(await updateBondPlan(rental.id, { target, paid, instalment, paidWas }))) {
        return NextResponse.json(
          { error: "A weekly payment has just updated the bond paid. The new figures are shown — check them and save again." },
          { status: 409 },
        )
      }
      if (!rental.stripeSubscriptionId) {
        return ok(
          instalment > 0
            ? "Bond plan saved. The instalment will be charged once weekly auto-payments are started."
            : "Bond plan saved.",
        )
      }
      const msg = await syncBondInstalment(stripeClient(), {
        ...rental,
        bondTarget: target,
        bondPaid: paid,
        bondInstalment: instalment,
      })
      return ok(`Bond plan saved. ${msg}`)
    }

    const stripe = stripeClient()
    if (action === "start") return await startAutopay(stripe, rental, String(body.startDate || ""))

    if (!rental.stripeSubscriptionId) {
      return NextResponse.json({ error: "Weekly auto-payments haven't been started for this rental." }, { status: 400 })
    }
    const sid = rental.stripeSubscriptionId
    const sub = await stripe.subscriptions.retrieve(sid)
    if (sub.status === "canceled") {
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
        const price = await stripe.prices.create(weeklyPriceParams(rental, ITEM_RENT, Math.round(rate * 100)))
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
        // A failed week is retried, not billed a second time.
        const [unpaid] = await unpaidInvoices(stripe, sid)
        if (unpaid) {
          const paid = await stripe.invoices.pay(unpaid.id!, { off_session: true })
          return ok(chargeResult(paid, "the overdue week"))
        }
        if (sub.pause_collection) {
          return NextResponse.json({ error: "Billing is paused — resume it first." }, { status: 400 })
        }
        // Double click, or two admins: the second one saw an older charge date.
        if (body.nextChargeAt && Number(body.nextChargeAt) !== nextCharge * 1000) {
          return NextResponse.json({ error: "This rental was just charged. The new dates are shown." }, { status: 409 })
        }
        // Bills the next week now and moves the weekly billing day to today.
        const charged = await stripe.subscriptions.update(
          sid,
          {
            ...(sub.status === "trialing"
              ? { trial_end: "now" as const }
              : { billing_cycle_anchor: "now" as const }),
            proration_behavior: "none",
            expand: ["latest_invoice"],
          },
          { idempotencyKey: `rental-charge-now-${sid}-${nextCharge}` },
        )
        return ok(
          `${chargeResult(charged.latest_invoice as Stripe.Invoice | null, "one week")} Weekly charges now fall on today's weekday.`,
        )
      }
      case "cancel": {
        await cancelRentalSubscriptions(stripe, rental)
        await setRentalBilling(rental.id, { billingState: "cancelled" })
        return ok("Weekly auto-payments cancelled. The rental itself stays open until you record the return.")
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

/**
 * "Start weekly auto-payments" for a rental whose card / BECS mandate is
 * already saved. Charges the rental's own agreed rent every week from the
 * chosen day (9am Brisbane); nothing is charged before then.
 */
async function startAutopay(stripe: Stripe, rental: RentalAgreement, startDate: string) {
  const fail = (error: string, status = 400) => NextResponse.json({ error }, { status })

  if (!autopayEnabled()) {
    return fail("Weekly auto-payments are switched off. Set RENTAL_AUTOPAY_ENABLED=true to use this.", 403)
  }
  if (rental.status !== "active") return fail("Only an active rental can have weekly auto-payments.")
  if (!rental.stripeCustomerId || !rental.stripePaymentMethodId) {
    return fail("This renter has no saved card or direct debit, so there is nothing to charge.")
  }
  if (Math.round(rental.agreedWeeklyRate * 100) < 50) return fail("This rental has no weekly rent set.")

  // Brisbane has no daylight saving, so +10:00 always holds.
  const firstChargeAt = /^\d{4}-\d{2}-\d{2}$/.test(startDate)
    ? Date.parse(`${startDate}T09:00:00+10:00`) / 1000
    : NaN
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Brisbane" })
  if (!Number.isFinite(firstChargeAt) || startDate <= today) return fail("Pick a first charge date from tomorrow onwards.")
  if (firstChargeAt > Date.now() / 1000 + 90 * DAY) return fail("The first charge must be within 90 days.")

  // The same car can have a checkout rental and a signed-lease rental for the
  // same person. Starting both would charge them twice a week.
  const twin = (await getRentalAgreements("active")).find(
    (r) =>
      r.id !== rental.id &&
      r.vehicleRego === rental.vehicleRego &&
      r.stripeSubscriptionId &&
      r.billingState !== "cancelled",
  )
  if (twin) {
    return fail(`${rental.vehicleRego} already has weekly auto-payments on another active rental (${twin.customerName}).`, 409)
  }

  const previous = rental.stripeSubscriptionId ?? ""
  const [running] = await liveSubscriptions(stripe, rental)
  if (running && running.id === previous) return fail("Weekly auto-payments are already running for this rental.", 409)

  let sub = running
  if (!sub) {
    const pm = await stripe.paymentMethods.retrieve(rental.stripePaymentMethodId)
    const owner = typeof pm.customer === "string" ? pm.customer : pm.customer?.id
    if (owner !== rental.stripeCustomerId || (pm.type !== "card" && pm.type !== "au_becs_debit")) {
      return fail("The saved card or direct debit is no longer usable. The renter needs to save a new one.")
    }
    sub = await createWeeklySubscription(stripe, rental, {
      paymentMethodId: pm.id,
      firstChargeAt,
      key: `${rental.id}-${previous || "new"}-${firstChargeAt}-${Math.round(rental.agreedWeeklyRate * 100)}`,
    })
  }
  if (!(await linkRentalSubscription(rental.id, previous, sub.id))) {
    const now = await getRentalAgreement(rental.id)
    if (now?.stripeSubscriptionId !== sub.id) await stripe.subscriptions.cancel(sub.id)
    return fail("This rental changed while starting. Nothing was charged — refresh and check it.", 409)
  }

  let bondNote = ""
  if (rental.bondInstalment > 0) {
    try {
      bondNote = ` ${await syncBondInstalment(stripe, { ...rental, stripeSubscriptionId: sub.id })}`
    } catch (e) {
      console.error("Bond instalment on start:", rental.id, e)
      bondNote = " ⚠️ The bond instalment could not be added — save the bond plan again."
    }
  }
  const state = view(sub)
  return ok(
    `${running ? "Found this rental's existing Stripe subscription and linked it" : "Weekly auto-payments started"}: ` +
      `$${state.weeklyRent.toFixed(2)} rent, next charge ${when((state.nextChargeAt ?? 0) / 1000)}, then every week.${bondNote}`,
  )
}

function chargeResult(inv: Stripe.Invoice | null, what: string): string {
  if (inv?.status === "paid") return `Charged ${what}: $${(inv.total / 100).toFixed(2)}.`
  return `Payment for ${what} was submitted but isn't confirmed yet (direct debits take 2–3 business days). If it fails, the rental shows as overdue.`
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
