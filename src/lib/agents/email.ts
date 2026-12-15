import { SITE_DOMAIN, SITE_NAME } from "@/data/site"
import { escapeHtml as esc } from "@/lib/html"
import { isSmtpConfigured, sendEmail } from "@/lib/mailer"
import { REPORT_HEADINGS } from "./gemini"
import type { AgentResult, KeyNumber } from "./types"
import { weekLabel, type Week } from "./week"

// The ONE weekly email: brand header, a row of key numbers, a card per agent,
// and a button to /dashboard/agents. Table layout + inline CSS for email
// clients; every piece of data goes through esc().

const NAVY = "#1a1a2e"
const PURPLE = "#7f85f7"
const FONT = "font-family:Arial,Helvetica,sans-serif"

/** Top-row order; any other agent's numbers follow. */
const KEY_ORDER = ["carsRented", "utilisation", "received", "overdue", "openDisputes"]

export function reportSubject(week: Week): string {
  return `${SITE_NAME} Weekly Report – week of ${weekLabel(week.startDate)}`
}

function isHeading(line: string): boolean {
  const t = line.trim().replace(/:$/, "")
  return (REPORT_HEADINGS as readonly string[]).includes(t) || t === "Facts"
}

/** Report text (headings, "- " bullets, paragraphs) → email HTML. */
function reportHtml(text: string): string {
  const out: string[] = []
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd()
    if (!line.trim()) continue
    if (isHeading(line)) {
      out.push(
        `<p style="${FONT};margin:14px 0 6px;font-size:12px;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;color:${PURPLE}">${esc(line.trim().replace(/:$/, ""))}</p>`,
      )
      continue
    }
    const bullet = line.match(/^(\s*)[-•]\s+(.*)$/)
    if (bullet) {
      const pad = 4 + Math.min(bullet[1].length, 8) * 3
      out.push(
        `<p style="${FONT};margin:0 0 6px;padding-left:${pad + 12}px;text-indent:-12px;font-size:14px;line-height:20px;color:#333">• ${esc(bullet[2])}</p>`,
      )
      continue
    }
    out.push(`<p style="${FONT};margin:0 0 8px;font-size:14px;line-height:21px;color:#333">${esc(line.trim())}</p>`)
  }
  return out.join("")
}

function keyNumbersHtml(nums: KeyNumber[]): string {
  if (!nums.length) return ""
  const sorted = [...nums].sort((a, b) => {
    const ia = KEY_ORDER.indexOf(a.key)
    const ib = KEY_ORDER.indexOf(b.key)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const tiles = sorted
    .map((n) => {
      const colour = n.tone === "bad" ? "#c62828" : NAVY
      return `<div style="display:inline-block;vertical-align:top;width:140px;margin:0 4px 8px;padding:12px 8px;background:#ffffff;border:1px solid #e8e8f0;border-radius:10px;text-align:center">
        <div style="${FONT};font-size:22px;font-weight:bold;color:${colour};line-height:26px">${esc(n.value)}</div>
        <div style="${FONT};font-size:11px;color:#666;margin-top:4px;text-transform:uppercase;letter-spacing:.4px">${esc(n.label)}</div>
      </div>`
    })
    .join("")
  return `<tr><td style="padding:16px 12px 8px;text-align:center;background:#f5f5f8">${tiles}</td></tr>`
}

function agentCard(r: AgentResult): string {
  const badge =
    r.status === "error"
      ? `<span style="${FONT};font-size:11px;font-weight:bold;color:#fff;background:#c62828;border-radius:10px;padding:2px 8px">Error</span>`
      : r.generatedBy === "fallback"
        ? `<span style="${FONT};font-size:11px;font-weight:bold;color:#7a5a00;background:#fff3cd;border-radius:10px;padding:2px 8px">Raw facts</span>`
        : ""
  return `<tr><td style="padding:8px 16px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #e8e8f0;border-radius:12px">
      <tr><td style="padding:16px 18px 6px">
        <span style="${FONT};font-size:17px;font-weight:bold;color:${NAVY}">${esc(r.emoji)} ${esc(r.name)}</span>
        &nbsp;${badge}
      </td></tr>
      <tr><td style="padding:0 18px 14px">${reportHtml(r.report)}</td></tr>
    </table>
  </td></tr>`
}

export function buildReportEmail(week: Week, results: AgentResult[]): { subject: string; html: string } {
  const dashboard = `${SITE_DOMAIN}/dashboard/agents?week=${encodeURIComponent(week.startDate)}`
  const html = `<div style="background:#f5f5f8;padding:12px 0">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#f5f5f8">
    <tr><td style="background:${NAVY};padding:22px 20px;border-radius:12px 12px 0 0;border-bottom:4px solid ${PURPLE}">
      <div style="${FONT};font-size:20px;font-weight:bold;color:#ffffff">${esc(SITE_NAME)} Weekly Report</div>
      <div style="${FONT};font-size:13px;color:#c5c8fd;margin-top:4px">Week of ${esc(weekLabel(week.startDate))} · Monday to Sunday, Brisbane time</div>
    </td></tr>
    ${keyNumbersHtml(results.flatMap((r) => r.keyNumbers))}
    ${results.map(agentCard).join("")}
    <tr><td style="padding:16px;text-align:center">
      <a href="${esc(dashboard)}" style="${FONT};display:inline-block;background:${PURPLE};color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:12px 26px;border-radius:10px">Open dashboard</a>
      <p style="${FONT};font-size:11px;color:#888;margin:12px 0 0">Written by AI from live data. The agents are read-only — they never change data or contact customers.</p>
    </td></tr>
  </table>
</div>`
  return { subject: reportSubject(week), html }
}

/** Sends the weekly email to REPORT_EMAIL_TO (comma-separated). */
export async function sendReportEmail(
  week: Week,
  results: AgentResult[],
): Promise<{ sent: boolean; reason?: string; to?: string[] }> {
  const to = (process.env.REPORT_EMAIL_TO ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (!to.length) return { sent: false, reason: "REPORT_EMAIL_TO is not set" }
  if (!isSmtpConfigured()) return { sent: false, reason: "SMTP is not configured" }
  const { subject, html } = buildReportEmail(week, results)
  try {
    await sendEmail(to.join(", "), subject, html)
    return { sent: true, to }
  } catch (e) {
    return { sent: false, reason: e instanceof Error ? e.message : "Email failed" }
  }
}
