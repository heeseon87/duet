import { describe, expect, it } from 'vitest'
import { DbMapStore } from '../shared/dbMapStore.ts'
import { actionOf, FAST_MS, MAIL_TTL_MS, Mailbox, VOUCH_MS, mailPath, MAX_MS, pollEvery, replyOnThread, SLOW_MS, terminalPath, writeTerminal, type Mail } from '../shared/mailbox.ts'
import { MemDb } from './memDb.ts'

const doc = (data: Partial<Mail>, extra: { version?: number; updatedAt?: number } = {}) =>
  ({ id: 'm1', version: extra.version ?? 1, updatedAt: extra.updatedAt, data: { kind: 'prompt', to: 'T1', text: 'hi', state: 'queued', sentAt: 0, ...data } as Mail })

describe('the mailbox pace', () => {
  it('polls fast while the page said it is open, slow otherwise, and slower after a rate limit', () => {
    expect(pollEvery(1_000, 20_000)).toBe(FAST_MS)
    expect(pollEvery(1_000, 60_000)).toBe(SLOW_MS)
    expect(pollEvery(undefined, 0)).toBe(SLOW_MS)
    expect(pollEvery(1_000, 20_000, 4)).toBe(FAST_MS * 4)
    expect(pollEvery(undefined, 0, 64)).toBe(MAX_MS)
  })
})

describe('what a terminal does with its mail', () => {
  it('runs a queued prompt only when it holds none, and answers an ask whatever it holds', () => {
    expect(actionOf(doc({}), 1_000, false)).toBe('run')
    expect(actionOf(doc({}), 1_000, true)).toBe('wait')
    expect(actionOf(doc({ kind: 'ask' }), 1_000, true)).toBe('answer')
    expect(actionOf(doc({ kind: 'ask', state: 'taken' }), 1_000, false)).toBe('skip')
  })

  it('vouches for a prompt that waits behind a long turn, so the turn does not lose it', () => {
    expect(actionOf(doc({}, { updatedAt: 0 }), VOUCH_MS - 1, true)).toBe('wait')
    expect(actionOf(doc({}, { updatedAt: 0 }), VOUCH_MS + 1, true)).toBe('vouch')
    // Unvouched past the TTL, it had no live terminal.
    expect(actionOf(doc({}, { updatedAt: 0 }), MAIL_TTL_MS + 1, true)).toBe('expire')
  })

  it('lets a side question go when it was taken and never answered', () => {
    expect(actionOf(doc({ kind: 'ask', state: 'taken' }, { updatedAt: 0 }), MAIL_TTL_MS + 1, false)).toBe('expire')
  })

  it('lets a queued mail go when it is too old, by the database clock where it has one', () => {
    expect(actionOf(doc({ sentAt: 0 }), MAIL_TTL_MS + 1, false)).toBe('expire')
    expect(actionOf(doc({ sentAt: 0 }, { updatedAt: 10_000 }), MAIL_TTL_MS + 1, false)).toBe('run')
    // A prompt it took stays its own however old: its turn may run long.
    expect(actionOf(doc({ state: 'working' }), MAIL_TTL_MS * 10, false)).toBe('resume')
  })

  it('takes back a prompt it held before a reload, and leaves malformed mail alone', () => {
    expect(actionOf(doc({ state: 'taken' }), 0, false)).toBe('resume')
    expect(actionOf(doc({ state: 'taken' }), 0, true)).toBe('skip')
    expect(actionOf(doc({ text: 3 as unknown as string }), 0, false)).toBe('skip')
    expect(actionOf(doc({ kind: 'git' as Mail['kind'] }), 0, false)).toBe('skip')
  })
})

