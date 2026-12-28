import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import {
  matchesQuantity, structuredPage, structuredRequest, validCriteria, type StructuredPage, type StructuredRequest,
} from '../../../../contracts/structured-search.ts'
import { createCriteriaFingerprint, createScopedCursorCodec } from '../catalog/cursor.ts'
import { CatalogFeatureError } from '../catalog/index.ts'
import { invalid, stale } from '../../records/store.ts'
import type { Candidate } from './candidates.ts'

export function searchScope(secret: Uint8Array, actor: { spaceId: string, sessionId: string }) {
  const scope = 'structured/' + actor.spaceId + '/' + actor.sessionId
  const codec = createScopedCursorCodec(scope, secret)
  return (criteria: object, token?: string) => {
    const key = createCriteriaFingerprint(secret, scope, 'search', criteria)
    try {
      return {
        after: token ? codec.decode(token, 'search', key) : null,
        next: (snapshot: string, lastId: string) => codec.encode('search', key, snapshot, lastId),
      }
    } catch (error) {
      if (error instanceof CatalogFeatureError) throw invalid()
      throw error
    }
  }
}

export async function queryPage(request: StructuredRequest, scope: ReturnType<typeof searchScope>,
  rows: AsyncIterable<Candidate>): Promise<StructuredPage> {
  if (!Check(structuredRequest, request) || !validCriteria(request.criteria)) throw invalid()
  const { criteria, mode, limit = 30, cursor, checkRecordId } = request
  const { after, next } = scope({ criteria, mode }, cursor)
  const digest = createHash('sha256')
  let prior = ''
  let more = false
  const page: StructuredPage = {
    criteria, mode, items: [], asOf: new Date().toISOString(), totalMatched: 0, distinctRunCount: 0,
    nextCursor: null, ...(checkRecordId && { includesChecked: false }),
  }
  // Ordered by record UUID. Filtering precedes both deduplication and slicing.
  // runs has UNIQUE(space_id,record_id) and a space-scoped primary key.
  for await (const row of rows) {
    if (row.recordId === prior) continue
    if (criteria.field && (!row.value || !matchesQuantity(criteria.field, row.value) ||
        (mode === 'confirmed' && row.value.status !== 'confirmed'))) continue
    prior = row.recordId
    digest.update(JSON.stringify([row.recordId, row.version, row.value, row.keywordReason]))
    page.totalMatched++
    if (row.runId) page.distinctRunCount++
    if (row.recordId === checkRecordId) page.includesChecked = true
    if (after && row.recordId <= after.lastId) continue
    if (page.items.length === limit) { more = true; continue }
    page.items.push({ ...row, sources: [], sourceCount: 0 })
  }
  const snapshot = digest.digest('base64url')
  if (after && snapshot !== after.sortKey) throw stale()
  if (more) page.nextCursor = next(snapshot, page.items.at(-1)!.recordId)
  if (!Check(structuredPage, page)) throw new Error('INVALID_STRUCTURED_PAGE')
  return page
}
