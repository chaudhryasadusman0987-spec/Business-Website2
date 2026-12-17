"use client"

import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Check, Copy, Link2, Loader2, Mail, MessageSquare, QrCode, X } from "lucide-react"
import { WhatsAppIcon } from "@/components/ui/WhatsAppButton"
import {
  LINK_DAYS_DEFAULT,
  LINK_DAYS_OPTIONS,
  dollars,
  expiryLabel,
  intlDigits,
  shareMessage,
  type AdminLink,
  type LinkVehicle,
} from "@/lib/booking-link"

// "Send booking link": the form, then the ways to share the finished link.
// Used from the vehicle lists, the public booking window (admins only) and
// the Booking links tab, which also opens it on an existing link to resend.

const field = "border border-[#e0e0ea] rounded-[8px] px-3 h-[42px] text-[14px] w-full bg-white text-[#1a1a2e]"
const lbl = "block text-[12px] font-semibold text-[#6b6b80] mb-1"
const action =
  "rounded-[8px] h-[44px] text-[13px] font-semibold flex items-center justify-center gap-2 border border-[#d6d8f5] text-[#534ab7] hover:bg-[#f0f0ff]"

export interface LinkDraft {
  vehicleId?: string
  weeklyRate?: number
  bondMode?: "fixed" | "choose"
  bondFixed?: number | null
  customerName?: string | null
  customerPhone?: string | null
  customerEmail?: string | null
}

