import { ensureAgentReportsTable, upsertAgentReport } from "@/lib/db"
import { factsToBullets, writeReport } from "./gemini"
import { AGENTS } from "./registry"
import type { Agent, AgentResult, KeyNumber } from "./types"
import { previousWeek, weekLabel, type Week } from "./week"

// Runs every agent for one week, in parallel: collect facts → Gemini report
// (or a plain list of the facts if Gemini fails) → save to agent_reports.
// One agent failing never stops the others; its error is saved instead.

const COLLECT_TIMEOUT_MS = 35_000

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms)
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    )
  })
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function runOne(agent: Agent, week: Week): Promise<AgentResult> {
  const base = { agentId: agent.id, name: agent.name, emoji: agent.emoji, weekStart: week.startDate }
  let result: AgentResult

  try {
    const facts = await withTimeout(agent.collect(week.start, week.end), COLLECT_TIMEOUT_MS, `${agent.name} data`)
    let keyNumbers: KeyNumber[] = []
    try {
      keyNumbers = agent.keyNumbers?.(facts) ?? []
    } catch (e) {
      console.error(`Agent ${agent.id} key numbers:`, e)
    }
    try {
      const report = await writeReport(agent.prompt, facts, weekLabel(week.startDate))
      result = { ...base, facts, report, status: "ok", generatedBy: "gemini", keyNumbers }
    } catch (e) {
      console.error(`Agent ${agent.id} Gemini failed:`, errMsg(e))
      result = { ...base, facts, report: factsToBullets(facts, errMsg(e)), status: "ok", generatedBy: "fallback", keyNumbers }
    }
  } catch (e) {
    console.error(`Agent ${agent.id} failed:`, e)
    result = {
      ...base,
      facts: { error: errMsg(e) },
      report: `Summary\nThe ${agent.name} agent could not collect its data this week.\n\nProblems\n- ${errMsg(e)}\n\nActions this week\n- Check the server logs, then press "Run now" on the Agents dashboard.`,
      status: "error",
      generatedBy: "error",
      keyNumbers: [],
    }
  }

  try {
    await upsertAgentReport(result)
  } catch (e) {
    console.error(`Agent ${agent.id} report not saved:`, e)
  }
  return result
}

export async function runAgents(week: Week = previousWeek()): Promise<{ week: Week; results: AgentResult[] }> {
  await ensureAgentReportsTable()
  const results = await Promise.all(AGENTS.map((a) => runOne(a, week)))
  return { week, results }
}
