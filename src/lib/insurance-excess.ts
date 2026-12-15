// Insurance Access Fee (the per-car excess) — shared by the public site, the
// e-sign page, the admin accident-claim panel and the server. Client-safe: no
// node imports.
//
// The fee is charged to the renter's saved card only after an admin approves
// an accident claim (never automatically) and the renter has been emailed a
// notice. The consent sentence below is what the renter ticks before signing
// the lease; the stored copy is rebuilt server-side from the agreement's own
// amount, never taken from the browser.

import { COMPANY_LEGAL_NAME } from "@/data/site"

/** Used when a car has no excess set (and as the column default). */
export const DEFAULT_INSURANCE_EXCESS = 1250

/** "$1,250.00" — same output in the browser and on the server. */
export function formatExcess(amount: number): string {
  const [whole, cents] = (Number(amount) || 0).toFixed(2).split(".")
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${cents}`
}

/** "$1,250" for headline display (cents dropped when zero). */
export function formatExcessShort(amount: number): string {
  const s = formatExcess(amount)
  return s.endsWith(".00") ? s.slice(0, -3) : s
}

/** The rental-terms clause, shown on the site, in the lease and at checkout. */
export const EXCESS_CHARGE_TERM =
  "If you are at fault in an accident, or don't provide the required third-party " +
  "details, the Insurance Access Fee for this vehicle will be charged to your saved " +
  "card after we notify you."

/** The mandatory consent checkbox on the e-sign page. */
export function excessConsentSentence(amount: number): string {
  return (
    `I authorise ${COMPANY_LEGAL_NAME} to charge the Insurance Access Fee of ` +
    `${formatExcess(amount)} to my saved card if I am at fault in an accident, or if ` +
    `I don't provide the third-party details required under the rental terms.`
  )
}

/* ── Accident claims ── */

export type ClaimStatus =
  | "reported"
  | "under_review"
  | "charge_approved"
  | "charged"
  | "charge_failed"
  | "waived"

export const CLAIM_STATUS_LABEL: Record<ClaimStatus, string> = {
  reported: "Reported",
  under_review: "Under review",
  charge_approved: "Charge approved",
  charged: "Charged",
  charge_failed: "Charge failed",
  waived: "Waived",
}

/** A claim in one of these can still be charged or waived. */
export const OPEN_CLAIM_STATUSES: ClaimStatus[] = [
  "reported",
  "under_review",
  "charge_approved",
  "charge_failed",
]

export type AtFault = "yes" | "no" | "unknown"

export function parseAtFault(x: unknown): AtFault {
  return x === "yes" || x === "no" ? x : "unknown"
}

/** Stripe metadata `type` on every excess PaymentIntent and payment link. */
export const EXCESS_PAYMENT_TYPE = "insurance_excess"
