// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/mapOps.ts: run `npm run mod:shared` after changing it.
// The map changes the artifact page asks a terminal's mod to make (`Mail.op`): the page's db has no document
// versions, so it writes nothing under `maps`, and the mod makes each change with the store's version-checked writes.
// A choice the person sends to Claude also goes on its decision's thread and, as a prompt, into the same mailbox, so
// it waits its turn behind the prompts sent before it.
import type { CanvasDecision } from './canvas'
import type { CanvasThread } from './protocol'
import type { DbMapStore } from './dbMapStore'
import type { MapHead } from './mapStore'
import { MapStoreError } from './mapStore'
import { newMailId, type Mailbox, type MapOp, type OpResult } from './mailbox'
import { composePrompt, decisionPrompt, madeOf } from './prompt'
import { sideDigest } from './side'
import { StatusError } from './gitReads'
import { runRead, type ReadEnv } from './terminalReads'

/** The HTTP status a refused change answers the page with, as the server's routes would. */
export const OP_STATUS: Record<string, number> = { bad_name: 400, invalid: 400, not_found: 404, exists: 409, conflict: 409, too_large: 413 }

/** The thread a decision's choice is kept on: its last. */
const decisionThread = (threads: CanvasThread[], id: string) => threads.filter(t => t.target === id).pop()

/**
 * Makes one change. `terminal`: this terminal's session, which a choice sent to Claude is filed for and posted to.
 * Throws what the store refuses (a MapStoreError) and what the db refuses.
 */
export async function runOp(store: DbMapStore, box: Mailbox, op: MapOp, terminal: string, reads?: ReadEnv): Promise<OpResult> {
  switch (op.op) {
    case 'patch': {
      const r = await store.update(op.map, op.patch, 'person', op.note, op.baseRevision)
      return r.ok ? { revision: r.revision, notes: r.notes } : { revision: r.revision, errors: r.errors, notes: r.notes }
    }
    case 'choose': {
      const cur = await store.choose(op.map, op.decision, op.option, op.rationale)
      if (!op.notify || op.option === null) return { revision: cur.revision }
      const d = cur.map.decisions!.find(x => x.id === op.decision)!
      const promptId = await tell(store, box, op.map, cur, [d], terminal)
      return { revision: cur.revision, promptId }
    }
    case 'decided': {
      // Choices made one after another in decision mode, told in one prompt; one reopened since is left out.
      const cur = await store.get(op.map)
      const made = [...new Set(op.decisions)].map(id => cur.map.decisions?.find(d => d.id === id)).filter((d): d is CanvasDecision => Boolean(d?.chosen))
      if (!made.length) return { sent: [] }
      const promptId = await tell(store, box, op.map, cur, made, terminal)
      return { sent: made.map(d => d.id), promptId }
    }
    case 'restore': return { revision: (await store.restore(op.map, op.revision, op.expected)).revision }
    case 'thread':
      await store.setThreadState(op.map, op.threadId, op.state)
      return {}
    case 'git': throw new StatusError(501, '이 터미널은 저장소 읽기를 하지 않아')
    case 'create': {
      // Made in the browser: bound to the workspace from its current commit, or to the code the person picked, as the
      // server binds one.
      const ws = await reads?.workspace()
      const here = ws ? await reads!.tools.codeHere(ws, ws) : undefined
      const code = here && op.source ? { ...here, source: op.source } : here
      const made = await store.createDrawn(op.map, { diagram: op.diagram, title: op.title, context: op.context, by: 'person', note: '새 지도', code })
      if (!made.ok) throw new MapStoreError('invalid', made.errors.join('\n'))
      // Its review shows its code as soon as it is uploaded, not at this terminal's next turn's end.
      if (code) void reads!.upload().catch(() => undefined)
      return { revision: made.cur.revision }
    }
    case 'remove':
      await store.remove(op.map)
      return {}
    case 'code': return { revision: (await bindCode(store, op, reads)).revision }
  }
}

/**
 * Binds a map to code, as the server's route does: `here` (or no source) takes the tree from its current commit,
 * `source: null` unbinds it, and `guess` (a map from before maps knew their code) takes the workspace. Only a tree this
 * terminal reads is bound; the review then shows its upload, asked for at once.
 */
async function bindCode(store: DbMapStore, op: Extract<MapOp, { op: 'code' }>, reads: ReadEnv | undefined) {
  if (op.source === null) return store.setCode(op.map, undefined)
  if (!reads) throw new StatusError(501, '이 터미널은 코드를 묶지 않아')
  const ws = await reads.workspace()
  const root = op.guess ? ws : op.root ?? ws
  if (!root || !(await reads.roots()).includes(root)) throw new StatusError(404, '이 터미널은 그 저장소를 읽지 않아. 그 저장소에서 연 터미널을 골라 줘.')
  const here = await reads.tools.codeHere(root, root)
  if (!here) throw new StatusError(400, `${root}는 git 저장소가 아니야`)
  const cur = await store.setCode(op.map, op.here || !op.source || op.guess ? here : { ...here, source: op.source })
  void reads.upload().catch(() => undefined)
  return cur
}

/** Files the person's choices on their threads, then posts them to this terminal as one prompt; resolves to its id. */
async function tell(store: DbMapStore, box: Mailbox, map: string, cur: MapHead, made: CanvasDecision[], terminal: string): Promise<string> {
  // The prompt's id first: the thread items carry it, so the page shows each one's delivery and the answer lands there.
  const promptId = newMailId()
  const all = await store.threads(map)
  const threads: CanvasThread[] = []
  for (const d of made) {
    const last = decisionThread(all, d.id)
    threads.push(await store.addThreadItem(map, { threadId: last?.id, target: d.id, who: 'person', text: madeOf(d).said, terminal, messageId: promptId }))
  }
  // The side questions asked about each decision go with it, as the server sends them; none when they cannot be read.
  const chats = await box.sideChats().catch(() => [])
  const p = decisionPrompt({ title: cur.map.title, name: map, revision: cur.revision }, made.map(d => ({ d, extra: sideDigest(chats, map, d) })), threads.map(t => t.id))
  await box.post({ id: promptId, kind: 'prompt', to: terminal, text: composePrompt(p.text, p.context), origin: { map, threadId: threads[threads.length - 1]!.id } })
  return promptId
}

/**
 * Makes the change (or the read, with `reads`) a taken op mail asks for and ends the mail: with what it did, or with
 * why it was refused.
 */
export async function applyOp(store: DbMapStore, box: Mailbox, id: string, op: MapOp, terminal: string, reads?: ReadEnv): Promise<void> {
  try {
    const result = op.op === 'git' && reads ? await runRead(reads, op.root, op.read) : await runOp(store, box, op, terminal, reads)
    await box.mark(id, { state: 'done', result })
  } catch (e) {
    const status = e instanceof MapStoreError ? OP_STATUS[e.code] ?? 500 : e instanceof StatusError ? e.status : 500
    await box.mark(id, { state: 'done', status, reason: e instanceof Error ? e.message : String(e) })
  }
}
