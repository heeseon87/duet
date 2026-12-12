// Duet served as a claude.ai artifact: no Duet server, the artifact's own db instead. The page reads the maps and the
// terminals list there, and sends to a terminal through the viewer's private mailbox (data/users/{id}/lists/mail),
// which that terminal's mod polls. `api.ts` routes here the server paths this covers, and turns db snapshots into the
// events the server would have sent; any other path is refused, and the screens that need it say so.
//
// The page's db has no document versions: it writes nothing under `maps` (a write there could undo the mod's), only
// its own mailbox and presence. A comment goes as mail too, and the mod files it on its thread.
import type { Db, DbOp, DbWhere } from '../../shared/artifactDb.ts'
import { DbError } from '../../shared/artifactDb.ts'
import { deliveryOf, type CanvasPatch, type CanvasRevision, type Delivery, type PromptState } from '../../shared/canvas.ts'
import { DbMapStore, revPath } from '../../shared/dbMapStore.ts'
import { MapStoreError } from '../../shared/mapStore.ts'
import { liveTerminals, Mailbox, mailPath, newMailId, OP_TTL_MS, PRESENCE_MS, sidesPath, type GitRead, type Mail, type MapOp, type OpResult, type TerminalDoc } from '../../shared/mailbox.ts'
import { ANSWER_MAX, bindingOf, earlierOf, followUpOf, lastAt, lastTurn, mainPrompt, sideFailure, sidePrompt, type DecisionContext, type SideAnchor, type SideChat, type SideChatView, type SideTurn } from '../../shared/side.ts'
import { composePrompt } from '../../shared/prompt.ts'
import type { CanvasThread, ContextItem, DiffSource, GitInfo, ReviewComment, ServerEvent, TerminalInfo, Workspace } from '../../shared/protocol.ts'
import { hashOf, readBody, snapshotDiff, snapshotText, type CodeBody, type CodeHead } from '../../shared/codeSnapshot.ts'
import { reviewPrompt, sourceKey } from '../../shared/review.ts'
import { create } from 'zustand'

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
/** The page's workspace: the folder the terminals bound, as their code uploads say, so the maps' relative files resolve as they do there. */
const workspaceOf = (heads: Record<string, CodeHead>): Workspace => {
  const path = Object.values(heads).sort((a, b) => b.at - a.at)[0]?.workspace ?? ARTIFACT_WS
  return { path, name: path === ARTIFACT_WS ? '이 저장소' : path.split('/').pop()!, lastOpened: 0 }
}

/** Fixed at the first ask, so the events and the terminals list name the workspace the page opened. */
let pageWs: Workspace | undefined
const wsNow = () => pageWs?.path ?? ARTIFACT_WS
const pageWorkspace = async (c: Ctx) => (pageWs ??= workspaceOf(await codeHeads(c)))

/**
 * The maps' code as the terminals last uploaded it (by map), and whether one of the viewer's terminals is live: the
 * review's head says which snapshot it shows, and that no terminal will make a newer one.
 */
export const useSnapshots = create<{ heads: Record<string, CodeHead>; isLive: boolean }>(() => ({ heads: {}, isLive: false }))

