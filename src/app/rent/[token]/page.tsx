import type { Metadata } from "next"
import Link from "next/link"
import { Phone } from "lucide-react"
import { openBookingLink, type LinkProblem } from "@/lib/booking-links-server"
import { recommendedBond, toPublicVehicle } from "@/lib/vehicles"
import { withPhotoUrls } from "@/lib/vehicle-photos"
import { verificationEnabled } from "@/lib/rental-flags"
import { SITE_PHONE_HREF, SITE_PHONE_LOCAL } from "@/data/site"
import RentBookingClient from "./RentBookingClient"

// A price-locked booking link an admin sent the renter (WhatsApp, SMS, email
// or QR code). The weekly rent and the bond come from the token, server-side.

export const dynamic = "force-dynamic"
export const metadata: Metadata = {
  title: "Your booking",
  robots: { index: false, follow: false },
}

const MESSAGES: Record<LinkProblem | "error", { title: string; text: string }> = {
  expired: {
    title: "This booking link has expired",
    text: "Give us a call and we'll send you a new one straight away.",
  },
  used: {
    title: "This booking is already complete",
    text: "This link has already been used to book the car. If you have a question about your booking, give us a call.",
  },
  unavailable: {
    title: "Sorry, this car isn't available right now",
    text: "Give us a call and we'll find you another one.",
  },
  error: {
    title: "We couldn't load your booking",
    text: "Please try again in a minute, or give us a call.",
  },
}

export default async function RentLinkPage({ params }: { params: { token: string } }) {
  const open = await openBookingLink(params.token).catch((e) => {
    console.error("Booking link page:", e)
    return null
  })

  if (!open?.ok) {
    const m = MESSAGES[open ? open.reason : "error"]
    return (
      <div className="min-h-[70vh] flex items-center justify-center px-5 py-16">
        <div className="max-w-[420px] w-full text-center">
          <h1 className="font-bold text-[24px] leading-tight text-[#1a1a2e] mb-3">{m.title}</h1>
          <p className="text-muted text-[15px] mb-7">{m.text}</p>
          <a
            href={SITE_PHONE_HREF}
            className="flex items-center justify-center gap-2 bg-brand-primary text-white rounded-btn h-14 font-semibold text-[16px] hover:bg-brand-hover"
          >
            <Phone size={18} /> Call {SITE_PHONE_LOCAL}
          </a>
          <Link href="/services/car-rental" className="inline-block mt-5 text-accent text-[14px] font-semibold underline">
            See all our cars
          </Link>
        </div>
      </div>
    )
  }

  // Public record of the car, with the link's rent in place of the listed one.
  // Display only: the server re-reads the token at every step that matters.
  const { link, vehicle } = open
  return (
    <RentBookingClient
      vehicle={{
        ...withPhotoUrls(toPublicVehicle(vehicle)),
        weeklyRate: link.weeklyRate,
        bond: link.bondMode === "fixed" ? link.bondFixed ?? 0 : vehicle.bond,
        bondAmount: recommendedBond(vehicle),
      }}
      verification={verificationEnabled()}
      expiresAt={link.expiresAt}
      bookingLink={{
        token: link.token,
        bondMode: link.bondMode,
        bondFixed: link.bondFixed,
        customer: { name: link.customerName ?? "", phone: link.customerPhone ?? "", email: link.customerEmail ?? "" },
      }}
    />
  )
}
