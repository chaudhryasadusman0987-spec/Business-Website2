import { NextResponse } from "next/server"
import { getAgentReports, getAgentReportWeeks } from "@/lib/db"
import { AGENT_META } from "@/lib/agents/registry"

// Saved weekly agent reports for /dashboard/agents. Admin only (middleware.ts).
//   GET ?week=YYYY-MM-DD  → that week; without it, the newest week.

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: Request) {
  try {
    const weeks = await getAgentReportWeeks()
    const asked = new URL(req.url).searchParams.get("week")
    const week = asked && weeks.includes(asked) ? asked : weeks[0] ?? null
    const saved = week ? await getAgentReports(week) : []
    const known = new Set(AGENT_META.map((a) => a.id))
    // Registry order first; reports from an agent since removed still show.
    const reports = [
      ...AGENT_META.flatMap((a) => {
        const r = saved.find((s) => s.agentId === a.id)
        return r ? [{ ...r, name: a.name, emoji: a.emoji }] : []
      }),
      ...saved.filter((s) => !known.has(s.agentId)).map((s) => ({ ...s, name: s.agentId, emoji: "🤖" })),
    ]
    return NextResponse.json({ weeks, week, agents: AGENT_META, reports }, { headers: { "Cache-Control": "no-store" } })
  } catch (e) {
    console.error("Agent reports read failed:", e)
    return NextResponse.json({ error: e instanceof Error ? e.message : "Read failed" }, { status: 500 })
  }
}
