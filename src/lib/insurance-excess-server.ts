import Stripe from "stripe"
import {
  findSignedLease,
  getVehicle,
  markClaimChargeFailed,
  markClaimCharged,
  recordClaimNotice,
  revertClaimApproval,
  setClaimPaymentIntent,
  setClaimPaymentLink,
  type AccidentClaim,
  type AccidentClaimInput,
  type LeaseAgreement,
  type RentalAgreement,
} from "@/lib/db"
import { sendEmail } from "@/lib/mailer"
import { sendRentalEmail } from "@/lib/rental-mail"
import { escapeHtml as esc } from "@/lib/html"
import { RENTAL_STATEMENT_SUFFIX } from "@/lib/stripe-server"
import { SITE_DOMAIN, SITE_EMAIL, SITE_PHONE } from "@/data/site"
import {
  DEFAULT_INSURANCE_EXCESS,
  EXCESS_CHARGE_TERM,
  EXCESS_PAYMENT_TYPE,
  formatExcess,
  parseAtFault,
  type ClaimStatus,
} from "@/lib/insurance-excess"

// Server-only side of the Insurance Access Fee: which card to charge, the
// notice email, the off-session charge and the payment-link fallback.

/** Shared by create and edit: trims and bounds what the admin form sends. */
export function parseClaimFields(body: Record<string, unknown>): Omit<AccidentClaimInput, "rentalId"> | string {
  const str = (k: string, max = 4000) => String(body[k] ?? "").trim().slice(0, max)
  const when = new Date(str("occurredAt", 40))
  if (Number.isNaN(when.getTime())) return "Enter the date and time of the accident."
  if (when.getTime() > Date.now() + 60 * 60_000) return "The accident date can't be in the future."
  const description = str("description")
  if (!description) return "Describe what happened."
  const photoIds = Array.isArray(body.photoIds)
    ? body.photoIds.map(String).filter((id) => /^file-[\w-]+$/.test(id)).slice(0, 30)
    : []
  return {
    occurredAt: when.toISOString(),
    location: str("location", 300),
    description,
    atFault: parseAtFault(body.atFault),
    thirdPartyDetails: str("thirdPartyDetails"),
    insurerClaimNumber: str("insurerClaimNumber", 100),
    photoIds,
  }
}

/** The fee a lease's consent names: the agreement's own figure, else the car's. */
export async function leaseExcessAmount(lease: LeaseAgreement): Promise<number> {
  if (lease.insuranceAccessFee > 0) return lease.insuranceAccessFee
  const vehicle = lease.vehicleId ? await getVehicle(lease.vehicleId).catch(() => null) : null
  return vehicle?.insuranceExcess ?? DEFAULT_INSURANCE_EXCESS
}

export const TERMS_URL = `${SITE_DOMAIN}/rental-terms#insurance-access-fee`

export interface CardOnFile {
  customerId: string
  paymentMethodId: string
  brand: string | null
  last4: string | null
  /** lease = saved on the e-sign page; rental = the card / BECS checkout card. */
  source: "lease" | "rental"
  consent: { text: string; at: string | null; ip: string | null; amount: number | null } | null
  lease: LeaseAgreement | null
}

/**
 * The card an excess may be charged to. The card saved on the e-sign page
 * comes first — it is the one the renter explicitly authorised for this fee.
 * A card from the online checkout is the fallback, and only counts as
 * consented when the checkout terms they accepted contained the excess clause.
 */
export async function cardOnFileForRental(rental: RentalAgreement): Promise<CardOnFile | null> {
  const lease = await findSignedLease(rental.customerEmail, rental.vehicleRego).catch(() => null)
  if (lease?.stripePaymentMethodId && lease.stripeCustomerId) {
    return {
      customerId: lease.stripeCustomerId,
      paymentMethodId: lease.stripePaymentMethodId,
      brand: lease.cardBrand,
      last4: lease.cardLast4,
      source: "lease",
      consent: lease.excessConsentText
        ? {
            text: lease.excessConsentText,
            at: lease.excessConsentAt,
            ip: lease.excessConsentIp,
            amount: lease.excessConsentAmount,
          }
        : null,
      lease,
    }
  }
  if (rental.paymentMethod === "card" && rental.stripePaymentMethodId && rental.stripeCustomerId) {
    const consented = Boolean(rental.termsText?.includes("Insurance Access Fee"))
    return {
      customerId: rental.stripeCustomerId,
      paymentMethodId: rental.stripePaymentMethodId,
      brand: rental.cardBrand,
      last4: rental.cardLast4,
      source: "rental",
      consent: consented
        ? { text: rental.termsText ?? "", at: rental.termsAcceptedAt, ip: rental.termsIp, amount: null }
        : null,
      lease,
    }
  }
  return null
}

