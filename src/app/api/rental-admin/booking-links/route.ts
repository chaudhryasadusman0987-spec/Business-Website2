import { NextResponse } from "next/server"
import { createBookingLink, deleteBookingLink, getVehicle, listBookingLinks } from "@/lib/db"
import { recommendedBond } from "@/lib/vehicles"

export const runtime = "nodejs"

// Admin-only (middleware PROTECTED): price-locked booking links for one car,
// sent to a renter (e.g. on WhatsApp). The renter books at /rent/[token].

const LINK_DAYS = 7

export async function GET(req: Request) {
  const vehicleId = new URL(req.url).searchParams.get("vehicleId") || ""
  if (!vehicleId) return NextResponse.json({ links: [] })
  return NextResponse.json({ links: await listBookingLinks(vehicleId) })
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const vehicle = body.vehicleId ? await getVehicle(String(body.vehicleId)) : null
    if (!vehicle) return NextResponse.json({ error: "Vehicle not found" }, { status: 404 })
    const weeklyRate = Number(body.weeklyRate)
    if (!Number.isFinite(weeklyRate) || Math.round(weeklyRate * 100) < 50 || weeklyRate > 10000) {
      return NextResponse.json({ error: "Enter a weekly price." }, { status: 400 })
    }
    const bondMode = body.bondMode === "fixed" ? "fixed" : "choose"
    let bondFixed: number | null = null
    if (bondMode === "fixed") {
      bondFixed = Number(body.bondFixed)
      if (!Number.isInteger(bondFixed) || bondFixed < 0 || bondFixed > 10000) {
        return NextResponse.json({ error: "Bond must be whole dollars, $0 or more." }, { status: 400 })
      }
    }
    const clean = (v: unknown, max: number) => {
      const s = String(v ?? "").trim().slice(0, max)
      return s || null
    }
    const link = await createBookingLink({
      vehicleId: vehicle.id,
      weeklyRate: Math.round(weeklyRate * 100) / 100,
      bondMode,
      bondFixed,
      customerName: clean(body.customerName, 80),
      customerPhone: clean(body.customerPhone, 30),
      days: LINK_DAYS,
    })
    return NextResponse.json({
      link,
      path: `/rent/${link.token}`,
      vehicle: { name: vehicle.name, rego: vehicle.rego, recommendedBond: recommendedBond(vehicle) },
    })
  } catch (e) {
    console.error("Booking link create:", e)
    return NextResponse.json({ error: "Could not create the link." }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  const token = new URL(req.url).searchParams.get("token") || ""
  if (token) await deleteBookingLink(token)
  return NextResponse.json({ success: true })
}
