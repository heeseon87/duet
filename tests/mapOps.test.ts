import { describe, expect, it } from 'vitest'
import { DbMapStore, headPath, threadPath, type HeadDoc } from '../shared/dbMapStore.ts'
import { actionOf, fileComment, Mailbox, mailPath, OP_TTL_MS, planInbox, sidesPath, type Mail, type MapOp } from '../shared/mailbox.ts'
import { applyOp } from '../shared/mapOps.ts'
import type { DbDoc } from '../shared/artifactDb.ts'
import type { CanvasThread } from '../shared/protocol.ts'
import { MemDb } from './memDb.ts'
import type { ReadEnv } from '../shared/terminalReads.ts'
import type { MapCode } from '../shared/protocol.ts'

/** A terminal whose workspace is /ws, beside a worktree /ws-wt: the trees it reads and binds. */
function readsAt(uploads: string[] = []): ReadEnv {
  const codeOf = (root: string): MapCode => ({ root, set: 1, source: { kind: 'branch', base: 'abc', compare: 'WORKTREE' } })
  return {
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    git: { run: async () => ({ ok: true, out: '' }), readText: async () => undefined, size: async () => undefined, realPath: async () => undefined },
    roots: async () => ['/ws', '/ws-wt'],
    upload: async () => { uploads.push('up') },
    workspace: async () => '/ws',
    tools: { codeHere: async (cwd: string) => codeOf(cwd) } as unknown as ReadEnv['tools'],
  }
}

const why = { text: '요구사항을 아는 사람만 정할 수 있어.', tags: ['context' as const] }

async function setup() {
  const db = new MemDb()
  const store = new DbMapStore(db, async () => {})
  await store.createDrawn('orders', {
    diagram: 'class', title: '주문', by: 'agent',
    patch: {
      elements: [{ id: 'Order', kind: 'class' }, { id: 'Retry', kind: 'class', decision: 'D1', option: 'D1-a' }, { id: 'Queue', kind: 'class', decision: 'D2', option: 'D2-a' }],
      decisions: [
        { id: 'D1', question: '재시도를 넣을까?', options: [{ id: 'D1-a', text: '넣기' }, { id: 'D1-b', text: '빼기' }], why },
        { id: 'D2', question: '큐를 쓸까?', options: [{ id: 'D2-a', text: '쓰기' }, { id: 'D2-b', text: '안 쓰기' }], why },
      ],
    },
  })
  const box = new Mailbox(db, db.me)
  /** Posts an op as the page does, then applies it as the mod does; resolves to the ended mail. */
  const send = async (op: MapOp, reads?: ReadEnv) => {
    const id = await box.post({ kind: 'op', to: 'T1', text: op.op, op })
    const d = (await db.get<Mail>(`${mailPath(db.me)}/${id}`))!
    expect(await box.take(d)).toBe(true)
    await applyOp(store, box, id, op, 'T1', reads)
    return (await db.get<Mail>(`${mailPath(db.me)}/${id}`))!.data
  }
  const head = async () => (await db.get<HeadDoc>(headPath('orders')))!.data
  return { db, store, box, send, head }
}

