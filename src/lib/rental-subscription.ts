import type Stripe from "stripe"
import type { RentalAgreement } from "@/lib/db"
import { RENTAL_STATEMENT_SUFFIX } from "@/lib/stripe-server"

// The one Stripe subscription behind a rental's weekly auto-payments. Created
// from two places — the first payment (rental-checkout) and the admin's "Start
// weekly auto-payments" button (billing route) — and always tagged with
// metadata.rentalId, so a subscription can be found even if our database never
// recorded its id.

export const ITEM_RENT = "rent"
export const ITEM_BOND = "bond_instalment"

/** True for "no such subscription" — deleted, or made with another Stripe key. */
function isMissing(e: unknown): boolean {
  return (e as { code?: string })?.code === "resource_missing"
}

function isEnded(sub: Stripe.Subscription): boolean {
  return sub.status === "canceled" || sub.status === "incomplete_expired"
}

/** The rental's linked subscription, or null if it has none (or Stripe doesn't). */
export async function getLinkedSubscription(
  stripe: Stripe,
  rental: RentalAgreement,
): Promise<Stripe.Subscription | null> {
  if (!rental.stripeSubscriptionId) return null
  try {
    return await stripe.subscriptions.retrieve(rental.stripeSubscriptionId)
  } catch (e) {
    if (isMissing(e)) return null
    throw e
  }
}

/** Every subscription in Stripe that can still charge this rental, linked or not. */
export async function liveSubscriptions(
  stripe: Stripe,
  rental: RentalAgreement,
): Promise<Stripe.Subscription[]> {
  const out = new Map<string, Stripe.Subscription>()
  const linked = await getLinkedSubscription(stripe, rental)
  if (linked && !isEnded(linked)) out.set(linked.id, linked)
  if (rental.stripeCustomerId) {
    try {
      // Cancelled subscriptions are left out by default.
      const list = await stripe.subscriptions.list({ customer: rental.stripeCustomerId, limit: 100 })
      for (const s of list.data) {
        if (s.metadata?.rentalId === rental.id && !isEnded(s)) out.set(s.id, s)
      }
    } catch (e) {
      if (!isMissing(e)) throw e
    }
  }
  return Array.from(out.values())
}

/** Cancels everything that could still charge the rental. Throws if Stripe refuses. */
export async function cancelRentalSubscriptions(stripe: Stripe, rental: RentalAgreement): Promise<number> {
  const subs = await liveSubscriptions(stripe, rental)
  for (const s of subs) await stripe.subscriptions.cancel(s.id)
  return subs.length
}

/** A weekly AUD price for one subscription item (rent or bond instalment). */
export function weeklyPriceParams(
  rental: RentalAgreement,
  kind: typeof ITEM_RENT | typeof ITEM_BOND,
  cents: number,
): Stripe.PriceCreateParams {
  return {
    unit_amount: cents,
    currency: "aud",
    recurring: { interval: "week" },
    metadata: { kind, rentalId: rental.id },
    product_data: {
      name: `${kind === ITEM_BOND ? "Bond instalment" : "Weekly rent"} — ${rental.vehicleName} (${rental.vehicleRego})`,
      statement_descriptor: RENTAL_STATEMENT_SUFFIX,
    },
  }
}

/**
 * Creates the weekly subscription at the rental's own agreed rent. The bond is
 * never part of it. `firstChargeAt` (unix seconds) is a trial end: nothing is
 * charged before it. `key` makes retries return the same subscription.
 */
export async function createWeeklySubscription(
  stripe: Stripe,
  rental: RentalAgreement,
  o: { paymentMethodId: string; firstChargeAt: number; key: string },
): Promise<Stripe.Subscription> {
  const [existing] = await liveSubscriptions(stripe, rental)
  if (existing) return existing
  try {
    const price = await withIdempotencyRetry(() =>
      stripe.prices.create(
        weeklyPriceParams(rental, ITEM_RENT, Math.round(rental.agreedWeeklyRate * 100)),
        { idempotencyKey: `rental-price-${o.key}` },
      ),
    )
    return await withIdempotencyRetry(() =>
      stripe.subscriptions.create(
        {
          customer: rental.stripeCustomerId!,
          items: [{ price: price.id, metadata: { kind: ITEM_RENT } }],
          default_payment_method: o.paymentMethodId,
          trial_end: o.firstChargeAt,
          // A "trial" here only means "already paid up to then" — never cancel
          // for want of a card, the card is on file.
          trial_settings: { end_behavior: { missing_payment_method: "create_invoice" } },
          metadata: {
            rentalId: rental.id,
            vehicleId: rental.vehicleId,
            vehicleName: rental.vehicleName,
            vehicleRego: rental.vehicleRego,
            customerName: rental.customerName,
            customerEmail: rental.customerEmail,
            customerPhone: rental.customerPhone,
          },
        },
        { idempotencyKey: `rental-sub-${o.key}` },
      ),
    )
  } catch (e) {
    // The browser and the webhook can race here. If the other one created it,
    // use that: reporting a failure would leave a subscription charging the
    // renter that /rental-admin doesn't know about.
    const [made] = await liveSubscriptions(stripe, rental).catch(() => [])
    if (made) return made
    throw e
  }
}

/** Retries once when a concurrent request holds the same idempotency key. */
async function withIdempotencyRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    const err = e as { type?: string; statusCode?: number }
    if (err?.statusCode === 409 || err?.type === "StripeIdempotencyError") {
      await new Promise((r) => setTimeout(r, 1500))
      return fn()
    }
    throw e
  }
}
