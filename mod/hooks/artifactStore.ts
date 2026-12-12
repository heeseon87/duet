// A workspace's Duet artifact, reached through the session's claude-artifacts MCP server: its maps, and the
// person's mailbox in it. Only an interactive session has that server: `claude -p` and SDK sessions cannot reach it.
import type { EngineInterface } from 'claude-code'
import { mcpDb, type Db, type McpReply } from './shared/artifactDb'
import { DbMapStore } from './shared/dbMapStore'
import { Mailbox } from './shared/mailbox'

export const ARTIFACTS = 'claude-artifacts'

/** One artifact's db; `retries` as `mcpDb` takes it. */
export function artifactDb($: EngineInterface, slug: string, retries?: number): Db {
  let server: Promise<string> | undefined
  const connect = () => server ??= $.mcp.connect(ARTIFACTS).then(c => {
    if (!c.isConnected) {
      server = undefined
      throw new Error(`${ARTIFACTS}에 연결하지 못했어: ${c.reason}: ${c.message}`)
    }
    return c.server
  })
  const call = async (tool: string, args: Record<string, unknown>): Promise<McpReply> =>
    $.mcp.call(await connect(), tool, { slug, ...args }) as Promise<McpReply>
  return mcpDb(call, ms => $.clock.sleep(ms), retries)
}

export function artifactStore($: EngineInterface, slug: string): DbMapStore {
  return new DbMapStore(artifactDb($, slug), ms => $.clock.sleep(ms))
}

/**
 * The person's mailbox in the artifact. `poll` reads it with one try a call, since the poll keeps its own pace and
 * slows down itself after a rate limit; `box` writes (takes, reports) with retries, so an answer is not lost to a
 * passing error.
 */
export async function artifactMailbox($: EngineInterface, slug: string): Promise<{ box: Mailbox; poll: Mailbox; db: Db }> {
  const db = artifactDb($, slug)
  const me = await db.whoami()
  return { box: new Mailbox(db, me), poll: new Mailbox(artifactDb($, slug, 0), me), db }
}
