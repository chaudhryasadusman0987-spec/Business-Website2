import { NextResponse } from "next/server"
import { getRentalAgreement, setIdentitySession } from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"
import { createIdentitySession, identityPassed } from "@/lib/rental-identity"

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
    const stripe = stripeClient()
    // A scan still open can be continued rather than paid for twice.
    if (r.identitySessionId && (r.identityStatus === "pending" || r.identityStatus === "requires_input")) {
      const s = await stripe.identity.verificationSessions.retrieve(r.identitySessionId)
      if (s.status === "requires_input" && s.client_secret) {
        return NextResponse.json({ clientSecret: s.client_secret })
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
