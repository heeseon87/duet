// @ts-nocheck
// Written by scripts/mod-shared.ts from shared/mapStore.ts: run `npm run mod:shared` after changing it.
// The maps of one workspace, as the canvas tools see them: the same operations whether the maps live in files
// beside the local server or in an artifact's database that a terminal reaches over MCP.
import type { CanvasMap, CanvasPatch } from './canvas'
import type { CanvasSummary, CanvasThread, MapCode } from './protocol'

export type MapHead = { revision: number; map: CanvasMap; updated: number; code?: MapCode }

export type Created = { ok: true; cur: MapHead; changes: string[]; notes: string[] } | { ok: false; errors: string[]; notes: string[] }
export type Updated = { ok: true; revision: number; changes: string[]; notes: string[] } | { ok: false; errors: string[]; notes: string[]; revision: number }

export type NewMap = {
  diagram: 'class' | 'sequence'
  title: string
  context?: string
  by: 'agent' | 'person'
  note?: string
  code?: MapCode
  patch?: CanvasPatch
  terminal?: string
}

export type ThreadItemInput = { threadId?: string; target: string; who: 'person' | 'agent'; text: string; terminal?: string; messageId?: string }

/** One workspace's maps. Every call may wait on the network; a call that fails throws a MapStoreError. */
export interface MapStore {
  list(): Promise<CanvasSummary[]>
  get(name: string): Promise<MapHead>
  threads(name: string): Promise<CanvasThread[]>
  /** Nothing is written when the drawing does not validate. */
  createDrawn(name: string, made: NewMap): Promise<Created>
  /** Nothing is written when the result does not validate; a patch that changes nothing makes no revision. */
  update(name: string, patch: CanvasPatch, by: 'agent' | 'person', note?: string, baseRevision?: number, terminal?: string): Promise<Updated>
  addThreadItem(name: string, item: ThreadItemInput): Promise<CanvasThread>
}

export type MapStoreErrorCode = 'bad_name' | 'not_found' | 'exists' | 'conflict' | 'too_large' | 'invalid'

/** `message` is for the person or the agent, in the app's words. */
export class MapStoreError extends Error {
  constructor(readonly code: MapStoreErrorCode, message: string) {
    super(message)
    this.name = 'MapStoreError'
  }
}

export const MAP_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function checkName(name: string): void {
  if (!MAP_NAME.test(name)) throw new MapStoreError('bad_name', `지도 이름은 소문자·숫자·-·_만 쓸 수 있어: ${name}`)
}
