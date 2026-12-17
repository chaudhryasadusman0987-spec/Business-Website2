import { NextResponse } from "next/server"
import {
  attachCheckout,
  createPendingRental,
  getRentalAgreement,
  getRentalsForLinks,
  getVehicle,
  newRentalId,
  purgeAbandonedApplications,
  type RentalAgreement,
} from "@/lib/db"
import { validateEmail } from "@/lib/rental-validation"
import { RENTAL_STATEMENT_SUFFIX, stripeClient } from "@/lib/stripe-server"
import { RENTAL_INITIAL_PAYMENT, closeUnpaidCheckouts, initialChargeCents } from "@/lib/rental-checkout"
import { readyToPay } from "@/lib/rental-application"
import { bondForBooking, priceBooking, rentRangeForRental } from "@/lib/booking-pricing"
import { verificationEnabled } from "@/lib/rental-flags"
import { isBookable } from "@/lib/vehicles"
import { runAfter } from "@/lib/run-after"
import { checkRent, type RentRange } from "@/lib/rental-rent"
import { RENTAL_TERMS_VERSION, billingWeekday } from "@/lib/rental-terms"

export const runtime = "nodejs"

// Payment step of the card / BECS booking. Creates (or reuses) the Stripe
// Customer and one PaymentIntent for today's total: first week's rent + the
// chosen bond. setup_future_usage "off_session" saves the card (or the BECS
// mandate) on the customer, so next week's rent can be charged without asking
// again. No subscription is created here.
//
// Two shapes, by RENTAL_VERIFICATION_ENABLED:
//   off (default) — the original flow: the form details arrive here and the
//     pending rental is created now; licence photos and the typed-name
//     agreement attach to it next.
//   on — { rentalId } of an application that has passed licence
//     verification and been signed (Steps 1–4).
export async function POST(req: Request) {
  try {
    const stripe = stripeClient()
    const body = await req.json()

    let rental: RentalAgreement | null = null
    let customerName: string, customerEmail: string, customerPhone: string
    let vehicleId: string

    if (verificationEnabled()) {
      // No application, no payment: never fall back to the unverified flow.
      rental = body.rentalId ? await getRentalAgreement(String(body.rentalId)) : null
      if (!rental || rental.status !== "pending_payment") {
        return NextResponse.json({ error: "Application not found." }, { status: 404 })
      }
      if (!readyToPay(rental)) {
        return NextResponse.json(
          { error: "Please verify your licence and sign the agreement before paying." },
          { status: 400 },
        )
      }
      ;({ customerName, customerEmail, customerPhone, vehicleId } = rental)
    } else {
      const str = (k: string) => String(body[k] ?? "").trim()
      if (!str("firstName") || !str("lastName") || !validateEmail(str("email")).ok) {
        return NextResponse.json({ error: "Missing name or email." }, { status: 400 })
      }
      customerName = `${str("firstName")} ${str("lastName")}`
      customerEmail = validateEmail(str("email")).value
      customerPhone = str("phone")
      vehicleId = str("vehicleId")
    }

    const vehicle = vehicleId ? await getVehicle(vehicleId) : null
    if (!vehicle) return NextResponse.json({ error: "Vehicle not found" }, { status: 400 })

    // Weekly rate: the signed application's (verification mode), else priced
    // now from the database / approved offer / booking link.
    let weeklyRate: number
    let listedWeeklyRate: number
    let link = null
    let range: RentRange | null
    if (rental) {
      weeklyRate = rental.agreedWeeklyRate
      listedWeeklyRate = rental.listedWeeklyRate
      range = rentRangeForRental(rental, vehicle)
      // The link is read from the saved booking, not the request: leaving the
      // token out must not unlock a bond the admin fixed.
      if (rental.bookingToken) {
        const p = await priceBooking(vehicle, { bookingToken: rental.bookingToken })
        if (!p.ok) return NextResponse.json({ error: p.error }, { status: 409 })
        link = p.link
      }
      // A saved application can be days old — the car may be gone by now.
      if (!link && !isBookable(vehicle)) {
        return NextResponse.json({ error: "Sorry, this car is no longer available. Please call us." }, { status: 409 })
      }
    } else {
      const p = await priceBooking(vehicle, { bookingToken: body.bookingToken, negotiationId: body.negotiationId })
      if (!p.ok) return NextResponse.json({ error: p.error }, { status: 400 })
      weeklyRate = p.weekly
      listedWeeklyRate = p.listed
      link = p.link
      range = p.range
      // Rent the renter already changed, then came back to pick another bond.
      if (range && body.weeklyRent != null) {
        const rent = checkRent(range, body.weeklyRent)
        if (!rent.ok) return NextResponse.json({ error: rent.error }, { status: 400 })
        weeklyRate = rent.amount
      }
    }

    // Bond: card and direct debit follow exactly the same rules.
    const bond = bondForBooking(vehicle, link, body.bondOption, body.bondCustomAmount)
    if (!bond.ok) return NextResponse.json({ error: bond.error }, { status: 400 })
    const bondAmount = bond.amount
    const amountCents = initialChargeCents(weeklyRate, bondAmount)

    // Direct debit is offered once BECS is live on the Stripe account
    // (requesting it otherwise fails the PaymentIntent outright).
    const becsAllowed = process.env.STRIPE_BECS_ENABLED === "true"
    const paymentMethodTypes = becsAllowed ? ["au_becs_debit", "card"] : ["card"]

    // Coming back to change the bond: drop the unpaid PaymentIntent, keep the customer.
    if (rental?.paymentIntentId) {
      const old = await stripe.paymentIntents.retrieve(rental.paymentIntentId)
      if (old.status === "succeeded" || old.status === "processing") {
        return NextResponse.json({ error: "This booking is already paid." }, { status: 409 })
      }
      await stripe.paymentIntents.cancel(old.id).catch(() => {})
    }

    // Same link opened on a second phone, or gone back to change something:
    // close any other unpaid checkout from it.
    if (link) {
      const others = (await getRentalsForLinks([link.token]))
        .filter((r) => r.id !== rental?.id && r.status === "pending_payment" && r.paymentIntentId)
        .map((r) => r.paymentIntentId!)
      if (await closeUnpaidCheckouts(stripe, others)) {
        return NextResponse.json({ error: "This booking is already paid." }, { status: 409 })
      }
    }

    const rentalId = rental?.id ?? newRentalId()
    let customerId = rental?.stripeCustomerId || ""
    if (!customerId) {
      // Test-mode only: each test customer gets its own Stripe test clock.
      // Needs RENTAL_TEST_CLOCKS=true AND a test secret key; never with live keys.
      const testClock =
        process.env.RENTAL_TEST_CLOCKS === "true" &&
        (process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test_")
          ? await stripe.testHelpers.testClocks.create({
              frozen_time: Math.floor(Date.now() / 1000),
              name: `rental ${customerName}`.slice(0, 60),
            })
          : null
      const customer = await stripe.customers.create({
        name: customerName,
        email: customerEmail,
        phone: customerPhone || undefined,
        metadata: { rentalId },
        ...(testClock ? { test_clock: testClock.id } : {}),
      })
      customerId = customer.id
    }

    const label = `${vehicle.name} (${vehicle.rego})`
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: "aud",
      customer: customerId,
      payment_method_types: paymentMethodTypes,
      // Saves the card / BECS mandate on the customer for next week's rent.
      setup_future_usage: "off_session",
      // The bank's 3D Secure check runs here, on-session, while the renter is
      // at the screen — the PaymentElement shows it.
      payment_method_options: { card: { request_three_d_secure: "any" } },
      statement_descriptor_suffix: RENTAL_STATEMENT_SUFFIX,
      receipt_email: customerEmail,
      description: `Pak Oz Rentals — ${label} — first week` + (bondAmount > 0 ? ` + $${bondAmount} bond` : ``),
      metadata: {
        paymentType: RENTAL_INITIAL_PAYMENT,
        rentalId,
        vehicleId: vehicle.id,
        vehicleName: vehicle.name,
        vehicleRego: vehicle.rego,
        weeklyRent: String(weeklyRate),
        bondOption: bond.option,
        bondAmount: String(bondAmount),
        totalCharged: String(amountCents / 100),
        ...(link ? { bookingLink: "yes" } : {}),
      },
    })

    if (rental) {
      const attached = await attachCheckout(rental.id, {
        stripeCustomerId: customerId,
        paymentIntentId: paymentIntent.id,
        bondOption: bond.option,
        bondAmount,
        recommendedBond: bond.recommended,
        listedWeeklyRate,
        agreedWeeklyRate: weeklyRate,
      })
      if (!attached) {
        await stripe.paymentIntents.cancel(paymentIntent.id).catch(() => {})
        return NextResponse.json({ error: "Your details changed. Please sign the agreement again." }, { status: 409 })
      }
    } else {
      const str = (k: string) => String(body[k] ?? "").trim()
      await createPendingRental({
        id: rentalId,
        vehicleId: vehicle.id,
        vehicleName: vehicle.name,
        vehicleRego: vehicle.rego,
        customerName,
        customerEmail,
        customerPhone,
        listedWeeklyRate,
        agreedWeeklyRate: weeklyRate,
        bondWeeks: 0,
        bondAmount,
        bondOption: bond.option,
        recommendedBond: bond.recommended,
        paymentIntentId: paymentIntent.id,
        paymentMethod: "",
        stripeCustomerId: customerId,
        stripeSubscriptionId: "",
        stripePaymentMethodId: "",
        customerAddress: str("address"),
        licenceNumber: str("licenceNumber"),
        licenceState: str("licenceState"),
        setupIntentId: "",
        bookingToken: link?.token ?? null,
        rentChanged: range !== null && weeklyRate !== listedWeeklyRate,
      })
    }

    runAfter("Purge abandoned applications", () =>
      purgeAbandonedApplications(async (r) => {
        if (!r.stripeCustomerId) return true
        const pis = await stripe.paymentIntents.list({ customer: r.stripeCustomerId, limit: 100 })
        return !pis.data.some((p) => p.status === "succeeded" || p.status === "processing")
      }),
    )

    return NextResponse.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      rentalId,
      becsAllowed,
      weeklyRate,
      bondOption: bond.option,
      bondAmount,
      recommendedBond: bond.recommended,
      totalToday: amountCents / 100,
      rentRange: range,
      weekday: billingWeekday(),
      termsVersion: RENTAL_TERMS_VERSION,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Checkout PaymentIntent error:", message)
    return NextResponse.json({ error: "Could not start the payment. Please try again or call us." }, { status: 500 })
  }
}
