// The PR reads of shared/pr.ts, run by the server.
import { nodeRunner } from '../util.ts'
import * as shared from '../../shared/pr.ts'

export { normalizeAzure, normalizeGitlab, providerOf, type PrListItem, type Provider, type PullRequest } from '../../shared/pr.ts'

export const prView = (root: string, number?: number) => shared.prView(nodeRunner, root, number)
export const prList = (root: string) => shared.prList(nodeRunner, root)
export const prDiff = (root: string, number: number) => shared.prDiff(nodeRunner, root, number)
