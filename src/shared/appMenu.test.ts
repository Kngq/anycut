import { describe, expect, it } from 'vitest'
import { appMenu, NO_WINDOW, type MenuNode, type MenuState } from './appMenu'

const state: MenuState = { ...NO_WINDOW, editing: true, layout: 'media', layouts: [{ id: 'default', label: 'Default' }, { id: 'media', label: 'Media' }], recents: [{ path: '/a.fcproj', name: 'A' }] }
type Any = { label?: string; submenu?: MenuNode[]; enabled?: boolean; checked?: boolean; accelerator?: string }
const menu = (s: MenuState, title: string) => (appMenu(s, true) as Any[]).find((m) => m.label === title)!.submenu as Any[]
const find = (s: MenuState, title: string, label: string) => menu(s, title).find((n) => n.label === label)!
const flat = (nodes: Any[]): Any[] => nodes.flatMap((n) => [n, ...flat((n.submenu ?? []) as Any[])])

describe('appMenu', () => {
  it('has CapCut’s menus in order', () => {
    expect((appMenu(state, true) as Any[]).map((m) => m.label)).toEqual(['anycut', 'File', 'Edit', 'Help'])
  })

  it('ticks the current layout', () => {
    expect((find(state, 'anycut', 'Layout').submenu as Any[]).filter((n) => n.checked).map((n) => n.label)).toEqual(['Media'])
  })

  it('greys out what needs a project on the Home page', () => {
    const home = { ...state, editing: false }
    for (const label of ['Save', 'Save As…', 'Import', 'Export']) expect(find(home, 'File', label).enabled).toBe(false)
    expect(find(home, 'File', 'New Project').enabled).toBe(true)
    expect(find({ ...state, exporting: true }, 'File', 'Export').enabled).toBe(false)
  })

  it('never greys out Edit, so its shortcuts always reach text boxes', () => {
    expect(menu({ ...NO_WINDOW, busy: true }, 'Edit').every((n) => n.enabled === undefined)).toBe(true)
  })

  it('uses each shortcut once', () => {
    const keys = flat(appMenu(state, true) as Any[]).flatMap((n) => n.accelerator ?? [])
    expect(new Set(keys).size).toBe(keys.length)
  })
})
