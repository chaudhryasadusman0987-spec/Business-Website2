"use client"

import { usePathname } from "next/navigation"

// The admin dashboard has its own full-screen shell (fixed sidebar), so the
// public header, promo ticker, footer and chat bubble must not render there.
const ADMIN_PREFIXES = ["/dashboard"]

export default function HideOnAdmin({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? ""
  if (ADMIN_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return null
  return <>{children}</>
}
