// Booking links (/rent/[token]) — the parts shared by the admin screens and
// the server. SAFE for the browser: no database or Stripe imports here.

export const LINK_DAYS_DEFAULT = 7
export const LINK_DAYS_OPTIONS = [1, 2, 3, 7, 14, 30]

export type LinkStatus =
  | "sent"
  | "opened"
  | "details"
  | "verified"
  | "signed"
  | "paid"
  | "expired"
  | "cancelled"

export const LINK_STATUS_LABEL: Record<LinkStatus, string> = {
  sent: "Sent",
  opened: "Opened",
  details: "Details entered",
  verified: "Licence verified",
  signed: "Signed",
  paid: "Paid",
  expired: "Expired",
  cancelled: "Cancelled",
}

/** One row of the admin "Booking links" list. */
export interface AdminLink {
  token: string
  url: string
  vehicleId: string
  vehicleName: string
  vehicleRego: string
  weeklyRate: number
  bondMode: "fixed" | "choose"
  bondFixed: number | null
  customerName: string | null
  customerPhone: string | null
  customerEmail: string | null
  createdAt: string
  expiresAt: string
  status: LinkStatus
  /** Still usable by the customer. */
  open: boolean
  /** Every step reached so far, with its time — kept even once expired. */
  progress: { status: LinkStatus; at: string | null }[]
  /** e.g. "Direct debit still clearing". */
  note: string | null
  rentalId: string | null
}

/** One car in the form's vehicle list. */
export interface LinkVehicle {
  id: string
  name: string
  rego: string
  weeklyRate: number
  recommendedBond: number
  /** Why it can't be booked now, or null. */
  blocked: string | null
}

/** "Thu 24 Dec, 5:30 pm" — always Brisbane time. */
export function expiryLabel(iso: string): string {
  return new Date(iso).toLocaleString("en-AU", {
    timeZone: "Australia/Brisbane",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  })
}

/** "$220" or "$219.50". */
export function dollars(n: number): string {
  return `$${n.toLocaleString("en-AU", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`
}

/** The ready-to-send WhatsApp / SMS text. */
export function shareMessage(l: Pick<AdminLink, "url" | "vehicleName" | "vehicleRego" | "weeklyRate" | "expiresAt" | "customerName">): string {
  const car = `${l.vehicleName}${l.vehicleRego ? ` (rego ${l.vehicleRego})` : ""}`
  return (
    `Hi ${l.customerName?.trim().split(/\s+/)[0] || "there"}, here's your Pak Oz Rentals booking link.\n\n` +
    `Car: ${car}\nWeekly rent: ${dollars(l.weeklyRate)}\n\n` +
    `Enter your details, sign and pay securely here:\n${l.url}\n\n` +
    `This link expires ${expiryLabel(l.expiresAt)} (Brisbane time).`
  )
}

/** International digits without "+", for wa.me and sms:. "" when it isn't a usable number. */
export function intlDigits(phone: string | null | undefined): string {
  const raw = (phone ?? "").trim()
  const d = raw.replace(/\D/g, "")
  if (/^04\d{8}$/.test(d)) return "61" + d.slice(1)
  if (/^4\d{8}$/.test(d)) return "61" + d
  if (/^610?4\d{8}$/.test(d)) return "61" + d.slice(-9)
  return raw.startsWith("+") && d.length >= 8 && d.length <= 15 ? d : ""
}
