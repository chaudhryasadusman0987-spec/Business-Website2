"use client"

import { useState, useEffect } from "react"
import {
  itServiceItems,
  itServices,
  type ITService,
  type ITServiceItem,
} from "@/data/it-services"
import {
  formatEstimateRange,
  mergeITEstimates,
  mergeITServices,
  normaliseOverrides,
} from "@/lib/catalog"
import { SITE_FULL } from "@/data/site"
import DynamicIcon from "@/components/ui/DynamicIcon"
import SecurityProductsView from "@/components/dashboard/SecurityProductsView"
import VehiclesDbTab from "@/components/dashboard/VehiclesDbTab"
import ProductsDbTab from "@/components/dashboard/ProductsDbTab"
import PackagesDbTab from "@/components/dashboard/PackagesDbTab"
import OffersDbTab from "@/components/dashboard/OffersDbTab"
import ActiveRentalsDbTab from "@/components/dashboard/ActiveRentalsDbTab"
import {
  buildTickerMessages,
  CATEGORY_LABELS,
  DEFAULT_PROMO,
  type PromoCategory,
  type PromoConfig,
} from "@/lib/promo"
import {
  LayoutDashboard,
  ShieldCheck,
  Car,
  Monitor,
  Users,
  LogOut,
  ChevronRight,
  Save,
  Eye,
  EyeOff,
  Mail,
  Phone,
  Calendar,
  TrendingUp,
  MessageSquare,
  Database,
  Check,
  AlertCircle,
  RefreshCw,
  Percent,
  Menu,
  X,
  Package2,
  Tag,
  Undo2,
  Bot,
} from "lucide-react"
import { useRouter } from "next/navigation"

/* ───────────────────────── Types ───────────────────────── */

interface Lead {
  id?: string
  name?: string
  firstName?: string
  lastName?: string
  fname?: string
  lname?: string
  email?: string
  phone?: string
  company?: string
  service?: string
  message?: string
  notes?: string
  description?: string
  date?: string
  createdAt?: string
  timestamp?: string
  source?: string
  status?: string
  [key: string]: unknown
}

type PkgEdit = {
  startingFromValue: number
  startingFrom: string
  badge: string
  features: string[]
}

type OverviewEdit = {
  tagline: string
  startingFrom: string
  description: string
}

/** Estimate range shown on the IT services landing page + brief form. */
type EstimateEdit = {
  estimatedFrom: number
  estimatedTo: number
  badge: string
  features: string[]
}

type SaveState = "saving" | "saved" | "error"

/* ──────────────────── Initial edit state ──────────────────── */

// Seeded from the static data file first so the form is never blank, then
// re-seeded from /api/catalog once the saved overrides load (see the effect in
// DashboardPage). Without that second pass the inputs always snap back to the
// data-file values on refresh, which is what made saves look like they were
// being lost.

function buildPkgEdits(services: ITServiceItem[]): Record<string, PkgEdit> {
  const out: Record<string, PkgEdit> = {}
  services.forEach((svc) =>
    svc.packages.forEach((p) => {
      out[`${svc.id}:${p.id}`] = {
        startingFromValue: p.startingFromValue,
        startingFrom: p.startingFrom,
        badge: p.badge ?? "",
        features: [...p.features],
      }
    })
  )
  return out
}

function buildOverviewEdits(services: ITServiceItem[]): Record<string, OverviewEdit> {
  const out: Record<string, OverviewEdit> = {}
  services.forEach((svc) => {
    out[svc.id] = {
      tagline: svc.tagline,
      startingFrom: svc.startingFrom,
      description: svc.description,
    }
  })
  return out
}

function buildEstimateEdits(services: ITService[]): Record<string, EstimateEdit> {
  const out: Record<string, EstimateEdit> = {}
  services.forEach((svc) => {
    out[svc.id] = {
      estimatedFrom: svc.estimatedFrom,
      estimatedTo: svc.estimatedTo,
      badge: svc.badge ?? "",
      features: [...svc.features],
    }
  })
  return out
}

const initPkgEdits = () => buildPkgEdits(itServiceItems)
const initOverviewEdits = () => buildOverviewEdits(itServiceItems)
const initEstimateEdits = () => buildEstimateEdits(itServices)

/* ───────────────────────── Helpers ───────────────────────── */

function leadName(l: Lead): string {
  if (l.name) return l.name
  const joined = [l.firstName ?? l.fname, l.lastName ?? l.lname]
    .filter(Boolean)
    .join(" ")
  return joined || "—"
}

function leadMessage(l: Lead): string {
  return (l.message ?? l.notes ?? l.description ?? "") as string
}

function leadTime(l: Lead): number {
  const v = l.date ?? l.createdAt ?? l.timestamp
  const t = v ? new Date(v).getTime() : 0
  return isNaN(t) ? 0 : t
}

function formatDate(l: Lead): string {
  const v = l.date ?? l.createdAt ?? l.timestamp
  if (!v) return "—"
  const d = new Date(v)
  if (isNaN(d.getTime())) return String(v)
  const day = d.getDate()
  const month = d.toLocaleString("en-AU", { month: "short" })
  const year = d.getFullYear()
  let h = d.getHours()
  const m = d.getMinutes()
  const ampm = h >= 12 ? "pm" : "am"
  h = h % 12 || 12
  const mm = m.toString().padStart(2, "0")
  return `${day} ${month} ${year} · ${h}:${mm}${ampm}`
}

function serviceBadge(service?: string): { bg: string; text: string; emoji: string } {
  const s = (service ?? "").toLowerCase()
  if (s.includes("security"))
    return { bg: "bg-[rgba(245,124,0,0.12)]", text: "text-[#b45a00]", emoji: "🛡️" }
  if (s.includes("car"))
    return { bg: "bg-[rgba(76,175,80,0.12)]", text: "text-[#2e7d32]", emoji: "🚗" }
  if (s.includes("web") || s.includes("app") || s.includes("ai") || s.includes("it"))
    return { bg: "bg-[#eeedfe]", text: "text-[#534ab7]", emoji: "💻" }
  if (s.includes("chat"))
    return { bg: "bg-[rgba(15,110,86,0.12)]", text: "text-[#0f6e56]", emoji: "💬" }
  return { bg: "bg-[#f0f0f4]", text: "text-[#666880]", emoji: "✉️" }
}

