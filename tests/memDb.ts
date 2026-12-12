// An artifact database in memory, with the write rules the real one showed: all ops or none, a write to a
// document that exists must name its version, and a resent idempotency key returns the first result.
import { DbError, type Db, type DbDoc, type DbOp } from '../shared/artifactDb.ts'

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export class MemDb implements Db {
  docs = new Map<string, { data: object; version: number }>()
  writes = 0
  /** Writes refused for a version mismatch. */
  refused = 0
  private keys = new Map<string, { versions: number[] }>()

  /** Every call yields once, so calls started together interleave in the order they began. */
  private tick() { return new Promise(r => setTimeout(r, 0)) }

  async get<T>(path: string): Promise<DbDoc<T> | null> {
    await this.tick()
    const d = this.docs.get(path)
    return d ? { id: path.slice(path.lastIndexOf('/') + 1), data: clone(d.data) as T, version: d.version } : null
  }

  async query<T>(collection: string, opts: { orderBy?: string } = {}): Promise<DbDoc<T>[]> {
    await this.tick()
    const out = [...this.docs].filter(([p]) => parentOf(p) === collection)
      .map(([p, d]) => ({ id: p.slice(p.lastIndexOf('/') + 1), data: clone(d.data) as T, version: d.version }))
    if (opts.orderBy) {
      const desc = opts.orderBy.startsWith('-'), f = opts.orderBy.replace(/^-/, '')
      out.sort((a, b) => ((a.data as never)[f] > (b.data as never)[f] ? 1 : -1) * (desc ? -1 : 1))
    }
    return out
  }

  async write(ops: DbOp[], key?: string): Promise<{ versions: number[] }> {
    await this.tick()
    const seen = key ? this.keys.get(key) : undefined
    if (seen) return seen
    ops.forEach((o, index) => {
      const cur = this.docs.get(o.path)
      if ((cur && o.ifVersion === undefined) || (o.ifVersion !== undefined && o.ifVersion !== cur?.version)) this.refused++
      if (!cur && o.op === 'update') throw new DbError('not_found', 'no such document', index)
      if (cur && o.ifVersion === undefined) throw new DbError('version_mismatch', 'exists and the write carried no ifVersion', index, cur.version, 409)
      if (o.ifVersion !== undefined && o.ifVersion !== cur?.version) throw new DbError('version_mismatch', 'changed since that version', index, cur?.version, 409)
    })
    const versions = ops.map(o => {
      const cur = this.docs.get(o.path)
      if (o.op === 'delete') { this.docs.delete(o.path); return 0 }
      const data = o.op === 'set' ? clone(o.data ?? {}) : { ...(cur?.data ?? {}), ...clone(o.data ?? {}) }
      const version = (cur?.version ?? 0) + 1
      this.docs.set(o.path, { data, version })
      return version
    })
    this.writes++
    const res = { versions }
    if (key) this.keys.set(key, res)
    return res
  }
}