/** What a refused path throws: `api.ts` gives it to the screen that asked, as a server error would be. */
export class NotHere extends Error {
  readonly status = 501
  constructor() {
    super('아티팩트 화면에서는 아직 이 기능을 쓸 수 없어.')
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

// ---------------------------------------------------------------- the maps' code

/** The heads, read once if the watch has not answered yet. */
let headsRead: Promise<void> | undefined
let isWatchingCode = false
function codeHeads(c: Ctx): Promise<Record<string, CodeHead>> {
  if (isWatchingCode) return Promise.resolve(useSnapshots.getState().heads)
  headsRead ??= c.port.query<CodeHead>('code').then(docs => {
    if (!isWatchingCode) useSnapshots.setState({ heads: Object.fromEntries(docs.map(d => [d.id, d.data])) })
  }, e => { headsRead = undefined; throw e })
  return headsRead.then(() => useSnapshots.getState().heads)
}

/** The snapshots of a repository, newest first; of one source when it is given. */
async function snapshotsOf(c: Ctx, root: string, source?: DiffSource): Promise<[string, CodeHead][]> {
  const key = source && sourceKey(source)
  return Object.entries(await codeHeads(c)).filter(([, h]) => h.root === root && (!key || sourceKey(h.source) === key)).sort((a, b) => b[1].at - a[1].at)
}

/** Bodies by the chunks that hold them: a body never changes under its `gen`. */
const bodies = new Map<string, Promise<CodeBody>>()
function bodyOf(c: Ctx, map: string, head: CodeHead): Promise<CodeBody> {
  const key = `${map}:${head.gen}`
  let b = bodies.get(key)
  if (!b) {
    bodies.set(key, b = readBody(c.port, map, head))
    b.catch(() => bodies.delete(key))
  }
  return b
}

/** The viewer's review comments on one source of one repository, kept in their own data. */
const reviewPath = (me: string, root: string, source: DiffSource) => `data/users/${me}/lists/reviews/${hashOf(`${root}\0${sourceKey(source)}`)}`
type ReviewDoc = { root: string; key: string; comments: ReviewComment[] }

async function readComments(c: Ctx, root: string, source: DiffSource): Promise<ReviewComment[]> {
  return (await c.port.get<ReviewDoc>(reviewPath(c.me, root, source)))?.data.comments ?? []
}

async function writeComments(c: Ctx, root: string, source: DiffSource, comments: ReviewComment[]) {
  await c.port.write([{ op: 'set', path: reviewPath(c.me, root, source), data: { root, key: sourceKey(source), comments } }])
}

/** The review's and code pane's paths, by their exact name: they carry what they ask about in the query or the body. */
async function reviewCall(c: Ctx, route: string, url: URL, b: Record<string, unknown>): Promise<{ value: unknown } | undefined> {
  const ws = url.searchParams.get('ws') ?? (typeof b.ws === 'string' ? b.ws : '')
  const source = b.source as DiffSource | undefined
  switch (route) {
    case 'GET /git/info': {
      // The terminal's branches and worktrees, which the source picker offers; with none live, what the snapshot says.
      const read = await readOf(c, ws, { read: 'info' }).catch(() => undefined)
      if (read) return { value: read.value }
      const [, h] = (await snapshotsOf(c, ws))[0] ?? []
      const info: GitInfo = { root: ws, ...(h?.branch ? { branch: h.branch } : {}), branches: [], worktrees: [], dirtyCount: 0 }
      return { value: info }
    }
    case 'GET /git/files': return { value: await filesOf(c, ws) }
    case 'GET /git/grep': return { value: await grepOf(c, ws, url.searchParams.get('q') ?? '') }
    case 'GET /git/log': return { value: (await readOf(c, ws, { read: 'log', ref: url.searchParams.get('ref') ?? 'HEAD', limit: Number(url.searchParams.get('limit') ?? 60) })).value }
    case 'GET /git/prs': return { value: (await readOf(c, ws, { read: 'prs' })).value }
    case 'GET /git/pr': {
      const n = url.searchParams.get('number')
      return { value: (await readOf(c, ws, { read: 'pr', ...(n ? { number: Number(n) } : {}) })).value }
    }
    case 'POST /review/upload': {
      // A refresh of the review asks the terminal that uploads this code for a new snapshot; the watch brings it.
      // The review refreshes more than once as it opens: one ask in a while is enough.
      const to = uploaderOf(c, ws)
      if (to && Date.now() - (uploadAsked.get(ws) ?? 0) > UPLOAD_EVERY_MS) {
        uploadAsked.set(ws, Date.now())
        void readFrom(c, to, ws, { read: 'upload' }).catch(() => undefined)
      }
      return { value: { ok: true } }
    }
    case 'GET /review/repos': return { value: [] }
    case 'POST /review/diff': {
      const [found] = await snapshotsOf(c, ws, source)
      if (!found) throw httpError(404, '이 코드의 스냅샷이 아직 없어. 아티팩트 화면의 리뷰는 지도에 묶인 코드를 터미널이 올린 스냅샷으로 보여 줘. 기준을 바꾸는 중이면 저장해 줘: 터미널이 그 코드를 올리면 여기에 보여.')
      return { value: snapshotDiff(found[1], await bodyOf(c, found[0], found[1]), typeof b.path === 'string' ? b.path : undefined) }
    }
    case 'GET /git/file': {
      const ref = url.searchParams.get('ref') ?? 'WORKTREE', path = url.searchParams.get('path') ?? ''
      for (const [map, h] of await snapshotsOf(c, ws)) {
        const text = snapshotText(h, await bodyOf(c, map, h), ref, path)
        if (text !== undefined) return { value: { exists: true, text } }
      }
      // Not uploaded is not the same as not there: a live terminal reads it; with none, say what the snapshot holds.
      const read = await readOf(c, ws, { read: 'file', ref, path }).catch(() => undefined)
      if (read) return { value: read.value }
      return { value: { exists: false, text: '', note: '이 파일은 터미널이 올린 스냅샷에 없어. 바뀐 파일과 지도 상자의 파일만 올라와. 터미널이 붙어 있으면 터미널이 읽어 줘.' } }
    }
    case 'POST /review/comments/get': return { value: source ? await readComments(c, ws, source) : [] }
    case 'POST /review/comments/put': {
      if (source) await writeComments(c, ws, source, (b.comments as ReviewComment[] | undefined) ?? [])
      return { value: { ok: true } }
    }
    case 'POST /review/send': {
      if (!source) throw httpError(400, '보낼 코멘트가 없어')
      const all = await readComments(c, ws, source)
      const ids = (b.ids as string[] | undefined) ?? []
      const chosen = all.filter(x => ids.includes(x.id))
      if (!chosen.length) throw httpError(400, '보낼 코멘트가 없어')
      const to = targetOf(c.me, b.terminalId)
      const context: ContextItem[] = chosen.map(x => ({ kind: 'review', path: x.path, lines: x.startLine === x.endLine ? `${x.startLine}` : `${x.startLine}-${x.endLine}`, label: x.body.split('\n')[0]!.slice(0, 60) }))
      const messageId = await c.box.post({ kind: 'prompt', to, text: composePrompt(reviewPrompt(chosen, String(b.header ?? ''), typeof b.extra === 'string' ? b.extra : undefined), context) })
      await writeComments(c, ws, source, all.map(x => (ids.includes(x.id) ? { ...x, state: 'sent', sentTo: { terminal: to, messageId } } : x)))
      return { value: { terminalId: to, messageId } }
    }
  }
  return undefined
}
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

/** The live terminals of the viewer whose mod makes map changes (`ops`): an older mod skips that mail. */
const changers = (me: string) => liveTerminals(terminalDocs, me, Date.now()).filter(t => t.ops)
const OLD_MOD = '이 터미널의 Duet mod가 지도 변경 요청을 모르는 옛 버전이야. 터미널을 새로 띄워 줘.'

/** The terminal a map change goes to: the one picked when it can, else any live one of the viewer's that can. */
function changerOf(me: string, picked: unknown): string {
  const t = changers(me).find(x => x.id === picked) ?? changers(me)[0]
  if (t) return t.id
  if (terminalsNow(me).length) throw httpError(409, OLD_MOD)
  throw httpError(409, '아티팩트 화면에서 지도를 고치려면 연결된 터미널이 있어야 해. Claude Code 터미널에서 /duet을 켜 줘.')
}

/** The picked terminal, refused as the server refuses one, and refused when its mod cannot make map changes. */
function changeTargetOf(me: string, picked: unknown): string {
  const to = targetOf(me, picked)
  if (!changers(me).some(t => t.id === to)) throw httpError(409, OLD_MOD)
  return to
}

/**
 * How long the page waits: a little longer than a mod keeps an untaken change, so a change is never made after the
 * page gave up on it; once a terminal took it, until it ends (a choice told to Claude makes several writes).
 */
const OP_WAIT_MS = OP_TTL_MS + 10_000
const OP_TAKEN_WAIT_MS = 90_000

/** Sends a map change to a terminal's mod and waits for what it did: a refusal comes back as the server's would. */
async function changeMap(c: Ctx, op: MapOp, to: string): Promise<OpResult> {
  return (await askTerminal(c, op, to, '터미널이 제때 지도를 고치지 못했어. 터미널이 살아 있는지 확인해 줘.')).result
}

/** Sends one op mail and waits for it to end; `late` is what a wait that ran out says. */
async function askTerminal(c: Ctx, op: MapOp, to: string, late: string): Promise<{ id: string; result: OpResult }> {
  const id = await c.box.post({ kind: 'op', to, text: op.op === 'git' ? `git ${op.read.read}` : op.op, op })
  const path = `${mailPath(c.me)}/${id}`
  const sent = Date.now()
  let until = sent + OP_WAIT_MS
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 700))
    const m = (await c.port.get<Mail>(path))?.data
    if (m?.state === 'taken') until = sent + OP_TAKEN_WAIT_MS
    if (!m || (m.state !== 'done' && m.state !== 'lost')) continue
    if (m.state === 'lost' || m.reason) throw httpError(m.status ?? 503, m.reason ?? '터미널이 이 요청을 하지 못했어')
    return { id, result: m.result ?? {} }
  }
  throw httpError(504, late)
}

