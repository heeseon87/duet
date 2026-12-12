import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { runCanvasTool, type ToolEnv } from '../shared/canvasRun.ts'
import { DbMapStore } from '../shared/dbMapStore.ts'
import { gitToolEnv, type GitRun } from '../shared/gitToolEnv.ts'
import { posixPath } from '../shared/posixPath.ts'
import type * as NodeEnv from '../server/agent/nodeToolEnv.ts'
import type { CanvasStore } from '../server/canvas/store.ts'
import { MemDb } from './memDb.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@duet', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim()
const gitRun: GitRun = async (cwd, args) => {
  try { return { ok: true, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } } catch { return { ok: false, out: '' } }
}
const modEnv: ToolEnv = gitToolEnv(gitRun, async p => existsSync(p), () => 1)

let env: typeof NodeEnv
let CanvasStoreClass: typeof CanvasStore

beforeAll(async () => {
  // util.ts reads DUET_HOME once, as it loads: set it before any server module.
  process.env.DUET_HOME = mkdtempSync(join(tmpdir(), 'duet-env-home-'))
  env = await import('../server/agent/nodeToolEnv.ts')
  CanvasStoreClass = (await import('../server/canvas/store.ts')).CanvasStore
})

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'duet-env-')))
  git(root, 'init', '-q', '-b', 'main')
  mkdirSync(join(root, 'src', 'order'), { recursive: true })
  writeFileSync(join(root, 'src', 'order', 'Order.kt'), 'class Order\n')
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'first')
  return { root, head: git(root, 'rev-parse', 'HEAD') }
}

describe('POSIX paths without node:path', () => {
  it('resolves and relates paths as node does', () => {
    for (const parts of [['/a/b', 'c'], ['/a/b', '../c'], ['/a/b', '/x/y'], ['/a/b/', './c/./d'], ['/a', '..', '..', 'b'], ['/a/b', '']]) {
      expect(posixPath.resolve(...parts), parts.join(' ')).toBe(posix.resolve(...parts))
    }
    for (const [from, to] of [['/ws', '/ws/a/b.kt'], ['/ws/a', '/ws/b'], ['/ws', '/ws'], ['/ws', '/other/x'], ['/ws/', '/ws/a']]) {
      expect(posixPath.relative(from!, to!), `${from} → ${to}`).toBe(posix.relative(from!, to!))
    }
    expect([posixPath.isAbsolute('/a'), posixPath.isAbsolute('a/b')]).toEqual([true, false])
  })
})

describe('the mod\'s git access', () => {
  it('finds the repository and its tree as the server does', async () => {
    const { root, head } = repo()
    const sub = join(root, 'src')
    expect(await modEnv.codeHere(sub)).toEqual({ ...(await env.NODE_TOOL_ENV.codeHere(sub))!, set: 1 })
    expect(await modEnv.codeHere(sub)).toMatchObject({ root, source: { kind: 'branch', base: head, compare: 'WORKTREE' } })
    expect(await modEnv.codeHere(mkdtempSync(join(tmpdir(), 'duet-nogit-')))).toBeUndefined()
    expect(await modEnv.codeHere(join(root, 'nope'))).toBeUndefined()
  })

  it('lists files and finds refs that are no commits here, as the server does', async () => {
    const { root, head } = repo()
    expect(await modEnv.listFiles(root)).toEqual(await env.NODE_TOOL_ENV.listFiles(root))
    const source = { kind: 'commits' as const, from: head, to: 'feedbeef' }
    expect(await modEnv.missingRefs(root, source)).toEqual(['feedbeef'])
    expect(await modEnv.missingRefs(root, source)).toEqual(await env.NODE_TOOL_ENV.missingRefs(root, source))
  })
})

describe('one set of canvas tools on both stores', () => {
  it('answers the same on the server\'s files and on an artifact db', async () => {
    const { root } = repo()
    const caller = { terminal: { id: 'term-0001', label: 'feat · term-000', cwd: join(root, 'src') } }
    const local = env.localMapStore(new CanvasStoreClass(() => undefined, () => undefined), root)
    const db = new DbMapStore(new MemDb(), async () => {})
    const calls: [Parameters<typeof runCanvasTool>[3], Record<string, unknown>][] = [
      ['canvas_create', { name: 'orders', diagram: 'class', title: '주문', note: '시작', elements: [{ id: 'Order', kind: 'class', files: ['Order.kt'] }] }],
      ['canvas_update', { name: 'orders', note: '결제', elements: [{ id: 'Pay', kind: 'class' }], relations: [{ from: 'Order', to: 'Pay' }] }],
      ['canvas_list', {}],
      ['canvas_reply', { name: 'orders', threadId: 'none', text: '봤어' }],
    ]
    for (const [name, args] of calls) {
      const [a, b] = [await runCanvasTool(local, env.NODE_TOOL_ENV, root, name, args, caller), await runCanvasTool(db, modEnv, root, name, args, caller)]
      expect(b, name).toEqual(a)
    }
    // The file named by its end alone is found in the repository on both.
    expect((await db.get('orders')).map.elements.find(e => e.id === 'Order')?.files).toEqual(['src/order/Order.kt'])
    const read = await runCanvasTool(db, modEnv, root, 'canvas_read', { name: 'orders' }, caller)
    expect(read.text.startsWith('rev 2\n')).toBe(true)
    expect(read.text).toContain('Open threads:')
  })

  it('says why, in a tool error, when the map is not there', async () => {
    const db = new DbMapStore(new MemDb(), async () => {})
    expect(await runCanvasTool(db, modEnv, '/ws', 'canvas_read', { name: 'none' })).toEqual({ isError: true, text: 'none 지도가 없어' })
  })
})
