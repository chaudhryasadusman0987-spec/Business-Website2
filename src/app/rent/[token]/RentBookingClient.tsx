"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { Phone } from "lucide-react"
import VehicleModal, { type ModalBookingLink } from "@/components/car-rental/VehicleModal"
import ImageWithFallback from "@/components/ui/ImageWithFallback"
import { SITE_PHONE_HREF, SITE_PHONE_LOCAL } from "@/data/site"
import { dollars, expiryLabel } from "@/lib/booking-link"
import { vehicleAlt, vehicleSpecLine, type RentalVehicle } from "@/lib/vehicles"

/** The customer's page for one booking link: the car and price, then the normal booking flow. */
export default function RentBookingClient({
  vehicle,
  verification,
  expiresAt,
  bookingLink,
}: {
  vehicle: RentalVehicle
  verification: boolean
  expiresAt: string
  bookingLink: ModalBookingLink
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [started, setStarted] = useState(false)
  const { token, bondMode, bondFixed, customer } = bookingLink

  useEffect(() => {
    fetch("/api/booking-link/opened", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    }).catch(() => {})
  }, [token])

  useEffect(() => {
    try {
      setStarted(Boolean(localStorage.getItem(`rental-app:link:${token}`)))
    } catch {
      /* localStorage unavailable */
    }
  }, [token, open])

  const bond =
    bondMode === "choose" ? "You choose when you pay" : bondFixed ? `${dollars(bondFixed)}, refundable` : "No bond"
  const steps = [
    "Enter your details",
    verification ? "Verify your driver licence" : "Upload your driver licence",
    ...(verification ? ["Read and sign the agreement"] : []),
    bondMode === "choose" ? "Choose your bond" : "Check your bond",
    verification ? "Pay the first week" : "Sign and pay the first week",
  ]
  const firstName = customer.name.trim().split(/\s+/)[0]

  return (
    <div className="max-w-[520px] mx-auto px-4 pt-6 pb-28 sm:pb-16">
      <h1 className="font-bold text-[22px] leading-tight text-[#1a1a2e] mb-4">
        {firstName ? `Hi ${firstName}, your car is ready to book` : "Your car is ready to book"}
      </h1>

      <div className="rounded-card border border-line overflow-hidden bg-white on-light">
        <div className="relative w-full aspect-[16/10] bg-surface">
          <ImageWithFallback
            src={vehicle.image}
            alt={vehicleAlt(vehicle)}
            fill
            priority
            className="object-cover"
            sizes="(max-width: 560px) 100vw, 520px"
            fallbackIcon="Car"
            fallbackBg="#eeeeff"
            placeholderText="Photo coming soon"
          />
        </div>
        <div className="p-5">
          <p className="font-bold text-[20px] leading-tight text-[#1a1a2e]">{vehicle.name}</p>
          <p className="text-muted text-[14px] mt-1">{vehicleSpecLine(vehicle)}</p>
          <dl className="mt-4 text-[15px] divide-y divide-line border-t border-line">
            {[
              ["Rego", vehicle.rego || "—"],
              ["Weekly rent", dollars(vehicle.weeklyRate)],
              ["Bond", bond],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4 py-3">
                <dt className="text-muted">{k}</dt>
                <dd className="font-semibold text-[#1a1a2e] text-right">{v}</dd>
              </div>
            ))}
          </dl>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="mt-4 w-full bg-brand-primary text-white rounded-btn h-14 font-semibold text-[16px] hover:bg-brand-hover"
          >
            {started ? "Continue booking" : "Start booking"}
          </button>
          <p className="text-muted text-[13px] text-center mt-3" suppressHydrationWarning>
            Link expires {expiryLabel(expiresAt)}
          </p>
        </div>
      </div>

      <h2 className="font-semibold text-[15px] text-[#1a1a2e] mt-7 mb-3">How it works</h2>
      <ol className="space-y-2.5">
        {steps.map((s, i) => (
          <li key={s} className="flex items-center gap-3 text-[14px] text-[#1a1a2e]">
            <span className="w-6 h-6 rounded-full bg-brand-tint text-accent text-[12px] font-bold flex items-center justify-center flex-shrink-0 on-light">
              {i + 1}
            </span>
            {s}
          </li>
        ))}
      </ol>
      <a href={SITE_PHONE_HREF} className="mt-6 inline-flex items-center gap-2 text-accent font-semibold text-[14px]">
        <Phone size={15} /> Questions? Call {SITE_PHONE_LOCAL}
      </a>

      {open && (
        <VehicleModal
          vehicle={vehicle}
          initialView="apply"
          verification={verification}
          bookingLink={bookingLink}
          onClose={() => {
            setOpen(false)
            // Paid, cancelled or expired meanwhile? The server decides what to show.
            router.refresh()
          }}
        />
      )}
    </div>
  )
}
