"use client"

import { useCallback, useEffect, useState } from "react"
import { AlertCircle, Camera, ShieldAlert } from "lucide-react"
import { compressImage } from "@/lib/compressImage"
import {
  CLAIM_STATUS_LABEL,
  formatExcess,
  type AtFault,
  type ClaimStatus,
} from "@/lib/insurance-excess"

// "Report accident" panel on an active rental (rental-admin + dashboard).
// Reporting never charges anything. The Insurance Access Fee is charged only
// from "Approve & charge excess", after a confirmation showing renter, card
// and amount — the server then emails the renter a notice and makes one
// off-session charge. A declined / 3DS card gets a payment link instead.

interface Claim {
  id: string
  occurredAt: string
  location: string
  description: string
  atFault: AtFault
  thirdPartyDetails: string
  insurerClaimNumber: string
  photoIds: string[]
  status: ClaimStatus
  excessAmount: number
  chargeAmount: number | null
  cardBrand: string | null
  cardLast4: string | null
  paymentIntentId: string | null
  paymentLinkUrl: string | null
  failureReason: string | null
  waiveNote: string | null
  noticeSentAt: string | null
  chargedAt: string | null
  createdAt: string
}

interface ClaimsData {
  claims: Claim[]
  renter: string
  card: { brand: string | null; last4: string | null; source: string; consented: boolean } | null
  maxExcess: number
}

const STATUS_STYLE: Record<ClaimStatus, string> = {
  reported: "bg-[#fff8e1] text-[#7d5a00]",
  under_review: "bg-[#eef0ff] text-[#4a50c8]",
  charge_approved: "bg-[#eef0ff] text-[#4a50c8]",
  charged: "bg-[#e1f5ee] text-[#085041]",
  charge_failed: "bg-red-50 text-red-700",
  waived: "bg-[#f0f0f5] text-[#666]",
}

const inp =
  "w-full border border-[#e8e8f0] rounded-[8px] px-3 py-2 text-[13px] focus:border-[#7f85f7] outline-none bg-white"
const lbl = "block text-[11px] font-semibold text-[#666880] uppercase tracking-wider mb-1"
const btn =
  "rounded-[8px] px-3 h-[32px] text-[12px] font-semibold disabled:opacity-50 whitespace-nowrap"

