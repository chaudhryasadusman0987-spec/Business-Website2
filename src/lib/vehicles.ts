// Shared rental-vehicle model for the Postgres-backed fleet. SAFE for both
// client and server (no node imports) — only types and pure helpers live here.
//
// The fleet powers the public car rental pages (/services/car-rental and
// /services/car-rental/vehicles) and the dashboard "Car Rental" tab. Reads go
// through /api/vehicles, writes through /api/dashboard/update (type: "vehicle"),
// both of which use the server-only db.ts. Adding a car is therefore a dashboard
// action — no code change and no redeploy.

export interface RentalVehicle {
  id: string
  /** Headline shown on the card, e.g. "2016 Toyota Camry Hybrid". */
  name: string
  year: number
  make: string
  model: string
  /** Body style — "Hatchback", "SUV", "Ute"… */
  type: string
  /**
   * Registration plate, e.g. "450PO8". Shown everywhere the car is — public
   * fleet cards and modal, admin screens, the lease PDF and emails. Unique per
   * vehicle; "" when the owner has not entered one yet.
   */
  rego: string
  /** Main photo on the listing card. An https URL or an inline data URL. */
  image: string
  /** Extra gallery photos for the detail modal. */
  images: string[]
  imageAlt: string
  /** Weekly hire price in AUD. 0 means "not published" — see hasWeeklyRate. */
  weeklyRate: number
  /** Security bond in AUD, refunded at the end. 0 hides the row. */
  bond: number
  /**
   * Recommended bond for the card / BECS checkout (vehicles.bond_amount).
   * Null = not set, use `bond`. See recommendedBond().
   */
  bondAmount?: number | null
  /**
   * Lowest weekly rent a renter can enter at checkout. Null = 80% of the
   * weekly rate (see rental-rent.ts). Never sent to the public site.
   */
  minWeeklyRent?: number | null
  /**
   * Insurance Access Fee (excess) in AUD for this car — what the renter pays
   * if at fault in an accident. Charged only after an admin approves a claim.
   */
  insuranceExcess: number
  /** Whether the car is listed, and whether it can be booked — see VehicleStatus. */
  status: VehicleStatus
  /** Manual display order, lowest first. Ties break on createdAt. */
  sortOrder: number
  /** Factory variant / trim code, e.g. "AVV50R Atara SL Sedan". */
  variant: string
  /** "Petrol", "Diesel", "Petrol / Electric Hybrid"… */
  fuelType: string
  /** Engine description, e.g. "2.5L 4 Cylinder". */
  engine: string
  /** "CVT Auto", "6 Speed Auto", "5 Speed Manual"… */
  transmission: string
  seats: number
  /** Colours this car can be supplied in. Drawn as swatches — see colourHex. */
  colours: string[]
  /**
   * Compliance dates, "YYYY-MM-DD" or "" when not entered yet. Internal only —
   * toPublicVehicle blanks them. The weekly Fleet agent reports anything
   * expiring within 30 days and lists cars with dates missing.
   */
  regoExpiry: string
  ctpExpiry: string
  insuranceExpiry: string
  nextServiceDate: string
  createdAt?: string
}

/** The four compliance date fields, for forms and reports. */
export const COMPLIANCE_DATES = [
  { key: "regoExpiry", label: "Rego expiry" },
  { key: "ctpExpiry", label: "CTP expiry" },
  { key: "insuranceExpiry", label: "Insurance expiry" },
  { key: "nextServiceDate", label: "Next service" },
] as const

/** "2027-03-01" stays; anything else (blank, junk) becomes "". */
export function parseDateOnly(x: unknown): string {
  const s = String(x ?? "").trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : ""
}

/**
 * available   — listed and bookable at the weekly rate.
 * coming_soon — listed with a "Coming soon" badge; no price, no booking.
 * hidden      — kept in the database (sold, written off) but off the site.
 */
export type VehicleStatus = "available" | "coming_soon" | "hidden"

export const VEHICLE_STATUSES: { value: VehicleStatus; label: string }[] = [
  { value: "available", label: "Available" },
  { value: "coming_soon", label: "Coming soon" },
  { value: "hidden", label: "Hidden" },
]

export function parseVehicleStatus(x: unknown): VehicleStatus {
  return x === "coming_soon" || x === "hidden" ? x : "available"
}

/** Shown on the public site (available or coming soon). */
export function isListed(v: Pick<RentalVehicle, "status">): boolean {
  return v.status !== "hidden"
}

/** Can be rented / offered on right now. */
/** The bond the checkout offers as "recommended" (and its maximum). */
export function recommendedBond(v: Pick<RentalVehicle, "bond" | "bondAmount">): number {
  return Math.max(0, Math.floor(v.bondAmount ?? v.bond ?? 0))
}

export function isBookable(v: Pick<RentalVehicle, "status">): boolean {
  return v.status === "available"
}

