// Rental feature flags. Server-side only (never NEXT_PUBLIC_): pages read them
// and pass plain booleans down to the booking modal.

/** Steps 2–4 of the booking: Stripe Identity licence check, licence-number
 *  match and the new read & sign step. Default OFF (only "true" turns it on)
 *  = the original booking flow. */
export function verificationEnabled(): boolean {
  return process.env.RENTAL_VERIFICATION_ENABLED === "true"
}

/** Weekly auto-payments. Gates CREATING a rental's Stripe subscription, both
 *  after the first payment and from the admin's "Start weekly auto-payments"
 *  button. Default OFF (only "true" turns it on): the first payment then just
 *  saves the card / BECS mandate. Subscriptions that already exist keep
 *  charging, sending receipts and obeying the admin controls either way. */
export function autopayEnabled(): boolean {
  return process.env.RENTAL_AUTOPAY_ENABLED === "true"
}