function nowLocal(): string {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

const when = (s: string | null) => (s ? new Date(s).toLocaleString("en-AU") : "—")

export default function AccidentClaimsPanel({
  rentalId,
  onClose,
}: {
  rentalId: string
  onClose: () => void
}) {
  const [data, setData] = useState<ClaimsData | null>(null)
  const [error, setError] = useState("")
  const [showForm, setShowForm] = useState(false)

  const load = useCallback(() => {
    fetch(`/api/accident-claims?rentalId=${encodeURIComponent(rentalId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (d.error) setError(d.error)
        else {
          setData(d)
          if (d.claims.length === 0) setShowForm(true)
        }
      })
      .catch(() => setError("Could not load accident claims."))
  }, [rentalId])

  useEffect(() => {
    load()
  }, [load])

  if (error && !data) return <p className="text-red-600 text-[13px]">{error}</p>
  if (!data) return <p className="text-[#9496a8] text-[13px]">Loading…</p>

  const cardText = data.card
    ? `${data.card.brand ?? "Card"} •••• ${data.card.last4 ?? "????"}`
    : "No card on file"

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <p className="font-semibold text-[14px] text-[#1a1a2e] flex items-center gap-2">
          <ShieldAlert size={15} className="text-[#c62828]" /> Accident claims
        </p>
        <div className="text-[12px] text-[#666]">
          Card for excess: <strong>{cardText}</strong>
          {data.card && !data.card.consented && (
            <span className="text-red-700 font-semibold"> · no excess consent on file</span>
          )}
          {" · "}Max excess: <strong>{formatExcess(data.maxExcess)}</strong>
        </div>
      </div>

      {data.claims.map((c) => (
        <ClaimCard key={c.id} claim={c} renter={data.renter} cardText={cardText} onChanged={load} />
      ))}

      {showForm ? (
        <ReportForm
          rentalId={rentalId}
          onCancel={() => (data.claims.length ? setShowForm(false) : onClose())}
          onSaved={() => {
            setShowForm(false)
            load()
          }}
        />
      ) : (
        <button
          onClick={() => setShowForm(true)}
          className={`${btn} border border-[#c62828] text-[#c62828] hover:bg-red-50 mt-2`}
        >
          + Report another accident
        </button>
      )}
    </div>
  )
}

/* ── New report ── */

function ReportForm({
  rentalId,
  onCancel,
  onSaved,
}: {
  rentalId: string
  onCancel: () => void
  onSaved: () => void
}) {
  const [occurredAt, setOccurredAt] = useState(nowLocal())
  const [location, setLocation] = useState("")
  const [description, setDescription] = useState("")
  const [atFault, setAtFault] = useState<AtFault>("unknown")
  const [thirdParty, setThirdParty] = useState("")
  const [claimNo, setClaimNo] = useState("")
  const [photos, setPhotos] = useState<{ id: string; url: string }[]>([])
  const [uploading, setUploading] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const addPhotos = async (files: FileList | null) => {
    if (!files) return
    const picked = Array.from(files).slice(0, Math.max(0, 20 - photos.length - uploading))
    setError("")
    setUploading((n) => n + picked.length)
    for (const f of picked) {
      try {
        const small = await compressImage(f, 1280, 0.75)
        if (small.type !== "image/jpeg" && small.type !== "image/png") {
          throw new Error(`${f.name}: use a JPEG or PNG photo`)
        }
        const fd = new FormData()
        fd.append("rentalId", rentalId)
        fd.append("kind", "accident_photo")
        fd.append("file", small, small.name)
        const res = await fetch("/api/rental-evidence/photo", { method: "POST", body: fd })
        const d = await res.json().catch(() => ({}))
        if (!res.ok || !d.id) throw new Error(d.error || "Upload failed")
        setPhotos((p) => [...p, { id: d.id, url: URL.createObjectURL(small) }])
      } catch (e) {
        setError(e instanceof Error ? e.message : "Photo upload failed")
      } finally {
        setUploading((n) => n - 1)
      }
    }
  }

  const save = async () => {
    setError("")
    if (!description.trim()) return setError("Describe what happened.")
    if (uploading > 0) return setError("Wait for the photos to finish uploading.")
    setSaving(true)
    try {
      const res = await fetch("/api/accident-claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rentalId,
          // datetime-local is the admin's local time; send an absolute instant.
          occurredAt: new Date(occurredAt).toISOString(),
          location,
          description,
          atFault,
          thirdPartyDetails: thirdParty,
          insurerClaimNumber: claimNo,
          photoIds: photos.map((p) => p.id),
        }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || "Could not save the report.")
      onSaved()
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  return (
    <div className="bg-white border border-[#e8e8f0] rounded-[12px] p-4 mt-2">
      <p className="font-semibold text-[13px] mb-3">Report accident</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label className={lbl}>Date / time *</label>
          <input type="datetime-local" className={inp} value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} />
        </div>
        <div>
          <label className={lbl}>Location</label>
          <input className={inp} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Street, suburb" />
        </div>
        <div className="md:col-span-2">
          <label className={lbl}>Description *</label>
          <textarea className={`${inp} min-h-[70px]`} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <div>
          <label className={lbl}>Renter at fault?</label>
          <div className="flex gap-3 text-[13px] h-[38px] items-center">
            {(["yes", "no", "unknown"] as const).map((v) => (
              <label key={v} className="flex items-center gap-1 cursor-pointer">
                <input type="radio" checked={atFault === v} onChange={() => setAtFault(v)} className="accent-[#7f85f7]" />
                {v === "yes" ? "Yes" : v === "no" ? "No" : "Unknown"}
              </label>
            ))}
          </div>
        </div>
        <div>
          <label className={lbl}>Insurer claim number</label>
          <input className={inp} value={claimNo} onChange={(e) => setClaimNo(e.target.value)} />
        </div>
        <div className="md:col-span-2">
          <label className={lbl}>Third-party details</label>
          <textarea
            className={`${inp} min-h-[60px]`}
            value={thirdParty}
            onChange={(e) => setThirdParty(e.target.value)}
            placeholder="Name, licence, rego, insurer, phone — leave blank if the renter didn't provide them"
          />
        </div>
        <div className="md:col-span-2">
          <label className={lbl}>Photos</label>
          <label className="inline-flex items-center gap-2 border border-dashed border-[#c5c7ff] rounded-[8px] px-3 h-[36px] text-[12px] text-[#7f85f7] cursor-pointer">
            <Camera size={14} /> Add photos
            <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => addPhotos(e.target.files)} />
          </label>
          {uploading > 0 && <span className="text-[12px] text-[#9496a8] ml-2">Uploading {uploading}…</span>}
          {photos.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-2">
              {photos.map((p) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={p.id} src={p.url} alt="" className="w-[72px] h-[72px] object-cover rounded-[6px] border" />
              ))}
            </div>
          )}
        </div>
      </div>
      {error && (
        <p className="text-red-600 text-[12px] mt-3 flex items-center gap-1">
          <AlertCircle size={12} /> {error}
        </p>
      )}
      <div className="flex gap-2 mt-4">
        <button onClick={save} disabled={saving} className={`${btn} bg-[#c62828] text-white`}>
          {saving ? "Saving…" : "Save report"}
        </button>
        <button onClick={onCancel} className={`${btn} border border-[#e8e8f0] text-[#666]`}>
          Cancel
        </button>
      </div>
      <p className="text-[11px] text-[#9496a8] mt-2">Saving a report does not charge the renter.</p>
    </div>
  )
}

