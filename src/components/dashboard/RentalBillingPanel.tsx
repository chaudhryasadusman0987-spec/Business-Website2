"use client"

import { useCallback, useEffect, useState } from "react"

interface BillingData {
  rental: {
    id: string
    agreedWeeklyRate: number
    bondTarget: number | null
    bondPaid: number
    bondInstalment: number
    billingState: string | null
    overdueSince: string | null
    overdueInvoiceUrl: string | null
  }
  subscription: {
    id: string
    status: string
    nextChargeAt: number | null
    paused: boolean
    pauseResumesAt: number | null
    weeklyRent: number
    weeklyBond: number
  } | null
  invoices: { invoiceId: string; rent: number; bond: number; total: number; paidAt: string }[]
}

const fmtDate = (ms: number) =>
  new Date(ms).toLocaleDateString("en-AU", {
    timeZone: "Australia/Brisbane",
    weekday: "short",
    day: "numeric",
    month: "short",
  })

/** Weekly billing controls for one rental: bond plan, rent, pause/skip/charge/cancel. */
export default function RentalBillingPanel({ rentalId }: { rentalId: string }) {
  const [data, setData] = useState<BillingData | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [rent, setRent] = useState("")
  const [target, setTarget] = useState("")
  const [paid, setPaid] = useState("")
  const [instalment, setInstalment] = useState("")

  const load = useCallback(() => {
    fetch(`/api/rental-payment/billing?rentalId=${encodeURIComponent(rentalId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d: BillingData) => {
        if (!d.rental) return
        setData(d)
        setRent(String(d.rental.agreedWeeklyRate))
        setTarget(String(d.rental.bondTarget ?? 0))
        setPaid(String(d.rental.bondPaid))
        setInstalment(d.rental.bondInstalment ? String(d.rental.bondInstalment) : "")
      })
      .catch(() => setMsg({ ok: false, text: "Could not load billing." }))
  }, [rentalId])

  useEffect(() => {
    load()
  }, [load])

  const act = async (action: string, extra: Record<string, unknown> = {}, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch("/api/rental-payment/billing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rentalId, action, ...extra }),
      })
      const d = await res.json().catch(() => ({}))
      setMsg(res.ok ? { ok: true, text: d.message } : { ok: false, text: d.error || "Failed." })
      load()
    } finally {
      setBusy(false)
    }
  }

  if (!data) return <p className="text-[13px] text-[#9496a8]">Loading billing…</p>
  const sub = data.subscription
  const r = data.rental
  const cancelled = !sub || sub.status === "canceled"
  const owed = Math.max(0, (r.bondTarget ?? 0) - r.bondPaid)
  const input = "border border-[#e8e8f0] rounded-[8px] h-[34px] px-2 text-[13px] w-[100px]"
  const btn =
    "border border-[#e8e8f0] bg-white text-[#444] rounded-[8px] px-3 h-[34px] text-[12px] font-semibold hover:border-[#7f85f7] hover:text-[#7f85f7] disabled:opacity-40"

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-[#444]">
        <span>
          <strong>Billing:</strong>{" "}
          {!sub
            ? "No subscription"
            : sub.status === "canceled"
              ? "Cancelled"
              : sub.paused
                ? sub.pauseResumesAt
                  ? `Skipping next charge (resumes ${fmtDate(sub.pauseResumesAt)})`
                  : "Paused"
                : sub.status === "trialing"
                  ? "Active (first week paid at checkout)"
                  : sub.status}
        </span>
        {sub && !cancelled && sub.nextChargeAt && (
          <span>
            <strong>Next charge:</strong> {fmtDate(sub.nextChargeAt)} — ${sub.weeklyRent.toFixed(2)} rent
            {sub.weeklyBond > 0 && ` + $${sub.weeklyBond.toFixed(2)} bond`}
          </span>
        )}
        {r.overdueSince && (
          <span className="text-red-700 font-semibold">
            Overdue {daysSince(r.overdueSince)} day(s)
            {r.overdueInvoiceUrl && (
              <>
                {" "}
                ·{" "}
                <a href={r.overdueInvoiceUrl} target="_blank" rel="noreferrer" className="underline">
                  pay link
                </a>
              </>
            )}
          </span>
        )}
      </div>

      {/* Bond plan */}
      <div className="bg-white border border-[#e8e8f0] rounded-[10px] p-3">
        <p className="font-semibold text-[13px] text-[#1a1a2e] mb-2">
          Bond plan — paid ${r.bondPaid.toFixed(2)} of ${(r.bondTarget ?? 0).toFixed(2)}
          {owed > 0 && <span className="text-[#b26a00]"> (${owed.toFixed(2)} to go)</span>}
        </p>
        <div className="flex flex-wrap items-end gap-3 text-[12px] text-[#666]">
          <label>
            Target bond ($)
            <br />
            <input className={input} value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
          <label>
            Already paid ($)
            <br />
            <input className={input} value={paid} onChange={(e) => setPaid(e.target.value)} />
          </label>
          <label>
            Weekly instalment ($, blank = none)
            <br />
            <input className={input} value={instalment} onChange={(e) => setInstalment(e.target.value)} />
          </label>
          <button
            className={btn}
            disabled={busy}
            onClick={() =>
              act("bond_plan", { target: Number(target), paid: Number(paid), instalment: Number(instalment || 0) })
            }
          >
            Save bond plan
          </button>
        </div>
        <p className="text-[11px] text-[#9496a8] mt-2">
          The instalment is added to each weekly charge until the target is reached, then removed automatically.
        </p>
      </div>

      {/* Billing controls */}
      {!cancelled && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px] text-[#666]">
            Weekly rent ($)
            <br />
            <input className={input} value={rent} onChange={(e) => setRent(e.target.value)} />
          </label>
          <button className={btn} disabled={busy} onClick={() => act("change_rent", { weeklyRate: Number(rent) })}>
            Change rent (from next week)
          </button>
          {sub?.paused && !sub.pauseResumesAt ? (
            <button className={btn} disabled={busy} onClick={() => act("resume")}>
              Resume
            </button>
          ) : (
            <button className={btn} disabled={busy || sub?.paused} onClick={() => act("pause", {}, "Pause weekly charges? Nothing is charged until you resume.")}>
              Pause
            </button>
          )}
          {sub?.paused && sub.pauseResumesAt && (
            <button className={btn} disabled={busy} onClick={() => act("resume")}>
              Undo skip
            </button>
          )}
          <button
            className={btn}
            disabled={busy || sub?.paused}
            onClick={() => act("skip_week", {}, "Skip the next weekly charge?")}
          >
            Skip one week
          </button>
          <button
            className={btn}
            disabled={busy || sub?.paused}
            onClick={() =>
              act("charge_now", {}, "Charge one week now? Weekly charges will then fall on today's weekday.")
            }
          >
            Charge now
          </button>
          <button
            className={`${btn} !text-[#c62828] hover:!border-[#c62828]`}
            disabled={busy}
            onClick={() =>
              act("cancel", {}, "Cancel weekly billing for this rental? This can't be undone here.")
            }
          >
            Cancel billing
          </button>
        </div>
      )}

      {msg && (
        <p className={`text-[13px] ${msg.ok ? "text-[#0f6e56]" : "text-red-600"}`}>{msg.text}</p>
      )}

      {data.invoices.length > 0 && (
        <table className="text-[12px] text-[#444]">
          <thead>
            <tr className="text-[#9496a8] text-left">
              <th className="pr-4">Paid</th>
              <th className="pr-4">Rent</th>
              <th className="pr-4">Bond</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            {data.invoices.map((i) => (
              <tr key={i.invoiceId}>
                <td className="pr-4">{fmtDate(Date.parse(i.paidAt))}</td>
                <td className="pr-4">${i.rent.toFixed(2)}</td>
                <td className="pr-4">{i.bond > 0 ? `$${i.bond.toFixed(2)}` : "—"}</td>
                <td>${i.total.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

export function daysSince(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86400000))
}