describe('the mailbox', () => {
  const box = (db = new MemDb()) => ({ db, box: new Mailbox(db, 'u_me', () => 5_000) })

  it('gives a terminal only its own mail that is not final, oldest first', async () => {
    const { db, box: b } = box()
    const second = await b.post({ kind: 'prompt', to: 'T1', text: 'two' })
    db.docs.get(`${mailPath('u_me')}/${second}`)!.data = { ...(db.docs.get(`${mailPath('u_me')}/${second}`)!.data), sentAt: 9_000 }
    await b.post({ kind: 'ask', to: 'T1', text: 'one' })
    await b.post({ kind: 'prompt', to: 'T2', text: 'other' })
    const done = await b.post({ kind: 'prompt', to: 'T1', text: 'done' })
    await b.mark(done, { state: 'done' })
    expect((await b.inbox('T1')).map(d => d.data.text)).toEqual(['one', 'two'])
  })

  it('lets one terminal take a mail: a second take of the same version is refused', async () => {
    const { box: b } = box()
    await b.post({ kind: 'prompt', to: 'T1', text: 'go' })
    const [d] = await b.inbox('T1')
    expect(await b.take(d!)).toBe(true)
    expect(await b.take(d!)).toBe(false)
    expect((await b.inbox('T1'))[0]!.data.state).toBe('taken')
  })

  it('moves a mail on to done once, and never back', async () => {
    const { box: b } = box()
    const id = await b.post({ kind: 'prompt', to: 'T1', text: 'go', origin: { map: 'orders', threadId: 't1' } })
    expect((await b.mark(id, { state: 'working' }))?.origin).toEqual({ map: 'orders', threadId: 't1' })
    expect(await b.mark(id, { state: 'done', answer: 'ok' })).toBeDefined()
    expect(await b.mark(id, { state: 'lost' })).toBeUndefined()
    expect(await b.inbox('T1')).toEqual([])
  })

  it('reads the page presence by the database clock', async () => {
    const { db, box: b } = box()
    db.clock = () => 7_000
    expect(await b.presenceAt()).toBeUndefined()
    await b.touch()
    await b.touch()
    expect(await b.presenceAt()).toBe(7_000)
  })

  it('sends a mail under the id its thread item already carries, and vouches for it', async () => {
    const { db, box: b } = box()
    expect(await b.post({ kind: 'prompt', to: 'T1', text: 'go', id: 'm-fixed' })).toBe('m-fixed')
    const [d] = await b.inbox('T1')
    db.clock = () => 99_000
    expect(await b.vouch(d!)).toBe(true)
    expect((await b.inbox('T1'))[0]!.updatedAt).toBe(99_000)
    expect(await b.vouch(d!)).toBe(false)
  })
})

describe('the terminals list', () => {
  it('writes a terminal, again after another write moved it, and deletes it', async () => {
    const db = new MemDb()
    const info = { label: 'duet · ab12', cwd: '/r', isWorking: false, seenAt: 1 }
    const v1 = await writeTerminal(db, 'T1', info)
    const v2 = await writeTerminal(db, 'T1', { ...info, seenAt: 2 }, v1)
    expect(v2).toBe(2)
    // A stale version is read again.
    expect(await writeTerminal(db, 'T1', { ...info, seenAt: 3 }, 1)).toBe(3)
    await writeTerminal(db, 'T1', null, 3)
    expect(db.docs.has(terminalPath('T1'))).toBe(false)
  })
})

describe('a prompt answer on its thread', () => {
  it('goes after the person\'s item, unless the agent answered there in the turn', async () => {
    const db = new MemDb()
    const store = new DbMapStore(db, async () => {})
    await store.createDrawn('orders', { diagram: 'class', title: '주문', by: 'agent', patch: { elements: [{ id: 'Order', kind: 'class', label: 'Order' }] }, terminal: 'T1' })
    const t = await store.addThreadItem('orders', { target: 'Order', who: 'person', text: '재시도 넣어 줘', messageId: 'm1' })
    expect(await replyOnThread(store, { map: 'orders', threadId: t.id }, 'm1', 'x'.repeat(2000), 'T1')).toBe(true)
    const items = (await store.threads('orders')).find(x => x.id === t.id)!.items
    expect(items.map(i => i.who)).toEqual(['person', 'agent'])
    expect(items[1]!.text.length).toBe(1501)
    expect(await replyOnThread(store, { map: 'orders', threadId: t.id }, 'm1', 'again', 'T1')).toBe(false)
    expect(await replyOnThread(store, { map: 'orders', threadId: 'nope' }, 'm1', 'x', 'T1')).toBe(false)
  })
})