/* ── One claim, with its actions ── */

function ClaimCard({
  claim: c,
  renter,
  cardText,
  onChanged,
}: {
  claim: Claim
  renter: string
  cardText: string
  onChanged: () => void
}) {
  const [mode, setMode] = useState<"none" | "approve" | "confirm" | "waive">("none")
  const [amount, setAmount] = useState(String(c.excessAmount))
  const [reason, setReason] = useState("")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")

  const act = async (body: Record<string, unknown>) => {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const res = await fetch(`/api/accident-claims/${encodeURIComponent(c.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || "Action failed.")
      if (d.message) setMessage(d.message)
      setMode("none")
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const amountNum = Number(amount)
  const amountOk = Number.isFinite(amountNum) && amountNum >= 1 && amountNum <= c.excessAmount
  const canCharge = c.status === "reported" || c.status === "under_review"
  const canWaive = canCharge || c.status === "charge_failed"

  return (
    <div className="bg-white border border-[#e8e8f0] rounded-[12px] p-4 mb-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <span className={`inline-block rounded-[6px] px-2 py-0.5 text-[11px] font-bold ${STATUS_STYLE[c.status]}`}>
            {CLAIM_STATUS_LABEL[c.status]}
          </span>
          <span className="text-[12px] text-[#666] ml-2">
            {when(c.occurredAt)} · {c.location || "no location"}
          </span>
        </div>
        <span className="text-[11px] text-[#9496a8]">Reported {when(c.createdAt)}</span>
      </div>
      <p className="text-[13px] text-[#1a1a2e] mt-2 whitespace-pre-line">{c.description}</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 mt-2 text-[12px]">
        <p><span className="text-[#9496a8]">At fault:</span> {c.atFault}</p>
        <p><span className="text-[#9496a8]">Insurer claim #:</span> {c.insurerClaimNumber || "—"}</p>
        <p className="md:col-span-2 whitespace-pre-line">
          <span className="text-[#9496a8]">Third party:</span> {c.thirdPartyDetails || "None provided"}
        </p>
        <p className="md:col-span-2">
          <span className="text-[#9496a8]">Photos:</span>{" "}
          {c.photoIds.length
            ? c.photoIds.map((id, i) => (
                <a key={id} href={`/api/rental-files/${id}`} target="_blank" rel="noreferrer" className="text-[#7f85f7] underline mr-2">
                  #{i + 1}
                </a>
              ))
            : "None"}
        </p>
        {c.chargeAmount != null && (
          <p>
            <span className="text-[#9496a8]">Amount:</span> {formatExcess(c.chargeAmount)}
            {c.cardLast4 && ` · •••• ${c.cardLast4}`}
          </p>
        )}
        {c.noticeSentAt && <p><span className="text-[#9496a8]">Notice emailed:</span> {when(c.noticeSentAt)}</p>}
        {c.chargedAt && <p><span className="text-[#9496a8]">Charged:</span> {when(c.chargedAt)}</p>}
        {c.paymentIntentId && <p className="break-all"><span className="text-[#9496a8]">Stripe:</span> {c.paymentIntentId}</p>}
        {c.failureReason && <p className="md:col-span-2 text-red-700">Failed: {c.failureReason}</p>}
        {c.paymentLinkUrl && c.status !== "charged" && c.status !== "waived" && (
          <p className="md:col-span-2 break-all">
            <span className="text-[#9496a8]">Payment link sent:</span>{" "}
            <a href={c.paymentLinkUrl} target="_blank" rel="noreferrer" className="text-[#7f85f7] underline">
              {c.paymentLinkUrl}
            </a>
          </p>
        )}
        {c.waiveNote && <p className="md:col-span-2"><span className="text-[#9496a8]">Waived:</span> {c.waiveNote}</p>}
      </div>

      {message && <p className="text-[12px] text-[#085041] bg-[#e1f5ee] rounded-[6px] p-2 mt-3">{message}</p>}
      {error && <p className="text-[12px] text-red-700 bg-red-50 rounded-[6px] p-2 mt-3">{error}</p>}

      {mode === "none" && (canCharge || canWaive) && (
        <div className="flex flex-wrap gap-2 mt-3">
          {c.status === "reported" && (
            <button disabled={busy} onClick={() => act({ action: "review" })} className={`${btn} border border-[#7f85f7] text-[#7f85f7]`}>
              Mark under review
            </button>
          )}
          {canCharge && (
            <button onClick={() => setMode("approve")} className={`${btn} bg-[#c62828] text-white`}>
              Approve &amp; charge excess
            </button>
          )}
          {canWaive && (
            <button onClick={() => setMode("waive")} className={`${btn} border border-[#e8e8f0] text-[#666]`}>
              Waive
            </button>
          )}
        </div>
      )}

      {mode === "approve" && (
        <div className="mt-3 border-t border-[#f0f0f8] pt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className={lbl}>Amount to charge (max {formatExcess(c.excessAmount)})</label>
            <input type="number" min={1} max={c.excessAmount} step="0.01" className={inp} value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <label className={lbl}>Reason shown to renter (optional)</label>
            <input
              className={inp}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={c.atFault === "yes" ? "At fault in the accident" : "Third-party details not provided"}
            />
          </div>
          <div className="md:col-span-2 flex gap-2">
            <button disabled={!amountOk} onClick={() => setMode("confirm")} className={`${btn} bg-[#c62828] text-white`}>
              Continue
            </button>
            <button onClick={() => setMode("none")} className={`${btn} border border-[#e8e8f0] text-[#666]`}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {mode === "confirm" && (
        <div className="mt-3 bg-red-50 border border-red-200 rounded-[10px] p-4">
          <p className="font-bold text-[14px] text-[#c62828] mb-2">Confirm Insurance Access Fee charge</p>
          <table className="text-[13px] mb-3">
            <tbody>
              <tr><td className="pr-4 text-[#666]">Renter</td><td className="font-semibold">{renter}</td></tr>
              <tr><td className="pr-4 text-[#666]">Card</td><td className="font-semibold">{cardText}</td></tr>
              <tr><td className="pr-4 text-[#666]">Amount</td><td className="font-semibold">{formatExcess(amountNum)} AUD</td></tr>
            </tbody>
          </table>
          <p className="text-[12px] text-[#444] mb-3">
            The renter is emailed a notice with the accident details, amount and reason first, then the
            card is charged once. If the bank declines or asks for authentication, they are emailed a
            payment link instead.
          </p>
          <div className="flex gap-2">
            <button
              disabled={busy}
              onClick={() => act({ action: "approve", amount: amountNum, reason })}
              className={`${btn} bg-[#c62828] text-white`}
            >
              {busy ? "Charging…" : `Yes, charge ${formatExcess(amountNum)}`}
            </button>
            <button disabled={busy} onClick={() => setMode("approve")} className={`${btn} border border-[#e8e8f0] text-[#666] bg-white`}>
              Back
            </button>
          </div>
        </div>
      )}

      {mode === "waive" && (
        <div className="mt-3 border-t border-[#f0f0f8] pt-3">
          <label className={lbl}>Why is it waived? *</label>
          <input className={inp} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Third party accepted fault, insurer confirmed" />
          <div className="flex gap-2 mt-2">
            <button disabled={busy || !note.trim()} onClick={() => act({ action: "waive", note })} className={`${btn} bg-[#1a1a2e] text-white`}>
              {busy ? "Saving…" : "Waive excess"}
            </button>
            <button onClick={() => setMode("none")} className={`${btn} border border-[#e8e8f0] text-[#666]`}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