describe('a map change the page asks for', () => {
  it('patches the map as the person, and says why a patch does not validate', async () => {
    const { send, head } = await setup()
    const ok = await send({ op: 'patch', map: 'orders', patch: { elements: [{ id: 'Order', label: '주문서' }] }, baseRevision: 1 })
    expect(ok).toMatchObject({ state: 'done', result: { revision: 2 } })
    expect(ok.reason).toBeUndefined()
    expect(await head()).toMatchObject({ revision: 2, by: 'person' })
    const bad = await send({ op: 'patch', map: 'orders', patch: { relations: [{ from: 'Order', to: 'Nowhere' }] } })
    expect(bad.result?.errors?.length).toBeGreaterThan(0)
    expect((await head()).revision).toBe(2)
  })

  it('chooses quietly, or files the choice on its thread and queues it as a prompt for the terminal', async () => {
    const { db, store, send, head } = await setup()
    expect(await send({ op: 'choose', map: 'orders', decision: 'D1', option: 'D1-b' })).toMatchObject({ state: 'done', result: { revision: 2 } })
    expect((await store.get('orders')).map.elements.some(e => e.id === 'Retry')).toBe(false)
    const told = await send({ op: 'choose', map: 'orders', decision: 'D2', option: 'D2-a', rationale: '순서가 중요해', notify: true })
    const promptId = told.result!.promptId!
    const prompt = (await db.get<Mail>(`${mailPath(db.me)}/${promptId}`))!.data
    expect(prompt).toMatchObject({ kind: 'prompt', to: 'T1', state: 'queued' })
    expect(prompt.text).toContain('[캔버스 결정] 지도 "주문" (orders, rev 3)에서 결정 하나를 정했어.')
    expect(prompt.text).toContain('- 이유: 순서가 중요해')
    const thread = (await db.get<CanvasThread>(threadPath('orders', prompt.origin!.threadId)))!.data
    expect(thread.items).toEqual([expect.objectContaining({ who: 'person', text: 'a로 정함 · 이유 순서가 중요해', messageId: promptId, terminal: 'T1' })])
    expect((await head()).openThreads).toBe(1)
  })

  it('refuses an option the decision does not have, with the status the server gives', async () => {
    const { send, head } = await setup()
    expect(await send({ op: 'choose', map: 'orders', decision: 'D1', option: 'D1-z' })).toMatchObject({ state: 'done', status: 400 })
    expect(await send({ op: 'choose', map: 'orders', decision: 'D9', option: 'D9-a' })).toMatchObject({ state: 'done', status: 404 })
    expect((await head()).revision).toBe(1)
  })

  it('tells the choices of decision mode in one prompt, leaving out one reopened since', async () => {
    const { db, send } = await setup()
    await send({ op: 'choose', map: 'orders', decision: 'D1', option: 'D1-a' })
    await send({ op: 'choose', map: 'orders', decision: 'D2', option: 'D2-b' })
    await send({ op: 'choose', map: 'orders', decision: 'D2', option: null })
    const done = await send({ op: 'decided', map: 'orders', decisions: ['D1', 'D2'] })
    expect(done.result?.sent).toEqual(['D1'])
    const prompt = (await db.get<Mail>(`${mailPath(db.me)}/${done.result!.promptId}`))!.data
    expect(prompt.text).toContain('결정 하나를 정했어')
  })

  it('restores a revision, unless the map moved on from the one the person saw', async () => {
    const { send, head } = await setup()
    await send({ op: 'choose', map: 'orders', decision: 'D1', option: 'D1-b' })
    expect(await send({ op: 'restore', map: 'orders', revision: 1, expected: 1 })).toMatchObject({ status: 409 })
    expect(await send({ op: 'restore', map: 'orders', revision: 1, expected: 2 })).toMatchObject({ result: { revision: 3 } })
    expect((await head()).map.elements.some(e => e.id === 'Retry')).toBe(true)
  })

  it('closes and opens a thread with the open count in the same write, once', async () => {
    const { store, send, head } = await setup()
    const t = await store.addThreadItem('orders', { target: 'Order', who: 'person', text: '이건?' })
    expect((await head()).openThreads).toBe(1)
    await send({ op: 'thread', map: 'orders', threadId: t.id, state: 'resolved' })
    await send({ op: 'thread', map: 'orders', threadId: t.id, state: 'resolved' })
    expect((await head()).openThreads).toBe(0)
    await send({ op: 'thread', map: 'orders', threadId: t.id, state: 'open' })
    expect((await head()).openThreads).toBe(1)
  })

  it('keeps both changes when two writers close threads at once', async () => {
    const { store, head } = await setup()
    const a = await store.addThreadItem('orders', { target: 'Order', who: 'person', text: 'a' })
    const b = await store.addThreadItem('orders', { target: 'Order', who: 'person', text: 'b' })
    await Promise.all([store.setThreadState('orders', a.id, 'resolved'), store.setThreadState('orders', b.id, 'resolved')])
    expect((await head()).openThreads).toBe(0)
  })
})

describe('an op in the inbox', () => {
  const doc = (m: Partial<Mail>, updatedAt: number): DbDoc<Mail> => ({ id: 'm1', version: 1, updatedAt, data: { kind: 'op', to: 'T1', text: 'patch', state: 'queued', sentAt: updatedAt, op: { op: 'thread', map: 'orders', threadId: 't', state: 'resolved' }, ...m } })

  it('is made at sight, a prompt held or not, and holds nothing', () => {
    const now = 1_000_000
    expect(actionOf(doc({}, now), now, true)).toBe('apply')
    const prompt: DbDoc<Mail> = { id: 'm2', version: 1, updatedAt: now, data: { kind: 'prompt', to: 'T1', text: 'hi', state: 'queued', sentAt: now + 1 } }
    expect(planInbox([doc({}, now), prompt], now, false).map(x => x.action)).toEqual(['apply', 'run'])
  })

  it('is not made late, nor resumed after a reload', () => {
    const now = 1_000_000
    expect(actionOf(doc({}, now - OP_TTL_MS - 1), now, false)).toBe('expire')
    expect(actionOf(doc({ state: 'taken' }, now), now, false)).toBe('skip')
    expect(actionOf(doc({ state: 'taken' }, now - OP_TTL_MS - 1), now, false)).toBe('expire')
  })
})

