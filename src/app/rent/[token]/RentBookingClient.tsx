"use client"

import { useState } from "react"
import VehicleModal from "@/components/car-rental/VehicleModal"
import type { RentalVehicle } from "@/lib/vehicles"

/** Opens the booking modal straight away; closing it leaves a way back in. */
export default function RentBookingClient({
  vehicle,
  customerName,
  verification,
  bookingLink,
}: {
  vehicle: RentalVehicle
  customerName: string | null
  verification: boolean
  bookingLink: { token: string; bondMode: "fixed" | "choose"; bondFixed: number | null }
}) {
  const [open, setOpen] = useState(true)
  return (
    <div className="min-h-[60vh] flex items-center justify-center px-4 py-20">
      <div className="max-w-[460px] text-center">
        <h1 className="font-bold text-[24px] text-[#1a1a2e] mb-2">
          {customerName ? `Hi ${customerName.split(" ")[0]}, your booking` : "Your booking"}
        </h1>
        <p className="text-muted text-[14px] mb-6">
          {vehicle.name}
          {vehicle.rego ? ` (${vehicle.rego})` : ""} — ${vehicle.weeklyRate.toFixed(2)} per week
        </p>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="bg-brand-primary text-white rounded-btn h-12 px-8 font-semibold text-[15px] hover:bg-brand-hover"
        >
          Continue booking
        </button>
      </div>
      {open && (
        <VehicleModal
          vehicle={vehicle}
          verification={verification}
          bookingLink={bookingLink}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}
