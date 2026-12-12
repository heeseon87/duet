// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/gitReads.ts: run `npm run mod:shared` after changing it.
// The repository reads the review, the palette and the composer make (branches, files, log, search): the server runs
// them, and so does a terminal's mod for Duet's artifact page, each through its own `Runner`.
import type { GitInfo } from './protocol'

/** One program run in `cwd`: its exit code and output (`cut` when the runner kept less than it wrote). */
export type RunResult = { code: number; stdout: string; stderr: string; cut?: boolean }
export type Runner = (cwd: string, cmd: string, args: string[], o?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<RunResult>

/** An error with the HTTP status the server answers with (and the page, for a read a terminal made). */
export class StatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** git as Duet runs it: no locks taken for reads, no prompt, paths as written. */
export async function gitOut(run: Runner, cwd: string, args: string[], o: { allowFail?: boolean; timeoutMs?: number } = {}): Promise<string> {
  const res = await run(cwd, 'git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args], { timeoutMs: o.timeoutMs, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } })
  if (res.code !== 0 && !o.allowFail) throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${res.stderr.trim().slice(0, 400)}`)
  return res.stdout
}

export async function currentBranch(run: Runner, root: string): Promise<string | undefined> {
  const b = (await gitOut(run, root, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true })).trim()
  return b || undefined
}

export async function gitInfo(run: Runner, root: string): Promise<GitInfo> {
  const [branch, head, refs, wt, status, originHead] = await Promise.all([
    currentBranch(run, root),
    gitOut(run, root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true }),
    gitOut(run, root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(refname:short)%00%(upstream:short)%00%(committerdate:unix)', 'refs/heads', 'refs/remotes'], { allowFail: true }),
    gitOut(run, root, ['worktree', 'list', '--porcelain'], { allowFail: true }),
    gitOut(run, root, ['status', '--porcelain=v1', '-uall'], { allowFail: true }),
    gitOut(run, root, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], { allowFail: true }),
  ])
  const branches: GitInfo['branches'] = []
  for (const line of refs.split('\n')) {
    if (!line) continue
    const [full, short, upstream, date] = line.split('\0') as [string, string, string, string]
    if (full.endsWith('/HEAD')) continue
    branches.push({ name: short, remote: full.startsWith('refs/remotes/'), current: short === branch && full.startsWith('refs/heads/'), upstream: upstream || undefined, updated: Number(date) * 1000 })
  }
  const worktrees: GitInfo['worktrees'] = []
  let cur: GitInfo['worktrees'][number] | undefined
  for (const line of wt.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), current: false }
      cur.current = cur.path === root
      worktrees.push(cur)
    } else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5)
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (cur && line === 'bare') cur.bare = true
  }
  return {
    root,
    branch,
    head: head.trim() || undefined,
    branches,
    worktrees,
    defaultBase: pickDefaultBase(branches, originHead.trim(), branch),
    dirtyCount: status.split('\n').filter(Boolean).length,
  }
}

/** origin/HEAD first; else the usual trunk names. reviewr fell back the same way. */
function pickDefaultBase(branches: GitInfo['branches'], originHead: string, current?: string): string | undefined {
  const names = new Set(branches.map(b => b.name))
  const candidates = [originHead, 'origin/main', 'origin/master', 'origin/ktx', 'origin/develop', 'main', 'master', 'develop']
  return candidates.find(c => c && names.has(c) && c !== current)
}

/** The repo's files, tracked and untracked, ignored ones left out. */
export async function listFiles(run: Runner, root: string): Promise<string[]> {
  return (await gitOut(run, root, ['ls-files', '-co', '--exclude-standard'])).split('\n').filter(Boolean)
}

export type LogEntry = { sha: string; short: string; subject: string; author: string; date: number; refs: string }

export async function gitLog(run: Runner, root: string, ref = 'HEAD', limit = 60): Promise<LogEntry[]> {
  const out = await gitOut(run, root, ['log', `-n${limit}`, '--format=%H%x00%h%x00%s%x00%an%x00%ct%x00%D', ref, '--'], { allowFail: true })
  return out.split('\n').filter(Boolean).map(line => {
    const [sha, short, subject, author, date, refs] = line.split('\0') as [string, string, string, string, string, string]
    return { sha, short, subject, author, date: Number(date) * 1000, refs }
  })
}

export type GrepHit = { path: string; line: number; text: string }

/** A fixed-string search of the tree: rg, or git grep where rg is missing. */
export async function grep(run: Runner, root: string, query: string, limit = 400): Promise<GrepHit[]> {
  if (!query.trim()) return []
  const res = await run(root, 'rg', ['--line-number', '--no-heading', '--color=never', '--max-columns=300', '--smart-case', '--fixed-strings', '-m', '50', '--', query, '.'], { timeoutMs: 15_000 })
  // rg exits 1 for "no matches"; a missing rg (ENOENT) falls back to git grep.
  const rgWorked = res.code === 0 || (res.code === 1 && !/ENOENT|not found/i.test(res.stderr))
  const out = rgWorked ? res.stdout : await gitOut(run, root, ['grep', '-n', '-I', '-F', '--', query], { allowFail: true })
  const hits: GrepHit[] = []
  for (const line of out.split('\n')) {
    const m = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(line)
    if (!m) continue
    hits.push({ path: m[1]!, line: Number(m[2]), text: m[3]! })
    if (hits.length >= limit) break
  }
  return hits
}
