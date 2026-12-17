"use client"

import { useCallback, useState } from "react"
import { Link2 } from "lucide-react"
import BookingLinkDialog from "./BookingLinkDialog"

/** "Send booking link" for one car. Opens on that car's saved website price. */
export default function BookingLinkButton({ vehicleId }: { vehicleId: string }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-[8px] px-3 h-[38px] text-[12px] font-semibold flex items-center gap-1.5 border border-[#7f85f7] text-[#534ab7] bg-white hover:bg-[#f0f0ff]"
      >
        <Link2 size={13} /> Send booking link
      </button>
      {open && <BookingLinkDialog draft={{ vehicleId }} onClose={close} />}
    </>
  )
}
