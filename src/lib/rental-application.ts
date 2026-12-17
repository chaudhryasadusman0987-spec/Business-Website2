import type { RentalAgreement } from "@/lib/db"
import { identityMessage, identityPassed } from "@/lib/rental-identity"
import {
  brisbaneToday,
  validateEmail,
  validateLicenceExpiry,
  validateMobile,
  validateRentalDob,
  validateRentalLicence,
  validateRequired,
  LICENCE_RULES,
} from "@/lib/rental-validation"

// The card / BECS booking, step by step:
//   1 details → 2 licence verification (Stripe Identity) → 3 licence number
//   check → 4 read & sign → 5 bond + payment.
// Progress lives on the pending rental row, so a renter can close the page and
// resume from the same step (the unguessable rental id is the resume key).

export type StepState = "todo" | "done" | "failed" | "waiting"
export interface StepInfo {
  state: StepState
  at: string | null
}
export interface ApplicationSteps {
  details: StepInfo
  identity: StepInfo
  licence: StepInfo
  signed: StepInfo
  paid: StepInfo
}

export function applicationSteps(r: RentalAgreement): ApplicationSteps {
  const idStatus = r.identityStatus
  const identity: StepInfo = identityPassed(idStatus)
    ? { state: "done", at: r.identityCheckedAt }
    : idStatus === "mismatch" || idStatus === "requires_input" || idStatus === "rescan"
      ? { state: "failed", at: r.identityCheckedAt }
      : idStatus === "processing"
        ? { state: "waiting", at: r.identityCheckedAt }
        : { state: "todo", at: null }
  // Step 3: the format/fake-pattern check runs at Step 1; the match with the
  // number Stripe read is decided with Step 2.
  const licence: StepInfo =
    idStatus === "manual_approved"
      ? { state: "done", at: r.identityCheckedAt }
      : r.identityChecks
        ? { state: r.identityChecks.number ? "done" : "failed", at: r.identityCheckedAt }
        : { state: "todo", at: null }
  return {
    details: { state: r.dob ? "done" : "todo", at: r.detailsUpdatedAt ?? r.createdAt },
    identity,
    licence,
    signed: r.termsAcceptedAt && r.agreementHash ? { state: "done", at: r.termsAcceptedAt } : { state: "todo", at: null },
    paid:
      r.status === "active"
        ? { state: "done", at: r.startDate }
        : r.status === "payment_processing"
          ? { state: "waiting", at: null }
          : r.status === "payment_failed"
            ? { state: "failed", at: null }
            : { state: "todo", at: null },
  }
}

export function readyToSign(r: RentalAgreement): boolean {
  return identityPassed(r.identityStatus) && (r.identityStatus === "manual_approved" || !!r.identityChecks?.number)
}

export function readyToPay(r: RentalAgreement): boolean {
  return (
    readyToSign(r) && !!r.termsAcceptedAt && !!r.agreementHash && (r.licenceExpiry ?? "") >= brisbaneToday()
  )
}

/** What the renter's browser gets back: their own details + step status. */
export function applicationView(r: RentalAgreement, scanError: string | null = null) {
  const [firstName, ...rest] = r.customerName.split(" ")
  return {
    rentalId: r.id,
    vehicleId: r.vehicleId,
    status: r.status,
    form: {
      firstName,
      lastName: rest.join(" "),
      email: r.customerEmail,
      phone: r.customerPhone,
      address: r.customerAddress ?? "",
      dob: r.dob ?? "",
      licenceState: r.licenceState ?? "",
      licenceNumber: r.licenceNumber ?? "",
      licenceExpiry: r.licenceExpiry ?? "",
    },
    weeklyRate: r.agreedWeeklyRate,
    steps: applicationSteps(r),
    identityMessage: scanError ?? identityMessage(r),
  }
}

export type DetailsInput = Record<
  "firstName" | "lastName" | "email" | "phone" | "address" | "dob" | "licenceState" | "licenceNumber" | "licenceExpiry",
  string
>

/** Step 1 server-side validation. Returns tidied values or per-field errors. */
export function validateDetails(
  body: Record<string, unknown>,
): { ok: true; value: DetailsInput } | { ok: false; errors: Record<string, string> } {
  const s = (k: string) => String(body[k] ?? "").trim()
  const state = s("licenceState")
  const checks: Record<keyof DetailsInput, ReturnType<typeof validateEmail>> = {
    firstName: validateRequired(s("firstName"), "First name"),
    lastName: validateRequired(s("lastName"), "Last name"),
    email: validateEmail(s("email")),
    phone: validateMobile(s("phone")),
    address: validateRequired(s("address"), "Address", 6),
    dob: validateRentalDob(s("dob")),
    licenceState: LICENCE_RULES.some((r) => r.code === state)
      ? { ok: true, error: "", value: state }
      : { ok: false, error: "Choose the state that issued your licence", value: state },
    licenceNumber: validateRentalLicence(s("licenceNumber"), state),
    licenceExpiry: validateLicenceExpiry(s("licenceExpiry")),
  }
  const errors: Record<string, string> = {}
  const value = {} as DetailsInput
  for (const [k, r] of Object.entries(checks)) {
    if (r.ok) value[k as keyof DetailsInput] = r.value
    else errors[k] = r.error
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value }
}