// ---------------------------------------------------------------- side chats

/**
 * Side chats, kept in the viewer's own data (no one else writes there, so the page's unversioned writes are safe).
 * A question goes to a terminal as `ask` mail with the turn's id; a fork of its conversation answers on the mail, and
 * the page moves the answer onto the turn when the mail ends.
 */
const chatOf = (me: string, id: string) => `${sidesPath(me)}/${id}`
/** Asks this page sent that have not ended yet: the mail watch may not have seen them yet. */
const asking = new Set<string>()

async function chatsOf(c: Ctx): Promise<SideChat[]> {
  return (await c.port.query<SideChat>(sidesPath(c.me))).map(d => d.data)
}

function viewOf(chat: SideChat): SideChatView {
  const t = lastTurn(chat)
  return { ...chat, isAsking: !t.reply && (mail.has(t.id) || asking.has(t.id)) }
}

/** The chats, with any last turn whose ask has ended given its answer or why there is none. */
async function settledChats(c: Ctx): Promise<SideChat[]> {
  const chats = await chatsOf(c)
  return Promise.all(chats.map(async chat => {
    const t = lastTurn(chat)
    if (t.reply || mail.has(t.id)) return chat
    return (await settle(c, chat, t)) ?? chat
  }))
}

/** A turn's ask, if it ended: its reply kept on the chat. Undefined while it is still out. */
async function settle(c: Ctx, chat: SideChat, t: SideTurn): Promise<SideChat | undefined> {
  const m = (await c.port.get<Mail>(`${mailPath(c.me)}/${t.id}`))?.data
  if (m && m.state !== 'done' && m.state !== 'lost') return undefined
  asking.delete(t.id)
  const reply = m?.state === 'done' && m.answer
    ? { kind: 'answer' as const, text: m.answer.length > ANSWER_MAX ? `${m.answer.slice(0, ANSWER_MAX)}…` : m.answer, at: m.doneAt ?? Date.now() }
    : { kind: 'failure' as const, text: sideFailure(m?.reason ?? (m ? undefined : '곁질문 메일이 없어졌어'), m?.status), at: m?.doneAt ?? Date.now() }
  const next: SideChat = { ...chat, turns: [chat.turns[0], ...chat.turns.slice(1)].map(x => (x.id === t.id ? { ...x, reply } : x)) as SideChat['turns'] }
  await c.port.write([{ op: 'set', path: chatOf(c.me, chat.id), data: next }])
  return next
}

