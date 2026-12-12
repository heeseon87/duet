import { describe, expect, it } from 'vitest'
import { pageDbPort } from '../web/src/dbBackend.ts'

/** A page db in memory: no versions, last writer wins, as the artifact runtime gives it. */
function fakePageDb() {
  const docs = new Map<string, Record<string, unknown>>()
  const snap = (path: string) => ({ id: path.split('/').pop()!, exists: docs.has(path), data: () => docs.get(path), metadata: { fromCache: false } })
  const doc = (path: string) => ({
    get: async () => snap(path),
    set: async (d: Record<string, unknown>) => { docs.set(path, d) },
    update: async (d: Record<string, unknown>) => { docs.set(path, { ...docs.get(path), ...d }) },
    delete: async () => { docs.delete(path) },
  })
  const collection = (path: string) => {
    const q = { where: () => q, orderBy: () => q, limit: () => q, onSnapshot: () => () => undefined,
      get: async () => ({ docs: [...docs.keys()].filter(k => k.slice(0, k.lastIndexOf('/')) === path).map(snap), metadata: { fromCache: false } }) }
    return q
  }
  return { docs, db: { doc, collection } as never }
}

describe('the page db as the Db port', () => {
  it('writes the viewer\'s own mailbox, and refuses a versioned write anywhere else', async () => {
    const { docs, db } = fakePageDb()
    const port = pageDbPort(db, 'u_me')
    await port.write([{ op: 'set', path: 'data/users/u_me/presence', data: { at: 1 }, ifVersion: 0 }])
    expect(docs.get('data/users/u_me/presence')).toEqual({ at: 1 })
    await expect(port.write([{ op: 'set', path: 'maps/orders', data: {}, ifVersion: 3 }])).rejects.toThrow(/at a version/)
    expect(docs.has('maps/orders')).toBe(false)
    expect(await port.whoami()).toBe('u_me')
    expect(await port.get('data/users/u_me/presence')).toEqual({ id: 'presence', data: { at: 1 }, version: 0 })
  })
})
