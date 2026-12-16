// Rental feature flags. Server-side only (never NEXT_PUBLIC_): pages read them
// and pass plain booleans down to the booking modal.

/** Steps 2–4 of the booking: Stripe Identity licence check, licence-number
 *  match and the new read & sign step. Default OFF (only "true" turns it on)
 *  = the original booking flow. */
export function verificationEnabled(): boolean {
  return process.env.RENTAL_VERIFICATION_ENABLED === "true"
}

/** Weekly auto-payments (Stripe subscription from the first payment, first
 *  weekly charge 7 days later), as the original checkout did. Default ON;
 *  RENTAL_WEEKLY_BILLING_ENABLED=false makes the first payment only save the
 *  card / BECS mandate for later. */
export function weeklyBillingEnabled(): boolean {
  return process.env.RENTAL_WEEKLY_BILLING_ENABLED !== "false"
}
