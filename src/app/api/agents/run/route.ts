import { NextResponse } from "next/server"
import { roleFromRequest } from "@/lib/admin-auth"
import { runAgents } from "@/lib/agents/run"
import { sendReportEmail } from "@/lib/agents/email"
import { previousWeek, weekStarting } from "@/lib/agents/week"

// Weekly AI agents.
//   GET  — Vercel cron, Monday 7:00am Brisbane (vercel.json "0 21 * * 0" UTC).
//          Runs every agent for last week, saves the reports and emails
//          REPORT_EMAIL_TO.
//   POST — "Run now" on /dashboard/agents. Body (optional):
//          { weekStart?: "YYYY-MM-DD" (a Monday), sendEmail?: boolean }.
//          Does not email unless sendEmail is true.
//
// Allowed with `Authorization: Bearer ${CRON_SECRET}` (what Vercel cron sends)
// or a logged-in admin dashboard session. middleware.ts checks the same thing
// first; this is the second lock.
//
// Stripe: the agents use STRIPE_AGENT_KEY if set (a restricted, read-only key)
// and otherwise STRIPE_SECRET_KEY. They only list and read.

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

async function authorised(req: Request): Promise<boolean> {
  const secret = process.env.CRON_SECRET
  // An unset CRON_SECRET must not turn "Bearer undefined" into a valid key.
  if (secret && req.headers.get("authorization") === `Bearer ${secret}`) return true
  return (await roleFromRequest(req)) === "admin"
}

function summary(r: Awaited<ReturnType<typeof runAgents>>) {
  return {
    weekStart: r.week.startDate,
    results: r.results.map(({ agentId, status, generatedBy, report }) => ({ agentId, status, generatedBy, report })),
  }
}

export async function GET(req: Request) {
  if (!(await authorised(req))) return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
  try {
    const run = await runAgents(previousWeek())
    const email = await sendReportEmail(run.week, run.results)
    if (!email.sent) console.error("Weekly report email not sent:", email.reason)
    return NextResponse.json({ ok: true, ...summary(run), email })
  } catch (e) {
    console.error("Agents run failed:", e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Run failed" }, { status: 500 })
  }
}

export async function POST(req: Request) {
  if (!(await authorised(req))) return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
  const body = (await req.json().catch(() => ({}))) as { weekStart?: unknown; sendEmail?: unknown }
  const week = typeof body.weekStart === "string" && body.weekStart ? weekStarting(body.weekStart) : previousWeek()
  if (!week) return NextResponse.json({ error: "weekStart must be a Monday (YYYY-MM-DD)" }, { status: 400 })
  try {
    const run = await runAgents(week)
    const email = body.sendEmail === true ? await sendReportEmail(run.week, run.results) : { sent: false, reason: "not requested" }
    return NextResponse.json({ ok: true, ...summary(run), email })
  } catch (e) {
    console.error("Agents run failed:", e)
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Run failed" }, { status: 500 })
  }
}
