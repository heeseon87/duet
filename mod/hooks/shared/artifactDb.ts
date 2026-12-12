// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/artifactDb.ts: run `npm run mod:shared` after changing it.
// An artifact's database, as the claude-artifacts MCP tools serve it: the port DbMapStore writes through,
// and the parser that turns the tools' text replies into documents.

/** `updatedAt`: when the database last wrote the document, in ms by its clock, where the reply says. */
export type DbDoc<T = unknown> = { id: string; data: T; version: number; updatedAt?: number }

/** One filter of a query: a top-level field compared with a value (a list for `in`). */
export type DbWhere = { field: string; op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in'; value: unknown }
export type DbOp = { op: 'set' | 'merge' | 'update' | 'delete'; path: string; data?: object; ifVersion?: number }

export interface Db {
  get<T>(path: string): Promise<DbDoc<T> | null>
  /** Every document of one collection (not of its subcollections), in the order asked for. */
  query<T>(collection: string, opts?: { orderBy?: string; limit?: number; where?: DbWhere[] }): Promise<DbDoc<T>[]>
  /** All ops or none. `key` makes a resent call return the first call's result instead of writing twice. */
  write(ops: DbOp[], key?: string): Promise<{ versions: number[] }>
  /** The user's id in this artifact's data: the `{id}` of `data/users/{id}`, which only that user reads and writes. */
  whoami(): Promise<string>
}

/**
 * `version_mismatch`: a document changed since the version the write named, or the write named none for a
 * document that exists. `index` is the op it names, `version` the document's version now.
 */
export class DbError extends Error {
  constructor(readonly code: string, message: string, readonly index?: number, readonly version?: number, readonly status?: number) {
    super(message)
    this.name = 'DbError'
  }
}

/** Errors worth sending again unchanged, with the same idempotency key. */
export function retryable(e: unknown): boolean {
  return !(e instanceof DbError) || ['unavailable', 'resource_exhausted', 'deadline_exceeded', 'internal'].includes(e.code)
}

// ------------------------------------------------------------------ MCP replies

export type McpReply = { content?: { type: string; text?: string }[]; isError?: boolean }
export type McpCall = (tool: string, args: Record<string, unknown>) => Promise<McpReply>

type Summary = { exists?: boolean; version?: number; updatedAt?: string; id?: string; nextCursor?: string; notice?: string; error?: { code: string; message: string; index?: number; version?: number; status?: number }; results?: { version: number }[] }

function texts(r: McpReply): string[] {
  return (r.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '')
}

/** The reply's first block is a JSON summary; an error reply is that summary with `error`. */
export function summaryOf(r: McpReply): Summary {
  const first = texts(r)[0] ?? ''
  let s: Summary
  try { s = JSON.parse(first) as Summary } catch { throw new DbError(r.isError ? 'tool_error' : 'bad_reply', first.slice(0, 300) || 'empty reply') }
  if (s.error) throw new DbError(s.error.code, s.error.message, s.error.index, s.error.version, s.error.status)
  if (r.isError) throw new DbError('tool_error', first.slice(0, 300))
  return s
}

/**
 * The documents block: one JSON object per line inside the tag the summary's notice names. Only the tag's first
 * opening and last closing are cut, so text inside a document that looks like a tag stays data.
 */
export function blockOf(r: McpReply, s: Summary): string {
  const tag = /tag named (untrusted-document-[0-9a-f]+)/.exec(s.notice ?? '')?.[1]
  if (!tag) return ''
  const open = `<${tag}>`, close = `</${tag}>`
  const block = texts(r).find(t => t.startsWith(open))
  if (block === undefined) throw new DbError('bad_reply', `no ${tag} block`)
  const end = block.lastIndexOf(close)
  if (end < 0) throw new DbError('bad_reply', `${tag} is not closed`)
  return block.slice(open.length, end).replace(/^\n/, '').replace(/\n$/, '')
}

function lines<T>(block: string): T[] {
  return block.split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T)
}

const RETRIES = 3

const msOf = (iso: string | undefined) => {
  const ms = iso === undefined ? NaN : Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * The claude-artifacts db tools as a Db; `call` reaches one artifact's tools with its slug already given.
 * `retries`: how often a call goes again after an error that is not about what it asked (a poll that keeps its own
 * pace wants none).
 */
export function mcpDb(call: McpCall, sleep: (ms: number) => Promise<void>, retries = RETRIES): Db {
  /** Sends a call again after errors that are not about what it asked; a write keeps its idempotency key. */
  async function send(tool: string, args: Record<string, unknown>): Promise<McpReply> {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await call(tool, args)
        summaryOf(r)
        return r
      } catch (e) {
        if (attempt >= retries || !retryable(e)) throw e
        await sleep(500 * 2 ** attempt)
      }
    }
  }

  const db: Db = {
    async get<T>(path: string) {
      let text = '', version = 0, updatedAt: number | undefined, cursor: string | undefined
      do {
        const r = await send('db_get', { path, ...(cursor ? { cursor } : {}) })
        const s = summaryOf(r)
        if (!s.exists) return null
        version = s.version ?? version
        updatedAt = msOf(s.updatedAt) ?? updatedAt
        text += blockOf(r, s)
        cursor = s.nextCursor || undefined
      } while (cursor)
      const id = path.slice(path.lastIndexOf('/') + 1)
      return { id, data: JSON.parse(text) as T, version, ...(updatedAt === undefined ? {} : { updatedAt }) }
    },

    async query<T>(collection: string, opts: { orderBy?: string; limit?: number; where?: DbWhere[] } = {}) {
      const out: DbDoc<T>[] = []
      let cursor: string | undefined
      do {
        const r = await send('db_query', { collection, limit: opts.limit ?? 1000, ...(opts.orderBy ? { orderBy: opts.orderBy } : {}), ...(opts.where?.length ? { where: opts.where } : {}), ...(cursor ? { cursor } : {}) })
        const s = summaryOf(r)
        for (const d of lines<Omit<DbDoc<T>, 'updatedAt'> & { updatedAt?: string; tooLarge?: boolean }>(blockOf(r, s))) {
          const updatedAt = msOf(d.updatedAt)
          if (!d.tooLarge) { out.push({ id: d.id, data: d.data, version: d.version, ...(updatedAt === undefined ? {} : { updatedAt }) }); continue }
          // A document too large for a query answer comes without data: read it alone.
          const whole = await db.get<T>(`${collection}/${d.id}`)
          if (whole) out.push(whole)
        }
        cursor = s.nextCursor || undefined
      } while (cursor)
      return out
    },

    async write(ops: DbOp[], key?: string) {
      const r = await send('db_write', { ops, ...(key ? { idempotencyKey: key } : {}) })
      return { versions: (summaryOf(r).results ?? []).map(x => x.version) }
    },

    async whoami() {
      const id = summaryOf(await send('db_whoami', {})).id
      if (typeof id !== 'string' || id === '') throw new DbError('bad_reply', 'db_whoami gave no id')
      return id
    },
  }
  return db
}
