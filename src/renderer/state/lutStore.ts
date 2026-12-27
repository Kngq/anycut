import { create } from 'zustand'
import { parseLutFile, type ParsedLut } from '@shared/adjust'

/**
 * Adjust → LUT: the user's imported .cube / .3dl files (like CapCut's LUT list, kept across
 * projects in localStorage) and the parsed tables the preview grades with. Files are read
 * through the app's media protocol, so no extra IPC is needed.
 */
export interface LutEntry {
  path: string
  name: string
}

const KEY = 'anycut.luts'

function load(): LutEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((e) => typeof e?.path === 'string' && typeof e?.name === 'string') : []
  } catch {
    return []
  }
}

export const lutName = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.(cube|3dl)$/i, '')

interface LutState {
  luts: LutEntry[]
  /** Bumped when a parsed LUT arrives, so tiles redraw. */
  version: number
  add: (paths: string[]) => LutEntry[]
  remove: (path: string) => void
}

export const useLutStore = create<LutState>((set, get) => ({
  luts: load(),
  version: 0,
  add(paths) {
    const have = new Set(get().luts.map((l) => l.path))
    const added = paths.filter((p) => /\.(cube|3dl)$/i.test(p) && !have.has(p)).map((p) => ({ path: p, name: lutName(p) }))
    if (added.length) {
      const luts = [...get().luts, ...added]
      localStorage.setItem(KEY, JSON.stringify(luts))
      set({ luts })
    }
    return added
  },
  remove(path) {
    const luts = get().luts.filter((l) => l.path !== path)
    localStorage.setItem(KEY, JSON.stringify(luts))
    set({ luts })
  }
}))

const parsed = new Map<string, ParsedLut | null>()
const pending = new Set<string>()

/** The parsed LUT at `path`: undefined while loading (starts the load), null if unreadable. */
export function getParsedLut(path: string): ParsedLut | null | undefined {
  if (parsed.has(path)) return parsed.get(path)
  if (!pending.has(path)) {
    pending.add(path)
    fetch(window.api.fileUrl(path))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => parsed.set(path, parseLutFile(path, text)))
      .catch((err) => {
        console.warn('[lut] could not read', path, err)
        parsed.set(path, null)
      })
      .finally(() => {
        pending.delete(path)
        useLutStore.setState((s) => ({ version: s.version + 1 }))
      })
  }
  return undefined
}

/** Reads a LUT now (for import): resolves to an error message, or null when it parses. */
export async function checkLut(path: string): Promise<string | null> {
  try {
    const r = await fetch(window.api.fileUrl(path))
    if (!r.ok) return `couldn't read ${lutName(path)}`
    parsed.set(path, parseLutFile(path, await r.text()))
    return null
  } catch (err) {
    return `${lutName(path)}: ${err instanceof Error ? err.message : String(err)}`
  }
}
