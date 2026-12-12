import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeDiff } from '../server/git/diff.ts'
import { chunkText, codePath, isSecret, readBody, snapshotDiff, snapshotText, takeSnapshot, uploadSnapshot, type SnapshotGit } from '../shared/codeSnapshot.ts'
import { MemDb } from './memDb.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })

/** The mod's runner, with node: what `$.process.run` and `$.fs` give it. */
const nodeGit = (cap = 4 * 1024 * 1024): SnapshotGit => ({
  async run(root, args) {
    try {
      const out = execFileSync('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      return { ok: true, out: out.slice(0, cap), cut: out.length > cap }
    } catch (e) {
      const out = String((e as { stdout?: string }).stdout ?? '')
      return { ok: false, out: out.slice(0, cap), cut: out.length > cap }
    }
  },
  async readText(abs) { try { return readFileSync(abs, 'utf8') } catch { return undefined } },
  async size(abs) { try { return statSync(abs).size } catch { return undefined } },
  async realPath(abs) { try { return realpathSync(abs) } catch { return undefined } },
})

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'duet-snap-'))
  sh(root, 'init', '-q')
  sh(root, 'config', 'user.email', 't@t'); sh(root, 'config', 'user.name', 't')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/Order.kt'), 'class Order {\n  val id = 1\n}\n')
  writeFileSync(join(root, 'src/Pay.kt'), 'class Pay\n')
  writeFileSync(join(root, '.env'), 'TOKEN=old\n')
  sh(root, 'add', '-A'); sh(root, 'commit', '-qm', 'init')
  const base = sh(root, 'rev-parse', 'HEAD').trim()
  writeFileSync(join(root, 'src/Order.kt'), 'class Order {\n  val id = 2\n  // 주문 🧾\n}\n')
  writeFileSync(join(root, '.env'), 'TOKEN=secret\n')
  writeFileSync(join(root, 'src/New.kt'), 'class New\n')
  writeFileSync(join(root, 'logo.bin'), Buffer.from([1, 0, 2, 0]))
  return { root, base }
}

describe('a code snapshot', () => {
  it('gives the review what the server gives, secrets left out', async () => {
    const { root, base } = repo()
    const source = { kind: 'branch' as const, base, compare: 'WORKTREE' }
    const snap = (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: ['src/Pay.kt'] }))!
    const db = new MemDb()
    const head = await uploadSnapshot(db, 'orders', snap, { terminal: 'T1', label: 'duet · T1' }, 5)
    if (typeof head === 'string') throw new Error(head)
    const body = await readBody(db, 'orders', head)
    const server = await computeDiff(root, source, { ignoreWhitespace: true })
    const fromSnapshot = snapshotDiff(head, body)
    const withoutSecret = server.files.filter(f => f.path !== '.env')
    expect(fromSnapshot.files).toEqual(withoutSecret)
    expect({ ...fromSnapshot, files: [], generatedAt: 0 }).toEqual({ ...server, files: [], generatedAt: 0 })
    expect(head.skipped).toEqual([{ path: '.env', reason: 'secret' }])
    expect(JSON.stringify(body)).not.toContain('TOKEN=')
    // Both sides of a changed file, the map's own file, and the untracked text; no binary.
    expect(snapshotText(head, body, 'WORKTREE', 'src/Order.kt')).toContain('주문 🧾')
    expect(snapshotText(head, body, base, 'src/Order.kt')).toContain('val id = 1')
    expect(snapshotText(head, body, 'WORKTREE', 'src/Pay.kt')).toBe('class Pay\n')
    expect(Object.keys(body.texts).some(k => k.endsWith('logo.bin'))).toBe(false)
    expect(snapshotDiff(head, body, 'src/Order.kt').files.map(f => f.path)).toEqual(['src/Order.kt'])
  })

  it('uploads nothing when nothing changed, and drops the old chunks when something did', async () => {
    const { root, base } = repo()
    const source = { kind: 'branch' as const, base, compare: 'WORKTREE' }
    const db = new MemDb()
    const by = { terminal: 'T1', label: 'T1' }
    const first = await uploadSnapshot(db, 'm', (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: [] }))!, by)
    expect(await uploadSnapshot(db, 'm', (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: [] }))!, by)).toBe('same')
    writeFileSync(join(root, 'src/Pay.kt'), 'class Pay(val amount: Int)\n')
    const second = await uploadSnapshot(db, 'm', (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: [] }))!, by)
    if (typeof first === 'string' || typeof second === 'string') throw new Error('no upload')
    expect(second.gen).not.toBe(first.gen)
    const chunks = await db.query<{ gen: string }>('code/m/chunks')
    expect(chunks.every(c => c.data.gen === second.gen)).toBe(true)
    expect((await db.get(codePath('m')))!.data).toEqual(second)
  })

  it('asks file by file when the whole diff is longer than the runner keeps', async () => {
    const { root, base } = repo()
    const source = { kind: 'branch' as const, base, compare: 'WORKTREE' }
    const whole = (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: [] }))!
    const cut = (await takeSnapshot(nodeGit(300), { root, workspace: root, source, parts: [] }))!
    expect(cut.body.raw).toBe(whole.body.raw)
  })

  it('keeps what is outside the repository, or a secret under another name, out', async () => {
    const { root, base } = repo()
    const away = mkdtempSync(join(tmpdir(), 'duet-away-'))
    writeFileSync(join(away, 'notes.txt'), 'PRIVATE outside\n')
    symlinkSync(join(away, 'notes.txt'), join(root, 'src/notes.txt'))
    symlinkSync(join(root, '.env'), join(root, 'src/config.txt'))
    symlinkSync('../src/Order.kt', join(root, 'src/Same.kt'))
    const source = { kind: 'branch' as const, base, compare: 'WORKTREE' }
    const snap = (await takeSnapshot(nodeGit(), { root, workspace: root, source, parts: ['.env', '../outside.txt', `${away}/notes.txt`, 'src/../.env', 'src/notes.txt'] }))!
    const all = JSON.stringify(snap.body)
    expect(all).not.toContain('PRIVATE')
    expect(all).not.toContain('TOKEN=')
    // A link that stays in the repository is read as the file it leads to.
    expect(snap.body.untracked.find(u => u.path === 'src/Same.kt')?.text).toContain('주문')
  })

  it('cuts text where its JSON fits a document, keeping Korean and emoji whole', () => {
    const text = '가나다🧾"\n'.repeat(20_000)
    const chunks = chunkText(text, 10_000)
    expect(chunks.join('')).toBe(text)
    for (const c of chunks) {
      expect(Buffer.byteLength(JSON.stringify(c)) - 2).toBeLessThanOrEqual(10_000)
      expect(/^[\udc00-\udfff]/.test(c)).toBe(false)
    }
  })

  it('takes .env files and keys for secrets', () => {
    expect(['.env', 'app/.env.local', 'certs/server.pem', 'id_ed25519', 'deploy.key'].every(isSecret)).toBe(true)
    expect(['env.ts', 'src/keyboard.ts', 'README.md'].some(isSecret)).toBe(false)
  })
})