describe('maps made, bound and removed from the page', () => {
  it('makes a map bound to the workspace, as one made in the browser is', async () => {
    const { store, send } = await setup()
    const m = await send({ op: 'create', map: 'pay', diagram: 'class', title: '결제' }, readsAt())
    expect(m).toMatchObject({ state: 'done', result: { revision: 1 } })
    expect(await store.get('pay')).toMatchObject({ revision: 1, code: { root: '/ws' } })
    const again = await send({ op: 'create', map: 'pay', diagram: 'class', title: '결제' }, readsAt())
    expect(again).toMatchObject({ status: 409 })
  })

  it('binds a map to another tree it reads, unbinds it, and refuses a tree it does not read', async () => {
    const { store, send } = await setup()
    const uploads: string[] = []
    const source = { kind: 'branch' as const, base: 'main', compare: 'WORKTREE' }
    expect(await send({ op: 'code', map: 'orders', root: '/ws-wt', source }, readsAt(uploads))).toMatchObject({ state: 'done' })
    expect((await store.get('orders')).code).toMatchObject({ root: '/ws-wt', source })
    expect(uploads).toEqual(['up'])
    expect(await send({ op: 'code', map: 'orders', root: '/elsewhere' }, readsAt())).toMatchObject({ status: 404 })
    expect(await send({ op: 'code', map: 'orders', source: null }, readsAt())).toMatchObject({ state: 'done' })
    expect((await store.get('orders')).code).toBeUndefined()
    expect((await store.get('orders')).revision).toBe(1)
  })

  it('removes a map with its revisions, threads and uploaded code', async () => {
    const { db, store, send } = await setup()
    await store.addThreadItem('orders', { target: 'Order', who: 'person', text: '왜?' })
    await db.write([{ op: 'set', path: 'code/orders', data: { gen: 'g' } }, { op: 'set', path: 'code/orders/chunks/g-000', data: { text: 'x' } }])
    expect(await send({ op: 'remove', map: 'orders' })).toMatchObject({ state: 'done' })
    expect(await store.list()).toEqual([])
    expect(await db.query('maps/orders/revs')).toEqual([])
    expect(await db.query('maps/orders/threads')).toEqual([])
    expect(await db.get('code/orders')).toBeNull()
    expect(await db.query('code/orders/chunks')).toEqual([])
    expect(await send({ op: 'remove', map: 'orders' })).toMatchObject({ status: 404 })
  })
})

describe('side chats on the artifact page', () => {
  it('sends a decision with the side questions asked about it', async () => {
    const { db, send } = await setup()
    const turn = { id: 'm-1', question: '재시도하면 중복 결제가 생겨?', terminal: 'T1', terminalLabel: 't', at: 1, reply: { kind: 'answer' as const, text: '멱등 키가 있으면 안 생겨.', at: 2 } }
    await db.write([{ op: 'set', path: `${sidesPath(db.me)}/s-1`, data: { id: 's-1', about: { map: 'orders', target: 'D1-a' }, turns: [turn], created: 1 } }])
    const m = await send({ op: 'choose', map: 'orders', decision: 'D1', option: 'D1-a', notify: true })
    const prompt = (await db.get<Mail>(`${mailPath(db.me)}/${m.result!.promptId}`))!.data.text
    expect(prompt).toContain('재시도하면 중복 결제가 생겨?')
    expect(prompt).toContain('멱등 키가 있으면 안 생겨.')
  })

  it('files a side chat taken to the main conversation with its question, and runs its whole Q&A', async () => {
    const { store } = await setup()
    const r = await fileComment(store, { map: 'orders', target: 'D1', prompt: '[Duet 사이드 채팅] 전부' }, 'm-9', '사이드 채팅에서 메인 대화로: 왜?', 'T1')
    expect(r.prompt).toContain('[Duet 사이드 채팅] 전부')
    const t = (await store.threads('orders')).find(x => x.id === r.origin.threadId)!
    expect(t.items[0]!.text).toBe('사이드 채팅에서 메인 대화로: 왜?')
  })
})
