import { useEffect, useState } from 'react'

const SECTION_KEY = 'anycut.inspectorSections'
function readOpenSections(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(SECTION_KEY) ?? '{}') as Record<string, boolean>
  } catch {
    return {}
  }
}

/** A collapsible inspector group (CapCut's "Transform", "Blend", … headers with a chevron).
 *  Open/closed state is remembered per title. */
export default function Section({
  title,
  children,
  action,
  beside,
  reveal,
  startClosed
}: {
  title: string
  children: React.ReactNode
  /** Right end of the header. */
  action?: React.ReactNode
  /** Straight after the title. */
  beside?: React.ReactNode
  /** Opens a closed section whenever this changes to something truthy. */
  reveal?: unknown
  /** Closed until it's opened for the first time. */
  startClosed?: boolean
}) {
  const [open, setOpen] = useState(() => readOpenSections()[title] ?? !startClosed)
  useEffect(() => {
    if (reveal) setOpen(true)
  }, [reveal])
  const toggle = () => {
    setOpen((o) => {
      try {
        localStorage.setItem(SECTION_KEY, JSON.stringify({ ...readOpenSections(), [title]: !o }))
      } catch {
        /* per-viewer convenience only */
      }
      return !o
    })
  }
  return (
    <section className={`insp-section ${open ? 'open' : ''}`}>
      <div className="insp-section-head">
        <button className="insp-section-toggle" aria-expanded={open} onClick={toggle}>
          <svg className="insp-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {title}
        </button>
        {beside}
        {action}
      </div>
      {open && <div className="insp-section-body">{children}</div>}
    </section>
  )
}
