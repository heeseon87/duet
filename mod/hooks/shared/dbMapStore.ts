// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/dbMapStore.ts: run `npm run mod:shared` after changing it.
// A workspace's maps in an artifact's database. Each change writes the map's head and its new revision in one
// all-or-none write that names the head's version, so two writers at the same revision cannot both win: the
// loser reads the head again, applies its patch to what is there now, and writes again.
//
//   maps/{name}                  head: the current map, its revision and what the map list shows
//   maps/{name}/revs/r000012     one revision, written once and never changed
//   maps/{name}/threads/{id}     one comment thread
import {
  applyPatch, chooseOption, describeDiff, diffMaps, emptyMap, labelOf, normalizeDecisions, reopenDecision, reorderedGroups, validate,
  type CanvasMap, type CanvasPatch, type CanvasRevision,
} from './canvas'
import type { CanvasSummary, CanvasThread, MapCode } from './protocol'
import { DbError, type Db, type DbDoc, type DbOp } from './artifactDb'
import { checkName, MapStoreError, type Created, type MapHead, type MapStore, type NewMap, type ThreadItemInput, type Updated } from './mapStore'

/** The head of a map: its current state and the counts the map list shows, kept beside it so a list is one query. */
export type HeadDoc = {
  revision: number
  map: CanvasMap
  updated: number
  code?: MapCode
  title: string
  diagram: 'class' | 'sequence'
  elements: number
  decisions: number
  openDecisions: number
  openThreads: number
  /** Who made the current revision: the page tells the person's own change from the agent's by it. */
  by?: 'agent' | 'person'
}

/** A document may hold 256 KiB; the rest is room for the database's own framing. */
export const DOC_MAX = 250 * 1024
/** Documents deleted in one write when a map is removed. */
const REMOVE_BATCH = 50
/** Tries for one change while other writers keep winning. */
const ATTEMPTS = 6
/** Before another try: a random wait that grows, so two writers on the same beat stop meeting each time. */
const backoff = (attempt: number) => Math.random() * 300 * 2 ** (attempt - 1)

export const headPath = (name: string) => `maps/${name}`
export const revPath = (name: string, revision: number) => `maps/${name}/revs/r${String(revision).padStart(6, '0')}`
export const threadPath = (name: string, id: string) => `maps/${name}/threads/${id}`

export function newId(prefix = ''): string {
  return prefix + Date.now().toString(36) + Math.random().toString(16).slice(2, 10).padEnd(8, '0')
}

function bytes(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3
  }
  return n
}

function fits(name: string, data: object): void {
  const n = bytes(JSON.stringify(data))
  if (n > DOC_MAX) throw new MapStoreError('too_large', `${name} 지도가 너무 커서(${Math.round(n / 1024)}KB) 저장하지 못했어. 아티팩트 db의 문서 하나는 ${DOC_MAX / 1024}KB까지야.`)
}

export function headOf(map: CanvasMap, revision: number, updated: number, code: MapCode | undefined, openThreads: number, by?: 'agent' | 'person'): HeadDoc {
  const decisions = normalizeDecisions(map).decisions ?? []
  return {
    revision, map, updated, ...(code ? { code } : {}), ...(by ? { by } : {}),
    title: map.title,
    diagram: map.diagram,
    elements: map.elements.filter(e => e.kind !== 'group').length + (map.messages?.length ?? 0),
    decisions: decisions.length,
    openDecisions: decisions.filter(d => !d.chosen).length,
    openThreads,
  }
}

const mismatch = (e: unknown): e is DbError => e instanceof DbError && e.code === 'version_mismatch'

export class DbMapStore implements MapStore {
  /** `wait` is the runtime's timer: the mod's has no setTimeout of its own. */
  constructor(private db: Db, private wait: (ms: number) => Promise<void>, private now: () => number = Date.now) {}

  private async head(name: string): Promise<DbDoc<HeadDoc>> {
    checkName(name)
    const doc = await this.db.get<HeadDoc>(headPath(name))
    if (!doc) throw new MapStoreError('not_found', `${name} 지도가 없어`)
    return doc
  }

