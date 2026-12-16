import type Stripe from "stripe"
import { sendEmail } from "@/lib/mailer"
import { sendRentalEmail } from "@/lib/rental-mail"
import {
  getRentalAgreement,
  getRentalBySubscription,
  markRentalOverdue,
  recordRentalInvoice,
  type RentalAgreement,
} from "@/lib/db"
import { SITE_EMAIL, SITE_PHONE } from "@/data/site"
import { escapeHtml as esc } from "@/lib/html"
import { RENTAL_STATEMENT_SUFFIX } from "@/lib/stripe-server"
import { adminLink } from "@/lib/rental-checkout"

// Weekly billing for card / BECS rentals. One Stripe subscription per rental:
//   item "rent"            — the rental's agreed weekly rent
//   item "bond_instalment" — optional, until bond paid reaches the target
// Item and price metadata carry `kind` so invoices can be split back into
// rent and bond.

export const ITEM_RENT = "rent"
export const ITEM_BOND = "bond_instalment"

const money = (n: number) => `$${n.toFixed(2)}`

function subId(sub: string | Stripe.Subscription | null | undefined): string | null {
  return !sub ? null : typeof sub === "string" ? sub : sub.id
}

/** The rental an invoice belongs to (subscription metadata, else lookup). */
async function rentalForInvoice(inv: Stripe.Invoice): Promise<RentalAgreement | null> {
  const details = inv.parent?.subscription_details
  const rentalId = details?.metadata?.rentalId
  if (rentalId) {
    const r = await getRentalAgreement(rentalId)
    if (r) return r
  }
  const sid = subId(details?.subscription)
  return sid ? getRentalBySubscription(sid) : null
}

/** Splits an invoice into rent and bond-instalment dollars. */
async function splitInvoice(stripe: Stripe, inv: Stripe.Invoice): Promise<{ rent: number; bond: number }> {
  let bond = 0
  let other = 0
  const lines = inv.lines?.has_more
    ? (await stripe.invoices.listLineItems(inv.id!, { limit: 100 })).data
    : inv.lines?.data ?? []
  const kinds = new Map<string, string>()
  for (const line of lines) {
    const p = line.pricing?.price_details?.price
    const priceId = typeof p === "string" ? p : p?.id
    let kind = typeof p === "object" && p ? p.metadata?.kind : undefined
    if (!kind && priceId) {
      if (!kinds.has(priceId)) {
        const price = await stripe.prices.retrieve(priceId).catch(() => null)
        kinds.set(priceId, price?.metadata?.kind ?? ITEM_RENT)
      }
      kind = kinds.get(priceId)
    }
    if (kind === ITEM_BOND) bond += line.amount
    else other += line.amount
  }
  // Rent is whatever isn't bond (incl. tax/discounts, of which there are none).
  return { rent: other / 100, bond: bond / 100 }
}

/**
 * Makes the subscription's bond-instalment item match the rental's bond plan:
 * none when no instalment is set or the target is reached; otherwise the
 * instalment, capped at what is still owed so the last one never overshoots.
 * Changes apply from the next weekly charge (no proration).
 */
export async function syncBondInstalment(stripe: Stripe, rental: RentalAgreement): Promise<string> {
  if (!rental.stripeSubscriptionId) return "No subscription."
  const sub = await stripe.subscriptions.retrieve(rental.stripeSubscriptionId)
  if (sub.status === "canceled" || sub.status === "incomplete_expired") return "Subscription is cancelled."
  const item = sub.items.data.find((i) => i.metadata?.kind === ITEM_BOND)
  const owed = Math.max(0, (rental.bondTarget ?? 0) - rental.bondPaid)
  const desired = rental.bondInstalment > 0 ? Math.min(rental.bondInstalment, owed) : 0
  const desiredCents = Math.round(desired * 100)

  if (desiredCents === 0) {
    if (!item) return "No bond instalment."
    await stripe.subscriptionItems.del(item.id, { proration_behavior: "none" })
    return owed === 0 ? "Bond target reached — instalment removed." : "Bond instalment removed."
  }
  if (item && item.price.unit_amount === desiredCents) return `Bond instalment ${money(desired)}/week.`

  const price = await stripe.prices.create({
    unit_amount: desiredCents,
    currency: "aud",
    recurring: { interval: "week" },
    metadata: { kind: ITEM_BOND, rentalId: rental.id },
    product_data: {
      name: `Bond instalment — ${rental.vehicleName} (${rental.vehicleRego})`,
      statement_descriptor: RENTAL_STATEMENT_SUFFIX,
    },
  })
  if (item) {
    await stripe.subscriptionItems.update(item.id, { price: price.id, proration_behavior: "none" })
  } else {
    await stripe.subscriptionItems.create({
      subscription: sub.id,
      price: price.id,
      metadata: { kind: ITEM_BOND },
      proration_behavior: "none",
    })
  }
  return `Bond instalment ${money(desired)}/week from the next charge.`
}

