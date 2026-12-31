/** Text entry only: Space and shortcuts still work with a button, slider or clip focused. */
export function isTextEntry(el: Element | null): boolean {
  if (!el) return false
  if ((el as HTMLElement).isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true
  if (el.tagName !== 'INPUT') return false
  return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes((el as HTMLInputElement).type)
}
