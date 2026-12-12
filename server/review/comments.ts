import { join } from 'node:path'
import type { ReviewComment } from '../../shared/protocol.ts'
export { reviewPrompt, sourceKey } from '../../shared/review.ts'
import { DUET_HOME, readJson, slugOf, writeJson } from '../util.ts'

type Book = Record<string, ReviewComment[]>

const file = (workspace: string) => join(DUET_HOME, 'reviews', `${slugOf(workspace)}.json`)

export function readComments(workspace: string, key: string): ReviewComment[] {
  return readJson<Book>(file(workspace), {})[key] ?? []
}

export function writeComments(workspace: string, key: string, comments: ReviewComment[]): void {
  const book = readJson<Book>(file(workspace), {})
  if (comments.length) book[key] = comments
  else delete book[key]
  writeJson(file(workspace), book)
}
