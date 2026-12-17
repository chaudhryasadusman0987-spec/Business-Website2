import type Stripe from "stripe"
import { setIdentityResult, type IdentityChecks, type RentalAgreement } from "@/lib/db"
import { compareNames } from "@/lib/rental-name-check"
import { brisbaneToday, normaliseLicence } from "@/lib/rental-validation"
import { stripeClient } from "@/lib/stripe-server"

// Step 2 + 3 of the card / BECS booking: Stripe Identity reads the driving
// licence (with a live selfie), then the name, date of birth, licence number
// and expiry it read are compared with what the renter typed in Step 1.
// Nothing Stripe read is stored — only the session id, its status and which
// checks passed.
//
// Stripe releases the licence number, expiry and date of birth ONLY to a
// restricted key (STRIPE_IDENTITY_KEY, rk_...) with "Identity Verification
// Results" and "Recent Detailed Verification Results" set to Read, and only
// for 48 hours after the scan. The normal secret key cannot read them.

const SENSITIVE = [
  "verified_outputs",
  "verified_outputs.dob",
  "last_verification_report",
  "last_verification_report.document.number",
  "last_verification_report.document.expiration_date",
]
const READ_WINDOW_SECONDS = 48 * 60 * 60

/** False = scans could be taken (and paid for) but never checked. */
export function identityConfigured(): boolean {
  return (process.env.STRIPE_IDENTITY_KEY || "").startsWith("rk_")
}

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

/** Why the renter can't continue, in plain English. Null when nothing is wrong. */
export function identityMessage(r: Pick<RentalAgreement, "identityStatus" | "identityChecks">): string | null {
  const c = r.identityChecks
  if (r.identityStatus === "requires_input") {
    return "We couldn't verify your licence. Please try again with your physical driving licence."
  }
  if (r.identityStatus === "rescan") {
    return "Please scan your licence again — the earlier scan is too old to re-check."
  }
  if (r.identityStatus !== "mismatch" || !c) return null
  if (!c.notExpired) {
    return "Your driving licence has expired, so we can't rent you a car. Please call us if you have a renewed licence."
  }
  const failed = [
    !c.name && "your name",
    !c.dob && "your date of birth",
    !c.number && "your licence number",
    !c.expiry && "your licence expiry date",
  ].filter(Boolean)
  return (
    `The details you entered don't match your licence: ${failed.join(", ")}. ` +
    "Go back to your details, correct them exactly as printed on your licence, and we'll re-check — no need to scan again."
  )
}

interface LicenceRead {
  name: string
  dob: string | null
  number: string | null
  expiry: string | null
}

/**
 * Test mode only: Stripe's sample licence never matches a real-looking renter,
 * so RENTAL_IDENTITY_TEST=match | mismatch | expired picks what the scan
 * "read". Ignored for live sessions.
 */
function testRead(session: Stripe.Identity.VerificationSession, r: RentalAgreement): LicenceRead | null {
  const mode = process.env.RENTAL_IDENTITY_TEST
  if (session.livemode !== false || !mode) return null
  const same = { name: r.customerName, dob: r.dob, number: r.licenceNumber, expiry: r.licenceExpiry }
  if (mode === "match") return same
  if (mode === "mismatch") return { ...same, name: "Different Person", number: "TEST0000" }
  if (mode === "expired") return { ...same, expiry: "2020-01-01" }
  return null
}

/** Reads the licence fields with the restricted key. Null = past Stripe's 48 hours. */
async function readLicence(
  session: Stripe.Identity.VerificationSession,
  r: RentalAgreement,
): Promise<LicenceRead | null> {
  if (!identityConfigured()) throw new Error("STRIPE_IDENTITY_KEY (restricted key, rk_...) is not set")
  let full: Stripe.Identity.VerificationSession
  try {
    full = await stripeClient(process.env.STRIPE_IDENTITY_KEY).identity.verificationSessions.retrieve(session.id, {
      expand: SENSITIVE,
    })
  } catch (e) {
    if (Date.now() / 1000 - session.created > READ_WINDOW_SECONDS) return null
    throw e
  }
  const test = testRead(session, r)
  if (test) return test
  const report =
    full.last_verification_report && typeof full.last_verification_report !== "string"
      ? full.last_verification_report
      : null
  const doc = report?.document
  if (!doc?.number && !doc?.expiration_date && !full.verified_outputs?.dob) return null
  return {
    name: [doc?.first_name, doc?.last_name].filter(Boolean).join(" "),
    dob: ymd(full.verified_outputs?.dob),
    number: doc?.number ?? null,
    expiry: ymd(doc?.expiration_date),
  }
}

/**
 * Reads the session from Stripe and records the outcome. Safe to call any
 * number of times (status polling from the browser and the webhook both do).
 * Returns Stripe's own reason when a scan failed, else null; what to tell the
 * renter otherwise comes from identityMessage().
 */
export async function evaluateIdentity(stripe: Stripe, r: RentalAgreement): Promise<string | null> {
  // A pass stands until the renter changes what it was checked against
  // (updateApplicationDetails puts it back to "processing").
  if (!r.identitySessionId || identityPassed(r.identityStatus)) return null
  const session = await stripe.identity.verificationSessions.retrieve(r.identitySessionId)

  if (session.status !== "verified") {
    // Stripe also calls a session nobody has used yet "requires_input".
    const status = session.status === "requires_input" && !session.last_error ? "pending" : session.status
    if (status !== r.identityStatus) await setIdentityResult(r, status, null)
    return status === "requires_input" && session.last_error?.reason
      ? `${session.last_error.reason} Please try again with your physical driving licence.`
      : null
  }

  const read = await readLicence(session, r)
  if (!read) {
    if (r.identityStatus !== "rescan") await setIdentityResult(r, "rescan", null)
    return null
  }
  const checks: IdentityChecks = {
    name: compareNames(r.customerName, read.name) === "match",
    dob: !!r.dob && read.dob === r.dob,
    number: !!read.number && !!r.licenceNumber && normaliseLicence(read.number) === normaliseLicence(r.licenceNumber),
    expiry: !!read.expiry && read.expiry === r.licenceExpiry,
    notExpired: !!read.expiry && read.expiry >= brisbaneToday(),
  }
  const pass = Object.values(checks).every(Boolean)
  await setIdentityResult(r, pass ? "verified" : "mismatch", checks)
  return null
}
