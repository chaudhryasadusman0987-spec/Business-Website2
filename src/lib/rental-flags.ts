// Rental feature flags. Server-side only (never NEXT_PUBLIC_): pages read them
// and pass plain booleans down to the booking modal. Missing / anything other
// than "true" = OFF.

/** Steps 2–4 of the booking: Stripe Identity licence check, licence-number
 *  match and the new read & sign step. OFF = the original booking flow. */
export function verificationEnabled(): boolean {
  return process.env.RENTAL_VERIFICATION_ENABLED === "true"
}

/** Weekly auto-payments (Stripe subscription from the first payment). OFF =
 *  the first payment only saves the card / BECS mandate for later. */
export function weeklyBillingEnabled(): boolean {
  return process.env.RENTAL_WEEKLY_BILLING_ENABLED === "true"
}
