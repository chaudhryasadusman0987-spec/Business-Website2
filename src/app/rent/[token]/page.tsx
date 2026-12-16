import type { Metadata } from "next"
import Link from "next/link"
import { getValidBookingLink, getVehicle } from "@/lib/db"
import { recommendedBond, toPublicVehicle } from "@/lib/vehicles"
import { verificationEnabled } from "@/lib/rental-flags"
import { SITE_PHONE } from "@/data/site"
import RentBookingClient from "./RentBookingClient"

// A price-locked booking link an admin sent the renter (e.g. on WhatsApp).
// Opens the normal booking flow for one car; the weekly price (and the bond,
// if the admin fixed it) come from the token, server-side.

export const dynamic = "force-dynamic"
export const metadata: Metadata = {
  title: "Your booking",
  robots: { index: false, follow: false },
}

export default async function RentLinkPage({ params }: { params: { token: string } }) {
  const link = await getValidBookingLink(params.token).catch(() => null)
  const vehicle = link ? await getVehicle(link.vehicleId).catch(() => null) : null

  if (!link || !vehicle) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-4 py-20">
        <div className="max-w-[440px] text-center">
          <h1 className="font-bold text-[24px] text-[#1a1a2e] mb-3">This booking link has expired</h1>
          <p className="text-muted text-[14px] mb-6">
            Booking links last 7 days. Please call us on <strong>{SITE_PHONE}</strong> and we&apos;ll send you a new one.
          </p>
          <Link href="/services/car-rental" className="text-accent font-semibold underline">
            See all our cars
          </Link>
        </div>
      </div>
    )
  }

  // Public record of the car, with the link's locked price in place of the
  // listed one (the server re-reads the token at payment; this is display).
  const pub = toPublicVehicle(vehicle)
  const shown = {
    ...pub,
    weeklyRate: link.weeklyRate,
    bond: link.bondMode === "fixed" ? link.bondFixed ?? 0 : vehicle.bond,
    bondAmount: recommendedBond(vehicle),
  }
  return (
    <RentBookingClient
      vehicle={shown}
      customerName={link.customerName}
      verification={verificationEnabled()}
      bookingLink={{ token: link.token, bondMode: link.bondMode, bondFixed: link.bondFixed }}
    />
  )
}
