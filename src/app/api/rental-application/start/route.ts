import { NextResponse } from "next/server"
import { priceBooking } from "@/lib/booking-pricing"
import {
  createApplication,
  getRentalAgreement,
  getVehicle,
  newRentalId,
  updateApplicationDetails,
} from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"
import { applicationView, validateDetails } from "@/lib/rental-application"
import { evaluateIdentity } from "@/lib/rental-identity"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"

// Step 1 — renter details. Creates the application (a pending rental row), or
// updates it when the renter comes back to correct something. Validated here;
// the browser's checks are only a convenience.
export async function POST(req: Request) {
  if (!verificationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const body = await req.json()
    const v = validateDetails(body)
    if (!v.ok) {
      return NextResponse.json({ error: "Please check the highlighted fields.", errors: v.errors }, { status: 400 })
    }
    const d = v.value
    const details = {
      customerName: `${d.firstName} ${d.lastName}`.replace(/\s+/g, " "),
      customerEmail: d.email,
      customerPhone: d.phone,
      customerAddress: d.address,
      dob: d.dob,
      licenceState: d.licenceState,
      licenceNumber: d.licenceNumber,
      licenceExpiry: d.licenceExpiry,
    }

    if (body.rentalId) {
      const existing = await getRentalAgreement(String(body.rentalId))
      if (!existing || existing.status !== "pending_payment") {
        return NextResponse.json({ error: "This application can no longer be changed." }, { status: 409 })
      }
      if (!(await updateApplicationDetails(existing.id, details))) {
        return NextResponse.json({ error: "This application can no longer be changed." }, { status: 409 })
      }
      let r = (await getRentalAgreement(existing.id))!
      // Already scanned? Re-compare the corrected details with that scan.
      let message: string | null = null
      if (r.identitySessionId && r.identityStatus !== "pending") {
        message = (await evaluateIdentity(stripeClient(), r)).message
        r = (await getRentalAgreement(existing.id))!
      }
      return NextResponse.json(applicationView(r, message))
    }

    // Price from the database; an owner-approved offer for this exact car is
    // the only way below the listed rate.
    const vehicle = body.vehicleId ? await getVehicle(String(body.vehicleId)) : null
    if (!vehicle) return NextResponse.json({ error: "Vehicle not found" }, { status: 400 })
    const price = await priceBooking(vehicle, { bookingToken: body.bookingToken, negotiationId: body.negotiationId })
    if (!price.ok) return NextResponse.json({ error: price.error }, { status: 400 })
    const listed = price.listed
    const weekly = price.weekly
    const id = newRentalId()
    await createApplication({
      id,
      vehicleId: vehicle.id,
      vehicleName: vehicle.name,
      vehicleRego: vehicle.rego,
      listedWeeklyRate: listed || weekly,
      agreedWeeklyRate: weekly,
      ...details,
    })
    return NextResponse.json(applicationView((await getRentalAgreement(id))!))
  } catch (err) {
    console.error("Application start error:", err)
    return NextResponse.json({ error: "Could not save your details. Please try again." }, { status: 500 })
  }
}
