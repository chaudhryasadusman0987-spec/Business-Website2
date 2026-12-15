import { getFleetForAgent, getLegacyRentRecords, getRentalAgreements } from "@/lib/db"
import { COMPLIANCE_DATES } from "@/lib/vehicles"
import { listOpenInvoices, stripeForAgents } from "./stripe-data"
import type { Agent, Facts, KeyNumber } from "./types"
import { aud, brisbaneDate, daysBetween, DAY_MS, money } from "./week"

// Fleet agent — read-only. Facts on the rental fleet: what is out, what is
// owed, what is coming back, and which compliance dates need attention.
//
// How rent is tracked in this app (and so what "overdue" can mean):
//   • card / BECS rentals bill through a Stripe subscription — an unpaid week
//     is an open Stripe invoice, so that is a real, exact overdue figure;
//   • legacy one-off card payments wrote an active_rentals row whose
//     next_due_date is set once and never moves — past it means no later
//     payment is recorded in the app (bank transfers never are);
//   • bank-transfer and lease rentals record no payments at all, so they are
//     listed as "not tracked" rather than guessed at.

const COMING_SOON_LIMIT_DAYS = 14
const EXPIRY_WINDOW_DAYS = 30
/** BECS debits take a few business days to clear; younger invoices are pending, not overdue. */
const INVOICE_GRACE_DAYS = 4

const METHOD_LABEL: Record<string, string> = {
  card: "Card (Stripe)",
  au_becs_debit: "BECS direct debit (Stripe)",
  "bank-transfer": "Bank transfer",
  "lease-agreement": "Signed lease",
}

