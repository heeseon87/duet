// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/side.ts: run `npm run mod:shared` after changing it.
// Side chats: short branches off a terminal's conversation. Each question is answered by a fork of that conversation,
// at once and without tools, and nothing of it enters the conversation; the chat keeps the Q&A instead. The prompts
// below are the server's and the artifact page's alike.
import type { CanvasDecision } from './canvas'

/** A decision or one of its options on a map. Set at creation, never changed. */
export type SideAnchor = { map: string; target: string }
/** `kind: 'failure'`: no answer came; `text` says why, in the person's words. */
export type SideReply = { kind: 'answer' | 'failure'; text: string; at: number }
/** One question and at most one fork reply. `id` is the ask id the terminal answers by; `terminal`: the session asked. */
export type SideTurn = { id: string; question: string; terminal: string; terminalLabel: string; at: number; reply?: SideReply }
/** A short branch off a terminal's conversation. Only the server's `Sides` writes it. */
export type SideChat = { id: string; about?: SideAnchor; turns: [SideTurn, ...SideTurn[]]; created: number }
/** As the browser gets it: whether the last turn's fork is still in its terminal's ask queue. */
export type SideChatView = SideChat & { isAsking: boolean }
export type TurnState = 'asking' | 'answered' | 'failed' | 'ended'

/** The session a follow-up goes to: whichever answered last. */
export const bindingOf = (c: SideChat): string => c.turns[c.turns.length - 1].terminal

export const lastTurn = (c: SideChat): SideTurn => c.turns[c.turns.length - 1]

const TITLE_MAX = 50

