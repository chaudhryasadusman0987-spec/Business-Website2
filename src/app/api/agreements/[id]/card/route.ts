import Stripe from "stripe"
import { NextResponse } from "next/server"
import {
  findStripeRentalFor,
  getLeaseAgreement,
  saveLeaseCard,
  setLeaseSetupIntent,
} from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"

export const runtime = "nodejs"

// Public (the unguessable agreement id is the credential, as for /sign).
// Saves the renter's card for off-session use before they can e-sign — the
// Insurance Access Fee is charged to it if an accident claim is approved.
// Required for every renter, BECS / PayID / bank-transfer ones included.
//
//   { action: "setup" }                    → SetupIntent client secret (card only)
//   { action: "confirm", setupIntentId }   → verify it succeeded, store the card
//   { action: "use_existing" }             → reuse the card saved at online checkout
export async function POST(req: Request, { params }: { params: { id: string } }) {
  try {
    const lease = await getLeaseAgreement(params.id)
    if (!lease) return NextResponse.json({ error: "Agreement not found" }, { status: 404 })
    if (lease.status === "signed") {
      return NextResponse.json({ error: "This agreement is already signed." }, { status: 409 })
    }
    const { action, setupIntentId } = (await req.json()) as { action?: string; setupIntentId?: string }
    const stripe = stripeClient()
    const linked = await findStripeRentalFor(lease.renterEmail, lease.rego).catch(() => null)

    if (action === "setup") {
      // Reuse a Customer: this agreement's, else the renter's online-checkout one.
      let customerId = lease.stripeCustomerId || linked?.stripeCustomerId || ""
      if (!customerId) {
        const customer = await stripe.customers.create({
          name: lease.renterName,
          email: lease.renterEmail,
          phone: lease.renterPhone || undefined,
          metadata: { leaseAgreementId: lease.id },
        })
        customerId = customer.id
      }
      const setupIntent = await stripe.setupIntents.create({
        customer: customerId,
        payment_method_types: ["card"],
        usage: "off_session",
        // Bank-authenticated card on file: shifts fraud liability to the
        // issuer and authorises the later off-session excess charge.
        payment_method_options: { card: { request_three_d_secure: "any" } },
        metadata: { leaseAgreementId: lease.id, purpose: "insurance_excess_card_on_file" },
      })
      await setLeaseSetupIntent(lease.id, customerId, setupIntent.id)
      return NextResponse.json({ clientSecret: setupIntent.client_secret })
    }

    if (action === "confirm") {
      if (!setupIntentId || setupIntentId !== lease.setupIntentId || !lease.stripeCustomerId) {
        return NextResponse.json({ error: "Card setup mismatch — please try again." }, { status: 400 })
      }
      const si = await stripe.setupIntents.retrieve(setupIntentId, { expand: ["payment_method"] })
      const pm = si.payment_method as Stripe.PaymentMethod | null
      if (si.status !== "succeeded" || si.customer !== lease.stripeCustomerId || !pm || pm.type !== "card") {
        return NextResponse.json({ error: "Your card was not confirmed." }, { status: 400 })
      }
      await saveLeaseCard(lease.id, {
        customerId: lease.stripeCustomerId,
        paymentMethodId: pm.id,
        brand: pm.card?.brand ?? null,
        last4: pm.card?.last4 ?? null,
      })
      return NextResponse.json({ success: true, card: { brand: pm.card?.brand ?? null, last4: pm.card?.last4 ?? null } })
    }

    if (action === "use_existing") {
      if (!linked?.stripeCustomerId || linked.paymentMethod !== "card" || !linked.stripePaymentMethodId) {
        return NextResponse.json({ error: "No saved card found — please add one." }, { status: 400 })
      }
      const pm = await stripe.paymentMethods.retrieve(linked.stripePaymentMethodId)
      if (pm.type !== "card" || pm.customer !== linked.stripeCustomerId) {
        return NextResponse.json({ error: "No saved card found — please add one." }, { status: 400 })
      }
      await saveLeaseCard(lease.id, {
        customerId: linked.stripeCustomerId,
        paymentMethodId: pm.id,
        brand: pm.card?.brand ?? null,
        last4: pm.card?.last4 ?? null,
      })
      return NextResponse.json({ success: true, card: { brand: pm.card?.brand ?? null, last4: pm.card?.last4 ?? null } })
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Agreement card error:", message)
    return NextResponse.json({ error: "Could not save your card. Please try again." }, { status: 500 })
  }
}