function sourcePill(source?: string): { label: string; cls: string } {
  const s = (source ?? "").toLowerCase()
  if (s.includes("quote"))
    return { label: "Quote Form", cls: "bg-[#eeedfe] text-[#534ab7]" }
  if (s.includes("ai_chat") || s.includes("chat"))
    return { label: "AI Chat", cls: "bg-[rgba(15,110,86,0.12)] text-[#0f6e56]" }
  if (s.includes("contact"))
    return { label: "Contact Form", cls: "bg-[#f0f0f4] text-[#666880]" }
  return { label: source || "—", cls: "bg-[#f0f0f4] text-[#666880]" }
}

const STATUSES = ["New", "Contacted", "Quoted", "Won", "Lost"]
function statusColor(status?: string): string {
  switch ((status ?? "New").toLowerCase()) {
    case "contacted":
      return "text-[#b45a00] border-[#f0a868] bg-[rgba(245,124,0,0.08)]"
    case "quoted":
      return "text-[#534ab7] border-[#b0b4fb] bg-[#eeedfe]"
    case "won":
      return "text-[#2e7d32] border-[#8cc98f] bg-[rgba(76,175,80,0.08)]"
    case "lost":
      return "text-[#c62828] border-[#e58a8a] bg-[rgba(198,40,40,0.06)]"
    default:
      return "text-[#1565c0] border-[#90caf9] bg-[#e6f1fb]"
  }
}

/* ───────────────────────── Component ───────────────────────── */

