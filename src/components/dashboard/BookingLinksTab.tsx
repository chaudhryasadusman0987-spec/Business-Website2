"use client"

import { useCallback, useEffect, useState } from "react"
import { Check, Copy, Plus, RefreshCw, Send, XCircle } from "lucide-react"
import BookingLinkDialog, { type LinkDraft } from "./BookingLinkDialog"
import { LINK_STATUS_LABEL, dollars, expiryLabel, type AdminLink, type LinkStatus } from "@/lib/booking-link"

// Every booking link sent, how far the customer got, and resend / copy / cancel.

const BADGE: Record<LinkStatus, string> = {
  sent: "bg-[#f0f0f5] text-[#55556b]",
  opened: "bg-[#eeedfe] text-[#534ab7]",
  details: "bg-[#eeedfe] text-[#534ab7]",
  verified: "bg-[#eeedfe] text-[#534ab7]",
  signed: "bg-[#fff3d6] text-[#7d5a00]",
  paid: "bg-[#e1f5ee] text-[#0f6e56]",
  expired: "bg-[#f0f0f5] text-[#55556b]",
  cancelled: "bg-[#fdecea] text-[#a93226]",
}

const btn =
  "rounded-[8px] px-3 h-[36px] text-[12px] font-semibold inline-flex items-center gap-1.5 border border-[#e0e0ea] text-[#1a1a2e] bg-white hover:border-[#7f85f7] disabled:opacity-50"

export default function BookingLinksTab() {
  const [links, setLinks] = useState<AdminLink[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [dialog, setDialog] = useState<{ draft?: LinkDraft; existing?: AdminLink } | null>(null)
  const [copied, setCopied] = useState("")
  const [confirming, setConfirming] = useState("")
  const [cancelling, setCancelling] = useState("")

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await fetch("/api/rental-admin/booking-links", { cache: "no-store" })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error)
      setLinks(d.links)
      setError("")
    } catch {
      setError("Could not load booking links.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const closeDialog = useCallback(() => {
    setDialog(null)
    load()
  }, [load])

  const cancel = async (l: AdminLink) => {
    setCancelling(l.token)
    let problem = ""
    try {
      const r = await fetch(`/api/rental-admin/booking-links?token=${encodeURIComponent(l.token)}`, { method: "DELETE" })
      const d = await r.json().catch(() => ({}))
      problem = d.warning || (r.ok ? "" : d.error || "Could not cancel the link.")
    } catch {
      problem = "Could not cancel the link. Check your connection."
    }
    setCancelling("")
    setConfirming("")
    await load()
    if (problem) setError(problem)
  }

  return (
    <div>
      <div className="flex flex-wrap justify-between items-start gap-3 mb-6">
        <div>
          <h1 className="font-bold text-[28px] text-[#1a1a2e]">Booking links</h1>
          <p className="text-[#666] text-[14px] mt-1">Links you&apos;ve sent to customers and how far each one has got.</p>
        </div>
        <div className="flex gap-2">
          <button onClick={load} className={btn}>
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Refresh
          </button>
          <button
            onClick={() => setDialog({})}
            className="rounded-[8px] px-4 h-[36px] text-[13px] font-semibold inline-flex items-center gap-1.5 bg-[#534ab7] text-white"
          >
            <Plus size={14} /> New link
          </button>
        </div>
      </div>

      {error && <p role="alert" className="text-[13px] text-[#c0392b] mb-4">{error}</p>}
      {!links.length && !error && (
        <p className="py-16 text-center text-[#6b6b80] text-[14px]">
          {loading ? "Loading…" : "No booking links yet. Create one here or from any car in Vehicles."}
        </p>
      )}

      <div className="flex flex-col gap-3">
        {links.map((l) => (
          <div key={l.token} className="bg-white border border-[#e8e8f0] rounded-[12px] p-4">
            <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
              <div className="min-w-0">
                <p className="font-semibold text-[15px] text-[#1a1a2e]">
                  {l.customerName || "No name"}
                  <span className={`ml-2 align-middle text-[11px] font-bold px-2 py-1 rounded-full whitespace-nowrap ${BADGE[l.status]}`}>
                    {LINK_STATUS_LABEL[l.status]}
                  </span>
                </p>
                <p className="text-[13px] text-[#55556b] mt-1">
                  {l.vehicleName}
                  {l.vehicleRego ? ` · ${l.vehicleRego}` : ""} · {dollars(l.weeklyRate)} a week ·{" "}
                  {l.bondMode === "choose" ? "customer chooses bond" : l.bondFixed ? `${dollars(l.bondFixed)} bond` : "no bond"}
                </p>
                {(l.customerPhone || l.customerEmail) && (
                  <p className="text-[13px] text-[#55556b]">{[l.customerPhone, l.customerEmail].filter(Boolean).join(" · ")}</p>
                )}
                {l.note && <p className="text-[13px] text-[#b45a00] font-medium mt-1">{l.note}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                {l.status === "paid" ? null : l.open ? (
                  <>
                    <button className={btn} onClick={() => setDialog({ existing: l })}>
                      <Send size={13} /> Resend
                    </button>
                    <button
                      className={btn}
                      onClick={() =>
                        navigator.clipboard.writeText(l.url).then(
                          () => setCopied(l.token),
                          () => setError("Could not copy. Use Resend to see the link."),
                        )
                      }
                    >
                      {copied === l.token ? <Check size={13} /> : <Copy size={13} />} {copied === l.token ? "Copied" : "Copy"}
                    </button>
                    {confirming === l.token ? (
                      <>
                        <button
                          className={`${btn} !border-[#c0392b] !text-[#c0392b]`}
                          disabled={cancelling === l.token}
                          onClick={() => cancel(l)}
                        >
                          {cancelling === l.token ? "Cancelling…" : "Yes, cancel link"}
                        </button>
                        <button className={btn} onClick={() => setConfirming("")}>
                          Keep it
                        </button>
                      </>
                    ) : (
                      <button className={btn} onClick={() => setConfirming(l.token)}>
                        <XCircle size={13} /> Cancel
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    className={btn}
                    onClick={() =>
                      setDialog({
                        draft: {
                          vehicleId: l.vehicleId,
                          weeklyRate: l.weeklyRate,
                          bondMode: l.bondMode,
                          bondFixed: l.bondFixed,
                          customerName: l.customerName,
                          customerPhone: l.customerPhone,
                          customerEmail: l.customerEmail,
                        },
                      })
                    }
                  >
                    <Send size={13} /> Send a new link
                  </button>
                )}
                {l.rentalId && (
                  <a className={btn} href={`/rental-admin?tab=active&rental=${encodeURIComponent(l.rentalId)}`}>
                    Open booking
                  </a>
                )}
              </div>
            </div>
            <p className="text-[12px] text-[#6b6b80] mt-3 pt-3 border-t border-[#f0f0f8] flex flex-wrap gap-x-4 gap-y-1">
              {l.progress.map((p) => (
                <span key={p.status}>
                  <span className="font-semibold text-[#1a1a2e]">{LINK_STATUS_LABEL[p.status]}</span>
                  {p.at ? ` ${expiryLabel(p.at)}` : ""}
                </span>
              ))}
              {l.status !== "paid" && l.status !== "cancelled" && (
                <span>
                  {l.status === "expired" ? "Expired" : "Expires"} {expiryLabel(l.expiresAt)}
                </span>
              )}
            </p>
          </div>
        ))}
      </div>

      {dialog && <BookingLinkDialog {...dialog} onClose={closeDialog} />}
    </div>
  )
}
