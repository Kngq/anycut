/**
 * The menu bar, as data: the names and order follow CapCut's (CapCut, File, Edit, Help), plus the
 * items anycut's old header had. electron/main/menu.ts turns it into the real menu; the renderer
 * carries the commands out (renderer/menuCommands.ts).
 */
export type MenuCommand =
  | 'settings'
  | 'home'
  | 'layout'
  | 'resetLayout'
  | 'new'
  | 'open'
  | 'openRecent'
  | 'save'
  | 'saveAs'
  | 'import'
  | 'export'
  | 'undo'
  | 'redo'
  | 'split'
  | 'copy'
  | 'cut'
  | 'paste'
  | 'delete'
  | 'selectAll'
  | 'shortcuts'

/** What the renderer tells the menu, so it can grey out and tick items. */
export interface MenuState {
  /** A project is open in the editor (not the Home page). */
  editing: boolean
  /** A window inside the app is in front, or a voiceover is being recorded. */
  busy: boolean
  exporting: boolean
  layout: string
  layouts: { id: string; label: string }[]
  recents: { path: string; name: string }[]
}

/** Edits done by the browser itself while typing in a text box. */
export type TextEdit = 'undo' | 'redo' | 'copy' | 'cut' | 'paste' | 'delete' | 'selectAll'

export const REPO_URL = 'https://github.com/Kngq/anycut'

export type MenuNode =
  | { type: 'separator' }
  | { role: 'about' | 'hide' | 'hideOthers' | 'unhide' | 'quit'; label?: string }
  | { label: string; submenu: MenuNode[]; enabled?: boolean }
  | { label: string; url: string }
  | { label: string; command: MenuCommand; arg?: string; accelerator?: string; enabled?: boolean; checked?: boolean }

export const NO_WINDOW: MenuState = { editing: false, busy: false, exporting: false, layout: '', layouts: [], recents: [] }

export function appMenu(s: MenuState, mac: boolean): MenuNode[] {
  const free = !s.busy
  const editor = s.editing && free
  const sep: MenuNode = { type: 'separator' }
  return [
    {
      label: 'anycut',
      submenu: [
        { role: 'about', label: 'About anycut' },
        { label: 'Settings…', command: 'settings', accelerator: 'CmdOrCtrl+,', enabled: free },
        sep,
        { label: 'Back to home page', command: 'home', enabled: editor },
        {
          label: 'Layout',
          enabled: editor,
          submenu: [
            ...s.layouts.map((l): MenuNode => ({ label: l.label, command: 'layout', arg: l.id, checked: l.id === s.layout, enabled: editor })),
            sep,
            { label: 'Reset current layout', command: 'resetLayout', enabled: editor }
          ]
        },
        {
          label: 'More',
          submenu: [
            { label: 'License', url: `${REPO_URL}/blob/main/LICENSE` },
            { label: 'Third-party copyright', url: `${REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md` }
          ]
        },
        sep,
        ...(mac ? ([{ role: 'hide', label: 'Hide anycut' }, { role: 'hideOthers' }, { role: 'unhide' }, sep] as MenuNode[]) : []),
        { role: 'quit', label: 'Quit anycut' }
      ]
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Project', command: 'new', accelerator: 'CmdOrCtrl+N', enabled: free },
        { label: 'Open…', command: 'open', accelerator: 'CmdOrCtrl+O', enabled: free },
        {
          label: 'Open Recent',
          enabled: free && s.recents.length > 0,
          submenu: s.recents.map((r): MenuNode => ({ label: r.name, command: 'openRecent', arg: r.path, enabled: free }))
        },
        sep,
        { label: 'Save', command: 'save', accelerator: 'CmdOrCtrl+S', enabled: editor },
        { label: 'Save As…', command: 'saveAs', accelerator: 'Shift+CmdOrCtrl+S', enabled: editor },
        sep,
        { label: 'Import', command: 'import', accelerator: 'CmdOrCtrl+I', enabled: editor },
        { label: 'Export', command: 'export', accelerator: 'CmdOrCtrl+E', enabled: editor && !s.exporting }
      ]
    },
    {
      // Always enabled: a greyed-out item would also block its shortcut inside text boxes.
      // macOS adds "Emoji & Symbols" at the end by itself.
      label: 'Edit',
      submenu: [
        { label: 'Undo', command: 'undo', accelerator: 'CmdOrCtrl+Z' },
        { label: 'Redo', command: 'redo', accelerator: 'Shift+CmdOrCtrl+Z' },
        sep,
        { label: 'Split', command: 'split', accelerator: 'CmdOrCtrl+B' },
        { label: 'Copy', command: 'copy', accelerator: 'CmdOrCtrl+C' },
        { label: 'Cut', command: 'cut', accelerator: 'CmdOrCtrl+X' },
        { label: 'Paste', command: 'paste', accelerator: 'CmdOrCtrl+V' },
        { label: 'Delete', command: 'delete' },
        { label: 'Select All', command: 'selectAll', accelerator: 'CmdOrCtrl+A' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Feedback', url: `${REPO_URL}/issues/new` },
        { label: 'Shortcuts', command: 'shortcuts', enabled: free }
      ]
    }
  ]
}
