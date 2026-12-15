// Weekly AI agents — the plug-in contract.
//
// Each agent gathers facts from live data (collect), and Gemini turns those
// facts into a short report using the agent's prompt plus shared rules (see
// run.ts). To add an agent (Security, Sales, Marketing, IT, Manager…): write a
// file exporting an Agent, then add it to registry.ts. Nothing else changes —
// the cron, the email and /dashboard/agents all read the registry.
//
// STRICT: agents are READ-ONLY. collect() may only read — never write business
// data, never email or message customers, never refund or charge anything.

/** Plain JSON. Saved to agent_reports.facts and shown under "Show facts". */
export type Facts = Record<string, unknown>

/** One headline figure for the top row of the weekly email. */
export interface KeyNumber {
  /** Stable id, used to order the email's top row (see email.ts). */
  key: string
  label: string
  value: string
  /** "bad" draws it in red — e.g. money overdue. */
  tone?: "good" | "bad" | "neutral"
}

export interface Agent {
  id: string
  name: string
  emoji: string
  /** Gather facts for the week [weekStart, weekEnd] (Brisbane, inclusive). */
  collect(weekStart: Date, weekEnd: Date): Promise<Facts>
  /** What this agent's report should cover. Shared rules are added in run.ts. */
  prompt: string
  /** Headline numbers for the email, worked out from this agent's facts. */
  keyNumbers?(facts: Facts): KeyNumber[]
}

export interface AgentResult {
  agentId: string
  name: string
  emoji: string
  weekStart: string
  facts: Facts
  report: string
  status: "ok" | "error"
  /** gemini, fallback (Gemini failed — plain list of facts), or error. */
  generatedBy: "gemini" | "fallback" | "error"
  keyNumbers: KeyNumber[]
}
