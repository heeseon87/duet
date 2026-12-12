// Duet served as a claude.ai artifact: no Duet server, the artifact's own db instead. The page reads the maps and the
// terminals list there, and sends to a terminal through the viewer's private mailbox (data/users/{id}/lists/mail),
// which that terminal's mod polls. `api.ts` routes here the server paths this covers, and turns db snapshots into the
// events the server would have sent; any other path is refused, and the screens that need it say so.
//
// The page's db has no document versions: it writes nothing under `maps` (a write there could undo the mod's), only
// its own mailbox and presence. A comment goes as mail too, and the mod files it on its thread.
import type { Db, DbOp, DbWhere } from '../../shared/artifactDb.ts'
import { DbError } from '../../shared/artifactDb.ts'
import { deliveryOf, type CanvasRevision, type Delivery, type PromptState } from '../../shared/canvas.ts'
import { DbMapStore, revPath } from '../../shared/dbMapStore.ts'
import { MapStoreError } from '../../shared/mapStore.ts'
import { liveTerminals, Mailbox, mailPath, PRESENCE_MS, type Mail, type TerminalDoc } from '../../shared/mailbox.ts'
import { composePrompt } from '../../shared/prompt.ts'
import type { CanvasThread, ContextItem, ServerEvent, TerminalInfo, Workspace } from '../../shared/protocol.ts'

// The page db's surface this file uses (the runtime's own types are not published as a package).
type Snap = { id: string; exists: boolean; data(): Record<string, unknown> | undefined; metadata: { fromCache: boolean } }
type QuerySnap = { docs: Snap[]; metadata: { fromCache: boolean } }
type PageQuery = {
  where(field: string, op: string, value: unknown): PageQuery
  orderBy(field: string, dir?: 'asc' | 'desc'): PageQuery
  limit(n: number): PageQuery
  get(): Promise<QuerySnap>
  onSnapshot(next: (s: QuerySnap) => void, error?: (e: { code: string; message: string }) => void): () => void
}
type PageRef = {
  get(): Promise<Snap>
  set(data: Record<string, unknown>): Promise<void>
  update(data: Record<string, unknown>): Promise<void>
  delete(): Promise<void>
}
type PageDb = { doc(path: string): PageRef; collection(path: string): PageQuery }
type PageUser = { id(): Promise<string | null> }
type Claude = { use(name: string): Promise<unknown> }

declare global {
  interface Window { claude?: Claude }
}

/** The page runs inside a claude.ai artifact: its runtime is there from the first line of the script. */
export const IN_ARTIFACT = typeof window !== 'undefined' && typeof window.claude?.use === 'function'

/** The one workspace an artifact page shows: the repository its artifact belongs to. */
export const ARTIFACT_WS = 'artifact'
const WORKSPACE: Workspace = { path: ARTIFACT_WS, name: '이 저장소', lastOpened: 0 }

/** What a refused path throws: `api.ts` gives it to the screen that asked, as a server error would be. */
export class NotHere extends Error {
  readonly status = 501
  constructor() {
    super('아티팩트 화면에서는 아직 이 기능을 쓸 수 없어. 지도 보기, 코멘트, 터미널로 보내기만 돼.')
  }
}

/**
 * The page db as the shared `Db` port, for reading maps and for the viewer's own mailbox. It has no versions, so a
 * write that names one is refused outside the viewer's own `data/users/{id}`, where no one else writes.
 */