/** An ask that left the viewer's open mail: its chat is read again, and the drawer hears of it. */
async function askEnded(c: Ctx, id: string) {
  const chat = (await chatsOf(c)).find(x => lastTurn(x).id === id)
  if (!chat || lastTurn(chat).reply) return
  if (await settle(c, chat, lastTurn(chat))) emit({ topic: 'side', workspace: wsNow(), chat: chat.id })
}

/** The decision a chat is about, as the map has it now; undefined once it left the map. */
async function decisionOf(c: Ctx, about: SideAnchor): Promise<DecisionContext | undefined> {
  const head = await c.store.get(about.map).catch(() => undefined)
  const d = head?.map.decisions?.find(x => x.id === about.target || x.options.some(o => o.id === about.target))
  return head && d ? { title: head.map.title, name: about.map, revision: head.revision, decision: d, target: about.target } : undefined
}

/**
 * A side question, as the server asks one: a follow-up goes to the session that answered last (or `moveTo` when it is
 * gone), a new chat to the picked terminal. Every refusal comes before anything is written.
 */
async function askSide(c: Ctx, b: Record<string, unknown>): Promise<SideChatView> {
  const question = typeof b.text === 'string' ? b.text.trim() : ''
  if (!question) throw httpError(400, '빈 질문이야')
  const live = terminalsNow(c.me)
  let chat: SideChat | undefined
  let about: SideAnchor | undefined
  let decision: DecisionContext | undefined
  let to: TerminalInfo | undefined
  if (typeof b.chat === 'string') {
    chat = (await settledChats(c)).find(x => x.id === b.chat)
    if (!chat) throw httpError(404, '그 사이드 채팅은 없어')
    const state = followUpOf(viewOf(chat), live)
    if (state === 'asking') throw httpError(409, '앞 질문의 답을 아직 기다려')
    to = state === 'gone' ? live.find(t => t.id === b.moveTo) : live.find(t => t.id === bindingOf(chat!))
    if (!to) throw httpError(410, `${lastTurn(chat).terminalLabel} 세션이 닫혔거나 /clear로 바뀌었어`)
    about = chat.about
    decision = about && await decisionOf(c, about)
  } else {
    if (b.about) {
      about = b.about as SideAnchor
      decision = await decisionOf(c, about)
      if (!decision) throw httpError(400, '곁질문은 지도에 있는 결정이나 그 선택지에만 할 수 있어')
    }
    const id = targetOf(c.me, b.terminalId)
    to = live.find(t => t.id === id)!
  }
  const turn: SideTurn = { id: newMailId(), question, terminal: to.id, terminalLabel: to.label, at: Date.now() }
  const prompt = sidePrompt({ decision, earlier: chat ? earlierOf(chat.turns, to.id) : [], question })
  const next: SideChat = chat
    ? { ...chat, turns: [chat.turns[0], ...chat.turns.slice(1), turn] }
    : { id: `s-${turn.id.slice(2)}`, ...(about ? { about } : {}), turns: [turn], created: turn.at }
  await c.port.write([{ op: 'set', path: chatOf(c.me, next.id), data: next }])
  asking.add(turn.id)
  await c.box.post({ id: turn.id, kind: 'ask', to: to.id, text: prompt })
  return viewOf(next)
}

