import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { PoolClient } from 'pg'
import { Check } from '@sinclair/typebox/value'
import { folderCommand, type CatalogPort, type Folder } from '../../../contracts/catalog.ts'
import { id } from '../../../contracts/identity.ts'
import type { RecordView } from '../../../contracts/records.ts'
import { Failure } from '../identity/service.ts'

const invalid = () => new Failure(400, 'INVALID_INPUT')
const missing = () => new Failure(404, 'NOT_FOUND')
const stale = () => new Failure(409, 'STALE_PREVIEW')

// Cursors are temporary query state. A server restart requires a new first page.
const cursorKey = randomBytes(32)
function cursor(space: string, folder: string | undefined, last: string) {
  const tag = createHmac('sha256', cursorKey).update(JSON.stringify([space, folder, last])).digest('base64url')
  return last + '.' + tag
}

function boundary(space: string, folder: string | undefined, after: string | undefined) {
  if (after === undefined) return null
  if (typeof after !== 'string' || after.length !== 80) throw invalid()
  const last = after.slice(0, 36)
  const actual = Buffer.from(after)
  const expected = Buffer.from(cursor(space, folder, last))
  if (!Check(id, last) || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid()
  return last
}

const projection = `SELECT f.id, f.kind, f.label, f.version, f.removed,
  ARRAY(SELECT r.record_id FROM folder_records r
        WHERE r.space_id=f.space_id AND r.folder_id=f.id
          AND NOT is_trashed('record',r.record_id) ORDER BY r.record_id) AS "recordIds"
  FROM folders f WHERE f.space_id=$1 AND NOT f.removed`

// Only used inside the caller's authorized, account-locked transaction.
export function catalog(db: PoolClient, spaceId: string): CatalogPort {
  async function requireFolder(folderId: string, lock = false) {
    if (!Check(id, folderId)) throw invalid()
    const query = 'SELECT 1 FROM folders WHERE space_id=$1 AND id=$2 AND NOT removed'
    const folder = await db.query(query + (lock ? ' FOR UPDATE' : ''), [spaceId, folderId])
    if (!folder.rowCount) throw missing()
  }

  return {
    async list({ after, limit = 30, folderId }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid()
      if (folderId !== undefined) await requireFolder(folderId)
      const last = boundary(spaceId, folderId, after)
      // An undo preserves its generated children as archived history. Only
      // the original split ceases to cover a range. An explicit refiling or
      // replacement of its sources establishes independent coverage again.
      const { rows } = await db.query<{ id: string, snapshot: RecordView, reversed: boolean }>(`
        SELECT r.id, r.snapshot, r.snapshot->>'filing'='archived' AND EXISTS (
          SELECT 1 FROM revisions initial
          JOIN revisions reversal ON (reversal.space_id,reversal.record_id,reversal.undoes)
            =(initial.space_id,initial.record_id,initial.id)
          WHERE (initial.space_id,initial.record_id,initial.version)=(r.space_id,r.id,1)
            AND initial.action='split' AND reversal.action IN ('undo','compensate')
            AND NOT EXISTS (
              SELECT 1 FROM revisions subsequent
              WHERE (subsequent.space_id,subsequent.record_id)=(r.space_id,r.id)
                AND subsequent.version>reversal.version
                AND (subsequent.action='archive' OR subsequent.snapshot->>'filing'<>'archived'
                  OR subsequent.snapshot->'sourceRefs' IS DISTINCT FROM reversal.snapshot->'sourceRefs')
            )
        ) AS reversed FROM records r
        WHERE r.space_id=$1 AND ($2::uuid IS NULL OR r.id>$2) AND NOT is_trashed('record',r.id)
          AND ($3::uuid IS NULL OR EXISTS (
            SELECT 1 FROM folder_records fr
            WHERE fr.space_id=r.space_id AND fr.record_id=r.id AND fr.folder_id=$3))
        ORDER BY r.id LIMIT $4`, [spaceId, last, folderId ?? null, limit + 1])
      const page = rows.slice(0, limit)
      return {
        items: page.map(row => row.snapshot),
        undoneSplitIds: page.filter(row => row.reversed).map(row => row.id),
        nextCursor: rows.length > limit ? cursor(spaceId, folderId, rows[limit - 1]!.id) : null,
      }
    },

    async folders() {
      const { rows } = await db.query<Folder>(projection + ' ORDER BY f.label,f.id', [spaceId])
      return rows
    },

    async mutate(input) {
      if (!Check(folderCommand, input)) throw invalid()
      if (input.action === 'create') {
        const { kind, label } = input
        if (!label.trim()) throw invalid()
        const folderId = randomUUID()
        await db.query('INSERT INTO folders(space_id,id,kind,label,version,removed) VALUES ($1,$2,$3,$4,1,false)',
          [spaceId, folderId, kind, label])
        return { id: folderId, kind, label, version: 1, removed: false, recordIds: [] }
      }
      const { id: folderId, action, baseVersion } = input
      const ids = [...input.recordIds].sort()
      if (action !== 'remove' && !ids.length) throw invalid()
      // Read membership in a fresh snapshot after any preceding writer released its lock.
      await requireFolder(folderId, true)
      const { rows: [folder] } = await db.query<Folder>(projection + ' AND f.id=$2', [spaceId, folderId])
      if (!folder) throw missing()
      const found = await db.query(`SELECT id FROM records WHERE space_id=$1 AND id=ANY($2::uuid[])
        AND NOT is_trashed('record',id)`, [spaceId, ids])
      if (found.rowCount !== ids.length) throw missing()
      if (folder.version !== baseVersion) {
        throw new Failure(409, 'VERSION_CONFLICT', {
          targetId: folderId, baseVersion, currentVersion: folder.version, base: null, current: folder, actions: ['reload'],
        })
      }
      const linked = new Set(folder.recordIds)
      if (action === 'remove') {
        // A hidden membership survives restoration. Never accept a partial removal preview.
        if (ids.length !== linked.size) throw stale()
        const hidden = await db.query(`SELECT 1 FROM folder_records WHERE space_id=$1 AND folder_id=$2
          AND is_trashed('record',record_id) LIMIT 1`, [spaceId, folderId])
        if (hidden.rowCount) throw stale()
      }
      if (action === 'link') {
        if (ids.some(item => linked.has(item))) throw stale()
        await db.query(`INSERT INTO folder_records(space_id,folder_id,record_id)
          SELECT $1, $2, unnest($3::uuid[])`, [spaceId, folderId, ids])
        for (const item of ids) linked.add(item)
      } else {
        if (ids.some(item => !linked.has(item))) throw stale()
        await db.query(`DELETE FROM folder_records
          WHERE space_id=$1 AND folder_id=$2 AND record_id=ANY($3::uuid[])`, [spaceId, folderId, ids])
        for (const item of ids) linked.delete(item)
      }
      const removed = action === 'remove'
      await db.query('UPDATE folders SET version=version+1, removed=$3 WHERE space_id=$1 AND id=$2',
        [spaceId, folderId, removed])
      return { ...folder, version: folder.version + 1, removed, recordIds: [...linked].sort() }
    },
  }
}
