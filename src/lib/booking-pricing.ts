import { getNegotiations, type BookingLink, type RentalAgreement } from "@/lib/db"
import { openBookingLink } from "@/lib/booking-links-server"
import { isBookable, recommendedBond, type RentalVehicle } from "@/lib/vehicles"
import { rentRange, type RentRange } from "@/lib/rental-rent"
import { resolveBond, type BondOption } from "@/lib/rental-bond"

// Server-side pricing for a card / BECS booking. Never trusts a price from the
// browser: the weekly rate is the vehicle's listed rate, an owner-approved
// offer for this car, or the rate locked in an admin booking link.

export type WeeklyPrice =
  | { ok: true; weekly: number; listed: number; link: BookingLink | null; range: RentRange | null }
  | { ok: false; error: string }

/**
 * What the renter may change the rent to on a saved booking. Null when we
 * already set the price ourselves: a booking link or an approved offer.
 */
export function rentRangeForRental(r: RentalAgreement, vehicle: RentalVehicle): RentRange | null {
  if (r.bookingToken || (r.agreedWeeklyRate !== r.listedWeeklyRate && !r.rentChangedAt)) return null
  return rentRange(vehicle, r.listedWeeklyRate)
}

export async function priceBooking(
  vehicle: RentalVehicle,
  opts: { bookingToken?: unknown; negotiationId?: unknown },
): Promise<WeeklyPrice> {
  const listed = vehicle.weeklyRate || 0
  if (opts.bookingToken) {
    const open = await openBookingLink(opts.bookingToken)
    if (!open.ok) return { ok: false, error: open.error }
    const { link } = open
    if (link.vehicleId !== vehicle.id) return { ok: false, error: "This booking link is for a different car." }
    return { ok: true, weekly: link.weeklyRate, listed: listed || link.weeklyRate, link, range: null }
  }
  if (!isBookable(vehicle)) return { ok: false, error: "This car can't be booked yet." }
  let weekly = listed
  let range = rentRange(vehicle, listed)
  if (opts.negotiationId) {
    const [offer] = await getNegotiations(String(opts.negotiationId))
    if (offer?.status === "approved" && offer.vehicleId === vehicle.id && offer.approvedPrice) {
      weekly = Number(offer.approvedPrice)
      range = null
    }
  }
  if (Math.round(weekly * 100) < 50) {
    return { ok: false, error: "Weekly rate not set yet — please contact us for pricing." }
  }
  return { ok: true, weekly, listed: listed || weekly, link: null, range }
}

/** The bond to charge: fixed by a booking link, else the renter's validated choice. */
export function bondForBooking(
  vehicle: RentalVehicle,
  link: BookingLink | null,
  option: unknown,
  custom: unknown,
): { ok: true; option: BondOption; amount: number; recommended: number } | { ok: false; error: string } {
  const recommended = recommendedBond(vehicle)
  if (link?.bondMode === "fixed") {
    return { ok: true, option: "fixed", amount: Math.max(0, link.bondFixed ?? 0), recommended }
  }
  const b = resolveBond(recommended, option, custom)
  return b.ok ? { ...b, recommended } : b
}