// ---------------------------------------------------------------- reads a terminal makes

const UPLOAD_EVERY_MS = 15_000
const uploadAsked = new Map<string, number>()

/** The live terminal that uploads a tree's code (its newest snapshot's), if any. */
function uploaderOf(c: Ctx, root: string): string | undefined {
  const live = new Set(changers(c.me).map(t => t.id))
  const h = Object.values(useSnapshots.getState().heads).filter(x => x.root === root || x.workspace === root).sort((a, b) => b.at - a.at)[0]
  return h && live.has(h.by.terminal) ? h.by.terminal : undefined
}

/** Sends one read to one terminal and waits for its answer; the mail is deleted once read, as it may be large. */
async function readFrom(c: Ctx, to: string, root: string, read: GitRead): Promise<OpResult> {
  const { id, result } = await askTerminal(c, { op: 'git', root, read }, to, '터미널이 제때 답하지 못했어. 터미널이 살아 있는지 확인해 줘.')
  void c.port.write([{ op: 'delete', path: `${mailPath(c.me)}/${id}` }]).catch(() => undefined)
  return result
}

/**
 * A read of a tree, made by a live terminal of the viewer's: the one that uploads its code first, then the others,
 * each refusing (404) a tree it does not read. Refused (409) with no live terminal.
 */
async function readOf(c: Ctx, root: string, read: GitRead): Promise<OpResult> {
  const first = uploaderOf(c, root)
  const order = [...new Set([...(first ? [first] : []), ...changers(c.me).map(t => t.id)])]
  if (!order.length) throw httpError(409, '아티팩트 화면에서 저장소를 읽으려면 연결된 터미널이 있어야 해. Claude Code 터미널에서 /duet을 켜 줘.')
  let refused: unknown
  for (const to of order) {
    try {
      return await readFrom(c, to, root, read)
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e
      refused = e
    }
  }
  throw refused
}

/** The files list, per tree for a minute: the palette and the composer ask for it again and again. */
const fileLists = new Map<string, { at: number; files: Promise<string[]> }>()
function filesOf(c: Ctx, root: string): Promise<string[]> {
  const known = fileLists.get(root)
  if (known && Date.now() - known.at < 60_000) return known.files
  const files = readOf(c, root, { read: 'files' }).then(r => r.value as string[])
  fileLists.set(root, { at: Date.now(), files })
  files.catch(() => fileLists.delete(root))
  return files
}

/**
 * Code search: each takes a terminal seconds, so a search typed over is not sent (it answers with nothing), and one
 * asked again within half a minute is answered from the last.
 */
