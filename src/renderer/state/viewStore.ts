import { create } from 'zustand'

/** Which page the window shows. */
export const useViewStore = create<{ view: 'home' | 'editor' }>(() => ({ view: 'home' }))

export const showEditor = () => useViewStore.setState({ view: 'editor' })
export const showHome = () => useViewStore.setState({ view: 'home' })
