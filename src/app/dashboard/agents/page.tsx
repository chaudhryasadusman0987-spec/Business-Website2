"use client"

import { Suspense, useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { AlertCircle, ArrowLeft, Bot, ChevronDown, ChevronUp, Loader2, Play } from "lucide-react"
import { SITE_FULL } from "@/data/site"

// Weekly AI agent reports. Reads /api/agents/reports (admin only); "Run now"
// POSTs /api/agents/run for last week (no email) and reloads.

interface Report {
  agentId: string
  name: string
  emoji: string
  weekStart: string
  facts: unknown
  report: string
  status: "ok" | "error"
  generatedBy: string | null
  createdAt: string
}

interface ReportsResponse {
  weeks: string[]
  week: string | null
  reports: Report[]
  error?: string
}

const HEADINGS = new Set(["Summary", "Problems", "Actions this week", "Facts"])

function weekName(d: string): string {
  return new Date(`${d}T00:00:00Z`).toLocaleDateString("en-AU", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  })
}

function ReportText({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      {text.split("\n").map((raw, i) => {
        const line = raw.trimEnd()
        if (!line.trim()) return null
        const t = line.trim().replace(/:$/, "")
        if (HEADINGS.has(t)) {
          return (
            <p key={i} className="mt-3 first:mt-0 text-[11px] font-bold uppercase tracking-wider text-[#7f85f7]">
              {t}
            </p>
          )
        }
        const bullet = line.match(/^(\s*)[-•]\s+(.*)$/)
        if (bullet) {
          return (
            <p
              key={i}
              className="text-[14px] leading-[21px] text-[#333] flex gap-2"
              style={{ paddingLeft: Math.min(bullet[1].length, 8) * 6 }}
            >
              <span className="text-[#7f85f7]">•</span>
              <span>{bullet[2]}</span>
            </p>
          )
        }
        return (
          <p key={i} className="text-[14px] leading-[21px] text-[#333]">
            {line.trim()}
          </p>
        )
      })}
    </div>
  )
}

function StatusBadge({ r }: { r: Report }) {
  if (r.status === "error") {
    return <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#fde8e8] text-[#c62828]">Error</span>
  }
  if (r.generatedBy === "fallback") {
    return <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#fff3cd] text-[#7a5a00]">Raw facts (AI unavailable)</span>
  }
  return <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#e6f6ef] text-[#0f6e56]">OK</span>
}

