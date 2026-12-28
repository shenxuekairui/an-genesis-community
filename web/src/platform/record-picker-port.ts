import { Check } from '@sinclair/typebox/value'
import { Type as T } from '@sinclair/typebox'
import { recordDetail, type RecordCommand } from '../../../contracts/records.ts'

export type RecordChoice = Readonly<{
  id: string, version: number, body: string, kind: string, modifiedAt: string, merged: boolean,
}>

export interface RecordPickerPort {
  list(after: string | null, signal: AbortSignal): Promise<{
    items: readonly RecordChoice[], nextCursor: string | null,
  }>
}

const limit = 20
const page = T.Object({
  items: T.Array(recordDetail, { maxItems: limit }),
  nextCursor: T.Union([T.Null(), T.String({ minLength: 80, maxLength: 80 })]),
  asOf: T.String(), distinctRunCount: T.Integer({ minimum: 0 }),
  scope: T.Object({ folderId: T.Null() }, { additionalProperties: false }),
}, { additionalProperties: false })

// Each dialog has its own cursor and choice provenance. The view never receives
// a transport, credentials, unrelated fields, or permission to construct targets.
export function recordPicker(
  read: (path: string, signal: AbortSignal) => Promise<unknown>,
  guard: () => void, error: (code: string) => Error,
) {
  const issued = new Set<string>()
  const revisions = new WeakMap<RecordChoice, string>()
  function active(signal: AbortSignal) {
    guard()
    signal.throwIfAborted()
  }
  async function get(path: string, signal: AbortSignal) {
    active(signal)
    try { return await read(path, signal) } finally { active(signal) }
  }

  const port: RecordPickerPort = {
    async list(after, signal) {
      active(signal)
      if (after !== null && !issued.has(after)) throw error('INVALID_INPUT')
      const path = '/records?limit=' + limit + (after ? '&after=' + encodeURIComponent(after) : '')
      const result = await get(path, signal)
      if (!Check(page, result) || !Number.isFinite(Date.parse(result.asOf))) throw error('INVALID_RESPONSE')
      let last = after?.slice(0, 36) ?? ''
      const items = result.items.map(row => {
        if (row.recordId <= last || !Number.isFinite(Date.parse(row.modifiedAt))) throw error('INVALID_RESPONSE')
        last = row.recordId
        const choice = Object.freeze({
          id: row.recordId, version: row.version, kind: row.kind, body: row.body,
          modifiedAt: row.modifiedAt, merged: row.mergedInto !== null,
        })
        revisions.set(choice, row.revisionId)
        return choice
      })
      const { nextCursor } = result
      if (nextCursor !== null) {
        if (items.length !== limit || !nextCursor.startsWith(last + '.') ||
            !/^[A-Za-z0-9_-]{43}$/.test(nextCursor.slice(37))) throw error('INVALID_RESPONSE')
        issued.add(nextCursor)
      }
      return { items, nextCursor }
    },
  }

  // Reject conflicts before pinning or uploading. A concurrent edit after
  // this check still has to pass the server's atomic baseVersion checks.
  async function verify(selected: readonly RecordChoice[], signal: AbortSignal): Promise<RecordCommand['targets']> {
    active(signal)
    const rows = Array.from(selected)
    if (!rows.length || rows.length > 10 || rows.some(row => !revisions.has(row) || row.merged ||
        row.version >= 2147483647) || new Set(rows.map(row => row.id)).size !== rows.length) {
      throw error('INVALID_INPUT')
    }
    for (const row of rows) {
      const current = await get('/records/' + row.id, signal)
      if (!Check(recordDetail, current) || current.recordId !== row.id) throw error('INVALID_RESPONSE')
      if (current.version !== row.version || current.mergedInto !== null ||
          revisions.get(row) !== current.revisionId || current.body !== row.body ||
          current.kind !== row.kind || current.modifiedAt !== row.modifiedAt) throw error('VERSION_CONFLICT')
    }
    active(signal)
    return rows.map(({ id, version }) => ({ id, baseVersion: version }))
  }
  return { port, verify }
}