/**
 * The most a claim may charge: the amount in the renter's signed consent, or
 * (without one) the car's current excess.
 */
export async function maxExcessFor(rental: RentalAgreement, card: CardOnFile | null): Promise<number> {
  if (card?.consent?.amount && card.consent.amount > 0) return card.consent.amount
  const vehicle = rental.vehicleId ? await getVehicle(rental.vehicleId).catch(() => null) : null
  return vehicle?.insuranceExcess ?? DEFAULT_INSURANCE_EXCESS
}

const brisbane = (isoStr: string) =>
  new Date(isoStr).toLocaleString("en-AU", {
    timeZone: "Australia/Brisbane",
    dateStyle: "medium",
    timeStyle: "short",
  })

export function defaultChargeReason(claim: AccidentClaim): string {
  return claim.atFault === "yes"
    ? "Our assessment is that you were at fault in this accident."
    : "The third-party details required under the rental terms were not provided."
}

function vehicleText(rental: RentalAgreement) {
  return `${rental.vehicleName} (${rental.vehicleRego})`
}

/**
 * Emails the renter before anything is charged. The plain-text copy is stored
 * on the claim: it is part of the dispute evidence for the charge.
 */
export async function sendExcessNotice(
  claim: AccidentClaim,
  rental: RentalAgreement,
  amount: number,
  reason: string,
  card: CardOnFile,
): Promise<void> {
  const firstName = rental.customerName.split(" ")[0]
  const cardText = [card.brand, card.last4 && `ending ${card.last4}`].filter(Boolean).join(" ") || "on file"
  const subject = `Insurance Access Fee notice — ${rental.vehicleName} (${rental.vehicleRego})`
  const lines: [string, string][] = [
    ["Vehicle", vehicleText(rental)],
    ["Accident date", brisbane(claim.occurredAt) + " (Brisbane)"],
    ["Location", claim.location || "—"],
    ["What happened", claim.description || "—"],
    ...(claim.insurerClaimNumber ? [["Insurer claim number", claim.insurerClaimNumber] as [string, string]] : []),
    ["Amount", `${formatExcess(amount)} AUD`],
    ["Card", cardText],
    ["Reason", reason],
  ]
  const text = [
    `Hi ${firstName},`,
    "",
    `We are writing to let you know that the Insurance Access Fee of ${formatExcess(amount)} for the accident below will be charged to your saved card ${cardText}.`,
    "",
    ...lines.map(([k, v]) => `${k}: ${v}`),
    "",
    `Rental terms: ${EXCESS_CHARGE_TERM}`,
    `Full terms: ${TERMS_URL}`,
    "",
    `Questions? Call us on ${SITE_PHONE}.`,
  ].join("\n")
  const html = `<div style="font-family:Arial;max-width:600px;margin:0 auto">
    <div style="background:#1a1a2e;padding:20px;text-align:center">
      <h1 style="color:white;margin:0;font-size:20px">Insurance Access Fee notice</h1>
      <p style="color:#c5c7ff;margin:4px 0 0">Pak Oz Rentals · Brisbane</p>
    </div>
    <div style="padding:24px">
      <p>Hi ${esc(firstName)},</p>
      <p>We are writing to let you know that the <strong>Insurance Access Fee of
        ${esc(formatExcess(amount))}</strong> for the accident below will be charged to your
        saved card ${esc(cardText)}.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0">
        ${lines
          .map(
            ([k, v]) => `<tr>
              <td style="padding:8px;background:#f8f8f8;font-size:12px;font-weight:bold;color:#666;width:35%;border-bottom:1px solid #eee;vertical-align:top">${esc(k)}</td>
              <td style="padding:8px;font-size:14px;color:#1a1a2e;border-bottom:1px solid #eee;white-space:pre-line">${esc(v)}</td>
            </tr>`,
          )
          .join("")}
      </table>
      <p style="font-size:13px;color:#444">Under your rental terms: <em>${esc(EXCESS_CHARGE_TERM)}</em></p>
      <p style="font-size:13px"><a href="${TERMS_URL}" style="color:#7f85f7">Read the full rental terms</a></p>
      <p style="color:#666;font-size:13px">Questions about this charge? Call us:<br/>
        <strong style="color:#7f85f7;font-size:16px">${SITE_PHONE}</strong></p>
    </div>
  </div>`
  await sendRentalEmail(rental.id, "insurance_excess_notice", rental.customerEmail, subject, html)
  await recordClaimNotice(claim.id, subject, text)
}