async function collect(_weekStart: Date, weekEnd: Date): Promise<Facts> {
  const today = brisbaneDate(new Date())
  const notes: string[] = []

  const [fleet, rentals, legacy] = await Promise.all([
    getFleetForAgent(),
    getRentalAgreements("active"),
    getLegacyRentRecords(),
  ])

  /* ── Fleet counts and utilisation ── */
  const rentedIds = new Set(rentals.map((r) => r.vehicleId))
  const notRented = fleet.filter((v) => !rentedIds.has(v.id))
  const counts = {
    rented: fleet.filter((v) => rentedIds.has(v.id)).length,
    available: notRented.filter((v) => v.status === "available").length,
    coming_soon: notRented.filter((v) => v.status === "coming_soon").length,
    hidden: notRented.filter((v) => v.status === "hidden").length,
    total: fleet.length,
  }
  const rentable = counts.rented + counts.available
  const utilisationPct = rentable ? Math.round((counts.rented / rentable) * 1000) / 10 : null

  /* ── Active rentals ── */
  const activeRentals = rentals.map((r) => ({
    renter: r.customerName,
    car: r.vehicleName,
    rego: r.vehicleRego,
    weeklyRate: money(r.agreedWeeklyRate),
    startDate: r.startDate ? brisbaneDate(r.startDate) : null,
    payment: METHOD_LABEL[r.paymentMethod] ?? (r.paymentMethod || "Unknown"),
  }))

  /* ── Overdue payments ── */
  const overduePayments: {
    renter: string
    car: string
    amount: number
    daysOverdue: number
    source: string
  }[] = []
  const pendingStripeInvoices: { renter: string; amount: number; daysOpen: number }[] = []
  const returnsDueNext7Days: { renter: string; car: string; rego: string; returnDate: string; source: string }[] = []

  const { stripe, note } = stripeForAgents()
  const stripeRentals = rentals.filter((r) => r.stripeCustomerId && r.stripeSubscriptionId)
  if (!stripe && stripeRentals.length) notes.push(note!)
  if (stripe && stripeRentals.length) {
    const byCustomer = new Map(stripeRentals.map((r) => [r.stripeCustomerId!, r]))
    for (const inv of await listOpenInvoices(stripe)) {
      const customerId = typeof inv.customer === "string" ? inv.customer : inv.customer?.id
      const rental = customerId ? byCustomer.get(customerId) : undefined
      if (!rental) continue
      const dueDay = brisbaneDate((inv.due_date ?? inv.created) * 1000)
      const days = daysBetween(dueDay, today)
      const amount = money(inv.amount_remaining / 100)
      if (days >= INVOICE_GRACE_DAYS) {
        overduePayments.push({
          renter: rental.customerName,
          car: `${rental.vehicleName} (${rental.vehicleRego})`,
          amount,
          daysOverdue: days,
          source: "Unpaid Stripe invoice",
        })
      } else {
        pendingStripeInvoices.push({ renter: rental.customerName, amount, daysOpen: days })
      }
    }

    // Scheduled returns: a subscription set to end within the next 7 days.
    const horizon = Date.now() + 7 * DAY_MS
    await Promise.all(
      stripeRentals.map(async (r) => {
        try {
          const sub = await stripe.subscriptions.retrieve(r.stripeSubscriptionId!)
          const periodEnd = sub.items.data[0]?.current_period_end
          const endsAt = sub.cancel_at ?? (sub.cancel_at_period_end ? periodEnd : null)
          if (endsAt && endsAt * 1000 >= Date.now() && endsAt * 1000 <= horizon) {
            returnsDueNext7Days.push({
              renter: r.customerName,
              car: r.vehicleName,
              rego: r.vehicleRego,
              returnDate: brisbaneDate(endsAt * 1000),
              source: "Stripe subscription set to end",
            })
          }
        } catch (e) {
          notes.push(`Could not read the Stripe subscription for ${r.customerName}: ${(e as Error).message}`)
        }
      }),
    )
  }
  notes.push(
    "Bank-transfer and lease rentals have no planned return date in the app, so only Stripe rentals set to end can appear under returns due.",
  )

  // Legacy one-off card payments, matched to a rental that is still active.
  const activeKey = (vehicleId: string, email: string) => `${vehicleId}|${email.trim().toLowerCase()}`
  const activeKeys = new Set(rentals.map((r) => activeKey(r.vehicleId, r.customerEmail)))
  const staleRentRecords: { renter: string; car: string; dueDate: string }[] = []
  let blankRentRecords = 0
  for (const rec of legacy) {
    const due = brisbaneDate(rec.nextDueDate)
    if (!rec.customerEmail.trim() && !rec.vehicleId) {
      // No customer, no car, $0 — left by a payment whose details were
      // missing. Nobody is emailed about it; it is only clutter.
      blankRentRecords++
      continue
    }
    if (!activeKeys.has(activeKey(rec.vehicleId, rec.customerEmail))) {
      // The rental has ended but this record still says "active" — the daily
      // reminder cron keeps emailing that customer that rent is due.
      staleRentRecords.push({ renter: rec.customerName, car: `${rec.vehicleName} (${rec.vehicleRego})`, dueDate: due })
      continue
    }
    const days = daysBetween(due, today)
    if (days > 0) {
      overduePayments.push({
        renter: rec.customerName,
        car: `${rec.vehicleName} (${rec.vehicleRego})`,
        amount: money(rec.weeklyRent),
        daysOverdue: days,
        source: "Rent due date passed with no later payment recorded in the app (bank transfers are not recorded)",
      })
    }
  }

  const paymentsNotTracked = rentals
    .filter((r) => r.paymentMethod === "bank-transfer" || r.paymentMethod === "lease-agreement")
    .map((r) => {
      const weeks = r.startDate ? Math.max(1, Math.ceil(daysBetween(brisbaneDate(r.startDate), today) / 7)) : null
      return {
        renter: r.customerName,
        car: `${r.vehicleName} (${r.vehicleRego})`,
        weeklyRate: money(r.agreedWeeklyRate),
        weeksSinceStart: weeks,
        rentDueSoFar: weeks ? money(weeks * r.agreedWeeklyRate) : null,
      }
    })
  if (blankRentRecords) {
    notes.push(
      `${blankRentRecords} blank rent record(s) (no customer, no car, $0) are in the reminder table. No one is emailed about them; they are harmless clutter.`,
    )
  }
  if (paymentsNotTracked.length) {
    notes.push("Payments for bank-transfer and lease rentals are not recorded in the app — check them against the bank statement.")
  }

  /* ── Coming soon for too long ── */
  const comingSoonOver14Days = fleet
    .filter((v) => v.status === "coming_soon" && v.statusChangedAt)
    .map((v) => ({
      car: v.name,
      rego: v.rego || null,
      comingSoonSince: brisbaneDate(v.statusChangedAt!),
      days: daysBetween(brisbaneDate(v.statusChangedAt!), today),
    }))
    .filter((v) => v.days > COMING_SOON_LIMIT_DAYS)

  /* ── Compliance dates (hidden cars are sold / off the road — skipped) ── */
  const expiringNext30Days: { car: string; rego: string | null; item: string; date: string; daysLeft: number }[] = []
  const missingDates: { car: string; rego: string | null; missing: string[] }[] = []
  for (const v of fleet.filter((x) => x.status !== "hidden")) {
    const missing: string[] = []
    for (const { key, label } of COMPLIANCE_DATES) {
      const date = v[key]
      if (!date) {
        missing.push(label)
        continue
      }
      const daysLeft = daysBetween(today, date)
      if (daysLeft <= EXPIRY_WINDOW_DAYS) {
        expiringNext30Days.push({ car: v.name, rego: v.rego || null, item: label, date, daysLeft })
      }
    }
    if (missing.length) missingDates.push({ car: v.name, rego: v.rego || null, missing })
  }
  expiringNext30Days.sort((a, b) => a.daysLeft - b.daysLeft)

  return {
    asOf: today,
    weekEnding: brisbaneDate(weekEnd),
    vehicleCounts: counts,
    utilisationPct,
    activeRentals,
    overduePayments,
    overdueTotal: money(overduePayments.reduce((s, p) => s + p.amount, 0)),
    pendingStripeInvoices,
    paymentsNotTracked,
    staleRentRecords,
    returnsDueNext7Days,
    comingSoonOver14Days,
    expiringNext30Days,
    missingComplianceDates: { carsMissingDates: missingDates.length, cars: missingDates },
    notes,
  }
}