function methodLine(rental: RentalAgreement): string {
  if (rental.paymentMethod === "au_becs_debit") {
    return `Direct debit (BECS)${rental.cardLast4 ? ` — account ending ${rental.cardLast4}` : ""}`
  }
  return `${rental.cardBrand ? rental.cardBrand.toUpperCase() : "Card"}${rental.cardLast4 ? ` ending ${rental.cardLast4}` : ""}`
}

function table(rows: [string, string][]): string {
  return `<table style="width:100%;border-collapse:collapse;margin:12px 0">${rows
    .map(
      ([k, v]) => `<tr>
        <td style="padding:8px;background:#f8f8f8;font-size:12px;font-weight:bold;color:#666;width:42%;border-bottom:1px solid #eee">${esc(k)}</td>
        <td style="padding:8px;font-size:14px;color:#1a1a2e;border-bottom:1px solid #eee">${esc(v)}</td>
      </tr>`,
    )
    .join("")}</table>`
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

function bondProgress(r: RentalAgreement): string {
  return r.bondTarget && r.bondTarget > 0
    ? `${money(r.bondPaid)} of ${money(r.bondTarget)}`
    : r.bondPaid > 0
      ? money(r.bondPaid)
      : "No bond"
}

/**
 * invoice.paid — a weekly charge went through. Records it (once), adds the
 * bond instalment to bond_paid, clears "overdue", re-syncs the instalment
 * (removing it when the target is reached) and emails the receipts.
 */
export async function handleInvoicePaid(stripe: Stripe, inv: Stripe.Invoice): Promise<void> {
  if (!inv.id || inv.amount_paid <= 0) return // $0 trial invoice at sign-up
  const rental = await rentalForInvoice(inv)
  if (!rental) return // not a rental subscription
  const { rent, bond } = await splitInvoice(stripe, inv)
  const total = inv.amount_paid / 100
  const fresh = await recordRentalInvoice(rental.id, inv.id, rent, bond, total)
  if (!fresh) return // duplicate delivery

  const updated = (await getRentalAgreement(rental.id)) ?? rental
  let bondNote = ""
  try {
    bondNote = await syncBondInstalment(stripe, updated)
  } catch (e) {
    console.error("Bond instalment sync failed:", rental.id, e)
    bondNote = "⚠️ Could not update the bond instalment — check it in /rental-admin."
  }

  const sid = subId(inv.parent?.subscription_details?.subscription)
  const sub = sid ? await stripe.subscriptions.retrieve(sid).catch(() => null) : null
  const nextAt = sub?.items.data[0]?.current_period_end
  const next = nextAt
    ? new Date(nextAt * 1000).toLocaleDateString("en-AU", {
        timeZone: "Australia/Brisbane",
        weekday: "long",
        day: "numeric",
        month: "long",
      })
    : null
  const paidOn = new Date((inv.status_transitions?.paid_at ?? inv.created) * 1000).toLocaleDateString(
    "en-AU",
    { timeZone: "Australia/Brisbane", day: "numeric", month: "short", year: "numeric" },
  )
  const rows: [string, string][] = [
    ["Car", `${updated.vehicleName} (${updated.vehicleRego})`],
    ["Date", paidOn],
    ["Weekly rent", money(rent)],
    ...(bond > 0 ? ([["Bond instalment", money(bond)]] as [string, string][]) : []),
    ["Total charged", `${money(total)} AUD`],
    ["Bond paid so far", bondProgress(updated)],
    ["Payment method", methodLine(updated)],
    ...(next ? ([["Next weekly charge", next]] as [string, string][]) : []),
  ]
  const first = updated.customerName.split(" ")[0]

  try {
    await sendRentalEmail(
      updated.id,
      "weekly_receipt",
      updated.customerEmail,
      `Receipt — weekly rent ${money(total)} — ${updated.vehicleName}`,
      shell(
        "#0f6e56",
        "Weekly payment received ✅",
        `<p>Hi ${esc(first)},</p>
         <p>Thanks — this week's payment for your rental went through.</p>
         ${table(rows)}
         <p style="font-size:13px;color:#666">Shows on your statement as <strong>${RENTAL_STATEMENT_SUFFIX}</strong>.
           Questions? Call us on <strong>${SITE_PHONE}</strong>.</p>`,
      ),
    )
  } catch (e) {
    console.error("Weekly receipt email:", e)
  }
  try {
    await sendEmail(
      SITE_EMAIL,
      `💰 Weekly payment ${money(total)} — ${updated.vehicleRego} — ${updated.customerName}`,
      shell(
        "#0f6e56",
        "Weekly payment received",
        `<p><strong>${esc(updated.customerName)}</strong> · ${esc(updated.customerPhone)}</p>
         ${table([...rows, ["Stripe invoice", inv.id]])}
         ${bondNote ? `<p style="font-size:13px">${esc(bondNote)}</p>` : ""}
         <p><a href="${adminLink(updated.id)}" style="color:#7f85f7;font-weight:bold">Open this rental in /rental-admin →</a></p>`,
      ),
    )
  } catch (e) {
    console.error("Weekly summary email:", e)
  }
}

/**
 * invoice.payment_failed — marks the rental overdue and, the first time each
 * invoice fails, emails the renter a link to pay it now and emails us. Stripe
 * keeps retrying on its own; a later success clears "overdue" via invoice.paid.
 */
export async function handleInvoiceFailed(stripe: Stripe, inv: Stripe.Invoice): Promise<void> {
  if (!inv.id) return
  const rental = await rentalForInvoice(inv)
  if (!rental || rental.status !== "active") return
  // The hosted invoice page is Stripe's own "pay this invoice" link.
  const url =
    inv.hosted_invoice_url ??
    (await stripe.invoices.retrieve(inv.id).catch(() => null))?.hosted_invoice_url ??
    null
  const firstFailure = await markRentalOverdue(rental.id, inv.id, url, new Date(inv.created * 1000))
  if (!firstFailure) return

  const amount = money(inv.amount_due / 100)
  const reason =
    inv.last_finalization_error?.message ||
    "Your bank declined the payment."
  const label = `${rental.vehicleName} (${rental.vehicleRego})`
  try {
    await sendRentalEmail(
      rental.id,
      "payment_failed",
      rental.customerEmail,
      `Action needed: your weekly payment of ${amount} didn't go through`,
      shell(
        "#c62828",
        "Weekly payment unsuccessful",
        `<p>Hi ${esc(rental.customerName.split(" ")[0])},</p>
         <p>Your weekly payment of <strong>${amount}</strong> for <strong>${esc(label)}</strong>
           didn't go through. ${esc(reason)}</p>
         ${
           url
             ? `<p style="text-align:center;margin:24px 0">
                 <a href="${esc(url)}" style="background:#7f85f7;color:white;padding:14px 28px;border-radius:10px;text-decoration:none;font-weight:bold">Pay ${amount} now</a>
               </p>`
             : ""
         }
         <p style="font-size:13px;color:#666">We'll also retry automatically over the next few days.
           If something's changed, call us on <strong>${SITE_PHONE}</strong>.</p>`,
      ),
    )
  } catch (e) {
    console.error("Overdue renter email:", e)
  }
  try {
    await sendEmail(
      SITE_EMAIL,
      `⚠️ OVERDUE — ${amount} — ${rental.vehicleRego} — ${rental.customerName}`,
      shell(
        "#c62828",
        "Weekly payment failed",
        `${table([
          ["Customer", `${rental.customerName} · ${rental.customerPhone}`],
          ["Car", label],
          ["Amount due", amount],
          ["Reason", reason],
          ["Pay link sent", url ?? "—"],
          ["Stripe invoice", inv.id],
        ])}
         <p>Stripe retries automatically. The rental shows as <strong>overdue</strong> in /rental-admin until it's paid.</p>
         <p><a href="${adminLink(rental.id)}" style="color:#7f85f7;font-weight:bold">Open this rental in /rental-admin →</a></p>`,
      ),
    )
  } catch (e) {
    console.error("Overdue admin email:", e)
  }
}
