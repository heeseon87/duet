import { create } from 'zustand'
import type { ContextItem, ServerEvent, TerminalInfo, Workspace } from '../../shared/protocol.ts'
import { api, ApiError, q, setReconnectHandler, subscribe } from './api.ts'
import { sendingTo, targetTerminal } from './terminalTarget.ts'
import { PALETTES, setPalette } from './lib/highlight.ts'
import { IN_ARTIFACT } from './dbBackend.ts'

export type Tab = 'canvas' | 'review'

const store = {
  get: (k: string) => { try { return localStorage.getItem(`duet.${k}`) } catch { return null } },
  set: (k: string, v: string) => { try { localStorage.setItem(`duet.${k}`, v) } catch { /* private mode */ } },
}

type Toast = { id: number; text: string; kind?: 'error' }

type AppState = {
  workspace?: Workspace
  workspaces: Workspace[]
  tab: Tab
  codePalette: string
  paletteOpen: boolean
  toasts: Toast[]
  /** Live terminals (Claude Code sessions running the Duet mod) of this workspace. */
  terminals: TerminalInfo[]
  /** The terminal the person picked; what things go to is `targetTerminal`. */
  currentTerminal?: string
  selectTerminal: (id: string) => void
  /** Text queued into the composer from elsewhere (canvas, review, empty states). */
  draft?: { text: string; context?: ContextItem[]; nonce: number }
  setTab: (t: Tab) => void
  setCodePalette: (id: string) => void
  toast: (text: string, kind?: 'error') => void
  openWorkspace: (path: string) => Promise<void>
  /** To the target terminal; with none, it throws the reason in the person's words and nothing is sent. */
  send: (text: string, context?: ContextItem[]) => Promise<void>
  setDraft: (text: string, context?: ContextItem[]) => void
  setPalette: (open: boolean) => void
}

export { targetTerminal }

let toastSeq = 0

export const useApp = create<AppState>((set, get) => ({
  workspaces: [],
  // An artifact page opens on the maps: its review shows a map's code, as its terminal last uploaded it.
  tab: IN_ARTIFACT ? 'canvas' : (store.get('tab') as Tab) || 'review',
  // A palette remembered from before it was dropped (a dark-only one) falls back to the first.
  codePalette: PALETTES.find(p => p.id === store.get('codePalette'))?.id ?? PALETTES[0].id,
  paletteOpen: false,
  toasts: [],
  terminals: [],

  setTab: tab => {
    store.set('tab', tab)
    set({ tab })
  },
  setCodePalette: id => { store.set('codePalette', id); setPalette(id); set({ codePalette: id }) },
  toast: (text, kind) => {
    const id = ++toastSeq
    set(s => ({ toasts: [...s.toasts, { id, text, kind }] }))
    setTimeout(() => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })), kind === 'error' ? 6000 : 3200)
  },

  openWorkspace: async path => {
    const ws = await api.post<Workspace>('/api/workspaces', { path })
    const workspaces = await api.get<Workspace[]>('/api/workspaces')
    if (!IN_ARTIFACT) {
      store.set('workspace', ws.path)
      const url = new URL(location.href)
      url.searchParams.set('ws', ws.path)
      history.replaceState(null, '', url)
    }
    const terminals = await api.get<TerminalInfo[]>(`/api/terminals${q({ ws: ws.path })}`)
    set({ workspace: ws, workspaces, terminals, currentTerminal: undefined })
    const terminal = store.get(`terminal:${ws.path}`)
    if (terminal && terminals.some(t => t.id === terminal)) get().selectTerminal(terminal)
  },

  selectTerminal: id => {
    const ws = get().workspace
    if (ws) store.set(`terminal:${ws.path}`, id)
    set({ currentTerminal: id })
  },

  send: async (text, context) => {
    const to = sendingTo(get())
    if ('refused' in to) throw new Error(to.refused)
    await api.post(`/api/terminals/${to.terminal}/messages`, { text, context })
  },

  setDraft: (text, context) => set({ draft: { text, context, nonce: Date.now() } }),
  setPalette: open => set({ paletteOpen: open }),
}))

// ---------------------------------------------------------------- live events

subscribe((ev: ServerEvent) => {
  if (ev.topic !== 'terminals') return
  const ws = useApp.getState().workspace?.path
  useApp.setState({ terminals: ev.terminals.filter(t => t.workspace === ws) })
})

// After a reconnect the server may have moved on: read the terminals again.
setReconnectHandler(() => {
  const ws = useApp.getState().workspace
  if (ws) void api.get<TerminalInfo[]>(`/api/terminals${q({ ws: ws.path })}`).then(terminals => useApp.setState({ terminals }))
})


export const local = store

setPalette(useApp.getState().codePalette)

// On an artifact page a request can be refused where the server never refuses it: a feature it cannot do yet (501),
// a map change with no terminal to make it (409), a terminal that did not answer in time. Callers that catch already
// say so; for the rest, say it here.
if (IN_ARTIFACT) {
  window.addEventListener('unhandledrejection', e => {
    if (e.reason instanceof ApiError) {
      e.preventDefault()
      useApp.getState().toast(e.reason.message, 'error')
    }
  })
}
