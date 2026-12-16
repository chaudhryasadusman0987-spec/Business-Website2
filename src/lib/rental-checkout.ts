import type Stripe from "stripe"
import { sendEmail } from "@/lib/mailer"
import { sendRentalEmail } from "@/lib/rental-mail"
import { appendLead } from "@/lib/leads-store"
import {
  activatePendingRental,
  getRentalAgreement,
  markRentalPaymentFailed,
  markRentalProcessing,
  type RentalAgreement,
} from "@/lib/db"
import { SITE_DOMAIN, SITE_EMAIL, SITE_PHONE } from "@/data/site"
import { escapeHtml as esc } from "@/lib/html"
import { RENTAL_STATEMENT_SUFFIX } from "@/lib/stripe-server"
import { compareNames } from "@/lib/rental-name-check"
import { bondOptionLabel } from "@/lib/rental-bond"
import { weeklyBillingEnabled } from "@/lib/rental-flags"

/** metadata.paymentType on the "first week + bond" PaymentIntent. */
export const RENTAL_INITIAL_PAYMENT = "rental_initial"

const WEEK = 7 * 24 * 60 * 60

/** Cents charged today: first week's rent + the chosen bond. */
export function initialChargeCents(weeklyRate: number, bondAmount: number): number {
  return Math.round((weeklyRate + bondAmount) * 100)
}

export type FinishResult =
  | { state: "active" | "processing" }
  | { state: "failed"; error: string }
  | { state: "invalid"; error: string }

/**
 * Called by the browser right after confirmPayment and by the webhook — in
 * either order, possibly at the same time. Everything it does is idempotent:
 * Stripe objects are created with idempotency keys, and the status updates
 * are conditional, so receipts go out exactly once.
 */