export function pageDbPort(db: PageDb, me: string): Db {
  const mine = `data/users/${me}/`
  const docOf = (s: Snap) => ({ id: s.id, data: s.data() as never, version: 0 })
  return {
    async get(path) {
      const s = await db.doc(path).get()
      return s.exists ? docOf(s) : null
    },
    async query(collection, opts: { orderBy?: string; limit?: number; where?: DbWhere[] } = {}) {
      let q = db.collection(collection)
      for (const w of opts.where ?? []) q = q.where(w.field, w.op, w.value)
      if (opts.orderBy) q = q.orderBy(opts.orderBy.replace(/^-/, ''), opts.orderBy.startsWith('-') ? 'desc' : 'asc')
      if (opts.limit) q = q.limit(opts.limit)
      return (await q.get()).docs.map(docOf)
    },
    async write(ops: DbOp[]) {
      const guarded = ops.find(o => o.ifVersion !== undefined && !o.path.startsWith(mine))
      if (guarded) throw new DbError('unsupported', `the page cannot write ${guarded.path} at a version`)
      for (const o of ops) {
        const ref = db.doc(o.path), data = (o.data ?? {}) as Record<string, unknown>
        if (o.op === 'delete') await ref.delete()
        else if (o.op === 'update') await ref.update(data)
        else if (o.op === 'merge') await ((await ref.get()).exists ? ref.update(data) : ref.set(data))
        else await ref.set(data)
      }
      return { versions: ops.map(() => 0) }
    },
    async whoami() {
      return me
    },
  }
}

type Ctx = { db: PageDb; me: string; store: DbMapStore; box: Mailbox; port: Db }
let ready: Promise<Ctx> | undefined

function context(): Promise<Ctx> {
  // A failed start is not kept: the next call tries again.
  return ready ??= (async () => {
    const claude = window.claude
    const db = (await claude?.use('db')) as PageDb | null
    const user = (await claude?.use('user')) as PageUser | null
    const me = await user?.id()
    if (!db || !me) throw new Error('이 아티팩트의 db에 닿지 못했어. claude.ai에 로그인한 채로 열어 줘.')
    const port = pageDbPort(db, me)
    return { db, me, port, store: new DbMapStore(port, async () => {}), box: new Mailbox(port, me) }
  })().catch((e: unknown) => {
    ready = undefined
    throw e
  })
}

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status })

/** The terminal a send goes to, as the server refuses one: none picked, or not live and the viewer's. */
function targetOf(me: string, id: unknown): string {
  if (typeof id !== 'string' || !id) throw httpError(409, '연결된 터미널이 없어. Claude Code 터미널에서 /duet을 켜 줘.')
  if (!terminalsNow(me).some(t => t.id === id)) throw httpError(410, '그 터미널은 닫혔어. 다른 터미널을 골라 줘.')
  return id
}

const STATUS: Record<string, number> = { bad_name: 400, not_found: 404, exists: 409, conflict: 409, too_large: 413 }

// ---------------------------------------------------------------- what the db holds now

/** The viewer's mail that is not final, by id: where each sent thread item stands. */
let mail = new Map<string, Mail>()
/** The terminals list as the db last gave it; filtered to the live ones of the viewer at each read. */
let terminalDocs: { id: string; data: Partial<TerminalDoc> }[] = []
let heads = new Map<string, { revision: number; openThreads: number; updated: number }>()

function terminalsNow(me: string): TerminalInfo[] {
  return liveTerminals(terminalDocs, me, Date.now()).map(t => ({
    id: t.id, workspace: ARTIFACT_WS, cwd: t.cwd, label: t.label, ...(t.pin ? { map: t.pin } : {}),
    lastSeen: t.seenAt, status: t.isWorking ? 'working' : 'idle',
  }))
}

function liveOf(id: string): PromptState | undefined {
  const m = mail.get(id)
  if (!m) return undefined
  if (m.state === 'queued') {
    const queued = [...mail.entries()].filter(([, x]) => x.state === 'queued' && x.to === m.to).sort((a, b) => a[1].sentAt - b[1].sentAt)
    return { state: 'queued', position: queued.findIndex(([k]) => k === id) + 1 }
  }
  if (m.state === 'taken') return { state: 'delivered' }
  if (m.state === 'working') return { state: 'working' }
  return undefined
}

function deliveriesOf(threads: CanvasThread[], revisions: CanvasRevision[]): Record<string, Delivery> {
  const out: Record<string, Delivery> = {}
  for (const t of threads) t.items.forEach((item, i) => {
    const d = deliveryOf(t.items, i, item.messageId ? liveOf(item.messageId) : undefined, () => revisions)
    if (d) out[item.id] = d
  })
  return out
}

