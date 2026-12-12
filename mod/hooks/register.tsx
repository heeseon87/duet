import type { EngineInterface, HttpResponse, Register, Timer } from 'claude-code'

import { argsOf, artifactFor, duetHomeOf, followsSpawn, heardPin, heldEnds, heldPrune, heldQuiet, heldSpawned, heldStarts, labelOf, linkOf, newMapOf, noRepo, notConnected, pinNote, runDuet, saidOf, statusText, unreachable, unreachableForPerson, waitingOf } from './duet'
import type { ArtifactTarget, Held, Link, Maps, MapSummary, Waiting } from './duet'
import { TOOLS } from './tools'
import { artifactDb, artifactMailbox, artifactStore } from './artifactStore'
import { importMaps, importText, workspaceSlug } from './shared/importMaps'
import { startPage } from './page'
import { snapshotGit, uploadCode, type Uploader } from './snapshots'
import { applyOp } from './shared/mapOps'
import type { ReadEnv } from './shared/terminalReads'
import { runCanvasTool, type CanvasToolName } from './shared/canvasRun'
import type { DbMapStore } from './shared/dbMapStore'
import { gitToolEnv } from './shared/gitToolEnv'
import { DbError, type Db, type DbDoc } from './shared/artifactDb'
import { BEAT_MS, fileComment, planInbox, pollEvery, replyOnThread, SLOW_MS, writeTerminal, type Mail, type MailAction, type Mailbox } from './shared/mailbox'

/** How long the server holds a poll open: under the 30 s one `$.http.fetch` may take. */
const WAIT_MS = 20_000
/** After Duet did not answer, or knew no workspace here, the next try waits this long. */
const RETRY_MS = 5_000
/** How long an ask goes unheard by Duet: the auto mode's classifier settles most asks sooner (1 to 2.5 s), and no person sees those. */
const ASK_MS = 3_000

type Outgoing = { id: string; text: string; state: 'queued' | 'delivered' | 'working' }

/**
 * The module's state; a reload starts it over, and the server tells the new module what it holds.
 * `held` is the one message this terminal has from Duet: submitted, it runs once the session is idle, and holds on
 * through the hand-back turns of the background agents it starts. `quietAt`: when the last turn, a main or an agent's, ended.
 * `isOn`: the person connected this terminal with `/duet`; until then it neither polls nor shows a status line.
 * `pin` is the map `/duet` pinned in this terminal; `told` is the pin this session's model last heard of.
 */
const st = {
  /** The maps' code uploads to the artifact (snapshots.ts), and the last failure told, so a repeat is not told again. */
  uploader: { isRunning: false, isWanted: false } as Uploader,
  uploadNote: '',
  session: '',
  label: '',
  cwd: '',
  duetHome: '',
  envToken: undefined as string | undefined,
  server: undefined as { base: string; token: string } | undefined,
  workspace: undefined as string | undefined,
  isOn: false,
  /** The repository's Duet artifact was looked for (and made, and its page uploaded) in this session. */
  hasPage: false,
  hasTerminal: false,
  hasTools: false,
  isRegistered: false,
  link: { kind: 'off' } as Link,
  shown: '',
  touched: undefined as { name: string; at: number } | undefined,
  maps: undefined as MapSummary[] | undefined,
  pin: undefined as string | undefined,
  told: undefined as { session: string; pin: string | undefined } | undefined,
  held: undefined as Held | undefined,
  lastTurn: '',
  isTurnRunning: false,
  /** The main agent's last words, and the tool calls waiting on the person by `tool_use_id` (`isShown` once Duet heard). */
  said: undefined as string | undefined,
  waits: new Map<string, { waiting: Waiting; isShown: boolean }>(),
  quietAt: 0,
  isPruning: false,
  isPolling: false,
  retryAt: 0,
  timer: undefined as Timer | undefined,
  /**
   * The person's mailbox in the artifact this folder is bound to: then the terminal polls it and never the Duet
   * server. `isMailing`: its last look worked (the status line is on). `released`: prompts this module let go of,
   * whose final state may not have landed when the next look reads them.
   */
  mail: undefined as { slug: string; box: Mailbox; poll: Mailbox; db: Db } | undefined,
  isMailing: false,
  mailAt: 0,
  slowdown: 1,
  presence: { at: undefined as number | undefined, readAt: 0 },
  mapsAt: 0,
  beat: { at: 0, version: undefined as number | undefined, sent: '' },
  released: new Set<string>(),
}

