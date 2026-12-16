"use client"

import { useState } from "react"
import { Link2, Copy, Check, X, Loader2 } from "lucide-react"
import type { RentalVehicle } from "@/lib/vehicles"
import { recommendedBond } from "@/lib/vehicles"

// "Send booking link" for one car (/rental-admin and /dashboard vehicles tab).
// Creates a price-locked, 7-day link (/rent/[token]) the renter opens on their
// phone to go through the normal booking flow.

/** 04xx xxx xxx → 614xxxxxxxx for wa.me; blank when it doesn't look like a mobile. */
function waNumber(phone: string): string {
  const d = phone.replace(/\D/g, "")
  if (/^04\d{8}$/.test(d)) return "61" + d.slice(1)
  if (/^614\d{8}$/.test(d)) return d
  if (/^4\d{8}$/.test(d)) return "61" + d
  return ""
}

export default function BookingLinkButton({ vehicle }: { vehicle: RentalVehicle }) {
  const [open, setOpen] = useState(false)
  const [price, setPrice] = useState(String(vehicle.weeklyRate || ""))
  const [bondMode, setBondMode] = useState<"fixed" | "choose">("choose")
  const [bondFixed, setBondFixed] = useState(String(recommendedBond(vehicle)))
  const [name, setName] = useState("")
  const [phone, setPhone] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [url, setUrl] = useState("")
  const [copied, setCopied] = useState(false)

  const reset = () => {
    setOpen(false)
    setUrl("")
    setError("")
    setCopied(false)
  }

  const create = async () => {
    setBusy(true)
    setError("")
    try {
      const res = await fetch("/api/rental-admin/booking-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vehicleId: vehicle.id,
          weeklyRate: Number(price),
          bondMode,
          bondFixed: bondMode === "fixed" ? Number(bondFixed) : null,
          customerName: name,
          customerPhone: phone,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data.error || "Could not create the link.")
        return
      }
      setUrl(`${window.location.origin}${data.path}`)
    } catch {
      setError("Could not create the link.")
    } finally {
      setBusy(false)
    }
  }

  const priceNum = Number(price) || 0
  const message =
    `Hi ${name.trim() || "there"}, here's your Pak Oz Rentals booking link for the ${vehicle.name}` +
    `${vehicle.rego ? ` (${vehicle.rego})` : ""}. Weekly rent $${priceNum.toLocaleString("en-AU")}. ` +
    `Please enter your details, sign and pay securely here: ${url}`
  const wa = waNumber(phone)
  const waHref = `https://wa.me/${wa}?text=${encodeURIComponent(message)}`

  const field = "border border-[#e0e0ea] rounded-[8px] px-3 h-[36px] text-[13px] w-full"
  const lbl = "block text-[11px] font-semibold text-[#6b6b80] uppercase tracking-wider mb-1"

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-[8px] px-3 h-[38px] text-[12px] font-semibold flex items-center gap-1.5 border border-[#7f85f7] text-[#534ab7] hover:bg-[#f0f0ff]"
        title="Create a price-locked booking link to send the renter"
      >
        <Link2 size={13} /> Send booking link
      </button>
      {open && (
        <div className="fixed inset-0 z-[80] bg-black/40 flex items-center justify-center p-4" onClick={reset}>
          <div className="bg-white rounded-[16px] w-full max-w-[440px] p-5 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between mb-4">
              <div>
                <p className="font-bold text-[16px] text-[#1a1a2e]">Send booking link</p>
                <p className="text-[12px] text-[#9496a8]">
                  {vehicle.name}
                  {vehicle.rego ? ` · ${vehicle.rego}` : ""} · link expires in 7 days
                </p>
              </div>
              <button type="button" onClick={reset} aria-label="Close" className="text-[#9496a8] hover:text-[#1a1a2e]">
                <X size={18} />
              </button>
            </div>

            {!url ? (
              <div className="flex flex-col gap-3">
                <div>
                  <label className={lbl}>Agreed weekly price ($)</label>
                  <input className={field} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
                  <p className="text-[11px] text-[#9496a8] mt-1">
                    Website price ${vehicle.weeklyRate || 0}. The renter can&apos;t change it.
                  </p>
                </div>
                <div>
                  <span className={lbl}>Bond</span>
                  <label className="flex items-center gap-2 text-[13px] mb-1">
                    <input type="radio" checked={bondMode === "choose"} onChange={() => setBondMode("choose")} />
                    Let the customer choose (no bond / presets / up to ${recommendedBond(vehicle)})
                  </label>
                  <label className="flex items-center gap-2 text-[13px]">
                    <input type="radio" checked={bondMode === "fixed"} onChange={() => setBondMode("fixed")} />
                    Fixed amount
                  </label>
                  {bondMode === "fixed" && (
                    <input className={`${field} mt-2`} inputMode="numeric" value={bondFixed} onChange={(e) => setBondFixed(e.target.value)} placeholder="0 = no bond" />
                  )}
                </div>
                <div>
                  <label className={lbl}>Customer name (optional)</label>
                  <input className={field} value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div>
                  <label className={lbl}>Customer mobile (optional)</label>
                  <input className={field} inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="04xx xxx xxx" />
                </div>
                {error && <p className="text-[12px] text-[#c0392b]">{error}</p>}
                <button
                  type="button"
                  onClick={create}
                  disabled={busy}
                  className="bg-[#7f85f7] text-white rounded-[8px] h-[40px] text-[13px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} />} Create link
                </button>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <input className={`${field} font-mono text-[12px]`} readOnly value={url} onFocus={(e) => e.target.select()} />
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(url).catch(() => {})
                    setCopied(true)
                  }}
                  className="border border-[#7f85f7] text-[#534ab7] rounded-[8px] h-[40px] text-[13px] font-semibold flex items-center justify-center gap-1.5"
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy link"}
                </button>
                <a
                  href={waHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="bg-[#25d366] text-white rounded-[8px] h-[40px] text-[13px] font-semibold flex items-center justify-center"
                >
                  Send on WhatsApp{wa ? "" : " (choose contact)"}
                </a>
                <p className="text-[11px] text-[#9496a8] whitespace-pre-wrap bg-[#f7f7fb] rounded-[8px] p-3">{message}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
