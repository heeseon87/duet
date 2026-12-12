// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/canvasRun.ts: run `npm run mod:shared` after changing it.
// The canvas tools themselves: what each call does to the maps and what the agent reads back. The local server runs
// them on its files, and the terminal mod runs them on an artifact's database; each passes its own store and the
// file and git access of where it runs.
import { fileOfRef, toMermaid, type CanvasPatch } from './canvas'
import { codeSourceOf } from './codeSource'
import type { MapStore } from './mapStore'
import { refBase } from './mapFiles'
import type { PathOps } from './posixPath'
import { describeSource, type DiffSource, type MapCode } from './protocol'

export const CANVAS_TOOL_NAMES = ['canvas_list', 'canvas_read', 'canvas_create', 'canvas_update', 'canvas_reply'] as const
export type CanvasToolName = (typeof CANVAS_TOOL_NAMES)[number]

/** Files and git where the tools run. */
export type ToolEnv = {
  path: PathOps
  exists(path: string): Promise<boolean>
  /** The files git tracks or would track under `root`, relative to it; none outside git. */
  listFiles(root: string): Promise<string[]>
  /** The repository `cwd` is in and its tree as a review source; `home` stands for the root when both are one folder. */
  codeHere(cwd: string, home?: string): Promise<MapCode | undefined>
  /** The refs of `source` that `root` cannot resolve to a commit. */
  missingRefs(root: string, source: DiffSource): Promise<string[]>
}

/** A terminal signs its revisions (in the note, and by its id) and replies; its `cwd` is where a new map's code is. */
export type Caller = { terminal?: { id: string; label: string; cwd?: string } }

export type ToolResult = { text: string; isError?: boolean }

/** Where a bound map's relative part files start: the workspace, or the root of another repository outside it. */
const filesFrom = (workspace: string, root: string) => ` Its parts' files are relative to ${refBase(workspace, root)}.`

/**
 * Part files made relative to where the map's files start (`base`). The agent may write a path from its own folder or
 * from the code's repository, an absolute one inside the base, or the end of a path (a file name alone) that only one
 * file of those trees has. A path found nowhere stays as written: a planned file need not exist yet. An end that
 * several files share stays too, with a note naming them.
 */