function call($: EngineInterface, method: string, path: string, payload?: unknown): Promise<HttpResponse> {
  const server = st.server
  if (!server) return Promise.reject(new Error('no server'))
  return $.http.fetch(`${server.base}${path}`, {
    method,
    headers: { 'x-duet-token': server.token, 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
}

/**
 * The terminal draws the line dim at the end of the prompt hint (`ui.status` would draw it as a ⚠ notice);
 * a session with no terminal (the SDK, -p) has no hint, and keeps the status line.
 */
function draw($: EngineInterface) {
  if (st.hasTerminal) $.ui.invalidate('ui.render')
  else $.ui.status(st.shown === '' ? undefined : st.shown)
}

function show($: EngineInterface, link: Link) {
  st.link = link
  // A poll still in flight when `/duet off` ran answers after it: the line stays cleared.
  if (!st.isOn) return
  const text = statusText(link)
  if (text === st.shown) return
  st.shown = text
  draw($)
}

/** The workspace's maps where its tools keep them: the artifact the folder is bound to, else the Duet server. */
async function mapsNow($: EngineInterface): Promise<{ maps: MapSummary[]; isArtifact: boolean } | undefined> {
  const target = await artifactTarget($)
  if (target) return { maps: await storeOf($, target.slug).list(), isArtifact: true }
  if (!st.workspace) return undefined
  const res = await call($, 'GET', `/api/canvas?ws=${encodeURIComponent(st.workspace)}`)
  return res.ok ? { maps: JSON.parse(res.text) as MapSummary[], isArtifact: false } : undefined
}

async function refreshStatus($: EngineInterface) {
  const now = await mapsNow($)
  if (!now) return
  const { maps } = now
  st.maps = maps
  // A map deleted since it was pinned takes the pin with it.
  if (st.pin !== undefined && !maps.some(m => m.name === st.pin)) await setPin($, undefined)
  // An artifact's maps show while this terminal reaches its mailbox (or, unbound before, a Duet server).
  if (!now.isArtifact || st.isRegistered || st.isMailing) show($, linkOf(maps, st.touched, st.pin))
  await tellPin($)
}

/** `asks`: this mod answers side questions (`answerAsk`); Duet sends none to a terminal that does not say so. */
const terminalBody = () => ({ id: st.session, workspace: st.workspace, cwd: st.cwd, label: st.label, map: st.pin, isWorking: st.isTurnRunning, asks: true })

/** Reports reach Duet in the order made: a wait cleared must not land before the wait it clears, nor after the turn's end. */
let reporting: Promise<unknown> = Promise.resolve()

/** Each main turn's start and end, the person's own too: Duet's rail shows whether this terminal works. */
function reportTurn($: EngineInterface, turnId: string, edge: 'start' | 'end') {
  if (!st.isRegistered) return
  const path = `/api/terminals/${st.session}/turns`
  reporting = reporting.then(() => call($, 'POST', path, { turnId, edge })).catch(() => undefined)
}

/** What this terminal does, for Duet's rail: its last words, and the oldest call Duet heard waits on the person. */
function reportActivity($: EngineInterface) {
  if (!st.isRegistered) return
  const waiting = [...st.waits.values()].find(w => w.isShown)?.waiting
  const path = `/api/terminals/${st.session}/activity`
  const body = { said: st.said, waiting }
  reporting = reporting.then(() => call($, 'POST', path, body)).catch(() => undefined)
}

/** A tool call waits on the person; after `afterMs`, if it still does, Duet hears of it. */
function waitOn($: EngineInterface, id: string, waiting: Waiting, afterMs: number) {
  st.waits.set(id, { waiting, isShown: false })
  void $.clock.sleep(afterMs).then(() => {
    const w = st.waits.get(id)
    if (!w || w.isShown) return
    w.isShown = true
    reportActivity($)
  })
}

/** The call no longer waits on the person: answered, refused, running or done. */
function settle($: EngineInterface, id: string) {
  const w = st.waits.get(id)
  if (!w) return
  st.waits.delete(id)
  if (w.isShown) reportActivity($)
}

/** Pins a map, or none: for this terminal and in Duet's terminal list. A new session starts with none. */
async function setPin($: EngineInterface, pin: string | undefined) {
  if (pin === st.pin) return
  st.pin = pin
  if (st.link.kind === 'on' && st.maps) show($, linkOf(st.maps, st.touched, st.pin))
  if (st.isRegistered) await call($, 'POST', '/api/terminals', terminalBody()).catch(() => undefined)
}

/** A session that has not heard of the pin as it stands (it started pinned, a /clear, a deleted map) is told, without a turn. */
async function tellPin($: EngineInterface) {
  const said = st.told?.session === st.session ? st.told.pin : undefined
  if (said === st.pin) return
  st.told = { session: st.session, pin: st.pin }
  const text = pinNote(st.pin, st.maps ?? [], said)
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
}

/** A /clear, /resume or /branch goes on under a new session id with no session.start: follow it. */
async function followSession($: EngineInterface) {
  const id = await $.session.id().catch(() => '')
  if (id === '' || id === st.session) return
  st.session = id
  st.label = labelOf(st.cwd, id)
  st.isRegistered = false
  st.said = undefined
  st.waits.clear()
  st.beat = { at: 0, version: undefined, sent: '' }
}

/** Finds the server (its port and token), the workspace this folder belongs to, and registers this terminal. */
async function connect($: EngineInterface): Promise<boolean> {
  await followSession($)
  if (st.isRegistered) return true
  try {
    const { port } = JSON.parse(await $.fs.read(`${st.duetHome}/server.json`)) as { port: number }
    const token = st.envToken || (await $.fs.read(`${st.duetHome}/token`)).trim()
    st.server = { base: `http://127.0.0.1:${port}`, token }
    // A server older than this route answers 404: to this terminal it is as good as off until `duet` restarts it.
    const found = await call($, 'GET', `/api/workspaces/for?path=${encodeURIComponent(st.cwd)}`)
    if (!found.ok) throw new Error(`workspaces/for ${found.status}`)
    const { workspace } = JSON.parse(found.text) as { workspace: string | null }
    if (!workspace) {
      st.workspace = undefined
      show($, { kind: 'no-workspace' })
      st.retryAt = Date.now() + RETRY_MS * 2
      return false
    }
    st.workspace = workspace
    // The list first: a pinned map that is gone is not announced.
    await refreshStatus($)
    const res = await call($, 'POST', '/api/terminals', terminalBody())
    if (!res.ok) throw new Error(`register ${res.status}`)
    const { holding } = JSON.parse(res.text) as { holding?: Outgoing }
    if (holding && st.held?.id !== holding.id) st.held = { id: holding.id, text: holding.text, isWorking: holding.state === 'working' }
    st.isRegistered = true
    st.retryAt = 0
    // A server started anew knows nothing of what this terminal did before it.
    if (st.said !== undefined || st.waits.size) reportActivity($)
    return true
  } catch {
    st.server = undefined
    show($, { kind: 'off' })
    st.retryAt = Date.now() + RETRY_MS
    return false
  }
}

/** `/duet` connects this terminal: the map tools appear, and the poll starts. */
async function turnOn($: EngineInterface) {
  if (st.isOn) return
  st.isOn = true
  st.retryAt = 0
  st.hasTerminal = (await $.session.surfaces()).includes('terminal')
  if (!st.hasTools) {
    for (const t of TOOLS) await $.tool.register(t.spec)
    st.hasTools = true
  }
  st.timer?.cancel()
  st.timer = $.clock.every(1_000, () => void pump($))
  if (!st.hasPage) {
    st.hasPage = true
    await openPage($)
  }
}

/** A dim line in the transcript for the person; the model does not read it. */
async function notice($: EngineInterface, text: string) {
  $.ui.log(text)
}

/** The repository's Duet artifact: waited for when it is made (the map tools need it bound), its upload not. */
async function openPage($: EngineInterface) {
  try {
    const page = await startPage($, st.cwd, st.duetHome)
    if (page.kind === 'skipped') return
    if (page.isNew) await notice($, 'Duet 아티팩트를 만들고 이 저장소를 묶었어. 지도는 이제 이 아티팩트에 남아. 화면은 1~2분 동안 올리는 중이야.')
    if (page.warning) await notice($, page.warning)
    page.upload?.then(
      url => { if (url) void notice($, `Duet 화면을 올렸어: ${url}`) },
      (e: unknown) => void notice($, `Duet 화면을 올리지 못했어: ${e instanceof Error ? e.message : String(e)}`),
    )
  } catch (e) {
    await notice($, `Duet 아티팩트를 만들지 못했어. 지도는 지금처럼 Duet 서버로 가: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** `/duet off` lets go: Duet forgets the terminal, the poll stops and the status line clears. The tools stay, and refuse. */
async function turnOff($: EngineInterface) {
  if (!st.isOn) return
  st.isOn = false
  st.timer?.cancel()
  st.timer = undefined
  if (st.isRegistered) await call($, 'DELETE', `/api/terminals/${st.session}`).catch(() => undefined)
  if (st.mail) await writeTerminal(st.mail.db, st.session, null, st.beat.version).catch(() => undefined)
  leaveMail()
  st.isRegistered = false
  st.server = undefined
  st.workspace = undefined
  st.maps = undefined
  st.link = { kind: 'off' }
  st.shown = ''
  st.waits.clear()
  draw($)
}

/** An agent of the held message that ended without an end this mod heard lets go of it; the hand-back turn still gets QUIET_MS. */
async function pruneAgents($: EngineInterface) {
  if (!st.held?.running?.length || st.isPruning) return
  st.isPruning = true
  try {
    const agents = await $.agent.list()
    const pruned = heldPrune(st.held, agents)
    if (pruned !== st.held) {
      st.held = pruned
      st.quietAt = Date.now()
    }
  } catch {
    // The next tick asks again.
  } finally {
    st.isPruning = false
  }
}

/** Long-polls the server: the poll is the heartbeat, the inbox and the wake-up when a map changes. */
async function pump($: EngineInterface) {
  // Before the poll's guard: a poll is held open for up to WAIT_MS.
  const held = st.held
  const quiet = held && !st.isTurnRunning ? heldQuiet(held, Date.now() - st.quietAt) : undefined
  if (held && quiet) void letGo($, held.id, quiet.answer)
  void pruneAgents($)
  if (!st.isOn || st.isPolling) return
  // A folder bound to an artifact talks to its mailbox only; one unbound since goes back to the Duet server.
  const target = await artifactTarget($)
  if (target) return pumpMail($, target)
  if (st.mail) leaveMail()
  if (Date.now() < st.retryAt) return
  st.isPolling = true
  try {
    if (!(await connect($))) return
    const res = await call($, 'GET', `/api/terminals/${st.session}/poll?wait=${WAIT_MS}`)
    // The server restarted and forgot this terminal.
    if (res.status === 404) { st.isRegistered = false; return }
    if (!res.ok) throw new Error(`poll ${res.status}`)
    const poll = JSON.parse(res.text) as { message?: Outgoing; ask?: { id: string; prompt: string }; canvas?: true }
    if (!st.isOn) return
    // Not awaited: the next poll goes out while the fork answers.
    if (poll.ask) void answerAsk($, poll.ask)
    if (poll.message) take($, poll.message)
    if (poll.canvas) await refreshStatus($)
  } catch {
    st.isRegistered = false
    st.server = undefined
    show($, { kind: 'off' })
    st.retryAt = Date.now() + RETRY_MS
  } finally {
    st.isPolling = false
  }
}

function leaveMail() {
  st.mail = undefined
  st.isMailing = false
  st.mailAt = 0
  st.mapsAt = 0
  st.presence = { at: undefined, readAt: 0 }
}

/** How often the page's presence is read: a page that opens is seen within this, one that closes within PRESENT_MS more. */
const PRESENCE_READ_MS = 10_000

/**
 * Looks at the mailbox, at the pace `pollEvery` gives: each look starts after the last one ended. The maps (for the
 * status line) are read on the slow pace, the page's presence every PRESENCE_READ_MS.
 */
async function pumpMail($: EngineInterface, target: ArtifactTarget) {
  const startedAt = Date.now()
  if (startedAt < st.mailAt) return
  st.isPolling = true
  let isLimited = false
  // A failed side read (presence, maps, heartbeat) does not keep the inbox from being read.
  const aside = async (what: () => Promise<unknown>) => {
    try { await what() } catch (e) { if (limited(e)) isLimited = true }
  }
  try {
    await followSession($)
    // Bound since it registered with a Duet server: that server forgets it, or it would hold messages no one takes.
    if (st.isRegistered) {
      await call($, 'DELETE', `/api/terminals/${st.session}`).catch(() => undefined)
      st.isRegistered = false
      st.server = undefined
    }
    if (st.mail?.slug !== target.slug) st.mail = { slug: target.slug, ...(await artifactMailbox($, target.slug)) }
    const { box, poll, db } = st.mail
    // Planned once for the look, so a turn that ends partway through it cannot let a later prompt pass an earlier one.
    for (const { d, action } of planInbox(await poll.inbox(st.session), Date.now(), st.held !== undefined, st.released)) await handleMail($, box, d, action)
    if (!st.isMailing) {
      st.isMailing = true
      st.mapsAt = 0
      // The page reads the maps' code from the last upload: one now, so a terminal that just bound has one there.
      shareCode($)
    }
    if (startedAt - st.presence.readAt >= PRESENCE_READ_MS) await aside(async () => { st.presence = { at: await poll.presenceAt(), readAt: startedAt } })
    if (startedAt - st.mapsAt >= SLOW_MS) await aside(async () => { st.mapsAt = startedAt; await refreshStatus($) })
    await aside(() => beat(db))
  } catch (e) {
    if (limited(e)) isLimited = true
    else {
      // The artifacts server is away, or the artifact: the mailbox is kept for the reports still to come.
      st.isMailing = false
      show($, { kind: 'off' })
    }
  } finally {
    st.slowdown = isLimited ? Math.min(st.slowdown * 2, 32) : 1
    // Paced from this look's start: a look that took long does not stretch the gap.
    st.mailAt = startedAt + pollEvery(st.presence.at, Date.now(), st.slowdown)
    st.isPolling = false
  }
}

const limited = (e: unknown) => e instanceof DbError && e.code === 'resource_exhausted'

/** One mail of this terminal's inbox: let go when too old, answered when an ask, run when a prompt finds it free. */
async function handleMail($: EngineInterface, box: Mailbox, seen: DbDoc<Mail>, action: MailAction) {
  // A comment goes on its thread at first sight, so the page shows it waiting while this terminal is busy, and keeps
  // the person's words if no one ever takes it.
  const d = seen.data.comment && !seen.data.origin ? await fileOnSight($, box, seen) : seen
  if (!d) return
  if (action === 'expire') await box.mark(d.id, { state: 'lost', reason: expiredWhy(d.data) })
  // A map change is made now, in the order sent, whatever the terminal is doing.
  else if (action === 'apply') { if (st.mail && d.data.op && (await box.take(d))) await applyOp(storeOf($, st.mail.slug), box, d.id, d.data.op, st.session, readsOf($, st.mail.slug)) }
  else if (action === 'answer') { if (await box.take(d)) void answerMail($, box, d.id, d.data.text) }
  else if (action === 'run') { if (await box.take(d)) await runMail($, box, d) }
  else if (action === 'vouch') await box.vouch(d)
  else if (action === 'resume') st.held = { id: d.id, text: d.data.text, isWorking: d.data.state === 'working' }
}

/**
 * The repository reads the page asks this terminal for (terminalReads.ts): in the artifact's workspace, and in the code
 * its maps are bound to that is on this computer.
 */
function readsOf($: EngineInterface, slug: string): ReadEnv {
  return {
    async run(cwd, cmd, args, o = {}) {
      try {
        const r = await $.process.run([cmd, ...args], { cwd, ...(o.env ? { env: o.env } : {}), timeoutMs: o.timeoutMs ?? 30_000 })
        return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr, cut: Boolean(r.isStdoutTruncated) }
      } catch (e) {
        // A program that is not installed (rg, gh) reads as the server's ENOENT, so the read falls back or says so.
        return { code: 127, stdout: '', stderr: `ENOENT ${e instanceof Error ? e.message : String(e)}` }
      }
    },
    git: snapshotGit($),
    async roots() {
      const target = await artifactTarget($)
      if (!target || target.slug !== slug) return []
      // The worktrees beside the workspace too: the review offers them as other code to bind a map to.
      const trees = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd: target.workspace, timeoutMs: 10_000 }).catch(() => undefined)
      const worktrees = (trees?.stdout ?? '').split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9))
      const bound = (await storeOf($, slug).list()).flatMap(m => (m.code ? [m.code.root] : []))
      const here = await Promise.all([...new Set(bound)].map(async r => ((await $.fs.exists(r)) ? r : undefined)))
      return [...new Set([target.workspace, ...worktrees, ...here.filter((r): r is string => Boolean(r))])]
    },
    upload: () => shareCode($),
    async workspace() {
      const target = await artifactTarget($)
      return target?.slug === slug ? target.workspace : undefined
    },
    tools: gitToolEnv((cwd, argv) => $.process.run(['git', ...argv], { cwd, timeoutMs: 15_000 }).then(r => ({ ok: r.exitCode === 0, out: r.stdout })), p => $.fs.exists(p)),
  }
}

function expiredWhy(m: Mail): string {
  if (m.kind === 'op') return m.state === 'queued' ? '20초 안에 이 변경을 맡은 터미널이 없었어' : '터미널이 이 변경을 끝내지 못했어'
  return m.state === 'queued' ? '2분 동안 이 메일을 맡은 터미널이 없었어' : '곁질문에 2분 안에 답하지 못했어'
}

/** The comment filed on its thread, and the mail with that thread as its origin; undefined when it is not to be handled now. */
async function fileOnSight($: EngineInterface, box: Mailbox, d: DbDoc<Mail>): Promise<DbDoc<Mail> | undefined> {
  if (!st.mail || !d.data.comment) return d
  try {
    const { origin } = await fileComment(storeOf($, st.mail.slug), d.data.comment, d.id, d.data.text, st.session)
    return await box.note(d, { origin })
  } catch (e) {
    await box.mark(d.id, { state: 'lost', reason: `코멘트를 지도에 남기지 못했어: ${e instanceof Error ? e.message : String(e)}` }).catch(() => undefined)
    return undefined
  }
}

/** A prompt taken from the mailbox goes in; a comment, already on its thread, goes in as the comment prompt. */
async function runMail($: EngineInterface, box: Mailbox, d: DbDoc<Mail>) {
  const c = d.data.comment
  if (!c || !st.mail) { take($, { id: d.id, text: d.data.text, state: 'delivered' }); return }
  try {
    const { prompt } = await fileComment(storeOf($, st.mail.slug), c, d.id, d.data.text, st.session)
    take($, { id: d.id, text: prompt, state: 'delivered' })
  } catch (e) {
    await box.mark(d.id, { state: 'lost', reason: `코멘트를 지도에 남기지 못했어: ${e instanceof Error ? e.message : String(e)}` }).catch(() => undefined)
  }
}

/**
 * `/duet import`: the maps the local Duet server kept for this folder's workspace, moved into its artifact once
 * (importMaps.ts), with their revisions, threads and the person's side chats. The files stay.
 */
async function importHere($: EngineInterface): Promise<string> {
  const target = await artifactTarget($)
  if (!target) return '이 폴더는 Duet 아티팩트에 묶여 있지 않아. 옮길 곳이 없어.'
  const slug = await workspaceSlug(target.workspace)
  const dir = `${st.duetHome}/canvas/${slug}`
  if (!(await $.fs.exists(dir))) return `옮길 로컬 지도가 없어 (${dir}).`
  const db = artifactDb($, target.slug)
  const report = await importMaps({
    fs: {
      list: p => $.fs.list(p).then(es => es.filter(x => x.kind === 'file').map(x => x.name), () => []),
      read: p => $.fs.read(p).catch(() => undefined),
    },
    db, me: await db.whoami(), dir, sidesFile: `${st.duetHome}/side/${slug}.json`,
    // Paced, so a workspace of a few hundred maps stays under the database's rate limit.
    pause: () => $.clock.sleep(300),
    progress: line => $.ui.log(`Duet 가져오기 · ${line}`),
  })
  return importText(report, dir)
}

/** Uploads the maps' code to the bound artifact, in the background (snapshots.ts); resolves when this call's part ends. */
function shareCode($: EngineInterface): Promise<void> {
  const mail = st.mail
  if (!st.isOn || !mail) return Promise.resolve()
  return artifactTarget($).then(target => {
    if (!target || target.slug !== mail.slug) return
    return uploadCode(st.uploader, {
      store: storeOf($, target.slug), db: mail.db, workspace: target.workspace, by: { terminal: st.session, label: st.label },
      git: snapshotGit($), exists: p => $.fs.exists(p),
      note: text => {
        if (text === st.uploadNote) return
        st.uploadNote = text
        $.ui.log(text)
      },
    })
  }).catch(() => undefined)
}

/** This terminal in the artifact's terminals list: when what it shows changed, and every BEAT_MS as a heartbeat. */
async function beat(db: Db) {
  const doc = { label: st.label, cwd: st.cwd, ...(st.pin === undefined ? {} : { pin: st.pin }), isWorking: st.isTurnRunning, owner: st.mail?.box.me ?? '', ops: true }
  const sent = JSON.stringify(doc)
  const now = Date.now()
  if (sent === st.beat.sent && now - st.beat.at < BEAT_MS) return
  const version = await writeTerminal(db, st.session, { ...doc, seenAt: now }, st.beat.version)
  st.beat = { at: now, version, sent }
}

/** Duet's message becomes a prompt of this session, as if the person typed it here: it runs once the session is idle. */
function take($: EngineInterface, m: Outgoing) {
  st.held = { id: m.id, text: m.text, isWorking: false }
  void $.prompt.submit({ text: m.text, asUser: true }).then(
    r => {
      if (r.drop !== undefined) return letGo($, m.id, undefined, `Duet에서 온 메시지를 훅이 막았어: ${r.drop}`)
      // Resolves as its turn starts; turn.start already bound it unless a hook changed the text.
      if (st.held?.id === m.id && !st.held.turnId) {
        st.held = { ...st.held, turnId: st.lastTurn, isWorking: true }
        void report($, m.id, { state: 'working' })
      }
    },
    (error: unknown) => letGo($, m.id, undefined, `Duet에서 온 메시지를 넣지 못했어: ${error instanceof Error ? error.message : String(error)}`),
  )
}

/**
 * A side question from Duet's decision screen: a fork of this conversation answers it at once, with no tools, whether or
 * not a turn runs, and nothing of it is kept here (the message Duet may hold is not touched). No `effort`: a level other
 * than the session's can cost a cache write of the whole conversation, so the prompt asks for haste instead.
 */
async function forkAnswer($: EngineInterface, prompt: string): Promise<{ answer: string } | { reason: string; status?: number }> {
  const r = await $.model.fork({ prompt }).catch((e: unknown) => ({ isAnswered: false as const, reason: e instanceof Error ? e.message : String(e) }))
  return r.isAnswered ? { answer: r.text } : { reason: r.reason, ...('status' in r && typeof r.status === 'number' ? { status: r.status } : {}) }
}

async function answerAsk($: EngineInterface, ask: { id: string; prompt: string }) {
  const body = await forkAnswer($, ask.prompt)
  await call($, 'POST', `/api/terminals/${st.session}/asks/${ask.id}`, body).catch(() => undefined)
}

/** A side question from the mailbox: its answer, or why there is none, goes on the mail. */
async function answerMail($: EngineInterface, box: Mailbox, id: string, prompt: string) {
  const body = await forkAnswer($, prompt)
  await box.mark(id, 'answer' in body ? { state: 'done', answer: body.answer } : { state: 'lost', ...body }).catch(() => undefined)
}

/** A mail answer is kept whole up to this; the thread gets REPLY_MAX of it. */
const ANSWER_MAX = 50_000

async function report($: EngineInterface, id: string, change: { state: 'working' } | { state: 'done'; answer?: string }) {
  if (st.mail) return reportMail($, st.mail, id, change).catch(() => undefined)
  await call($, 'POST', `/api/terminals/${st.session}/messages/${id}`, change).catch(() => undefined)
}

/** Where a prompt from the mailbox stands; its answer goes on the mail, and on the thread it came from. */
async function reportMail($: EngineInterface, mail: { slug: string; box: Mailbox }, id: string, change: { state: 'working' } | { state: 'done'; answer?: string }) {
  if (change.state === 'working') { await mail.box.mark(id, { state: 'working' }); return }
  const answer = change.answer?.trim()
  const was = await mail.box.mark(id, { state: 'done', ...(answer ? { answer: answer.slice(0, ANSWER_MAX) } : {}) })
  if (was?.origin && answer) await replyOnThread(storeOf($, mail.slug), was.origin, id, answer, st.session)
}

async function letGo($: EngineInterface, id: string, answer: string | undefined, notice?: string) {
  if (st.held?.id === id) st.held = undefined
  st.released.add(id)
  // A system row appended here is not drawn in the terminal: a log line is.
  if (notice) $.ui.log(notice)
  await report($, id, { state: 'done', answer })
}

/** The artifact this terminal's folder keeps its maps in, as `artifacts.json` in Duet's home says; read at each call. */
async function artifactTarget($: EngineInterface): Promise<ArtifactTarget | undefined> {
  const path = `${st.duetHome}/artifacts.json`
  if (!(await $.fs.exists(path))) return undefined
  try { return artifactFor(st.cwd, JSON.parse(await $.fs.read(path))) } catch { return undefined }
}

const stores = new Map<string, DbMapStore>()
function storeOf($: EngineInterface, slug: string): DbMapStore {
  let s = stores.get(slug)
  if (!s) stores.set(slug, s = artifactStore($, slug))
  return s
}

async function relay($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<{ result: string } | { deny: string }> {
  const spec = TOOLS.find(t => `mcp__duet__${t.spec.name}` === tool)
  if (!spec) return { deny: `No Duet tool ${tool}.` }
  if (!st.isOn) return { deny: notConnected }
  const isCreate = spec.relays === 'canvas_create'
  // A workspace kept in an artifact needs no Duet server: the tool runs here, on the artifact's database.
  const target = await artifactTarget($)
  if (target) {
    const out = await runCanvasTool(storeOf($, target.slug), gitToolEnv((cwd, argv) => $.process.run(['git', ...argv], { cwd, timeoutMs: 15_000 })
      .then(r => ({ ok: r.exitCode === 0, out: r.stdout })), p => $.fs.exists(p)), target.workspace, spec.relays as CanvasToolName, args,
    { terminal: { id: st.session, label: st.label, cwd: st.cwd } })
    if (out.isError) return { deny: out.text }
    return afterTool($, spec.relays, isCreate, args, out.text)
  }
  // A tool call need not wait out a retry: Duet may have come back since.
  st.retryAt = 0
  if (!(await connect($))) {
    // Only a new map starts a workspace: this folder's repository opens in Duet as the workspace picker opens it.
    if (!isCreate || st.link.kind !== 'no-workspace') return { deny: unreachable(st.link, st.cwd) }
    const opened = await call($, 'POST', '/api/workspaces', { path: st.cwd })
    if (!opened.ok) return { deny: opened.status === 400 ? noRepo(st.cwd) : `Duet answered ${opened.status}.` }
    if (!(await connect($))) return { deny: unreachable(st.link, st.cwd) }
  }
  let res = await call($, 'POST', `/api/terminals/${st.session}/tools/${spec.relays}`, args)
  if (res.status === 410 || res.status === 404) {
    st.isRegistered = false
    if (!(await connect($))) return { deny: unreachable(st.link, st.cwd) }
    res = await call($, 'POST', `/api/terminals/${st.session}/tools/${spec.relays}`, args)
  }
  const out = JSON.parse(res.text) as { text?: string; isError?: boolean; error?: string }
  if (!res.ok || out.isError) return { deny: out.text ?? out.error ?? `Duet answered ${res.status}.` }
  return afterTool($, spec.relays, isCreate, args, out.text ?? '')
}

/** What a done map tool leaves behind, wherever it ran: the map this terminal touched, and a new map pinned. */
async function afterTool($: EngineInterface, relays: string, isCreate: boolean, args: Record<string, unknown>, text: string): Promise<{ result: string }> {
  const map = typeof args.name === 'string' ? args.name : undefined
  if (map === undefined || !['canvas_read', 'canvas_create', 'canvas_update'].includes(relays)) return { result: text }
  st.touched = { name: map, at: Date.now() }
  await refreshStatus($).catch(() => undefined)
  if (!isCreate || st.pin !== undefined) return { result: text }
  // A new map is pinned as `/duet <map>` pins one. The model hears of it in the result: a row appended now could land between the call and its result.
  st.told = { session: st.session, pin: map }
  await setPin($, map)
  return { result: `${text}\n\n${pinNote(map, st.maps ?? [])}` }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Duet's own conversations have Duet's own canvas tools, and are no terminal.
    if ((await $.env.get('DUET_CONVERSATION')) === '1') return next(e)
    st.cwd = e.cwd
    st.session = await $.session.id()
    st.label = labelOf(e.cwd, st.session)
    st.duetHome = duetHomeOf(await $.env.get('DUET_HOME'), await $.env.get('HOME'), await $.env.get('USERPROFILE'))
    st.envToken = await $.env.get('DUET_TOKEN')
    // Nothing connects until the person runs /duet: no poll, no tools, no status line.
    await $.command.register({ name: 'duet', description: 'Duet에 연결하고 기준 지도를 고정해: /duet [지도 이름이나 제목 | new <이름> [제목](빈 지도 만들기) | import(로컬 지도를 아티팩트로 옮기기) | off(연결 끊기)]', argumentHint: '[지도 | new <이름> [제목] | import | off]' }).catch(() => undefined)
    return next(e)
  })

  // `/duet` connects and shows the pin and the maps, `/duet <map>` connects and pins one, `/duet off` unpins and disconnects;
  // the model hears of a change with the answer.
  on('command.run', { command: 'duet' }, async ($, e) => {
    if (e.args.trim() === 'import') return { text: await importHere($) }
    // `/duet new <name> [title]` makes an empty map without a model turn, asks its diagram, and pins it.
    const made = newMapOf(e.args)
    if (made !== undefined) {
      if (made.name === '') return { text: '만들 지도 이름을 적어 줘: /duet new <이름> [제목]' }
      await turnOn($)
      const diagram = await $.ui.ask(`"${made.name}" 지도를 어떤 다이어그램으로 만들까?`, { options: ['class', 'sequence'], header: '종류' }).catch(() => undefined)
      if (diagram !== 'class' && diagram !== 'sequence') return { text: '지도를 만들지 않았어' }
      const before = st.pin
      const out = await relay($, 'mcp__duet__duet_map_create', { name: made.name, diagram, title: made.title })
      if ('deny' in out) return { text: out.deny }
      st.told = { session: st.session, pin: made.name }
      await setPin($, made.name)
      return { text: `빈 ${diagram} 지도 "${made.title}"(${made.name})를 만들고 이 터미널에 고정했어`, context: [pinNote(made.name, st.maps ?? [], before)] }
    }
    if (e.args.trim() === 'off') {
      const wasOn = st.isOn
      const done = runDuet(e.args, st.pin, { kind: 'maps', maps: [] })
      await setPin($, undefined)
      await turnOff($)
      if (!wasOn) return { text: done.text }
      st.told = { session: st.session, pin: undefined }
      return { text: `${done.text}\nDuet 연결을 끊었어`, context: [notConnected] }
    }
    await turnOn($)
    const isOn = await connect($)
    if (isOn) await refreshStatus($).catch(() => undefined)
    const source: Maps = isOn && st.maps ? { kind: 'maps', maps: st.maps } : { kind: 'unreachable', why: unreachableForPerson(st.link, st.cwd) }
    const before = st.pin
    const done = runDuet(e.args, before, source)
    if (done.pin === before) return { text: done.text }
    st.told = { session: st.session, pin: done.pin }
    await setPin($, done.pin)
    return { text: done.text, context: [pinNote(done.pin, st.maps ?? [], before)] }
  })

  on('session.end', async ($, e, next) => {
    // /clear, /resume and /branch go on in this process under a new id: the poll follows it.
    if (e.reason !== 'clear' && e.reason !== 'resume') {
      st.timer?.cancel()
      st.timer = undefined
    }
    if (st.isRegistered) await call($, 'DELETE', `/api/terminals/${st.session}`).catch(() => undefined)
    st.isRegistered = false
    // The list loses the session that ended; one that goes on under a new id writes itself anew.
    if (st.mail) await writeTerminal(st.mail.db, st.session, null, st.beat.version).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    st.lastTurn = e.turnId
    st.isTurnRunning = true
    reportTurn($, e.turnId, 'start')
    // A compaction (/compact, the threshold) may drop the pin note: the model hears it again before it answers.
    // Read from what the model is sent, not from session.compact, which the built-in cc-plugin-sec-default (seated for Team and Enterprise organizations) keeps from installed plugins.
    if (st.isOn && st.pin !== undefined) {
      const sent = await $.session.messages({ as: 'api' }).catch(() => undefined)
      if (sent && !heardPin(sent, st.pin)) {
        st.told = undefined
        await tellPin($)
      }
    }
    const started = heldStarts(st.held, e)
    st.held = started.held
    if (started.isNew && started.held) void report($, started.held.id, { state: 'working' })
    return next(e)
  })

  // A background agent started from the message's turn answers in a turn its hand-back starts: the message waits for it.
  on('agent.spawn', { background: true }, async ($, e, next) => {
    const result = await next(e)
    if (followsSpawn(e) && result.agentId !== undefined) st.held = heldSpawned(st.held, result.agentId)
    return result
  })

  // The answer of the message's last turn is the reply: it goes to the canvas thread the message came from, as in Duet.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      st.isTurnRunning = false
      // Duet clears the wait with the turn's end; the calls left here have no answer to wait for.
      st.waits.clear()
      reportTurn($, e.turnId, 'end')
      shareCode($)
    }
    st.quietAt = Date.now()
    const held = st.held
    const ended = heldEnds(held, e)
    if (held && ended.done) await letGo($, held.id, ended.done.answer)
    else st.held = ended.held
    return result
  })

  on('ui.render', { component: 'PromptHint' }, ($, e, next) =>
    st.isOn && st.hasTerminal && st.shown !== '' ? next({ ...e, props: { ...e.props, tail: st.shown } }) : next(e))

  // The main agent's words, row by row, as they are kept: Duet's rail shows the last.
  on('session.append', { door: 'response' }, ($, e, next) => {
    const said = e.agentId === undefined && e.message.type === 'assistant' ? saidOf(e.message.content) : undefined
    if (said !== undefined && said !== st.said) {
      st.said = said
      reportActivity($)
    }
    return next(e)
  })

  // An ask goes to the mode's decider: the dialog, a host, or the auto mode's classifier, which no one sees. Where no one
  // can be asked it is a deny, done long before ASK_MS; `e.approver` is not read, as the SDK's engine (2.1.301) leaves it out.
  // A subagent's asks are left out: its commands get no background hint, so one the classifier let through would read
  // as waiting until it ends.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (st.isOn && verdict.decision === 'ask' && e.tool_use_id !== undefined && e.agentId === undefined && e.tool !== 'AskUserQuestion') {
      waitOn($, e.tool_use_id, waitingOf(e.tool, e.input, st.cwd), ASK_MS)
    }
    return verdict
  })

  // A question is its dialog: it waits from the call on. Any call waits no more once it resolves.
  on('tool.call', async ($, e, next) => {
    if (st.isOn && e.tool === 'AskUserQuestion') waitOn($, e.tool_use_id, waitingOf(e.tool, argsOf(e as unknown as Record<string, unknown>)), 0)
    try {
      return await next(e)
    } finally {
      settle($, e.tool_use_id)
    }
  })

  // A foreground command offered to the background runs: it was approved, or the classifier let it through.
  on('ui.render', { component: 'ToolProgress' }, ($, e, next) => {
    settle($, e.props.tool_use_id)
    return next(e)
  })

  on('tool.call', { tool: /^mcp__duet__duet_map_/ }, async ($, e) => relay($, String(e.tool), argsOf(e as unknown as Record<string, unknown>)))
    .catch(async ($, e, next) => ({ deny: `The Duet mod failed on this call (${next.error?.kind ?? 'error'}).` }))
}
