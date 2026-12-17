import { NextResponse } from "next/server"
import { getRentalAgreement, setIdentitySession } from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"
import { linkProblem } from "@/lib/booking-links-server"
import { createIdentitySession, evaluateIdentity, identityConfigured, identityPassed } from "@/lib/rental-identity"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"

// Step 2 — starts a Stripe Identity licence + selfie check. The browser opens
// it with stripe.verifyIdentity(clientSecret); the result arrives by the
// identity.verification_session.* webhook and by polling /status.
export async function POST(req: Request) {
  if (!verificationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const { rentalId } = await req.json()
    const r = rentalId ? await getRentalAgreement(String(rentalId)) : null
    if (!r || r.status !== "pending_payment" || !r.dob) {
      return NextResponse.json({ error: "Application not found." }, { status: 404 })
    }
    if (identityPassed(r.identityStatus)) {
      return NextResponse.json({ alreadyVerified: true })
    }
    const closed = await linkProblem(r)
    if (closed) return NextResponse.json({ error: closed }, { status: 409 })
    if (!identityConfigured()) {
      // Without it every scan would be paid for but could never be checked.
      throw new Error("STRIPE_IDENTITY_KEY (restricted key, rk_...) is not set")
    }
    const stripe = stripeClient()
    // A scan still open can be continued rather than paid for twice.
    if (r.identitySessionId && ["pending", "processing", "requires_input"].includes(r.identityStatus ?? "")) {
      const s = await stripe.identity.verificationSessions.retrieve(r.identitySessionId)
      if (s.status === "requires_input" && s.client_secret) {
        return NextResponse.json({ clientSecret: s.client_secret })
      }
      // Already submitted: wait for that result instead of a second scan.
      if (s.status === "processing" || s.status === "verified") {
        await evaluateIdentity(stripe, r)
        return NextResponse.json({ submitted: true })
      }
    }
    const session = await createIdentitySession(stripe, r)
    await setIdentitySession(r.id, session.id)
    return NextResponse.json({ clientSecret: session.client_secret })
  } catch (err) {
    console.error("Identity session error:", err)
    return NextResponse.json(
      { error: "Licence verification isn't available right now. Please try again or call us." },
      { status: 500 },
    )
  }
}
