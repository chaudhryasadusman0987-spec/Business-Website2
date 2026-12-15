import { NextResponse } from "next/server"
import { createAccidentClaim, getAccidentClaims, getRentalAgreement, listRentalFiles } from "@/lib/db"
import { cardOnFileForRental, maxExcessFor, parseClaimFields } from "@/lib/insurance-excess-server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Admin-only (middleware). GET ?rentalId= lists that rental's claims plus the
// card an excess would go to; POST reports a new accident.
export async function GET(req: Request) {
  try {
    const rentalId = new URL(req.url).searchParams.get("rentalId") || ""
    const rental = rentalId ? await getRentalAgreement(rentalId) : null
    if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
    const [claims, card] = await Promise.all([getAccidentClaims(rental.id), cardOnFileForRental(rental)])
    return NextResponse.json({
      claims,
      renter: rental.customerName,
      card: card
        ? {
            brand: card.brand,
            last4: card.last4,
            source: card.source,
            consented: Boolean(card.consent),
            consentAt: card.consent?.at ?? null,
          }
        : null,
      maxExcess: await maxExcessFor(rental, card),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as Record<string, unknown>
    const rental = await getRentalAgreement(String(body.rentalId ?? ""))
    if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
    const fields = parseClaimFields(body)
    if (typeof fields === "string") return NextResponse.json({ error: fields }, { status: 400 })
    // Only photos uploaded against this rental as accident photos.
    const owned = new Set(
      (await listRentalFiles(rental.id)).filter((f) => f.kind === "accident_photo").map((f) => f.id),
    )
    fields.photoIds = fields.photoIds.filter((id) => owned.has(id))
    const card = await cardOnFileForRental(rental)
    const claim = await createAccidentClaim({
      ...fields,
      rentalId: rental.id,
      excessAmount: await maxExcessFor(rental, card),
    })
    return NextResponse.json({ success: true, claim })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Accident claim create error:", message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