export async function finishRentalPayment(
  stripe: Stripe,
  paymentIntentId: string,
  expectedRentalId?: string,
): Promise<FinishResult> {
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
    expand: ["payment_method", "latest_charge"],
  })
  const rentalId = pi.metadata?.rentalId
  if (!rentalId || (expectedRentalId && rentalId !== expectedRentalId)) {
    return { state: "invalid", error: "Payment does not match this booking." }
  }
  const rental = await getRentalAgreement(rentalId)
  if (!rental || rental.paymentIntentId !== pi.id) {
    return { state: "invalid", error: "Booking not found." }
  }
  const customerId = typeof pi.customer === "string" ? pi.customer : pi.customer?.id
  if (customerId !== rental.stripeCustomerId) {
    return { state: "invalid", error: "Payment does not match this booking." }
  }
  // Server-side amount check: what Stripe charged must be what we priced.
  if (pi.amount !== initialChargeCents(rental.agreedWeeklyRate, rental.bondAmount)) {
    console.error("Rental payment amount mismatch", pi.id, pi.amount, rental.id)
    return { state: "invalid", error: "Payment amount does not match this booking." }
  }

  if (rental.status === "active") return { state: "active" }

  const pm = pi.payment_method as Stripe.PaymentMethod | null
  const isBecs = pm?.type === "au_becs_debit"

  if (pi.status === "processing") {
    if (await markRentalProcessing(rental.id, pm?.type ?? "au_becs_debit", pm?.id ?? null)) {
      await sendBookingEmails(rental, { stage: "processing", pm, isBecs, total: pi.amount / 100 })
    }
    return { state: "processing" }
  }

  if (pi.status !== "succeeded") {
    return {
      state: "failed",
      error: pi.last_payment_error?.message || "The payment was not completed.",
    }
  }

  if (!pm) return { state: "invalid", error: "Payment method missing." }

  // Weekly billing from next week: the first week was paid by this payment,
  // so the subscription's first charge is exactly 7 days after it. Anchored
  // on when the charge was made — not now — so a BECS debit that took days to
  // clear still bills on the weekday the renter agreed to. (Stripe checks
  // trial_end against its own clock, which is a test clock in test runs.)
  const charge = typeof pi.latest_charge === "string" ? null : pi.latest_charge
  const paidAt = charge?.created ?? pi.created
  // Stripe rejects a trial_end in the past (a BECS debit that took over a
  // week to clear) — then the first weekly charge is an hour from now.
  const trialEnd = Math.max(paidAt + WEEK, Math.floor(Date.now() / 1000) + 3600)
  const label = `${rental.vehicleName} (${rental.vehicleRego})`
  const metadata = {
    rentalId: rental.id,
    vehicleId: rental.vehicleId,
    vehicleName: rental.vehicleName,
    vehicleRego: rental.vehicleRego,
    customerName: rental.customerName,
    customerEmail: rental.customerEmail,
    customerPhone: rental.customerPhone,
  }

  // The card (setup_future_usage: off_session) or BECS mandate is now saved
  // on the customer — make it the default for future charges.
  await stripe.customers.update(rental.stripeCustomerId!, {
    invoice_settings: { default_payment_method: pm.id },
  })
  const billing = weeklyBillingEnabled()
  // The renter has paid: a Stripe error setting up next week's billing must
  // never stop the booking from activating. Email us to set it up instead.
  let subscription: Stripe.Subscription | null = null
  if (billing) {
    try {
      subscription = await startWeeklySubscription(rental, pm)
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      console.error("Weekly subscription create failed:", rental.id, reason)
      await sendEmail(
        SITE_EMAIL,
        `⚠️ Weekly billing NOT set up — ${rental.vehicleName} (${rental.vehicleRego}) — ${rental.customerName}`,
        `<p>The first payment succeeded and the booking is active, but Stripe refused to create the weekly subscription.</p>
<p><b>Renter:</b> ${esc(rental.customerName)} · ${esc(rental.customerPhone)} · ${esc(rental.customerEmail)}<br>
<b>Weekly rent:</b> $${rental.agreedWeeklyRate}<br><b>Stripe customer:</b> ${esc(rental.stripeCustomerId ?? "")}<br>
<b>Error:</b> ${esc(reason)}</p>
<p>The card / bank mandate is saved on the customer — set up the weekly charge in Stripe. <a href="${adminLink(rental.id)}">Open in /rental-admin</a></p>`,
      ).catch((err) => console.error("Billing-failure email:", err))
    }
  }
  async function startWeeklySubscription(rental: RentalAgreement, pm: Stripe.PaymentMethod) {
  const price = await withIdempotencyRetry(() =>
    stripe.prices.create(
      {
        unit_amount: Math.round(rental.agreedWeeklyRate * 100),
        currency: "aud",
        recurring: { interval: "week" },
        product_data: {
          name: `Weekly rent — ${label}`,
          statement_descriptor: RENTAL_STATEMENT_SUFFIX,
        },
      },
      { idempotencyKey: `rental-price-${rental.id}` },
    ),
  )
  const subscription = await withIdempotencyRetry(() =>
    stripe.subscriptions.create(
      {
        customer: rental.stripeCustomerId!,
        items: [{ price: price.id, metadata: { kind: "rent" } }],
        default_payment_method: pm.id,
        trial_end: trialEnd,
        // A "trial" here only means "first week already paid" — never cancel
        // for want of a card, the card is on file.
        trial_settings: { end_behavior: { missing_payment_method: "create_invoice" } },
        metadata,
      },
      { idempotencyKey: `rental-sub-${rental.id}` },
    ),
  )
  return subscription
  }

  const threeDs = charge?.payment_method_details?.card?.three_d_secure ?? null
  const cardholderName = pm.billing_details?.name ?? null
  const nameCheck = compareNames(rental.customerName, cardholderName)

  const activated = await activatePendingRental(rental.id, {
    paymentMethod: pm.type,
    stripeSubscriptionId: subscription?.id ?? "",
    stripePaymentMethodId: pm.id,
    threeDsResult: isBecs ? "not_applicable" : threeDs?.result ?? "none",
    threeDsVersion: threeDs?.version ?? null,
    threeDsFlow: threeDs?.authentication_flow ?? null,
    cardholderName,
    nameCheck,
    cardBrand: pm.card?.brand ?? (isBecs ? "becs" : null),
    cardLast4: pm.card?.last4 ?? pm.au_becs_debit?.last4 ?? null,
  })
  if (activated) {
    const fresh = (await getRentalAgreement(rental.id)) ?? rental
    await sendBookingEmails(fresh, {
      stage: "confirmed",
      pm,
      isBecs,
      total: pi.amount / 100,
      nameCheck,
      threeDs: threeDs?.result ?? null,
      subscriptionId: subscription?.id,
      weeklyBilling: !!subscription,
    })
    try {
      await appendLead({
        id: rental.id,
        name: rental.customerName,
        phone: rental.customerPhone,
        email: rental.customerEmail,
        service: "car-rental",
        message: `${label} — $${rental.agreedWeeklyRate}/week rental started`,
        date: new Date().toISOString(),
        status: "Won",
        page: "/services/car-rental",
        source: "quote_form",
      })
    } catch (e) {
      console.error("Lead save error:", e)
    }
  }
  return { state: "active" }
}

