import Link from "next/link"
import { Breadcrumbs, HubLink, RelatedServices } from "@/components/seo/InternalLinks"
import { getSpoke, serviceCrumbs } from "@/data/internal-links"
import {
  COMPANY_LEGAL_NAME,
  COMPANY_ABN,
  COMPANY_ACN,
  RENTAL_BRAND,
  RENTAL_CONTACT_LINE,
  RENTAL_STREET_ADDRESS,
  SITE_DOMAIN,
  SITE_EMAIL,
  SITE_FULL,
} from "@/data/site"
import { withSocial } from "@/lib/seo"
import { EXCESS_CHARGE_TERM } from "@/lib/insurance-excess"

const spoke = getSpoke("rental-terms")
const DOMAIN = SITE_DOMAIN.replace(/^https?:\/\//, "")

export const metadata = withSocial({
  alternates: { canonical: "/rental-terms" },
  title: "Car Rental Terms & Conditions",
  description:
    `Full terms and conditions for ${RENTAL_BRAND} vehicle hire in Brisbane.`,
})

function Section({
  title,
  id,
  children,
}: {
  title: string
  id?: string
  children: React.ReactNode
}) {
  return (
    <section id={id} className="mb-8 scroll-mt-24">
      <h2 className="font-bold text-[18px] text-[#1a1a2e] mb-3">{title}</h2>
      <div className="text-[14px] text-muted leading-relaxed space-y-3">
        {children}
      </div>
    </section>
  )
}

export default function RentalTermsPage() {
  return (
    <div className="min-h-screen bg-[#f5f5f8] py-12 px-4">
      <div className="max-w-[800px] mx-auto">
        <Breadcrumbs
          tone="light"
          crumbs={serviceCrumbs("car-rental", { name: "Rental Terms", href: "/rental-terms" })}
        />
      </div>
      <div className="max-w-[800px] mx-auto bg-white rounded-card p-8 lg:p-12 shadow-card on-light">
        <p className="text-[12px] font-bold text-accent uppercase tracking-wider mb-1">
          {RENTAL_BRAND} — A {SITE_FULL} Company
        </p>
        <h1 className="font-bold text-[28px] text-[#1a1a2e] mb-4">
          Vehicle Lease Agreement — Terms &amp; Conditions
        </h1>
        <p className="text-[14px] text-muted leading-relaxed mb-8">
          The full conditions you sign before driving away.
          <HubLink spoke={spoke} tone="light" />
        </p>

        <Section title="Registered Owner">
          <p>{COMPANY_LEGAL_NAME} (trading as {RENTAL_BRAND})</p>
          <p>
            ABN {COMPANY_ABN} · ACN {COMPANY_ACN}
          </p>
          <p>{RENTAL_STREET_ADDRESS}</p>
          <p>Contact: {RENTAL_CONTACT_LINE}</p>
          <p>
            Email:{" "}
            <a
              href={`mailto:${SITE_EMAIL}`}
              className="text-accent font-medium underline decoration-current/30 underline-offset-2 break-all"
            >
              {SITE_EMAIL}
            </a>
          </p>
          <p>
            Questions about these terms?{" "}
            <Link href="/contact" className="text-accent font-medium underline decoration-current/30 underline-offset-2 hover:text-accent">
              Send us a message
            </Link>
            .
          </p>
          <p className="text-[13px] text-muted italic">
            The parties choose the addresses stated in the signed agreement
            as their physical addresses at which legal proceedings may be
            instituted. Insurance covers Queensland only unless otherwise
            agreed in writing.
          </p>
        </Section>

        <Section title="Vehicle & Kilometre Allowance">
          <p>
            The vehicle and its registration, make, model, year, VIN and
            starting odometer reading are recorded in the signed agreement.
            Kilometres are unlimited, subject to the Prohibited Use terms
            below.
          </p>
        </Section>

        <Section title="Rental Terms">
          <p>
            Rent is charged weekly, in advance. Along with the weekly rent,
            a refundable security deposit and an insurance access fee (which
            covers your excess in the event of a claim) apply as set out in
            the signed agreement.
          </p>
          <p>
            The minimum rental period is 4 weeks. After the minimum period,
            the agreement continues on a week-to-week basis until either
            party gives 1 week&apos;s written notice.
          </p>
          <p>
            If the Rentee returns the vehicle before completing the 4-week
            minimum period, 50% of the remaining rent up to the 4-week mark
            is still payable to the Owner, unless otherwise agreed in
            writing.
          </p>
        </Section>

        <Section title="Rentee: Important Information">
          <p>
            <strong className="text-[#1a1a2e]">Damage to Vehicle —</strong>{" "}
            You are responsible for any loss or damage to the vehicle during
            the rental, even if it is not your fault, subject to the
            exceptions set out below. The minimum amount payable is the
            Insurance Access Fee, plus any loss of rental income during the
            vehicle&apos;s repair period, per incident.
          </p>
          <p>
            <strong className="text-[#1a1a2e]">Prohibited Use —</strong>{" "}
            Prohibited Use includes: driving recklessly or under the
            influence; driving on unsealed roads or failing to safeguard the
            vehicle; unauthorised drivers; using the vehicle for hire or
            reward (e.g. rideshare) without written consent; subletting or
            selling the vehicle; racing or track use; driving through
            floodwater or a natural disaster that could reasonably be
            avoided; driving outside a 100km radius of Brisbane without the
            Owner&apos;s permission. If loss or damage results from a
            Prohibited Use, the Insurance Access Fee cap does not apply and
            the Rentee is responsible for the full value of the vehicle and
            any third-party property damage.
          </p>
          <p>
            <strong className="text-[#1a1a2e]">
              Personal Possessions —
            </strong>{" "}
            The Owner is not responsible for any loss or damage to the
            Rentee&apos;s or passengers&apos; personal possessions left in
            the vehicle.
          </p>
          <p>
            <strong className="text-[#1a1a2e]">
              Roadside Assistance —
            </strong>{" "}
            Provided for breakdowns that are not your fault. If assistance
            is needed for an issue that is your fault (e.g. flat battery,
            lost keys, punctured tyre), the Rentee is responsible for that
            cost.
          </p>
        </Section>

        <Section title="What Is Included">
          <p>
            Service &amp; maintenance; comprehensive insurance (subject to
            the Insurance Access Fee); roadside assistance for faults not
            the Rentee&apos;s fault; unlimited kilometres under normal use;
            full tank of fuel at pickup (if not returned full, refuelling is
            charged per the Fees table below).
          </p>
        </Section>

        <Section title="What Is Not Included">
          <p>
            Unlisted/unauthorised drivers; fines, parking charges and tolls
            incurred during the rental; loss of income due to breakdown
            that is the Rentee&apos;s fault.
          </p>
        </Section>

        <Section title="Termination of Agreement">
          <p>
            After the minimum rental period, either party may terminate by
            giving 1 week&apos;s written notice. The Owner may terminate at
            any time with 24 hours&apos; notice if rent/fees are overdue, if
            the Owner reasonably believes the Rentee has breached or is
            likely to breach this agreement, or if there are reasonable
            grounds to believe the vehicle is being used for a Prohibited
            Use or is being abused. Clauses relating to Liability for
            Damage and Loss survive termination.
          </p>
        </Section>

        <Section
          id="insurance-access-fee"
          title="Excess Liability — Fault and Non-Fault Accidents"
        >
          <p>
            If you are AT FAULT, you are responsible for the full Insurance
            Access Fee plus any loss of rental income during repair. If you
            are NOT AT FAULT, you must provide sufficient third-party
            information (name, licence, registration, photos/video, and an
            admission of fault). If this is not provided or insufficient,
            the Rentee remains responsible for the Insurance Access Fee
            regardless of fault.
          </p>
          <p className="font-semibold text-[#1a1a2e]">{EXCESS_CHARGE_TERM}</p>
          <p>
            The Insurance Access Fee is set per vehicle and shown on each
            car&apos;s listing and in your signed agreement. Before signing,
            you save a card on file and authorise this fee to be charged to
            it in those circumstances. We email you the accident details, the
            amount and the reason before any charge is made.
          </p>
        </Section>

        <Section title="Charges Explained">
          <div className="border border-line rounded-card overflow-hidden">
            {[
              ["Unpaid Toll Notice", "$5 + toll amount"],
              ["Infringement Nomination", "$10 + fine amount"],
              [
                "Late Payment Fee",
                "22% of amount owing (after 3 days overdue)",
              ],
              ["Refuelling Price", "$2.50 per litre"],
              ["Key Replacement", "$400 per key"],
              ["Early Return Fee", "$400"],
              ["Damage Assessment Admin Fee", "$20"],
              ["Age Excess (21–25)", "$500–$1,000"],
              ["Inexperienced Driver Fee", "$695 (licence held < 2 years)"],
            ].map(([label, fee], i) => (
              <div
                key={label}
                className={`flex justify-between px-4 py-3 text-[13px] ${
                  i % 2 === 0 ? "bg-surface on-light" : "bg-white on-light"
                }`}
              >
                <span className="text-[#1a1a2e] font-medium">{label}</span>
                <span className="text-muted">{fee}</span>
              </div>
            ))}
          </div>
          <p className="text-[13px] text-muted mt-3">
            Drivers must be aged 21–75, hold a current valid licence (not a
            learner&apos;s permit); international licences require a
            certified English translation. Only a driver nominated in
            writing by the Owner may drive the vehicle.
          </p>
        </Section>

        <Section title="Return">
          <p>
            The vehicle must be returned to the agreed location on the
            date/time stated, or as otherwise agreed. Late return starts a
            new rental period at the standard weekly rate. All personal
            belongings must be removed on return.
          </p>
        </Section>

        <Section title="Repossession">
          <p>
            If the Rentee fails to return the vehicle when required (other
            than due to theft or accident), the Owner will issue a written
            demand. If not returned within 24 hours, the Owner may take
            reasonable steps to recover the vehicle. The Rentee remains
            liable for all rental charges, damage, towing, storage, loss of
            rental income, and repossession costs.
          </p>
        </Section>

        <p className="text-[13px] font-semibold text-[#1a1a2e] border-t border-line pt-6">
          By signing a vehicle lease agreement, both parties acknowledge and
          agree to these terms.
        </p>
        <p className="text-[12px] text-muted mt-4">
          {RENTAL_BRAND} • {RENTAL_CONTACT_LINE} • {DOMAIN}
          <br />
          {COMPANY_LEGAL_NAME} • ABN {COMPANY_ABN} • ACN {COMPANY_ACN}
        </p>
      </div>
      <RelatedServices spoke={spoke} className="pt-[60px]" />
    </div>
  )
}
