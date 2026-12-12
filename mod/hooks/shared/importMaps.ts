// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/importMaps.ts: run `npm run mod:shared` after changing it.
// `/duet import`: the maps the local Duet server kept for a workspace (`$DUET_HOME/canvas/<slug>/`), moved once
// into the workspace's artifact, with every revision, the comment threads, and the person's side chats. The files
// stay as they were. A map the artifact already has is left alone, so a newer map there is never overwritten; and
// as a map's head is written last, a run that stopped halfway is taken up again by the next one.
import type { CanvasRevision } from './canvas'
import { DbError, type Db, type DbOp } from './artifactDb'
import { DOC_MAX, headOf, headPath, revPath, threadPath, type HeadDoc } from './dbMapStore'
import { sidesPath } from './mailbox'
import type { MapHead } from './mapStore'
import type { CanvasThread } from './protocol'
import type { SideChat } from './side'

export type ImportFs = {
  /** The names in a folder; none when it is not there. */
  list(dir: string): Promise<string[]>
  /** A file's text; undefined when it is not there. */
  read(path: string): Promise<string | undefined>
}

export type ImportReport = {
  maps: string[]
  revs: number
  threads: number
  chats: number
  /** Maps not moved, and why. */
  skipped: { name: string; why: string }[]
  /** Revisions too large for one document, left out (the map's current state is its head's). */
  cutRevs: number
  /** The database refused for its rate limit: the rest was not moved, and a rerun takes it up. */
  stopped?: true
}

/** A batch of writes stays well under what one call carries. */
const BATCH_BYTES = 700_000
const BATCH_OPS = 20

const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data)).length

/** The local server's folder name for a workspace: its base name and the first ten hex of its path's SHA-1. */
export async function workspaceSlug(path: string): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(path))
  const hex = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 10)
  const base = path.slice(path.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9._-]/g, '_')
  return `${base}-${hex}`
}

/** Writes documents that are not there yet, in batches; each paused after, so a long import stays under the rate limit. */
async function writeNew(db: Db, docs: { path: string; data: object }[], pause: () => Promise<void>) {
  let batch: DbOp[] = []
  let size = 0
  const flush = async () => {
    if (!batch.length) return
    await db.write(batch)
    batch = []
    size = 0
    await pause()
  }
  for (const d of docs) {
    const n = bytes(d.data)
    if (batch.length >= BATCH_OPS || size + n > BATCH_BYTES) await flush()
    batch.push({ op: 'set', path: d.path, data: d.data })
    size += n
  }
  await flush()
}

const parseLines = <T>(text: string | undefined): T[] =>
  (text ?? '').split('\n').filter(l => l.trim()).flatMap(l => { try { return [JSON.parse(l) as T] } catch { return [] } })

/**
 * Moves the maps in `dir` (and the chats in `sidesFile`) into `db`. `progress` hears each map as it is done.
 */
