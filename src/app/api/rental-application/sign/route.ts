import { NextResponse } from "next/server"
import { getRentalAgreement, insertRentalFile, recordSignature } from "@/lib/db"
import { readyToSign } from "@/lib/rental-application"
import { agreementHash, agreementTextFor, signedAgreementPdf } from "@/lib/rental-agreement"
import { RENTAL_TERMS_VERSION } from "@/lib/rental-terms"
import { requestIp } from "@/lib/stripe-server"
import { compareNames } from "@/lib/rental-name-check"
import { sendEmail } from "@/lib/mailer"
import { sendRentalEmail } from "@/lib/rental-mail"
import { escapeHtml as esc } from "@/lib/html"
import { SITE_EMAIL, SITE_PHONE } from "@/data/site"
import { adminLink } from "@/lib/rental-checkout"
import { linkProblem } from "@/lib/booking-links-server"

import { verificationEnabled } from "@/lib/rental-flags"

export const runtime = "nodejs"

// Step 4 — records the signature: typed full name (must match the verified
// licence name), time, IP, user agent and the SHA-256 of the exact text.
// Then generates the signed PDF, stores it with the rental and emails it.
export async function POST(req: Request) {
  if (!verificationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 })
  try {
    const { rentalId, typedName, agreed, scrolledToEnd, hash } = await req.json()
    const r = rentalId ? await getRentalAgreement(String(rentalId)) : null
    if (!r || r.status !== "pending_payment") {
      return NextResponse.json({ error: "Application not found." }, { status: 404 })
    }
    if (!readyToSign(r)) {
      return NextResponse.json({ error: "Please verify your licence first." }, { status: 400 })
    }
    const closed = await linkProblem(r)
    if (closed) return NextResponse.json({ error: closed }, { status: 409 })
    if (agreed !== true || scrolledToEnd !== true) {
      return NextResponse.json({ error: "Please read to the end and tick the box to agree." }, { status: 400 })
    }
    const name = String(typedName ?? "").trim().replace(/\s+/g, " ")
    // The licence name was verified against Step 1 by Stripe Identity, so the
    // typed name is checked against that: first and last name, spelled out.
    const parts = name.split(" ")
    if (parts.length < 2 || parts[0].length < 2 || compareNames(r.customerName, name) !== "match") {
      return NextResponse.json(
        { error: `Type your full name exactly as on your licence: ${r.customerName}` },
        { status: 400 },
      )
    }

    const text = await agreementTextFor(r)
    const h = agreementHash(text)
    if (hash !== h) {
      return NextResponse.json(
        { error: "The agreement was updated while you were reading it. Please read it again and sign." },
        { status: 409 },
      )
    }
    // Came back and signed the same text again: keep the first signature.
    if (r.termsAcceptedAt && r.agreementHash === h) {
      return NextResponse.json({ success: true, signedAt: r.termsAcceptedAt })
    }
    const ip = requestIp(req)
    const userAgent = (req.headers.get("user-agent") || "").slice(0, 500)
    if (!(await recordSignature(r, { version: RENTAL_TERMS_VERSION, text, hash: h, typedName: name.slice(0, 120), ip, userAgent }))) {
      return NextResponse.json({ error: "Your details changed. Please read the agreement again and sign." }, { status: 409 })
    }
    const signed = (await getRentalAgreement(r.id))!

    const pdf = Buffer.from(
      await signedAgreementPdf(text, {
        typedName: name,
        signedAt: signed.termsAcceptedAt!,
        ip,
        userAgent,
        hash: h,
      }),
    )
    const filename = `Rental-Agreement-${r.vehicleRego}-${r.customerName.replace(/[^A-Za-z]+/g, "-")}.pdf`
    try {
      await insertRentalFile({
        rentalId: r.id,
        kind: "signed_agreement",
        filename,
        contentType: "application/pdf",
        data: pdf,
      })
    } catch (e) {
      console.error("Signed PDF store failed:", r.id, e)
    }
    const attachment = [{ filename, content: pdf, contentType: "application/pdf" }]
    try {
      await sendRentalEmail(
        r.id,
        "signed_agreement",
        r.customerEmail,
        `Your signed rental agreement — ${r.vehicleName}`,
        `<div style="font-family:Arial;max-width:600px;margin:0 auto;padding:24px">
          <p>Hi ${esc(r.customerName.split(" ")[0])},</p>
          <p>Thanks for signing. Your rental agreement for <strong>${esc(r.vehicleName)} (${esc(r.vehicleRego)})</strong>
            is attached as a PDF — please keep it.</p>
          <p>Last step: choose your bond and pay the first week to confirm the booking.</p>
          <p style="color:#666;font-size:13px">Questions? Call us on <strong>${SITE_PHONE}</strong>.</p>
        </div>`,
        attachment,
      )
    } catch (e) {
      console.error("Signed agreement renter email:", e)
    }
    try {
      await sendEmail(
        SITE_EMAIL,
        `✍️ Agreement signed — ${r.vehicleRego} — ${r.customerName} (not paid yet)`,
        `<div style="font-family:Arial;max-width:600px;margin:0 auto;padding:24px">
          <p><strong>${esc(r.customerName)}</strong> (${esc(r.customerPhone)}) signed the rental agreement for
            ${esc(r.vehicleName)} (${esc(r.vehicleRego)}). Licence verified by Stripe Identity.</p>
          <p>Signed ${esc(new Date(signed.termsAcceptedAt!).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" }))}
            (Brisbane) from IP ${esc(ip ?? "—")}. SHA-256 ${esc(h)}.</p>
          <p>They haven't paid yet — you'll get a separate email when they do.</p>
          <p><a href="${adminLink(r.id)}">Open in /rental-admin</a></p>
        </div>`,
        attachment,
      )
    } catch (e) {
      console.error("Signed agreement admin email:", e)
    }
    return NextResponse.json({ success: true, signedAt: signed.termsAcceptedAt })
  } catch (err) {
    console.error("Sign error:", err)
    return NextResponse.json({ error: "Could not record your signature. Please try again." }, { status: 500 })
  }
}