function AgentCard({ r }: { r: Report }) {
  const [showFacts, setShowFacts] = useState(false)
  return (
    <div className="bg-white rounded-[14px] border border-[#e8e8f0] p-5 lg:p-6">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
        <h2 className="text-[17px] font-bold text-[#1a1a2e]">
          <span className="mr-1.5">{r.emoji}</span>
          {r.name}
        </h2>
        <StatusBadge r={r} />
      </div>
      <ReportText text={r.report} />
      <div className="mt-4 pt-3 border-t border-[#f0f0f8] flex items-center justify-between flex-wrap gap-2">
        <button
          onClick={() => setShowFacts((v) => !v)}
          className="flex items-center gap-1 text-[12px] font-semibold text-[#7f85f7] hover:text-[#6b71f0]"
        >
          {showFacts ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {showFacts ? "Hide facts" : "Show facts"}
        </button>
        <span className="text-[11px] text-[#9496a8]">
          Generated {new Date(r.createdAt).toLocaleString("en-AU", { timeZone: "Australia/Brisbane" })}
        </span>
      </div>
      {showFacts && (
        <pre className="mt-3 text-[11px] leading-[16px] bg-[#f8f8fc] border border-[#eee] rounded-[8px] p-3 overflow-x-auto max-h-[480px] text-[#333]">
          {JSON.stringify(r.facts, null, 2)}
        </pre>
      )}
    </div>
  )
}

function AgentsDashboard() {
  const router = useRouter()
  const params = useSearchParams()
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [data, setData] = useState<ReportsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const week = params.get("week") ?? ""

  const load = useCallback(async (w: string) => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/agents/reports${w ? `?week=${encodeURIComponent(w)}` : ""}`, { cache: "no-store" })
      if (res.status === 401) {
        setAuthed(false)
        return
      }
      const json = (await res.json()) as ReportsResponse
      if (!res.ok) throw new Error(json.error || "Could not load reports")
      setData(json)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load reports")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetch("/api/admin/session", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setAuthed(d.role === "admin"))
      .catch(() => setAuthed(false))
  }, [])

  useEffect(() => {
    if (authed) load(week)
  }, [authed, week, load])

  const runNow = async () => {
    setRunning(true)
    setError(null)
    try {
      const res = await fetch("/api/agents/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json.ok) throw new Error(json.error || `Run failed (${res.status})`)
      if (json.weekStart === week) await load(week)
      else router.push(`/dashboard/agents?week=${json.weekStart}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Run failed")
    } finally {
      setRunning(false)
    }
  }

  if (authed === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f5f5f8]">
        <Loader2 className="animate-spin text-[#7f85f7]" />
      </div>
    )
  }

  if (!authed) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f5f5f8] px-4">
        <div className="bg-white rounded-[16px] border border-[#e8e8f0] p-8 max-w-[380px] w-full text-center">
          <Bot className="mx-auto text-[#7f85f7] mb-3" size={32} />
          <p className="text-[#1a1a2e] font-semibold mb-1">Admin login needed</p>
          <p className="text-[13px] text-[#9496a8] mb-5">Log in to the dashboard, then come back to the Agents page.</p>
          <Link
            href="/dashboard"
            className="inline-block bg-[#7f85f7] text-white rounded-[10px] px-5 h-[44px] leading-[44px] font-semibold text-[14px] hover:bg-[#6b71f0]"
          >
            Go to dashboard
          </Link>
        </div>
      </div>
    )
  }

  const current = data?.week ?? ""

  return (
    <div className="min-h-screen bg-[#f5f5f8]">
      <header className="bg-[#1a1a2e] border-b-4 border-[#7f85f7]">
        <div className="max-w-[900px] mx-auto px-4 lg:px-6 py-5 flex items-center justify-between gap-3 flex-wrap">
          <div>
            <Link href="/dashboard" className="flex items-center gap-1 text-[12px] text-[#9496a8] hover:text-white mb-1">
              <ArrowLeft size={14} /> Dashboard
            </Link>
            <h1 className="text-white font-bold text-[20px] flex items-center gap-2">
              <Bot size={22} className="text-[#7f85f7]" /> Weekly AI Agents
            </h1>
            <p className="text-[#c5c8fd] text-[12px] mt-0.5">{SITE_FULL} · read-only reports, Monday to Sunday (Brisbane)</p>
          </div>
          <button
            onClick={runNow}
            disabled={running}
            className="flex items-center gap-2 bg-[#7f85f7] text-white rounded-[10px] px-4 h-[42px] font-semibold text-[14px] hover:bg-[#6b71f0] disabled:opacity-60"
          >
            {running ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
            {running ? "Running… (up to a minute)" : "Run now"}
          </button>
        </div>
      </header>

      <main className="max-w-[900px] mx-auto px-4 lg:px-6 py-6 flex flex-col gap-4">
        <div className="flex items-center gap-3 flex-wrap">
          <label htmlFor="week" className="text-[13px] font-semibold text-[#1a1a2e]">
            Week of
          </label>
          <select
            id="week"
            value={current}
            onChange={(e) => router.push(`/dashboard/agents?week=${e.target.value}`)}
            disabled={!data?.weeks.length}
            className="border border-[#e8e8f0] rounded-[8px] px-2.5 h-[38px] text-[13px] text-[#1a1a2e] bg-white focus:border-[#7f85f7] outline-none min-w-[200px]"
          >
            {!data?.weeks.length && <option value="">No reports yet</option>}
            {data?.weeks.map((w) => (
              <option key={w} value={w}>
                {weekName(w)}
              </option>
            ))}
          </select>
          {loading && <Loader2 size={16} className="animate-spin text-[#7f85f7]" />}
        </div>

        {error && (
          <div className="flex items-start gap-2 bg-[#fde8e8] text-[#c62828] rounded-[10px] px-4 py-3 text-[13px]">
            <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
            {error}
          </div>
        )}

        {data && !data.reports.length && !loading && (
          <div className="bg-white rounded-[14px] border border-[#e8e8f0] p-8 text-center text-[14px] text-[#9496a8]">
            No reports yet. They arrive every Monday at 7:00am — or press &ldquo;Run now&rdquo;.
          </div>
        )}

        {data?.reports.map((r) => <AgentCard key={r.agentId} r={r} />)}
      </main>
    </div>
  )
}

export default function AgentsPage() {
  // useSearchParams needs a Suspense boundary for the static build.
  return (
    <Suspense fallback={null}>
      <AgentsDashboard />
    </Suspense>
  )
}