export interface ChargeOutcome {
  status: ClaimStatus
  message: string
  paymentLinkUrl?: string | null
}

function excessMetadata(claim: AccidentClaim, rental: RentalAgreement) {
  return {
    rental_id: rental.id,
    claim_id: claim.id,
    type: EXCESS_PAYMENT_TYPE,
    vehicle_rego: rental.vehicleRego,
    customer_name: rental.customerName,
  }
}

/**
 * Charges an already-approved claim off-session. Idempotency key per claim:
 * Stripe returns the first result for any repeat, so a retry can never charge
 * twice. Card errors (declined, authentication_required) fall back to a
 * payment link emailed to the renter.
 */
export async function chargeApprovedClaim(
  stripe: Stripe,
  claim: AccidentClaim,
  rental: RentalAgreement,
  card: CardOnFile,
  amount: number,
  previousStatus: ClaimStatus,
): Promise<ChargeOutcome> {
  let pi: Stripe.PaymentIntent
  try {
    pi = await stripe.paymentIntents.create(
      {
        amount: Math.round(amount * 100),
        currency: "aud",
        customer: card.customerId,
        payment_method: card.paymentMethodId,
        payment_method_types: ["card"],
        off_session: true,
        confirm: true,
        receipt_email: rental.customerEmail,
        statement_descriptor_suffix: RENTAL_STATEMENT_SUFFIX,
        description: `Insurance Access Fee — accident ${claim.occurredAt.slice(0, 10)} — ${vehicleText(rental)}`,
        metadata: excessMetadata(claim, rental),
      },
      { idempotencyKey: `insurance-excess-${claim.id}` },
    )
  } catch (err) {
    const e = err as Stripe.errors.StripeError
    if (e?.type === "StripeCardError") {
      const piId = (e.raw as { payment_intent?: { id?: string } } | undefined)?.payment_intent?.id ?? null
      const reason =
        e.code === "authentication_required"
          ? "The bank asked the cardholder to authenticate this payment (3D Secure)."
          : e.message || "The card was declined."
      return failClaim(stripe, claim, rental, amount, reason, piId)
    }
    // Not a card problem (network, API, config): nothing was charged, or the
    // idempotency key makes a retry return the same charge. Put the claim back
    // so the admin can retry.
    await revertClaimApproval(claim.id, previousStatus)
    throw err
  }

  if (pi.status === "succeeded") {
    await markClaimCharged(claim.id, pi.id, pi.amount_received / 100)
    return { status: "charged", message: `Charged ${formatExcess(amount)} to the card on file.` }
  }
  if (pi.status === "processing") {
    await setClaimPaymentIntent(claim.id, pi.id)
    return { status: "charge_approved", message: "Payment is processing — the claim updates when Stripe confirms it." }
  }
  // requires_action / requires_payment_method: the renter must complete it.
  const reason =
    pi.status === "requires_action"
      ? "The bank asked the cardholder to authenticate this payment (3D Secure)."
      : pi.last_payment_error?.message || "The card was declined."
  return failClaim(stripe, claim, rental, amount, reason, pi.id)
}

/**
 * charge_failed, then a one-use Stripe payment link for the same amount,
 * emailed to the renter. Also used by the webhook for a charge that fails
 * after processing.
 */
