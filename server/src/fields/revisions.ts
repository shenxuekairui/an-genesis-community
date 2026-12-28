import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { isRecordBindings, type BindingDetail, type RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import { Failure } from '../identity/service.ts'
import { validateBindings } from './bindings.ts'

function invalid(): never { throw new Failure(400, 'INVALID_INPUT') }

export async function readGroup(db: PoolClient, revisionId: string): Promise<RecordBindings | null> {
  const { rows: [row] } = await db.query<{ data: RecordBindings | null }>(
    'SELECT field_bindings AS data FROM revisions WHERE space_id=current_space() AND id=$1', [revisionId])
  if (!row || (row.data !== null && !isRecordBindings(row.data))) throw new Error('INVALID_FIELD_HISTORY')
  return row.data
}

async function definitions(db: PoolClient, record: RecordDetail, group: RecordBindings, requireHead: boolean) {
  if (!isRecordBindings(group)) invalid()
  let template: TemplateVersion | undefined
  if (group.template) {
    const { templateId, version } = group.template
    const { rows: [row] } = await db.query<{ snapshot: TemplateVersion, latest: number }>(`SELECT snapshot,
      (SELECT max(version) FROM template_versions WHERE space_id=current_space() AND template_id=$1) AS latest
      FROM template_versions WHERE space_id=current_space() AND template_id=$1 AND version=$2`, [templateId, version])
    if (!row) invalid()
    if (requireHead && (row.latest !== version || row.snapshot.removed)) throw new Failure(409, 'STALE_PREVIEW')
    template = row.snapshot
  }
  const { rows } = await db.query<FieldVersion>(`SELECT field_id AS "fieldId", field_version_id AS "fieldVersionId",
    version, definition FROM field_versions WHERE space_id=current_space() AND field_version_id=ANY($1::uuid[])`,
  [group.fields.map(f => f.fieldVersionId)])
  const versions = new Map<string, number>()
  if (record.relatedIds.length) {
    const targets = await db.query<{ id: string, version: number }>(
      'SELECT id,version FROM records WHERE space_id=current_space() AND id=ANY($1::uuid[])', [record.relatedIds])
    for (const target of targets.rows) versions.set(target.id, target.version)
  }
  try {
    return validateBindings(group, record, new Map(rows.map(f => [f.fieldVersionId, f])), template, versions)
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_BINDINGS') invalid()
    throw error
  }
}

// The caller first authorizes the exact record snapshot through read().
export async function bindingDetails(db: PoolClient, record: RecordDetail): Promise<BindingDetail> {
  const { recordId, revisionId, version } = record
  const bindings = await readGroup(db, revisionId)
  return { recordId, revisionId, version, bindings, definitions: bindings ? await definitions(db, record, bindings, false) : [] }
}

export async function nextGroup(db: PoolClient, record: RecordDetail, previous: RecordDetail | null,
  change: { bindings?: RecordBindings | null | undefined, restores?: string, undoes?: string }) {
  const before = previous ? await readGroup(db, previous.revisionId) : null
  const data = change.restores ? await readGroup(db, change.restores)
    : change.bindings === undefined ? before : change.bindings
  if (data) {
    // Historical undo and restore intentionally use old definitions. A new
    // attachment must still refer to the active head at commit time.
    const fresh = !change.restores && !change.undoes && !same(data.template, before?.template)
    await definitions(db, record, data, fresh)
  }
  return data
}
