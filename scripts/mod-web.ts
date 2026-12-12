// Copies the built page (dist/web) into mod/web, where the terminal mod finds the page it publishes as each
// repository's Duet artifact, with build.json naming the build by a hash of its files.
//   npm run build && npm run mod:web
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? filesUnder(p) : name === '.DS_Store' ? [] : [p]
  })
}

/** A hash of every file's path and bytes: the same build has the same hash wherever it is copied. */
export function buildHash(dir: string): string {
  const h = createHash('sha256')
  for (const f of filesUnder(dir).map(p => relative(dir, p)).sort()) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0')
  return h.digest('hex').slice(0, 16)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const src = fileURLToPath(new URL('../dist/web', import.meta.url))
  const dest = fileURLToPath(new URL('../mod/web', import.meta.url))
  if (!existsSync(join(src, 'index.html'))) throw new Error('dist/web has no build: run npm run build first')
  rmSync(dest, { recursive: true, force: true })
  cpSync(src, dest, { recursive: true })
  const files = filesUnder(dest)
  if (files.length > 250) throw new Error(`mod/web has ${files.length} files: an artifact takes 256 a publish`)
  writeFileSync(join(dest, 'build.json'), `${JSON.stringify({ hash: buildHash(src), files: files.length + 1 })}\n`)
  console.log(`mod/web: ${files.length + 1} files, build ${buildHash(src)}`)
}
