// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/codeSnapshot.ts: run `npm run mod:shared` after changing it.
// A map's code as the terminal's mod last saw it, kept in the artifact's db for a page with no Duet server: the diff
// its review shows and the files around it. The mod takes one after each main turn and uploads it only when it
// changed; the page builds the review's answers from it, with no terminal too.
//
//   code/{map}                     CodeHead: what was compared, when, by whom, and which chunks hold the body
//   code/{map}/chunks/{gen}-{i}    { gen, i, text }: the body's JSON, cut to fit a document
//
// A new body goes under a new `gen` and the head names it last, so a reader never mixes two; the old chunks are
// deleted after. The body is the raw unified diff (the page parses it as the server would), the untracked files, and
// file texts by `<ref>:<path>`.
import type { Db, DbOp } from './artifactDb'
import { DbError } from './artifactDb'
import { diffFlags, diffResult, parseDiff, planDiff, sectionsOf, type DiffPlan, type GitOut } from './diff'
import type { DiffFile, DiffLine, DiffResult, DiffSource } from './protocol'

/** What one snapshot may hold, its texts and diff together: the artifact's whole db is 100 MB. */
export const SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024
/** One file's text, at most. */
export const TEXT_MAX_BYTES = 512 * 1024
/** A chunk's JSON, at most: a document holds 262,144 bytes of JSON. */
const CHUNK_JSON_BYTES = 240_000
/** Chunks per write: a call's body is at most 1 MiB. */
const CHUNKS_PER_WRITE = 4
const UNTRACKED_MAX = 500

export type Untracked = { path: string; text?: string; binary?: true; large?: true }
export type Skipped = { path: string; reason: 'secret' | 'binary' | 'too_large' }
export type CodeBody = { raw: string; untracked: Untracked[]; texts: Record<string, string> }

export type CodeHead = {
  /** The repository compared, and the folder the map's relative files start from (the bound workspace). */
  root: string
  workspace: string
  source: DiffSource
  oldRef: string
  newRef: string
  oldLabel: string
  newLabel: string
  branch?: string
  /** When the mod took it, and the terminal that did. */
  at: number
  by: { terminal: string; label: string }
  gen: string
  chunks: number
  bytes: number
  /** Of the body and what was compared: the same hash means nothing to upload. */
  hash: string
  files: number
  /** Files the snapshot leaves out, and why: the page says so instead of "not found". */
  skipped: Skipped[]
}

export type Snapshot = { head: Omit<CodeHead, 'at' | 'by' | 'gen' | 'chunks' | 'bytes' | 'hash'>; body: CodeBody }

export const codePath = (map: string) => `code/${map}`
const chunkPath = (map: string, gen: string, i: number) => `code/${map}/chunks/${gen}-${String(i).padStart(3, '0')}`

// ------------------------------------------------------------------ taking one

/** Git and the files, as the mod reaches them: `cut` when the output was longer than the runner keeps. */
export type SnapshotGit = {
  run(root: string, args: string[]): Promise<{ ok: boolean; out: string; cut?: boolean }>
  readText(abs: string): Promise<string | undefined>
  size(abs: string): Promise<number | undefined>
  /** The path with every link followed, or undefined when it leads nowhere. */
  realPath(abs: string): Promise<string | undefined>
}

/** A path relative to the repository that stays in it as written: no leading `/`, no `..` step. */
const isInside = (path: string) => path !== '' && !path.startsWith('/') && !path.split('/').includes('..')

/** Files whose text may be a secret: neither their diff nor their text is uploaded. */
export function isSecret(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  return /^\.env(\..*)?$/.test(name) || /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) || /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) || /^\.(netrc|npmrc|pypirc)$/.test(name)
}

/** UTF-8 bytes of a string. */
export function bytesOf(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3
  }
  return n
}

const pathOfSection = (section: string) => parseDiff(section)[0]?.path ?? ''

