import { NextResponse } from "next/server"
import { getVehicle, markBookingLinkOpened } from "@/lib/db"
import { roleFromRequest } from "@/lib/admin-auth"
import { dollars, expiryLabel } from "@/lib/booking-link"
import { runAfter } from "@/lib/run-after"
import { sendEmail } from "@/lib/mailer"
import { escapeHtml as esc } from "@/lib/html"
import { SITE_DOMAIN, SITE_EMAIL } from "@/data/site"

export const runtime = "nodejs"

// Called by the /rent/[token] page once it is running in a real browser.
// Recording it here, not when the page is fetched, means the preview that
// WhatsApp or iMessage loads doesn't count as the customer opening it.
export async function POST(req: Request) {
  try {
    // An admin checking their own link isn't the customer.
    if (await roleFromRequest(req)) return NextResponse.json({ ok: true })
    const { token } = await req.json()
    const link = await markBookingLinkOpened(String(token ?? ""))
    if (link) {
      runAfter("Booking link opened email", async () => {
        const car = await getVehicle(link.vehicleId)
        const label = `${car?.name ?? "Car"}${car?.rego ? ` (${car.rego})` : ""}`
        const who = link.customerName || "Customer"
        await sendEmail(
          SITE_EMAIL,
          `👀 Booking link opened — ${label} — ${who}`,
          `<div style="font-family:Arial;max-width:600px;margin:0 auto;padding:24px">
            <p><strong>${esc(who)}</strong>${link.customerPhone ? ` (${esc(link.customerPhone)})` : ""} just opened
              their booking link for <strong>${esc(label)}</strong> at ${dollars(link.weeklyRate)} per week.</p>
            <p>The link expires ${esc(expiryLabel(link.expiresAt))}. You'll get another email when they pay.</p>
            <p><a href="${SITE_DOMAIN}/rental-admin?tab=links">See booking links in /rental-admin</a></p>
          </div>`,
        )
      })
    }
  } catch (e) {
    console.error("Booking link opened:", e)
  }
  // Says nothing about whether the token exists.
  return NextResponse.json({ ok: true })
}
