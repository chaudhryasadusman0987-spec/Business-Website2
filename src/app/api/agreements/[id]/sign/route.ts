import { NextResponse } from "next/server"
import {
  findStripeRentalFor,
  getLeaseAgreement,
  signLeaseAgreement,
  insertRentalAgreement,
  setRentalCard,
} from "@/lib/db"
import { requestIp } from "@/lib/stripe-server"
import { excessConsentSentence } from "@/lib/insurance-excess"
import { leaseExcessAmount } from "@/lib/insurance-excess-server"
import { sendEmail, type EmailAttachment } from "@/lib/mailer"
import { SITE_EMAIL } from "@/data/site"
import { generateLeaseAgreementPdf } from "@/lib/generateLeaseAgreement"

// Customer submits their drawn signature from the public /sign-agreement/[id]
// page. This records it, renders the final signed PDF, and emails a copy to
// both the customer and Pak Oz Rentals.
export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  try {
    const { signatureDataUrl, excessConsent } = await req.json()
    if (!signatureDataUrl || typeof signatureDataUrl !== "string") {
      return NextResponse.json({ error: "Signature is required." }, { status: 400 })
    }
    if (!signatureDataUrl.startsWith("data:image/png;base64,") || signatureDataUrl.length > 1_000_000) {
      return NextResponse.json({ error: "Invalid signature image." }, { status: 400 })
    }
    if (excessConsent !== true) {
      return NextResponse.json(
        { error: "Please tick the Insurance Access Fee authorisation to continue." },
        { status: 400 },
      )
    }

    const existing = await getLeaseAgreement(params.id)
    if (!existing) {
      return NextResponse.json({ error: "Agreement not found" }, { status: 404 })
    }
    if (existing.status === "signed") {
      return NextResponse.json({ success: true, alreadySigned: true })
    }

    // A card must be on file before signing — for every renter, including
    // BECS / PayID ones — so an approved excess claim has something to charge.
    if (!existing.stripePaymentMethodId) {
      return NextResponse.json(
        { error: "Please save a card before signing." },
        { status: 400 },
      )
    }

    const signedIp = requestIp(req)
    // The consent text is rebuilt here from the agreement's own amount, never
    // taken from the browser.
    const excessAmount = await leaseExcessAmount(existing)
    const agreement = await signLeaseAgreement(params.id, signatureDataUrl, signedIp, {
      text: excessConsentSentence(excessAmount),
      amount: excessAmount,
      userAgent: (req.headers.get("user-agent") || "").slice(0, 500),
    })
    if (!agreement) {
      return NextResponse.json({ error: "Agreement could not be signed — refresh and try again." }, { status: 409 })
    }

    const base64 = signatureDataUrl.split(",")[1] || ""
    const sigBytes = Buffer.from(base64, "base64")
    const signedAtLabel = agreement.signedAt
      ? new Date(agreement.signedAt).toLocaleString("en-AU")
      : new Date().toLocaleString("en-AU")

    const pdfBytes = await generateLeaseAgreementPdf({
      renterName: agreement.renterName,
      renterAddress: agreement.renterAddress,
      renterDob: agreement.renterDob,
      licenceNumber: agreement.licenceNumber,
      licenceState: agreement.licenceState,
      renterPhone: agreement.renterPhone,
      renterEmail: agreement.renterEmail,
      rego: agreement.rego,
      make: agreement.make,
      model: agreement.model,
      year: agreement.year,
      vin: agreement.vin,
      odometerStart: agreement.odometerStart,
      weeklyRent: agreement.weeklyRent,
      securityDeposit: agreement.securityDeposit,
      insuranceAccessFee: excessAmount,
      startDate: agreement.startDate,
      startTime: agreement.startTime,
      signatureImageBytes: new Uint8Array(sigBytes),
      signedAt: signedAtLabel,
      excessConsentText: agreement.excessConsentText,
      excessConsentAt: agreement.excessConsentAt,
      excessConsentIp: agreement.excessConsentIp,
      cardBrand: agreement.cardBrand,
      cardLast4: agreement.cardLast4,
    })

    // Signing here has no relation to the Stripe subscription flow, so
    // nothing else records this as an active rental — without this, a vehicle
    // booked through the Agreements tool never appears in the dashboard's
    // "Active Rentals" tab.
    try {
      await insertRentalAgreement({
        id: `lease-${agreement.id}`,
        vehicleId: agreement.vehicleId,
        vehicleName: `${agreement.make} ${agreement.model}`.trim() || agreement.rego,
        vehicleRego: agreement.rego,
        customerName: agreement.renterName,
        customerEmail: agreement.renterEmail,
        customerPhone: agreement.renterPhone,
        listedWeeklyRate: agreement.weeklyRent,
        agreedWeeklyRate: agreement.weeklyRent,
        bondWeeks: 0,
        bondAmount: agreement.securityDeposit,
        paymentMethod: "lease-agreement",
        stripeCustomerId: "",
        stripeSubscriptionId: "",
        stripePaymentMethodId: "",
      })
      // The card on file belongs on the rental too — unless the renter also
      // has an online-checkout rental, which already owns this Stripe
      // customer (two rows on one customer would confuse receipt/dispute
      // matching). The excess card is then found through the signed lease.
      const linked = await findStripeRentalFor(agreement.renterEmail, agreement.rego).catch(() => null)
      if (!linked && agreement.stripeCustomerId && agreement.stripePaymentMethodId) {
        await setRentalCard(`lease-${agreement.id}`, {
          customerId: agreement.stripeCustomerId,
          paymentMethodId: agreement.stripePaymentMethodId,
          brand: agreement.cardBrand,
          last4: agreement.cardLast4,
        })
      }
    } catch (e) {
      console.error("Active rental record failed:", e)
    }

    const attachments: EmailAttachment[] = [
      {
        filename: `Pak-Oz-Rentals-Agreement-${agreement.rego}.pdf`,
        content: Buffer.from(pdfBytes),
        contentType: "application/pdf",
      },
    ]

    try {
      await sendEmail(
        agreement.renterEmail,
        "Your Signed Rental Agreement — Pak Oz Rentals",
        `<div style="font-family:Arial;max-width:600px;margin:0 auto">
          <div style="background:#0f6e56;padding:20px;text-align:center">
            <h1 style="color:white;margin:0;font-size:20px">✅ Agreement Signed</h1>
          </div>
          <div style="padding:24px">
            <p>Hi ${agreement.renterName.split(" ")[0]},</p>
            <p>Thank you — your signed rental agreement is attached for your records.</p>
          </div>
        </div>`,
        attachments,
      )
    } catch (e) {
      console.error("Customer PDF email error:", e)
    }

    try {
      await sendEmail(
        SITE_EMAIL,
        `✅ Agreement signed — ${agreement.renterName} — ${agreement.rego}`,
        `<p>Agreement ${agreement.id} has been signed by ${agreement.renterName}
          for ${agreement.make} ${agreement.model} (${agreement.rego}).
          Signed copy attached.</p>`,
        attachments,
      )
    } catch (e) {
      console.error("Admin PDF email error:", e)
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    const e = err as { message?: string }
    console.error("Sign agreement error:", e.message)
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
