import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import {
  isPinnedSource, isSourcePage, sourceKey, sourceListQuery,
  type SourceCatalogPort, type SourceListQuery,
} from '../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { Failure } from '../identity/service.ts'
import { invalid, type Access } from '../records/store.ts'
import { detail } from '../sources/service.ts'
import { checkOriginal } from './check-original.ts'

type Slot = SourceDetail['files'][number] & { position: number, bytes: number, sha256: string }
type Row = Pick<SourceDetail, 'sourceId' | 'version' | 'note' | 'source'> & { created: Date, slots: Slot[] }
const damaged = () => new Failure(409, 'ATTACHMENT_MISSING')

// Fetch one row per source, not one per attached file. The cursor never
// cuts through a multi-page manifest. The list reports receipt state only.
async function page(ctx: Access, after: string | null, limit: number) {
  const { rows } = await ctx.db.query<Row>(`SELECT s.id AS "sourceId", s.version,
      v.source, v.note, v.created_at AS created, coalesce((
        SELECT jsonb_agg(jsonb_build_object('position',sf.position,'fileId',f.id,'localFileId',f.local_file_id,
          'bytes',f.bytes,'sha256',f.sha256,'state',CASE WHEN f.verified_at IS NULL THEN 'pending' ELSE 'verified' END)
          ORDER BY sf.position)
        FROM source_files sf JOIN files f ON (sf.space_id,sf.source_id,sf.file_id)=(f.space_id,f.source_id,f.id)
        WHERE (sf.space_id,sf.source_id,sf.version)=(s.space_id,s.id,s.version)
      ),'[]'::jsonb) AS slots
    FROM sources s JOIN source_versions v ON (s.space_id,s.id,s.version)=(v.space_id,v.source_id,v.version)
    WHERE s.space_id=$1 AND ($2::uuid IS NULL OR s.id>$2) AND NOT is_trashed('source',s.id)
    ORDER BY s.id LIMIT $3`,
  [ctx.actor.spaceId, after, limit + 1])
  const items = rows.slice(0, limit).map(({ slots, created, ...row }) => {
    const manifest = row.source.kind === 'managed' ? row.source.files : []
    if (slots.length !== manifest.length) throw damaged()
    const files = slots.map(({ position, bytes, sha256, ...receipt }, index) => {
      const file = manifest[index]
      if (position !== index || !file || file.bytes !== bytes || file.sha256 !== sha256 ||
          file.localFileId !== receipt.localFileId) throw damaged()
      return receipt
    })
    return { ...row, createdAt: created.toISOString(), files }
  })
  return { items, more: rows.length > limit }
}

// Reuse the same projection for authenticated browser requests and the
// transaction-bound A06 port. Each caller owns its own cursor lifetime.
export async function listLatest(ctx: Access, after: string | null, limit: number,
  cursor: (last: string) => string) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid()
  const { items, more } = await page(ctx, after, limit)
  const result = { items, nextCursor: more ? cursor(items[items.length - 1]!.sourceId) : null }
  if (!isSourcePage(result, { limit })) throw damaged()
  return result
}

// The caller holds the owner's authorized transaction lock, as do all K2
// writes. A06 sees neither the transaction nor a transferable account key.
export async function withSourceCatalog<T>(ctx: Access, work: (port: SourceCatalogPort) => Promise<T>): Promise<T> {
  const { db, actor, storage } = ctx
  const scope = await db.query("SELECT 1 WHERE current_space()=$1 AND current_user='eln_app'", [actor.spaceId])
  if (!scope.rowCount) throw new Failure(403, 'FORBIDDEN')
  let active = true
  const cursors = new Map<string, string>()
  const issued = new Map<string, string>()
  const pending = new Set<Promise<unknown>>()
  function check(signal?: AbortSignal) {
    if (!active) throw new Failure(401, 'STALE_SESSION')
    signal?.throwIfAborted()
  }
  // Drain unfinished reads before the host returns its connection to the pool.
  function tracked<R>(signal: AbortSignal | undefined, read: () => Promise<R>) {
    const attempt = (async () => {
      check(signal)
      const value = await read()
      check(signal)
      return value
    })()
    pending.add(attempt)
    const done = () => pending.delete(attempt)
    void attempt.then(done, done)
    return attempt
  }
  function cursor(id: string) {
    const token = issued.get(id) ?? randomUUID()
    issued.set(id, token)
    cursors.set(token, id)
    return token
  }
  const port: SourceCatalogPort = {
    list(input, signal) {
      return tracked(signal, async () => {
        if (!Check(sourceListQuery, input)) throw invalid()
        const query: SourceListQuery = { ...input }
        const after = query.after === undefined ? null : cursors.get(query.after)
        if (after === undefined) throw invalid()
        const result = await listLatest(ctx, after, query.limit ?? 30, cursor)
        check(signal)
        if (result.nextCursor === query.after) throw damaged()
        return result
      })
    },
    read(input, signal) {
      return tracked(signal, async () => {
        if (!Check(sourceKey, input)) throw invalid()
        const key = { ...input }
        let row: SourceDetail
        try {
          row = await detail(db, key.sourceId, key.version)
        } catch (error) {
          if (error instanceof Failure && error.status === 404) return null
          throw error
        }
        check(signal)
        if (!isPinnedSource(row, key)) throw damaged()
        if (row.source.kind === 'managed') {
          for (const [i, file] of row.files.entries()) {
            check(signal)
            if (file.state !== 'verified') continue
            const present = await checkOriginal(storage.root, actor.spaceId, file.fileId,
              row.source.files[i]!, () => check(signal))
            if (!present) throw damaged()
          }
        }
        return row
      })
    },
  }
  try {
    return await work(Object.freeze(port))
  } finally {
    active = false
    await Promise.allSettled(pending)
  }
}
