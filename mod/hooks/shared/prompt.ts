// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/prompt.ts: run `npm run mod:shared` after changing it.
// The prompt text a terminal reads, wherever it was composed: the Duet server, or the mod for mail from the artifact page.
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