  /** Writes ops as one change; `key` is the same for a resend of the same ops and new for each attempt. */
  private async write(ops: DbOp[], key: string): Promise<void> {
    for (const o of ops) if (o.data) fits(o.path.split('/')[1] ?? o.path, o.data)
    await this.db.write(ops, key)
  }

  async list(): Promise<CanvasSummary[]> {
    const docs = await this.db.query<HeadDoc>('maps')
    return docs.map(({ id, data: h }) => ({
      name: id, title: h.title, diagram: h.diagram, revision: h.revision, updated: h.updated,
      elements: h.elements, decisions: h.decisions, openDecisions: h.openDecisions, openThreads: h.openThreads,
      ...(h.code ? { code: h.code } : {}),
    })).sort((a, b) => b.updated - a.updated)
  }

  async get(name: string): Promise<MapHead> {
    const { data: h } = await this.head(name)
    return { revision: h.revision, map: normalizeDecisions(h.map), updated: h.updated, ...(h.code ? { code: h.code } : {}) }
  }

  async threads(name: string): Promise<CanvasThread[]> {
    checkName(name)
    const docs = await this.db.query<CanvasThread>(`maps/${name}/threads`)
    return docs.map(d => d.data).sort((a, b) => a.created - b.created)
  }

  async createDrawn(name: string, made: NewMap): Promise<Created> {
    checkName(name)
    const empty = emptyMap(made.diagram, made.title)
    if (made.context) empty.context = made.context
    const res = applyPatch(empty, made.patch ?? {}, made.by)
    if (res.errors.length) return { ok: false, errors: res.errors, notes: res.notes }
    const changes = describeDiff(diffMaps(empty, res.map), res.map)
    const ts = this.now()
    const head = headOf(res.map, 1, ts, made.code, 0, made.by)
    const rev: CanvasRevision = { revision: 1, map: res.map, by: made.by, note: made.note ?? '새 지도', ...(made.terminal ? { terminal: made.terminal } : {}), ts }
    try {
      // Neither document names a version, so the write fails as a whole when the map is already there.
      await this.write([{ op: 'set', path: headPath(name), data: head }, { op: 'set', path: revPath(name, 1), data: rev }], newId('create-'))
    } catch (e) {
      if (mismatch(e)) throw new MapStoreError('exists', `${name} 지도가 이미 있어`)
      throw e
    }
    return { ok: true, cur: { revision: 1, map: res.map, updated: ts, ...(made.code ? { code: made.code } : {}) }, changes, notes: res.notes }
  }

