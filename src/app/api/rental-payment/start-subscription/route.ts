import { NextResponse } from "next/server"
import { stripeClient } from "@/lib/stripe-server"
import { finishRentalPayment } from "@/lib/rental-checkout"

export const runtime = "nodejs"
export const maxDuration = 60

// Step 3 of the card / BECS checkout, called by the browser straight after
// the PaymentElement confirmed today's payment (first week + bond). It only
// names the booking and the PaymentIntent; everything else — amount, status,
// customer — is read back from Stripe and the pending rental row. The webhook
// runs the same finishRentalPayment(), so a browser that closes early still
// gets its rental activated and its receipt.
export async function POST(req: Request) {
  try {
    const { rentalId, paymentIntentId } = await req.json()
    if (!rentalId || !paymentIntentId) {
      return NextResponse.json({ error: "Missing booking details." }, { status: 400 })
    }
    const result = await finishRentalPayment(stripeClient(), String(paymentIntentId), String(rentalId))
    if (result.state === "invalid" || result.state === "failed") {
      return NextResponse.json({ error: result.error }, { status: 400 })
    }
    return NextResponse.json({ success: true, status: result.state, agreementId: rentalId })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Finish rental payment error:", message)
    return NextResponse.json(
      { error: "Your payment went through but we couldn't finish the booking automatically. We'll call you shortly." },
      { status: 500 },
    )
  }
}
