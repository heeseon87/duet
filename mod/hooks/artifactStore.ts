// The maps of one workspace in its Duet artifact, reached through the session's claude-artifacts MCP server.
// Only an interactive session has that server: `claude -p` and SDK sessions cannot reach it.
import type { EngineInterface } from 'claude-code'
import { mcpDb, type McpReply } from './shared/artifactDb'
import { DbMapStore } from './shared/dbMapStore'

export const ARTIFACTS = 'claude-artifacts'

export function artifactStore($: EngineInterface, slug: string): DbMapStore {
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
  const sleep = (ms: number) => $.clock.sleep(ms)
  return new DbMapStore(mcpDb(call, sleep), sleep)
}
