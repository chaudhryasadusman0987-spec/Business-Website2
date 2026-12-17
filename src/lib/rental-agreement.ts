import { createHash } from "crypto"
import { PDFDocument, StandardFonts, rgb } from "pdf-lib"
import {
  COMPANY_ABN,
  COMPANY_ACN,
  COMPANY_LEGAL_LINE,
  COMPANY_LEGAL_NAME,
  RENTAL_BRAND,
  RENTAL_CONTACT_LINE,
  RENTAL_STREET_ADDRESS,
  SITE_EMAIL,
} from "@/data/site"
import { EXCESS_CHARGE_TERM, DEFAULT_INSURANCE_EXCESS } from "@/lib/insurance-excess"
import { licenceStateName } from "@/lib/rental-validation"
import { RENTAL_TERMS_VERSION } from "@/lib/rental-terms"
import { getBookingLink, getVehicle, type RentalAgreement } from "@/lib/db"
import { recommendedBond } from "@/lib/vehicles"

// The rental agreement the renter reads and signs in Step 4 of the card /
// BECS booking. One plain-text document: shown in the scroll box, hashed
// (SHA-256) when signed, stored with the signature and rendered into the PDF.
// Lines starting "# " are headings. The clauses mirror /rental-terms and the
// lease PDF (generateLeaseAgreement.ts) — change all three together.

const money = (n: number) => `$${n.toFixed(2)} AUD`

function fmtDate(iso: string | null): string {
  if (!iso) return "—"
  const [y, m, d] = iso.split("-")
  return `${d}/${m}/${y}`
}