export default function BookingLinkDialog({
  draft = {},
  existing = null,
  onClose,
}: {
  /** Starting values for a new link. */
  draft?: LinkDraft
  /** Skip the form and share this link again. */
  existing?: AdminLink | null
  onClose: () => void
}) {
  const [link, setLink] = useState<AdminLink | null>(existing)
  const [showQr, setShowQr] = useState(false)

  // Runs before the booking window's own Escape handler, so one press closes
  // only the top layer.
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopImmediatePropagation()
      if (showQr) setShowQr(false)
      else onClose()
    }
    window.addEventListener("keydown", fn, true)
    return () => window.removeEventListener("keydown", fn, true)
  }, [onClose, showQr])

  return createPortal(
    <div
      className="fixed inset-0 z-[200] bg-black/50 flex items-end sm:items-center justify-center sm:p-4"
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Send booking link"
    >
      <div
        className="bg-white rounded-t-[16px] sm:rounded-[16px] w-full max-w-[460px] p-5 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-4">
          <div>
            <p className="font-bold text-[17px] text-[#1a1a2e]">{link ? "Share booking link" : "Send booking link"}</p>
            {link && (
              <p className="text-[13px] text-[#6b6b80] mt-0.5">
                {link.vehicleName}
                {link.vehicleRego ? ` · ${link.vehicleRego}` : ""} · {dollars(link.weeklyRate)} a week
                <br />
                Expires {expiryLabel(link.expiresAt)}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 text-[#6b6b80] hover:text-[#1a1a2e]">
            <X size={20} />
          </button>
        </div>
        {link ? <Share link={link} onQr={() => setShowQr(true)} /> : <Form draft={draft} onCreated={setLink} />}
      </div>
      {link && showQr && <QrScreen link={link} onClose={() => setShowQr(false)} />}
    </div>,
    document.body,
  )
}

function Form({ draft, onCreated }: { draft: LinkDraft; onCreated: (l: AdminLink) => void }) {
  const [vehicles, setVehicles] = useState<LinkVehicle[] | null>(null)
  const [vehicleId, setVehicleId] = useState(draft.vehicleId ?? "")
  const [price, setPrice] = useState(draft.weeklyRate ? String(draft.weeklyRate) : "")
  const [bondMode, setBondMode] = useState<"fixed" | "choose">(draft.bondMode ?? "choose")
  const [bondFixed, setBondFixed] = useState(draft.bondFixed != null ? String(draft.bondFixed) : "")
  const [days, setDays] = useState(LINK_DAYS_DEFAULT)
  const [name, setName] = useState(draft.customerName ?? "")
  const [phone, setPhone] = useState(draft.customerPhone ?? "")
  const [email, setEmail] = useState(draft.customerEmail ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const initial = useRef(draft)

  useEffect(() => {
    fetch("/api/rental-admin/booking-links?vehicles=1", { cache: "no-store" })
      .then(async (r) => {
        const d = await r.json()
        if (!r.ok) throw new Error(r.status === 401 ? "Your login has expired. Please log in again." : d.error)
        const list: LinkVehicle[] = d.vehicles
        setVehicles(list)
        // Saved website price and bond for the car this was opened on.
        const d0 = initial.current
        const car = list.find((v) => v.id === d0.vehicleId)
        if (car && d0.weeklyRate == null) setPrice(car.weeklyRate ? String(car.weeklyRate) : "")
        if (car && d0.bondFixed == null) setBondFixed(String(car.recommendedBond))
      })
      .catch((e) => setError(e.message || "Could not load the cars."))
  }, [])

  const car = vehicles?.find((v) => v.id === vehicleId)

  const pickCar = (id: string) => {
    setVehicleId(id)
    setError("")
    const v = vehicles?.find((x) => x.id === id)
    setPrice(v?.weeklyRate ? String(v.weeklyRate) : "")
    setBondFixed(v ? String(v.recommendedBond) : "")
  }

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError("")
    try {
      const res = await fetch("/api/rental-admin/booking-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vehicleId,
          weeklyRate: price,
          bondMode,
          bondFixed: bondMode === "fixed" ? bondFixed : null,
          days,
          customerName: name,
          customerPhone: phone,
          customerEmail: email,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) setError(data.error || "Could not create the link.")
      else onCreated(data.link)
    } catch {
      setError("Could not create the link. Check your connection.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={create} className="flex flex-col gap-4">
      <div>
        <label className={lbl} htmlFor="bl-car">Vehicle</label>
        <select id="bl-car" className={field} value={vehicleId} onChange={(e) => pickCar(e.target.value)} disabled={!vehicles}>
          <option value="">{vehicles ? "Choose a car" : "Loading cars…"}</option>
          {vehicles?.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
              {v.rego ? ` · ${v.rego}` : ""}
              {v.blocked ? " (not available)" : ""}
            </option>
          ))}
        </select>
        {car?.blocked && <p className="text-[12px] text-[#b45a00] mt-1">{car.blocked}</p>}
      </div>
      <div>
        <label className={lbl} htmlFor="bl-price">Weekly rent ($)</label>
        <input id="bl-price" className={field} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        {car && (
          <p className="text-[12px] text-[#6b6b80] mt-1">
            {car.weeklyRate ? `Website price ${dollars(car.weeklyRate)}.` : "No website price set."} The customer can&apos;t change it.
          </p>
        )}
      </div>
      <fieldset>
        <legend className={lbl}>Bond</legend>
        <label className="flex items-center gap-2 text-[14px] py-1.5">
          <input type="radio" name="bl-bond" checked={bondMode === "choose"} onChange={() => setBondMode("choose")} />
          Let the customer choose
        </label>
        <label className="flex items-center gap-2 text-[14px] py-1.5">
          <input type="radio" name="bl-bond" checked={bondMode === "fixed"} onChange={() => setBondMode("fixed")} />
          Lock the bond
        </label>
        {bondMode === "fixed" && (
          <>
            <input
              aria-label="Bond amount in dollars"
              className={`${field} mt-1`}
              inputMode="numeric"
              value={bondFixed}
              onChange={(e) => setBondFixed(e.target.value)}
            />
            <p className="text-[12px] text-[#6b6b80] mt-1">Whole dollars. Enter 0 for no bond.</p>
          </>
        )}
      </fieldset>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={lbl} htmlFor="bl-name">Customer name (optional)</label>
          <input id="bl-name" className={field} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className={lbl} htmlFor="bl-phone">Mobile (optional)</label>
          <input id="bl-phone" className={field} inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="04xx xxx xxx" />
        </div>
        <div>
          <label className={lbl} htmlFor="bl-email">Email (optional)</label>
          <input id="bl-email" className={field} inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className={lbl} htmlFor="bl-days">Link expires in</label>
          <select id="bl-days" className={field} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {LINK_DAYS_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {d} {d === 1 ? "day" : "days"}
              </option>
            ))}
          </select>
        </div>
      </div>
      {error && <p role="alert" className="text-[13px] text-[#c0392b]">{error}</p>}
      <button
        type="submit"
        disabled={busy || !vehicleId || Boolean(car?.blocked)}
        className="bg-[#534ab7] text-white rounded-[8px] h-[46px] text-[14px] font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
      >
        {busy ? <Loader2 size={15} className="animate-spin" /> : <Link2 size={15} />} Create link
      </button>
    </form>
  )
}

