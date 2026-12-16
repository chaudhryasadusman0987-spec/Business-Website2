import { NextResponse } from "next/server"
import { getRentalAgreement, getVehicle } from "@/lib/db"
import { readyToSign } from "@/lib/rental-application"
import { recommendedBond } from "@/lib/vehicles"
import { agreementHash, buildAgreementText } from "@/lib/rental-agreement"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"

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
  const vehicle = await getVehicle(r.vehicleId)
  const text = buildAgreementText(r, {
    recommendedBond: vehicle ? recommendedBond(vehicle) : 0,
    insuranceExcess: vehicle?.insuranceExcess,
  })
  return NextResponse.json({ text, hash: agreementHash(text) })
}
