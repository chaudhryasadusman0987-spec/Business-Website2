import type Stripe from "stripe"
import { stripeClient } from "@/lib/stripe-server"

// Read-only Stripe access for the agents. Only list/retrieve calls are made
// from here — nothing in src/lib/agents creates, updates, refunds or cancels.
//
// STRIPE_AGENT_KEY (optional) is a restricted key with read-only permissions;
// when set the agents use it instead of the full secret key, so even a bug
// could not move money. See the README notes in the agents run route.

export type StripeAccess = { stripe: Stripe; note?: undefined } | { stripe: null; note: string }

export function stripeForAgents(): StripeAccess {
  const key = process.env.STRIPE_AGENT_KEY || process.env.STRIPE_SECRET_KEY || ""
  if (!key) return { stripe: null, note: "Stripe is not connected (no API key), so Stripe figures are missing." }
  // A test key only sees test-mode data, which the reports must ignore.
  if (/^(sk|rk)_test_/.test(key)) {
    return { stripe: null, note: "The Stripe key is a test-mode key; test data is ignored, so Stripe figures are missing." }
  }
  return { stripe: stripeClient(key) }
}

/** Test-mode objects, or anything flagged as a test in its metadata. */
export function isTestData(o: { livemode?: boolean; metadata?: Stripe.Metadata | null }): boolean {
  if (o.livemode === false) return true
  const m = o.metadata ?? {}
  return ["test", "isTest", "is_test", "testMode"].some((k) =>
    ["true", "1", "yes"].includes(String(m[k] ?? "").toLowerCase()),
  )
}

const unix = (d: Date) => Math.floor(d.getTime() / 1000)

export async function listCharges(stripe: Stripe, from: Date, to: Date): Promise<Stripe.Charge[]> {
  const out: Stripe.Charge[] = []
  for await (const c of stripe.charges.list({ created: { gte: unix(from), lte: unix(to) }, limit: 100 })) {
    if (!isTestData(c)) out.push(c)
    if (out.length >= 2000) break
  }
  return out
}

export async function listRefunds(stripe: Stripe, from: Date, to: Date): Promise<Stripe.Refund[]> {
  const out: Stripe.Refund[] = []
  for await (const r of stripe.refunds.list({ created: { gte: unix(from), lte: unix(to) }, limit: 100 })) {
    if (!isTestData(r)) out.push(r)
    if (out.length >= 1000) break
  }
  return out
}

/** Disputes still needing attention (not won, lost or closed). */
export async function listOpenDisputes(stripe: Stripe): Promise<Stripe.Dispute[]> {
  const open = new Set(["needs_response", "warning_needs_response", "under_review", "warning_under_review"])
  const out: Stripe.Dispute[] = []
  for await (const d of stripe.disputes.list({ limit: 100 })) {
    if (open.has(d.status) && !isTestData(d)) out.push(d)
    if (out.length >= 500) break
  }
  return out
}

/** Unpaid (open) invoices, e.g. a failed weekly subscription charge. */
export async function listOpenInvoices(stripe: Stripe): Promise<Stripe.Invoice[]> {
  const out: Stripe.Invoice[] = []
  for await (const inv of stripe.invoices.list({ status: "open", limit: 100 })) {
    if (!isTestData(inv)) out.push(inv)
    if (out.length >= 500) break
  }
  return out
}

/** Who a charge belongs to, as best Stripe knows. */
export function chargeCustomer(c: Stripe.Charge): string {
  return (
    c.billing_details?.name ||
    c.metadata?.customerName ||
    c.receipt_email ||
    c.billing_details?.email ||
    (typeof c.customer === "string" ? c.customer : c.customer?.id) ||
    "Unknown"
  )
}

/** "card", "becs" or the raw type. */
export function chargeMethod(c: Stripe.Charge): "card" | "becs" | string {
  const t = c.payment_method_details?.type ?? "unknown"
  return t === "au_becs_debit" ? "becs" : t
}