export async function importMaps(o: { fs: ImportFs; db: Db; me: string; dir: string; sidesFile: string; pause: () => Promise<void>; progress?: (line: string) => void }): Promise<ImportReport> {
  const { fs, db } = o
  const report: ImportReport = { maps: [], revs: 0, threads: 0, chats: 0, skipped: [], cutRevs: 0 }
  const names = (await fs.list(o.dir)).filter(f => f.endsWith('.map.json')).map(f => f.slice(0, -'.map.json'.length)).sort()
  for (const name of names) {
    try {
      if (await db.get(headPath(name))) { report.skipped.push({ name, why: '아티팩트에 이미 있어' }); continue }
      const cur = JSON.parse((await fs.read(`${o.dir}/${name}.map.json`)) ?? 'null') as MapHead | null
      if (!cur?.map) { report.skipped.push({ name, why: '지도 파일을 읽지 못했어' }); continue }
      const revs = parseLines<CanvasRevision>(await fs.read(`${o.dir}/${name}.history.jsonl`))
      // An older map file has no `updated` (the local server falls back to its mtime): its last revision's time stands in.
      const updated = cur.updated ?? revs.at(-1)?.ts ?? Date.now()
      const threads = JSON.parse((await fs.read(`${o.dir}/${name}.threads.json`)) ?? '[]') as (CanvasThread & { side?: true })[]
      // Side questions kept as threads before side chats are the server's to adopt, not the map's.
      const kept = threads.filter(t => !t.side)
      const head: HeadDoc = headOf(cur.map, cur.revision, updated, cur.code, kept.filter(t => t.state === 'open').length)
      if (bytes(head) > DOC_MAX) { report.skipped.push({ name, why: `너무 커(${Math.round(bytes(head) / 1024)}KB)` }); continue }

      // Revisions and threads first, each only once: a rerun after a stop finds the ones already written.
      const haveRevs = new Set((await db.query(`maps/${name}/revs`)).map(d => d.id))
      const fit = revs.filter(r => bytes(r) <= DOC_MAX)
      report.cutRevs += revs.length - fit.length
      const newRevs = fit.map(r => ({ path: revPath(name, r.revision), data: r })).filter(d => !haveRevs.has(d.path.slice(d.path.lastIndexOf('/') + 1)))
      await writeNew(db, newRevs, o.pause)
      const haveThreads = new Set((await db.query(`maps/${name}/threads`)).map(d => d.id))
      const newThreads = kept.filter(t => !haveThreads.has(t.id) && bytes(t) <= DOC_MAX).map(t => ({ path: threadPath(name, t.id), data: t }))
      await writeNew(db, newThreads, o.pause)
      await db.write([{ op: 'set', path: headPath(name), data: head }])
      await o.pause()
      report.maps.push(name)
      report.revs += newRevs.length
      report.threads += newThreads.length
      o.progress?.(`${name}: rev ${fit.length}개, 스레드 ${kept.length}개`)
    } catch (e) {
      if (e instanceof DbError && e.code === 'resource_exhausted') { report.stopped = true; return report }
      // A head written meanwhile (another terminal importing too) is a map already there.
      const why = e instanceof DbError && e.code === 'version_mismatch' ? '아티팩트에 이미 있어' : e instanceof Error ? e.message : String(e)
      report.skipped.push({ name, why })
    }
  }

  try {
    const chats = (JSON.parse((await fs.read(o.sidesFile)) ?? '{}') as { chats?: SideChat[] }).chats ?? []
    if (chats.length) {
      const have = new Set((await db.query(sidesPath(o.me))).map(d => d.id))
      const fresh = chats.filter(c => !have.has(c.id) && bytes(c) <= DOC_MAX).map(c => ({ path: `${sidesPath(o.me)}/${c.id}`, data: c }))
      await writeNew(db, fresh, o.pause)
      report.chats = fresh.length
    }
  } catch (e) {
    if (e instanceof DbError && e.code === 'resource_exhausted') report.stopped = true
    else report.skipped.push({ name: '사이드 채팅', why: e instanceof Error ? e.message : String(e) })
  }
  return report
}

/** The report in the person's words. */
export function importText(r: ImportReport, dir: string): string {
  const lines = [
    r.maps.length ? `지도 ${r.maps.length}개를 옮겼어 (rev ${r.revs}개, 스레드 ${r.threads}개).` : '옮긴 지도가 없어.',
    ...(r.chats ? [`사이드 채팅 ${r.chats}개도 옮겼어.`] : []),
    ...(r.cutRevs ? [`문서 하나에 넘치는 rev ${r.cutRevs}개는 뺐어. 지도의 지금 모습은 그대로야.`] : []),
    ...r.skipped.map(s => `- ${s.name}: ${s.why}`),
    ...(r.stopped ? ['db가 요청이 많다고 거절해서 멈췄어. 잠시 뒤 /duet import를 다시 하면 이어서 옮겨.'] : []),
    `원본(${dir})은 그대로 뒀어.`,
  ]
  return lines.join('\n')
}
