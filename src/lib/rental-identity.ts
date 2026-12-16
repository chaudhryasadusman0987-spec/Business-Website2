import type Stripe from "stripe"
import { setIdentityResult, type IdentityChecks, type RentalAgreement } from "@/lib/db"
import { compareNames } from "@/lib/rental-name-check"
import { brisbaneToday, normaliseLicence } from "@/lib/rental-validation"

// Step 2 + 3 of the card / BECS booking: Stripe Identity reads the driving
// licence (with a live selfie), then the name, date of birth, licence number
// and expiry it read are compared with what the renter typed in Step 1.
// Nothing Stripe read is stored — only the session id, its status and which
// checks passed.

/** Sensitive document fields must be expanded explicitly (secret key, ≤48h after verification). */
const EXPAND = [
  "last_verification_report",
  "last_verification_report.document.number",
  "last_verification_report.document.dob",
  "last_verification_report.document.expiration_date",
]

const ymd = (d: { year?: number | null; month?: number | null; day?: number | null } | null | undefined) =>
  d?.year && d.month && d.day
    ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`
    : null

export function identityPassed(status: string | null | undefined): boolean {
  return status === "verified" || status === "manual_approved"
}

export function createIdentitySession(stripe: Stripe, r: RentalAgreement) {
  return stripe.identity.verificationSessions.create({
    type: "document",
    options: {
      document: {
        allowed_types: ["driving_license"],
        require_matching_selfie: true,
        require_live_capture: true,
      },
    },
    provided_details: { email: r.customerEmail },
    metadata: { rentalId: r.id },
  })
}

export interface IdentityOutcome {
  status: string
  checks: IdentityChecks | null
  /** Plain-English reason the booking is blocked, if it is. */
  message: string | null
}

/**
 * Reads the session from Stripe and records the outcome. Safe to call any
 * number of times (status polling from the browser and the webhook both do).
 */
export async function evaluateIdentity(stripe: Stripe, r: RentalAgreement): Promise<IdentityOutcome> {
  if (r.identityStatus === "manual_approved") return { status: "manual_approved", checks: r.identityChecks, message: null }
  if (!r.identitySessionId) return { status: "none", checks: null, message: null }
  const session = await stripe.identity.verificationSessions.retrieve(r.identitySessionId, { expand: EXPAND })

  if (session.status !== "verified") {
    const status = session.status // requires_input | processing | canceled
    const reason =
      status === "requires_input" && session.last_error
        ? session.last_error.reason || "We couldn't verify your licence."
        : null
    await setIdentityResult(r.id, session.id, status, null)
    return {
      status,
      checks: null,
      message: reason ? `${reason} Please try again with your physical driving licence.` : null,
    }
  }

  const report =
    session.last_verification_report && typeof session.last_verification_report !== "string"
      ? session.last_verification_report
      : null
  const doc = report?.document
  // Stripe only releases the licence fields for 48 hours after the scan.
  if (!doc?.number && !doc?.dob && !doc?.expiration_date) {
    await setIdentityResult(r.id, session.id, "rescan", null)
    return { status: "rescan", checks: null, message: "Please verify your licence again — the earlier scan can no longer be re-checked." }
  }
  const readName = [doc?.first_name, doc?.last_name].filter(Boolean).join(" ")
  const readExpiry = ymd(doc?.expiration_date)
  const checks: IdentityChecks = {
    name: compareNames(r.customerName, readName) === "match",
    dob: !!r.dob && ymd(doc?.dob) === r.dob,
    number: !!doc?.number && !!r.licenceNumber && normaliseLicence(doc.number) === normaliseLicence(r.licenceNumber),
    expiry: !!readExpiry && readExpiry === r.licenceExpiry,
    notExpired: !!readExpiry && readExpiry >= brisbaneToday(),
  }
  const failed = [
    !checks.name && "your name",
    !checks.dob && "your date of birth",
    !checks.number && "your licence number",
    !checks.expiry && "your licence expiry date",
  ].filter(Boolean) as string[]
  const pass = failed.length === 0 && checks.notExpired
  await setIdentityResult(r.id, session.id, pass ? "verified" : "mismatch", checks)

  let message: string | null = null
  if (!checks.notExpired) {
    message = "Your driving licence has expired, so we can't rent you a car. Please call us if you have a renewed licence."
  } else if (failed.length) {
    message =
      `The details you entered don't match your licence: ${failed.join(", ")}. ` +
      "Go back to Step 1, correct them exactly as printed on your licence, and we'll re-check — no need to scan again."
  }
  return { status: pass ? "verified" : "mismatch", checks, message }
}
