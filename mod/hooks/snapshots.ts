// The maps' code, uploaded to the artifact's db after a main turn, so the page's review and code pane can read it
// with no Duet server and no terminal: one upload at a time, in the background, and only for code that changed.
import type { EngineInterface } from 'claude-code'
import type { Db } from './shared/artifactDb'
import { takeSnapshot, uploadSnapshot, type SnapshotGit } from './shared/codeSnapshot'
import type { MapStore } from './shared/mapStore'
import { absoluteRef, refBase } from './shared/mapFiles'

/** Git and the files through the engine: git as the server runs it, its output cut at the runner's 4 MiB. */
export function snapshotGit($: EngineInterface): SnapshotGit {
  return {
    async run(root, args) {
      const r = await $.process.run(['git', '-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args], { cwd: root, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 60_000 })
      return { ok: r.exitCode === 0, out: r.stdout, cut: Boolean(r.isStdoutTruncated) }
    },
    async readText(abs) {
      try { return await $.fs.read(abs) } catch { return undefined }
    },
    async realPath(abs) {
      const r = await $.process.run(['realpath', abs], { timeoutMs: 10_000 })
      return r.exitCode === 0 ? r.stdout.trim() : undefined
    },
    async size(abs) {
      try {
        const s = await $.fs.stat(abs)
        return s.kind === 'file' ? s.size : undefined
      } catch {
        return undefined
      }
    },
  }
}

export type Uploader = { isRunning: boolean; isWanted: boolean }

/**
 * Uploads the code of every map bound to code that is on this computer, after a turn: one run at a time, and a turn
 * that ends while one runs asks for one more run after it. `note` hears what failed; nothing waits on it.
 */
export async function uploadCode(u: Uploader, o: { store: MapStore; db: Db; workspace: string; by: { terminal: string; label: string }; git: SnapshotGit; exists: (p: string) => Promise<boolean>; note: (s: string) => void }) {
  if (u.isRunning) {
    u.isWanted = true
    return
  }
  u.isRunning = true
  try {
    do {
      u.isWanted = false
      for (const m of await o.store.list()) {
        if (!m.code || !(await o.exists(m.code.root))) continue
        try {
          const { map } = await o.store.get(m.name)
          const base = refBase(o.workspace, m.code.root)
          const parts = [...new Set(map.elements.flatMap(e => e.files ?? []).map(r => absoluteRef(base, r)))]
            .filter(abs => abs.startsWith(m.code!.root + '/')).map(abs => abs.slice(m.code!.root.length + 1))
          const snap = await takeSnapshot(o.git, { root: m.code.root, workspace: o.workspace, source: m.code.source, parts })
          if (snap) await uploadSnapshot(o.db, m.name, snap, o.by)
        } catch (e) {
          o.note(`지도 "${m.title}"의 코드를 올리지 못했어: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    } while (u.isWanted)
  } finally {
    u.isRunning = false
  }
}