const GREP_SETTLE_MS = 600
const greps = new Map<string, { at: number; hits: Promise<unknown> }>()
let grepTurn = 0
async function grepOf(c: Ctx, root: string, query: string): Promise<unknown> {
  const key = `${root}\0${query}`
  const known = greps.get(key)
  if (known && Date.now() - known.at < 30_000) return known.hits
  const turn = ++grepTurn
  await new Promise(r => setTimeout(r, GREP_SETTLE_MS))
  if (turn !== grepTurn) return []
  const hits = readOf(c, root, { read: 'grep', q: query }).then(r => r.value)
  greps.set(key, { at: Date.now(), hits })
  hits.catch(() => greps.delete(key))
  return hits
}

/** The terminal a send goes to, as the server refuses one: none picked, or not live and the viewer's. */
function targetOf(me: string, id: unknown): string {
  if (typeof id !== 'string' || !id) throw httpError(409, '연결된 터미널이 없어. Claude Code 터미널에서 /duet을 켜 줘.')
  if (!terminalsNow(me).some(t => t.id === id)) throw httpError(410, '그 터미널은 닫혔어. 다른 터미널을 골라 줘.')
  return id
}

const STATUS: Record<string, number> = { bad_name: 400, invalid: 400, not_found: 404, exists: 409, conflict: 409, too_large: 413 }

// ---------------------------------------------------------------- what the db holds now

/** The viewer's mail that is not final, by id: where each sent thread item stands. */
let mail = new Map<string, Mail>()
/** The terminals list as the db last gave it; filtered to the live ones of the viewer at each read. */
let terminalDocs: { id: string; data: Partial<TerminalDoc> }[] = []
let heads = new Map<string, { revision: number; openThreads: number; updated: number; by?: 'agent' | 'person' }>()

function terminalsNow(me: string): TerminalInfo[] {
  return liveTerminals(terminalDocs, me, Date.now()).map(t => ({
    id: t.id, workspace: wsNow(), cwd: t.cwd, label: t.label, ...(t.pin ? { map: t.pin } : {}),
    lastSeen: t.seenAt, status: t.isWorking ? 'working' : 'idle',
  }))
}