export function buildAgreementText(
  r: RentalAgreement,
  v: { recommendedBond: number; insuranceExcess?: number | null; fixedBond?: number | null },
): string {
  const excess = v.insuranceExcess || DEFAULT_INSURANCE_EXCESS
  const rec = Math.max(0, Math.floor(v.recommendedBond || 0))
  return [
    `${RENTAL_BRAND.toUpperCase()} — VEHICLE RENTAL AGREEMENT`,
    `Terms version ${RENTAL_TERMS_VERSION} · Booking reference ${r.id}`,
    "",
    "# Registered Owner",
    `${COMPANY_LEGAL_NAME} (trading as ${RENTAL_BRAND}) · ABN ${COMPANY_ABN} · ACN ${COMPANY_ACN}`,
    `${RENTAL_STREET_ADDRESS} · ${RENTAL_CONTACT_LINE} · ${SITE_EMAIL}`,
    "",
    "# Renter",
    `Name: ${r.customerName}`,
    `Date of birth: ${fmtDate(r.dob)}`,
    `Address: ${r.customerAddress ?? "—"}`,
    `Phone: ${r.customerPhone}`,
    `Email: ${r.customerEmail}`,
    `Driver licence: ${r.licenceNumber ?? "—"} (${licenceStateName(r.licenceState ?? "")}), expires ${fmtDate(r.licenceExpiry)}`,
    "",
    "# Vehicle",
    `${r.vehicleName} — registration ${r.vehicleRego}`,
    "Kilometres: unlimited, subject to the Prohibited Use terms below.",
    "",
    "# Charges",
    `Weekly rent: ${money(r.agreedWeeklyRate)}, paid weekly in advance. The first week is paid today. ` +
      `After that, ${money(r.agreedWeeklyRate)} is charged automatically to the card or bank account I pay with, ` +
      "every 7 days from the first payment, until the vehicle is returned and the rental is closed.",
    v.fixedBond != null && v.fixedBond > 0
      ? `Security bond: ${money(v.fixedBond)}, as agreed with the Owner, paid with the first week. ` +
        "The bond is refundable at the end of the rental, less any amounts owing under this agreement."
      : v.fixedBond == null && rec > 0
      ? `Security bond: I choose the bond at payment — no bond, or any whole-dollar amount up to the recommended ${money(rec)}. ` +
        "The amount I pay is shown on my receipt. The Owner may agree a weekly bond instalment with me. " +
        "The bond is refundable at the end of the rental, less any amounts owing under this agreement."
      : "Security bond: none.",
    `Insurance Access Fee (excess) for this vehicle: ${money(excess)} per incident. ${EXCESS_CHARGE_TERM}`,
    "Charges appear on bank statements as PAKOZ RENTAL. We email a reminder 2 days before each weekly charge and a receipt after it.",
    "",
    "# Rental Period",
    "The minimum rental period is 4 weeks. After that the agreement continues week to week until either party gives 1 week's written notice.",
    "If the Renter returns the vehicle before completing the 4-week minimum period, 50% of the remaining rent up to the 4-week mark is still payable, unless otherwise agreed in writing.",
    "",
    "# Damage to Vehicle",
    "You are responsible for any loss or damage to the vehicle during the rental, even if it is not your fault, subject to the exceptions set out below. The minimum amount payable is the Insurance Access Fee, plus any loss of rental income during the vehicle's repair period, per incident.",
    "",
    "# Prohibited Use",
    "Prohibited Use includes: driving recklessly or under the influence; driving on unsealed roads or failing to safeguard the vehicle; unauthorised drivers; using the vehicle for hire or reward (e.g. rideshare) without written consent; subletting or selling the vehicle; racing or track use; driving through floodwater or a natural disaster that could reasonably be avoided; driving outside a 100km radius of Brisbane without the Owner's permission. If loss or damage results from a Prohibited Use, the Insurance Access Fee cap does not apply and the Renter is responsible for the full value of the vehicle and any third-party property damage.",
    "",
    "# Personal Possessions",
    "The Owner is not responsible for any loss or damage to the Renter's or passengers' personal possessions left in the vehicle.",
    "",
    "# Roadside Assistance",
    "Provided for breakdowns that are not your fault. If assistance is needed for an issue that is your fault (e.g. flat battery, lost keys, punctured tyre), the Renter is responsible for that cost.",
    "",
    "# What Is Included",
    "Service and maintenance; comprehensive insurance (subject to the Insurance Access Fee); roadside assistance for faults not the Renter's fault; unlimited kilometres under normal use; full tank of fuel at pickup (if not returned full, refuelling is charged per the fees below).",
    "",
    "# What Is Not Included",
    "Unlisted or unauthorised drivers; fines, parking charges and tolls incurred during the rental; loss of income due to a breakdown that is the Renter's fault.",
    "",
    "# Termination",
    "After the minimum rental period, either party may terminate by giving 1 week's written notice. The Owner may terminate at any time with 24 hours' notice if rent or fees are overdue, if the Owner reasonably believes the Renter has breached or is likely to breach this agreement, or if there are reasonable grounds to believe the vehicle is being used for a Prohibited Use or is being abused. Clauses relating to liability for damage and loss survive termination.",
    "",
    "# Excess Liability — Fault and Non-Fault Accidents",
    "If you are AT FAULT, you are responsible for the full Insurance Access Fee plus any loss of rental income during repair. If you are NOT AT FAULT, you must provide sufficient third-party information (name, licence, registration, photos/video, and an admission of fault). If this is not provided or is insufficient, the Renter remains responsible for the Insurance Access Fee regardless of fault.",
    "",
    "# Fees",
    "Unpaid toll notice: $5 + toll amount. Infringement nomination: $10 + fine amount. Late payment fee: 22% of the amount owing (after 3 days overdue). Refuelling: $2.50 per litre. Key replacement: $400 per key. Early return fee: $400. Damage assessment admin fee: $20. Age excess (21–25): $500–$1,000. Inexperienced driver fee: $695 (licence held under 2 years).",
    "Drivers must be aged 21–75 and hold a current valid licence (not a learner's permit); international licences require a certified English translation. Only a driver nominated in writing by the Owner may drive the vehicle.",
    "",
    "# Return",
    "The vehicle must be returned to the agreed location on the date and time agreed. Late return starts a new rental period at the standard weekly rate. All personal belongings must be removed on return.",
    "",
    "# Repossession",
    "If the Renter fails to return the vehicle when required (other than due to theft or accident), the Owner will issue a written demand. If it is not returned within 24 hours, the Owner may take reasonable steps to recover the vehicle. The Renter remains liable for all rental charges, damage, towing, storage, loss of rental income and repossession costs.",
    "",
    "# Agreement",
    "Insurance covers Queensland only unless otherwise agreed in writing. The parties choose the addresses above as the addresses at which legal proceedings may be instituted.",
    "By typing my full name and signing below, I confirm I have read this whole agreement and agree to it, including the automatic weekly charges.",
  ].join("\n")
}

