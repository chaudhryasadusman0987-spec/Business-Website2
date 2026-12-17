export interface StepInfo {
  state: "todo" | "done" | "failed" | "waiting"
  at: string | null
}
export type Steps = Record<"details" | "identity" | "licence" | "signed" | "paid", StepInfo>
export interface IdentityResult {
  identitySessionId: string | null
  identityStatus: string | null
  identityChecks: Record<"name" | "dob" | "number" | "expiry" | "notExpired", boolean> | null
}

const LABELS: [keyof Steps, string][] = [
  ["details", "1. Details"],
  ["identity", "2. Licence + selfie"],
  ["licence", "3. Licence number"],
  ["signed", "4. Agreement signed"],
  ["paid", "5. Payment"],
]
const STATE = {
  todo: { text: "Not done", cls: "text-[#9496a8]" },
  waiting: { text: "In progress", cls: "text-[#b26a00]" },
  failed: { text: "Failed", cls: "text-red-700" },
  done: { text: "Done", cls: "text-[#0f6e56]" },
}
const STATUS: Record<string, string> = {
  pending: "Scan started, not finished",
  processing: "Stripe is checking",
  requires_input: "Scan failed — renter can try again",
  canceled: "Scan cancelled",
  rescan: "Scan too old to re-check — renter must scan again",
  verified: "Verified, details match",
  mismatch: "Verified by Stripe, but details don't match",
  manual_approved: "Approved by admin",
}
const CHECKS = [
  ["name", "Name"],
  ["dob", "Date of birth"],
  ["number", "Licence number"],
  ["expiry", "Expiry date"],
  ["notExpired", "Not expired"],
] as const

/** Booking steps 1–5 with their times, and what the licence check matched. */
export default function ApplicationSteps({ steps, identity }: { steps: Steps; identity: IdentityResult }) {
  return (
    <div className="text-[12px]">
      <p className="font-semibold text-[13px] mb-2">Booking steps</p>
      {LABELS.map(([key, label]) => {
        const s = steps[key]
        return (
          <div key={key} className="flex gap-3 py-1">
            <span className="w-[150px] flex-shrink-0 text-[#9496a8]">{label}</span>
            <span className={`w-[80px] font-semibold ${STATE[s.state].cls}`}>{STATE[s.state].text}</span>
            <span className="text-[#666]">
              {s.at && new Date(s.at).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })}
            </span>
          </div>
        )
      })}
      {identity.identityStatus && (
        <div className="mt-2">
          <p className="text-[#1a1a2e]">
            <strong>Licence check:</strong> {STATUS[identity.identityStatus] ?? identity.identityStatus}
          </p>
          {identity.identityChecks && (
            <p className="mt-1 flex flex-wrap gap-x-3">
              {CHECKS.map(([k, label]) => (
                <span key={k} className={identity.identityChecks![k] ? "text-[#0f6e56]" : "text-red-700 font-semibold"}>
                  {identity.identityChecks![k] ? "✓" : "✗"} {label}
                </span>
              ))}
            </p>
          )}
          <p className="mt-1 text-[11px] text-[#9496a8]">Stripe session {identity.identitySessionId ?? "—"}</p>
        </div>
      )}
    </div>
  )
}
