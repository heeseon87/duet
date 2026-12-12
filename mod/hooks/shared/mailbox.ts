// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/mailbox.ts: run `npm run mod:shared` after changing it.
// The person's private mailbox in the repository's Duet artifact: what Duet's page sends to one terminal (a prompt,
// a side question) waits there until that terminal's mod takes it, and the mod writes back how it went.
// `data/users/{id}` is the user's own: no one else, the artifact's owner included, reads or writes it, so a prompt
// that a Bash-running terminal will run can come only from the person who runs that terminal.
// The terminals list, by contrast, is shared (`terminals/{session}`): it is what the page shows, never read back here.
import { DbError, type Db, type DbDoc, type DbWhere } from './artifactDb'
import type { CanvasPatch } from './canvas'
import type { DiffSource } from './protocol'
import type { MapStore } from './mapStore'
import { commentPrompt } from './prompt'
import type { SideChat } from './side'

/**
 * queued: sent, no terminal took it. taken: a terminal took it (a prompt runs once the session is idle).
 * working: its turn runs. done: answered, or ended with no answer. lost: no terminal ran it (too old, or refused).
 */
export type MailState = 'queued' | 'taken' | 'working' | 'done' | 'lost'

/** The thread a prompt came from: its answer goes there, after the person's item that carries the mail's id. */
export type MailOrigin = { map: string; threadId: string }

/**
 * A comment on a map, sent from the page. `prompt`: what the terminal reads instead of the person's words (a side chat
 * taken to the main conversation keeps its question on the thread and sends its whole Q&A).: the page writes nothing under `maps` (its db has no versions to guard a
 * write with), so the mod that takes the mail files the person's item on the thread, then reads the prompt from it.
 */
export type MailComment = { map: string; target: string; threadId?: string; prompt?: string }

/**
 * A change to a map the page asks for: the page's db has no document versions, so the page writes nothing under
 * `maps` and the mod makes the change with a version-checked write. `expected` (restore): the revision the person saw.
 */
export type MapOp =
  | { op: 'patch'; map: string; patch: CanvasPatch; note?: string; baseRevision?: number }
  | { op: 'choose'; map: string; decision: string; option: string | null; rationale?: string; notify?: boolean }
  | { op: 'decided'; map: string; decisions: string[] }
  | { op: 'restore'; map: string; revision: number; expected?: number }
  | { op: 'thread'; map: string; threadId: string; state: 'open' | 'resolved' }
  | { op: 'git'; root: string; read: GitRead }
  | { op: 'create'; map: string; diagram: 'class' | 'sequence'; title: string; context?: string; source?: DiffSource }
  | { op: 'remove'; map: string }
  | { op: 'code'; map: string; root?: string; source?: DiffSource | null; here?: boolean; guess?: boolean }

/**
 * A read of a repository the page asks a terminal for (`op: 'git'`), as the server's `/api/git/*` routes answer it:
 * the terminal's tree, which no snapshot holds. `upload`: upload the maps' code now, as at a turn's end.
 */
export type GitRead =
  | { read: 'info' }
  | { read: 'files' }
  | { read: 'log'; ref?: string; limit?: number }
  | { read: 'grep'; q: string }
  | { read: 'prs' }
  | { read: 'pr'; number?: number }
  | { read: 'file'; ref: string; path: string }
  | { read: 'upload' }

/**
 * What a change did, kept small (never the map): its revision, why it did not validate, the prompt it sent. A read's
 * answer is `value`, cut to fit one document (`cut`).
 */
export type OpResult = { revision?: number; errors?: string[]; notes?: string[]; sent?: string[]; promptId?: string; value?: unknown; cut?: boolean }

/** A change the mod has not taken in this long is not made: the page has told the person it failed by then. */
export const OP_TTL_MS = 20_000

/**
 * One mail. `to` is the terminal's session id. A prompt's `text` is the whole prompt, composed by the sender;
 * an ask's is the side question, which a fork of the conversation answers at once.
 */
export type Mail = {
  kind: 'prompt' | 'ask' | 'op'
  to: string
  text: string
  state: MailState
  sentAt: number
  origin?: MailOrigin
  /** A comment: `text` is the person's words, which the mod files on the thread before it runs the prompt. */
  comment?: MailComment
  /** An op: the change the mod makes as it sees it, whatever the terminal is doing; `result` is what it did. */
  op?: MapOp
  result?: OpResult
  answer?: string
  /** Why an ask got no answer, or why a mail was lost. */
  reason?: string
  status?: number
  doneAt?: number
  /** When a busy terminal last vouched for this mail (`vouch`). */
  vouchedAt?: number
}