export default function DashboardPage() {
  // password gate
  const [authed, setAuthed] = useState(false)
  const [pw, setPw] = useState("")
  const [pwError, setPwError] = useState(false)
  const [showPw, setShowPw] = useState(false)

  // navigation
  const [tab, setTab] = useState("overview")
  const router = useRouter()
  const [itTab, setItTab] = useState("web-development")
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  // editable data — seeded from the data file, then re-seeded from saved
  // overrides once /api/catalog responds
  const [pkgEdits, setPkgEdits] = useState<Record<string, PkgEdit>>(initPkgEdits)
  const [overviewEdits, setOverviewEdits] =
    useState<Record<string, OverviewEdit>>(initOverviewEdits)
  const [estimateEdits, setEstimateEdits] =
    useState<Record<string, EstimateEdit>>(initEstimateEdits)
  const [saveStatus, setSaveStatus] = useState<Record<string, SaveState>>({})
  const [itConfigLoading, setItConfigLoading] = useState(true)

  // leads
  const [leads, setLeads] = useState<Lead[]>([])
  const [leadsLoading, setLeadsLoading] = useState(true)
  const [leadsFilter, setLeadsFilter] = useState("All")

  // discounts / promo
  const [promo, setPromo] = useState<PromoConfig>(DEFAULT_PROMO)
  const [promoSaved, setPromoSaved] = useState(false)

  // The session lives in an httpOnly cookie, so ask the server who we are.
  useEffect(() => {
    fetch("/api/admin/session", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => d.role === "admin" && setAuthed(true))
      .catch(() => {})
  }, [])

  const loadLeads = () => {
    setLeadsLoading(true)
    fetch("/api/dashboard/leads")
      .then((r) => r.json())
      .then((data) => {
        const arr: Lead[] = (data.leads ?? []) as Lead[]
        arr.sort((a, b) => leadTime(b) - leadTime(a))
        setLeads(arr)
        setLeadsLoading(false)
      })
      .catch(() => setLeadsLoading(false))
  }

  useEffect(() => {
    if (authed) loadLeads()
  }, [authed])

  useEffect(() => {
    fetch("/api/promo")
      .then((r) => r.json())
      .then((data: PromoConfig) => setPromo(data))
      .catch(() => {
        /* keep default */
      })
  }, [])

  // Load saved IT service overrides so the inputs show what was last saved
  // rather than the static data-file values.
  useEffect(() => {
    fetch("/api/catalog")
      .then((r) => r.json())
      .then((data) => {
        const overrides = normaliseOverrides(data)
        const merged = mergeITServices(itServiceItems, overrides)
        setPkgEdits(buildPkgEdits(merged))
        setOverviewEdits(buildOverviewEdits(merged))
        setEstimateEdits(buildEstimateEdits(mergeITEstimates(itServices, overrides)))
      })
      .catch(() => {
        /* keep the data-file defaults */
      })
      .finally(() => setItConfigLoading(false))
  }, [])

  const savePromo = async () => {
    try {
      const res = await fetch("/api/promo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(promo),
      })
      if (res.ok) {
        const data = await res.json()
        if (data.config) setPromo(data.config as PromoConfig)
        setPromoSaved(true)
        setTimeout(() => setPromoSaved(false), 2000)
      }
    } catch {
      /* prototype — ignore */
    }
  }

  const setPromoCat = (cat: PromoCategory, patch: Partial<{ percent: number; active: boolean }>) =>
    setPromo((p) => ({ ...p, [cat]: { ...p[cat], ...patch } }))

  const login = async () => {
    const res = await fetch("/api/admin/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin", password: pw }),
    }).catch(() => null)
    if (res?.ok) {
      setAuthed(true)
      setPwError(false)
    } else {
      setPwError(true)
      setPw("")
    }
  }

  const logout = () => {
    fetch("/api/admin/session", { method: "DELETE" }).catch(() => {})
    setAuthed(false)
  }

  const save = async (payload: Record<string, unknown>, key: string) => {
    setSaveStatus((s) => ({ ...s, [key]: "saving" }))
    let result: SaveState = "saved"
    try {
      const res = await fetch("/api/dashboard/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      // The route now returns a real status, so a failed write surfaces to the
      // admin instead of showing a green tick over nothing.
      if (!res.ok) result = "error"
    } catch {
      result = "error"
    }
    setSaveStatus((s) => ({ ...s, [key]: result }))
    setTimeout(
      () =>
        setSaveStatus((s) => {
          if (s[key] !== result) return s
          const rest = { ...s }
          delete rest[key]
          return rest
        }),
      3000
    )
  }

  const updateStatus = async (leadId: string | undefined, status: string) => {
    setLeads((prev) =>
      prev.map((l) => (l.id === leadId ? { ...l, status } : l))
    )
    if (!leadId) return
    try {
      await fetch("/api/dashboard/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId, status }),
      })
    } catch {
      /* ignore */
    }
  }

  /* ─────────── counts & filters ─────────── */
  const countWhere = (fn: (s: string) => boolean) =>
    leads.filter((l) => fn((l.service ?? "").toLowerCase())).length
  const securityCount = countWhere((s) => s.includes("security"))
  const carCount = countWhere((s) => s.includes("car"))
  const itCount = countWhere(
    (s) => s.includes("it") || s.includes("web") || s.includes("app") || s.includes("ai")
  )

  const matchesFilter = (l: Lead, f: string): boolean => {
    const svc = (l.service ?? "").toLowerCase()
    const src = (l.source ?? "").toLowerCase()
    switch (f) {
      case "Security":
        return svc.includes("security")
      case "Car Rental":
        return svc.includes("car")
      case "IT & AI":
        return (
          svc.includes("it") || svc.includes("web") || svc.includes("app") || svc.includes("ai")
        )
      case "Contact":
        return src.includes("contact")
      case "AI Chat":
        return src.includes("ai_chat") || src.includes("chat")
      default:
        return true
    }
  }

  const filteredLeads = leads.filter((l) => matchesFilter(l, leadsFilter))
  const enquiries = leads.filter((l) => (l.source ?? "").toLowerCase().includes("contact"))

  /* ─────────────────────── PASSWORD GATE ─────────────────────── */
  if (!authed) {
    return (
      <div className="bg-[#0d0d1a] min-h-screen flex items-center justify-center px-4 relative overflow-hidden">
        <div
          className="absolute inset-0 opacity-[0.4]"
          style={{
            backgroundImage: "radial-gradient(rgba(127,133,247,0.15) 1px, transparent 1px)",
            backgroundSize: "32px 32px",
          }}
        />
        <div className="relative bg-white rounded-[24px] p-10 shadow-xl max-w-[400px] w-full text-center">
          <div className="bg-[#7f85f7] w-14 h-14 rounded-[16px] mx-auto mb-5 flex items-center justify-center">
            <LayoutDashboard size={28} className="text-white" />
          </div>
          <div className="font-bold text-[20px] text-[#1a1a2e]">{SITE_FULL}</div>
          <div className="text-[#666] text-[14px] mt-1">Admin Dashboard</div>

          <div className="relative mt-8">
            <input
              type={showPw ? "text" : "password"}
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && login()}
              placeholder="Enter password"
              className="w-full border border-[#e8e8f0] rounded-[10px] h-[52px] px-4 pr-12 text-[15px] outline-none focus:border-[#7f85f7] transition-colors"
            />
            <span
              onClick={() => setShowPw((v) => !v)}
              className="absolute right-4 top-1/2 -translate-y-1/2 cursor-pointer text-[#9496a8] hover:text-[#1a1a2e]"
            >
              {showPw ? <EyeOff size={18} /> : <Eye size={18} />}
            </span>
          </div>

          {pwError && (
            <p className="text-red-500 text-[13px] mt-2 flex items-center justify-center gap-1">
              <AlertCircle size={13} /> Incorrect password
            </p>
          )}

          <button
            onClick={login}
            className="mt-4 w-full bg-[#7f85f7] text-white rounded-[10px] h-[52px] font-semibold text-[15px] hover:bg-[#6b71f0] transition-colors"
          >
            Log in
          </button>
        </div>
      </div>
    )
  }

  /* ─────────────────────── DASHBOARD ─────────────────────── */
  const navItems = [
    { id: "overview", label: "Overview", Icon: LayoutDashboard },
    { id: "security", label: "Security", Icon: ShieldCheck },
    { id: "products-db", label: "Products (DB)", Icon: Database },
    { id: "packages", label: "Packages", Icon: Package2 },
    { id: "car-rental", label: "Car Rental", Icon: Car },
    { id: "offers", label: "Offers", Icon: Tag },
    { id: "active-rentals", label: "Active Rentals", Icon: Undo2 },
    { id: "it-services", label: "IT Services", Icon: Monitor },
    { id: "discounts", label: "Discounts", Icon: Percent },
    { id: "leads", label: "Leads", Icon: Users },
    { id: "enquiries", label: "Enquiries", Icon: MessageSquare },
    // Its own page (/dashboard/agents) rather than a tab.
    { id: "agents", label: "Agents", Icon: Bot, href: "/dashboard/agents" },
  ]

  const openNav = (item: (typeof navItems)[number]) => {
    if (item.href) router.push(item.href)
    else setTab(item.id)
  }

  const activeService =
    itServiceItems.find((s) => s.id === itTab) ?? itServiceItems[0]

  return (
    <div className="bg-[#f5f5f8] min-h-screen flex">
      {/* MOBILE TOP BAR — shown below lg only */}
      <div className="lg:hidden fixed top-0 left-0 right-0 z-50 bg-[#1a1a2e] border-b border-white/10 h-[56px] flex items-center justify-between px-4">
        <span className="text-white font-bold text-[16px]">{SITE_FULL}</span>
        <button
          onClick={() => setMobileMenuOpen((v) => !v)}
          className="text-white p-2"
          aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
        >
          {mobileMenuOpen ? <X size={22} /> : <Menu size={22} />}
        </button>
      </div>

      {/* MOBILE DRAWER OVERLAY */}
      {mobileMenuOpen && (
        <div
          className="lg:hidden fixed inset-0 bg-black/60 z-40"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* MOBILE SLIDE-OUT DRAWER */}
      <div
        className={`lg:hidden fixed top-0 left-0 h-full w-[260px] bg-[#1a1a2e] z-50 transform transition-transform duration-300 flex flex-col ${
          mobileMenuOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="px-6 py-5 border-b border-white/10 flex items-center justify-between">
          <span className="text-white font-bold text-[16px]">{SITE_FULL}</span>
          <button
            onClick={() => setMobileMenuOpen(false)}
            className="text-[#9496a8] hover:text-white"
            aria-label="Close menu"
          >
            <X size={20} />
          </button>
        </div>

        <nav className="flex-1 py-4 overflow-y-auto">
          {navItems.map((item) => {
            const active = tab === item.id
            return (
              <button
                key={item.id}
                onClick={() => {
                  openNav(item)
                  setMobileMenuOpen(false)
                }}
                className={`w-full flex items-center gap-3 px-6 py-3.5 text-[14px] font-medium transition-colors ${
                  active
                    ? "bg-[#7f85f7]/20 text-[#7f85f7]"
                    : "text-[#9496a8] hover:text-white"
                }`}
              >
                <item.Icon size={18} />
                {item.label}
              </button>
            )
          })}
        </nav>

        <button
          onClick={logout}
          className="flex items-center gap-3 px-6 py-4 text-[#9496a8] hover:text-white border-t border-white/10 text-[14px]"
        >
          <LogOut size={16} />
          Logout
        </button>
      </div>

      {/* DESKTOP SIDEBAR — hidden below lg */}
      <aside className="hidden lg:flex w-[240px] flex-shrink-0 bg-[#1a1a2e] min-h-screen flex-col fixed left-0 top-0 h-full z-40">
        <div className="px-6 py-6 border-b border-white/10">
          <div className="text-white font-bold text-[16px]">{SITE_FULL}</div>
          <div className="text-[#666880] text-[11px] mt-0.5">Admin Panel</div>
        </div>

        <nav className="flex-1 py-4 overflow-y-auto">
          {navItems.map((item) => {
            const active = tab === item.id
            return (
              <button
                key={item.id}
                onClick={() => openNav(item)}
                className={`w-full flex items-center gap-3 px-6 py-3 cursor-pointer transition-colors duration-200 font-medium text-[14px] ${
                  active
                    ? "bg-[#7f85f7]/20 text-[#7f85f7] border-r-2 border-[#7f85f7]"
                    : "text-[#9496a8] hover:bg-white/5 hover:text-white"
                }`}
              >
                <item.Icon size={18} />
                {item.label}
              </button>
            )
          })}
        </nav>

        <button
          onClick={logout}
          className="mt-auto px-6 py-4 border-t border-white/10 flex items-center gap-3 text-[#666880] hover:text-white cursor-pointer text-[14px] transition-colors"
        >
          <LogOut size={16} />
          Logout
        </button>
      </aside>

      {/* MAIN */}
      <main className="ml-0 lg:ml-[240px] flex-1 min-w-0 min-h-screen bg-[#f5f5f8] pt-[72px] lg:pt-8 px-4 lg:px-8 pb-4 lg:pb-8">
        {/* ───────── OVERVIEW ───────── */}
        {tab === "overview" && (
          <div>
            <h1 className="font-bold text-[28px] text-[#1a1a2e] mb-8">Dashboard Overview</h1>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <StatCard
                iconBg="bg-[#eeedfe]"
                icon={<Users size={20} className="text-[#7f85f7]" />}
                value={leads.length}
                label="Total Leads"
                sub="All time"
              />
              <StatCard
                iconBg="bg-[rgba(245,124,0,0.12)]"
                icon={<ShieldCheck size={20} className="text-[#f57c00]" />}
                value={securityCount}
                label="Security Quotes"
                sub="All time"
              />
              <StatCard
                iconBg="bg-[rgba(76,175,80,0.12)]"
                icon={<Car size={20} className="text-[#4caf50]" />}
                value={carCount}
                label="Car Rental Quotes"
                sub="All time"
              />
              <StatCard
                iconBg="bg-[#eeedfe]"
                icon={<Monitor size={20} className="text-[#7f85f7]" />}
                value={itCount}
                label="IT & AI Quotes"
                sub="All time"
              />
            </div>

            {/* Recent leads */}
            <div className="bg-white rounded-[16px] border border-[#e8e8f0] p-6 mt-6">
              <div className="flex justify-between items-center mb-4">
                <h2 className="font-bold text-[18px] text-[#1a1a2e]">Recent Leads</h2>
                <button
                  onClick={() => setTab("leads")}
                  className="text-[#7f85f7] text-[13px] font-medium flex items-center gap-1 hover:underline"
                >
                  View All <ChevronRight size={14} />
                </button>
              </div>

              {leadsLoading ? (
                <p className="text-[#9496a8] text-[14px] py-8 text-center">Loading…</p>
              ) : leads.length === 0 ? (
                <p className="text-[#9496a8] text-[14px] py-8 text-center">No leads yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left min-w-[560px]">
                    <thead>
                      <tr className="text-[11px] font-semibold text-[#9496a8] uppercase tracking-wider">
                        <th className="py-2 pr-4">Name</th>
                        <th className="py-2 pr-4">Service</th>
                        <th className="py-2 pr-4">Date</th>
                        <th className="py-2 pr-4">Source</th>
                        <th className="py-2 pr-4">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {leads.slice(0, 5).map((l, i) => {
                        const b = serviceBadge(l.service)
                        const sp = sourcePill(l.source)
                        return (
                          <tr key={l.id ?? i} className="border-b border-[#f0f0f8] last:border-0">
                            <td className="py-3 pr-4 font-medium text-[14px] text-[#1a1a2e]">
                              {leadName(l)}
                            </td>
                            <td className="py-3 pr-4">
                              <span className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-full ${b.bg} ${b.text}`}>
                                {b.emoji} {l.service ?? "—"}
                              </span>
                            </td>
                            <td className="py-3 pr-4 text-[#9496a8] text-[13px]">{formatDate(l)}</td>
                            <td className="py-3 pr-4">
                              <span className={`text-[11px] font-medium px-2.5 py-1 rounded-full ${sp.cls}`}>
                                {sp.label}
                              </span>
                            </td>
                            <td className="py-3 pr-4">
                              <button
                                onClick={() => setTab("leads")}
                                className="text-[#7f85f7] text-[13px] font-medium hover:underline"
                              >
                                View
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ───────── SECURITY ───────── */}
        {tab === "security" && <SecurityProductsView />}

        {/* ───────── PRODUCTS (DB) ───────── */}
        {tab === "products-db" && <ProductsDbTab />}

        {/* ───────── PACKAGES ───────── */}
        {tab === "packages" && <PackagesDbTab />}

        {/* ───────── CAR RENTAL ───────── */}
        {tab === "car-rental" && <VehiclesDbTab />}

        {/* ───────── OFFERS ───────── */}
        {tab === "offers" && <OffersDbTab />}

        {/* ───────── ACTIVE RENTALS ───────── */}
        {tab === "active-rentals" && <ActiveRentalsDbTab />}

        {/* ───────── IT SERVICES ───────── */}
        {tab === "it-services" && (
          <div>
            <h1 className="font-bold text-[28px] text-[#1a1a2e] mb-2">
              IT &amp; AI Services
            </h1>
            <p className="text-[#666] text-[14px] mb-8">
              {itConfigLoading
                ? "Loading saved values…"
                : "Changes go live on the IT service pages and the quote wizard after you save."}
            </p>

            <div className="flex gap-2 flex-wrap mb-6">
              {itServiceItems.map((s) => (
                <button
                  key={s.id}
                  onClick={() => setItTab(s.id)}
                  className={`px-4 py-2 rounded-full text-[13px] font-medium border cursor-pointer transition-colors ${
                    itTab === s.id
                      ? "bg-[#7f85f7] border-[#7f85f7] text-white"
                      : "bg-white border-[#e8e8f0] text-[#666] hover:border-[#7f85f7]"
                  }`}
                >
                  {s.name}
                </button>
              ))}
            </div>

            {/* ── SECTION A — Estimated Price Range ── */}
            {(() => {
              const est = estimateEdits[activeService.id]
              const estKey = `estimate:${activeService.id}`
              const meta = itServices.find((s) => s.id === activeService.id)
              if (!est || !meta) return null
              const display = formatEstimateRange(est.estimatedFrom, est.estimatedTo)
              const invalid = est.estimatedFrom > est.estimatedTo
              const patch = (p: Partial<EstimateEdit>) =>
                setEstimateEdits((s) => ({
                  ...s,
                  [activeService.id]: { ...s[activeService.id], ...p },
                }))
              return (
                <div className="bg-white rounded-[16px] p-6 border border-[#e8e8f0] mb-6">
                  <h3 className="font-bold text-[16px] mb-1 flex items-center gap-2">
                    <span className="flex h-8 w-8 items-center justify-center rounded-[9px] bg-[#f4f4ff] text-[#7f85f7]">
                      <DynamicIcon name={meta.iconName} size={16} />
                    </span>
                    {meta.name} — Estimated Price Range
                  </h3>
                  <p className="text-[12px] text-[#9496a8] mb-4">
                    Shown on the IT services page and the project brief form,
                    always labelled as a guide. The real price is agreed in the
                    consultation.
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Estimated From ($)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={est.estimatedFrom}
                        onChange={(ev) => patch({ estimatedFrom: Number(ev.target.value) })}
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] font-bold text-[#7f85f7] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Estimated To ($)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={est.estimatedTo}
                        onChange={(ev) => patch({ estimatedTo: Number(ev.target.value) })}
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] font-bold text-[#7f85f7] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Display Text
                      </label>
                      <div className="w-full border border-dashed border-[#e8e8f0] rounded-[8px] px-3 h-[40px] flex items-center text-[14px] font-bold text-[#1a1a2e] bg-[#f9f9ff]">
                        {display}
                      </div>
                      <span className="text-[10px] text-[#9496a8]">
                        Generated from the two numbers
                      </span>
                    </div>
                  </div>

                  {invalid && (
                    <p className="mt-3 text-[12px] text-[#c62828] flex items-center gap-1.5">
                      <AlertCircle size={13} />
                      The &quot;from&quot; price is higher than the &quot;to&quot; price.
                    </p>
                  )}

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Badge
                      </label>
                      <input
                        type="text"
                        value={est.badge}
                        placeholder="e.g. Popular (leave blank for none)"
                        onChange={(ev) => patch({ badge: ev.target.value })}
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Typical Timeline
                      </label>
                      <div className="w-full border border-dashed border-[#e8e8f0] rounded-[8px] px-3 h-[40px] flex items-center text-[14px] text-[#666] bg-[#f9f9ff]">
                        {meta.timeline}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4">
                    <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                      Features (one per line)
                    </label>
                    <textarea
                      rows={6}
                      value={est.features.join("\n")}
                      onChange={(ev) => patch({ features: ev.target.value.split("\n") })}
                      className="w-full border border-[#e8e8f0] rounded-[8px] px-3 py-2 text-[13px] leading-relaxed focus:border-[#7f85f7] outline-none resize-y"
                    />
                  </div>

                  <StatusSaveBtn
                    state={saveStatus[estKey]}
                    idleLabel="Save Estimate"
                    idleClass="bg-[#7f85f7] text-white hover:bg-[#6b71f0]"
                    sizeClass="px-6 h-[38px] text-[13px]"
                    iconSize={14}
                    onClick={() => {
                      if (invalid) return
                      save(
                        {
                          type: "it-service",
                          serviceId: activeService.id,
                          estimatedFrom: est.estimatedFrom,
                          estimatedTo: est.estimatedTo,
                          estimatedDisplay: display,
                          features: est.features.map((f) => f.trim()).filter((f) => f),
                          badge: est.badge,
                        },
                        estKey
                      )
                    }}
                  />
                </div>
              )
            })()}

            {/* ── SECTION B — Service Overview ── */}
            {(() => {
              const ov = overviewEdits[activeService.id]
              const ovKey = `overview:${activeService.id}`
              if (!ov) return null
              return (
                <div className="bg-white rounded-[16px] p-6 border border-[#e8e8f0] mb-6">
                  <h3 className="font-bold text-[16px] mb-4">Service Overview</h3>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Tagline (shown on card)
                      </label>
                      <input
                        type="text"
                        value={ov.tagline}
                        onChange={(ev) =>
                          setOverviewEdits((s) => ({
                            ...s,
                            [activeService.id]: { ...s[activeService.id], tagline: ev.target.value },
                          }))
                        }
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Starting From (display text)
                      </label>
                      <input
                        type="text"
                        value={ov.startingFrom}
                        placeholder="From $2,500"
                        onChange={(ev) =>
                          setOverviewEdits((s) => ({
                            ...s,
                            [activeService.id]: { ...s[activeService.id], startingFrom: ev.target.value },
                          }))
                        }
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                  </div>

                  <div className="mt-4">
                    <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                      Description
                    </label>
                    <textarea
                      rows={3}
                      value={ov.description}
                      onChange={(ev) =>
                        setOverviewEdits((s) => ({
                          ...s,
                          [activeService.id]: { ...s[activeService.id], description: ev.target.value },
                        }))
                      }
                      className="w-full border border-[#e8e8f0] rounded-[8px] px-3 py-2 text-[14px] leading-relaxed focus:border-[#7f85f7] outline-none resize-y"
                    />
                  </div>

                  <StatusSaveBtn
                    state={saveStatus[ovKey]}
                    idleLabel="Save Overview"
                    idleClass="bg-[#7f85f7] text-white hover:bg-[#6b71f0]"
                    sizeClass="px-6 h-[38px] text-[13px]"
                    iconSize={14}
                    onClick={() =>
                      save(
                        {
                          type: "it-service-overview",
                          serviceId: activeService.id,
                          tagline: ov.tagline,
                          startingFrom: ov.startingFrom,
                          description: ov.description,
                        },
                        ovKey
                      )
                    }
                  />
                </div>
              )
            })()}

            {/* ── SECTION C — Packages & Pricing (detail pages) ── */}
            <h3 className="font-bold text-[16px] mb-4">Packages &amp; Pricing</h3>

            {activeService.packages.map((p) => {
              const key = `${activeService.id}:${p.id}`
              const e = pkgEdits[key]
              if (!e) return null
              return (
                <div
                  key={key}
                  className="bg-[#f9f9ff] rounded-[14px] p-5 mb-4 border border-[#e8e8f0]"
                >
                  <div className="font-semibold text-[15px] text-[#1a1a2e] mb-4 flex items-center gap-2">
                    {p.name}
                    {e.badge && (
                      <span className="bg-[#7f85f7] text-white text-[10px] font-bold px-2 py-0.5 rounded-full">
                        {e.badge}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Display Price
                      </label>
                      <input
                        type="text"
                        value={e.startingFrom}
                        placeholder="From $2,500"
                        onChange={(ev) =>
                          setPkgEdits((s) => ({
                            ...s,
                            [key]: { ...s[key], startingFrom: ev.target.value },
                          }))
                        }
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] focus:border-[#7f85f7] outline-none"
                      />
                      <span className="text-[10px] text-[#9496a8]">Shown to customers</span>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Numeric Value ($)
                      </label>
                      <input
                        type="number"
                        value={e.startingFromValue}
                        onChange={(ev) =>
                          setPkgEdits((s) => ({
                            ...s,
                            [key]: { ...s[key], startingFromValue: Number(ev.target.value) },
                          }))
                        }
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] font-bold text-[#7f85f7] focus:border-[#7f85f7] outline-none"
                      />
                      <span className="text-[10px] text-[#9496a8]">Used in quote calculator</span>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                        Badge
                      </label>
                      <input
                        type="text"
                        value={e.badge}
                        placeholder="e.g. Most Popular"
                        onChange={(ev) =>
                          setPkgEdits((s) => ({ ...s, [key]: { ...s[key], badge: ev.target.value } }))
                        }
                        className="w-full border border-[#e8e8f0] rounded-[8px] px-3 h-[40px] text-[14px] focus:border-[#7f85f7] outline-none"
                      />
                    </div>
                  </div>

                  <div className="mt-4">
                    <label className="block text-[11px] text-[#9496a8] uppercase tracking-wider mb-1.5">
                      Features (one per line)
                    </label>
                    <textarea
                      rows={6}
                      value={e.features.join("\n")}
                      onChange={(ev) =>
                        setPkgEdits((s) => ({
                          ...s,
                          [key]: { ...s[key], features: ev.target.value.split("\n") },
                        }))
                      }
                      className="w-full border border-[#e8e8f0] rounded-[8px] px-3 py-2 text-[13px] leading-relaxed focus:border-[#7f85f7] outline-none resize-y"
                    />
                  </div>

                  <StatusSaveBtn
                    state={saveStatus[key]}
                    idleLabel="Save Package"
                    idleClass="bg-[#1a1a2e] text-white hover:bg-[#2a2a45]"
                    sizeClass="px-5 h-[36px] text-[12px]"
                    iconSize={13}
                    onClick={() =>
                      save(
                        {
                          type: "it-package",
                          serviceId: activeService.id,
                          packageId: p.id,
                          startingFrom: e.startingFrom,
                          startingFromValue: e.startingFromValue,
                          badge: e.badge,
                          features: e.features.map((f) => f.trim()).filter((f) => f),
                        },
                        key
                      )
                    }
                  />
                </div>
              )
            })}
          </div>
        )}

        {/* ───────── DISCOUNTS ───────── */}
        {tab === "discounts" && (
          <div>
            <h1 className="font-bold text-[28px] text-[#1a1a2e] mb-2">
              Discounts &amp; Promotions
            </h1>
            <p className="text-[#666] text-[14px] mb-8">
              Set a discount per service. Active discounts drop prices across all
              product pages and run a scrolling announcement under the navbar.
            </p>

            {/* per-category controls */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-8">
              {(Object.keys(CATEGORY_LABELS) as PromoCategory[]).map((key) => {
                const cat = promo[key]
                return (
                  <div
                    key={key}
                    className="bg-white rounded-[16px] border border-[#e8e8f0] p-6"
                  >
                    <div className="flex items-center justify-between mb-5">
                      <h3 className="font-bold text-[15px] text-[#1a1a2e]">
                        {CATEGORY_LABELS[key]}
                      </h3>
                      <Toggle
                        on={cat.active}
                        onClick={() => setPromoCat(key, { active: !cat.active })}
                      />
                    </div>
                    <label className="text-[11px] text-[#9496a8] uppercase tracking-wider">
                      Discount %
                    </label>
                    <div className="flex items-center gap-2 mt-1">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={cat.percent}
                        onChange={(e) =>
                          setPromoCat(key, { percent: Number(e.target.value) })
                        }
                        className="w-[90px] border border-[#e8e8f0] rounded-[8px] px-3 h-[42px] text-[18px] font-bold text-[#7f85f7] focus:border-[#7f85f7] outline-none"
                      />
                      <Percent size={18} className="text-[#9496a8]" />
                    </div>
                    <p className="text-[11px] text-[#9496a8] mt-3">
                      {cat.active && cat.percent > 0
                        ? `Live: ${cat.percent}% off all ${CATEGORY_LABELS[key]} prices.`
                        : "Off — prices shown at full price."}
                    </p>
                  </div>
                )
              })}
            </div>

            {/* custom ticker message */}
            <div className="bg-white rounded-[16px] border border-[#e8e8f0] p-6 mb-6">
              <label className="font-bold text-[15px] text-[#1a1a2e]">
                Custom ticker message{" "}
                <span className="font-normal text-[#9496a8] text-[13px]">
                  (optional — overrides the auto message)
                </span>
              </label>
              <input
                type="text"
                value={promo.message}
                placeholder="e.g. End of financial year sale — 20% off everything this week!"
                onChange={(e) => setPromo((p) => ({ ...p, message: e.target.value }))}
                className="w-full mt-3 border border-[#e8e8f0] rounded-[10px] px-4 h-[48px] text-[14px] focus:border-[#7f85f7] outline-none"
              />
            </div>

            {/* ticker preview */}
            <div className="bg-[#0d0d1a] rounded-[12px] px-6 py-3 mb-6 overflow-hidden">
              <div className="text-[10px] uppercase tracking-wider text-[#666880] mb-1">
                Ticker preview
              </div>
              {buildTickerMessages(promo).length > 0 ? (
                <div className="text-white text-[13px] font-medium truncate">
                  {buildTickerMessages(promo).join("   ◆   ")}
                </div>
              ) : (
                <div className="text-[#666880] text-[13px]">
                  No active discounts — the ticker is hidden.
                </div>
              )}
            </div>

            <SaveBtn saved={promoSaved} onClick={savePromo} />
          </div>
        )}

        {/* ───────── LEADS ───────── */}
        {tab === "leads" && (
          <LeadsView
            title="Leads & Quote Requests"
            rows={filteredLeads}
            loading={leadsLoading}
            total={leads.length}
            securityCount={securityCount}
            carCount={carCount}
            itCount={itCount}
            filter={leadsFilter}
            setFilter={setLeadsFilter}
            onRefresh={loadLeads}
            onStatus={updateStatus}
            showFilters
          />
        )}

        {/* ───────── ENQUIRIES ───────── */}
        {tab === "enquiries" && (
          <LeadsView
            title="Contact Enquiries"
            rows={enquiries}
            loading={leadsLoading}
            total={enquiries.length}
            securityCount={securityCount}
            carCount={carCount}
            itCount={itCount}
            filter="All"
            setFilter={() => {}}
            onRefresh={loadLeads}
            onStatus={updateStatus}
            showFilters={false}
          />
        )}
      </main>
    </div>
  )
}

/* ───────────────────── Sub-components ───────────────────── */

function StatCard({
  iconBg,
  icon,
  value,
  label,
  sub,
}: {
  iconBg: string
  icon: React.ReactNode
  value: number
  label: string
  sub: string
}) {
  return (
    <div className="bg-white rounded-[16px] p-6 border border-[#e8e8f0] shadow-sm">
      <div className={`w-10 h-10 rounded-full flex items-center justify-center ${iconBg}`}>
        {icon}
      </div>
      <div className="font-bold text-[32px] text-[#1a1a2e] mt-4 leading-none">{value}</div>
      <div className="text-[#666] text-[13px] mt-2">{label}</div>
      <div className="text-[#9496a8] text-[11px] flex items-center gap-1">
        <TrendingUp size={11} /> {sub}
      </div>
    </div>
  )
}

function Th({ children }: { children: React.ReactNode }) {
  return <th className="px-4 py-3 whitespace-nowrap">{children}</th>
}

function Toggle({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <div
      onClick={onClick}
      className={`w-11 h-6 rounded-full cursor-pointer transition-colors duration-200 ${
        on ? "bg-[#7f85f7]" : "bg-[#e0e0e8]"
      }`}
    >
      <div
        className={`w-4 h-4 bg-white rounded-full mt-1 transition-transform duration-200 ${
          on ? "translate-x-6" : "translate-x-1"
        }`}
      />
    </div>
  )
}

/** Save button that reflects the real outcome of the request. */
function StatusSaveBtn({
  state,
  idleLabel,
  idleClass,
  sizeClass,
  iconSize,
  onClick,
}: {
  state?: SaveState
  idleLabel: string
  idleClass: string
  sizeClass: string
  iconSize: number
  onClick: () => void
}) {
  const tone =
    state === "saved"
      ? "bg-[#2e7d32] text-white"
      : state === "error"
        ? "bg-[#c62828] text-white"
        : state === "saving"
          ? "bg-[#c8c9d6] text-[#4a4b5c] cursor-not-allowed"
          : idleClass

  return (
    <button
      onClick={onClick}
      disabled={state === "saving"}
      className={`mt-5 rounded-[8px] font-medium flex items-center gap-1.5 transition-colors ${sizeClass} ${tone}`}
    >
      {state === "saving" && "Saving…"}
      {state === "saved" && (
        <>
          <Check size={iconSize} /> Saved
        </>
      )}
      {state === "error" && (
        <>
          <AlertCircle size={iconSize} /> Failed — try again
        </>
      )}
      {!state && idleLabel}
    </button>
  )
}

function SaveBtn({ saved, onClick }: { saved: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-[8px] px-4 h-[36px] text-[12px] font-medium flex items-center gap-1.5 transition-colors ${
        saved ? "bg-[#2e7d32] text-white" : "bg-[#7f85f7] text-white hover:bg-[#6b71f0]"
      }`}
    >
      {saved ? (
        <>
          <Check size={13} /> Saved
        </>
      ) : (
        <>
          <Save size={13} /> Save
        </>
      )}
    </button>
  )
}

function LeadsView({
  title,
  rows,
  loading,
  total,
  securityCount,
  carCount,
  itCount,
  filter,
  setFilter,
  onRefresh,
  onStatus,
  showFilters,
}: {
  title: string
  rows: Lead[]
  loading: boolean
  total: number
  securityCount: number
  carCount: number
  itCount: number
  filter: string
  setFilter: (f: string) => void
  onRefresh: () => void
  onStatus: (id: string | undefined, status: string) => void
  showFilters: boolean
}) {
  const FILTERS = ["All", "Security", "Car Rental", "IT & AI", "Contact", "AI Chat"]
  const pills = [
    { label: "Total", value: total },
    { label: "Security", value: securityCount },
    { label: "Car Rental", value: carCount },
    { label: "IT & AI", value: itCount },
  ]

  return (
    <div>
      <div className="flex justify-between items-start mb-2">
        <h1 className="font-bold text-[28px] text-[#1a1a2e]">{title}</h1>
        <button
          onClick={onRefresh}
          className="bg-white border border-[#e8e8f0] rounded-[8px] px-4 h-[36px] flex items-center gap-2 text-[13px] text-[#666] hover:border-[#7f85f7] transition-colors"
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {/* stat pills */}
      <div className="flex gap-3 flex-wrap mb-6 mt-4">
        {pills.map((p) => (
          <div
            key={p.label}
            className="bg-white border border-[#e8e8f0] rounded-full px-4 py-1.5 text-[13px] font-medium text-[#1a1a2e]"
          >
            {p.label}: {p.value}
          </div>
        ))}
      </div>

      {/* filter tabs */}
      {showFilters && (
        <div className="flex gap-2 flex-wrap mb-6">
          {FILTERS.map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`px-4 py-2 rounded-full text-[13px] font-medium border cursor-pointer transition-colors ${
                filter === f
                  ? "bg-[#7f85f7] border-[#7f85f7] text-white"
                  : "bg-white border-[#e8e8f0] text-[#666] hover:border-[#7f85f7]"
              }`}
            >
              {f}
            </button>
          ))}
        </div>
      )}

      <div className="bg-white rounded-[16px] border border-[#e8e8f0] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left min-w-[720px]">
            <thead>
              <tr className="bg-[#f8f8ff] text-[11px] font-semibold text-[#9496a8] uppercase tracking-wider">
                <Th>Name</Th>
                <Th>Service</Th>
                <Th>Contact</Th>
                <Th>Message</Th>
                <Th>Date</Th>
                <Th>Source</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {!loading &&
                rows.map((l, i) => {
                  const b = serviceBadge(l.service)
                  const sp = sourcePill(l.source)
                  const msg = leadMessage(l)
                  return (
                    <tr key={l.id ?? i} className="border-b border-[#f0f0f8] last:border-0 hover:bg-[#f9f9ff] align-top">
                      <td className="px-4 py-4">
                        <div className="font-semibold text-[14px] text-[#1a1a2e]">{leadName(l)}</div>
                        {l.company && (
                          <div className="text-[11px] text-[#9496a8]">{l.company}</div>
                        )}
                      </td>
                      <td className="px-4 py-4">
                        <span className={`inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-full ${b.bg} ${b.text}`}>
                          {b.emoji} {l.service ?? "—"}
                        </span>
                      </td>
                      <td className="px-4 py-4">
                        <div className="flex flex-col gap-1">
                          {l.phone && (
                            <span className="flex items-center gap-1 text-[#666] text-[12px]">
                              <Phone size={12} /> {l.phone}
                            </span>
                          )}
                          {l.email && (
                            <span className="flex items-center gap-1 text-[#666] text-[12px]">
                              <Mail size={12} /> {l.email}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-4">
                        <div
                          className="text-[13px] text-[#444] max-w-[200px]"
                          title={msg}
                        >
                          {msg.length > 60 ? msg.slice(0, 60) + "…" : msg || "—"}
                        </div>
                      </td>
                      <td className="px-4 py-4 text-[12px] text-[#9496a8] whitespace-nowrap">
                        <span className="flex items-center gap-1">
                          <Calendar size={12} /> {formatDate(l)}
                        </span>
                      </td>
                      <td className="px-4 py-4">
                        <span className={`text-[11px] font-medium px-2.5 py-1 rounded-full ${sp.cls}`}>
                          {sp.label}
                        </span>
                      </td>
                      <td className="px-4 py-4">
                        <select
                          value={l.status ?? "New"}
                          onChange={(e) => onStatus(l.id, e.target.value)}
                          className={`text-[12px] font-medium border rounded-[8px] px-2 h-[32px] outline-none cursor-pointer ${statusColor(l.status)}`}
                        >
                          {STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  )
                })}
            </tbody>
          </table>
        </div>

        {loading && (
          <p className="py-16 text-center text-[#9496a8] text-[14px]">Loading leads…</p>
        )}
        {!loading && rows.length === 0 && (
          <div className="py-16 text-center text-[#9496a8]">
            No leads yet. They appear here when customers submit quote forms.
          </div>
        )}
      </div>
    </div>
  )
}