/** The agreement for this application now: the car's current bond and excess, or the booking link's agreed bond. */
export async function agreementTextFor(r: RentalAgreement): Promise<string> {
  const [vehicle, link] = await Promise.all([
    getVehicle(r.vehicleId),
    r.bookingToken ? getBookingLink(r.bookingToken) : null,
  ])
  return buildAgreementText(r, {
    recommendedBond: vehicle ? recommendedBond(vehicle) : 0,
    insuranceExcess: vehicle?.insuranceExcess,
    fixedBond: link?.bondMode === "fixed" ? Math.max(0, link.bondFixed ?? 0) : null,
  })
}

export function agreementHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** The signed agreement as a PDF: the exact text, then the signature record. */
export async function signedAgreementPdf(
  text: string,
  sig: { typedName: string; signedAt: string; ip: string | null; userAgent: string | null; hash: string },
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const size: [number, number] = [595, 842]
  const margin = 50
  const width = size[0] - margin * 2
  let page = pdf.addPage(size)
  let y = size[1] - margin

  // Standard PDF fonts are WinAnsi: swap the few characters they can't encode.
  const safe = (s: string) =>
    s.replace(/[–—]/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, "...")
      .replace(/·/g, "-").replace(/[^\x20-\x7E\xA0-\xFF]/g, "?")

  const write = (raw: string, f = font, sz = 9, gap = 3, color = rgb(0, 0, 0)) => {
    const words = safe(raw).split(" ")
    let line = ""
    const flush = () => {
      if (y < margin + sz) {
        page = pdf.addPage(size)
        y = size[1] - margin
      }
      page.drawText(line, { x: margin, y, size: sz, font: f, color })
      y -= sz + 4
    }
    for (const w of words) {
      const t = line ? `${line} ${w}` : w
      if (f.widthOfTextAtSize(t, sz) > width && line) {
        flush()
        line = w
      } else line = t
    }
    if (line) flush()
    y -= gap
  }

  for (const l of text.split("\n")) {
    if (!l.trim()) y -= 4
    else if (l.startsWith("# ")) {
      y -= 6
      write(l.slice(2), bold, 11, 2)
    } else if (l.includes("VEHICLE RENTAL AGREEMENT")) write(l, bold, 15, 4)
    else write(l)
  }

  y -= 12
  write("Electronic signature", bold, 12, 4)
  write(`Signed by: ${sig.typedName} (typed full name)`, font, 10)
  write(
    `Signed at: ${new Date(sig.signedAt).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })} (Brisbane time) / ${sig.signedAt} UTC`,
    font,
    10,
  )
  write(`IP address: ${sig.ip ?? "—"}`, font, 10)
  write(`Device: ${sig.userAgent ?? "—"}`, font, 8)
  write(`SHA-256 of agreement text: ${sig.hash}`, font, 8)
  write(
    "The renter scrolled through the full agreement, ticked \"I have read and agree\" and typed their full name, matching their identity-verified licence, as their signature.",
    font,
    8,
    3,
    rgb(0.35, 0.35, 0.35),
  )
  write(COMPANY_LEGAL_LINE, font, 8, 0, rgb(0.5, 0.5, 0.5))
  return pdf.save()
}
