// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/terminalReads.ts: run `npm run mod:shared` after changing it.
// The repository reads Duet's artifact page asks a terminal's mod for (`op: 'git'` mail): the server's `/api/git/*`
// answers, made in the terminal's own tree. A read runs only in a tree the terminal knows (its workspace, or the code
// a map of this artifact is bound to), never in a folder the mail names, and it keeps the snapshot's boundaries:
// no secret file is read, listed or searched, and a file is read only inside its repository.
import { isSafeRef } from './codeSource'
import { bytesOf, isSecret, readAt, worktreeReader, type SnapshotGit } from './codeSnapshot'
import { gitInfo, gitLog, grep, listFiles, StatusError, type Runner } from './gitReads'
import type { ToolEnv } from './canvasRun'
import type { GitRead, OpResult } from './mailbox'
import { prList, prView } from './pr'

/** A read's answer goes on its mail: well under one document (DOC_MAX), the rest of the mail included. */
export const READ_MAX_BYTES = 180_000

export type ReadEnv = {
  run: Runner
  git: SnapshotGit
  /** The trees this terminal reads: its workspace's, and the bound code of the artifact's maps that is on this computer. */
  roots(): Promise<string[]>
  /** Uploads the maps' code now (one upload at a time). */
  upload(): Promise<void>
  /** The artifact's workspace on this computer: a map made from the page binds its tree, as one made here does. */
  workspace(): Promise<string | undefined>
  /** Git where the canvas tools run: a new map's code, and the code a map is bound to. */
  tools: ToolEnv
}

/** A list cut to fit READ_MAX_BYTES as JSON. */
export function fitList<T>(items: T[], max = READ_MAX_BYTES): { value: T[]; cut?: boolean } {
  let bytes = 2
  for (let i = 0; i < items.length; i++) {
    bytes += bytesOf(JSON.stringify(items[i])) + 1
    if (bytes > max) return { value: items.slice(0, i), cut: true }
  }
  return { value: items }
}

/** Answers one read in `root`; throws a StatusError the page answers with. */
export async function runRead(env: ReadEnv, root: string, r: GitRead): Promise<OpResult> {
  if (r.read === 'upload') {
    await env.upload()
    return {}
  }
  if (!(await env.roots()).includes(root)) throw new StatusError(404, '이 터미널은 그 저장소를 읽지 않아. 그 저장소에서 연 터미널을 골라 줘.')
  switch (r.read) {
    case 'info': return { value: await gitInfo(env.run, root) }
    case 'files': return fitList((await listFiles(env.run, root)).filter(p => !isSecret(p)))
    case 'log': {
      const ref = r.ref ?? 'HEAD'
      if (!isSafeRef(ref)) throw new StatusError(400, 'bad ref')
      return fitList(await gitLog(env.run, root, ref, Math.min(Math.max(1, r.limit ?? 60), 300)))
    }
    case 'grep': return fitList((await grep(env.run, root, r.q)).filter(h => !isSecret(h.path)))
    case 'prs': return { value: await prList(env.run, root) }
    case 'pr': {
      const pr = await prView(env.run, root, r.number)
      // A PR's body and comments are the host's text: one too long for a mail is cut, not refused.
      return { value: { pr: pr && bytesOf(JSON.stringify(pr)) > READ_MAX_BYTES ? { ...pr, body: pr.body.slice(0, 20_000), comments: pr.comments.slice(-30), reviews: pr.reviews.slice(-30) } : pr } }
    }
    case 'file': {
      if (r.ref !== 'WORKTREE' && !isSafeRef(r.ref)) throw new StatusError(400, 'bad ref')
      const worktree = await worktreeReader(env.git, root, READ_MAX_BYTES)
      if (r.ref === 'WORKTREE' && (await worktree(r.path))?.large) return { value: { exists: true, text: '', note: '이 파일은 너무 커서 아티팩트 화면에 보여 주지 않아.' } }
      const text = await readAt(env.git, root, r.ref, r.path, worktree)
      if (text !== undefined && bytesOf(text) > READ_MAX_BYTES) return { value: { exists: true, text: '', note: '이 파일은 너무 커서 아티팩트 화면에 보여 주지 않아.' } }
      return { value: text === undefined ? { exists: false, text: '' } : { exists: true, text } }
    }
  }
}
