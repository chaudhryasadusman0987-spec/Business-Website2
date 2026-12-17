"use client"

import { useState, useEffect, useRef } from "react"
import dynamic from "next/dynamic"
import { X, ChevronLeft, ChevronRight, Check, Upload, Phone } from "lucide-react"
import ImageWithFallback from "@/components/ui/ImageWithFallback"
import {
  galleryImages,
  isBookable,
  paymentReference,
  vehicleAlt,
  type RentalVehicle,
} from "@/lib/vehicles"
import { getColourHex } from "@/lib/colourHex"
import {
  DEFAULT_LICENCE_STATE,
  LICENCE_RULES,
  UPLOAD_ACCEPT,
  validateDob,
  validateEmail,
  validateLicence,
  validateLicenceExpiry,
  validateMobile,
  validateRentalDob,
  validateRentalLicence,
  validateRequired,
  validateUpload,
  type FieldResult,
} from "@/lib/rental-validation"
import {
  BANK_NAME,
  BANK_ACCOUNT_NAME,
  BANK_BSB,
  BANK_ACCOUNT,
  BANK_PAYID,
  SITE_PHONE,
} from "@/data/site"
import { RENTAL_KEY_TERMS, chargeConsentSentence } from "@/lib/rental-terms"
import { DEFAULT_INSURANCE_EXCESS, formatExcessShort } from "@/lib/insurance-excess"
import { compressImage } from "@/lib/compressImage"
import { checkRent, type RentRange } from "@/lib/rental-rent"
import { bondChoices, resolveBond, type BondOption } from "@/lib/rental-bond"
import { recommendedBond as vehicleRecommendedBond } from "@/lib/vehicles"
// The /pure entry: the main "@stripe/stripe-js" entry injects stripe.js as a
// side effect of being imported, which loaded ~200 KB of Stripe on every page
// that prefetched the fleet. /pure only fetches it when loadStripe() runs.
import { loadStripe } from "@stripe/stripe-js/pure"
import {
  Elements,
  PaymentElement,
  useStripe,
  useElements,
} from "@stripe/react-stripe-js"

// Only downloaded for a logged-in admin.
const BookingLinkButton = dynamic(() => import("@/components/dashboard/BookingLinkButton"), { ssr: false })

// Stripe.js is fetched only once someone reaches the payment step, and never
// with an empty key — loadStripe("") throws on every car-rental page load.
const STRIPE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
let stripePromise: ReturnType<typeof loadStripe> | null = null
const getStripe = () => (STRIPE_KEY ? (stripePromise ??= loadStripe(STRIPE_KEY)) : null)

/** Opened from an admin booking link (/rent/[token]): rent and bond locked by the token. */
export interface ModalBookingLink {
  token: string
  bondMode: "fixed" | "choose"
  bondFixed: number | null
  /** What the admin already typed in, to fill the form with. */
  customer: { name: string; phone: string; email: string }
}

interface Props {
  vehicle: RentalVehicle | null
  onClose: () => void
  /** Step to open on. "Get on Rent" jumps straight past the photo gallery. */
  initialView?: "details" | "apply"
  /** Opens straight into the negotiation form on the Details step — set when
   *  the visitor clicked "Make an offer" on the vehicle card. */
  openToOffer?: boolean
  /** RENTAL_VERIFICATION_ENABLED (read server-side by the page). */
  verification?: boolean
  bookingLink?: ModalBookingLink
}

/** Id of the price offer this browser made on a vehicle, if any. */
function readOfferId(vehicleId: string): string {
  try {
    return localStorage.getItem(`rental-offer:${vehicleId}`) || ""
  } catch {
    return "" // localStorage unavailable
  }
}

const EMPTY_FORM = {
  firstName: "",
  lastName: "",
  licenceNumber: "",
  licenceState: DEFAULT_LICENCE_STATE,
  dob: "",
  licenceExpiry: "",
  address: "",
  phone: "",
  email: "",
}

type FormState = typeof EMPTY_FORM

function startingForm(link?: ModalBookingLink): FormState {
  if (!link) return EMPTY_FORM
  const [firstName = "", ...rest] = link.customer.name.trim().split(/\s+/)
  return { ...EMPTY_FORM, firstName, lastName: rest.join(" "), phone: link.customer.phone, email: link.customer.email }
}

/** What /api/rental-payment/create-setup returns for the card / BECS checkout. */
interface CheckoutInfo {
  rentalId: string
  paymentIntentId: string
  becsAllowed: boolean
  weeklyRate: number
  bondAmount: number
  totalToday: number
  /** Weekday the weekly charge falls on. */
  weekday: string
  /** What the renter may change the rent to, or null when we already set it. */
  rentRange: RentRange | null
  termsVersion: string
}

/** /api/rental-application/* — the saved application and its step status. */
interface StepInfo {
  state: "todo" | "done" | "failed" | "waiting"
  at: string | null
}
interface AppInfo {
  rentalId: string
  vehicleId: string
  status: string
  form: Omit<FormState, never>
  weeklyRate: number
  steps: Record<"details" | "identity" | "licence" | "signed" | "paid", StepInfo>
  identityMessage: string | null
}

/** Where a saved application picks up again. */
function nextViewFor(a: AppInfo): "verify" | "sign" | "payment" {
  if (a.steps.identity.state !== "done" || a.steps.licence.state !== "done") return "verify"
  if (a.steps.signed.state !== "done") return "sign"
  return "payment"
}

const STEPS = ["details", "apply", "verify", "sign", "payment"] as const
type View = (typeof STEPS)[number]
const LEGACY_STEPS: readonly View[] = ["details", "apply", "payment"]

const STEP_LABELS: Record<View, string> = {
  details: "Car",
  apply: "Your Details",
  verify: "Licence",
  sign: "Sign",
  payment: "Payment",
}

/**
 * Format rules for the application step, in display order. Each returns a
 * FieldResult; the tidied `value` is written back to the form so what gets
 * submitted is normalised (mobile spaced as 04XX XXX XXX, licence upper-cased).
 */
type ApplyCheck = { field: keyof FormState; check: (form: FormState) => FieldResult }

/** RENTAL_VERIFICATION_ENABLED off: the original application checks. */
const LEGACY_CHECKS: ApplyCheck[] = [
  { field: "firstName", check: (f) => validateRequired(f.firstName, "First name") },
  { field: "lastName", check: (f) => validateRequired(f.lastName, "Last name") },
  { field: "licenceNumber", check: (f) => validateLicence(f.licenceNumber, f.licenceState) },
  { field: "dob", check: (f) => validateDob(f.dob) },
  { field: "address", check: (f) => validateRequired(f.address, "Address", 6) },
  { field: "phone", check: (f) => validateMobile(f.phone) },
  { field: "email", check: (f) => validateEmail(f.email) },
]

/** RENTAL_VERIFICATION_ENABLED on: age 21–75, expiry, fake-number check. */
const APPLY_CHECKS: ApplyCheck[] = [
  { field: "firstName", check: (f) => validateRequired(f.firstName, "First name") },
  { field: "lastName", check: (f) => validateRequired(f.lastName, "Last name") },
  {
    field: "licenceNumber",
    check: (f) => validateRentalLicence(f.licenceNumber, f.licenceState),
  },
  { field: "licenceExpiry", check: (f) => validateLicenceExpiry(f.licenceExpiry) },
  { field: "dob", check: (f) => validateRentalDob(f.dob) },
  { field: "address", check: (f) => validateRequired(f.address, "Address", 6) },
  { field: "phone", check: (f) => validateMobile(f.phone) },
  { field: "email", check: (f) => validateEmail(f.email) },
]

