import { NextResponse } from "next/server"
import {
  approveClaimCharge,
  getAccidentClaim,
  getRentalAgreement,
  listRentalFiles,
  markClaimUnderReview,
  revertClaimApproval,
  updateAccidentClaimDetails,
  waiveClaim,
} from "@/lib/db"
import { stripeClient } from "@/lib/stripe-server"
import { formatExcess } from "@/lib/insurance-excess"
import {
  cardOnFileForRental,
  chargeApprovedClaim,
  defaultChargeReason,
  parseClaimFields,
  sendExcessNotice,
} from "@/lib/insurance-excess-server"

export const runtime = "nodejs"
export const maxDuration = 60

// Admin-only (middleware). One claim's workflow:
//   review  — reported → under_review
//   update  — edit the report while it is reported / under_review
//   approve — the ONLY way money moves: notice email first, then one
//             off-session charge (atomic status gate + idempotency key)
//   waive   — close it with a note; deactivates any outstanding payment link
export async function POST(req: Request, { params }: { params: { id: string } }) {
  try {
    const body = (await req.json()) as Record<string, unknown>
    const claim = await getAccidentClaim(params.id)
    if (!claim) return NextResponse.json({ error: "Claim not found" }, { status: 404 })
    const rental = await getRentalAgreement(claim.rentalId)
    if (!rental) return NextResponse.json({ error: "Rental not found" }, { status: 404 })
    const action = String(body.action ?? "")

    if (action === "review") {
      const updated = await markClaimUnderReview(claim.id)
      if (!updated) return NextResponse.json({ error: "Claim is not in 'reported'." }, { status: 409 })
      return NextResponse.json({ success: true, claim: updated })
    }

    if (action === "update") {
      const fields = parseClaimFields(body)
      if (typeof fields === "string") return NextResponse.json({ error: fields }, { status: 400 })
      const owned = new Set(
        (await listRentalFiles(rental.id)).filter((f) => f.kind === "accident_photo").map((f) => f.id),
      )
      fields.photoIds = fields.photoIds.filter((id) => owned.has(id))
      const updated = await updateAccidentClaimDetails(claim.id, fields)
      if (!updated) {
        return NextResponse.json({ error: "Only an open claim that hasn't been charged can be edited." }, { status: 409 })
      }
      return NextResponse.json({ success: true, claim: updated })
    }

    if (action === "waive") {
      const note = String(body.note ?? "").trim().slice(0, 2000)
      if (!note) return NextResponse.json({ error: "Add a note saying why it's waived." }, { status: 400 })
      const updated = await waiveClaim(claim.id, note)
      if (!updated) {
        return NextResponse.json({ error: "This claim can't be waived in its current status." }, { status: 409 })
      }
      if (updated.paymentLinkId) {
        await stripeClient()
          .paymentLinks.update(updated.paymentLinkId, { active: false })
          .catch((e) => console.error("Deactivate excess payment link:", e))
      }
      return NextResponse.json({ success: true, claim: updated })
    }

    if (action === "approve") {
      const amount = Math.round(Number(body.amount) * 100) / 100
      if (!Number.isFinite(amount) || amount < 1) {
        return NextResponse.json({ error: "Enter the amount to charge." }, { status: 400 })
      }
      if (amount > claim.excessAmount) {
        return NextResponse.json(
          { error: `The most that can be charged is ${formatExcess(claim.excessAmount)} (the consented excess).` },
          { status: 400 },
        )
      }
      const card = await cardOnFileForRental(rental)
      if (!card) {
        return NextResponse.json({ error: "No card on file for this renter." }, { status: 400 })
      }
      if (!card.consent) {
        return NextResponse.json(
          { error: "No signed Insurance Access Fee consent on file for this renter, so it can't be charged automatically." },
          { status: 400 },
        )
      }
      const reason = String(body.reason ?? "").trim().slice(0, 1000) || defaultChargeReason(claim)

      const gate = await approveClaimCharge(claim.id, { amount, cardBrand: card.brand, cardLast4: card.last4 })
      if (!gate) {
        return NextResponse.json({ error: "This claim was already approved or closed." }, { status: 409 })
      }

      // a) notice first — nothing is charged if the renter can't be told.
      try {
        await sendExcessNotice(gate.claim, rental, amount, reason, card)
      } catch (e) {
        await revertClaimApproval(claim.id, gate.previousStatus)
        console.error("Excess notice email failed:", e)
        return NextResponse.json(
          { error: "The notice email could not be sent, so nothing was charged. Try again." },
          { status: 502 },
        )
      }

      // b) the charge itself.
      const outcome = await chargeApprovedClaim(
        stripeClient(),
        gate.claim,
        rental,
        card,
        amount,
        gate.previousStatus,
      )
      return NextResponse.json({ success: true, ...outcome, claim: await getAccidentClaim(claim.id) })
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error"
    console.error("Accident claim action error:", message)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