/** The newest revisions of a map, oldest first: each is a whole map, so a long history is cut. */
const HISTORY_MAX = 30
/** Revisions are written once: a map's list is read again only when its head moves. */
const histories = new Map<string, { revision: number; revs: Promise<CanvasRevision[]> }>()

function history(c: Ctx, name: string, revision: number | undefined): Promise<CanvasRevision[]> {
  const known = histories.get(name)
  if (known && revision !== undefined && known.revision === revision) return known.revs
  const revs = c.port.query<CanvasRevision>(`maps/${name}/revs`, { orderBy: '-revision', limit: HISTORY_MAX })
    .then(docs => docs.map(d => d.data).sort((a, b) => a.revision - b.revision))
  if (revision !== undefined) histories.set(name, { revision, revs: revs.catch(e => { histories.delete(name); throw e }) })
  return revs
}

const historyItems = (revs: CanvasRevision[]) => revs.map(r => ({ revision: r.revision, by: r.by, ...(r.note ? { note: r.note } : {}), ts: r.ts }))

// ---------------------------------------------------------------- the server paths it answers

/** One call the screens make to the Duet server, answered from the artifact's db. */
export async function dbCall(method: string, path: string, body?: unknown): Promise<unknown> {
  try {
    return await answer(method, path, body)
  } catch (e) {
    if (e instanceof MapStoreError) throw httpError(STATUS[e.code] ?? 500, e.message)
    throw e
  }
}

async function answer(method: string, path: string, body?: unknown): Promise<unknown> {
  const c = await context()
  const url = new URL(path, 'http://page')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  // `/api/canvas/orders/rev/3` → `GET /canvas/:/rev/:`: the name and the numbers are the variable segments.
  const route = `${method} /${parts.slice(1).map((p, i) => (i === 1 || /^\d+$/.test(p) ? ':' : p)).join('/')}`
  const b = (body ?? {}) as Record<string, unknown>
  switch (route) {
    case 'GET /workspaces': return [WORKSPACE]
    case 'POST /workspaces': return WORKSPACE
    case 'GET /side': return []
    case 'GET /terminals': return terminalsNow(c.me)
    case 'POST /terminals/:/messages': {
      const text = typeof b.text === 'string' ? b.text.trim() : ''
      if (!text) throw httpError(400, '빈 메시지야')
      const id = await c.box.post({ kind: 'prompt', to: targetOf(c.me, parts[2]), text: composePrompt(text, b.context as ContextItem[] | undefined) })
      return { id }
    }
    case 'GET /canvas': return c.store.list()
    case 'GET /canvas/:': {
      const name = parts[2]!
      watchThreads(c, name)
      const [head, threads] = await Promise.all([c.store.get(name), c.store.threads(name)])
      const revs = await history(c, name, head.revision)
      return { ...head, history: historyItems(revs), threads, deliveries: deliveriesOf(threads, revs) }
    }
    case 'GET /canvas/:/threads': {
      const name = parts[2]!
      const [threads, revs] = await Promise.all([c.store.threads(name), history(c, name, heads.get(name)?.revision)])
      return { threads, deliveries: deliveriesOf(threads, revs) }
    }
    case 'GET /canvas/:/rev/:': {
      const rev = await c.port.get<CanvasRevision>(revPath(parts[2]!, Number(parts[4])))
      if (!rev) throw httpError(404, `rev ${parts[4]}이 없어`)
      return { revision: rev.data.revision, map: rev.data.map }
    }
    case 'POST /canvas/:/comment': {
      const text = typeof b.text === 'string' ? b.text.trim() : ''
      if (!text) throw httpError(400, '빈 코멘트야')
      const to = targetOf(c.me, b.terminalId)
      const comment = { map: parts[2]!, target: String(b.target ?? ''), ...(typeof b.threadId === 'string' ? { threadId: b.threadId } : {}) }
      const id = await c.box.post({ kind: 'prompt', to, text, comment })
      return { messageId: id, terminalId: to }
    }
  }
  throw new NotHere()
}