export async function failClaim(
  stripe: Stripe,
  claim: AccidentClaim,
  rental: RentalAgreement,
  amount: number,
  reason: string,
  paymentIntentId: string | null,
): Promise<ChargeOutcome> {
  const failed = await markClaimChargeFailed(claim.id, { paymentIntentId, reason })
  if (!failed) {
    return { status: claim.status, message: "Claim was already updated." }
  }
  // The off-session attempt can never complete without the renter; cancel it
  // so it does not sit open in Stripe next to the payment link.
  if (paymentIntentId) {
    await stripe.paymentIntents.cancel(paymentIntentId).catch(() => {})
  }

  let url: string | null = null
  try {
    const price = await stripe.prices.create({
      currency: "aud",
      unit_amount: Math.round(amount * 100),
      product_data: { name: `Insurance Access Fee — ${vehicleText(rental)}` },
    })
    const link = await stripe.paymentLinks.create(
      {
        line_items: [{ price: price.id, quantity: 1 }],
        payment_method_types: ["card"],
        restrictions: { completed_sessions: { limit: 1 } },
        metadata: excessMetadata(claim, rental),
        payment_intent_data: {
          metadata: excessMetadata(claim, rental),
          description: `Insurance Access Fee — accident ${claim.occurredAt.slice(0, 10)} — ${vehicleText(rental)}`,
          statement_descriptor_suffix: RENTAL_STATEMENT_SUFFIX,
        },
      },
      { idempotencyKey: `insurance-excess-link-${claim.id}` },
    )
    url = link.url
    await setClaimPaymentLink(claim.id, link.id, link.url)
  } catch (e) {
    console.error("Excess payment link error:", e)
    return {
      status: "charge_failed",
      message: `Charge failed (${reason}) and the payment link could not be created — send one from Stripe.`,
    }
  }

  const firstName = rental.customerName.split(" ")[0]
  try {
    await sendRentalEmail(
      rental.id,
      "insurance_excess_payment_link",
      rental.customerEmail,
      `Action needed: Insurance Access Fee payment — ${rental.vehicleName}`,
      `<div style="font-family:Arial;max-width:600px;margin:0 auto">
        <div style="background:#1a1a2e;padding:20px;text-align:center">
          <h1 style="color:white;margin:0;font-size:20px">Insurance Access Fee payment</h1>
        </div>
        <div style="padding:24px">
          <p>Hi ${esc(firstName)},</p>
          <p>We tried to charge the Insurance Access Fee of <strong>${esc(formatExcess(amount))}</strong>
            for ${esc(vehicleText(rental))} (see our earlier notice) to your saved card, but it
            did not go through: ${esc(reason)}</p>
          <p>Please pay it securely here:</p>
          <a href="${url}" style="display:inline-block;background:#7f85f7;color:white;padding:14px 28px;border-radius:10px;text-decoration:none;font-weight:bold;margin:8px 0 16px">
            Pay ${esc(formatExcess(amount))}
          </a>
          <p style="font-size:13px"><a href="${TERMS_URL}" style="color:#7f85f7">Rental terms</a></p>
          <p style="color:#666;font-size:13px">Questions? Call us: <strong>${SITE_PHONE}</strong></p>
        </div>
      </div>`,
    )
  } catch (e) {
    console.error("Excess payment link email error:", e)
    return {
      status: "charge_failed",
      message: `Charge failed (${reason}). Payment link created but the email did not send — copy the link below.`,
      paymentLinkUrl: url,
    }
  }

  try {
    await sendEmail(
      SITE_EMAIL,
      `⚠️ Excess charge failed — ${rental.customerName} — payment link sent`,
      `<p>The Insurance Access Fee of ${esc(formatExcess(amount))} for ${esc(vehicleText(rental))}
        (claim ${esc(claim.id)}) could not be charged: ${esc(reason)}</p>
        <p>The renter was emailed a payment link: <a href="${url}">${url}</a></p>`,
    )
  } catch (e) {
    console.error("Admin excess-failed email:", e)
  }

  return {
    status: "charge_failed",
    message: `Charge failed (${reason}). The renter was emailed a payment link.`,
    paymentLinkUrl: url,
  }
}
