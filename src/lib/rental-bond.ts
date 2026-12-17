// Bond choices for the card / BECS checkout. Shared by the booking modal (to
// show the options) and create-setup (to price them) so the two can never
// disagree. The server always recomputes the amount from the vehicle's
// recommended bond — nothing here trusts a figure from the browser beyond the
// renter's own custom amount, which is range-checked.

export type BondOption = "none" | "preset_100" | "preset_200" | "recommended" | "custom" | "fixed"

export const BOND_PRESETS = [100, 200] as const

export interface BondChoice {
  option: BondOption
  amount: number
  label: string
}

/** The options shown to the renter for a vehicle's recommended bond. */
export function bondChoices(recommended: number): BondChoice[] {
  const rec = Math.max(0, Math.floor(recommended || 0))
  const out: BondChoice[] = [{ option: "none", amount: 0, label: "No bond" }]
  for (const p of BOND_PRESETS) {
    // A preset above (or equal to) the recommended bond is just the
    // recommended option, or more than the maximum — skip it.
    if (p < rec) out.push({ option: `preset_${p}` as BondOption, amount: p, label: `$${p} bond` })
  }
  if (rec > 0) {
    out.push({ option: "recommended", amount: rec, label: `$${rec} bond (recommended)` })
  }
  return out
}

/**
 * Validates the renter's choice and returns the bond to charge, or an error.
 * `custom` must be whole dollars between $0 and the recommended bond.
 */
export function resolveBond(
  recommended: number,
  option: unknown,
  customAmount: unknown,
): { ok: true; option: BondOption; amount: number } | { ok: false; error: string } {
  const rec = Math.max(0, Math.floor(recommended || 0))
  if (option === "custom") {
    const raw = typeof customAmount === "number" ? customAmount : Number(String(customAmount ?? "").trim())
    if (!Number.isInteger(raw) || raw < 0) {
      return { ok: false, error: "Enter the bond in whole dollars (e.g. 150)." }
    }
    if (raw > rec) {
      return { ok: false, error: `The bond can't be more than $${rec} for this car.` }
    }
    return { ok: true, option: "custom", amount: raw }
  }
  const match = bondChoices(rec).find((c) => c.option === option)
  if (!match) return { ok: false, error: "Please choose a bond option." }
  return { ok: true, option: match.option, amount: match.amount }
}

export function bondOptionLabel(option: string | null | undefined, amount: number): string {
  if (!option) return amount > 0 ? `$${amount}` : "No bond"
  if (option === "none" || amount === 0) return "No bond"
  if (option === "recommended") return `$${amount} (recommended)`
  if (option === "custom") return `$${amount} (own amount)`
  if (option === "fixed") return `$${amount} (agreed in booking link)`
  return `$${amount} (preset)`
}

/** "$150.00 of $500.00" — bond paid so far / target, shown on every receipt. */
export function bondProgress(r: { bondPaid: number; bondTarget: number | null }): string {
  const money = (n: number) => `$${n.toFixed(2)}`
  if (r.bondTarget && r.bondTarget > 0) return `${money(r.bondPaid)} of ${money(r.bondTarget)}`
  return r.bondPaid > 0 ? money(r.bondPaid) : "No bond"
}
