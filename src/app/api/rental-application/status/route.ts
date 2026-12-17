import { NextResponse } from "next/server"
import { getRentalAgreement } from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"
import { applicationView } from "@/lib/rental-application"
import { evaluateIdentity } from "@/lib/rental-identity"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"
// Without this, a build with the flag off bakes in the 404 below.
export const dynamic = "force-dynamic"

// Resume / poll: the application's details and step status. While a licence
// scan is in progress it re-reads the Stripe Identity session, so the browser
// doesn't depend on the webhook arriving first.
export async function GET(req: Request) {
  if (!verificationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 })
  const id = new URL(req.url).searchParams.get("id") || ""
  let r = id ? await getRentalAgreement(id) : null
  if (!r || !r.dob) return NextResponse.json({ error: "Application not found." }, { status: 404 })
  let message: string | null = null
  const inProgress = ["pending", "processing", "requires_input"].includes(r.identityStatus ?? "")
  if (r.status === "pending_payment" && r.identitySessionId && inProgress) {
    try {
      message = await evaluateIdentity(stripeClient(), r)
      r = (await getRentalAgreement(id))!
    } catch (e) {
      console.error("Identity refresh:", e)
    }
  }
  return NextResponse.json(applicationView(r, message))
}