function liveOf(id: string): PromptState | undefined {
  const m = mail.get(id)
  if (!m) return undefined
  if (m.state === 'queued') {
    const queued = [...mail.entries()].filter(([, x]) => x.state === 'queued' && x.to === m.to && x.kind !== 'op').sort((a, b) => a[1].sentAt - b[1].sentAt)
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
  const exact = await reviewCall(c, `${method} ${url.pathname.slice('/api'.length)}`, url, b)
  if (exact) return exact.value
  // `ask` sits where a chat's id would: the route pattern would read it as one.
  if (method === 'POST' && url.pathname === '/api/side/ask') return askSide(c, b)
  // A thread's id is no number, so the route pattern does not name this one.
  if (method === 'POST' && parts[1] === 'canvas' && parts[3] === 'threads' && parts.length === 5) {
    const state = b.state === 'resolved' ? 'resolved' : 'open'
    await changeMap(c, { op: 'thread', map: parts[2]!, threadId: parts[4]!, state }, changerOf(c.me, b.terminalId))
    return { ok: true }
  }
  switch (route) {
    case 'GET /workspaces': return [await pageWorkspace(c)]
    case 'POST /workspaces': return pageWorkspace(c)
    case 'GET /side': return (await settledChats(c)).map(viewOf).sort((x, y) => lastAt(y) - lastAt(x))
    case 'GET /side/:': {
      const chat = (await settledChats(c)).find(x => x.id === parts[2])
      if (!chat) throw httpError(404, '그 사이드 채팅은 없어')
      return viewOf(chat)
    }
    case 'DELETE /side/:': {
      await c.port.write([{ op: 'delete', path: `${sidesPath(c.me)}/${parts[2]}` }])
      return { ok: true }
    }
    case 'POST /side/:/main': {
      const chat = (await chatsOf(c)).find(x => x.id === parts[2])
      if (!chat) throw httpError(404, '그 사이드 채팅은 없어')
      // To its session while it lives, else to the terminal picked: a decision chat as a comment on what it is about.
      const live = terminalsNow(c.me)
      const to = live.find(t => t.id === bindingOf(chat))?.id ?? targetOf(c.me, b.terminalId)
      const text = mainPrompt(chat)
      const onMap = chat.about && (await c.store.get(chat.about.map).then(() => true, () => false))
      const messageId = onMap
        ? await c.box.post({ kind: 'prompt', to, text: `사이드 채팅에서 메인 대화로: ${lastTurn(chat).question}`, comment: { map: chat.about!.map, target: chat.about!.target, prompt: text } })
        : await c.box.post({ kind: 'prompt', to, text })
      return { terminalId: to, messageId }
    }
    case 'GET /terminals': return terminalsNow(c.me)
    case 'POST /terminals/:/messages': {
      const text = typeof b.text === 'string' ? b.text.trim() : ''
      if (!text) throw httpError(400, '빈 메시지야')
      const id = await c.box.post({ kind: 'prompt', to: targetOf(c.me, parts[2]), text: composePrompt(text, b.context as ContextItem[] | undefined) })
      return { id }
    }
    case 'GET /canvas': return c.store.list()
    case 'POST /canvas': {
      const name = String(b.name ?? '')
      await changeMap(c, { op: 'create', map: name, diagram: b.diagram === 'sequence' ? 'sequence' : 'class', title: String(b.title ?? name), ...(typeof b.context === 'string' ? { context: b.context } : {}), ...(b.source ? { source: b.source as DiffSource } : {}) }, changerOf(c.me, b.terminalId))
      return c.store.get(name)
    }
    case 'DELETE /canvas/:': {
      await changeMap(c, { op: 'remove', map: parts[2]! }, changerOf(c.me, b.terminalId))
      return { ok: true }
    }
    case 'POST /canvas/:/code': {
      const op = { op: 'code' as const, map: parts[2]!, ...(typeof b.root === 'string' ? { root: b.root } : {}), ...('source' in b ? { source: b.source as DiffSource | null } : {}), ...(b.here ? { here: true } : {}), ...(b.guess ? { guess: true } : {}) }
      // Bound by a terminal that reads that tree: the one that uploads its code, else the first that does.
      const root = op.root ?? wsNow()
      const first = uploaderOf(c, root)
      let refused: unknown
      for (const to of [...new Set([...(first ? [first] : []), changerOf(c.me, b.terminalId), ...changers(c.me).map(t => t.id)])]) {
        try {
          await changeMap(c, op, to)
          return c.store.get(parts[2]!)
        } catch (e) {
          if ((e as { status?: number }).status !== 404) throw e
          refused = e
        }
      }
      throw refused
    }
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
    case 'POST /canvas/:/patch': {
      const r = await changeMap(c, { op: 'patch', map: parts[2]!, patch: b.patch as CanvasPatch, ...(typeof b.note === 'string' ? { note: b.note } : {}), ...(typeof b.baseRevision === 'number' ? { baseRevision: b.baseRevision } : {}) }, changerOf(c.me, b.terminalId))
      return r.errors ? { ok: false, errors: r.errors, notes: r.notes, revision: r.revision } : { ok: true, revision: r.revision, notes: r.notes }
    }
    case 'POST /canvas/:/choose': {
      const option = typeof b.option === 'string' ? b.option : null
      const notify = Boolean(b.notify) && option !== null
      // Told to Claude: refused before anything is written when no terminal takes it, as the server does.
      const to = notify ? changeTargetOf(c.me, b.terminalId) : changerOf(c.me, b.terminalId)
      const r = await changeMap(c, { op: 'choose', map: parts[2]!, decision: String(b.decision ?? ''), option, ...(typeof b.rationale === 'string' ? { rationale: b.rationale } : {}), notify }, to)
      return { revision: r.revision, ...(notify ? { terminalId: to, messageId: r.promptId } : {}) }
    }
    case 'POST /canvas/:/decided': {
      const to = changeTargetOf(c.me, b.terminalId)
      const r = await changeMap(c, { op: 'decided', map: parts[2]!, decisions: (b.decisions as string[] | undefined) ?? [] }, to)
      return { sent: r.sent ?? [], terminalId: to, messageId: r.promptId }
    }
    case 'POST /canvas/:/restore': {
      const r = await changeMap(c, { op: 'restore', map: parts[2]!, revision: Number(b.revision), ...(typeof b.expected === 'number' ? { expected: b.expected } : {}) }, changerOf(c.me, b.terminalId))
      return { revision: r.revision }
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
    emit({ topic: 'canvas', workspace: wsNow(), name, revision: heads.get(name)?.revision ?? 0, by: 'agent' })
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
        const h = d.data() as { revision: number; openThreads: number; updated: number; by?: 'agent' | 'person' }
        return [d.id, { revision: h.revision, openThreads: h.openThreads, updated: h.updated, by: h.by }]
      }))
      const before = heads
      heads = next
      if (firstHeads) { firstHeads = false; return }
      if (next.size !== before.size || [...next.keys()].some(k => !before.has(k))) send({ topic: 'canvas-list', workspace: wsNow() })
      for (const [name, h] of next) {
        const b = before.get(name)
        if (b && (b.revision !== h.revision || b.openThreads !== h.openThreads || b.updated !== h.updated)) {
          // The person's own change (made by a mod for the page) is not news from the agent.
          send({ topic: 'canvas', workspace: wsNow(), name, revision: h.revision, by: b.revision !== h.revision && h.by === 'person' ? 'person' : 'agent' })
        }
      }
    }, lost)

    const tell = () => {
      const terminals = terminalsNow(c.me)
      if (useSnapshots.getState().isLive !== terminals.length > 0) useSnapshots.setState({ isLive: terminals.length > 0 })
      send({ topic: 'terminals', terminals })
    }

    // A new upload of a map's code: the review showing that repository reads it again.
    c.db.collection('code').onSnapshot(s => {
      if (s.metadata.fromCache) return
      const before = useSnapshots.getState().heads
      const next = Object.fromEntries(s.docs.map(d => [d.id, d.data() as CodeHead]))
      const wasWatching = isWatchingCode
      isWatchingCode = true
      useSnapshots.setState({ heads: next })
      for (const k of [...bodies.keys()]) {
        const [map, gen] = [k.slice(0, k.lastIndexOf(':')), k.slice(k.lastIndexOf(':') + 1)]
        if (next[map]?.gen !== gen) bodies.delete(k)
      }
      if (!wasWatching) return
      for (const h of new Set(Object.entries(next).filter(([n, h]) => before[n]?.gen !== h.gen).map(([, h]) => h.root))) send({ topic: 'repo-changed', workspace: h, paths: [] })
    }, lost)
    c.db.collection('terminals').onSnapshot(s => {
      if (s.metadata.fromCache && !s.docs.length) return
      terminalDocs = s.docs.map(d => ({ id: d.id, data: d.data() as Partial<TerminalDoc> }))
      tell()
    }, lost)
    // A terminal whose heartbeat stopped drops off without a write to tell of it.
    setInterval(tell, 15_000)

    c.db.collection(mailPath(c.me)).where('state', 'in', ['queued', 'taken', 'working']).onSnapshot(s => {
      const before = mail
      mail = new Map(s.docs.map(d => [d.id, d.data() as Mail]))
      // A side question answered (or given up): its chat takes the answer.
      for (const [id, m] of before) if (m.kind === 'ask' && !mail.has(id)) void askEnded(c, id).catch(e => console.warn('duet: side answer', e))
      // One that ended before this watch ever saw it open.
      for (const id of asking) if (!mail.has(id) && !before.has(id)) void askEnded(c, id).catch(() => undefined)
      // The canvas follows its sent items' states when terminals change.
      tell()
    }, lost)

    keepPresence(c.box)
    void pruneMail(c).catch(e => console.warn('duet: mail prune', e))
  }, (e: unknown) => {
    online(false)
    console.warn('duet:', e instanceof Error ? e.message : e)
  })
}

