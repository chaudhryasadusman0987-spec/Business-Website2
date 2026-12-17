import { NextResponse } from "next/server"
import {
  cancelBookingLink,
  createBookingLink,
  getBookingLink,
  getRentalsForLinks,
  getRentedVehicleIds,
  getVehicle,
  setBookingLinkEmail,
} from "@/lib/db"
import {
  adminLinks,
  blockedReason,
  linkVehicles,
  oneAdminLink,
  openBookingLink,
} from "@/lib/booking-links-server"
import { LINK_DAYS_DEFAULT, dollars, expiryLabel, intlDigits, type AdminLink } from "@/lib/booking-link"
import { closeUnpaidCheckouts } from "@/lib/rental-checkout"
import { stripeClient } from "@/lib/stripe-server"
import { validateEmail } from "@/lib/rental-validation"
import { sendEmail } from "@/lib/mailer"
import { escapeHtml as esc } from "@/lib/html"
import { SITE_PHONE_HREF, SITE_PHONE_LOCAL } from "@/data/site"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Admin-only (middleware PROTECTED): price-locked booking links for one car.
// The renter books at /rent/[token].
//   GET               every link with its status, plus the cars to choose from
//   GET ?vehicles=1   just the cars (the "Send booking link" form)
//   POST              create a link
//   POST {action:"email", token, email}   email a link to the customer
//   DELETE ?token=    cancel a link

export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" }
  try {
    const vehiclesOnly = new URL(req.url).searchParams.get("vehicles") === "1"
    const [vehicles, links] = await Promise.all([linkVehicles(), vehiclesOnly ? [] : adminLinks(req)])
    return NextResponse.json({ vehicles, links }, { headers })
  } catch (e) {
    console.error("Booking links list:", e)
    return NextResponse.json({ error: "Could not load booking links." }, { status: 500, headers })
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    if (body.action === "email") return await emailLink(req, body)

    const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })
    const vehicle = body.vehicleId ? await getVehicle(String(body.vehicleId)) : null
    if (!vehicle) return bad("Vehicle not found", 404)
    const blocked = blockedReason(vehicle, await getRentedVehicleIds())
    if (blocked) return bad(blocked, 409)

    const weeklyRate = Math.round(Number(body.weeklyRate) * 100) / 100
    if (!Number.isFinite(weeklyRate) || weeklyRate < 1 || weeklyRate > 10000) {
      return bad("Enter the weekly rent.")
    }
    const bondMode = body.bondMode === "fixed" ? "fixed" : "choose"
    let bondFixed: number | null = null
    if (bondMode === "fixed") {
      const raw = String(body.bondFixed ?? "").trim()
      bondFixed = Number(raw)
      if (!raw || !Number.isInteger(bondFixed) || bondFixed < 0 || bondFixed > 10000) {
        return bad("Bond must be whole dollars. Enter 0 for no bond.")
      }
    }
    const days = body.days == null ? LINK_DAYS_DEFAULT : Number(body.days)
    if (!Number.isInteger(days) || days < 1 || days > 30) return bad("Expiry must be 1 to 30 days.")

    const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max) || null
    const customerPhone = clean(body.customerPhone, 30)
    if (customerPhone && !intlDigits(customerPhone)) {
      return bad("That doesn't look like a mobile number. Overseas numbers start with +.")
    }
    let customerEmail = clean(body.customerEmail, 120)
    if (customerEmail) {
      const e = validateEmail(customerEmail)
      if (!e.ok) return bad(e.error)
      customerEmail = e.value
    }
    const link = await createBookingLink({
      vehicleId: vehicle.id,
      weeklyRate,
      bondMode,
      bondFixed,
      customerName: clean(body.customerName, 80),
      customerPhone,
      customerEmail,
      days,
    })
    return NextResponse.json({ link: await oneAdminLink(req, link, vehicle) })
  } catch (e) {
    console.error("Booking link:", e)
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 })
  }
}

