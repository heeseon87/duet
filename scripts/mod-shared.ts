// Copies the shared modules the terminal mod needs into mod/hooks/shared: the mod ships as the mod folder alone,
// so it cannot import ../../shared.
//   npm run mod:shared        (tests/mod.test.ts fails while a copy is out of date)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const MOD_SHARED = ['canvas', 'protocol', 'side', 'mapStore', 'artifactDb', 'dbMapStore', 'mapFiles', 'codeSource', 'posixPath', 'canvasRun', 'gitToolEnv', 'mailbox', 'prompt', 'diff', 'codeSnapshot', 'mapOps', 'gitReads', 'pr', 'terminalReads', 'importMaps'] as const

/** The copy of one shared module: imports lose their .ts ending, which the mod's compiler settings refuse. */
export function modShared(name: (typeof MOD_SHARED)[number]): string {
  const src = readFileSync(new URL(`../shared/${name}.ts`, import.meta.url), 'utf8')
  const body = src.replace(/(from '\.\/[A-Za-z]+)\.ts'/g, "$1'")
  // The root tsc checks shared/ already; the mod's stricter settings (noUncheckedIndexedAccess, no timers in its
  // lib) would only repeat that check with other rules. Importers still see the copy's types.
  return `// @ts-nocheck\n// Written by scripts/mod-shared.ts from shared/${name}.ts: run \`npm run mod:shared\` after changing it.\n${body}`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = new URL('../mod/hooks/shared/', import.meta.url)
  mkdirSync(dir, { recursive: true })
  for (const name of MOD_SHARED) {
    const missing = /from '\.\/([A-Za-z]+)\.ts'/g
    for (const m of readFileSync(new URL(`../shared/${name}.ts`, import.meta.url), 'utf8').matchAll(missing)) {
      if (!(MOD_SHARED as readonly string[]).includes(m[1]!)) throw new Error(`shared/${name}.ts imports ./${m[1]}.ts, which is not in MOD_SHARED`)
    }
    writeFileSync(new URL(`${name}.ts`, dir), modShared(name))
  }
}
