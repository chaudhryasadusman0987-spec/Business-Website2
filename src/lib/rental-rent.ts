// The weekly rent a renter may type in on the payment step, when they've
// agreed a different price with us. Shared by the booking window (to show the
// message) and the server (which decides). Safe for the browser.

export interface RentRange {
  /** Lowest weekly rent the renter can enter, whole dollars. */
  min: number
  /** The website price — the most they can enter. */
  max: number
}

/** The car's own minimum, or 80% of the website price (rounded up to a dollar). */
export function minWeeklyRent(v: { minWeeklyRent?: number | null }, websitePrice: number): number {
  const min = v.minWeeklyRent && v.minWeeklyRent > 0 ? v.minWeeklyRent : websitePrice * 0.8
  // The small offset stops 235 × 0.8 = 188.00000000000003 becoming 189.
  return Math.max(1, Math.ceil(min - 1e-6))
}

/** Null = there is no room to change it (no price, or the minimum is the price). */
export function rentRange(v: { minWeeklyRent?: number | null }, websitePrice: number): RentRange | null {
  const min = minWeeklyRent(v, websitePrice)
  return websitePrice > min ? { min, max: websitePrice } : null
}

export function checkRent(
  range: RentRange,
  raw: unknown,
): { ok: true; amount: number } | { ok: false; error: string } {
  const s = String(raw ?? "").trim()
  const n = Number(s)
  // The website price itself is always fine, even when it has cents.
  if (s && n === range.max) return { ok: true, amount: n }
  if (!/^\d+$/.test(s) || n < range.min) {
    return { ok: false, error: `Please enter the weekly rent agreed with Pak Oz (minimum $${range.min})` }
  }
  if (n > range.max) return { ok: false, error: `The weekly rent can't be more than the website price of $${range.max}` }
  return { ok: true, amount: n }
}

/** "Customer changed rent from $250 to $220 — check this was agreed.", or null. */
export function rentChangeWarning(r: {
  listedWeeklyRate: number
  agreedWeeklyRate: number
  rentChangedAt: string | null
}): string | null {
  if (!r.rentChangedAt || r.listedWeeklyRate === r.agreedWeeklyRate) return null
  return `Customer changed rent from $${r.listedWeeklyRate} to $${r.agreedWeeklyRate} — check this was agreed.`
}