// ---------------------------------------------------------------- the events the server would send

type Emit = (ev: ServerEvent) => void
let emit: Emit = () => undefined
/** A watch that ended leaves the page showing what it last heard: say so on the rail, as a lost server connection does. */
let lost: (e: { code: string; message: string }) => void = () => undefined
let watched: { name: string; stop: () => void } | undefined

/** The open map's threads: an answer or a comment on one changes no head, so the map's events come from here. */
function watchThreads(c: Ctx, name: string) {
  if (watched?.name === name) return
  watched?.stop()
  let first = true
  const stop = c.db.collection(`maps/${name}/threads`).onSnapshot(s => {
    if (first || s.metadata.fromCache) { first = false; return }
    emit({ topic: 'canvas', workspace: ARTIFACT_WS, name, revision: heads.get(name)?.revision ?? 0, by: 'agent' })
  }, lost)
  watched = { name, stop }
}

/**
 * Starts the watches that stand in for the server's events, once: the maps' heads, the terminals list, the viewer's
 * own open mail, and the presence that tells the viewer's terminals to poll fast. `online` is told when the db answers.
 */
export function startDbEvents(send: Emit, online: (ok: boolean) => void) {
  emit = send
  lost = e => {
    console.warn('duet: a db watch ended', e.code, e.message)
    online(false)
  }
  void context().then(c => {
    online(true)
    send({ topic: 'hello', version: 'artifact' })
    let firstHeads = true
    c.db.collection('maps').onSnapshot(s => {
      // A copy from an earlier visit is not what the db holds: wait for its answer.
      if (s.metadata.fromCache) return
      const next = new Map(s.docs.map(d => {
        const h = d.data() as { revision: number; openThreads: number; updated: number }
        return [d.id, { revision: h.revision, openThreads: h.openThreads, updated: h.updated }]
      }))
      const before = heads
      heads = next
      if (firstHeads) { firstHeads = false; return }
      if (next.size !== before.size || [...next.keys()].some(k => !before.has(k))) send({ topic: 'canvas-list', workspace: ARTIFACT_WS })
      for (const [name, h] of next) {
        const b = before.get(name)
        if (b && (b.revision !== h.revision || b.openThreads !== h.openThreads || b.updated !== h.updated)) {
          send({ topic: 'canvas', workspace: ARTIFACT_WS, name, revision: h.revision, by: 'agent' })
        }
      }
    }, lost)

    const tell = () => send({ topic: 'terminals', terminals: terminalsNow(c.me) })
    c.db.collection('terminals').onSnapshot(s => {
      if (s.metadata.fromCache && !s.docs.length) return
      terminalDocs = s.docs.map(d => ({ id: d.id, data: d.data() as Partial<TerminalDoc> }))
      tell()
    }, lost)
    // A terminal whose heartbeat stopped drops off without a write to tell of it.
    setInterval(tell, 15_000)

    c.db.collection(mailPath(c.me)).where('state', 'in', ['queued', 'taken', 'working']).onSnapshot(s => {
      mail = new Map(s.docs.map(d => [d.id, d.data() as Mail]))
      // The canvas follows its sent items' states when terminals change.
      tell()
    }, lost)

    keepPresence(c.box)
  }, (e: unknown) => {
    online(false)
    console.warn('duet:', e instanceof Error ? e.message : e)
  })
}

/** Presence while the tab is shown: at load, every PRESENCE_MS, and when it is shown again. */
function keepPresence(box: Mailbox) {
  const touch = () => { if (document.visibilityState === 'visible') void box.touch().catch(e => console.warn('duet: presence', e)) }
  touch()
  setInterval(touch, PRESENCE_MS)
  document.addEventListener('visibilitychange', touch)
}