export function titleOf(c: SideChat): string {
  const line = c.turns[0].question.trim().split('\n')[0].trim()
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX)}…` : line
}

export function lastAt(c: SideChat): number {
  const t = lastTurn(c)
  return t.reply?.at ?? t.at
}

/** Only the last turn can still be waited on: an earlier one without a reply was given up on. */
export function turnState(c: SideChatView, i: number): TurnState {
  const reply = c.turns[i].reply
  if (reply) return reply.kind === 'answer' ? 'answered' : 'failed'
  return i === c.turns.length - 1 && c.isAsking ? 'asking' : 'ended'
}

export const TURN_LABEL: Record<TurnState, string> = { asking: '곁에서 답하는 중', answered: '', failed: '답 못 함', ended: '끝남 · 답 없음' }

/**
 * Whether a follow-up can be asked now: not while the last question waits, and not of a session that closed or was
 * cleared (`gone`; it can move to a live one instead). The server refuses by it and the browser renders by it.
 */
export function followUpOf(c: SideChatView, live: readonly { id: string }[]): 'ok' | 'asking' | 'gone' {
  if (c.isAsking) return 'asking'
  const bound = bindingOf(c)
  return live.some(t => t.id === bound) ? 'ok' : 'gone'
}

/** The chats about a decision or its options, oldest first. */
export function chatsAbout<C extends SideChat>(all: C[], map: string, d: { id: string; options: { id: string }[] }): C[] {
  const about = new Set([d.id, ...d.options.map(o => o.id)])
  return all.filter(c => c.about?.map === map && about.has(c.about.target)).sort((a, b) => a.created - b.created)
}

/** The longest side answer kept. */
export const ANSWER_MAX = 4000
/** Earlier Q&A replayed per prompt, newest kept; the newest earlier answer is kept up to ANSWER_MAX, older ones to A_CUT. */
const REPLAY_BUDGET = 6000
const Q_CUT = 600
const A_CUT = 1500
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** The decision a chat is about, as the person sees it now; `opener`: the terminal whose agent brought it onto the map. */
export type DecisionContext = { title: string; name: string; revision: number; decision: CanvasDecision; target: string; opener?: string }

function decisionBlock(c: DecisionContext): string[] {
  const d = c.decision
  const seen = d.options.find(o => o.id === c.target)
  return [
    `지도 "${c.title}" (${c.name}, rev ${c.revision})`,
    `결정 ${d.id}: ${d.question}`,
    ...(d.why ? [`사람에게 묻는 이유: ${d.why.text} (${d.why.tags.join(', ')})`] : []),
    '선택지:',
    ...d.options.map(o => `- ${o.id} ${o.text}${o.impact ? ` · 영향: ${o.impact}` : ''}${d.recommended === o.id ? ' (네 추천)' : ''}`),
    ...(seen ? [`사람이 보고 있는 선택지: ${seen.id} ${seen.text}`] : []),
  ]
}

/**
 * What the fork reads after the conversation: what it is (the 11/1 trial showed a fork asked mid-turn goes on with the
 * turn's work unless told), the decision for a decision chat, the chat so far, and the question.
 */
export function sidePrompt(a: { decision?: DecisionContext; earlier: string[]; question: string }): string {
  const lines = [
    '[Duet 곁질문] 사람이 Duet에서 하던 일 옆으로 묻는 곁질문이야.',
    '- 도구는 없어. 지금까지의 대화와 아래 내용만으로, 오래 생각하지 말고 바로 답해.',
    '- 하던 작업을 이어 가지 말고, 이 질문에만 답해.',
    '- 대화에서 확인하지 못한 것은 모른다고 하고, 확인하려면 무엇을 봐야 하는지 말해.',
    `- 이 문답은 네 대화 기록에 남지 않고 Duet의 사이드 채팅에만 남아.${a.decision ? ' 사람이 결정을 보낼 때 함께 전해져.' : ''}`,
  ]
  if (a.decision) lines.push('', ...decisionBlock(a.decision))
  if (a.earlier.length) lines.push('', '이 사이드 채팅에서 앞서 나눈 말 (오래된 것부터):', ...a.earlier)
  lines.push('', `질문: ${a.question}`)
  return lines.join('\n')
}

type Answered = SideTurn & { reply: SideReply & { kind: 'answer' } }
const isAnswered = (t: SideTurn): t is Answered => t.reply?.kind === 'answer'

/** The answered turns that fit the budget, newest first, given back oldest first; `dropped` counts the older ones left out. */
function replay(turns: SideTurn[], line: (t: Answered, answerCut: number) => string[]): { lines: string[]; dropped: number; kept: Answered[] } {
  const answered = turns.filter(isAnswered)
  const kept: Answered[] = []
  const lines: string[][] = []
  let size = 0
  for (let i = answered.length - 1; i >= 0; i--) {
    const pair = line(answered[i], lines.length ? A_CUT : ANSWER_MAX)
    const n = pair.join('\n').length
    if (lines.length && size + n > REPLAY_BUDGET) break
    lines.unshift(pair)
    kept.unshift(answered[i])
    size += n
  }
  return { lines: lines.flat(), dropped: answered.length - kept.length, kept }
}

/**
 * The chat so far as a fork of `asked` reads it: answered turns within the budget, oldest first, with `※` on those
 * another session answered (this fork's conversation may lack what they stood on).
 */
export function earlierOf(turns: SideTurn[], asked: string): string[] {
  const { lines, dropped, kept } = replay(turns, (t, answerCut) => {
    const mark = t.terminal === asked ? '' : '※ '
    return [`- ${mark}사람: ${cut(t.question, Q_CUT)}`, `- ${mark}너: ${cut(t.reply.text, answerCut)}`]
  })
  return [
    ...(dropped ? [`(앞선 문답 ${dropped}개는 줄였어)`] : []),
    ...(kept.some(t => t.terminal !== asked) ? ['(※는 다른 세션에서 나눈 문답이야. 네 대화에는 그 바탕이 없을 수 있어.)'] : []),
    ...lines,
  ]
}

/** A chat taken to the main conversation (↗): its Q&A, which the main agent never saw, and its last question to take up. */
export function mainPrompt(c: SideChat): string {
  const { lines, dropped } = replay(c.turns, (t, answerCut) => [`- 사람: ${cut(t.question, Q_CUT)}`, `- 곁 답: ${cut(t.reply.text, answerCut)}`])
  return [
    '[Duet 사이드 채팅] 사람이 Duet에서 네 대화 옆으로 나눈 사이드 채팅이야. 곁 답은 네 대화에서 갈라진 fork가 도구 없이 바로 한 답이라, 너는 이 문답을 보지 못했어.',
    ...(lines.length ? ['', '사이드 채팅의 문답 (오래된 것부터):', ...(dropped ? [`(앞선 문답 ${dropped}개는 줄였어)`] : []), ...lines] : []),
    '',
    '이 사이드 채팅의 마지막 질문을 메인 대화에서 이어 받아 줘. 필요하면 확인해서 답해:',
    lastTurn(c).question,
  ].join('\n')
}

/** The digest of a decision's side Q&A is cut here, so a decision asked about at length stays one prompt. */
const DIGEST_MAX = 2000
const DIGEST_HEAD = '- 곁질문(결정 전에 사람이 물었고, 네 대화 기록에는 없어. 답은 네 대화에서 갈라진 곁 답이야):'

/**
 * The side questions asked about a decision or its options, with the fork's answers: what the main agent did not see,
 * passed on with the decision. Empty when none were asked.
 */
export function sideDigest(chats: SideChat[], map: string, d: CanvasDecision): string[] {
  const out: string[] = []
  let size = 0
  for (const c of chatsAbout(chats, map, d)) {
    for (const t of c.turns) {
      const answer = isAnswered(t) ? t.reply.text : undefined
      const pair = [`  - ${c.about?.target}에 대해 물음: ${cut(t.question, 300)}`, `    곁 답: ${answer ? cut(answer, 400) : '없음'}`]
      size += pair.join('\n').length
      if (size > DIGEST_MAX) {
        out.push('  - (곁질문이 더 있어. 사이드 채팅 기록에 남아 있어)')
        return [DIGEST_HEAD, ...out]
      }
      out.push(...pair)
    }
  }
  return out.length ? [DIGEST_HEAD, ...out] : []
}

/** What a turn says when the fork gave no answer, in the person's words. */
export function sideFailure(reason: string | undefined, status?: number): string {
  if (reason === 'nothing-to-fork') return '이 터미널에는 아직 곁질문에 쓸 대화가 없어. 첫 턴이 끝나기 전이거나 /clear 뒤야.'
  if (reason === 'api-error') return `API 오류${status ? ` ${status}` : ''} 때문에 곁질문에 답하지 못했어.`
  if (reason === 'empty-reply') return '곁질문에 빈 답이 왔어.'
  if (reason === 'aborted') return '곁질문이 중간에 끊겼어.'
  return `곁질문에 답하지 못했어${reason ? ` (${cut(reason, 200)})` : ''}.`
}
