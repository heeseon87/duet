// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/gitToolEnv.ts: run `npm run mod:shared` after changing it.
// The canvas tools' file and git access built on a git runner alone, for the terminal mod: it runs git through
// `$.process.run` and has no node:fs. The local server keeps its own (server/agent/nodeToolEnv.ts).
import type { ToolEnv } from './canvasRun'
import { refsOf } from './codeSource'
import { posixPath } from './posixPath'

/** One git command in `cwd`; `ok` when it exits with 0. */
export type GitRun = (cwd: string, args: string[]) => Promise<{ ok: boolean; out: string }>

export function gitToolEnv(git: GitRun, exists: (path: string) => Promise<boolean>, now: () => number = Date.now): ToolEnv {
  return {
    path: posixPath,
    exists,
    async listFiles(root) {
      const r = await git(root, ['ls-files', '-co', '--exclude-standard'])
      return r.ok ? r.out.split('\n').filter(Boolean) : []
    },
    async codeHere(cwd, home) {
      if (!(await exists(cwd))) return undefined
      const top = await git(cwd, ['rev-parse', '--show-toplevel'])
      const at = top.ok ? top.out.trim() : ''
      if (!at) return undefined
      // The server compares real paths; here the names alone, which agree unless a symlink stands for one of them.
      const root = home && home.replace(/\/+$/, '') === at ? home : at
      const head = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])
      const sha = head.ok ? head.out.trim() : ''
      return { root, source: sha ? { kind: 'branch', base: sha, compare: 'WORKTREE' } : { kind: 'working' }, set: now() }
    },
    async missingRefs(root, source) {
      const missing: string[] = []
      for (const ref of refsOf(source)) if (!(await git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).ok) missing.push(ref)
      return missing
    },
  }
}
