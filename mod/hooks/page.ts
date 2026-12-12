// Each repository's Duet artifact: made on the first /duet there, its page uploaded from the build this mod carries
// (mod/web), and bound to the repository's folder in $DUET_HOME/artifacts.json so the map tools write to its db.
import type { EngineInterface } from 'claude-code'
import { ARTIFACTS } from './artifactStore'
import { artifactFor, filesToPublish, PAGE_CAPABILITIES, placeholderPage, replyJson, withArtifact, withPageRules } from './duet'
import { blockOf, summaryOf, type McpReply } from './shared/artifactDb'

export type PageStart =
  | { kind: 'bound'; slug: string; isNew: boolean; upload?: Promise<string>; warning?: string }
  | { kind: 'skipped'; why: string }

async function tool($: EngineInterface, name: string, args: Record<string, unknown>): Promise<McpReply> {
  const c = await $.mcp.connect(ARTIFACTS)
  if (!c.isConnected) throw new Error(`${ARTIFACTS}에 연결하지 못했어: ${c.reason}: ${c.message}`)
  return await $.mcp.call(c.server, name, args) as McpReply
}

async function git($: EngineInterface, cwd: string, args: string[]): Promise<string | undefined> {
  const r = await $.process.run(['git', ...args], { cwd, timeoutMs: 15_000 })
  return r.exitCode === 0 ? r.stdout.trim() : undefined
}

async function readTable($: EngineInterface, path: string): Promise<unknown> {
  if (!(await $.fs.exists(path))) return {}
  return JSON.parse(await $.fs.read(path)) as unknown
}

/** The build the mod carries, by the hash `npm run mod:web` wrote beside it. */
async function localBuild($: EngineInterface): Promise<{ dir: string; hash: string } | undefined> {
  const dir = `${$.plugin.root}/web`
  if (!(await $.fs.exists(`${dir}/build.json`))) return undefined
  const { hash } = JSON.parse(await $.fs.read(`${dir}/build.json`)) as { hash?: unknown }
  return typeof hash === 'string' ? { dir, hash } : undefined
}

/** The build the artifact serves now; none when its page is still the placeholder. */
async function remoteBuild($: EngineInterface, slug: string): Promise<string | undefined> {
  const r = await tool($, 'read_file', { slug, path: 'build.json' })
  if (r.isError) return undefined
  try { return (JSON.parse(blockOf(r, summaryOf(r))) as { hash?: string }).hash } catch { return undefined }
}

const COPY = '.duet-web'

/**
 * Where the build is copied for an upload. An artifacts tool sends only files the session may read: those under the
 * folder it started in, which a plugin's folder is not, nor a git folder above that folder (a session in a
 * subfolder, a worktree). So the git folder when it is inside the session's folder, else a folder there that git is
 * told to leave out.
 */
async function copyPlace($: EngineInterface, cwd: string): Promise<string> {
  const gitDir = await git($, cwd, ['rev-parse', '--absolute-git-dir'])
  if (gitDir?.startsWith(`${cwd}/`)) return `${gitDir}/duet-web`
  const common = await git($, cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common) {
    const exclude = `${common}/info/exclude`
    const had = (await $.fs.exists(exclude)) ? await $.fs.read(exclude) : ''
    if (!had.split('\n').includes(`${COPY}/`)) {
      await $.process.run(['mkdir', '-p', `${common}/info`], { cwd })
      await $.fs.write(exclude, `${had}${had && !had.endsWith('\n') ? '\n' : ''}# Duet copies its page here for a moment to upload it\n${COPY}/\n`)
    }
  }
  return `${cwd}/${COPY}`
}

/** Uploads the build from a copy that goes once the upload is done; resolves to the artifact's link. */
async function upload($: EngineInterface, cwd: string, slug: string, build: { dir: string }): Promise<string> {
  const dest = await copyPlace($, cwd)
  await $.process.run(['rm', '-r', '-f', dest], { cwd })
  const copied = await $.process.run(['cp', '-R', `${build.dir}/`, dest], { cwd, timeoutMs: 60_000 })
  if (copied.exitCode !== 0) throw new Error(`빌드를 복사하지 못했어: ${copied.stderr.slice(0, 200)}`)
  try {
    const found = await $.process.run(['find', dest, '-type', 'f'], { cwd })
    const files = filesToPublish(found.stdout, dest)
    const { version } = replyJson(await tool($, 'get_artifact', { slug })) as { version: string }
    const done = replyJson(await tool($, 'publish_files', { slug, base_version: version, mode: 'replace', files, label: 'Duet 화면' }))
    return String(done.url ?? '')
  } finally {
    await $.process.run(['rm', '-r', '-f', dest], { cwd })
  }
}

/** Adds what the artifact's declaration lacks for this mod; declaring again keeps its files and its data. */
async function declare($: EngineInterface, slug: string): Promise<void> {
  const d = replyJson(await tool($, 'read_declaration', { slug })) as { capabilities?: unknown; version?: string; read?: string }
  const next = withPageRules(d.capabilities)
  if (!next) return
  // A public artifact needs its title as well: leave it as it is rather than guess.
  if (d.read === 'public') throw new Error('공개된 아티팩트라 선언을 바꾸지 않았어')
  const shared = d.read === 'users' || d.read === 'org' ? { shared_live: d.read } : {}
  replyJson(await tool($, 'declare_capabilities', { slug, base_version: d.version, capabilities: next, ...shared }))
}

/**
 * Binds the repository `cwd` is in to its Duet artifact, making one when there is none, and starts the upload of
 * the page when the artifact does not serve this mod's build. Only the making is waited for: the upload takes a
 * minute or two and runs on.
 */
export async function startPage($: EngineInterface, cwd: string, duetHome: string): Promise<PageStart> {
  const build = await localBuild($)
  const tablePath = `${duetHome}/artifacts.json`
  const bound = artifactFor(cwd, await readTable($, tablePath))
  if (bound) {
    // Before the upload, which publishes on the version this leaves.
    const warning = await declare($, bound.slug).then(() => undefined, (e: unknown) => `Duet 아티팩트의 db 규칙을 고치지 못했어: ${e instanceof Error ? e.message : String(e)}`)
    const upload$ = build && remoteBuild($, bound.slug).then(hash => (hash === build.hash ? '' : upload($, cwd, bound.slug, build)))
    return { kind: 'bound', slug: bound.slug, isNew: false, upload: upload$, ...(warning ? { warning } : {}) }
  }
  if (!build) return { kind: 'skipped', why: '이 mod에는 올릴 Duet 화면(mod/web)이 없어' }
  const root = await git($, cwd, ['rev-parse', '--show-toplevel'])
  if (!root) return { kind: 'skipped', why: 'git 저장소 밖이야' }
  const name = root.slice(root.lastIndexOf('/') + 1)
  const made = replyJson(await tool($, 'publish_version', { title: `Duet · ${name}`, icon: 'map', content: placeholderPage(name) })) as { slug: string; version: string }
  await tool($, 'declare_capabilities', { slug: made.slug, base_version: made.version, capabilities: PAGE_CAPABILITIES }).then(replyJson)
  // Read again just before writing: another terminal may have bound another repository meanwhile.
  await $.fs.write(tablePath, `${JSON.stringify(withArtifact(await readTable($, tablePath), root, made.slug), null, 2)}\n`)
  return { kind: 'bound', slug: made.slug, isNew: true, upload: upload($, cwd, made.slug, build) }
}