function keyNumbers(f: Facts): KeyNumber[] {
  const counts = f.vehicleCounts as { rented: number; available: number } | undefined
  const util = f.utilisationPct as number | null | undefined
  const overdue = Number(f.overdueTotal ?? 0)
  return [
    {
      key: "carsRented",
      label: "Cars rented",
      value: counts ? `${counts.rented} / ${counts.rented + counts.available}` : "—",
    },
    { key: "utilisation", label: "Utilisation", value: util == null ? "—" : `${util}%` },
    { key: "overdue", label: "Overdue", value: aud(overdue), tone: overdue > 0 ? "bad" : "good" },
  ]
}

export const fleetAgent: Agent = {
  id: "fleet",
  name: "Fleet",
  emoji: "🚗",
  collect,
  keyNumbers,
  prompt: `You are the Fleet agent for a small Brisbane car rental business (weekly rentals, mostly rideshare drivers).
Report on: how many cars are out and fleet utilisation; overdue rent (who, which car, how much, how many days); returns due in the next 7 days; cars stuck on "coming soon" for more than 14 days; rego, CTP, insurance or service dates expiring within 30 days (or already past); and how many cars are missing compliance dates (name a few so the owner can fill them in).
"staleRentRecords" are rentals that have ended but whose rent record is still active, so the customer keeps getting weekly "rent due" reminder emails — treat that as a problem.
"paymentsNotTracked" are rentals paid by bank transfer or lease, whose payments the app cannot see — say the owner should check them against the bank statement; do not call them overdue.
Notes that describe something as harmless are not problems.
Priorities for actions: money overdue first, then anything expiring or already expired, then idle cars.`,
}
