// An artifact database in memory, with the write rules the real one showed: all ops or none, a write to a
// document that exists must name its version, and a resent idempotency key returns the first result.
import { DbError, type Db, type DbDoc, type DbOp, type DbWhere } from '../shared/artifactDb.ts'

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

function matches(data: object, w: DbWhere): boolean {
  const v = (data as Record<string, unknown>)[w.field]
  if (w.op === 'in') return Array.isArray(w.value) && w.value.includes(v)
  if (w.op === '==') return v === w.value
  if (w.op === '!=') return v !== w.value
  const [a, b] = [v as number, w.value as number]
  return w.op === '<' ? a < b : w.op === '<=' ? a <= b : w.op === '>' ? a > b : a >= b
}

export class MemDb implements Db {
  /** The user `whoami` names. */
  me = 'u_me'
  docs = new Map<string, { data: object; version: number; updatedAt: number }>()
  /** The database's clock, for `updatedAt`. */
  clock = () => Date.now()
  writes = 0
  /** Writes refused for a version mismatch. */
  refused = 0
  private keys = new Map<string, { versions: number[] }>()

  /** Every call yields once, so calls started together interleave in the order they began. */
  private tick() { return new Promise(r => setTimeout(r, 0)) }

  async get<T>(path: string): Promise<DbDoc<T> | null> {
    await this.tick()
    const d = this.docs.get(path)
    return d ? { id: path.slice(path.lastIndexOf('/') + 1), data: clone(d.data) as T, version: d.version, updatedAt: d.updatedAt } : null
  }

  async query<T>(collection: string, opts: { orderBy?: string; where?: DbWhere[] } = {}): Promise<DbDoc<T>[]> {
    await this.tick()
    const out = [...this.docs].filter(([p, d]) => parentOf(p) === collection && (opts.where ?? []).every(w => matches(d.data, w)))
      .map(([p, d]) => ({ id: p.slice(p.lastIndexOf('/') + 1), data: clone(d.data) as T, version: d.version, updatedAt: d.updatedAt }))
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
      this.docs.set(o.path, { data, version, updatedAt: this.clock() })
      return version
    })
    this.writes++
    const res = { versions }
    if (key) this.keys.set(key, res)
    return res
  }

  async whoami(): Promise<string> {
    await this.tick()
    return this.me
  }
}
