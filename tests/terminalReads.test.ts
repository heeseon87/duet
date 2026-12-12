import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fitList, READ_MAX_BYTES, runRead, type ReadEnv } from '../shared/terminalReads.ts'
import { nodeRunner } from '../server/util.ts'
import { StatusError } from '../shared/gitReads.ts'
import { gitToolEnv } from '../shared/gitToolEnv.ts'

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'duet-reads-')))
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/order.ts'), 'export const retryCount = 3\n')
  writeFileSync(join(root, '.env'), 'TOKEN=retryCount-secret\n')
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(READ_MAX_BYTES + 10))
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  return root
}

function envOf(root: string, roots = [root]): ReadEnv & { uploads: number } {
  const env = {
    uploads: 0,
    run: nodeRunner,
    git: {
      run: async (cwd: string, args: string[]) => {
        const r = await nodeRunner(cwd, 'git', args)
        return { ok: r.code === 0, out: r.stdout }
      },
      readText: async (abs: string) => { try { return readFileSync(abs, 'utf8') } catch { return undefined } },
      size: async (abs: string) => { try { return statSync(abs).size } catch { return undefined } },
      realPath: async (abs: string) => { try { return realpathSync(abs) } catch { return undefined } },
    },
    roots: async () => roots,
    upload: async () => { env.uploads++ },
    workspace: async () => root,
    tools: gitToolEnv(async (cwd, args) => {
      const r = await nodeRunner(cwd, 'git', args)
      return { ok: r.code === 0, out: r.stdout }
    }, async p => existsSync(p)),
  }
  return env
}

describe('terminal reads for the artifact page', () => {
  it('reads only a tree the terminal knows', async () => {
    const root = repo()
    const e = await runRead(envOf(root, ['/elsewhere']), root, { read: 'files' }).catch(x => x)
    expect(e).toBeInstanceOf(StatusError)
    expect((e as StatusError).status).toBe(404)
  })

  it('lists, searches and reads files without the secrets', async () => {
    const root = repo()
    const env = envOf(root)
    const files = (await runRead(env, root, { read: 'files' })).value as string[]
    expect(files).toContain('src/order.ts')
    expect(files).not.toContain('.env')
    const hits = (await runRead(env, root, { read: 'grep', q: 'retryCount' })).value as { path: string }[]
    expect(hits.map(h => h.path)).toEqual(['src/order.ts'])
    expect((await runRead(env, root, { read: 'file', ref: 'HEAD', path: 'src/order.ts' })).value).toEqual({ exists: true, text: 'export const retryCount = 3\n' })
    expect((await runRead(env, root, { read: 'file', ref: 'WORKTREE', path: '.env' })).value).toEqual({ exists: false, text: '' })
    expect((await runRead(env, root, { read: 'file', ref: 'HEAD', path: '.env' })).value).toEqual({ exists: false, text: '' })
    expect((await runRead(env, root, { read: 'file', ref: 'WORKTREE', path: '../x' })).value).toEqual({ exists: false, text: '' })
  })

  it('does not follow a link out of the repository', async () => {
    const root = repo()
    const out = mkdtempSync(join(tmpdir(), 'duet-out-'))
    writeFileSync(join(out, 'key.txt'), 'outside')
    symlinkSync(join(out, 'key.txt'), join(root, 'link.txt'))
    expect((await runRead(envOf(root), root, { read: 'file', ref: 'WORKTREE', path: 'link.txt' })).value).toEqual({ exists: false, text: '' })
  })

  it('says a file is too large instead of sending it', async () => {
    const root = repo()
    const v = (await runRead(envOf(root), root, { read: 'file', ref: 'WORKTREE', path: 'big.txt' })).value as { text: string; note?: string }
    expect(v.text).toBe('')
    expect(v.note).toMatch(/너무 커서/)
    const h = (await runRead(envOf(root), root, { read: 'file', ref: 'HEAD', path: 'big.txt' })).value as { note?: string }
    expect(h.note).toMatch(/너무 커서/)
  })

  it('refuses an unsafe ref, and reads the log and the branches', async () => {
    const root = repo()
    const env = envOf(root)
    await expect(runRead(env, root, { read: 'log', ref: '--output=/tmp/x' })).rejects.toMatchObject({ status: 400 })
    await expect(runRead(env, root, { read: 'file', ref: '-p', path: 'src/order.ts' })).rejects.toMatchObject({ status: 400 })
    const log = (await runRead(env, root, { read: 'log', limit: 5 })).value as { subject: string }[]
    expect(log.map(l => l.subject)).toEqual(['first'])
    const info = (await runRead(env, root, { read: 'info' })).value as { root: string; branches: unknown[] }
    expect(info.root).toBe(root)
    expect(info.branches.length).toBe(1)
  })

  it('uploads on request, in any tree', async () => {
    const env = envOf('/a', [])
    await runRead(env, '/b', { read: 'upload' })
    expect(env.uploads).toBe(1)
  })

  it('cuts a list to fit one document', () => {
    const items = Array.from({ length: 100 }, (_, i) => `file-${i}`)
    expect(fitList(items)).toEqual({ value: items })
    const cut = fitList(items, 200)
    expect(cut.cut).toBe(true)
    expect(JSON.stringify(cut.value).length).toBeLessThanOrEqual(200)
  })
})