async function emailLink(req: Request, body: { token?: unknown; email?: unknown }) {
  const email = validateEmail(String(body.email ?? ""))
  if (!email.ok) return NextResponse.json({ error: email.error }, { status: 400 })
  const open = await openBookingLink(body.token)
  if (!open.ok) return NextResponse.json({ error: open.error }, { status: 409 })
  const link = await oneAdminLink(req, open.link, open.vehicle)
  try {
    await sendEmail(
      email.value,
      `Your booking link: ${link.vehicleName}${link.vehicleRego ? ` (${link.vehicleRego})` : ""}`,
      linkEmail(link),
    )
  } catch {
    // sendEmail has already logged why.
    return NextResponse.json({ error: "The email could not be sent. Try WhatsApp or SMS instead." }, { status: 502 })
  }
  await setBookingLinkEmail(link.token, email.value).catch((e) => console.error("Booking link email save:", e))
  return NextResponse.json({ success: true })
}

function linkEmail(l: AdminLink): string {
  const bond =
    l.bondMode === "choose" ? "You choose when you pay" : l.bondFixed ? `${dollars(l.bondFixed)} (refundable)` : "No bond"
  const rows: [string, string][] = [
    ["Car", l.vehicleName],
    ["Rego", l.vehicleRego || "—"],
    ["Weekly rent", dollars(l.weeklyRate)],
    ["Bond", bond],
    ["Link expires", `${expiryLabel(l.expiresAt)} (Brisbane time)`],
  ]
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
    <div style="background:#1a1a2e;padding:22px;text-align:center">
      <h1 style="color:#fff;margin:0;font-size:20px">Your car is ready to book</h1>
      <p style="color:#c5c8fd;margin:4px 0 0;font-size:13px">Pak Oz Rentals · Brisbane</p>
    </div>
    <div style="padding:24px;color:#1a1a2e">
      <p>Hi ${esc(l.customerName?.split(" ")[0] || "there")},</p>
      <p>Enter your details, sign the agreement and pay online. It takes a few minutes on your phone.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0">${rows
        .map(
          ([k, v]) => `<tr>
            <td style="padding:9px 0;border-bottom:1px solid #eee;color:#666;font-size:13px">${k}</td>
            <td style="padding:9px 0;border-bottom:1px solid #eee;font-weight:bold;text-align:right">${esc(v)}</td>
          </tr>`,
        )
        .join("")}</table>
      <p style="text-align:center;margin:26px 0">
        <a href="${esc(l.url)}" style="background:#534ab7;color:#fff;text-decoration:none;font-weight:bold;padding:14px 30px;border-radius:8px;display:inline-block">Book this car</a>
      </p>
      <p style="font-size:12px;color:#666">Button not working? Copy this link: ${esc(l.url)}</p>
      <p style="font-size:13px;color:#666">Questions? Call us on <a href="${SITE_PHONE_HREF}">${SITE_PHONE_LOCAL}</a>.</p>
    </div>
  </div>`
}

export async function DELETE(req: Request) {
  try {
    const link = await getBookingLink(new URL(req.url).searchParams.get("token") || "")
    if (!link) return NextResponse.json({ error: "Link not found" }, { status: 404 })
    const rentals = await getRentalsForLinks([link.token])
    if (rentals.some((r) => ["active", "payment_processing", "returned"].includes(r.status))) {
      return NextResponse.json({ error: "This booking is already paid, so the link can't be cancelled." }, { status: 409 })
    }
    // Cancel first so nothing new can start, then close any payment screen
    // the customer already has open.
    await cancelBookingLink(link.token)
    const checkouts = rentals
      .filter((r) => r.status === "pending_payment" && r.paymentIntentId)
      .map((r) => r.paymentIntentId!)
    if (checkouts.length) {
      try {
        if (await closeUnpaidCheckouts(stripeClient(), checkouts)) {
          return NextResponse.json({ warning: "Link cancelled, but the customer had already paid. Check Active Rentals." })
        }
      } catch (e) {
        console.error("Booking link cancel, close checkout:", e)
        return NextResponse.json({
          warning: "Link cancelled, but a payment screen the customer already has open could not be closed in Stripe.",
        })
      }
    }
    return NextResponse.json({ success: true })
  } catch (e) {
    console.error("Booking link cancel:", e)
    return NextResponse.json({ error: "Could not cancel the link." }, { status: 500 })
  }
}
