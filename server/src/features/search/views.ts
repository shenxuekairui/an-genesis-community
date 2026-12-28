import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../../contracts/identity.ts'
import { validCriteria } from '../../../../contracts/structured-search.ts'
import {
  storedView, validViewCommand, type StoredView, type ViewCommand, type ViewPage, type ViewQuery,
} from '../../../../contracts/structured-views.ts'
import { invalid, missing, stale } from '../../records/store.ts'
import { Failure } from '../../identity/service.ts'
import type { searchScope } from './query.ts'

function readView(data: unknown): StoredView {
  if (!Check(storedView, data) || !validCriteria(data.settings.criteria)) throw new Error('INVALID_VIEW')
  return data
}

// The caller holds the same account lock as K3. View history is preference
// data, separate from the replayable operations in a K7 scientific backup.
export async function saveView(db: PoolClient, operation: unknown, input: ViewCommand): Promise<StoredView> {
  if (!Check(id, operation) || !validViewCommand(input)) throw invalid()
  const { rows: [previous] } = await db.query(`
    SELECT payload=$2::jsonb AS same,snapshot FROM structured_views
    WHERE space_id=current_space() AND operation_id=$1`, [operation, input])
  if (previous) {
    if (!previous.same) throw new Failure(409, 'OPERATION_REUSED')
    return readView(previous.snapshot)
  }
  let next: StoredView
  if (input.action === 'create') {
    next = { id: randomUUID(), version: 1, settings: input.settings, removed: false }
  } else {
    const { rows: [row] } = await db.query(`
      SELECT snapshot FROM structured_views WHERE space_id=current_space() AND view_id=$1
      ORDER BY version DESC LIMIT 1`, [input.id])
    if (!row) throw missing()
    const current = readView(row.snapshot)
    if (current.removed) throw missing()
    if (current.version !== input.baseVersion) throw stale()
    next = { id: current.id, version: current.version + 1, removed: input.action === 'remove',
      settings: input.action === 'remove' ? current.settings : input.settings }
  }
  const folder = next.settings.criteria.folderId
  if (!next.removed && folder) {
    const result = await db.query('SELECT FROM folders WHERE space_id=current_space() AND id=$1 AND NOT removed', [folder])
    if (!result.rowCount) throw missing()
  }
  await db.query(`INSERT INTO structured_views(space_id,view_id,version,operation_id,payload,snapshot)
    VALUES(current_space(),$1,$2,$3,$4,$5)`, [next.id, next.version, operation, input, next])
  return next
}

export async function listViews(db: PoolClient, scope: ReturnType<typeof searchScope>, query: ViewQuery): Promise<ViewPage> {
  const { pinnedOnly = false } = query
  const { after, next } = scope({ views: true, pinnedOnly }, query.cursor)
  const count = await db.query<{ stamp: string }>(
    'SELECT count(*)::text AS stamp FROM structured_views WHERE space_id=current_space()')
  const stamp = count.rows[0]!.stamp
  if (after && after.sortKey !== stamp) throw stale()
  // Apply visibility after selecting the latest revision, including tombstones.
  const { rows } = await db.query(`SELECT snapshot FROM (
    SELECT DISTINCT ON (view_id) view_id,snapshot FROM structured_views
    WHERE space_id=current_space() AND ($1::uuid IS NULL OR view_id>$1)
    ORDER BY view_id, version DESC
  ) heads WHERE snapshot->>'removed'='false' AND (NOT $2::boolean OR snapshot#>>'{settings,pinned}'='true')
  ORDER BY view_id LIMIT 31`, [after?.lastId, pinnedOnly])
  const items = rows.slice(0, 30).map(r => readView(r.snapshot))
  return { items, nextCursor: rows.length > 30 ? next(stamp, items.at(-1)!.id) : null }
}
