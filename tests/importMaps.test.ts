import { describe, expect, it } from 'vitest'
import { importMaps, importText, workspaceSlug, type ImportFs } from '../shared/importMaps.ts'
import { DbMapStore, headPath } from '../shared/dbMapStore.ts'
import { sidesPath } from '../shared/mailbox.ts'
import { slugOf } from '../server/util.ts'
import { emptyMap, applyPatch } from '../shared/canvas.ts'
import { MemDb } from './memDb.ts'
import { DbError } from '../shared/artifactDb.ts'

const DIR = '/home/.duet/canvas/shop-1234567890'

function files(): Record<string, string> {
  const v1 = emptyMap('class', '주문')
  const v2 = applyPatch(v1, { elements: [{ id: 'Order', kind: 'class' }] }, 'agent').map
  const thread = (id: string, state: 'open' | 'resolved', side?: true) => ({ id, target: 'Order', targetLabel: 'Order', revision: 2, state, items: [{ id: `i-${id}`, who: 'person', text: '왜?', ts: 1 }], created: 1, ...(side ? { side } : {}) })
  return {
    [`${DIR}/orders.map.json`]: JSON.stringify({ revision: 2, map: v2, updated: 20, code: { root: '/shop', set: 1, source: { kind: 'branch', base: 'abc', compare: 'WORKTREE' } } }),
    [`${DIR}/orders.history.jsonl`]: [{ revision: 1, map: v1, by: 'agent', note: '새 지도', ts: 10 }, { revision: 2, map: v2, by: 'agent', ts: 20 }].map(r => JSON.stringify(r)).join('\n') + '\n',
    [`${DIR}/orders.threads.json`]: JSON.stringify([thread('t1', 'open'), thread('t2', 'resolved'), thread('t3', 'open', true)]),
    [`${DIR}/empty.map.json`]: JSON.stringify({ revision: 1, map: emptyMap('sequence', '빈 지도'), updated: 5 }),
    '/home/.duet/side/shop.json': JSON.stringify({ chats: [{ id: 's-1', turns: [{ id: 'a-1', question: '왜?', terminal: 'T', terminalLabel: 't', at: 1 }], created: 1 }] }),
  }
}

const fsOf = (f: Record<string, string>): ImportFs => ({
  list: async dir => Object.keys(f).filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)),
  read: async p => f[p],
})

describe('/duet import', () => {
  it('names the folder as the local server does', async () => {
    for (const p of ['/Users/heeseon/github/duet', '/tmp/a b/한글']) expect(await workspaceSlug(p)).toBe(slugOf(p))
  })

  it('moves every map with its revisions and threads, and the side chats', async () => {
    const db = new MemDb()
    const r = await importMaps({ fs: fsOf(files()), db, me: db.me, dir: DIR, sidesFile: '/home/.duet/side/shop.json', pause: async () => {} })
    expect(r).toMatchObject({ maps: ['empty', 'orders'], revs: 2, threads: 2, chats: 1, skipped: [] })
    const store = new DbMapStore(db, async () => {})
    expect(await store.get('orders')).toMatchObject({ revision: 2, code: { root: '/shop' } })
    expect((await store.list()).find(m => m.name === 'orders')).toMatchObject({ openThreads: 1, elements: 1 })
    expect((await store.threads('orders')).map(t => t.id)).toEqual(['t1', 't2'])
    expect((await db.query(sidesPath(db.me))).map(d => d.id)).toEqual(['s-1'])
    // The map takes changes as one made here does.
    expect(await store.update('orders', { elements: [{ id: 'Pay', kind: 'class' }] }, 'agent')).toMatchObject({ ok: true, revision: 3 })
    expect(importText(r, DIR)).toContain('지도 2개를 옮겼어')
  })

  it('leaves a map the artifact already has, and takes up a run that stopped before a head', async () => {
    const db = new MemDb()
    const f = files()
    await importMaps({ fs: fsOf(f), db, me: db.me, dir: DIR, sidesFile: '/none', pause: async () => {} })
    // A stop after the revisions: the head is gone, the revisions stay.
    await db.write([{ op: 'delete', path: headPath('orders'), ifVersion: (await db.get(headPath('orders')))!.version }])
    const again = await importMaps({ fs: fsOf(f), db, me: db.me, dir: DIR, sidesFile: '/none', pause: async () => {} })
    expect(again.maps).toEqual(['orders'])
    expect(again.revs).toBe(0)
    expect(again.skipped).toEqual([{ name: 'empty', why: '아티팩트에 이미 있어' }])
    expect((await new DbMapStore(db, async () => {}).get('orders')).revision).toBe(2)
  })

  it('dates a map file without `updated` by its last revision, and reports a broken side file', async () => {
    const db = new MemDb()
    const f = files()
    const cur = JSON.parse(f[`${DIR}/orders.map.json`]!)
    delete cur.updated
    f[`${DIR}/orders.map.json`] = JSON.stringify(cur)
    f['/home/.duet/side/shop.json'] = '{ not json'
    const r = await importMaps({ fs: fsOf(f), db, me: db.me, dir: DIR, sidesFile: '/home/.duet/side/shop.json', pause: async () => {} })
    expect(r.maps).toEqual(['empty', 'orders'])
    expect((await new DbMapStore(db, async () => {}).list()).find(m => m.name === 'orders')?.updated).toBe(20)
    expect(r.skipped.map(s => s.name)).toEqual(['사이드 채팅'])
  })

  it('stops at the rate limit, and a rerun moves the rest', async () => {
    const db = new MemDb()
    const write = db.write.bind(db)
    let calls = 0
    db.write = async ops => { if (++calls === 3) throw new DbError('resource_exhausted', 'slow down'); return write(ops) }
    const r = await importMaps({ fs: fsOf(files()), db, me: db.me, dir: DIR, sidesFile: '/none', pause: async () => {} })
    expect(r.stopped).toBe(true)
    expect(importText(r, DIR)).toContain('다시 하면 이어서')
    const again = await importMaps({ fs: fsOf(files()), db, me: db.me, dir: DIR, sidesFile: '/none', pause: async () => {} })
    expect([...r.maps, ...again.maps].sort()).toEqual(['empty', 'orders'])
  })

  it('leaves out a revision too large for one document', async () => {
    const db = new MemDb()
    const f = files()
    const big = { revision: 3, map: { ...emptyMap('class', 'x'), context: 'x'.repeat(260 * 1024) }, by: 'agent', ts: 30 }
    f[`${DIR}/orders.history.jsonl`] += JSON.stringify(big) + '\n'
    const r = await importMaps({ fs: fsOf(f), db, me: db.me, dir: DIR, sidesFile: '/none', pause: async () => {} })
    expect(r.cutRevs).toBe(1)
    expect(r.maps).toContain('orders')
  })
})
