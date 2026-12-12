// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/posixPath.ts: run `npm run mod:shared` after changing it.
// The path operations the canvas tools need, for runtimes without node:path (the terminal mod). POSIX paths only.

export type PathOps = {
  isAbsolute(p: string): boolean
  resolve(...parts: string[]): string
  relative(from: string, to: string): string
}

function normalize(p: string): string {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return `/${out.join('/')}`
}

export const posixPath: PathOps = {
  isAbsolute: p => p.startsWith('/'),
  /** Like node's, except that with no absolute part it starts at `/`: the tools always pass an absolute base first. */
  resolve(...parts) {
    let at = ''
    for (const p of parts) if (p) at = p.startsWith('/') ? p : `${at}/${p}`
    return normalize(at)
  },
  relative(from, to) {
    const a = normalize(from).split('/').filter(Boolean), b = normalize(to).split('/').filter(Boolean)
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/')
  },
}
