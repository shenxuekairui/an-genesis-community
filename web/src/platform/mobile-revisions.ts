import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { catalogReads } from './catalog-reads.ts'
import { catalogHistory } from './manual-delivery.ts'

export type RecordHit = { recordId: string } & (
  { version: number, kind: RecordDetail['kind'], latest?: never } |
  { latest: true, version?: never, kind?: never }
)

export async function readHit(generation: string, hit: RecordHit, signal: AbortSignal) {
  const { recordId, version, kind, latest } = hit
  if (!Check(id, generation) || !Check(id, recordId) ||
      (latest === true ? version !== undefined || kind !== undefined :
        latest !== undefined || !Number.isSafeInteger(version) || version < 1 || version > 2147483647)) {
    throw new Error('INVALID_INPUT')
  }
  const guard = () => signal.throwIfAborted()
  const reads = catalogReads(async (path, options) => {
    if (path !== '/records/' + recordId + '/revisions' || options.method !== 'GET') throw new Error('INVALID_INPUT')
    try {
      return await catalogHistory(latest ? { generation, recordId, latest } : { generation, recordId, version })
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      throw new Error(['STALE_SESSION', 'SESSION_EXPIRED', 'RECORD_UNAVAILABLE'].includes(code)
        ? code : 'HISTORY_UNAVAILABLE')
    }
  }, guard)
  const rows = await reads.listRecordRevisions(recordId, signal)
  guard()
  const versions = rows.map(row => {
    if (!row.snapshot) throw new Error('INVALID_RESPONSE')
    return row.snapshot
  })
  if (!versions.length || (!latest && (version > versions.length || versions[version - 1]?.kind !== kind))) {
    throw new Error('RECORD_UNAVAILABLE')
  }
  return versions
}