/** Plain-English decline reason from a failed PaymentIntent. */
export function declineReason(pi: Stripe.PaymentIntent): string {
  const e = pi.last_payment_error
  if (!e) return "Payment failed"
  const code = e.decline_code || e.code || ""
  const map: Record<string, string> = {
    insufficient_funds: "insufficient funds",
    expired_card: "card expired",
    incorrect_cvc: "incorrect security code (CVC)",
    lost_card: "card reported lost",
    stolen_card: "card reported stolen",
    do_not_honor: "declined by the bank",
    generic_decline: "declined by the bank",
    card_velocity_exceeded: "card limit exceeded",
    payment_intent_authentication_failure: "3D Secure check not completed",
  }
  return map[code] ?? (e.message || code || "Payment failed")
}

/**
 * Emails us about every declined / failed first payment (card or BECS), so we
 * can call the renter. The renter sees the error on screen and can retry.
 */
export async function notifyDeclined(pi: Stripe.PaymentIntent): Promise<void> {
  const rental = pi.metadata?.rentalId ? await getRentalAgreement(pi.metadata.rentalId) : null
  const name = rental?.customerName ?? "Unknown renter"
  const car = rental ? `${rental.vehicleName} (${rental.vehicleRego})` : `${pi.metadata?.vehicleName ?? ""} (${pi.metadata?.vehicleRego ?? ""})`
  const method = pi.last_payment_error?.payment_method?.type === "au_becs_debit" ? "Direct debit (BECS)" : "Card"
  try {
    await sendEmail(
      SITE_EMAIL,
      `❌ Payment declined — ${car} — ${name} — ${declineReason(pi)}`,
      shell(
        "#c62828",
        "Payment declined",
        `${table([
          ["Renter", `${name}${rental ? ` · ${rental.customerPhone} · ${rental.customerEmail}` : ""}`],
          ["Car", car],
          ["Amount", `$${(pi.amount / 100).toFixed(2)} AUD`],
          ["Method", method],
          ["Reason", declineReason(pi)],
          ["Stripe payment", pi.id],
        ])}
        <p>The renter was shown the reason and can retry or switch method on the same screen.</p>
        ${rental ? `<p><a href="${adminLink(rental.id)}">Open in /rental-admin</a></p>` : ""}`,
      ),
    )
  } catch (e) {
    console.error("Decline admin email:", e)
  }
}

/** A BECS first debit that bounced after "processing". Card declines never reach here. */
export async function failRentalPayment(pi: Stripe.PaymentIntent): Promise<void> {
  const rental = pi.metadata?.rentalId ? await getRentalAgreement(pi.metadata.rentalId) : null
  if (!rental || rental.paymentIntentId !== pi.id || rental.status !== "payment_processing") return
  if (!(await markRentalPaymentFailed(rental.id))) return
  const reason = pi.last_payment_error?.message || "The bank rejected the direct debit."
  const label = `${rental.vehicleName} (${rental.vehicleRego})`
  try {
    await sendEmail(
      SITE_EMAIL,
      `❌ DIRECT DEBIT FAILED — ${label} — ${rental.customerName}`,
      `<p>The first direct debit for <strong>${esc(rental.customerName)}</strong>
        (${esc(label)}) failed: ${esc(reason)}.</p>
        <p>No weekly billing was started. Do not hand over the car.</p>
        <p><a href="${adminLink(rental.id)}">Open the booking in /rental-admin</a></p>`,
    )
  } catch (e) {
    console.error("BECS fail admin email:", e)
  }
  try {
    await sendRentalEmail(
      rental.id,
      "payment_failed",
      rental.customerEmail,
      "Your direct debit didn't go through — Pak Oz Rentals",
      shell(
        "#c62828",
        "Direct debit unsuccessful",
        `<p>Hi ${esc(firstName(rental))},</p>
         <p>Your bank couldn't complete the direct debit for <strong>${esc(label)}</strong>
           (${esc(reason)}). Your booking is not confirmed and nothing further will be taken.</p>
         <p>Please call us on <strong>${SITE_PHONE}</strong> to sort it out, or book again by card.</p>`,
      ),
    )
  } catch (e) {
    console.error("BECS fail customer email:", e)
  }
}