function Share({ link, onQr }: { link: AdminLink; onQr: () => void }) {
  const [copied, setCopied] = useState(false)
  const [email, setEmail] = useState(link.customerEmail ?? "")
  const [mail, setMail] = useState<{ state: "idle" | "busy" | "sent" | "error"; text?: string }>({ state: "idle" })
  const message = shareMessage(link)
  const to = intlDigits(link.customerPhone)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const sendMail = async (e: React.FormEvent) => {
    e.preventDefault()
    setMail({ state: "busy" })
    try {
      const res = await fetch("/api/rental-admin/booking-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "email", token: link.token, email }),
      })
      const data = await res.json().catch(() => ({}))
      setMail(res.ok ? { state: "sent", text: `Sent to ${email}` } : { state: "error", text: data.error || "Could not send the email." })
    } catch {
      setMail({ state: "error", text: "Could not send the email. Check your connection." })
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <a
        href={`https://wa.me/${to}?text=${encodeURIComponent(message)}`}
        target="_blank"
        rel="noopener noreferrer"
        className="bg-[#128c4b] text-white rounded-[8px] h-[48px] text-[14px] font-semibold flex items-center justify-center gap-2"
      >
        <WhatsAppIcon size={18} /> WhatsApp{to ? ` ${link.customerName || link.customerPhone}` : ""}
      </a>
      <div className="grid grid-cols-3 gap-2">
        {/* "?&body=" is the one form both iPhone and Android read. */}
        <a href={`sms:${to ? `+${to}` : ""}?&body=${encodeURIComponent(message)}`} className={action}>
          <MessageSquare size={15} /> SMS
        </a>
        <button type="button" onClick={copy} className={action}>
          {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? "Copied" : "Copy link"}
        </button>
        <button type="button" onClick={onQr} className={action}>
          <QrCode size={15} /> QR code
        </button>
      </div>
      <form onSubmit={sendMail} className="flex gap-2">
        <input
          aria-label="Customer email"
          className={field}
          inputMode="email"
          placeholder="Customer email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value)
            setMail({ state: "idle" })
          }}
        />
        <button
          type="submit"
          disabled={!email.trim() || mail.state === "busy" || mail.state === "sent"}
          className={`${action} px-4 flex-shrink-0 disabled:opacity-50`}
        >
          {mail.state === "busy" ? <Loader2 size={15} className="animate-spin" /> : mail.state === "sent" ? <Check size={15} /> : <Mail size={15} />}
          {mail.state === "sent" ? "Sent" : "Email"}
        </button>
      </form>
      {mail.text && (
        <p role="status" className={`text-[13px] ${mail.state === "error" ? "text-[#c0392b]" : "text-[#0f6e56]"}`}>
          {mail.text}
        </p>
      )}
      <div>
        <p className={lbl}>Message</p>
        <p className="text-[13px] text-[#1a1a2e] whitespace-pre-wrap break-words bg-[#f7f7fb] rounded-[8px] p-3">{message}</p>
      </div>
    </div>
  )
}

/** Full-screen code for a customer standing at the workshop. Drawn here: the link never goes to a QR service. */
function QrScreen({ link, onClose }: { link: AdminLink; onClose: () => void }) {
  const [svg, setSvg] = useState("")
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    import("qrcode")
      .then((m) => m.toString(link.url, { type: "svg", margin: 2, errorCorrectionLevel: "M" }))
      .then(setSvg)
      .catch(() => setFailed(true))
  }, [link.url])

  return (
    <div
      className="fixed inset-0 bg-white flex flex-col items-center justify-center gap-5 p-6 text-center"
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label="Booking QR code"
    >
      <button type="button" onClick={onClose} aria-label="Close QR code" className="absolute top-4 right-4 p-3 text-[#1a1a2e]">
        <X size={28} />
      </button>
      <p className="font-bold text-[24px] leading-tight text-[#1a1a2e]">Scan to book this car</p>
      {failed ? (
        <p className="text-[15px] text-[#c0392b]">Could not draw the code. Use Copy link instead.</p>
      ) : (
        <div
          className="w-[min(86vw,60vh)] h-[min(86vw,60vh)] [&>svg]:w-full [&>svg]:h-full"
          role="img"
          aria-label={`QR code for ${link.vehicleName}`}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
      <div>
        <p className="font-semibold text-[19px] text-[#1a1a2e]">
          {link.vehicleName}
          {link.vehicleRego ? ` · ${link.vehicleRego}` : ""}
        </p>
        <p className="text-[17px] text-[#6b6b80] mt-1">{dollars(link.weeklyRate)} a week</p>
      </div>
    </div>
  )
}