/**
 * The record the public site gets: no price on a car that is not bookable
 * yet. The rego is public and passes through unchanged.
 */
export function toPublicVehicle(v: RentalVehicle): RentalVehicle {
  return {
    ...v,
    weeklyRate: isBookable(v) ? v.weeklyRate : 0,
    bond: isBookable(v) ? v.bond : 0,
    bondAmount: isBookable(v) ? v.bondAmount : null,
    minWeeklyRent: null,
    // Compliance dates are for the owner, not the public.
    regoExpiry: "",
    ctpExpiry: "",
    insuranceExpiry: "",
    nextServiceDate: "",
  }
}

/** Plates are stored upper-case with no spaces: " 450 po8 " -> "450PO8". */
export function normaliseRego(rego: string): string {
  return rego.replace(/\s+/g, "").toUpperCase()
}

/** "2016 Toyota Camry · 450PO8" — the name alone when there is no rego. */
export function vehicleLabel(name: string, rego?: string | null): string {
  const plate = (rego ?? "").trim()
  return plate ? `${name} · ${plate}` : name
}

/**
 * Bank-transfer reference for a car: its rego, which is what the owner looks
 * for on the bank statement. A car with no rego entered yet falls back to a
 * short code derived from the vehicle id, so there is always something to
 * quote.
 */
export function paymentReference(v: Pick<RentalVehicle, "id"> & { rego?: string }): string {
  const rego = normaliseRego(v.rego ?? "")
  if (rego) return rego
  const tail = v.id.split("-").pop() ?? v.id
  return `POZ${tail.replace(/[^a-z0-9]/gi, "").toUpperCase()}`
}

/** "Sedan · Petrol · 5 seats" — the one-line spec on each listing card. */
export function vehicleSpecLine(v: RentalVehicle): string {
  return [v.type, v.fuelType, v.seats > 0 ? `${v.seats} seats` : ""]
    .filter(Boolean)
    .join(" · ")
}

/** Dropdown options for the dashboard's specification fields. */
export const FUEL_TYPES = [
  "Petrol",
  "Hybrid",
  "Diesel",
  "Petrol / Electric Hybrid",
  "Plug-in Hybrid",
  "Electric",
  "LPG",
]

export const TRANSMISSIONS = [
  "CVT Auto",
  "4 Speed Auto",
  "5 Speed Auto",
  "6 Speed Auto",
  "7 Speed Auto",
  "8 Speed Auto",
  "5 Speed Manual",
  "6 Speed Manual",
]

export const SEAT_OPTIONS = [2, 4, 5, 7, 8]

/** Shape the add/edit forms collect — `id` is assigned server-side on create. */
export type VehicleInput = Omit<RentalVehicle, "id" | "createdAt">

export function blankVehicleInput(): VehicleInput {
  return {
    name: "",
    year: new Date().getFullYear(),
    make: "",
    model: "",
    type: "",
    rego: "",
    image: "",
    images: [],
    imageAlt: "",
    weeklyRate: 0,
    bond: 0,
    bondAmount: null,
    minWeeklyRent: null,
    insuranceExcess: 1250,
    status: "available",
    sortOrder: 0,
    variant: "",
    fuelType: "Petrol",
    engine: "",
    transmission: "",
    seats: 5,
    colours: [],
    regoExpiry: "",
    ctpExpiry: "",
    insuranceExpiry: "",
    nextServiceDate: "",
  }
}

/**
 * Colours are typed into one comma-separated box in the dashboard — an admin
 * adding a car should not have to manage a list widget. Blanks are dropped and
 * duplicates collapse, so "White, , white" saves as one entry.
 */
export function parseColours(input: string): string[] {
  const out: string[] = []
  for (const part of input.split(",")) {
    const s = part.trim()
    if (s && !out.some((c) => c.toLowerCase() === s.toLowerCase())) out.push(s)
  }
  return out
}

/** The stored list rendered back into that same box. */
export function formatColours(colours: string[]): string {
  return colours.join(", ")
}

/**
 * Photos for the gallery: the main image first, then the extras, with blanks
 * and duplicates dropped. The admin usually re-picks the main photo as the
 * first gallery shot, so de-duplicating stops it appearing twice.
 */
export function galleryImages(v: RentalVehicle): string[] {
  const out: string[] = []
  for (const src of [v.image, ...v.images]) {
    const s = src?.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * True when a weekly rate is set. Rates start at 0 for a newly added car, and
 * showing "$0/week" would read as free — so the pages fall back to "Ask us"
 * until the admin fills it in.
 */
export function hasWeeklyRate(v: RentalVehicle): boolean {
  return v.weeklyRate > 0
}

/** Alt text that is never empty — falls back to the vehicle name. */
export function vehicleAlt(v: RentalVehicle): string {
  return v.imageAlt.trim() || v.name
}
