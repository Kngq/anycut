import { app, ipcMain, Menu, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { appMenu, NO_WINDOW, type MenuCommand, type MenuNode, type MenuState, type TextEdit } from '@shared/appMenu'

/** The menu bar (shared/appMenu.ts). The renderer sends its state whenever that changes and
 *  carries out the commands. */
export function installMenu(getWindow: () => BrowserWindow | null, openWindow: () => void) {
  let state = NO_WINDOW

  function send(command: MenuCommand, arg: string | undefined, fromKey: boolean) {
    const win = getWindow()
    // macOS keeps the menu bar when the window is closed: New and Open bring the window back.
    if (win) win.webContents.send('menu:command', command, arg, fromKey)
    else openWindow()
  }

  function item(node: MenuNode): MenuItemConstructorOptions {
    if ('type' in node || 'role' in node) return node
    if ('submenu' in node) return { ...node, submenu: node.submenu.map(item) }
    if ('url' in node) return { label: node.label, click: () => void shell.openExternal(node.url) }
    const { command, arg, checked, ...rest } = node
    return {
      ...rest,
      ...(checked === undefined ? {} : { type: 'checkbox', checked }),
      click: (_item, _win, event) => {
        // The click flips the tick by itself; draw the real state again.
        if (checked !== undefined) build()
        send(command, arg, !!event.triggeredByAccelerator)
      }
    }
  }

  function build() {
    Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(state, process.platform === 'darwin').map(item)))
  }

  app.setAboutPanelOptions({ applicationName: 'anycut', applicationVersion: app.getVersion(), version: '', copyright: 'anycut contributors' })
  build()

  ipcMain.on('menu:state', (_e, next: MenuState) => {
    state = next
    build()
  })
  ipcMain.on('menu:textEdit', (e, edit: TextEdit) => e.sender[edit]())

  return {
    windowClosed() {
      state = NO_WINDOW
      build()
    }
  }
}
