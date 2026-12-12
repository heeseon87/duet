import type { CanvasThread, TerminalInfo } from '../shared/protocol.ts'
import { ANSWER_MAX, bindingOf, earlierOf, followUpOf, lastAt, lastTurn, sideFailure, sidePrompt, type DecisionContext, type SideAnchor, type SideChat, type SideChatView, type SideReply, type SideTurn } from '../shared/side.ts'
import type { Terminals } from './terminals.ts'
import { HttpError, newId, readJson, writeJson } from './util.ts'

// The prompts are shared with the artifact page, which asks a terminal's fork through the mailbox.
export { ANSWER_MAX, earlierOf, mainPrompt, sideDigest, sideFailure, sidePrompt, type DecisionContext } from '../shared/side.ts'

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

// Side chats: each question is asked of a fork of a terminal's conversation, which answers at once with no tools and
// leaves no trace in that conversation. The chat keeps the Q&A, and a follow-up replays it, as no fork remembers another.
// The main agent hears of a decision's side Q&A only with the decision, in `sideDigest`.

/** Chats kept per workspace; the least recently active go first. */
const CHATS_MAX = 200

/** `chat`: a follow-up (`moveTo` only when its session is gone); `about`: a new chat on a decision; else a new workspace chat. */
export type SideQuestion =
  | { chat: string; question: string; moveTo?: string }
  | { about: SideAnchor; question: string; terminal?: string }
  | { question: string; terminal?: string }
/** What the terminal sent back: the fork's answer, or why it gave none. */
export type Outcome = { answer: string } | { reason?: string; status?: number }
/** What `sideFailure` wrote on a side thread before side chats: those items were kept as the agent's. */
const FAILED = /^(이 터미널에는 아직 곁질문에 쓸 대화가 없어\.|API 오류( \d+)? 때문에 곁질문에 답하지 못했어\.$|곁질문에 빈 답이 왔어\.$|곁질문이 중간에 끊겼어\.$|곁질문에 답하지 못했어( \(.*\))?\.$)/s

/** A map's side threads from before side chats, as chats: the chat keeps the thread's id, each question becomes a turn. */
export function adoptThreads(map: string, threads: (CanvasThread & { side?: true })[]): SideChat[] {
  const out: SideChat[] = []
  for (const t of threads) {
    if (!t.side) continue
    const turns: SideTurn[] = []
    t.items.forEach((item, i) => {
      if (item.who !== 'person') return
      const next = t.items[i + 1]
      const terminal = item.terminal ?? ''
      const reply: SideReply | undefined = next?.who === 'agent' ? { kind: FAILED.test(next.text) ? 'failure' : 'answer', text: next.text, at: next.ts } : undefined
      // Those items named no label: the session id's start stands in.
      turns.push({ id: item.messageId ?? item.id, question: item.text, terminal, terminalLabel: terminal.slice(0, 8), at: item.ts, ...(reply ? { reply } : {}) })
    })
    const [first, ...rest] = turns
    if (first) out.push({ id: t.id, about: { map, target: t.target }, turns: [first, ...rest], created: t.created })
  }
  return out
}

type Deps = {
  terminals: Terminals
  /** The file a workspace's chats are kept in. */
  file: (ws: string) => string
  /** `gone`: the chat was deleted. */
  changed: (ws: string, chat: string, gone?: true) => void
  decision: (ws: string, about: SideAnchor) => DecisionContext | undefined
}

/** A workspace's side chats: the only writer of them, and where every side answer lands. */
export class Sides {
  /** Where each ask belongs, so its answer lands by ask id alone. In memory: a reply after a restart is dropped. */
  private asks = new Map<string, { ws: string; chat: string }>()

  constructor(private deps: Deps) {}

  private read(ws: string): SideChat[] {
    return readJson<{ chats?: SideChat[] }>(this.deps.file(ws), {}).chats ?? []
  }

  private write(ws: string, chats: SideChat[]) {
    const kept = chats.length > CHATS_MAX ? [...chats].sort((a, b) => lastAt(b) - lastAt(a)).slice(0, CHATS_MAX) : chats
    writeJson(this.deps.file(ws), { chats: kept })
  }

  private view(c: SideChat): SideChatView {
    const t = lastTurn(c)
    return { ...c, isAsking: !t.reply && this.deps.terminals.isAsking(t.terminal, t.id) }
  }

  /** The most recently active first. */
  list(ws: string): SideChatView[] {
    return this.read(ws).map(c => this.view(c)).sort((a, b) => lastAt(b) - lastAt(a))
  }

  get(ws: string, id: string): SideChatView {
    const c = this.read(ws).find(x => x.id === id)
    if (!c) throw new HttpError(404, '그 사이드 채팅은 없어')
    return this.view(c)
  }

