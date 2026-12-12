// The canvas tools' file and git access on the local server, and its maps as a MapStore of one workspace.
import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { ToolEnv } from '../../shared/canvasRun.ts'
import type { MapStore } from '../../shared/mapStore.ts'
import type { CanvasStore } from '../canvas/store.ts'
import { codeHere, listFilesSync, missingRefs } from '../git/repo.ts'

export const NODE_TOOL_ENV: ToolEnv = {
  path: { isAbsolute, relative, resolve },
  exists: async p => existsSync(p),
  listFiles: async root => listFilesSync(root),
  codeHere: async (cwd, home) => codeHere(cwd, home),
  missingRefs: async (root, source) => missingRefs(root, source),
}

export function localMapStore(store: CanvasStore, workspace: string): MapStore {
  return {
    list: async () => store.list(workspace),
    get: async name => store.get(workspace, name),
    threads: async name => store.threads(workspace, name),
    createDrawn: async (name, m) => store.createDrawn(workspace, name, m.diagram, m.title, m.context, m.by, m.note, m.code, m.patch, m.terminal),
    update: async (name, patch, by, note, baseRevision, terminal) => store.update(workspace, name, patch, by, note, baseRevision, terminal),
    addThreadItem: async (name, item) => store.addThreadItem(workspace, name, item),
  }
}