export default function VehicleModal({
  vehicle,
  onClose,
  initialView = "details",
  openToOffer = false,
  verification = false,
  bookingLink,
}: Props) {
  const steps = verification ? STEPS : LEGACY_STEPS
  // A link has its own saved progress: an application started from the public
  // page for the same car has a different price.
  const appKey = bookingLink ? `rental-app:link:${bookingLink.token}` : `rental-app:${vehicle?.id}`
  const applyChecks = verification ? APPLY_CHECKS : LEGACY_CHECKS
  const [view, setView] = useState<View>(initialView)
  const [activeImg, setActiveImg] = useState(0)
  const [submitted, setSubmitted] = useState(false)
  // Direct-deposit step: the customer transfers first, then tells us they have.
  const [payConfirmed, setPayConfirmed] = useState(false)
  const [paySubmitting, setPaySubmitting] = useState(false)
  const [payError, setPayError] = useState("")
  // Card payment: which method the customer picked, and the Stripe PaymentIntent
  // for the card path once it has been created.
  // "card-bond" = choosing a bond amount before paying; "card-pay" = the Stripe
  // PaymentElement (setup + weekly subscription) is mounted.
  const [payMethod, setPayMethod] = useState<
    "card" | "card-bond" | "card-pay" | "deposit" | null
  >(null)
  // Optional: pay the 2-week bond online alongside the first week's rent.
  // Unchecked by default — the bond is then collected in person at pickup.
  const [includeBond, setIncludeBond] = useState(false)
  const [licenceFront, setLicenceFront] = useState<File | null>(null)
  const [licenceBack, setLicenceBack] = useState<File | null>(null)
  const [form, setForm] = useState(EMPTY_FORM)
  const [errors, setErrors] = useState<Record<string, string>>({})
  // Required before the customer can move from the application to payment —
  // the full lease agreement is signed later via the emailed signing link.
  // Legacy flow: required before moving from the application to payment.
  const [termsAgreed, setTermsAgreed] = useState(false)
  // ── Steps 1–4: saved application, licence verification, signing ──
  const [app, setApp] = useState<AppInfo | null>(null)
  const [appBusy, setAppBusy] = useState(false)
  const [appError, setAppError] = useState("")
  const [idBusy, setIdBusy] = useState(false)
  const [idMessage, setIdMessage] = useState<string | null>(null)
  const [agreement, setAgreement] = useState<{ text: string; hash: string } | null>(null)
  const [scrolledToEnd, setScrolledToEnd] = useState(false)
  const [signAgreed, setSignAgreed] = useState(false)
  const [signName, setSignName] = useState("")
  const [signBusy, setSignBusy] = useState(false)
  const [signError, setSignError] = useState("")
  const agreementBox = useRef<HTMLDivElement>(null)

  // ── Price negotiation ("Want to negotiate this price?") ──
  const [showOfferBox, setShowOfferBox] = useState(false)
  const [offerAmount, setOfferAmount] = useState("")
  const [offerName, setOfferName] = useState("")
  const [offerPhone, setOfferPhone] = useState("")
  const [offerEmail, setOfferEmail] = useState("")
  const [offerSubmitting, setOfferSubmitting] = useState(false)
  const [offerSent, setOfferSent] = useState(false)
  // Set once a negotiation this browser previously sent for this vehicle has
  // been approved by the owner — the approved rate then replaces the listed
  // weekly rate everywhere in the flow.
  const [approvedPrice, setApprovedPrice] = useState<number | null>(null)
  // Set alongside approvedPrice when the owner approved at a different price
  // than the customer asked for — a counter-offer, not a straight approval.
  const [counteredFrom, setCounteredFrom] = useState<number | null>(null)

  // ── Weekly subscription (card / BECS direct debit) ──
  const [bondOption, setBondOption] = useState<BondOption | null>(null)
  const [bondCustom, setBondCustom] = useState("")
  // "processing" = a BECS debit that is still clearing.
  const [paidStatus, setPaidStatus] = useState<"active" | "processing" | null>(null)
  const [setupClientSecret, setSetupClientSecret] = useState("")
  const [checkout, setCheckout] = useState<CheckoutInfo | null>(null)
  // Weekly rent the renter entered with "Change amount" (card / BECS).
  const [customRent, setCustomRent] = useState<number | null>(null)
  const [setupLoading, setSetupLoading] = useState(false)
  const [setupError, setSetupError] = useState("")

  // Reset every field when a different vehicle is opened.
  useEffect(() => {
    setView(initialView)
    setActiveImg(0)
    setSubmitted(false)
    setForm(startingForm(bookingLink))
    setErrors({})
    setLicenceFront(null)
    setLicenceBack(null)
    setPayConfirmed(false)
    setPaySubmitting(false)
    setPayError("")
    setPayMethod(null)
    setIncludeBond(bookingLink?.bondMode === "fixed" && Boolean(bookingLink.bondFixed))
    setShowOfferBox(false)
    setOfferAmount("")
    setOfferName("")
    setOfferPhone("")
    setOfferEmail("")
    setOfferSubmitting(false)
    setOfferSent(false)
    setApprovedPrice(null)
    setCounteredFrom(null)
    setTermsAgreed(false)
    setApp(null)
    setAppError("")
    setIdMessage(null)
    setAgreement(null)
    setScrolledToEnd(false)
    setSignAgreed(false)
    setSignName("")
    setSignError("")
    setBondOption(bookingLink?.bondMode === "fixed" ? "fixed" : null)
    setBondCustom("")
    setPaidStatus(null)
    setSetupClientSecret("")
    setCheckout(null)
    setCustomRent(null)
    setSetupLoading(false)
    setSetupError("")
  }, [vehicle?.id, initialView, bookingLink])

  // "Make an offer" on the vehicle card opens straight into the negotiation
  // form — this must run after the reset effect above (same render pass,
  // declared later) so it isn't immediately reset back to closed.
  useEffect(() => {
    if (openToOffer) setShowOfferBox(true)
  }, [openToOffer, vehicle?.id])

  // A customer who previously sent an offer for this vehicle from this browser
  // may come back to find it approved — pick that up so the approved rate
  // applies automatically rather than making them re-negotiate.
  useEffect(() => {
    // A booking link's price is locked — no negotiated rate applies.
    if (!vehicle || bookingLink) return
    const negId = readOfferId(vehicle.id)
    if (!negId) return
    fetch(`/api/rental-payment/negotiate-price?id=${encodeURIComponent(negId)}`)
      .then((r) => r.json())
      .then((data) => {
        const row = data.negotiations?.[0]
        if (row?.status === "approved" && row.approvedPrice) {
          setApprovedPrice(Number(row.approvedPrice))
          if (Number(row.approvedPrice) !== Number(row.offeredPrice)) {
            setCounteredFrom(Number(row.offeredPrice))
          }
        }
      })
      .catch(() => {
        /* keep listed price */
      })
  }, [vehicle, bookingLink])

  // Resume: this browser's saved application for this car, if still open.
  useEffect(() => {
    if (!vehicle || !verification) return
    let id = ""
    try {
      id = localStorage.getItem(appKey) || ""
    } catch {
      /* localStorage unavailable */
    }
    if (!id) return
    fetch(`/api/rental-application/status?id=${encodeURIComponent(id)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: AppInfo | null) => {
        if (data && data.status === "pending_payment" && data.vehicleId === vehicle.id) {
          setApp(data)
          setForm((f) => ({ ...f, ...data.form }))
          setIdMessage(data.identityMessage)
          setView((cur) => (cur === "apply" ? nextViewFor(data) : cur))
        } else {
          localStorage.removeItem(appKey)
        }
      })
      .catch(() => {})
  }, [vehicle, verification, appKey])

  // Step 4: load the agreement text when the Sign step opens.
  useEffect(() => {
    if (view !== "sign" || !app || agreement) return
    fetch(`/api/rental-application/agreement?id=${encodeURIComponent(app.rentalId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => (d.text ? setAgreement(d) : setSignError(d.error || "Could not load the agreement.")))
      .catch(() => setSignError("Could not load the agreement."))
  }, [view, app, agreement])

  // A short agreement that needs no scrolling counts as read to the end.
  useEffect(() => {
    const el = agreementBox.current
    if (el && agreement && el.scrollHeight <= el.clientHeight + 8) setScrolledToEnd(true)
  }, [agreement])

  // "Send booking link" shows here only for a logged-in admin. The API checks
  // the login again; this only decides whether to draw the button.
  const [isAdmin, setIsAdmin] = useState(false)
  const fromLink = Boolean(bookingLink)
  useEffect(() => {
    if (fromLink) return
    fetch("/api/admin/session", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setIsAdmin(d.role === "admin" || d.role === "rental"))
      .catch(() => {})
  }, [fromLink])

  // Lock body scroll while the modal is open.
  useEffect(() => {
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = ""
    }
  }, [])

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", fn)
    return () => window.removeEventListener("keydown", fn)
  }, [onClose])

  if (!vehicle) return null

  const v = vehicle
  // Main photo first, then the gallery. Always at least one entry so the
  // carousel renders its "photo coming soon" placeholder rather than nothing.
  const gallery = galleryImages(v)
  const imgs = gallery.length > 0 ? gallery : [""]
  const weeklyLabel =
    v.weeklyRate > 0 ? `$${v.weeklyRate.toLocaleString("en-AU")}` : null
  const bondLabel = v.bond > 0 ? `$${v.bond.toLocaleString("en-AU")}` : null

  // What the customer actually transfers up front. A vehicle with no published
  // rate falls back to 0, which the payment step renders as "TBC" rather than
  // asking anyone to deposit $0.00.
  // A saved application keeps the rent it was started (and signed) at.
  const weekly = app?.weeklyRate ?? (v.weeklyRate || 0)
  // Bank transfer's bond: 2 weeks' rent, or the amount a booking link locks in.
  const fixedBond = bookingLink?.bondMode === "fixed" ? Math.max(0, bookingLink.bondFixed ?? 0) : null
  const bond = fixedBond ?? weekly * 2
  // Rent-only by default. The bond is added only when the customer opts in.
  const totalFirst = includeBond ? weekly + bond : weekly

  // A negotiated rate approved by the owner replaces the listed rate for the
  // card / direct-debit subscription flow.
  const effectiveWeekly = app?.weeklyRate ?? customRent ?? approvedPrice ?? weekly
  // Bond options from the car's recommended bond. The server re-prices the
  // same choice itself; these figures are only for display.
  const recommendedBond = vehicleRecommendedBond(v)
  const bondOptions =
    fixedBond != null
      ? [{ option: "fixed" as BondOption, amount: fixedBond, label: fixedBond > 0 ? `$${fixedBond} bond (agreed)` : "No bond (agreed)" }]
      : bondChoices(recommendedBond)
  const bondCheck = !bondOption
    ? null
    : fixedBond != null
      ? ({ ok: true, option: "fixed", amount: fixedBond } as const)
      : resolveBond(recommendedBond, bondOption, bondCustom)
  const chosenBond = bondCheck?.ok ? bondCheck.amount : 0
  const cardTotalToday = effectiveWeekly + chosenBond

  // Bank-transfer reference: the rego, or an id-based code for a car with no
  // rego entered yet.
  const payRef = paymentReference(v)

  // The specification grid, in reading order down two columns. Blanks render
  // as an em dash rather than an empty cell — a car the owner has not filled
  // in yet still lines up with the rest.
  const specs: [string, string][] = [
    ["REGISTRATION", v.rego],
    ["VARIANT", v.variant],
    ["FUEL TYPE", v.fuelType],
    ["ENGINE", v.engine],
    ["TRANSMISSION", v.transmission],
    ["SEATS", v.seats > 0 ? `${v.seats} Seats` : ""],
    ["YEAR", String(v.year)],
    ["TYPE", v.type],
  ]

  // Licence guidance follows the selected state, so the customer is told the
  // expected format before they get an error rather than after.
  const licenceRule =
    LICENCE_RULES.find((r) => r.code === form.licenceState) ?? LICENCE_RULES[0]
  const licenceHint = `${licenceRule.code} — ${licenceRule.hint}`
  const licencePlaceholder =
    { QLD: "123456789", NSW: "12AB3456", VIC: "0123456789", SA: "A123BC", WA: "1234567", TAS: "AB12345", ACT: "1234567", NT: "123456" }[
      form.licenceState
    ] ?? "Licence number"

  const inp =
    "w-full border border-line rounded-input h-12 px-4 text-[14px] focus:border-brand-primary outline-none transition-colors"
  const lbl =
    "block text-[11px] font-semibold text-muted uppercase tracking-wider mb-1.5"
  const err = "text-red-500 text-[11px] mt-1"

  // Editing a field clears its error: keeping a red message under a box the
  // customer is actively fixing just nags them.
  const set = (k: keyof FormState, val: string | boolean) => {
    setForm((f) => ({ ...f, [k]: val }))
    setErrors((prev) => {
      if (!prev[k]) return prev
      const next = { ...prev }
      delete next[k]
      return next
    })
  }

  /** Re-check one field on blur, so mistakes surface before the Next click. */
  const checkField = (field: keyof FormState) => {
    const entry = applyChecks.find((c) => c.field === field)
    if (!entry) return
    // An empty field the customer has not filled in yet should not be scolded.
    if (!String(form[field] ?? "").trim()) return
    const result = entry.check(form)
    setErrors((prev) => {
      const next = { ...prev }
      if (result.ok) {
        delete next[field]
      } else {
        next[field] = result.error
      }
      return next
    })
    if (result.ok && result.value !== form[field]) {
      setForm((f) => ({ ...f, [field]: result.value }))
    }
  }

  const validateApply = () => {
    const e: Record<string, string> = {}
    const tidied: Partial<FormState> = {}

    for (const { field, check } of applyChecks) {
      const result: FieldResult = check(form)
      if (result.ok) tidied[field] = result.value as never
      else e[field] = result.error
    }


    // Legacy flow: both sides of the licence are the identity evidence a bank
    // asks for in a dispute. (Verification mode uses Stripe Identity instead.)
    if (!verification) {
      if (errors.licenceFront) e.licenceFront = errors.licenceFront
      else if (!licenceFront) e.licenceFront = "Upload the front of your licence"
      if (errors.licenceBack) e.licenceBack = errors.licenceBack
      else if (!licenceBack) e.licenceBack = "Upload the back of your licence"
    }

    if (Object.keys(tidied).length) setForm((f) => ({ ...f, ...tidied }))
    setErrors(e)
    return Object.keys(e).length === 0
  }

  const saveApp = (data: AppInfo) => {
    setApp(data)
    setIdMessage(data.identityMessage)
    try {
      localStorage.setItem(appKey, data.rentalId)
    } catch {
      /* localStorage unavailable — progress is still saved server-side */
    }
  }

  const refreshApp = async (): Promise<AppInfo | null> => {
    if (!app) return null
    const r = await fetch(`/api/rental-application/status?id=${encodeURIComponent(app.rentalId)}`, { cache: "no-store" })
    if (!r.ok) return null
    const data: AppInfo = await r.json()
    saveApp(data)
    return data
  }

  /** Step 1 — saves the details server-side (validated there too). */
  const submitDetails = async () => {
    if (!validateApply()) return
    setAppBusy(true)
    setAppError("")
    try {
      const res = await fetch("/api/rental-application/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          rentalId: app?.rentalId,
          vehicleId: v.id,
          negotiationId: readOfferId(v.id),
          bookingToken: bookingLink?.token,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        if (data.errors) setErrors(data.errors)
        setAppError(data.error || "Could not save your details.")
        return
      }
      saveApp(data)
      setAgreement(null) // details changed → the agreement text changes too
      setScrolledToEnd(false)
      setSignAgreed(false)
      setView(nextViewFor(data))
    } catch {
      setAppError("Could not save your details. Please try again.")
    } finally {
      setAppBusy(false)
    }
  }

  /** Step 2 — Stripe Identity licence + selfie check, then wait for the result. */
  const startIdentity = async () => {
    if (!app) return
    setIdBusy(true)
    setIdMessage(null)
    try {
      const res = await fetch("/api/rental-application/identity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rentalId: app.rentalId }),
      })
      const data = await res.json()
      if (!res.ok) {
        setIdMessage(data.error || "Licence verification isn't available right now.")
        return
      }
      if (data.clientSecret) {
        const stripe = await getStripe()
        if (!stripe) {
          setIdMessage("Licence verification isn't available right now. Please call us.")
          return
        }
        const { error } = await stripe.verifyIdentity(data.clientSecret)
        if (error) {
          // Closed or refused before finishing: nothing to wait for.
          await refreshApp()
          if (error.code !== "session_cancelled") setIdMessage(error.message || null)
          return
        }
      }
      // The result takes a few seconds after the scan; poll for up to ~90s.
      for (let i = 0; i < 45; i++) {
        const a = await refreshApp()
        if (!a || a.steps.identity.state === "done" || a.steps.identity.state === "failed") break
        await new Promise((r) => setTimeout(r, 2000))
      }
    } catch {
      setIdMessage("Something went wrong. Please try again.")
    } finally {
      setIdBusy(false)
    }
  }

  /** Step 4 — sign the agreement. */
  const submitSignature = async () => {
    if (!app || !agreement) return
    setSignBusy(true)
    setSignError("")
    try {
      const res = await fetch("/api/rental-application/sign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rentalId: app.rentalId,
          typedName: signName,
          agreed: signAgreed,
          scrolledToEnd,
          hash: agreement.hash,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        if (res.status === 409) {
          setAgreement(null)
          setScrolledToEnd(false)
          setSignAgreed(false)
        }
        setSignError(data.error || "Could not record your signature.")
        return
      }
      await refreshApp()
      setView("payment")
    } catch {
      setSignError("Could not record your signature. Please try again.")
    } finally {
      setSignBusy(false)
    }
  }

  /**
   * Direct deposit only — no card details are collected anywhere in this flow.
   * The customer transfers first and this posts their claim, which the owner
   * verifies against the bank account before releasing the vehicle.
   */
  const handleSubmit = async () => {
    if (!payConfirmed) {
      setPayError("Please confirm you have made the transfer.")
      return
    }
    setPaySubmitting(true)
    setPayError("")
    try {
      const fd = new FormData()
      Object.entries(form).forEach(([k, val]) => fd.append(k, String(val)))
      fd.append("vehicleId", v.id)
      fd.append("vehicleName", v.name)
      fd.append("paymentMethod", "direct-deposit")
      fd.append("weeklyRent", String(weekly))
      fd.append("bondAmount", includeBond ? String(bond) : "0")
      fd.append("bondPaidOnline", String(includeBond))
      fd.append("totalAmount", String(totalFirst))
      fd.append("paymentStatus", "transfer-claimed")
      if (app) fd.append("applicationId", app.rentalId)
      if (bookingLink) fd.append("bookingToken", bookingLink.token)
      if (licenceFront) fd.append("licenceFront", licenceFront)
      if (licenceBack) fd.append("licenceBack", licenceBack)

      const res = await fetch("/api/rental-application", {
        method: "POST",
        body: fd,
      })
      if (res.status === 409) {
        // Booking link expired, cancelled or already used: say which.
        const data = await res.json().catch(() => ({}))
        setPayError(data.error || `Submission failed. Please call us on ${SITE_PHONE}`)
        return
      }
      if (!res.ok) throw new Error(`Request failed (${res.status})`)
      setSubmitted(true)
      try {
        localStorage.removeItem(appKey)
      } catch {}
    } catch (e) {
      console.error(e)
      setPayError(`Submission failed. Please call us on ${SITE_PHONE}`)
    } finally {
      setPaySubmitting(false)
    }
  }

  /** Card / direct debit now sets up a weekly subscription rather than a
   *  one-off charge — first step is picking a bond option. */
  const handleSelectCard = () => {
    setSetupError("")
    setPayMethod("card-bond")
  }

  /** Records the application (priced server-side), uploads both sides of the
   *  licence against it, then switches to the card/BECS form. */
  const handleContinueToCardPayment = async () => {
    setSetupError("")
    if (!bondCheck) {
      setSetupError("Please choose a bond option.")
      return
    }
    if (!bondCheck.ok) {
      setSetupError(bondCheck.error)
      return
    }
    setSetupLoading(true)
    try {
      const res = await fetch("/api/rental-payment/create-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(verification
            ? // The server prices everything from the signed application.
              { rentalId: app?.rentalId }
            : {
                ...form,
                vehicleId: v.id,
                // Priced server-side: an approved offer or booking link is
                // looked up by id, never a rate sent from here.
                negotiationId: readOfferId(v.id),
                bookingToken: bookingLink?.token,
                weeklyRent: customRent ?? undefined,
              }),
          bondOption,
          bondCustomAmount: bondOption === "custom" ? bondCustom.trim() : undefined,
        }),
      })
      const data = await res.json()
      if (data.error) {
        setSetupError(data.error)
        return
      }

      if (!verification) {
        for (const [side, file] of [
          ["front", licenceFront],
          ["back", licenceBack],
        ] as const) {
          if (!file) throw new Error("licence")
          const fd = new FormData()
          fd.append("rentalId", data.rentalId)
          fd.append("side", side)
          fd.append("file", await compressImage(file))
          const up = await fetch("/api/rental-payment/licence", { method: "POST", body: fd })
          if (!up.ok) {
            const upData = await up.json().catch(() => ({}))
            setSetupError(upData.error || `Could not upload the ${side} of your licence.`)
            return
          }
        }
      }

      setSetupClientSecret(data.clientSecret)
      setCheckout({
        rentalId: data.rentalId,
        paymentIntentId: data.paymentIntentId,
        becsAllowed: Boolean(data.becsAllowed),
        weeklyRate: Number(data.weeklyRate),
        bondAmount: Number(data.bondAmount),
        totalToday: Number(data.totalToday),
        weekday: String(data.weekday),
        rentRange: data.rentRange ?? null,
        termsVersion: data.termsVersion,
      })
      setPayMethod("card-pay")
    } catch {
      setSetupError(
        "Could not load card payment. Please try direct deposit instead."
      )
    } finally {
      setSetupLoading(false)
    }
  }

  /** Sends the customer's counter-offer to the owner for approval. */
  const handleSendOffer = async () => {
    const offered = Number(offerAmount)
    if (!offered || offered <= 0 || !offerName.trim() || !offerPhone.trim()) return
    setOfferSubmitting(true)
    try {
      const res = await fetch("/api/rental-payment/negotiate-price", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vehicleId: v.id,
          vehicleName: v.name,
          customerName: offerName.trim() || "Website Visitor",
          customerEmail: offerEmail.trim() || "not provided",
          customerPhone: offerPhone.trim() || "not provided",
          listedPrice: weekly,
          offeredPrice: offered,
        }),
      })
      const data = await res.json()
      if (data.id) {
        try {
          localStorage.setItem(`rental-offer:${v.id}`, data.id)
        } catch {
          /* localStorage unavailable — offer was still sent */
        }
      }
      setOfferSent(true)
    } catch {
      /* the owner still gets a call/text if the fetch itself failed to send */
      setOfferSent(true)
    } finally {
      setOfferSubmitting(false)
    }
  }

  const stepIndex = steps.indexOf(view)

  return (
    <div
      className="modal-backdrop fixed inset-0 z-[100] flex items-end lg:items-center justify-center p-0 lg:p-4"
      style={{ background: "rgba(0,0,0,0.75)" }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`${v.name} — rental details`}
    >
      <div
        className="modal-panel bg-white w-full lg:max-w-[860px] rounded-t-card lg:rounded-card max-h-[96vh] lg:max-h-[90vh] flex flex-col overflow-hidden shadow-card-hover on-light"
        onClick={(e) => e.stopPropagation()}
      >
        {/* ── Top bar — step indicator + close ── */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-line flex-shrink-0 bg-white z-10 on-light">
          <div className="flex items-center gap-2">
            {steps.map((s, i) => {
              const done = submitted || i < stepIndex
              return (
                <div key={s} className="flex items-center gap-1.5">
                  <div
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold transition-all ${
                      view === s && !submitted
                        ? "bg-brand-primary text-white"
                        : done
                          ? "bg-[#0f6e56] text-white"
                          : "bg-line text-muted"
                    }`}
                  >
                    {done ? <Check size={10} /> : i + 1}
                  </div>
                  <span
                    className={`text-[11px] hidden sm:block ${
                      view === s && !submitted
                        ? "text-accent font-semibold"
                        : "text-muted"
                    }`}
                  >
                    {STEP_LABELS[s]}
                  </span>
                  {i < steps.length - 1 && (
                    <div
                      className={`w-6 h-px ml-1 ${
                        done ? "bg-brand-primary" : "bg-line"
                      }`}
                    />
                  )}
                </div>
              )
            })}
          </div>

          <button
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full bg-line flex items-center justify-center hover:bg-brand-navy hover:text-white transition-all flex-shrink-0"
          >
            <X size={15} />
          </button>
        </div>

        {isAdmin && (
          <div className="flex items-center justify-between gap-3 px-5 py-2 border-b border-line bg-brand-tint flex-shrink-0 on-light">
            <p className="text-[12px] text-accent">Only admins see this</p>
            <BookingLinkButton vehicleId={v.id} />
          </div>
        )}

        {/* ── Scrollable content ── */}
        <div className="flex-1 overflow-y-auto">
          {/* ═══ VIEW 1 — DETAILS ═══ */}
          {view === "details" && !submitted && (
            <div className="view-in flex flex-col">
              {/* A — hero photo, full width */}
              <div
                className="relative w-full bg-brand-hero overflow-hidden on-dark"
                style={{ height: "clamp(220px, 40vw, 400px)" }}
              >
                <ImageWithFallback
                  key={imgs[activeImg]}
                  src={imgs[activeImg]}
                  alt={vehicleAlt(v)}
                  fill
                  className="object-cover object-center"
                  sizes="(max-width: 1024px) 100vw, 860px"
                  fallbackIcon="Car"
                  fallbackBg="#0d0d1a"
                  placeholderText="Photo coming soon"
                />

                {/* Keeps the name legible over a bright photo. */}
                <div className="absolute bottom-0 left-0 right-0 h-[110px] bg-gradient-to-t from-black/75 to-transparent pointer-events-none" />

                <div className="absolute bottom-4 left-5 right-16">
                  <p className="text-[#a9adfa] text-[11px] font-bold uppercase tracking-wider mb-1">
                    {v.sortOrder > 0 ? `#${v.sortOrder} · ` : ""}
                    {v.type}
                  </p>
                  <h2 className="text-white font-bold text-[18px] lg:text-[22px] leading-tight drop-shadow-lg">
                    {v.name}
                  </h2>
                </div>

                {isBookable(v) && (
                  <div className="absolute top-4 left-4 bg-[#0f6e56] text-white text-[11px] font-bold px-3 py-1.5 rounded-full flex items-center gap-1.5 shadow-card-hover">
                    <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse on-light" />
                    Available
                  </div>
                )}

                {/* The weekly rate still has to be on this screen — it is the
                    number the visitor came for and the one the owner sets. */}
                <div className="absolute top-4 right-4 bg-white/95 rounded-full px-3.5 py-1.5 shadow-card-hover">
                  {weeklyLabel ? (
                    <p className="text-[#1a1a2e] leading-none">
                      <span className="font-bold text-[16px] text-accent">
                        {weeklyLabel}
                      </span>
                      <span className="text-[11px] text-muted ml-1">
                        / week
                      </span>
                    </p>
                  ) : (
                    <p className="text-[11px] font-bold text-accent leading-none">
                      Ask us for the rate
                    </p>
                  )}
                </div>

                {imgs.length > 1 && (
                  <>
                    <div className="absolute bottom-4 right-4 bg-black/50 text-white text-[10px] px-2.5 py-1 rounded-full">
                      {activeImg + 1} / {imgs.length} photos
                    </div>
                    {activeImg > 0 && (
                      <button
                        onClick={() => setActiveImg((i) => Math.max(i - 1, 0))}
                        aria-label="Previous photo"
                        className="absolute left-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-white/80 shadow flex items-center justify-center hover:bg-white transition-all"
                      >
                        <ChevronLeft size={18} />
                      </button>
                    )}
                    {activeImg < imgs.length - 1 && (
                      <button
                        onClick={() =>
                          setActiveImg((i) => Math.min(i + 1, imgs.length - 1))
                        }
                        aria-label="Next photo"
                        className="absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-white/80 shadow flex items-center justify-center hover:bg-white transition-all"
                      >
                        <ChevronRight size={18} />
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* B — thumbnail strip */}
              {imgs.length > 1 && (
                <div className="flex gap-2 px-4 py-3 overflow-x-auto bg-surface border-b border-line on-light">
                  {imgs.map((img, i) => (
                    <button
                      key={i}
                      onClick={() => setActiveImg(i)}
                      aria-label={`View photo ${i + 1}`}
                      className={`relative flex-shrink-0 w-[80px] h-[56px] rounded-[8px] overflow-hidden border-2 transition-all ${
                        activeImg === i
                          ? "border-brand-primary opacity-100 scale-105"
                          : "border-transparent opacity-50 hover:opacity-80"
                      }`}
                    >
                      <ImageWithFallback
                        src={img}
                        alt={`${v.name} view ${i + 1}`}
                        fill
                        className="object-cover"
                        sizes="80px"
                        fallbackIcon="Car"
                        fallbackBg="#eeeeff"
                        placeholderText=""
                      />
                    </button>
                  ))}
                </div>
              )}

              {/* Price negotiation — offer a different weekly rate for the owner to approve.
                  Deliberately prominent: a full card, not a small text link, so it can't be missed. */}
              {weekly > 0 && approvedPrice == null && !bookingLink && (
                <div className="mx-5 mt-4">
                  {!showOfferBox ? (
                    <button
                      type="button"
                      onClick={() => setShowOfferBox(true)}
                      className="w-full flex items-center justify-center gap-2 bg-brand-tint border-2 border-[#d6d8f5] text-accent rounded-btn h-12 font-semibold text-[14px] hover:bg-[#e0deff] hover:border-brand-primary transition-all on-light"
                    >
                      <span className="text-[18px]">💬</span>
                      Think ${weekly.toLocaleString("en-AU")}/week is high?
                      Make an offer
                    </button>
                  ) : (
                    <div className="bg-surface border-2 border-brand-primary rounded-card p-4 on-light">
                      <p className="text-[14px] font-bold text-[#1a1a2e] mb-1">
                        Name your weekly price
                      </p>
                      <p className="text-[11px] text-muted mb-3">
                        We&apos;ll review it and reply within a few hours — by
                        phone, text or email.
                      </p>

                      {!offerSent ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex gap-2">
                            <div className="relative flex-1">
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted text-[14px]">
                                $
                              </span>
                              <input
                                type="number"
                                value={offerAmount}
                                onChange={(e) => setOfferAmount(e.target.value)}
                                placeholder={String(weekly - 10)}
                                className="w-full border border-[#e0deff] rounded-[8px] pl-7 pr-3 h-[42px] text-[14px] font-semibold outline-none focus:border-brand-primary"
                              />
                            </div>
                            <span className="flex items-center text-[13px] text-muted">
                              / week
                            </span>
                          </div>
                          <input
                            type="text"
                            value={offerName}
                            onChange={(e) => setOfferName(e.target.value)}
                            placeholder="Your name"
                            className="w-full border border-[#e0deff] rounded-input px-3 h-12 text-[13px] outline-none focus:border-brand-primary"
                          />
                          <input
                            type="tel"
                            value={offerPhone}
                            onChange={(e) => setOfferPhone(e.target.value)}
                            placeholder="Your phone number"
                            className="w-full border border-[#e0deff] rounded-input px-3 h-12 text-[13px] outline-none focus:border-brand-primary"
                          />
                          <input
                            type="email"
                            value={offerEmail}
                            onChange={(e) => setOfferEmail(e.target.value)}
                            placeholder="Your email (optional)"
                            className="w-full border border-[#e0deff] rounded-input px-3 h-12 text-[13px] outline-none focus:border-brand-primary"
                          />
                          <button
                            type="button"
                            disabled={
                              !offerAmount ||
                              !offerName.trim() ||
                              !offerPhone.trim() ||
                              offerSubmitting
                            }
                            onClick={handleSendOffer}
                            className="w-full bg-brand-primary text-white rounded-btn h-12 font-semibold text-[14px] hover:bg-brand-hover disabled:opacity-40 transition-all"
                          >
                            {offerSubmitting ? "Sending…" : "Send My Offer"}
                          </button>
                        </div>
                      ) : (
                        <div className="bg-[#e1f5ee] rounded-[10px] p-3 flex items-start gap-2">
                          <span className="text-[16px]">✅</span>
                          <div>
                            <p className="text-[13px] font-semibold text-[#085041]">
                              Offer sent!
                            </p>
                            <p className="text-[11px] text-[#085041] mt-0.5">
                              We&apos;ll call or text you at {offerPhone} soon.
                              You can also proceed with the listed price now
                              if you&apos;d rather not wait.
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {approvedPrice != null && counteredFrom == null && (
                <div className="mx-5 mt-4 bg-[#e1f5ee] border border-[#0f6e56] rounded-[10px] p-3">
                  <p className="text-[13px] text-[#085041] font-semibold">
                    ✅ Your offer of ${approvedPrice.toFixed(2)}/week was
                    approved — this rate will apply when you book.
                  </p>
                </div>
              )}

              {approvedPrice != null && counteredFrom != null && (
                <div className="mx-5 mt-4 bg-[#fff8e1] border border-[#f0c040] rounded-[10px] p-3">
                  <p className="text-[13px] text-[#7d5a00] font-semibold">
                    💬 Counter-offer: you asked for ${counteredFrom.toFixed(2)}
                    /week — we can do ${approvedPrice.toFixed(2)}/week. This
                    rate will apply if you book now.
                  </p>
                </div>
              )}

              {/* C + D — colour note and swatches */}
              {v.colours.length > 0 && (
                <>
                  <p className="text-[11px] text-muted italic px-5 pt-4 pb-1">
                    Vehicle colours may vary
                  </p>
                  <div className="px-5 pb-4">
                    <p className="text-[10px] font-bold text-muted uppercase tracking-wider mb-2">
                      Available Colours
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {v.colours.map((colour) => (
                        <span
                          key={colour}
                          className="text-[12px] font-medium text-muted bg-surface border border-line rounded-full px-3 py-1 flex items-center gap-1.5 on-light"
                        >
                          <span
                            className="w-3 h-3 rounded-full flex-shrink-0 border border-[#e0e0e0]"
                            style={{ background: getColourHex(colour) }}
                          />
                          {colour}
                        </span>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {/* E — specifications */}
              <div className="mx-4 mt-4 mb-4 border border-line rounded-card overflow-hidden">
                <div className="bg-surface px-5 py-3 border-b border-line on-light">
                  <p className="text-[11px] font-bold text-muted uppercase tracking-wider">
                    Vehicle Specifications
                  </p>
                </div>

                <div className="grid grid-cols-2">
                  {specs.map(([label, value], i) => (
                    <div
                      key={label}
                      className={`px-5 py-4 ${
                        i % 2 === 0 ? "border-r border-line" : ""
                      } ${
                        // Every row but the last gets a rule under it; the
                        // last row is two cells when the count is even.
                        i < specs.length - (specs.length % 2 === 0 ? 2 : 1)
                          ? "border-b border-line"
                          : ""
                      }`}
                    >
                      <p className="text-[10px] font-bold text-muted uppercase tracking-wider mb-1.5">
                        {label}
                      </p>
                      <p className="font-bold text-[14px] text-[#1a1a2e] leading-tight">
                        {value || "—"}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              {/* F — rental terms */}
              <div className="mx-4 mb-6 bg-surface rounded-card p-5 on-light">
                <p className="text-[11px] font-bold text-muted uppercase tracking-wider mb-4">
                  Rental Terms
                </p>
                <div className="grid grid-cols-2 gap-y-4">
                  {[
                    ["💰 Payment", "Weekly in advance"],
                    ["📅 Minimum", "4 weeks"],
                    // The real bond shows once the owner has set one.
                    [
                      "🔒 Bond",
                      bondLabel ? `${bondLabel}, refunded` : "Refundable at end",
                    ],
                    ["🛡️ Insurance Access Fee",`${formatExcessShort(v.insuranceExcess ?? DEFAULT_INSURANCE_EXCESS)} AUD`],
                    ["🚗 Roadside", "Included"],
                    ["🔧 Service", "Included"],
                  ].map(([k, val]) => (
                    <div key={k}>
                      <p className="text-[11px] text-muted">{k}</p>
                      <p className="text-[13px] font-semibold text-[#1a1a2e] mt-0.5">
                        {val}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ═══ VIEW 2 — APPLICATION ═══ */}
          {view === "apply" && !submitted && (
            <div className="view-in p-6 max-w-[640px] mx-auto">
              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">
                Your Details
              </h3>
              <p className="text-[13px] text-muted mb-4">
                Fill in your personal details. We will email you the rental quote
                with weekly pricing.
              </p>

              {/* Which car this application is for. */}
              <div className="bg-surface border border-line rounded-card px-4 py-3 mb-6 flex items-center justify-between gap-3 on-light">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold text-muted uppercase tracking-wider">
                    Selected vehicle
                  </p>
                  <p className="font-bold text-[14px] text-[#1a1a2e] truncate">
                    {v.name}
                  </p>
                  {v.rego && (
                    <p className="text-[12px] text-muted">Rego: {v.rego}</p>
                  )}
                </div>
                {weeklyLabel && (
                  <p className="text-[13px] font-bold text-accent flex-shrink-0">
                    {weeklyLabel} / week
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl} htmlFor="firstName">
                      First Name *
                    </label>
                    <input
                      id="firstName"
                      value={form.firstName}
                      onChange={(e) => set("firstName", e.target.value)}
                      onBlur={() => checkField("firstName")}
                      autoComplete="given-name"
                      className={inp}
                      placeholder="John"
                    />
                    {errors.firstName && <p className={err}>{errors.firstName}</p>}
                  </div>
                  <div>
                    <label className={lbl} htmlFor="lastName">
                      Last Name *
                    </label>
                    <input
                      id="lastName"
                      value={form.lastName}
                      onChange={(e) => set("lastName", e.target.value)}
                      onBlur={() => checkField("lastName")}
                      autoComplete="family-name"
                      className={inp}
                      placeholder="Smith"
                    />
                    {errors.lastName && <p className={err}>{errors.lastName}</p>}
                  </div>
                </div>

                {/* Licence state drives which number format is accepted —
                    Australia has no national format. */}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl} htmlFor="licenceState">
                      Licence Issued In *
                    </label>
                    <select
                      id="licenceState"
                      value={form.licenceState}
                      onChange={(e) => {
                        set("licenceState", e.target.value)
                        // The number is checked against the new state's rule.
                        setErrors((prev) => {
                          const next = { ...prev }
                          delete next.licenceNumber
                          return next
                        })
                      }}
                      className={`${inp} appearance-none`}
                    >
                      {LICENCE_RULES.map((r) => (
                        <option key={r.code} value={r.code}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={lbl} htmlFor="licenceNumber">
                      Driving Licence No. *
                    </label>
                    <input
                      id="licenceNumber"
                      value={form.licenceNumber}
                      onChange={(e) => set("licenceNumber", e.target.value)}
                      onBlur={() => checkField("licenceNumber")}
                      className={inp}
                      placeholder={licencePlaceholder}
                      inputMode={
                        form.licenceState === "QLD" ||
                        form.licenceState === "VIC" ||
                        form.licenceState === "WA" ||
                        form.licenceState === "ACT"
                          ? "numeric"
                          : "text"
                      }
                    />
                    {errors.licenceNumber ? (
                      <p className={err}>{errors.licenceNumber}</p>
                    ) : (
                      <p className="text-[10px] text-muted mt-1">
                        {licenceHint}
                      </p>
                    )}
                  </div>
                </div>

                <div>
                  <label className={lbl} htmlFor="dob">
                    Date of Birth *
                  </label>
                  <input
                    id="dob"
                    type="date"
                    value={form.dob}
                    onChange={(e) => set("dob", e.target.value)}
                    onBlur={() => checkField("dob")}
                    className={inp}
                  />
                  {errors.dob && <p className={err}>{errors.dob}</p>}
                </div>

                {verification && (
                <div>
                  <label className={lbl} htmlFor="licenceExpiry">
                    Licence Expiry Date *
                  </label>
                  <input
                    id="licenceExpiry"
                    type="date"
                    value={form.licenceExpiry}
                    onChange={(e) => set("licenceExpiry", e.target.value)}
                    onBlur={() => checkField("licenceExpiry")}
                    className={inp}
                  />
                  {errors.licenceExpiry && <p className={err}>{errors.licenceExpiry}</p>}
                </div>
                )}

                <div>
                  <label className={lbl} htmlFor="address">
                    Address *
                  </label>
                  <input
                    id="address"
                    value={form.address}
                    onChange={(e) => set("address", e.target.value)}
                    onBlur={() => checkField("address")}
                    autoComplete="street-address"
                    className={inp}
                    placeholder="123 Main St, Brisbane QLD 4000"
                  />
                  {errors.address && <p className={err}>{errors.address}</p>}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl} htmlFor="phone">
                      Mobile *
                    </label>
                    <input
                      id="phone"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel-national"
                      value={form.phone}
                      onChange={(e) => set("phone", e.target.value)}
                      onBlur={() => checkField("phone")}
                      className={inp}
                      placeholder="0412 345 678"
                    />
                    {errors.phone && <p className={err}>{errors.phone}</p>}
                  </div>
                  <div>
                    <label className={lbl} htmlFor="email">
                      Email *
                    </label>
                    <input
                      id="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      value={form.email}
                      onChange={(e) => set("email", e.target.value)}
                      onBlur={() => checkField("email")}
                      className={inp}
                      placeholder="john@email.com"
                    />
                    {errors.email && <p className={err}>{errors.email}</p>}
                  </div>
                </div>

                {/* Licence upload (legacy flow) — a <label htmlFor> opens the
                    hidden file input, so no ref juggling is needed inside the map. */}
                {!verification && (
                <div>
                  <span className={lbl}>Upload Driving Licence *</span>
                  <p className="text-[11px] text-muted -mt-1 mb-2">
                    JPG, PNG, WEBP, HEIC or PDF · up to 3MB each
                  </p>
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      {
                        id: "licenceFront",
                        label: "Front",
                        file: licenceFront,
                        setter: setLicenceFront,
                      },
                      {
                        id: "licenceBack",
                        label: "Back",
                        file: licenceBack,
                        setter: setLicenceBack,
                      },
                    ].map(({ id, label, file, setter }) => (
                      <div key={id}>
                        <input
                          id={id}
                          type="file"
                          accept={UPLOAD_ACCEPT}
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0] || null
                            // Check the format and size here rather than
                            // letting a bad file fail silently at the server:
                            // serverless request bodies are capped, and a
                            // .docx "photo" would just never arrive.
                            const result = f ? validateUpload(f) : null
                            if (result && !result.ok) {
                              setErrors((prev) => ({
                                ...prev,
                                [id]: result.error,
                              }))
                              e.target.value = ""
                              setter(null)
                              return
                            }
                            setErrors((prev) => {
                              const next = { ...prev }
                              delete next[id]
                              return next
                            })
                            setter(f)
                          }}
                        />
                        <label
                          htmlFor={id}
                          className={`block w-full border-2 border-dashed rounded-[10px] py-5 text-center cursor-pointer transition-all ${
                            file
                              ? "border-[#0f6e56] bg-[#e1f5ee]"
                              : "border-line hover:border-brand-primary bg-[#f9f9ff]"
                          }`}
                        >
                          <Upload
                            size={18}
                            className={`mx-auto mb-1 ${
                              file ? "text-[#0f6e56]" : "text-muted"
                            }`}
                          />
                          <span
                            className={`block text-[11px] font-medium px-2 truncate ${
                              file ? "text-[#0f6e56]" : "text-muted"
                            }`}
                          >
                            {file ? `✓ ${file.name}` : `${label} of licence`}
                          </span>
                        </label>
                        {errors[id] && <p className={err}>{errors[id]}</p>}
                      </div>
                    ))}
                  </div>
                </div>
                )}
              </div>

              {/* Condensed terms + required acknowledgement before the customer
                  can move on to payment. The full lease agreement is signed
                  separately, via the link emailed once the admin generates it. */}
              <div className="bg-surface rounded-card p-4 mt-6 mb-4 max-h-[180px] overflow-y-auto text-[12px] text-muted leading-relaxed on-light">
                <p className="font-semibold text-[#1a1a2e] mb-1">
                  Key Rental Terms
                </p>
                {RENTAL_KEY_TERMS.map((t) => (
                  <p key={t}>• {t}</p>
                ))}
                <a
                  href="/rental-terms"
                  target="_blank"
                  className="text-accent font-medium"
                >
                  Read full terms →
                </a>
              </div>

              {verification ? (
              <p className="mb-4 text-[12px] text-muted">
                Next we verify your driving licence with a quick photo and
                selfie, then you read and sign the full rental agreement.
              </p>
              ) : (
              <>
              <p className="mb-3 text-[13px] text-muted">
                By applying you agree to our{" "}
                <a href="/rental-terms" target="_blank" rel="noopener noreferrer" className="font-semibold text-accent underline">
                  Rental terms
                </a>
                .
              </p>
              <label className="flex items-start gap-3 cursor-pointer mb-4">
                <input
                  type="checkbox"
                  checked={termsAgreed}
                  onChange={(e) => setTermsAgreed(e.target.checked)}
                  className="mt-1 accent-[#7f85f7] w-4 h-4"
                />
                <span className="text-[12px] text-muted">
                  I have read and agree to the Pak Oz Rentals terms above and
                  understand a full lease agreement will be provided for
                  signature.
                </span>
              </label>

              </>
              )}

              {appError && (
                <div className="bg-red-50 border border-red-200 rounded-[10px] p-3 mb-4">
                  <p className="text-red-600 text-[13px]">{appError}</p>
                </div>
              )}

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setView("details")}
                  className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary hover:text-accent transition-all"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  disabled={verification ? appBusy : !termsAgreed}
                  onClick={() => {
                    if (verification) {
                      submitDetails()
                    } else if (validateApply()) {
                      setErrors({})
                      setView("payment")
                    }
                  }}
                  className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5] disabled:cursor-not-allowed transition-all"
                >
                  {verification ? (appBusy ? "Saving…" : "Next: Verify Licence →") : "Next: Payment →"}
                </button>
              </div>
            </div>
          )}

          {/* ═══ VIEW 3 — LICENCE VERIFICATION (Stripe Identity) + NUMBER CHECK ═══ */}
          {view === "verify" && !submitted && (
            <div className="view-in p-6 max-w-[600px] mx-auto">
              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">Verify your driving licence</h3>
              <p className="text-[13px] text-muted mb-5">
                Stripe Identity will ask you to photograph your physical driving
                licence and take a live selfie. It takes about 2 minutes. We
                then check the licence matches the details you entered.
              </p>
              <div className="bg-surface rounded-card p-4 mb-5 space-y-2 on-light">
                {[
                  ["Licence photo + live selfie verified", app?.steps.identity.state],
                  ["Licence number matches your licence", app?.steps.licence.state],
                ].map(([label, state]) => (
                  <div key={label} className="flex items-center gap-2 text-[13px]">
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold ${
                        state === "done"
                          ? "bg-[#0f6e56] text-white"
                          : state === "failed"
                            ? "bg-red-500 text-white"
                            : "bg-line text-muted"
                      }`}
                    >
                      {state === "done" ? "✓" : state === "failed" ? "!" : "•"}
                    </span>
                    <span className="text-[#1a1a2e]">{label}</span>
                    {state === "waiting" && <span className="text-muted text-[12px]">checking…</span>}
                  </div>
                ))}
              </div>

              {idMessage && (
                <div className="bg-red-50 border border-red-200 rounded-[10px] p-3 mb-4">
                  <p className="text-red-600 text-[13px]">{idMessage}</p>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="button"
                  onClick={() => setView("apply")}
                  disabled={idBusy}
                  className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary disabled:opacity-40"
                >
                  ← Edit my details
                </button>
                {app && nextViewFor(app) !== "verify" ? (
                  <button
                    type="button"
                    onClick={() => setView("sign")}
                    className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover"
                  >
                    Next: Read &amp; Sign →
                  </button>
                ) : app?.steps.identity.state === "waiting" && !idBusy ? (
                  <button
                    type="button"
                    onClick={() => refreshApp()}
                    className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover"
                  >
                    Check result again
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={startIdentity}
                    disabled={idBusy || !app}
                    className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5]"
                  >
                    {idBusy
                      ? "Verifying…"
                      : app?.steps.identity.state === "todo"
                        ? "Verify my licence"
                        : "Scan my licence again"}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ═══ VIEW 4 — READ & SIGN ═══ */}
          {view === "sign" && !submitted && (
            <div className="view-in p-6 max-w-[680px] mx-auto">
              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">Read &amp; sign your rental agreement</h3>
              <p className="text-[13px] text-muted mb-4">
                Scroll to the end to enable signing. You&apos;ll get a signed PDF copy by email.
              </p>
              <div
                ref={agreementBox}
                onScroll={(e) => {
                  const el = e.currentTarget
                  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 8) setScrolledToEnd(true)
                }}
                className="border-2 border-line rounded-card p-4 h-[340px] overflow-y-auto text-[12px] text-[#333] leading-relaxed bg-[#fcfcff] mb-4"
                aria-label="Rental agreement"
                tabIndex={0}
              >
                {!agreement ? (
                  <p className="text-muted">Loading agreement…</p>
                ) : (
                  agreement.text.split("\n").map((line, i) =>
                    line.startsWith("# ") ? (
                      <p key={i} className="font-bold text-[13px] text-[#1a1a2e] mt-3 mb-1">
                        {line.slice(2)}
                      </p>
                    ) : line.trim() ? (
                      <p key={i} className={i === 0 ? "font-bold text-[14px] text-[#1a1a2e]" : "mb-1"}>
                        {line}
                      </p>
                    ) : (
                      <div key={i} className="h-1" />
                    ),
                  )
                )}
              </div>

              <label className={`flex items-start gap-3 mb-3 ${scrolledToEnd ? "cursor-pointer" : "opacity-50"}`}>
                <input
                  type="checkbox"
                  checked={signAgreed}
                  disabled={!scrolledToEnd}
                  onChange={(e) => setSignAgreed(e.target.checked)}
                  className="mt-1 accent-[#7f85f7] w-4 h-4"
                />
                <span className="text-[13px] text-[#1a1a2e] font-medium">I have read and agree to this rental agreement</span>
              </label>
              <label className={lbl} htmlFor="signName">
                Type your full name as on your licence to sign *
              </label>
              <input
                id="signName"
                value={signName}
                onChange={(e) => setSignName(e.target.value)}
                autoComplete="name"
                className={`${inp} mb-4`}
                placeholder={app ? `${app.form.firstName} ${app.form.lastName}` : "Full name"}
              />
              {!scrolledToEnd && agreement && (
                <p className="text-[12px] text-muted mb-3">↓ Scroll to the end of the agreement to sign.</p>
              )}
              {signError && (
                <div className="bg-red-50 border border-red-200 rounded-[10px] p-3 mb-4">
                  <p className="text-red-600 text-[13px]">{signError}</p>
                </div>
              )}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setView("verify")}
                  disabled={signBusy}
                  className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary disabled:opacity-40"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  onClick={submitSignature}
                  disabled={!scrolledToEnd || !signAgreed || signName.trim().split(/\s+/).length < 2 || signBusy || !agreement}
                  className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5] disabled:cursor-not-allowed"
                >
                  {signBusy ? "Signing…" : "✍️ Sign agreement"}
                </button>
              </div>
            </div>
          )}

          {/* ═══ VIEW 3a — PAYMENT METHOD SELECTOR ═══ */}
          {view === "payment" && !submitted && !payMethod && (
            <div className="view-in p-6 max-w-[600px] mx-auto">
              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">
                Choose Payment Method
              </h3>
              <p className="text-[13px] text-muted mb-5">
                Your first payment covers 1 week&apos;s rent. You can also add
                the security bond now, or pay it in person when you pick up
                the vehicle.
              </p>

              {approvedPrice != null && counteredFrom == null && (
                <div className="bg-[#e1f5ee] border border-[#0f6e56] rounded-[10px] p-3 mb-4">
                  <p className="text-[13px] text-[#085041] font-semibold">
                    ✅ Your negotiated price of ${approvedPrice.toFixed(2)}/week
                    has been approved and will apply to your card / direct
                    debit subscription below.
                  </p>
                </div>
              )}

              {approvedPrice != null && counteredFrom != null && (
                <div className="bg-[#fff8e1] border border-[#f0c040] rounded-[10px] p-3 mb-4">
                  <p className="text-[13px] text-[#7d5a00] font-semibold">
                    💬 Counter-offer: you asked for ${counteredFrom.toFixed(2)}
                    /week — we can do ${approvedPrice.toFixed(2)}/week. This
                    rate will apply to your card / direct debit subscription
                    below.
                  </p>
                </div>
              )}

              <p className="text-[13px] text-muted mb-4">
                <strong className="text-[#1a1a2e]">Direct debit / card:</strong> choose your
                bond on the next screen (no bond, a preset or your own amount) and
                see today&apos;s total before you pay.
              </p>

              {/* Bond toggle card — bank transfer only; card / BECS choose on the next screen */}
              <div className={`bg-surface border border-line rounded-card p-4 mb-5 on-light ${fixedBond === 0 ? "hidden" : ""}`}>
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeBond}
                    disabled={fixedBond != null}
                    onChange={(e) => setIncludeBond(e.target.checked)}
                    className="mt-1 flex-shrink-0 accent-[#7f85f7] w-4 h-4"
                  />
                  <div className="flex-1">
                    <p className="font-semibold text-[14px] text-[#1a1a2e]">
                      {fixedBond != null ? "Bank transfer: agreed security bond" : "Bank transfer: also pay security bond now"}
                      <span className="text-[#0f6e56] font-bold ml-2">
                        +${bond.toFixed(2)}
                      </span>
                    </p>
                    <p className="text-[12px] text-muted mt-1 leading-relaxed">
                      {fixedBond != null
                        ? "Refundable, as agreed for this booking."
                        : "Optional. 2 weeks rent as a refundable bond. If you skip this now, we will collect the bond in person when you pick up the vehicle — no online payment required today."}
                    </p>
                  </div>
                </label>
              </div>

              {/* Live total preview */}
              <div className="bg-brand-tint rounded-card p-4 mb-5 flex items-center justify-between on-light">
                <div>
                  <p className="text-[11px] font-semibold text-accent uppercase tracking-wider">
                    Paying today by bank transfer
                  </p>
                  <p className="text-[11px] text-accent mt-0.5">
                    {includeBond ? "1 week rent + bond" : "1 week rent only"}
                  </p>
                </div>
                <p className="font-bold text-[22px] text-accent">
                  ${totalFirst.toFixed(2)}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
                <button
                  type="button"
                  onClick={handleSelectCard}
                  className="border-2 border-line rounded-card p-5 text-left hover:border-brand-primary transition-all duration-200 disabled:opacity-50"
                >
                  <div className="text-[28px] mb-2">💳</div>
                  <p className="font-bold text-[15px] text-[#1a1a2e] mb-1">
                    Direct Debit / Card
                    <span className="ml-2 align-middle text-[10px] font-bold uppercase tracking-wider bg-[#e1f5ee] text-[#0f6e56] px-2 py-0.5 rounded-full">
                      Preferred
                    </span>
                  </p>
                  <p className="text-[12px] text-muted mb-3">
                    Weekly auto-billed from your bank account, or by Visa,
                    Mastercard or Amex.
                  </p>
                  <div className="flex gap-1">
                    {["VISA", "MC", "AMEX"].map((c) => (
                      <span
                        key={c}
                        className="text-[9px] font-bold bg-surface border border-line rounded-[3px] px-1.5 py-0.5 text-muted on-light"
                      >
                        {c}
                      </span>
                    ))}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setPayMethod("deposit")}
                  className="border-2 border-line rounded-card p-5 text-left hover:border-brand-primary transition-all duration-200"
                >
                  <div className="text-[28px] mb-2">🏦</div>
                  <p className="font-bold text-[15px] text-[#1a1a2e] mb-1">
                    Bank Transfer
                  </p>
                  <p className="text-[12px] text-muted mb-3">
                    Direct deposit or PayID. We confirm receipt manually.
                  </p>
                  <span className="text-[11px] text-accent font-medium">
                    View bank details →
                  </span>
                </button>
              </div>

              {!includeBond && fixedBond !== 0 && (
                <div className="bg-[#fff8e1] border border-[#f0c040] rounded-[10px] p-3 mb-4">
                  <p className="text-[12px] text-[#7d5a00]">
                    💡 Bank transfer: the bond (${bond.toFixed(2)}) will be collected
                    in person, in cash or card, when you pick up the vehicle.
                  </p>
                </div>
              )}

              <button
                type="button"
                onClick={() => setView(verification ? "sign" : "apply")}
                className="text-[13px] text-muted hover:text-accent transition-colors"
              >
                {verification ? "← Back to agreement" : "← Back to details"}
              </button>
            </div>
          )}

          {/* ═══ VIEW 3b — BOND SELECTOR (card / direct debit) ═══ */}
          {view === "payment" && !submitted && payMethod === "card-bond" && (
            <div className="view-in p-6 max-w-[600px] mx-auto">
              <button
                type="button"
                onClick={() => setPayMethod(null)}
                className="text-[13px] text-muted hover:text-accent mb-4 flex items-center gap-1"
              >
                ← Choose different method
              </button>

              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">
                Security Bond
              </h3>
              <p className="text-[13px] text-muted mb-5">
                Choose how much refundable bond to pay today — the same
                options apply to card and bank direct debit. After today,
                ${effectiveWeekly.toFixed(2)} is charged every week.
              </p>

              <div className="flex flex-col gap-2.5 mb-5" role="radiogroup" aria-label="Bond">
                {[
                  ...bondOptions.map((o) => ({ val: o.option, label: o.label })),
                  ...(recommendedBond > 0 && fixedBond == null
                    ? [{ val: "custom" as BondOption, label: "Enter my own amount" }]
                    : []),
                ].map((opt) => (
                  <label
                    key={opt.val}
                    className={`flex items-center justify-between border-2 rounded-[10px] p-3 cursor-pointer transition-all ${
                      bondOption === opt.val
                        ? "border-brand-primary bg-brand-tint on-light"
                        : "border-line"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="bondOption"
                        checked={bondOption === opt.val}
                        onChange={() => {
                          setBondOption(opt.val)
                          setSetupError("")
                        }}
                        className="accent-[#7f85f7]"
                      />
                      <span className="text-[13px] font-medium">{opt.label}</span>
                    </div>
                  </label>
                ))}
                {bondOption === "custom" && (
                  <div className="pl-1">
                    <label htmlFor="bondCustom" className={lbl}>
                      Your bond amount (whole dollars, $0–${recommendedBond})
                    </label>
                    <div className="flex items-center gap-2">
                      <span className="text-[15px] font-semibold text-[#1a1a2e]">$</span>
                      <input
                        id="bondCustom"
                        inputMode="numeric"
                        value={bondCustom}
                        onChange={(e) => {
                          setBondCustom(e.target.value.replace(/[^0-9]/g, ""))
                          setSetupError("")
                        }}
                        className={`${inp} max-w-[160px]`}
                        placeholder="e.g. 150"
                      />
                    </div>
                    {bondCheck && !bondCheck.ok && bondCustom !== "" && (
                      <p className={err}>{bondCheck.error}</p>
                    )}
                  </div>
                )}
              </div>

              <div className="bg-brand-tint rounded-[10px] p-3 mb-2 on-light text-[13px] text-accent">
                {bondCheck?.ok ? (
                  <span className="font-semibold">
                    First week ${effectiveWeekly.toFixed(2)} + Bond ${chosenBond.toFixed(2)} ={" "}
                    <span className="font-bold text-[16px]">Total today ${cardTotalToday.toFixed(2)}</span>
                  </span>
                ) : (
                  <span>Choose a bond option to see today&apos;s total.</span>
                )}
              </div>
              <p className="text-[11px] text-muted mb-5">
                After today, ${effectiveWeekly.toFixed(2)} is charged every
                week until you return the car. The bond is refunded at the end
                of the rental.
              </p>

              {setupError && (
                <div className="bg-red-50 border border-red-200 rounded-[10px] p-3 mb-4">
                  <p className="text-red-600 text-[13px]">{setupError}</p>
                </div>
              )}

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setPayMethod(null)}
                  disabled={setupLoading}
                  className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary disabled:opacity-40 transition-all"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  onClick={handleContinueToCardPayment}
                  disabled={setupLoading || !bondCheck?.ok}
                  className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5] transition-all flex items-center justify-center gap-2"
                >
                  {setupLoading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      Loading...
                    </>
                  ) : (
                    "Continue to Payment →"
                  )}
                </button>
              </div>
            </div>
          )}

          {/* ═══ VIEW 3b2 — PAYMENT (card / BECS setup + weekly subscription) ═══ */}
          {view === "payment" &&
            !submitted &&
            payMethod === "card-pay" &&
            setupClientSecret &&
            checkout && (
              <Elements
                stripe={getStripe()}
                options={{
                  clientSecret: setupClientSecret,
                  appearance: {
                    theme: "stripe",
                    variables: {
                      colorPrimary: "#7f85f7",
                      borderRadius: "10px",
                      fontFamily: "Poppins, sans-serif",
                    },
                  },
                }}
              >
                <StripeSetupForm
                  signHere={!verification}
                  vehicle={v}
                  form={form}
                  checkout={checkout}
                  onSuccess={(status) => {
                    setPaidStatus(status)
                    setSubmitted(true)
                    try {
                      localStorage.removeItem(appKey)
                    } catch {}
                  }}
                  onBack={() => setPayMethod("card-bond")}
                  onRentChanged={(c) => {
                    setCustomRent(c.weeklyRate)
                    setCheckout(c)
                  }}
                  onSignAgain={async () => {
                    // The agreement states the rent: read and sign the new one.
                    await refreshApp()
                    setCheckout(null)
                    setPayMethod(null)
                    setAgreement(null)
                    setScrolledToEnd(false)
                    setSignAgreed(false)
                    setSignError("")
                    setView("sign")
                  }}
                />
              </Elements>
            )}

          {/* ═══ VIEW 3c — PAYMENT (direct deposit) ═══ */}
          {view === "payment" && !submitted && payMethod === "deposit" && (
            <div className="view-in p-6 max-w-[600px] mx-auto">
              <button
                type="button"
                onClick={() => setPayMethod(null)}
                className="text-[13px] text-muted hover:text-accent mb-4 flex items-center gap-1"
              >
                ← Choose different method
              </button>

              <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">
                Payment Details
              </h3>
              <p className="text-[13px] text-muted mb-5">
                Transfer your first payment via bank transfer or PayID. We
                confirm receipt and arrange pickup within 2 hours.
              </p>

              {/* Payment breakdown */}
              <div className="bg-surface border border-line rounded-card p-5 mb-5 on-light">
                <p className="text-[11px] font-bold text-muted uppercase tracking-wider mb-3">
                  Payment Breakdown
                </p>
                <div className="space-y-3">
                  <div className="flex justify-between items-center">
                    <div>
                      <p className="text-[14px] font-medium text-[#1a1a2e]">
                        First Week Rent
                      </p>
                      <p className="text-[11px] text-muted">
                        Paid weekly in advance thereafter
                      </p>
                    </div>
                    <p className="font-bold text-[16px] text-[#1a1a2e]">
                      {weekly > 0 ? `$${weekly.toFixed(2)}` : "TBC"}
                    </p>
                  </div>

                  {includeBond ? (
                    <div className="flex justify-between items-center">
                      <div>
                        <p className="text-[14px] font-medium text-[#1a1a2e]">
                          Security Bond
                          <span className="ml-2 bg-[#e1f5ee] text-[#0f6e56] text-[10px] font-bold px-2 py-0.5 rounded-full">
                            REFUNDABLE
                          </span>
                        </p>
                        <p className="text-[11px] text-muted">
                          {fixedBond != null ? "As agreed — included today" : "2 weeks rent — included today"}
                        </p>
                      </div>
                      <p className="font-bold text-[16px] text-[#1a1a2e]">
                        {bond > 0 ? `$${bond.toFixed(2)}` : "TBC"}
                      </p>
                    </div>
                  ) : (
                    <div className="flex justify-between items-center opacity-60">
                      <div>
                        <p className="text-[13px] text-muted italic">
                          Security Bond
                        </p>
                        <p className="text-[11px] text-muted">
                          {fixedBond === 0 ? "No bond for this booking" : "To be collected at pickup"}
                        </p>
                      </div>
                      <p className="text-[13px] text-muted italic">
                        ${bond.toFixed(2)}
                      </p>
                    </div>
                  )}

                  <div className="border-t border-line pt-3 mt-1 flex justify-between items-center">
                    <p className="font-bold text-[16px] text-[#1a1a2e]">
                      Total to Transfer Today
                    </p>
                    <p className="font-bold text-[22px] text-accent">
                      {totalFirst > 0
                        ? `$${totalFirst.toFixed(2)}`
                        : "Contact us"}
                    </p>
                  </div>
                </div>
              </div>

              {/* Bank transfer details */}
              <div className="bg-brand-navy rounded-card p-5 mb-5 on-dark">
                <div className="flex items-center gap-2 mb-4">
                  <span className="text-[18px]">🏦</span>
                  <p className="font-bold text-white text-[15px]">
                    Bank Transfer Details
                  </p>
                </div>

                <div className="space-y-2.5">
                  {[
                    ["Bank", BANK_NAME, "text-white"],
                    ["Account Name", BANK_ACCOUNT_NAME, "text-white"],
                    ["BSB", BANK_BSB, "text-accent"],
                    ["Account Number", BANK_ACCOUNT, "text-accent"],
                    ["Reference", payRef, "text-[#5dcaa5]"],
                  ].map(([label, value, colour]) => (
                    <div
                      key={label}
                      className="flex items-center justify-between py-2 border-b border-white/10 last:border-none"
                    >
                      <span className="text-[12px] text-muted">{label}</span>
                      <span className={`font-bold text-[14px] ${colour}`}>
                        {value}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="mt-4 bg-white/5 rounded-[10px] p-3">
                  <p className="text-[11px] text-[#f5a623] font-semibold flex items-center gap-1.5">
                    ⚠️ Important — Use this payment reference
                  </p>
                  <p className="text-[11px] text-muted mt-1">
                    Always use <strong className="text-white">{payRef}</strong>{" "}
                    as your payment reference so we can match your transfer
                    instantly.
                  </p>
                </div>
              </div>

              {/* PayID option */}
              <div className="bg-brand-tint rounded-card p-5 mb-5 on-light">
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-[18px]">⚡</span>
                  <p className="font-bold text-accent text-[15px]">
                    Pay Faster with PayID
                  </p>
                </div>
                <p className="text-[13px] text-accent mb-3">
                  Use PayID for instant transfer — no BSB or account number
                  needed.
                </p>
                <div className="bg-white rounded-[10px] p-3 flex items-center justify-between gap-3 on-light">
                  <div>
                    <p className="text-[11px] text-muted">PayID (ABN)</p>
                    <p className="font-bold text-[18px] text-accent">
                      {BANK_PAYID}
                    </p>
                    <p className="text-[11px] text-muted mt-0.5">
                      Registered to: {BANK_ACCOUNT_NAME}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(BANK_PAYID)
                    }}
                    className="bg-brand-primary text-white text-[11px] font-bold px-3 py-2 rounded-[8px] hover:bg-brand-hover transition-all flex-shrink-0"
                  >
                    Copy
                  </button>
                </div>
                <p className="text-[11px] text-muted mt-2">
                  ⚠️ Still use <strong>{payRef}</strong> as reference in your
                  PayID transfer description
                </p>
              </div>

              {/* Important notes */}
              <div className="bg-[#fff8e1] border border-[#f0c040] rounded-card p-4 mb-5">
                <p className="font-bold text-[13px] text-[#7d5a00] mb-2">
                  📋 Before you transfer:
                </p>
                <ul className="space-y-1.5">
                  {[
                    `Transfer the full amount of ${
                      totalFirst > 0 ? `$${totalFirst.toFixed(2)}` : "as quoted"
                    }`,
                    `Use ${payRef} as your reference`,
                    "Submit this form after transferring",
                    "We will confirm receipt by email",
                    "We call you within 2 hours of confirmation to arrange pickup",
                  ].map((note, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2 text-[12px] text-[#7d5a00]"
                    >
                      <span className="flex-shrink-0 mt-0.5">•</span>
                      {note}
                    </li>
                  ))}
                </ul>
              </div>

              {/* Confirmation checkbox */}
              <label className="flex items-start gap-3 cursor-pointer bg-[#f9f9ff] border border-line rounded-card p-4 mb-4 hover:border-brand-primary transition-colors">
                <input
                  type="checkbox"
                  checked={payConfirmed}
                  onChange={(e) => {
                    setPayConfirmed(e.target.checked)
                    if (e.target.checked) setPayError("")
                  }}
                  className="mt-0.5 flex-shrink-0 accent-[#7f85f7] w-4 h-4"
                />
                <span className="text-[13px] text-muted leading-relaxed">
                  I have transferred
                  {totalFirst > 0
                    ? ` $${totalFirst.toFixed(2)}`
                    : " the agreed amount"}{" "}
                  to the account above using <strong>{payRef}</strong> as the
                  reference, and I agree to the rental terms and conditions
                  including weekly payments and bond conditions.
                </span>
              </label>

              {payError && (
                <div className="bg-red-50 border border-red-200 rounded-[10px] p-3 mb-4">
                  <p className="text-red-600 text-[13px]">{payError}</p>
                </div>
              )}

              {/* Buttons */}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setView(verification ? "sign" : "apply")}
                  disabled={paySubmitting}
                  className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary hover:text-accent disabled:opacity-40 transition-all"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  disabled={!payConfirmed || paySubmitting}
                  onClick={handleSubmit}
                  className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5] disabled:cursor-not-allowed transition-all flex items-center justify-center gap-2"
                >
                  {paySubmitting ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      Submitting...
                    </>
                  ) : (
                    "✅ I've Transferred — Submit"
                  )}
                </button>
              </div>

              <p className="text-[11px] text-center text-muted mt-4">
                🔒 Your personal details are kept secure and never shared with
                third parties.
              </p>
            </div>
          )}

          {/* ═══ SUCCESS ═══ */}
          {submitted && (
            <div className="view-in p-8 text-center max-w-[480px] mx-auto">
              <div className="w-16 h-16 rounded-full bg-[#e1f5ee] flex items-center justify-center mx-auto mb-4">
                <Check size={32} className="text-[#0f6e56]" />
              </div>

              <h3 className="font-bold text-[22px] text-[#1a1a2e] mb-2">
                {payMethod === "card-pay"
                  ? paidStatus === "processing"
                    ? "Direct Debit Submitted ⏳"
                    : "Payment Successful! 🎉"
                  : "Application Submitted! 🎉"}
              </h3>

              <p className="text-muted text-[14px] leading-relaxed mb-5">
                Thank you <strong>{form.firstName}</strong>. We have received
                your {payMethod === "card-pay" ? "payment" : "application and transfer confirmation"}{" "}
                for <strong>{v.name}</strong>
                {v.rego ? ` (rego ${v.rego})` : ""}.
              </p>

              {/* What happens next */}
              <div className="bg-surface rounded-card p-4 text-left mb-4 on-light">
                <p className="font-bold text-[13px] text-[#1a1a2e] mb-3">
                  What happens next:
                </p>
                <div className="space-y-2.5">
                  {[
                    [
                      "1",
                      payMethod === "card-pay"
                        ? paidStatus === "processing"
                          ? "Your bank debit is processing (2–3 business days) — we email you when it clears"
                          : "Your payment has been confirmed"
                        : "We verify your bank transfer",
                    ],
                    ["2", `Email confirmation sent to ${form.email}`],
                    ["3", `We call you on ${form.phone} within 2 hours`],
                    ["4", "Vehicle pickup arranged"],
                  ].map(([num, text]) => (
                    <div key={num} className="flex items-start gap-3">
                      <div className="w-6 h-6 rounded-full flex-shrink-0 flex items-center justify-center text-[11px] font-bold text-white bg-brand-primary">
                        {num}
                      </div>
                      <p className="text-[13px] text-muted leading-snug pt-0.5">
                        {text}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              {/* Bank details reminder — only relevant if they still owe a
                  transfer; a card payer has already paid in full. */}
              {payMethod !== "card-pay" && (
                <div className="bg-[#fff8e1] border border-[#f0c040] rounded-card p-4 text-left mb-5">
                  <p className="text-[12px] font-bold text-[#7d5a00] mb-2">
                    ⚠️ If you haven&apos;t transferred yet:
                  </p>
                  <div className="space-y-1">
                    {[
                      ["BSB", BANK_BSB],
                      ["Account", BANK_ACCOUNT],
                      ["PayID (ABN)", BANK_PAYID],
                      ["Reference", payRef],
                      [
                        "Amount",
                        totalFirst > 0
                          ? `$${totalFirst.toFixed(2)}`
                          : "As quoted",
                      ],
                    ].map(([k, val]) => (
                      <div key={k} className="flex justify-between text-[12px]">
                        <span className="text-[#7d5a00]">{k}</span>
                        <span className="font-bold text-[#7d5a00]">{val}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <button
                onClick={onClose}
                className="w-full bg-[#0f6e56] text-white rounded-btn h-12 font-semibold text-[14px] hover:bg-[#085041] transition-all"
              >
                Close
              </button>

              <p className="text-[11px] text-muted mt-3">
                Questions? Call us:
                <a
                  href={`tel:${SITE_PHONE.replace(/\s/g, "")}`}
                  className="text-accent font-semibold ml-1"
                >
                  {SITE_PHONE}
                </a>
              </p>
            </div>
          )}
        </div>

        {/* ── Sticky actions — details step only; the other steps carry their
            own Back / Next pair at the end of the form. ── */}
        {view === "details" && !submitted && (
          <div className="flex-shrink-0 p-4 border-t border-line bg-white flex flex-col gap-2.5 on-light">
            <button
              onClick={() => setView(app ? nextViewFor(app) : "apply")}
              className="w-full bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover transition-all duration-200"
            >
              {app ? "Continue your booking" : "🚗 Get on Rent"}
            </button>
            <a
              href={`tel:${SITE_PHONE.replace(/\s/g, "")}`}
              className="flex items-center justify-center gap-2 border-2 border-line text-[#1a1a2e] rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary hover:text-accent transition-all duration-200"
            >
              <Phone size={15} />
              Call {SITE_PHONE}
            </a>
          </div>
        )}
      </div>
    </div>
  )
}

function StripeSetupForm({
  signHere,
  vehicle,
  form,
  checkout,
  onSuccess,
  onBack,
  onRentChanged,
  onSignAgain,
}: {
  /** Legacy flow: the typed-name signature happens here (no separate Sign step). */
  signHere: boolean
  vehicle: RentalVehicle
  form: FormState
  checkout: CheckoutInfo
  onSuccess: (status: "active" | "processing") => void
  onBack: () => void
  onRentChanged: (c: CheckoutInfo) => void
  /** Verification mode: the rent changed, so the agreement must be signed again. */
  onSignAgain: () => Promise<void>
}) {
  const stripe = useStripe()
  const elements = useElements()
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState("")
  // Which tab of the PaymentElement is selected — the cardholder name field
  // and the BECS bond rule depend on it.
  // Direct debit is the preferred method, so checkout opens on its tab
  // (see paymentMethodOrder).
  const [methodType, setMethodType] = useState(checkout.becsAllowed ? "au_becs_debit" : "card")
  const [cardholderName, setCardholderName] = useState("")
  const [consent, setConsent] = useState(false)
  const [typedName, setTypedName] = useState("")
  // Set once money has moved but finishing the booking failed — blocks a
  // second payment.
  const [paid, setPaid] = useState(false)

  const fmt = (n: number) => `$${n.toFixed(2)}`
  const { bondAmount, rentRange } = checkout
  const isBecs = methodType === "au_becs_debit"

  // "Change amount": null = closed. The summary follows what is being typed;
  // nothing is charged at it until the server has accepted it.
  const [rentDraft, setRentDraft] = useState<string | null>(null)
  const [rentBusy, setRentBusy] = useState(false)
  const [rentError, setRentError] = useState("")
  const draft = rentDraft != null && rentRange ? checkRent(rentRange, rentDraft) : null
  const weeklyRate = draft?.ok ? draft.amount : checkout.weeklyRate
  const totalToday = weeklyRate + bondAmount

  const saveRent = async (amount: number) => {
    if (amount === checkout.weeklyRate) {
      setRentDraft(null)
      return
    }
    setRentBusy(true)
    setRentError("")
    try {
      const res = await fetch("/api/rental-payment/change-rent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rentalId: checkout.rentalId,
          paymentIntentId: checkout.paymentIntentId,
          weeklyRent: amount,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setRentError(data.error || "Could not change the amount. Please try again.")
        return
      }
      if (data.resign) {
        await onSignAgain()
        return
      }
      // They agreed to the old amount, so they tick the box again.
      setConsent(false)
      setError("")
      setRentDraft(null)
      onRentChanged({ ...checkout, weeklyRate: data.weeklyRate, totalToday: data.totalToday })
      await elements?.fetchUpdates()
    } catch {
      setRentError("Could not change the amount. Please check your connection and try again.")
    } finally {
      setRentBusy(false)
    }
  }

  const handlePay = async () => {
    if (!stripe || !elements) return
    setError("")
    if (!isBecs && cardholderName.trim().length < 3) {
      setError("Enter the name exactly as it appears on your card.")
      return
    }
    if (!consent) {
      setError("Please tick the box to agree to the weekly charges.")
      return
    }
    if (signHere && !typedName.trim().includes(" ")) {
      setError("Please type your full name (first and last) to sign.")
      return
    }
    setProcessing(true)

    const { error: submitError } = await elements.submit()
    if (submitError) {
      setError(submitError.message || "")
      setProcessing(false)
      return
    }

    // Legacy flow: record the agreement before any card or bank details are
    // confirmed. (Verification mode signed the full agreement at Step 4.)
    if (signHere) {
      try {
        const res = await fetch("/api/rental-payment/accept-terms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rentalId: checkout.rentalId,
            typedName,
            agreed: consent,
            termsVersion: checkout.termsVersion,
          }),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          setError(data.error || "Could not record your agreement. Please try again.")
          setProcessing(false)
          return
        }
      } catch {
        setError("Could not record your agreement. Please try again.")
        setProcessing(false)
        return
      }
    }

    // One payment for today's total. 3D Secure is requested on every card
    // (see create-setup); Stripe.js shows the bank's check right here
    // (requires_action) and only returns once it is passed or failed. The
    // cardholder name is sent as typed — not copied from the application —
    // so the server can compare it with the licence name. BECS collects the
    // account holder's name in the PaymentElement itself.
    const { error: confirmError, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: {
        return_url: `${window.location.origin}/services/car-rental?payment=success`,
        ...(isBecs
          ? {}
          : {
              payment_method_data: {
                billing_details: {
                  name: cardholderName.trim(),
                  email: form.email,
                  phone: form.phone,
                },
              },
            }),
      },
      redirect: "if_required",
    })

    if (confirmError) {
      // A decline or failed 3D Secure leaves the payment open, so the renter
      // can fix the details or use another card and press Pay again.
      setError(friendlyPaymentError(confirmError))
      setProcessing(false)
      return
    }
    if (paymentIntent?.status !== "succeeded" && paymentIntent?.status !== "processing") {
      setError("Your bank didn't confirm the payment. Please try again or use another card.")
      setProcessing(false)
      return
    }

    try {
      const res = await fetch("/api/rental-payment/start-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rentalId: checkout.rentalId,
          paymentIntentId: paymentIntent.id,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.error) {
        // The money has moved; don't invite a second payment.
        setError(
          data.error ||
            `Your payment went through but we couldn't finish the booking. Please call us on ${SITE_PHONE}.`,
        )
        setPaid(true)
        setProcessing(false)
        return
      }
      onSuccess(data.status === "processing" ? "processing" : "active")
    } catch {
      setError(`Your payment went through but we couldn't finish the booking. Please call us on ${SITE_PHONE}.`)
      setPaid(true)
      setProcessing(false)
    }
  }

  const inp =
    "w-full border border-line rounded-input h-12 px-4 text-[14px] focus:border-brand-primary outline-none transition-colors"

  return (
    <div className="p-6 max-w-[600px] mx-auto">
      <h3 className="font-bold text-[20px] text-[#1a1a2e] mb-1">
        Secure Payment Details
      </h3>
      <p className="text-[13px] text-muted mb-5">
        Powered by Stripe — bank-grade encryption. We never see your card or
        bank details. Your bank will ask you to confirm the card.
      </p>

      <div className="bg-surface rounded-card p-5 mb-5 on-light">
        <p className="font-bold text-[14px] text-[#1a1a2e] mb-3">
          {vehicle.name}
        </p>
        <div className="space-y-2">
          <div className="flex justify-between text-[13px]">
            <span className="text-muted">
              1 week rent (today)
              {rentRange && rentDraft == null && (
                <button
                  type="button"
                  disabled={processing || paid}
                  onClick={() => {
                    setRentError("")
                    setRentDraft(String(Math.floor(checkout.weeklyRate)))
                  }}
                  className="ml-2 text-accent underline font-medium disabled:opacity-40"
                >
                  Change amount
                </button>
              )}
            </span>
            <span className="font-semibold text-[#1a1a2e]">{fmt(weeklyRate)}</span>
          </div>
          {rentRange && rentDraft != null && (
            <form
              className="bg-white border border-line rounded-[10px] p-3 on-light"
              onSubmit={(e) => {
                e.preventDefault()
                if (draft?.ok) saveRent(draft.amount)
              }}
            >
              <label htmlFor="agreedRent" className="block text-[13px] font-semibold text-[#1a1a2e] mb-1.5">
                Weekly rent agreed with Pak Oz
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[15px] font-semibold text-[#1a1a2e]">$</span>
                <input
                  id="agreedRent"
                  type="number"
                  inputMode="numeric"
                  step={1}
                  min={rentRange.min}
                  max={rentRange.max}
                  autoFocus
                  value={rentDraft}
                  disabled={rentBusy}
                  onChange={(e) => {
                    setRentDraft(e.target.value)
                    setRentError("")
                  }}
                  aria-describedby="agreedRentNote"
                  aria-invalid={draft?.ok === false}
                  className="w-[110px] border border-line rounded-input h-11 px-3 text-[15px] focus:border-brand-primary outline-none"
                />
                <button
                  type="submit"
                  disabled={rentBusy || !draft?.ok}
                  className="bg-brand-primary text-white rounded-btn h-11 px-4 font-semibold text-[13px] hover:bg-brand-hover disabled:bg-[#b0bec5]"
                >
                  {rentBusy ? "Updating..." : "Use this amount"}
                </button>
                <button
                  type="button"
                  disabled={rentBusy}
                  onClick={() => setRentDraft(null)}
                  className="text-[13px] text-muted underline h-11 px-1"
                >
                  Cancel
                </button>
              </div>
              {(rentError || draft?.ok === false) && (
                <p role="alert" className="text-red-600 text-[12px] font-medium mt-2">
                  {rentError || (draft?.ok === false ? draft.error : "")}
                </p>
              )}
              <p id="agreedRentNote" className="text-[12px] text-[#1a1a2e] mt-2">
                Only change this if you&apos;ve agreed a different price with us. Bookings with an unagreed price will
                be cancelled and refunded.
                {!signHere && " You'll sign the updated agreement before you pay."}
              </p>
              {checkout.weeklyRate !== rentRange.max && (
                <button
                  type="button"
                  disabled={rentBusy}
                  onClick={() => saveRent(rentRange.max)}
                  className="text-[12px] text-accent underline mt-2"
                >
                  Go back to the website price ({fmt(rentRange.max)})
                </button>
              )}
            </form>
          )}
          <div className="flex justify-between text-[13px]">
            <span className="text-muted">
              Bond
              {bondAmount > 0 && <span className="text-muted text-[11px] ml-1">refundable</span>}
            </span>
            <span className="font-semibold text-[#1a1a2e]">
              {bondAmount > 0 ? fmt(bondAmount) : "No bond"}
            </span>
          </div>
          <div className="border-t border-line pt-2 mt-2 flex justify-between">
            <span className="font-bold text-[15px] text-[#1a1a2e]">Total today</span>
            <span className="font-bold text-[18px] text-accent">{fmt(totalToday)}</span>
          </div>
          <p className="text-[12px] text-[#1a1a2e]">
            First week {fmt(weeklyRate)} + Bond {fmt(bondAmount)} = Total today {fmt(totalToday)}
          </p>
          <p className="text-[11px] text-muted">
            Then {fmt(weeklyRate)} auto-billed every week, starting 7 days from today. Shows on
            your statement as PAKOZ RENTAL.
          </p>
        </div>
      </div>

      {!isBecs && (
        <div className="mb-3">
          <label
            htmlFor="cardholderName"
            className="block text-[11px] font-semibold text-muted uppercase tracking-wider mb-1.5"
          >
            Name on card *
          </label>
          <input
            id="cardholderName"
            value={cardholderName}
            onChange={(e) => setCardholderName(e.target.value)}
            autoComplete="cc-name"
            className={inp}
            placeholder="As printed on the card"
          />
        </div>
      )}

      <div className="mb-4">
        {checkout.becsAllowed && (
          <div className="bg-[#e1f5ee] border border-[#0f6e56] rounded-[10px] p-3 mb-3">
            <p className="text-[13px] text-[#085041] font-semibold">
              ★ Direct debit — our preferred way to pay
            </p>
            <p className="text-[12px] text-[#085041] mt-0.5">
              Today&apos;s total and your weekly rent come straight out of your bank
              account. You can still pay by card using the Card tab.
            </p>
          </div>
        )}
        <PaymentElement
          options={{
            layout: "tabs",
            ...(checkout.becsAllowed
              ? { paymentMethodOrder: ["au_becs_debit", "card"] }
              : {}),
          }}
          onChange={(e) => setMethodType(e.value.type)}
        />
      </div>


      {/* The full agreement was signed at Step 4; this ticks the exact weekly
          amount and billing day before any payment details are confirmed. */}
      <div className="border-2 border-line rounded-card p-4 mb-4">
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            className="mt-1 flex-shrink-0 accent-[#7f85f7] w-4 h-4"
          />
          <span className="text-[13px] text-[#1a1a2e] font-medium leading-relaxed">
            {chargeConsentSentence(weeklyRate, checkout.weekday)}{" "}
            <a href="/rental-terms" target="_blank" className="text-accent underline">
              Read the rental terms
            </a>
          </span>
        </label>
        {signHere && (
          <>
            <label
              htmlFor="typedName"
              className="block text-[11px] font-semibold text-muted uppercase tracking-wider mt-4 mb-1.5"
            >
              Type your full name to sign *
            </label>
            <input
              id="typedName"
              value={typedName}
              onChange={(e) => setTypedName(e.target.value)}
              autoComplete="name"
              className={inp}
              placeholder={`${form.firstName} ${form.lastName}`.trim() || "Full name"}
            />
          </>
        )}
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-[10px] p-4 mb-4">
          <p className="text-red-600 text-[13px] font-medium">❌ {error}</p>
        </div>
      )}

      <div className="flex items-start gap-2 mb-5 bg-[#f0faf5] rounded-[10px] p-3">
        <span className="text-[16px]">🔒</span>
        <p className="text-[11px] text-[#085041] leading-relaxed">
          Processed securely by Stripe, PCI DSS Level 1 certified — the
          highest payment security standard available.
        </p>
      </div>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          disabled={processing || paid}
          className="flex-1 border-2 border-line text-muted rounded-btn h-12 font-semibold text-[14px] hover:border-brand-primary disabled:opacity-40 transition-all"
        >
          ← Back
        </button>
        <button
          type="button"
          onClick={handlePay}
          disabled={processing || paid || !stripe || !consent || rentDraft != null}
          className="flex-[2] bg-brand-primary text-white rounded-btn h-12 font-semibold text-[15px] hover:bg-brand-hover disabled:bg-[#b0bec5] transition-all flex items-center justify-center gap-2"
        >
          {processing ? (
            <>
              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              Processing...
            </>
          ) : (
            <>{rentDraft != null ? "Confirm the weekly rent first" : `🔒 Pay ${fmt(totalToday)} AUD`}</>
          )}
        </button>
      </div>
    </div>
  )
}

/** Plain-English message for a declined / failed card or bank payment. The
 *  PaymentIntent stays open, so the renter can retry or switch to another card
 *  or BECS on the same screen without starting over. */
function friendlyPaymentError(e: { type?: string; code?: string; decline_code?: string; message?: string }): string {
  const other = "try another card or pay by bank direct debit (BECS)"
  if (e.type === "validation_error") return e.message || "Please check your payment details."
  if (e.code === "payment_intent_authentication_failure") {
    return `Your bank's security check (3D Secure) wasn't completed. Please try again, or ${other}.`
  }
  switch (e.decline_code || e.code) {
    case "insufficient_funds":
      return `Your card was declined: insufficient funds. Please top up or ${other}.`
    case "expired_card":
      return `Your card was declined: it has expired. Please ${other}.`
    case "incorrect_cvc":
      return "Your card was declined: the security code (CVC) is incorrect. Please check it and try again."
    case "incorrect_number":
      return "Your card number is incorrect. Please check it and try again."
    case "lost_card":
    case "stolen_card":
    case "pickup_card":
      return `Your card was declined by your bank. Please ${other}.`
    case "card_velocity_exceeded":
      return `Your card was declined: you've reached your card's limit. Please ${other}.`
  }
  if (e.code === "card_declined" || e.type === "card_error") {
    return `Your card was declined by your bank. Please ${other}.`
  }
  return `${e.message || "The payment didn't go through."} Please try again, or ${other}.`
}
