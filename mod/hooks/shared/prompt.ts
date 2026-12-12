// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/prompt.ts: run `npm run mod:shared` after changing it.
// The prompt text a terminal reads, wherever it was composed: the Duet server, or the mod for mail from the artifact page.
import type { CanvasDecision } from './canvas'
import type { ContextItem } from './protocol'

/** The prompt text a terminal reads: the person's words, then what they pointed at. */
export function composePrompt(text: string, context?: ContextItem[]): string {
  if (!context?.length) return text
  return `${text}\n\n<context from Duet>\n${context.map(refOf).join('\n')}\n</context from Duet>`
}

function refOf(c: ContextItem): string {
  switch (c.kind) {
    case 'canvas': return `- canvas map "${c.map}", ${c.target ? `target ${c.target}` : 'whole map'} (${c.label})`
    case 'review': return `- ${c.path}${c.lines ? `:${c.lines}` : ''} (${c.label})`
    case 'file': return `- ${c.path}`
  }
}

/**
 * A canvas comment as its terminal reads it: the map and the part it is on, the thread to answer in, and the person's
 * words with the canvas context.
 */
export function commentPrompt(c: { title: string; name: string; revision: number; target: string; targetLabel: string; threadId: string; text: string }): string {
  const where = c.target ? `"${c.targetLabel}" (${c.target})` : '지도 전체'
  return composePrompt(
    `[캔버스 코멘트] 지도 "${c.title}" (${c.name}, rev ${c.revision})의 ${where}에 대해:\n\n${c.text}\n\n(thread ${c.threadId}: 답은 채팅으로 하고, 설계가 바뀌면 canvas_update로 지도도 고쳐 줘.)`,
    [{ kind: 'canvas', map: c.name, target: c.target, label: c.targetLabel }],
  )
}

/**
 * A made decision as its thread keeps it (`said`) and as the prompt lists it. `extra` adds lines the sender knows of,
 * such as the server's side questions on it, which the agent did not see.
 */
export function madeOf(d: CanvasDecision, extra: string[] = []) {
  const opt = d.options.find(o => o.id === d.chosen)
  const letter = (d.chosen ?? '').replace(`${d.id}-`, '')
  return {
    letter,
    said: `${letter}로 정함${d.rationale ? ` · 이유 ${d.rationale}` : ''}`,
    lines: [`- 질문: ${d.id} ${d.question}`, `- 고른 선택지: ${d.chosen} ${opt?.text ?? ''}`, ...(d.rationale ? [`- 이유: ${d.rationale}`] : []), ...extra],
  }
}

const AFTER_CHOICE = '다른 선택지에 딸린 요소는 지도에서 정리했고, 고른 쪽 요소에는 결정 표시가 남아 있어.'

/**
 * Decisions the person made, as the terminal reads them: one or several, each with its thread to answer in.
 * `text` goes with `context` through `composePrompt`.
 */
export function decisionPrompt(m: { title: string; name: string; revision: number }, made: { d: CanvasDecision; extra?: string[] }[], threadIds: string[]): { text: string; context: ContextItem[] } {
  const one = made.length === 1
  return {
    text: [
      `[캔버스 결정] 지도 "${m.title}" (${m.name}, rev ${m.revision})에서 결정 ${one ? '하나' : `${made.length}개`}를 정했어.`,
      ...made.flatMap((x, i) => [...(i ? [''] : []), ...madeOf(x.d, x.extra).lines]),
      '',
      `${AFTER_CHOICE} ${one ? '이 결정에' : '이 결정들에'} 맞게 다음 작업을 이어 가 줘.`,
      `(thread ${threadIds.join(', ')}: 답은 채팅으로 하고, 설계가 바뀌면 canvas_update로 지도도 고쳐 줘.)`,
    ].join('\n'),
    context: made.map(x => ({ kind: 'canvas' as const, map: m.name, target: x.d.id, label: `${x.d.id} → ${madeOf(x.d).letter}` })),
  }
}
