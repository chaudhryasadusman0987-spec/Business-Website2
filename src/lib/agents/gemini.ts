import { GoogleGenerativeAI } from "@google/generative-ai"
import { SITE_NAME, SITE_ADDRESS } from "@/data/site"
import type { Facts } from "./types"

// Turns an agent's facts into its short weekly report. Same SDK, key
// (GEMINI_API_KEY) and model as the website chat agent (/api/chat).

const MODEL = "gemini-2.5-flash"
const TIMEOUT_MS = 25_000

const SHARED_RULES = `You write one section of the weekly report for the owner of ${SITE_NAME} (${SITE_ADDRESS}).
Rules — follow all of them:
- Use ONLY the facts in the JSON you are given. Never invent, estimate or calculate new numbers; only repeat numbers that appear in the facts.
- If something is null, empty or listed in "notes" as not available, say it is not tracked — do not guess.
- All money is Australian dollars; write it like $1,234.50.
- Plain English for a busy owner. No jargon, no markdown symbols (no **, no #).
- Maximum about 150 words.
- Exactly three sections, each heading alone on its own line, in this order: Summary, Problems, Actions this week
- Summary is 1–3 short sentences.
- Under Problems and Actions this week, every point is a line starting with "- ". If there are no problems write "- None this week."
- At most 3 actions. Each action starts with a verb (Call, Chase, Renew, Book, Check…).
- You are read-only. Never claim anything was done; actions are for the owner to do.`

export const REPORT_HEADINGS = ["Summary", "Problems", "Actions this week"] as const

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Gemini timed out after ${ms / 1000}s`)), ms)
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    )
  })
}

/** Throws if Gemini is unavailable or the answer doesn't look like a report. */
export async function writeReport(agentPrompt: string, facts: Facts, weekLabel: string): Promise<string> {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new Error("GEMINI_API_KEY is not set")

  const model = new GoogleGenerativeAI(key).getGenerativeModel({
    model: MODEL,
    systemInstruction: `${SHARED_RULES}\n\n${agentPrompt}`,
    generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
  })
  const result = await withTimeout(
    model.generateContent(`Week of ${weekLabel}.\nFacts (JSON):\n${JSON.stringify(facts, null, 2)}`),
    TIMEOUT_MS,
  )
  const text = result.response
    .text()
    .replace(/\*\*|^#+\s*/gm, "")
    .trim()
  if (!REPORT_HEADINGS.every((h) => text.includes(h))) {
    throw new Error("Gemini reply was missing a required section")
  }
  return text
}

/* ── Fallback: the facts as a plain bullet list ── */

function label(key: string): string {
  const s = key.replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function scalar(v: unknown): string {
  if (v === null || v === undefined || v === "") return "not available"
  if (Array.isArray(v)) return v.map(scalar).join(", ")
  if (typeof v === "object") {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${label(k).toLowerCase()} ${scalar(x)}`)
      .join(", ")
  }
  return String(v)
}

function lines(obj: Record<string, unknown>, indent = ""): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) {
      if (v.length === 0) {
        out.push(`${indent}- ${label(k)}: none`)
        continue
      }
      const primitive = v.every((x) => typeof x !== "object" || x === null)
      if (primitive) {
        out.push(`${indent}- ${label(k)}: ${v.map(scalar).join("; ")}`)
        continue
      }
      out.push(`${indent}- ${label(k)} (${v.length}):`)
      for (const item of v.slice(0, 10)) out.push(`${indent}    • ${scalar(item)}`)
      if (v.length > 10) out.push(`${indent}    • …and ${v.length - 10} more`)
    } else if (v && typeof v === "object") {
      out.push(`${indent}- ${label(k)}:`)
      out.push(...lines(v as Record<string, unknown>, indent + "    "))
    } else {
      out.push(`${indent}- ${label(k)}: ${scalar(v)}`)
    }
  }
  return out
}

export function factsToBullets(facts: Facts, reason: string): string {
  return [
    "Summary",
    `The written summary is unavailable this week (${reason}), so here are the facts as collected.`,
    "",
    "Facts",
    ...lines(facts),
  ].join("\n")
}
