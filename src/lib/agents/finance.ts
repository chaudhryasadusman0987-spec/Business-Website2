import type Stripe from "stripe"
import { getDisputes, getReturnAmountsOwed } from "@/lib/db"
import {
  chargeCustomer,
  chargeMethod,
  listCharges,
  listOpenDisputes,
  listOpenInvoices,
  listRefunds,
  stripeForAgents,
} from "./stripe-data"
import type { Agent, Facts, KeyNumber } from "./types"
import { aud, brisbaneDate, daysBetween, DAY_MS, money } from "./week"

// Finance agent — read-only. Money in (Stripe), money that failed, disputes,
// refunds, and what renters still owe. All amounts AUD. Test-mode data and
// anything flagged as a test is ignored (see stripe-data.ts).

interface Takings {
  total: number
  card: number
  becs: number
  other: number
  count: number
}

function takings(charges: Stripe.Charge[]): Takings {
  const t: Takings = { total: 0, card: 0, becs: 0, other: 0, count: 0 }
  for (const c of charges) {
    if (c.status !== "succeeded") continue
    const amt = c.amount / 100
    const m = chargeMethod(c)
    if (m === "card") t.card += amt
    else if (m === "becs") t.becs += amt
    else t.other += amt
    t.total += amt
    t.count++
  }
  return { total: money(t.total), card: money(t.card), becs: money(t.becs), other: money(t.other), count: t.count }
}

function pctChange(now: number, before: number): number | null {
  if (!before) return null
  return Math.round(((now - before) / before) * 1000) / 10
}