export function adminLink(rentalId: string): string {
  return `${SITE_DOMAIN}/rental-admin?tab=active&rental=${encodeURIComponent(rentalId)}`
}

function firstName(r: RentalAgreement) {
  return r.customerName.split(" ")[0]
}

function methodLabel(pm: Stripe.PaymentMethod | null, isBecs: boolean): string {
  if (isBecs) {
    return `Direct debit (BECS)${pm?.au_becs_debit?.last4 ? ` — account ending ${pm.au_becs_debit.last4}` : ""}`
  }
  const brand = pm?.card?.brand ? pm.card.brand.toUpperCase() : "Card"
  return `${brand}${pm?.card?.last4 ? ` ending ${pm.card.last4}` : ""}`
}

function shell(color: string, title: string, body: string): string {
  return `<div style="font-family:Arial;max-width:600px;margin:0 auto">
    <div style="background:${color};padding:20px;text-align:center">
      <h1 style="color:white;margin:0;font-size:20px">${title}</h1>
      <p style="color:#e8f5ef;margin:4px 0 0">Pak Oz Rentals · Brisbane</p>
    </div>
    <div style="padding:24px">${body}</div>
  </div>`
}

function table(rows: [string, string][]): string {
  return `<table style="width:100%;border-collapse:collapse;margin:12px 0">${rows
    .map(
      ([k, v]) => `<tr>
        <td style="padding:8px;background:#f8f8f8;font-size:12px;font-weight:bold;color:#666;width:40%;border-bottom:1px solid #eee">${esc(k)}</td>
        <td style="padding:8px;font-size:14px;color:#1a1a2e;border-bottom:1px solid #eee">${esc(v)}</td>
      </tr>`,
    )
    .join("")}</table>`
}