export function newMailId(at = Date.now()): string {
  return `m-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** What `terminals/{session}` shows of a terminal: written on a change, and as a heartbeat. */
export type TerminalDoc = { label: string; cwd: string; pin?: string; isWorking: boolean; seenAt: number; owner: string; ops?: boolean }

/** A terminal is live while its heartbeat (every BEAT_MS) is this recent. */
export const LIVE_MS = 75_000

/**
 * The terminals the page may send to: live, and run by the viewer (their mod reads only its runner's mailbox, so
 * mail to another person's terminal would wait for nothing).
 */
export function liveTerminals(docs: { id: string; data: Partial<TerminalDoc> }[], me: string, now: number): (TerminalDoc & { id: string })[] {
  return docs
    .filter(d => d.data.owner === me && typeof d.data.seenAt === 'number' && now - d.data.seenAt < LIVE_MS)
    .map(d => ({ ...(d.data as TerminalDoc), id: d.id }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

/**
 * A mail no live terminal has vouched for in this long is lost, not run: mail outlives its terminal, and `/resume`
 * keeps the session id. A terminal busy with another prompt vouches for what waits behind it every VOUCH_MS, so a
 * long turn does not lose the queue; a side question taken this long ago and still not answered is lost too.
 */
export const MAIL_TTL_MS = 120_000
export const VOUCH_MS = 45_000
/** The page writes presence while it is open: one this recent means someone looks now. */
export const PRESENCE_MS = 30_000
export const PRESENT_MS = 45_000
/** The mod's pace: fast while the person's page is open, slow otherwise; `slowdown` doubles after a rate limit. */
export const FAST_MS = 2_000
export const SLOW_MS = 10_000
export const MAX_MS = 60_000
/** The terminal's heartbeat in `terminals/{session}`. */
export const BEAT_MS = 30_000
/** An answer on a thread is cut to this, as the server cut it. */
export const REPLY_MAX = 1500

export const mailPath = (me: string) => `data/users/${me}/lists/mail`
export const presencePath = (me: string) => `data/users/${me}/presence`
/** The person's side chats, which only their page writes; a decision told to Claude carries their digest. */
export const sidesPath = (me: string) => `data/users/${me}/lists/sides`
export const terminalPath = (session: string) => `terminals/${session}`

const FINAL: MailState[] = ['done', 'lost']

/** How long the mod waits before its next look at the mailbox. */
export function pollEvery(presenceAt: number | undefined, now: number, slowdown = 1): number {
  const base = presenceAt !== undefined && now - presenceAt < PRESENT_MS ? FAST_MS : SLOW_MS
  return Math.min(MAX_MS, base * slowdown)
}

/** A mail too old to run: by the database's clock where it says, else by the sender's. */
export function isStale(d: DbDoc<Mail>, now: number): boolean {
  return now - (d.updatedAt ?? d.data.sentAt) > MAIL_TTL_MS
}

/** What a terminal does with one mail of its inbox, given whether it holds a prompt already. */
export type MailAction = 'expire' | 'answer' | 'apply' | 'run' | 'resume' | 'wait' | 'vouch' | 'skip'

export function actionOf(d: DbDoc<Mail>, now: number, isHolding: boolean): MailAction {
  const m = d.data
  if (typeof m.text !== 'string' || (m.kind !== 'prompt' && m.kind !== 'ask' && m.kind !== 'op')) return 'skip'
  // A change is made at sight, a prompt held or not; one taken and left unfinished (the mod stopped) is not made later.
  if (m.kind === 'op') {
    if (now - (d.updatedAt ?? m.sentAt) > OP_TTL_MS) return 'expire'
    return m.state === 'queued' && m.op ? 'apply' : 'skip'
  }
  if ((m.state === 'queued' || (m.kind === 'ask' && m.state === 'taken')) && isStale(d, now)) return 'expire'
  if (m.kind === 'ask') return m.state === 'queued' ? 'answer' : 'skip'
  if (m.state === 'queued') return !isHolding ? 'run' : now - (d.updatedAt ?? m.sentAt) > VOUCH_MS ? 'vouch' : 'wait'
  // Taken or working (the inbox holds nothing final), and this module holds nothing: it was reloaded, or the session went on after /clear.
  return !isHolding ? 'resume' : 'skip'
}

/**
 * What one look does with the inbox, oldest first. Whether this terminal holds a prompt is decided once, at the start
 * of the look, and a prompt run or resumed in it counts as held for the mail after it: so at most one prompt goes in per
 * look, and it is the oldest. Deciding per mail instead let a turn that ended halfway through a look run a later prompt
 * while an earlier one was only vouched for. `released`: prompts this module let go of, not to be resumed.
 */
export function planInbox(docs: DbDoc<Mail>[], now: number, isHolding: boolean, released: ReadonlySet<string> = new Set()): { d: DbDoc<Mail>; action: MailAction }[] {
  let holding = isHolding
  return docs.map(d => {
    const action = actionOf(d, now, holding)
    if (action === 'run' || (action === 'resume' && !released.has(d.id))) holding = true
    return { d, action: action === 'resume' && released.has(d.id) ? 'skip' : action }
  })
}

/**
 * A write's idempotency key: new for each call, so the db's own resends of that call (mcpDb's retries) return its
 * first result, while another terminal's take of the same version is still refused.
 */
const keyOf = (why: string, id: string) => `${why}-${id.slice(0, 80)}-${Math.random().toString(36).slice(2, 12)}`

const isMismatch = (e: unknown) => e instanceof DbError && e.code === 'version_mismatch'

export class Mailbox {
  constructor(private db: Db, readonly me: string, private now: () => number = Date.now) {}

  /**
   * Sends one mail; resolves to its id. A prompt from a thread names its id first (`newMailId`), since the person's
   * thread item carries it as `messageId` and must be written before the mail.
   */
  async post(m: { kind: Mail['kind']; to: string; text: string; origin?: MailOrigin; comment?: MailComment; op?: MapOp; id?: string }): Promise<string> {
    const at = this.now()
    const id = m.id ?? newMailId(at)
    const mail: Mail = { kind: m.kind, to: m.to, text: m.text, state: 'queued', sentAt: at, ...(m.origin ? { origin: m.origin } : {}), ...(m.comment ? { comment: m.comment } : {}), ...(m.op ? { op: m.op } : {}) }
    await this.db.write([{ op: 'set', path: `${mailPath(this.me)}/${id}`, data: mail }])
    return id
  }

  /** The mail for one terminal that is not final, oldest first. */
  async inbox(to: string): Promise<DbDoc<Mail>[]> {
    const where: DbWhere[] = [{ field: 'to', op: '==', value: to }, { field: 'state', op: 'in', value: ['queued', 'taken', 'working'] }]
    const docs = await this.db.query<Mail>(mailPath(this.me), { where })
    return docs.sort((a, b) => a.data.sentAt - b.data.sentAt)
  }

  /**
   * Takes a queued mail at the version read: false when another terminal, or another tick, took it first. The key
   * makes a resend after a lost reply give the first answer, not a mismatch with itself.
   */
  async take(d: DbDoc<Mail>): Promise<boolean> {
    return this.change(d, { state: 'taken' }, 'take')
  }

  /** A terminal busy with another prompt says this one still has a terminal to run it (it moves `updatedAt`). */
  async vouch(d: DbDoc<Mail>): Promise<boolean> {
    return this.change(d, { vouchedAt: this.now() }, 'vouch')
  }

  private async change(d: DbDoc<Mail>, data: object, why: string): Promise<boolean> {
    try {
      await this.db.write([{ op: 'update', path: `${mailPath(this.me)}/${d.id}`, ifVersion: d.version, data }], keyOf(why, d.id))
      return true
    } catch (e) {
      if (isMismatch(e)) return false
      throw e
    }
  }

  /** Moves a mail on; a final mail stays as it is. Resolves to the mail as it was, or undefined when gone or final. */
  /** Adds to a mail at the version read, keeping its state: the mail as it now is, or undefined when it changed since. */
  async note(d: DbDoc<Mail>, data: Partial<Pick<Mail, 'origin'>>): Promise<DbDoc<Mail> | undefined> {
    try {
      const { versions } = await this.db.write([{ op: 'update', path: `${mailPath(this.me)}/${d.id}`, ifVersion: d.version, data }], keyOf('note', d.id))
      return { ...d, version: versions[0] ?? d.version + 1, data: { ...d.data, ...data } }
    } catch (e) {
      if (isMismatch(e)) return undefined
      throw e
    }
  }

  async mark(id: string, change: Partial<Omit<Mail, 'kind' | 'to' | 'text' | 'sentAt'>> & { state: MailState }): Promise<Mail | undefined> {
    const path = `${mailPath(this.me)}/${id}`
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = await this.db.get<Mail>(path)
      if (!cur || FINAL.includes(cur.data.state)) return undefined
      const data = FINAL.includes(change.state) ? { ...change, doneAt: this.now() } : change
      try {
        await this.db.write([{ op: 'update', path, ifVersion: cur.version, data }], keyOf('mark', id))
        return cur.data
      } catch (e) {
        if (!isMismatch(e)) throw e
      }
    }
    throw new DbError('conflict', `mail ${id} kept changing`)
  }

  /** The person's side chats. */
  async sideChats(): Promise<SideChat[]> {
    return (await this.db.query<SideChat>(sidesPath(this.me))).map(d => d.data)
  }

  /** When the person's page last said it is open: by the database's clock (the page may run on another machine). */
  async presenceAt(): Promise<number | undefined> {
    const d = await this.db.get<{ at?: unknown }>(presencePath(this.me))
    if (!d) return undefined
    return d.updatedAt ?? (typeof d.data.at === 'number' ? d.data.at : undefined)
  }

  /** The page says it is open (every PRESENCE_MS while it is). */
  async touch(): Promise<void> {
    const cur = await this.db.get(presencePath(this.me))
    await this.db.write([{ op: 'set', path: presencePath(this.me), data: { at: this.now() }, ...(cur ? { ifVersion: cur.version } : {}) }])
  }
}

/** Writes `terminals/{session}`; `known` is the version this terminal last wrote, read again when another write moved it. */
export async function writeTerminal(db: Db, session: string, doc: TerminalDoc | null, known?: number): Promise<number | undefined> {
  const path = terminalPath(session)
  for (let attempt = 0; attempt < 2; attempt++) {
    const version = attempt === 0 && known !== undefined ? known : (await db.get(path))?.version
    if (doc === null && version === undefined) return undefined
    try {
      const op = doc === null ? { op: 'delete' as const, path } : { op: 'set' as const, path, data: doc }
      const { versions } = await db.write([{ ...op, ...(version === undefined ? {} : { ifVersion: version }) }])
      return doc === null ? undefined : versions[0]
    } catch (e) {
      if (!isMismatch(e)) throw e
    }
  }
  return undefined
}

/**
 * A comment mail made ready to run: the person's item filed on its thread (a new thread when it names none), and the
 * prompt the terminal reads. The thread becomes the mail's origin, where the answer goes. Filing again finds the item
 * already there, so a mod that stopped between filing and noting the origin does not file it twice.
 */
export async function fileComment(store: MapStore, c: MailComment, mailId: string, text: string, terminal: string): Promise<{ prompt: string; origin: MailOrigin }> {
  const filed = (await store.threads(c.map)).find(t => t.items.some(i => i.messageId === mailId))
  const thread = filed ?? await store.addThreadItem(c.map, { threadId: c.threadId, target: c.target, who: 'person', text, terminal, messageId: mailId })
  const head = await store.get(c.map)
  const prompt = commentPrompt({ title: head.map.title, name: c.map, revision: head.revision, target: c.target, targetLabel: thread.targetLabel, threadId: thread.id, text: c.prompt ?? text })
  return { prompt, origin: { map: c.map, threadId: thread.id } }
}

/**
 * A prompt's answer on the thread it came from, unless the agent answered there itself during the turn
 * (`duet_map_reply`). The same rule as the server's `replyOnCanvas`, without its search of every map.
 */
export async function replyOnThread(store: MapStore, origin: MailOrigin, mailId: string, answer: string, terminal: string): Promise<boolean> {
  const thread = (await store.threads(origin.map)).find(t => t.id === origin.threadId)
  if (!thread) return false
  const asked = thread.items.findIndex(i => i.messageId === mailId)
  if (asked >= 0 && thread.items.slice(asked + 1).some(i => i.who === 'agent')) return false
  const text = answer.length > REPLY_MAX ? `${answer.slice(0, REPLY_MAX)}…` : answer
  await store.addThreadItem(origin.map, { threadId: thread.id, target: thread.target, who: 'agent', text, terminal })
  return true
}
