import { NextResponse } from "next/server"
import { changePendingRent, getRentalAgreement, getVehicle } from "@/lib/db"
import { rentRangeForRental } from "@/lib/booking-pricing"
import { checkRent } from "@/lib/rental-rent"
import { closeUnpaidCheckouts, initialChargeCents } from "@/lib/rental-checkout"
import { verificationEnabled } from "@/lib/rental-flags"
import { stripeClient } from "@/lib/stripe-server"

export const runtime = "nodejs"

// "Change amount" on the payment summary (card and BECS alike): the renter
// enters the weekly rent they agreed with us. The range is worked out here
// from the car and the saved booking; the browser's own check is only a
// convenience. Everything after this — today's charge, weekly billing, the
// agreement and the emails — reads the rental's agreed rent.
export async function POST(req: Request) {
  const fail = (error: string, status = 400) => NextResponse.json({ error }, { status })
  try {
    const { rentalId, paymentIntentId, weeklyRent } = await req.json()
    const rental = rentalId ? await getRentalAgreement(String(rentalId)) : null
    if (!rental || rental.status !== "pending_payment" || !paymentIntentId || rental.paymentIntentId !== paymentIntentId) {
      return fail("Booking not found. Please go back and try again.", 404)
    }
    const openPayment = String(paymentIntentId)
    const vehicle = await getVehicle(rental.vehicleId)
    const range = vehicle ? rentRangeForRental(rental, vehicle) : null
    if (!range) return fail("The weekly rent for this booking is already agreed and can't be changed here.", 409)
    const rent = checkRent(range, weeklyRent)
    if (!rent.ok) return fail(rent.error)

    const stripe = stripeClient()
    const change = { paymentIntentId: openPayment, weeklyRate: rent.amount, resign: verificationEnabled() }

    if (change.resign) {
      // The signed agreement states the rent, so it has to be signed again.
      // Close the payment first: it belongs to the old agreement.
      if (await closeUnpaidCheckouts(stripe, [openPayment])) return fail("This booking is already paid.", 409)
      if (!(await changePendingRent(rental.id, change))) return fail("This booking can no longer be changed.", 409)
      return NextResponse.json({ resign: true, weeklyRate: rent.amount })
    }

    const charge = (weekly: number) => ({
      amount: initialChargeCents(weekly, rental.bondAmount),
      metadata: { weeklyRent: String(weekly), totalCharged: String(weekly + rental.bondAmount) },
    })
    const pi = await stripe.paymentIntents.retrieve(openPayment)
    if (pi.status === "succeeded" || pi.status === "processing") return fail("This booking is already paid.", 409)
    await stripe.paymentIntents.update(pi.id, charge(rent.amount))
    let saved = false
    try {
      saved = await changePendingRent(rental.id, change)
    } finally {
      // Never leave Stripe charging an amount the booking doesn't have.
      if (!saved) await stripe.paymentIntents.update(pi.id, charge(rental.agreedWeeklyRate))
    }
    if (!saved) return fail("This booking can no longer be changed.", 409)
    return NextResponse.json({ weeklyRate: rent.amount, totalToday: rent.amount + rental.bondAmount })
  } catch (e) {
    console.error("Change rent:", e)
    return fail("Could not change the amount. Please try again or call us.", 500)
  }
}