async function sendBookingEmails(
  rental: RentalAgreement,
  o: {
    stage: "processing" | "confirmed"
    pm: Stripe.PaymentMethod | null
    isBecs: boolean
    total: number
    nameCheck?: string
    threeDs?: string | null
    subscriptionId?: string
    /** Weekly auto-payments started (false = card/BECS only saved for later). */
    weeklyBilling?: boolean
  },
): Promise<void> {
  const money = (n: number) => `$${n.toFixed(2)} AUD`
  const belowRecommended =
    rental.recommendedBond != null && rental.bondAmount < rental.recommendedBond
  const rows: [string, string][] = [
    ["Car", rental.vehicleName],
    ["Rego", rental.vehicleRego],
    ["Weekly rent", `${money(rental.agreedWeeklyRate)} / week`],
    ["Bond", rental.bondAmount > 0 ? `${money(rental.bondAmount)} (refundable)` : "No bond"],
    ["Total today", money(o.total)],
    ["Payment method", methodLabel(o.pm, o.isBecs)],
    ["Status", o.stage === "processing" ? "Direct debit processing (2–3 business days)" : "Paid"],
  ]
  const processing = o.stage === "processing"
  const label = `${rental.vehicleName} (${rental.vehicleRego})`

  // ── To us ──
  try {
    await sendEmail(
      SITE_EMAIL,
      `${processing ? "⏳ DIRECT DEBIT PROCESSING" : "✅ RENTAL PAID"} — ${label} — ${rental.customerName}` +
        (o.nameCheck === "mismatch" ? " — ⚠️ NAME MISMATCH" : ""),
      shell(
        processing ? "#b26a00" : "#0f6e56",
        processing ? "⏳ Direct debit processing" : "✅ Rental paid",
        `${
          o.nameCheck === "mismatch"
            ? `<div style="background:#fdecea;border-left:4px solid #c62828;padding:12px;margin-bottom:12px">
                <strong style="color:#c62828">⚠️ Name mismatch – verify before handover.</strong><br/>
                Licence name: ${esc(rental.customerName)} · Cardholder: ${esc(rental.cardholderName)}</div>`
            : ""
        }
        <p><strong>${esc(rental.customerName)}</strong> · ${esc(rental.customerPhone)} · ${esc(rental.customerEmail)}</p>
        ${table([
          ...rows,
          ["Bond choice", bondOptionLabel(rental.bondOption, rental.bondAmount)],
          ...(belowRecommended
            ? ([["⚠️ Below recommended", `Recommended bond is ${money(rental.recommendedBond!)}`]] as [string, string][])
            : []),
          ...(o.isBecs || processing ? [] : ([["3D Secure", o.threeDs ?? "none"]] as [string, string][])),
        ])}
        <p>${
          processing
            ? "Don't hand over the car until you get the “Rental paid” email for this booking."
            : `Next: call ${esc(rental.customerName)} to arrange pickup. ${
                o.weeklyBilling
                  ? `Weekly billing of ${money(rental.agreedWeeklyRate)} starts in 7 days.`
                  : "Their card / bank account is saved for next week's rent (no automatic weekly charges are set up yet)."
              }`
        }</p>
        <p><a href="${adminLink(rental.id)}" style="color:#7f85f7;font-weight:bold">Open this booking in /rental-admin →</a></p>
        <p style="color:#999;font-size:11px">Rental ${esc(rental.id)}${o.subscriptionId ? ` · Subscription ${esc(o.subscriptionId)}` : ""}</p>`,
      ),
    )
  } catch (e) {
    console.error("Admin booking email:", e)
  }

  // ── To the renter ──
  try {
    await sendRentalEmail(
      rental.id,
      processing ? "payment_processing" : "rental_confirmation",
      rental.customerEmail,
      processing
        ? `Your direct debit is processing — ${rental.vehicleName}`
        : `Payment receipt — your rental of ${rental.vehicleName} is confirmed`,
      shell(
        processing ? "#b26a00" : "#0f6e56",
        processing ? "Direct debit processing ⏳" : "Rental confirmed ✅",
        `<p>Hi ${esc(firstName(rental))},</p>
         <p>${
           processing
             ? `Thanks — your direct debit for <strong>${esc(label)}</strong> has been submitted.
                Bank debits take 2–3 business days to clear. We'll email you again as soon as it's confirmed.`
             : `Your payment for <strong>${esc(label)}</strong> has been received. We'll call you to arrange pickup.`
         }</p>
         ${table(rows)}
         <p style="font-size:13px;color:#666">Your next week's rent of ${money(rental.agreedWeeklyRate)} is due
           7 days after today's payment. Your payment details are saved securely with Stripe for your weekly rent.
           Charges show on your statement as <strong>${RENTAL_STATEMENT_SUFFIX}</strong>.</p>
         ${
           rental.termsText
             ? `<p style="font-size:13px;color:#666;margin-top:16px">What you agreed to${
                 rental.termsAcceptedAt
                   ? ` on ${new Date(rental.termsAcceptedAt).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })} (Brisbane time)`
                   : ""
               }:</p>
               <div style="background:#f8f8f8;border-radius:10px;padding:16px;font-size:12px;color:#333;white-space:pre-line">${esc(rental.termsText)}</div>`
             : ""
         }
         <p style="color:#666;font-size:13px">Questions? Call us:<br/>
           <strong style="color:#7f85f7;font-size:16px">${SITE_PHONE}</strong></p>`,
      ),
    )
  } catch (e) {
    console.error("Customer booking email:", e)
  }
}

/** Retries once when a concurrent request holds the same idempotency key. */
async function withIdempotencyRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    const err = e as { type?: string; statusCode?: number }
    if (err?.statusCode === 409 || err?.type === "StripeIdempotencyError") {
      await new Promise((r) => setTimeout(r, 1500))
      return fn()
    }
    throw e
  }
}