export async function rebaseFiles(patch: CanvasPatch, base: string, roots: string[], env: Pick<ToolEnv, 'path' | 'exists' | 'listFiles'>): Promise<{ patch: CanvasPatch; notes: string[] }> {
  const notes: string[] = []
  if (!patch.elements?.some(e => e.files?.length)) return { patch, notes }
  const { isAbsolute, relative, resolve } = env.path
  const trees = [...new Set([...roots, base])]
  const listed = new Map<string, Promise<string[]>>()
  const filesOf = (root: string) => { let l = listed.get(root); if (!l) listed.set(root, l = env.listFiles(root)); return l }
  const fix = async (ref: string) => {
    const file = fileOfRef(ref), span = ref.slice(file.length)
    const inBase = (abs: string) => { const rel = relative(base, abs); return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel + span : undefined }
    const at = (abs: string) => inBase(abs) ?? abs + span
    if (isAbsolute(file)) return inBase(file) ?? ref
    if (await env.exists(resolve(base, file))) return ref
    for (const root of roots) if (root !== base && await env.exists(resolve(root, file))) return at(resolve(root, file))
    const end = file.replace(/^\.\//, '')
    for (const root of trees) {
      const hits = (await filesOf(root)).filter(p => p === end || p.endsWith(`/${end}`))
      if (hits.length === 1) return at(resolve(root, hits[0]!))
      if (hits.length > 1) {
        notes.push(`files "${end}": ${hits.length} files end so in ${root} (${hits.slice(0, 3).join(', ')}${hits.length > 3 ? ', …' : ''}); give more of the path`)
        return ref
      }
    }
    return ref
  }
  const elements = []
  for (const e of patch.elements) {
    if (!e.files?.length) { elements.push(e); continue }
    const files: string[] = []
    for (const f of e.files) files.push(await fix(f))
    elements.push({ ...e, files })
  }
  return { patch: { ...patch, elements }, notes }
}

/** One canvas tool call on arguments its shape already checked; the text is what the agent reads. */
export async function runCanvasTool(store: MapStore, env: ToolEnv, workspace: string, name: CanvasToolName, args: Record<string, unknown>, caller: Caller = {}): Promise<ToolResult> {
  const signed = (note: string) => (caller.terminal ? `터미널 · ${caller.terminal.label} · ${note}` : note)
  try {
    switch (name) {
      case 'canvas_list': {
        const maps = await store.list()
        if (!maps.length) return { text: caller.terminal ? 'No maps yet in this workspace. Create one with duet_map_create.' : 'No maps yet. Create one with canvas_create.' }
        return { text: maps.map(m => `- ${m.name} (${m.diagram}, rev ${m.revision}): ${m.title}; ${m.elements} elements, ${m.openDecisions} open decisions, ${m.openThreads} open comment threads${m.code ? `; its code: ${describeSource(m.code.source)} in ${m.code.root}` : ''}`).join('\n') }
      }
      case 'canvas_read': {
        const map = String(args.name)
        const [cur, all] = await Promise.all([store.get(map), store.threads(map)])
        const threads = all.filter(t => t.state === 'open')
        const parts = [
          `rev ${cur.revision}`,
          ...(cur.code ? [`Its code (what the person reviews beside it): ${describeSource(cur.code.source)} in ${cur.code.root}.${filesFrom(workspace, cur.code.root)}`] : []),
          '```json', JSON.stringify(cur.map, null, 1), '```',
          '```mermaid', toMermaid(cur.map).text, '```',
        ]
        if (threads.length) {
          parts.push('Open threads:')
          for (const t of threads) parts.push(`- [${t.id}] on ${t.targetLabel}: ${t.items.map(i => `${i.who}: ${i.text}`).join(' / ')}`)
        }
        return { text: parts.join('\n') }
      }
      case 'canvas_create': {
        const { name: map, diagram, title, context, code: asked, repo, note, ...drawing } = args as { name: string; diagram: 'class' | 'sequence'; title: string; context?: string; code?: string; repo?: string; note?: string } & CanvasPatch
        const from = caller.terminal?.cwd || workspace
        const here = await env.codeHere(repo ? env.path.resolve(from, repo) : from, workspace)
        const source = asked ? codeSourceOf(asked) : undefined
        if (asked && !source) return { isError: true, text: `Nothing was made: code "${asked}" is not one of pr, pr:<number>, branch:<base>...<compare>, commits:<from>..<to>.` }
        if (repo && !here) return { isError: true, text: `Nothing was made: repo "${repo}" is not a folder inside a git repository.` }
        if (asked && !here) return { isError: true, text: 'Nothing was made: a map that reviews code needs a folder inside a git repository.' }
        const missing = here && source ? await env.missingRefs(here.root, source) : []
        if (missing.length) return { isError: true, text: `Nothing was made: ${missing.join(', ')} is not a commit in ${here!.root}. Pass repo: a folder of the repository the code is in.` }
        const code = here && source ? { ...here, source } : here
        const roots = [from, ...(code ? [code.root] : [])]
        const files = await rebaseFiles(drawing, refBase(workspace, code?.root), roots, env)
        const made = await store.createDrawn(map, { diagram, title, context, by: 'agent', note: signed(note || '새 지도'), code, patch: files.patch, terminal: caller.terminal?.id })
        const notes = [...files.notes, ...made.notes]
        if (!made.ok) return { isError: true, text: ['Nothing was made. Fix these and call again:', ...made.errors.map(e => `- ${e}`), ...notes.map(n => `note: ${n}`)].join('\n') }
        const bound = code ? ` Its review shows ${describeSource(code.source)} in ${code.root}.${filesFrom(workspace, code.root)}` : ''
        return { text: [`Created ${map} (rev ${made.cur.revision}). The person sees it on the Canvas tab.${bound}`, ...made.changes.map(c => `  ${c}`), ...notes.map(n => `note: ${n}`)].join('\n') }
      }
      case 'canvas_update': {
        const { name: map, note, baseRevision, ...rest } = args as { name: string; note: string; baseRevision?: number }
        const root = (await store.get(map)).code?.root
        const roots = [...(caller.terminal?.cwd ? [caller.terminal.cwd] : []), ...(root ? [root] : [])]
        const files = await rebaseFiles(rest as CanvasPatch, refBase(workspace, root), roots, env)
        const res = await store.update(map, files.patch, 'agent', signed(note), baseRevision, caller.terminal?.id)
        const notes = [...files.notes, ...res.notes]
        if (!res.ok) return { isError: true, text: ['Nothing was written. Fix these and call again:', ...res.errors.map(e => `- ${e}`), ...notes.map(n => `note: ${n}`)].join('\n') }
        return { text: [`rev ${res.revision}`, ...res.changes.map(c => `  ${c}`), ...notes.map(n => `note: ${n}`)].join('\n') }
      }
      case 'canvas_reply': {
        const { name: map, threadId, text } = args as { name: string; threadId: string; text: string }
        const t = await store.addThreadItem(map, { threadId, target: '', who: 'agent', text, terminal: caller.terminal?.id })
        return { text: `Replied on ${t.targetLabel}.` }
      }
    }
  } catch (e) {
    return { isError: true, text: (e as Error).message }
  }
}
