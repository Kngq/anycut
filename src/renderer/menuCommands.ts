import { useEffect } from 'react'
import type { MenuCommand, MenuState, TextEdit } from '@shared/appMenu'
import { useAppDialog } from './components/AppDialogs'
import { useCropEditor } from './components/CropDialog'
import { useExportDialog } from './components/ExportDialog'
import { useExportStatus } from './export/runExport'
import { assetsFromPaths } from './media'
import { loadOpenedProject, saveProject } from './projectIO'
import { deleteSelectedKeyframe } from './state/keyframeStore'
import { useBinRequest, useLayoutStore, WINDOW_LAYOUTS, type WindowLayout } from './state/layoutStore'
import { useProjectStore } from './state/projectStore'
import { useRecentsStore } from './state/recentsStore'
import { useToastStore } from './state/toastStore'
import { showEditor, showHome, useViewStore } from './state/viewStore'
import { useVoiceover } from './state/voiceoverStore'
import { isTextEntry } from './textEntry'

/** Carries out the menu bar's commands (shared/appMenu.ts) and keeps its ticks and greyed-out items
 *  up to date. */

const store = () => useProjectStore.getState()
const editing = () => useViewStore.getState().view === 'editor'

/** Asks before unsaved work is thrown away. */
function mayDiscard(then: string): boolean {
  return !editing() || !store().dirty || confirm(`Discard unsaved changes and ${then}?`)
}

export function newProject() {
  if (!mayDiscard('start a new project')) return
  store().newProject()
  void window.api.lockProject(null)
  showEditor()
}

export async function openProject() {
  if (!mayDiscard('open another project')) return
  const opened = await window.api.openProjectDialog()
  if (!opened) return
  loadOpenedProject(opened)
  showEditor()
}

/** Returns whether the file was there. */
export async function openRecent(path: string): Promise<boolean> {
  if (!mayDiscard('open another project')) return true
  const opened = await window.api.openProjectAtPath(path)
  if (!opened) return false
  loadOpenedProject(opened)
  showEditor()
  return true
}

async function importMedia() {
  useBinRequest.getState().open('media')
  for (const asset of await assetsFromPaths(await window.api.openMediaDialog())) store().addAsset(asset)
}

function menuBusy(): boolean {
  return (
    useAppDialog.getState().open !== null ||
    useExportDialog.getState().open ||
    useCropEditor.getState().clipId !== null ||
    ['countdown', 'recording', 'saving'].includes(useVoiceover.getState().phase)
  )
}

const TIMELINE_EDITS: Partial<Record<MenuCommand, () => void>> = {
  undo: () => store().undo(),
  redo: () => store().redo(),
  split: () => store().splitClipAtPlayhead(),
  copy: () => store().copySelection(),
  cut: () => store().cutSelection(),
  paste: () => store().paste(),
  delete: () => void (deleteSelectedKeyframe() || store().deleteSelection()),
  selectAll: () => store().setSelection(store().project.tracks.flatMap((t) => t.clips.map((c) => c.id)))
}

/** `fromKey`: the item's keyboard shortcut was pressed, rather than the item clicked. */
export function runMenuCommand(command: MenuCommand, arg?: string, fromKey = false) {
  const edit = TIMELINE_EDITS[command]
  if (edit) {
    const el = document.activeElement
    // While typing, these edit the text, not the timeline.
    if (isTextEntry(el)) {
      if (command !== 'split') window.api.textEdit(command as TextEdit)
      return
    }
    if (!editing() || menuBusy()) return
    // App.tsx (or the media bin) answers these keys itself, except when a slider or tick box has
    // focus. Never do one twice.
    if (fromKey && el?.tagName !== 'INPUT') return
    return edit()
  }
  if (menuBusy()) return
  switch (command) {
    case 'settings':
    case 'shortcuts':
      return useAppDialog.setState({ open: command })
    case 'new':
      return newProject()
    case 'open':
      return void openProject()
    case 'openRecent':
      return void openRecent(arg!).then((found) => {
        if (!found) useToastStore.getState().push('error', "That project couldn't be found. It may have been moved or deleted.")
      })
  }
  if (!editing()) return
  switch (command) {
    case 'home':
      return void (mayDiscard('go back to Home') && showHome())
    case 'layout':
      return useLayoutStore.getState().setWindowLayout(arg as WindowLayout)
    case 'resetLayout':
      return useLayoutStore.getState().resetLayout()
    case 'save':
    case 'saveAs':
      // A name or number being typed is only applied when its box loses focus.
      ;(document.activeElement as HTMLElement | null)?.blur()
      return void saveProject(command === 'saveAs')
    case 'import':
      return void importMedia()
    case 'export':
      return useExportStatus.getState().running ? undefined : useExportDialog.getState().show()
  }
}

function menuState(): MenuState {
  return {
    editing: editing(),
    busy: menuBusy(),
    exporting: useExportStatus.getState().running,
    layout: useLayoutStore.getState().windowLayout,
    layouts: [...WINDOW_LAYOUTS],
    recents: useRecentsStore.getState().recents.map(({ path, name }) => ({ path, name }))
  }
}

export function useAppMenu() {
  useEffect(() => {
    let sent = ''
    const update = () => {
      const state = menuState()
      const key = JSON.stringify(state)
      if (key === sent) return
      sent = key
      window.api.setMenuState(state)
    }
    update()
    const stop = [
      useViewStore.subscribe(update),
      useLayoutStore.subscribe(update),
      useRecentsStore.subscribe(update),
      useAppDialog.subscribe(update),
      useExportDialog.subscribe(update),
      useExportStatus.subscribe((s, prev) => s.running !== prev.running && update()),
      useCropEditor.subscribe(update),
      useVoiceover.subscribe(update),
      window.api.onMenuCommand(runMenuCommand)
    ]
    return () => stop.forEach((fn) => fn())
  }, [])
}