/**
 * The map's code now: the diff of `source` in `root` with the default context, the untracked files, and the text of
 * each changed file on both sides and of `parts` (the map's own files, relative to `root`) on the new side. Secrets are
 * left out; past SNAPSHOT_MAX_BYTES the largest diffs and texts are, each listed with its reason. Undefined for a
 * source git alone cannot compare here (a PR).
 */
export async function takeSnapshot(g: SnapshotGit, o: { root: string; workspace: string; source: DiffSource; parts: string[] }): Promise<Snapshot | undefined> {
  const { root, source } = o
  if (source.kind === 'pr' || source.kind === 'turn') return undefined
  const out: GitOut = async (cwd, args) => (await g.run(cwd, args)).out
  const plan: DiffPlan = await planDiff(out, root, source)
  const skipped: Skipped[] = []
  // As the review shows it by default: whitespace changes hidden, three lines of context.
  const flags = diffFlags({ ignoreWhitespace: true })
  // The working tree is read through the file system, which follows links: a file is read only when its real path is
  // in the repository and is not a secret there, so a link cannot carry a file from elsewhere (or a renamed key) out.
  const worktree = await worktreeReader(g, root)

  // The diff, cut into files: a diff longer than the runner keeps is asked for file by file.
  const whole = await g.run(root, ['diff', ...flags, ...plan.args])
  let sections: string[]
  if (!whole.cut) sections = sectionsOf(whole.out)
  else {
    const names = (await g.run(root, ['diff', '--name-only', '-z', '-M', ...plan.args])).out.split('\0').filter(Boolean)
    sections = []
    for (const p of names) {
      const one = await g.run(root, ['diff', ...flags, ...plan.args, '--', p])
      if (one.cut) skipped.push({ path: p, reason: 'too_large' })
      else sections.push(...sectionsOf(one.out))
    }
  }
  sections = sections.filter(s => {
    const p = pathOfSection(s)
    if (!isSecret(p)) return true
    skipped.push({ path: p, reason: 'secret' })
    return false
  })

  const untracked: Untracked[] = []
  if (plan.withUntracked) {
    const paths = (await g.run(root, ['ls-files', '--others', '--exclude-standard', '-z'])).out.split('\0').filter(Boolean)
    for (const p of paths.slice(0, UNTRACKED_MAX)) {
      if (isSecret(p)) { skipped.push({ path: p, reason: 'secret' }); continue }
      const read = await worktree(p)
      if (!read) continue
      if (read.large) { untracked.push({ path: p, large: true }); continue }
      untracked.push(read.text!.slice(0, 8000).includes('\0') ? { path: p, binary: true } : { path: p, text: read.text })
    }
  }

  // Texts by priority: the changed files' new side, the map's own files, then the old side.
  const files = sections.flatMap(s => parseDiff(s))
  const want: { ref: string; path: string }[] = []
  for (const f of files) if (!f.binary && f.status !== 'deleted') want.push({ ref: plan.newRef, path: f.path })
  for (const p of o.parts) if (isInside(p) && !isSecret(p)) want.push({ ref: plan.newRef, path: p })
  for (const f of files) if (!f.binary && f.status !== 'added') want.push({ ref: plan.oldRef, path: f.oldPath ?? f.path })

  let budget = SNAPSHOT_MAX_BYTES - sections.reduce((n, s) => n + bytesOf(s), 0) - untracked.reduce((n, u) => n + bytesOf(u.text ?? ''), 0)
  // Over the budget with the diff alone: the largest files' sections go first.
  if (budget < 0) {
    const bySize = sections.map(s => ({ s, n: bytesOf(s) })).sort((a, b) => b.n - a.n)
    while (budget < 0 && bySize.length) {
      const big = bySize.shift()!
      budget += big.n
      skipped.push({ path: pathOfSection(big.s), reason: 'too_large' })
      sections = sections.filter(s => s !== big.s)
    }
  }
  const texts: Record<string, string> = {}
  for (const w of want) {
    const key = `${w.ref}:${w.path}`
    if (key in texts) continue
    const text = await readAt(g, root, w.ref, w.path, worktree)
    if (text === undefined) continue
    if (text.slice(0, 8000).includes('\0')) continue
    const n = bytesOf(text)
    if (n > TEXT_MAX_BYTES || n > budget) continue
    budget -= n
    texts[key] = text
  }

  const branch = (await g.run(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim()
  return {
    head: {
      root, workspace: o.workspace, source, oldRef: plan.oldRef, newRef: plan.newRef, oldLabel: plan.oldLabel, newLabel: plan.newLabel,
      ...(branch && branch !== 'HEAD' ? { branch } : {}), files: files.length + untracked.length, skipped,
    },
    body: { raw: sections.join(''), untracked, texts },
  }
}

export type WorktreeRead = (path: string) => Promise<{ text?: string; large?: boolean } | undefined>

/**
 * Reads files of the working tree, through the file system, which follows links: a file is read only when its real
 * path is in the repository and is not a secret there, so a link cannot carry a file from elsewhere (or a renamed key)
 * out. Past `max` bytes a file is only said to be large.
 */
export async function worktreeReader(g: SnapshotGit, root: string, max = TEXT_MAX_BYTES): Promise<WorktreeRead> {
  const realRoot = await g.realPath(root)
  return async path => {
    if (!realRoot || !isInside(path) || isSecret(path)) return undefined
    const real = await g.realPath(`${root}/${path}`)
    if (!real || !real.startsWith(realRoot + '/') || isSecret(real.slice(realRoot.length + 1))) return undefined
    const size = await g.size(real)
    if (size === undefined) return undefined
    if (size > max) return { large: true }
    const text = await g.readText(real)
    return text === undefined ? undefined : { text }
  }
}

/** A file's text at a ref ('WORKTREE': on disk, through `worktree`); undefined for a secret or a path outside the tree. */
export async function readAt(g: SnapshotGit, root: string, ref: string, path: string, worktree: WorktreeRead): Promise<string | undefined> {
  if (ref === 'WORKTREE') return (await worktree(path))?.text
  if (!isInside(path) || isSecret(path)) return undefined
  const r = await g.run(root, ['show', `${ref}:${path}`])
  return r.ok && !r.cut ? r.out : undefined
}

// ------------------------------------------------------------------ storing it

/** Two FNV-1a passes, as hex: enough to tell one snapshot from the next. */
export function hashOf(s: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')
}

/** A character's bytes once written as JSON string content. */
function jsonBytes(c: number): number {
  if (c === 0x22 || c === 0x5c || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) return 2
  if (c < 0x20) return 6
  return c < 0x80 ? 1 : c < 0x800 ? 2 : 3
}

/** Text cut into pieces whose JSON fits a document, never inside a surrogate pair. */
export function chunkText(text: string, max = CHUNK_JSON_BYTES): string[] {
  const out: string[] = []
  let start = 0, n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    const pair = c >= 0xd800 && c < 0xdc00 && i + 1 < text.length
    const size = pair ? 4 : jsonBytes(c)
    if (n + size > max && i > start) {
      out.push(text.slice(start, i))
      start = i
      n = 0
    }
    n += size
    if (pair) i++
  }
  if (start < text.length || !out.length) out.push(text.slice(start))
  return out
}

const newGen = () => Date.now().toString(36) + Math.random().toString(16).slice(2, 8)

/**
 * Uploads a snapshot for `map`, unless the one there has the same hash. The chunks go first under a new `gen`, then
 * the head names it (at the version read, so of two terminals the later upload wins whole), then the old chunks go.
 * 'same': nothing to do; 'lost': another upload won in between and this one's chunks were taken back.
 */
export async function uploadSnapshot(db: Db, map: string, s: Snapshot, by: CodeHead['by'], now = Date.now()): Promise<'same' | 'lost' | CodeHead> {
  const body = JSON.stringify(s.body)
  const hash = hashOf(JSON.stringify(s.head) + body)
  const cur = await db.get<CodeHead>(codePath(map))
  if (cur?.data.hash === hash) return 'same'
  const gen = newGen()
  const chunks = chunkText(body)
  const ops: DbOp[] = chunks.map((text, i) => ({ op: 'set', path: chunkPath(map, gen, i), data: { gen, i, text } }))
  for (let i = 0; i < ops.length; i += CHUNKS_PER_WRITE) await db.write(ops.slice(i, i + CHUNKS_PER_WRITE))
  const head: CodeHead = { ...s.head, at: now, by, gen, chunks: chunks.length, bytes: bytesOf(body), hash }
  try {
    await db.write([{ op: 'set', path: codePath(map), data: head, ...(cur ? { ifVersion: cur.version } : {}) }])
  } catch (e) {
    await dropChunks(db, map, gen, chunks.length)
    // A head someone wrote since the read, or made where there was none: theirs stands.
    if (e instanceof DbError && e.code === 'version_mismatch') return 'lost'
    throw e
  }
  if (cur?.data.gen) await dropChunks(db, map, cur.data.gen, cur.data.chunks).catch(() => undefined)
  return head
}

/** Chunks are written once, at version 1: deleted by name, never read back (a read of them is slow). */
async function dropChunks(db: Db, map: string, gen: string, count: number) {
  const ops: DbOp[] = Array.from({ length: count }, (_, i) => ({ op: 'delete', path: chunkPath(map, gen, i), ifVersion: 1 }))
  for (let i = 0; i < ops.length; i += 50) await db.write(ops.slice(i, i + 50))
}

/** The body a head names, from its chunks. */
export async function readBody(db: Pick<Db, 'get'>, map: string, head: Pick<CodeHead, 'gen' | 'chunks'>): Promise<CodeBody> {
  const parts = await Promise.all(Array.from({ length: head.chunks }, (_, i) => db.get<{ text: string }>(chunkPath(map, head.gen, i))))
  if (parts.some(p => !p)) throw new DbError('not_found', '스냅샷이 바뀌는 중이야. 잠시 뒤에 다시 열어 줘.')
  return JSON.parse(parts.map(p => p!.data.text).join('')) as CodeBody
}

// ------------------------------------------------------------------ reading it as the review

/** An untracked file as the review shows it: all its lines added, or flagged binary or large. */
export function untrackedFile(u: Untracked): DiffFile {
  if (u.binary) return { path: u.path, status: 'untracked', additions: 0, deletions: 0, hunks: [], binary: true }
  if (u.large || u.text === undefined) return { path: u.path, status: 'untracked', additions: 0, deletions: 0, hunks: [], large: true }
  const lines = u.text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const hunkLines: DiffLine[] = lines.map((t, i) => ({ type: 'add', text: t, newNo: i + 1 }))
  return {
    path: u.path, status: 'untracked', additions: hunkLines.length, deletions: 0,
    hunks: hunkLines.length ? [{ header: '', oldStart: 0, oldLines: 0, newStart: 1, newLines: hunkLines.length, lines: hunkLines }] : [],
  }
}

/** The review's diff from a snapshot, as the server would give it; `path` asks for one file, unfolded. */
export function snapshotDiff(head: CodeHead, body: CodeBody, path?: string): DiffResult {
  let files = [...parseDiff(body.raw), ...body.untracked.map(untrackedFile)]
  if (path) files = files.filter(f => f.path === path)
  return diffResult(head.root, head.source, head, files, { path, at: head.at })
}

/** A file's text in a snapshot: at `ref`, or on the new side when the snapshot's new side is the ref asked for's tree. */
export function snapshotText(head: CodeHead, body: CodeBody, ref: string, path: string): string | undefined {
  return body.texts[`${ref}:${path}`] ?? (ref === 'WORKTREE' || ref === head.newRef ? body.texts[`${head.newRef}:${path}`] : undefined)
}