  /**
   * Asks a fork and keeps the question on its chat. A follow-up goes to the session that answered last and never to
   * another, unless that one is gone and `moveTo` names a live one; a decision chat starts with the terminal that opened
   * the decision while it is there. Every refusal comes before anything is written.
   */
  ask(ws: string, q: SideQuestion): SideChatView {
    const { terminals } = this.deps
    const all = this.read(ws)
    const live = terminals.list(ws)
    let chat: SideChat | undefined
    let about: SideAnchor | undefined
    let decision: DecisionContext | undefined
    let to: TerminalInfo
    if ('chat' in q) {
      chat = all.find(c => c.id === q.chat)
      if (!chat) throw new HttpError(404, '그 사이드 채팅은 없어')
      const state = followUpOf(this.view(chat), live)
      if (state === 'asking') throw new HttpError(409, '앞 질문의 답을 아직 기다려')
      if (state === 'gone') {
        const moved = live.find(t => t.id === q.moveTo)
        if (!moved) throw new HttpError(410, `${lastTurn(chat).terminalLabel} 세션이 닫혔거나 /clear로 바뀌었어`)
        to = moved
      } else to = terminals.get(bindingOf(chat))
      about = chat.about
      // A decision since taken off the map leaves the follow-up without its block.
      decision = about && this.deps.decision(ws, about)
    } else if ('about' in q) {
      decision = this.deps.decision(ws, q.about)
      if (!decision) throw new HttpError(400, '곁질문은 지도에 있는 결정이나 그 선택지에만 할 수 있어')
      about = q.about
      const opener = decision.opener
      to = live.find(t => t.id === opener && terminals.canAsk(t.id)) ?? terminals.target(ws, q.terminal)
    } else to = terminals.target(ws, q.terminal)
    if (!terminals.canAsk(to.id)) throw new HttpError(409, '이 터미널의 Duet mod는 곁질문을 몰라. mod를 새로 받거나 메인 대화로 물어 줘.')

    const turn: SideTurn = { id: newId('a-'), question: q.question, terminal: to.id, terminalLabel: to.label, at: Date.now() }
    const prompt = sidePrompt({ decision, earlier: chat ? earlierOf(chat.turns, to.id) : [], question: q.question })
    const next: SideChat = chat
      ? { ...chat, turns: [chat.turns[0], ...chat.turns.slice(1), turn] }
      : { id: newId('s-'), ...(about ? { about } : {}), turns: [turn], created: turn.at }
    this.write(ws, chat ? all.map(c => (c.id === next.id ? next : c)) : [...all, next])
    this.asks.set(turn.id, { ws, chat: next.id })
    terminals.ask(to.id, { id: turn.id, prompt })
    this.deps.changed(ws, next.id)
    return this.view(next)
  }

  /** The terminal's reply to an ask, by ask id only: the first reply wins, and one for an ask not known here is dropped. */
  settle(askId: string, outcome: Outcome) {
    const at = this.asks.get(askId)
    if (!at) return
    this.asks.delete(askId)
    const all = this.read(at.ws)
    const chat = all.find(c => c.id === at.chat)
    const turn = chat?.turns.find(t => t.id === askId)
    if (!chat || !turn || turn.reply) return
    turn.reply = 'answer' in outcome
      ? { kind: 'answer', text: cut(outcome.answer, ANSWER_MAX), at: Date.now() }
      : { kind: 'failure', text: sideFailure(outcome.reason, outcome.status), at: Date.now() }
    this.write(at.ws, all)
    this.deps.changed(at.ws, chat.id)
  }

  /** Asks no terminal holds any more (timed out, or their terminal closed): their turns read as ended. A late reply still lands. */
  dropped(askIds: string[]) {
    const seen = new Set<string>()
    for (const id of askIds) {
      const at = this.asks.get(id)
      if (!at || seen.has(`${at.ws}\0${at.chat}`)) continue
      seen.add(`${at.ws}\0${at.chat}`)
      this.deps.changed(at.ws, at.chat)
    }
  }

  remove(ws: string, id: string) {
    const all = this.read(ws)
    const rest = all.filter(c => c.id !== id)
    if (rest.length === all.length) return
    this.write(ws, rest)
    this.deps.changed(ws, id, true)
  }

  /** Takes in side threads from before side chats; a thread already taken in is left alone, so this runs on every start. */
  adopt(ws: string, legacy: { map: string; threads: (CanvasThread & { side?: true })[] }[]) {
    const all = this.read(ws)
    const have = new Set(all.map(c => c.id))
    const fresh = legacy.flatMap(l => adoptThreads(l.map, l.threads)).filter(c => !have.has(c.id))
    if (fresh.length) this.write(ws, [...all, ...fresh])
  }
}