/**
 * Ended mail is kept only a while: a change's or a read's is read once (a read's is deleted then, unless the tab shut
 * first), and a prompt's answer is on its thread. Nothing reads it later, and the artifact's documents are limited.
 */
const OP_KEEP_MS = 10 * 60_000
const MAIL_KEEP_MS = 7 * 24 * 3600_000
async function pruneMail(c: Ctx) {
  const now = Date.now()
  const ended = await c.port.query<Mail>(mailPath(c.me), { where: [{ field: 'state', op: 'in', value: ['done', 'lost'] }], limit: 500 })
  const old = ended.filter(d => now - (d.data.doneAt ?? d.data.sentAt) > (d.data.kind === 'op' ? OP_KEEP_MS : MAIL_KEEP_MS))
  for (let i = 0; i < old.length; i += 50) await c.port.write(old.slice(i, i + 50).map(d => ({ op: 'delete' as const, path: `${mailPath(c.me)}/${d.id}` })))
}

/** Presence while the tab is shown: at load, every PRESENCE_MS, and when it is shown again. */
function keepPresence(box: Mailbox) {
  const touch = () => { if (document.visibilityState === 'visible') void box.touch().catch(e => console.warn('duet: presence', e)) }
  touch()
  setInterval(touch, PRESENCE_MS)
  document.addEventListener('visibilitychange', touch)
}
