import {
  getBookingLink,
  getRentalsForLinks,
  getRentedVehicleIds,
  getVehicle,
  getVehiclesLight,
  listBookingLinks,
  type BookingLink,
  type RentalAgreement,
} from "@/lib/db"
import { SITE_DOMAIN, SITE_PHONE_LOCAL } from "@/data/site"
import { readyToSign } from "@/lib/rental-application"
import { isBookable, recommendedBond, type RentalVehicle } from "@/lib/vehicles"
import type { AdminLink, LinkStatus, LinkVehicle } from "@/lib/booking-link"

// Server-only rules for admin booking links: when one still works, and how far
// the renter has got.

/** Rental statuses that mean the link has done its job. */
const PAID = ["active", "payment_processing", "returned"]

export type LinkProblem = "expired" | "used" | "unavailable"

const PROBLEM_TEXT: Record<LinkProblem, string> = {
  expired: "This booking link has expired.",
  used: "This booking link has already been used.",
  unavailable: "Sorry, this car is no longer available.",
}

export type OpenLink =
  | { ok: true; link: BookingLink; vehicle: RentalVehicle }
  | { ok: false; reason: LinkProblem; error: string }

/**
 * The one place that decides whether a link can be used right now. Checked
 * when the page opens and again at every step that commits to something.
 */
export async function openBookingLink(token: unknown): Promise<OpenLink> {
  const fail = (reason: LinkProblem): OpenLink => ({
    ok: false,
    reason,
    error: `${PROBLEM_TEXT[reason]} Please call us on ${SITE_PHONE_LOCAL}.`,
  })
  const link = await getBookingLink(String(token ?? ""))
  if (!link) return fail("expired")
  const rentals = await getRentalsForLinks([link.token])
  if (rentals.some((r) => PAID.includes(r.status))) return fail("used")
  if (link.cancelledAt || new Date(link.expiresAt).getTime() <= Date.now()) return fail("expired")
  const [vehicle, rented] = await Promise.all([getVehicle(link.vehicleId), getRentedVehicleIds()])
  if (!vehicle || !isBookable(vehicle) || rented.has(vehicle.id)) return fail("unavailable")
  return { ok: true, link, vehicle }
}

/** For a booking already started from a link: why it can't go on, or null. */
export async function linkProblem(r: RentalAgreement): Promise<string | null> {
  if (!r.bookingToken) return null
  const o = await openBookingLink(r.bookingToken)
  return o.ok ? null : o.error
}

/** Live links use the real domain; a local test server links to itself. */
export function bookingUrl(req: Request, token: string): string {
  const origin = process.env.VERCEL_ENV === "production" ? SITE_DOMAIN : new URL(req.url).origin
  return `${origin}/rent/${token}`
}

/** How far the renter got, furthest step last. */
export function linkProgress(link: BookingLink, rentals: RentalAgreement[]): {
  status: LinkStatus
  open: boolean
  progress: AdminLink["progress"]
  note: string | null
  rental: RentalAgreement | null
} {
  const rank = (r: RentalAgreement) =>
    PAID.includes(r.status) ? 4 : r.termsAcceptedAt ? 3 : readyToSign(r) ? 2 : 1
  // Started twice (two phones, or went back)? Show the furthest one.
  const rental = [...rentals].sort((a, b) => rank(b) - rank(a))[0] ?? null

  const progress: AdminLink["progress"] = [{ status: "sent", at: link.createdAt }]
  if (link.openedAt || rental) progress.push({ status: "opened", at: link.openedAt })
  if (rental) {
    progress.push({ status: "details", at: rental.detailsUpdatedAt ?? rental.createdAt })
    if (readyToSign(rental)) progress.push({ status: "verified", at: rental.identityCheckedAt })
    if (rental.termsAcceptedAt) progress.push({ status: "signed", at: rental.termsAcceptedAt })
    if (PAID.includes(rental.status)) {
      progress.push({ status: "paid", at: rental.status === "payment_processing" ? null : rental.startDate })
    }
  }
  const reached = progress[progress.length - 1].status
  const expired = new Date(link.expiresAt).getTime() <= Date.now()
  const status: LinkStatus =
    reached === "paid" ? "paid" : link.cancelledAt ? "cancelled" : expired ? "expired" : reached
  const note =
    rental?.status === "payment_processing"
      ? "Direct debit still clearing — don't hand over the car yet"
      : rental?.status === "payment_failed"
        ? "Payment failed"
        : rental?.paymentMethod === "bank-transfer" && reached === "paid"
          ? "Renter says they paid by bank transfer — check the account"
          : null
  return { status, open: reached !== "paid" && !link.cancelledAt && !expired, progress, note, rental }
}

function toAdminLink(
  req: Request,
  link: BookingLink,
  rentals: RentalAgreement[],
  car: { name: string; rego: string } | undefined,
): AdminLink {
  const p = linkProgress(link, rentals)
  return {
    token: link.token,
    url: bookingUrl(req, link.token),
    vehicleId: link.vehicleId,
    vehicleName: car?.name ?? p.rental?.vehicleName ?? "Deleted car",
    vehicleRego: car?.rego ?? p.rental?.vehicleRego ?? "",
    weeklyRate: link.weeklyRate,
    bondMode: link.bondMode,
    bondFixed: link.bondFixed,
    customerName: link.customerName ?? p.rental?.customerName ?? null,
    customerPhone: link.customerPhone ?? p.rental?.customerPhone ?? null,
    customerEmail: link.customerEmail ?? p.rental?.customerEmail ?? null,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    status: p.status,
    open: p.open,
    progress: p.progress,
    note: p.note,
    rentalId: p.rental?.id ?? null,
  }
}

export async function oneAdminLink(req: Request, link: BookingLink, car: RentalVehicle | null): Promise<AdminLink> {
  return toAdminLink(req, link, await getRentalsForLinks([link.token]), car ?? undefined)
}

export async function adminLinks(req: Request): Promise<AdminLink[]> {
  const [links, cars] = await Promise.all([listBookingLinks(), getVehiclesLight()])
  const rentals = await getRentalsForLinks(links.map((l) => l.token))
  return links.map((l) =>
    toAdminLink(
      req,
      l,
      rentals.filter((r) => r.bookingToken === l.token),
      cars.find((c) => c.id === l.vehicleId),
    ),
  )
}

/** Why a car can't be put on a new link, or null. */
export function blockedReason(v: RentalVehicle, rented: Set<string>): string | null {
  if (rented.has(v.id)) return "This car is out on rent. Confirm its return in Active Rentals first."
  if (!isBookable(v)) {
    return `This car is set to "${v.status === "hidden" ? "Hidden" : "Coming soon"}". Set it to Available first.`
  }
  return null
}

export async function linkVehicles(): Promise<LinkVehicle[]> {
  const [cars, rented] = await Promise.all([getVehiclesLight(), getRentedVehicleIds()])
  return cars.map((v) => ({
    id: v.id,
    name: v.name,
    rego: v.rego,
    weeklyRate: v.weeklyRate,
    recommendedBond: recommendedBond(v),
    blocked: blockedReason(v, rented),
  }))
}