async function collect(weekStart: Date, weekEnd: Date): Promise<Facts> {
  const today = brisbaneDate(new Date())
  const notes: string[] = [
    "Bank transfers go straight to the bank account and are not visible here — only Stripe card and BECS payments are counted.",
  ]
  const prevStart = new Date(weekStart.getTime() - 7 * DAY_MS)

  // Money owed recorded in the app (return checklists), whatever Stripe says.
  const [returnOwed, dbDisputes] = await Promise.all([
    getReturnAmountsOwed(),
    getDisputes(false).catch(() => []),
  ])

  const owedByRenter = new Map<string, { renter: string; total: number; items: string[] }>()
  const addOwed = (renter: string, amount: number, item: string) => {
    const k = renter.trim().toLowerCase() || "unknown"
    const e = owedByRenter.get(k) ?? { renter, total: 0, items: [] }
    e.total += amount
    e.items.push(item)
    owedByRenter.set(k, e)
  }
  for (const r of returnOwed) {
    addOwed(r.customerName, r.amountOwed, `${aud(r.amountOwed)} recorded at return of ${r.vehicleRego || "car"} on ${brisbaneDate(r.recordedAt)}`)
  }

  const { stripe, note } = stripeForAgents()
  let received: Takings | null = null
  let receivedPrevWeek: Takings | null = null
  let pendingBecs: { count: number; amount: number } | null = null
  let failedPayments: { customer: string; amount: number; method: string; reason: string; date: string }[] = []
  let openDisputes: { customer: string; amount: number; reason: string; status: string; evidenceDueBy: string | null }[] = []
  let refunds: { amount: number; reason: string; status: string; date: string }[] = []

  if (!stripe) {
    notes.push(note)
    // Disputes are mirrored into the database by the Stripe webhook.
    openDisputes = dbDisputes.map((d) => ({
      customer: d.customerName || "Unknown",
      amount: money(d.amount),
      reason: d.reason,
      status: d.status,
      evidenceDueBy: d.dueBy ? brisbaneDate(d.dueBy) : null,
    }))
  } else {
    const [charges, weekRefunds, disputes, invoices] = await Promise.all([
      listCharges(stripe, prevStart, weekEnd),
      listRefunds(stripe, weekStart, weekEnd),
      listOpenDisputes(stripe),
      listOpenInvoices(stripe),
    ])
    const inWeek = charges.filter((c) => c.created * 1000 >= weekStart.getTime())
    const inPrev = charges.filter((c) => c.created * 1000 < weekStart.getTime())

    received = takings(inWeek)
    receivedPrevWeek = takings(inPrev)
    const pending = inWeek.filter((c) => c.status === "pending")
    pendingBecs = { count: pending.length, amount: money(pending.reduce((s, c) => s + c.amount / 100, 0)) }

    failedPayments = inWeek
      .filter((c) => c.status === "failed")
      .map((c) => ({
        customer: chargeCustomer(c),
        amount: money(c.amount / 100),
        method: chargeMethod(c) === "becs" ? "BECS debit" : chargeMethod(c) === "card" ? "Card" : chargeMethod(c),
        reason: c.failure_message || c.outcome?.seller_message || c.failure_code || "Unknown",
        date: brisbaneDate(c.created * 1000),
      }))

    const disputeName = new Map(dbDisputes.map((d) => [d.id, d.customerName]))
    openDisputes = disputes.map((d) => ({
      customer: disputeName.get(d.id) || "Unknown",
      amount: money(d.amount / 100),
      reason: d.reason,
      status: d.status,
      evidenceDueBy: d.evidence_details?.due_by ? brisbaneDate(d.evidence_details.due_by * 1000) : null,
    }))

    refunds = weekRefunds.map((r) => ({
      amount: money(r.amount / 100),
      reason: r.reason ?? "Not given",
      status: r.status ?? "unknown",
      date: brisbaneDate(r.created * 1000),
    }))

    for (const inv of invoices) {
      const renter = inv.customer_name || inv.customer_email || "Unknown"
      const due = brisbaneDate((inv.due_date ?? inv.created) * 1000)
      addOwed(renter, inv.amount_remaining / 100, `${aud(inv.amount_remaining / 100)} unpaid Stripe invoice from ${due} (${daysBetween(due, today)} days)`)
    }
  }

  const moneyOwed = Array.from(owedByRenter.values())
    .map((e) => ({ renter: e.renter, total: money(e.total), details: e.items }))
    .sort((a, b) => b.total - a.total)

  return {
    asOf: today,
    week: { from: brisbaneDate(weekStart), to: brisbaneDate(weekEnd) },
    received,
    receivedPrevWeek,
    receivedChangePct: received && receivedPrevWeek ? pctChange(received.total, receivedPrevWeek.total) : null,
    pendingBecs,
    failedPayments,
    openDisputes,
    openDisputesTotal: money(openDisputes.reduce((s, d) => s + d.amount, 0)),
    refunds,
    refundsTotal: money(refunds.reduce((s, r) => s + r.amount, 0)),
    moneyOwed,
    moneyOwedTotal: money(moneyOwed.reduce((s, m) => s + m.total, 0)),
    notes,
  }
}

function keyNumbers(f: Facts): KeyNumber[] {
  const received = f.received as Takings | null | undefined
  const disputes = (f.openDisputes as unknown[] | undefined)?.length ?? 0
  return [
    { key: "received", label: "Received this week", value: received ? aud(received.total) : "—" },
    { key: "openDisputes", label: "Open disputes", value: String(disputes), tone: disputes ? "bad" : "good" },
  ]
}

export const financeAgent: Agent = {
  id: "finance",
  name: "Finance",
  emoji: "💰",
  collect,
  keyNumbers,
  prompt: `You are the Finance agent for a small Brisbane business (car rentals plus security and IT services).
Report on: money received this week through Stripe (card vs BECS) and the change against last week; failed payments (customer, amount, reason); open disputes, especially evidence due dates in the next 7 days; refunds issued; and money still owed per renter.
If "received" is null, Stripe figures are not available this week — say so in one line using the notes, and report only what is there.
Bank transfers are not visible to you; never describe Stripe takings as total income.
Priorities for actions: dispute evidence deadlines first, then failed payments to chase, then money owed.`,
}
