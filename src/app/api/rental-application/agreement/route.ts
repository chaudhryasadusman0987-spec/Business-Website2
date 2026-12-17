import { NextResponse } from "next/server"
import { getRentalAgreement } from "@/lib/db"
import { readyToSign } from "@/lib/rental-application"
import { agreementHash, agreementTextFor } from "@/lib/rental-agreement"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"
// Without this, a build with the flag off bakes in the 404 below.
export const dynamic = "force-dynamic"

// Step 4 — the full agreement text for the scroll box, built from the
// application and the car's current data, plus its SHA-256 so /sign can
// confirm the renter signed exactly what they were shown.
export async function GET(req: Request) {
  if (!verificationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 })
  const id = new URL(req.url).searchParams.get("id") || ""
  const r = id ? await getRentalAgreement(id) : null
  if (!r || r.status !== "pending_payment") {
    return NextResponse.json({ error: "Application not found." }, { status: 404 })
  }
  if (!readyToSign(r)) {
    return NextResponse.json({ error: "Please verify your licence first." }, { status: 400 })
  }
  const text = await agreementTextFor(r)
  return NextResponse.json({ text, hash: agreementHash(text) })
}
