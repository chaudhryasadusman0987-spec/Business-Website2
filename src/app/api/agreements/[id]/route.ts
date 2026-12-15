import { NextResponse } from "next/server"
import { findStripeRentalFor, getLeaseAgreement } from "@/lib/db"
import { excessConsentSentence } from "@/lib/insurance-excess"
import { leaseExcessAmount } from "@/lib/insurance-excess-server"

export const dynamic = "force-dynamic"
export const fetchCache = "force-no-store"
export const revalidate = 0

// Public: the /sign-agreement page. The unguessable id is the credential.
// Stripe ids and the stored signature are never sent back.
export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  try {
    const lease = await getLeaseAgreement(params.id)
    if (!lease) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }
    const excess = await leaseExcessAmount(lease)
    const linked =
      lease.status !== "signed" && !lease.stripePaymentMethodId
        ? await findStripeRentalFor(lease.renterEmail, lease.rego).catch(() => null)
        : null
    const rest: Partial<typeof lease> = { ...lease }
    for (const k of [
      "stripeCustomerId",
      "stripePaymentMethodId",
      "setupIntentId",
      "signatureData",
      "excessConsentIp",
      "excessConsentUserAgent",
    ] as const) {
      delete rest[k]
    }
    return NextResponse.json(
      {
        agreement: {
          ...rest,
          insuranceAccessFee: excess,
          excessConsentSentence: excessConsentSentence(excess),
          cardOnFile: lease.stripePaymentMethodId ? { brand: lease.cardBrand, last4: lease.cardLast4 } : null,
          // A card saved at online checkout can be reused instead of re-entered.
          checkoutCard:
            linked && linked.paymentMethod === "card" && linked.stripePaymentMethodId
              ? { brand: linked.cardBrand, last4: linked.cardLast4 }
              : null,
        },
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } },
    )
  } catch (err) {
    const e = err as { message?: string }
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
