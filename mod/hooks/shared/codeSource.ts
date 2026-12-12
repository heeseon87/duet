// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/codeSource.ts: run `npm run mod:shared` after changing it.
// Refs and code sources as people and agents write them, read without running git.
import type { DiffSource } from './protocol'

/** Refs come from the browser: allow names and ids, never options or revision tricks with spaces. */
export function isSafeRef(ref: string): boolean {
  return /^[\w./@{}~^-]+$/.test(ref) && !ref.startsWith('-') && !ref.includes('..')
}

/** What a map made to review code is bound to, as the tool takes it: `pr`, `pr:123`, `branch:main...feat`, `commits:a..b`. */
export function codeSourceOf(text: string): DiffSource | undefined {
  const [kind, rest = ''] = text.trim().split(/:(.*)/s)
  const refs = (...r: string[]) => r.every(isSafeRef)
  if (kind === 'pr') {
    if (rest === '') return { kind: 'pr' }
    return /^\d+$/.test(rest) ? { kind: 'pr', number: Number(rest) } : undefined
  }
  if (kind === 'branch') {
    const [base, compare = 'WORKTREE'] = rest.split('...')
    return base && (compare === 'WORKTREE' || refs(compare)) && refs(base) ? { kind: 'branch', base, compare } : undefined
  }
  if (kind === 'commits') {
    const [a, b] = rest.split('..')
    if (b === undefined) return a && refs(a) ? { kind: 'commits', to: a } : undefined
    return a && b && refs(a, b) ? { kind: 'commits', from: a, to: b } : undefined
  }
  return undefined
}

/** The refs of a source that must be commits in its repository: the working tree is none. */
export function refsOf(source: DiffSource): string[] {
  const refs = source.kind === 'branch' ? [source.base, source.compare] : source.kind === 'commits' ? [source.from, source.to] : []
  return refs.filter((ref): ref is string => !!ref && ref !== 'WORKTREE')
}
