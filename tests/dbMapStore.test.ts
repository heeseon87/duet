import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DbError, mcpDb, type McpReply } from '../shared/artifactDb.ts'
import type { CanvasPatch, CanvasRevision } from '../shared/canvas.ts'
import { DbMapStore, DOC_MAX, headPath, revPath, type HeadDoc } from '../shared/dbMapStore.ts'
import { MapStoreError } from '../shared/mapStore.ts'
import { MemDb } from './memDb.ts'

const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/mcp-db/${name}.json`, 'utf8')) as McpReply
const cls = (id: string): CanvasPatch => ({ elements: [{ id, kind: 'class', label: id }] })

async function made(db = new MemDb()) {
  const store = new DbMapStore(db, async () => {})
  const res = await store.createDrawn('orders', { diagram: 'class', title: '주문', by: 'agent', patch: cls('Order'), terminal: 'T1' })
  expect(res.ok).toBe(true)
  return { db, store }
}

describe('the artifact db replies', () => {
  const replies = (r: Record<string, McpReply>) => mcpDb(async tool => r[tool]!, async () => {})

  it('reads a document, its version, and a missing one', async () => {
    const db = replies({ db_get: fixture('02-get-hit') })
    expect(await db.get('fix/a')).toEqual({ id: 'a', data: { n: '두', revision: 9 }, version: 1, updatedAt: Date.parse('2026-12-12T08:31:07.928886Z') })
    expect(await replies({ db_get: fixture('03-get-miss') }).get('fix/none')).toBeNull()
  })

  it('reads a collection in the order the query asked', async () => {
    const docs = await replies({ db_query: fixture('04-query') }).query('fix', { orderBy: '-revision' })
    expect(docs.map(d => [d.id, d.version])).toEqual([['b', 1], ['a', 1]])
    expect(docs[0]!.updatedAt).toBe(Date.parse('2026-12-12T08:31:07.934866Z'))
  })

  it('gives each op its new version, and names the op a version mismatch is about', async () => {
    expect(await replies({ db_write: fixture('01-write-create') }).write([])).toEqual({ versions: [1, 1] })
    const err = await replies({ db_write: fixture('06-write-wrong-version') }).write([]).catch(e => e)
    expect(err).toBeInstanceOf(DbError)
    expect([err.code, err.index, err.version]).toEqual(['version_mismatch', 1, 1])
    expect((await replies({ db_write: fixture('05-write-exists-noversion') }).write([]).catch(e => e)).code).toBe('version_mismatch')
    expect((await replies({ db_get: fixture('15-bad-tool-args') }).get('x').catch(e => e)).code).toBe('invalid_argument')
  })

  it('sends a write again with the same key when the call itself failed', async () => {
    const keys: unknown[] = []
    let calls = 0
    const db = mcpDb(async (_tool, args) => {
      keys.push(args.idempotencyKey)
      if (calls++ === 0) throw new Error('socket hang up')
      return fixture('08-idem-2')
    }, async () => {})
    expect(await db.write([{ op: 'set', path: 'fix/idem', data: {} }], 'key-0123456789abcdef')).toEqual({ versions: [1] })
    expect(keys).toEqual(['key-0123456789abcdef', 'key-0123456789abcdef'])
  })

  it('does not send again what the database refused', async () => {
    let calls = 0
    const db = mcpDb(async () => { calls++; return fixture('06-write-wrong-version') }, async () => {})
    await expect(db.write([])).rejects.toThrow(DbError)
    expect(calls).toBe(1)
  })
})

describe('maps in the artifact db', () => {
  it('makes a map with its first revision, and refuses a second one by that name', async () => {
    const { db, store } = await made()
    expect((await store.get('orders')).revision).toBe(1)
    expect(db.docs.get(revPath('orders', 1))?.data).toMatchObject({ revision: 1, by: 'agent', terminal: 'T1' })
    expect(await store.list()).toMatchObject([{ name: 'orders', title: '주문', revision: 1, elements: 1, openThreads: 0 }])
    await expect(store.createDrawn('orders', { diagram: 'class', title: 'x', by: 'agent' })).rejects.toMatchObject({ code: 'exists' })
    await expect(store.createDrawn('Bad Name', { diagram: 'class', title: 'x', by: 'agent' })).rejects.toMatchObject({ code: 'bad_name' })
    await expect(store.get('none')).rejects.toBeInstanceOf(MapStoreError)
  })

  it('writes a revision for a change, none for a patch that changes nothing, and nothing for a bad one', async () => {
    const { db, store } = await made()
    const res = await store.update('orders', cls('Payment'), 'agent', '결제 추가', 1, 'T1')
    expect(res).toMatchObject({ ok: true, revision: 2 })
    expect(db.docs.get(revPath('orders', 2))?.data).toMatchObject({ revision: 2, note: '결제 추가' })
    expect(await store.update('orders', cls('Payment'), 'agent')).toMatchObject({ ok: true, revision: 2, changes: [] })
    const writes = db.writes
    const bad = await store.update('orders', { relations: [{ from: 'Order', to: 'Nope', kind: 'association' }] }, 'agent')
    expect(bad.ok).toBe(false)
    expect(db.writes).toBe(writes)
    expect((await store.update('orders', cls('Refund'), 'agent', undefined, 1)).notes[0]).toContain('최신 rev 2')
  })

  it('keeps every change when two terminals change one map at once', async () => {
    const { db, store: a } = await made()
    const b = new DbMapStore(db, async () => {})
    for (let i = 0; i < 5; i++) {
      const [x, y] = await Promise.all([a.update('orders', cls(`A${i}`), 'agent'), b.update('orders', cls(`B${i}`), 'agent')])
      expect(x.ok && y.ok).toBe(true)
    }
    const revs = [...db.docs].filter(([p]) => p.startsWith('maps/orders/revs/')).map(([, d]) => (d.data as CanvasRevision).revision).sort((p, q) => p - q)
    expect(revs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    // Both read the same head each round, so one of the two writes lost and went again.
    expect(db.refused).toBe(5)
    const ids = (await a.get('orders')).map.elements.map(e => e.id)
    for (let i = 0; i < 5; i++) expect(ids).toEqual(expect.arrayContaining([`A${i}`, `B${i}`]))
  })

  it('counts open threads on the head as comments come and go', async () => {
    const { db, store } = await made()
    const t = await store.addThreadItem('orders', { target: 'Order', who: 'person', text: '이거 왜 있어?' })
    expect(t.targetLabel).toBe('Order')
    await store.addThreadItem('orders', { threadId: t.id, target: '', who: 'agent', text: '주문을 담아.', terminal: 'T1' })
    expect((db.docs.get(headPath('orders'))?.data as HeadDoc).openThreads).toBe(1)
    const threads = await store.threads('orders')
    expect(threads).toHaveLength(1)
    expect(threads[0]!.items.map(i => i.who)).toEqual(['person', 'agent'])
  })

  it('refuses a map larger than one document holds, and writes nothing', async () => {
    const { db, store } = await made()
    const writes = db.writes
    const huge = await store.update('orders', { elements: [{ id: 'Big', kind: 'class', label: 'Big', note: 'x'.repeat(DOC_MAX) }] }, 'agent').catch(e => e)
    expect(huge).toMatchObject({ code: 'too_large' })
    expect(db.writes).toBe(writes)
  })
})