  async update(name: string, patch: CanvasPatch, by: 'agent' | 'person', note?: string, baseRevision?: number, terminal?: string): Promise<Updated> {
    const op = newId('update-')
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await this.wait(backoff(attempt))
      const { data: h, version } = await this.head(name)
      const notes: string[] = []
      if (baseRevision !== undefined && baseRevision !== h.revision) notes.push(`rev ${baseRevision} 기준이었지만 최신 rev ${h.revision}에 적용했어.`)
      const cur = normalizeDecisions(h.map)
      const res = applyPatch(cur, patch, by)
      notes.push(...res.notes)
      if (res.errors.length) return { ok: false, errors: res.errors, notes, revision: h.revision }
      const changes = [
        ...describeDiff(diffMaps(cur, res.map), res.map),
        ...reorderedGroups(cur, res.map).map(g => `${g ? labelOf(res.map, g) : '맨 위'} 안의 배치 순서`),
      ]
      if (!changes.length) return { ok: true, revision: h.revision, changes, notes: [...notes, '바뀐 것이 없어서 새 rev를 만들지 않았어'] }
      const revision = h.revision + 1
      const ts = this.now()
      const rev: CanvasRevision = { revision, map: res.map, by, note, ...(terminal ? { terminal } : {}), ts }
      try {
        await this.write([
          { op: 'set', path: headPath(name), ifVersion: version, data: headOf(res.map, revision, ts, h.code, h.openThreads, by) },
          { op: 'set', path: revPath(name, revision), data: rev },
        ], `${op}-${attempt}`)
        return { ok: true, revision, changes, notes }
      } catch (e) {
        if (!mismatch(e)) throw e
      }
    }
    throw new MapStoreError('conflict', `${name} 지도가 다른 곳에서 계속 바뀌어서 쓰지 못했어. 다시 시도해 줘.`)
  }

  /**
   * One new revision the person makes from the head as it is now (a choice, a restore): `make` reads that head and
   * gives the map, or throws to refuse; it is asked again when another writer wins.
   */
  private async revise(name: string, make: (h: HeadDoc) => { map: CanvasMap; note: string }): Promise<MapHead> {
    const op = newId('revise-')
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await this.wait(backoff(attempt))
      const { data: h, version } = await this.head(name)
      const { map, note } = make(h)
      const revision = h.revision + 1
      const ts = this.now()
      const rev: CanvasRevision = { revision, map, by: 'person', note, ts }
      try {
        await this.write([
          { op: 'set', path: headPath(name), ifVersion: version, data: headOf(map, revision, ts, h.code, h.openThreads, 'person') },
          { op: 'set', path: revPath(name, revision), data: rev },
        ], `${op}-${attempt}`)
        return { revision, map, updated: ts, ...(h.code ? { code: h.code } : {}) }
      } catch (e) {
        if (!mismatch(e)) throw e
      }
    }
    throw new MapStoreError('conflict', `${name} 지도가 다른 곳에서 계속 바뀌어서 쓰지 못했어. 다시 시도해 줘.`)
  }

  /** The person's choice on a decision, or its reopening (`option` null): the other options' parts leave the map. */
  choose(name: string, decision: string, option: string | null, rationale?: string): Promise<MapHead> {
    return this.revise(name, h => {
      const cur = normalizeDecisions(h.map)
      const d = cur.decisions?.find(x => x.id === decision)
      if (!d) throw new MapStoreError('not_found', `${decision}가 없어`)
      if (option === null) return { map: reopenDecision(cur, decision), note: `${decision} 다시 엶` }
      if (!d.options.some(o => o.id === option)) throw new MapStoreError('invalid', `${option}는 ${decision}의 선택지가 아니야`)
      const map = chooseOption(cur, decision, option, rationale)
      const errors = validate(map)
      if (errors.length) throw new MapStoreError('invalid', errors.join('\n'))
      return { map, note: `${decision} → ${option}` }
    })
  }

  /**
   * An old revision made current again, as a new revision. `expected`: the revision the person saw, refused when the
   * map has moved on since (taking a choice back must not take the agent's later change with it).
   */
  async restore(name: string, revision: number, expected?: number): Promise<MapHead> {
    const old = await this.db.get<CanvasRevision>(revPath(name, revision))
    if (!old) throw new MapStoreError('not_found', `rev ${revision}이 없어`)
    return this.revise(name, h => {
      if (expected !== undefined && h.revision !== expected) throw new MapStoreError('conflict', `지도가 그사이 rev ${h.revision}으로 바뀌어서 되돌리지 않았어.`)
      return { map: old.data.map, note: `rev ${revision} 복원` }
    })
  }

  /** The code the map is bound to, or none: kept on the head, outside the revisions, so it makes no revision. */
  async setCode(name: string, code: MapCode | undefined): Promise<MapHead> {
    const op = newId('code-')
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await this.wait(backoff(attempt))
      const { data: h, version } = await this.head(name)
      // `updated` moves, so a page watching the heads hears of the new binding.
      const { code: _old, ...rest } = { ...h, updated: this.now() }
      try {
        await this.write([{ op: 'set', path: headPath(name), ifVersion: version, data: code ? { ...rest, code } : rest }], `${op}-${attempt}`)
        return { revision: h.revision, map: normalizeDecisions(h.map), updated: rest.updated, ...(code ? { code } : {}) }
      } catch (e) {
        if (!mismatch(e)) throw e
      }
    }
    throw new MapStoreError('conflict', `${name} 지도가 다른 곳에서 계속 바뀌어서 쓰지 못했어. 다시 시도해 줘.`)
  }

  /**
   * A map and all it holds. The head goes first, at the version read, so the list drops the map at once and a change
   * made meanwhile stops the removal; then its revisions, threads and uploaded code, a batch at a time.
   */
  async remove(name: string): Promise<void> {
    const { version } = await this.head(name)
    try {
      await this.db.write([{ op: 'delete', path: headPath(name), ifVersion: version }], newId('remove-'))
    } catch (e) {
      if (mismatch(e)) throw new MapStoreError('conflict', `${name} 지도가 그사이 바뀌어서 지우지 않았어. 다시 시도해 줘.`)
      throw e
    }
    for (const collection of [`maps/${name}/revs`, `maps/${name}/threads`, `code/${name}/chunks`]) {
      for (;;) {
        const docs = await this.db.query(collection, { limit: REMOVE_BATCH })
        if (!docs.length) break
        await this.db.write(docs.map(d => ({ op: 'delete' as const, path: `${collection}/${d.id}`, ifVersion: d.version })), newId('remove-'))
      }
    }
    const code = await this.db.get(`code/${name}`)
    if (code) await this.db.write([{ op: 'delete', path: `code/${name}`, ifVersion: code.version }], newId('remove-'))
  }

  /** A thread closed or opened again, with the map list's count of open threads in the same write. */
  async setThreadState(name: string, threadId: string, state: 'open' | 'resolved'): Promise<void> {
    const op = newId('thread-state-')
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await this.wait(backoff(attempt))
      const t = await this.db.get<CanvasThread>(threadPath(name, threadId))
      if (!t) throw new MapStoreError('not_found', '그 스레드가 없어')
      if (t.data.state === state) return
      const { data: h, version } = await this.head(name)
      const openThreads = Math.max(0, h.openThreads + (state === 'open' ? 1 : -1))
      try {
        await this.write([
          { op: 'set', path: threadPath(name, threadId), ifVersion: t.version, data: { ...t.data, state } },
          { op: 'set', path: headPath(name), ifVersion: version, data: { ...h, openThreads } },
        ], `${op}-${attempt}`)
        return
      } catch (e) {
        if (!mismatch(e)) throw e
      }
    }
    throw new MapStoreError('conflict', `${name} 지도의 스레드가 다른 곳에서 계속 바뀌어서 쓰지 못했어. 다시 시도해 줘.`)
  }

  async addThreadItem(name: string, item: ThreadItemInput): Promise<CanvasThread> {
    const op = newId('thread-')
    const itemId = newId('i')
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt) await this.wait(backoff(attempt))
      const { data: h, version } = await this.head(name)
      const old = item.threadId ? await this.db.get<CanvasThread>(threadPath(name, item.threadId)) : null
      const ts = this.now()
      const thread: CanvasThread = old
        ? { ...old.data, items: [...old.data.items] }
        : { id: newId('t'), target: item.target, targetLabel: labelOf(h.map, item.target), revision: h.revision, state: 'open', items: [], created: ts }
      const opened = !old || old.data.state !== 'open'
      thread.items.push({ id: itemId, who: item.who, text: item.text, ts, ...(item.terminal ? { terminal: item.terminal } : {}), ...(item.messageId ? { messageId: item.messageId } : {}) })
      thread.state = 'open'
      const ops: DbOp[] = [{ op: 'set', path: threadPath(name, thread.id), ...(old ? { ifVersion: old.version } : {}), data: thread }]
      if (opened) ops.push({ op: 'set', path: headPath(name), ifVersion: version, data: { ...h, openThreads: h.openThreads + 1 } })
      try {
        await this.write(ops, `${op}-${attempt}`)
        return thread
      } catch (e) {
        if (!mismatch(e)) throw e
      }
    }
    throw new MapStoreError('conflict', `${name} 지도의 코멘트가 다른 곳에서 계속 바뀌어서 쓰지 못했어. 다시 시도해 줘.`)
  }
}
