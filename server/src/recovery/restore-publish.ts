import type { PoolClient } from 'pg'
import { checkUndos } from '../batches/compensations.ts'
import { publishBatches } from '../batches/ledger.ts'
import type { SourceRef } from '../../../contracts/records.ts'
import { enterBusiness } from '../identity/service.ts'
import { originals } from '../storage/originals.ts'
import { requireEmptyTarget } from './restore-validation.ts'
import { verifyRestoreIndexes } from './restore-indexes.ts'
import { publishFields } from './restore-fields.ts'
import { publishTemplates } from './restore-templates.ts'
import { publishAnalyses } from './restore-analyses.ts'
import { publishReports } from './restore-reports.ts'
import { publishRejections } from './restore-rejections.ts'
import { publishMeasurements } from './restore-measurements.ts'
import { publishUses } from './restore-run-samples.ts'
import { publishSamples } from './restore-samples.ts'
import { approvedInventory, type prepareInventory, type Inventory } from './recovery-inventory.ts'

type Prepared = ReturnType<typeof prepareInventory>

async function insertSources(db: PoolClient, { heads, versions, files }: Inventory['sources'], signal: AbortSignal) {
  const remaining = new Map(files.map(file => [file.fileId, file]))
  for (const h of heads) {
    signal.throwIfAborted()
    await db.query('INSERT INTO sources(space_id,id,version,created_at) VALUES(current_space(),$1,$2,$3)',
      [h.sourceId, h.version, h.createdAt])
  }
  for (const { authorId, detail: d } of versions) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO source_versions
      (space_id,source_id,version,author_id,parent_version,source,note,created_at)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7)`,
    [d.sourceId, d.version, authorId, d.parentVersion, d.source, d.note, d.createdAt])
    if (d.source.kind !== 'managed') continue
    for (const [position, slot] of d.files.entries()) {
      const file = remaining.get(slot.fileId)
      if (file) {
        const meta = d.source.files[position]!
        await db.query(`INSERT INTO files(space_id,id,source_id,local_file_id,name,media_type,bytes,sha256,verified_at,relative_path,captured_at)
          VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [file.fileId, d.sourceId, slot.localFileId, meta.name, meta.mediaType, file.bytes, file.sha256, file.verifiedAt,
          meta.relativePath ?? null, meta.capturedAt ?? null])
        remaining.delete(slot.fileId)
      }
      await db.query('INSERT INTO source_files VALUES(current_space(),$1,$2,$3,$4)',
        [d.sourceId, d.version, position, slot.fileId])
    }
  }
  if (remaining.size) throw new Error('INVALID_RECOVERY_INVENTORY')
}

async function pins(db: PoolClient, revisionId: string, usage: string, refs: SourceRef[]) {
  for (const [position, ref] of refs.entries()) {
    await db.query('INSERT INTO record_sources VALUES(current_space(),$1,$2,$3,$4,$5,$6)',
      [revisionId, usage, position, ref.sourceId, ref.version, ref.locator ?? null])
  }
}

async function insertRecords(db: PoolClient, { heads, revisions }: Inventory['records'], signal: AbortSignal) {
  for (const h of heads) {
    signal.throwIfAborted()
    await db.query('INSERT INTO records(space_id,id,version,snapshot) VALUES(current_space(),$1,$2,$3)',
      [h.recordId, h.version, h])
    if (h.runId) await db.query('INSERT INTO runs VALUES(current_space(),$1,$2,$3)',
      [h.runId, h.recordId, h.execution])
  }
  for (const row of revisions) {
    signal.throwIfAborted()
    const s = row.snapshot
    await db.query(`INSERT INTO revisions(space_id,id,record_id,version,operation_id,action,author_id,
      reason,undoes,restores,snapshot,created_at,field_bindings)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [s.revisionId, s.recordId, s.version, row.operationId, row.action, row.authorId,
      row.reason, row.undoes, row.restores, s, row.createdAt, row.bindings ?? null])
    await pins(db, s.revisionId, 'record', s.sourceRefs)
    await pins(db, s.revisionId, 'evidence', row.evidence)
    const links = new Set([...s.relatedIds, ...s.mergedIds])
    if (s.mergedInto) links.add(s.mergedInto)
    for (const target of links) {
      await db.query('INSERT INTO record_links VALUES(current_space(),$1,$2)', [s.revisionId, target])
    }
    // Later snapshots also contain this event. Only its introducing
    // revision owns the event row and the related source pins.
    if (row.action === 'event') {
      const event = s.events.at(-1)!
      await db.query('INSERT INTO events VALUES(current_space(),$1,$2,$3,$4,$5,$6)',
        [event.id, s.revisionId, event.kind, event.occurred, event.body, event.recordedAt])
      await pins(db, s.revisionId, 'event', event.sourceRefs ?? [])
    }
  }
}

async function insertGroups(db: PoolClient, mapped: Inventory, signal: AbortSignal) {
  for (const f of mapped.folders) {
    signal.throwIfAborted()
    await db.query('INSERT INTO folders(space_id,id,version,kind,label,removed) VALUES(current_space(),$1,$2,$3,$4,$5)',
      [f.id, f.version, f.kind, f.label, f.removed])
    await db.query('INSERT INTO folder_records SELECT current_space(),$1,value FROM unnest($2::uuid[]) AS value',
      [f.id, f.recordIds])
  }
  for (const { authorId, operationId, committedAt, snapshot: w } of mapped.workflows) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO workflow_versions(space_id,workflow_id,version,code,author_id,operation_id,committed_at,snapshot)
      VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7)`,
    [w.workflowId, w.version, w.code, authorId, operationId, committedAt, w])
  }
}

// Private transaction step, never a route. The caller is responsible for the
// account-bound validation/consent, staging, quota and orphan cleanup. Require
// authorized()'s user lock and original identity role; let every failure escape
// the transaction. No credential or live operation receipt is imported.
export async function publishInventory(db: PoolClient, root: string, prepared: Prepared, signal: AbortSignal) {
  signal.throwIfAborted()
  const mapped = approvedInventory(prepared)
  const authors = new Set<string>()
  for (const row of mapped.sources.versions) authors.add(row.authorId)
  for (const row of mapped.records.revisions) authors.add(row.authorId)
  for (const row of mapped.workflows) authors.add(row.authorId)
  for (const row of mapped.fields ?? []) authors.add(row.authorId)
  for (const row of mapped.templates ?? []) authors.add(row.authorId)
  for (const row of mapped.analysisEvents ?? []) authors.add(row.authorId)
  for (const report of mapped.reports ?? []) for (const row of report.revisions) authors.add(row.authorId)
  for (const row of mapped.rejections ?? []) {
    authors.add(row.authorId)
    if (row.reversal) authors.add(row.reversal.authorId)
  }
  for (const row of mapped.measurements ?? []) authors.add(row.authorId)
  for (const row of mapped.runSamples ?? []) authors.add(row.authorId)
  for (const row of mapped.sampleEvents ?? []) authors.add(row.authorId)
  await db.query('SAVEPOINT publish_inventory')
  try {
    await db.query(`INSERT INTO space_authors(space_id,id)
      SELECT current_space(),author FROM unnest($1::uuid[]) AS author`, [[...authors]])
    await enterBusiness(db)
    const target = await requireEmptyTarget(db, [...authors])
    const store = originals(root)
    for (const file of mapped.sources.files) {
      signal.throwIfAborted()
      if (!await store.present(target, file.fileId, file)) throw new Error('ATTACHMENT_MISSING')
    }
    await publishFields(db, mapped.fields ?? [], signal)
    await publishTemplates(db, mapped.templates ?? [], signal)
    await publishSamples(db, mapped.sampleEvents ?? [], signal)
    await insertSources(db, mapped.sources, signal)
    await insertRecords(db, mapped.records, signal)
    await publishUses(db, mapped.runSamples ?? [], signal)
    await publishMeasurements(db, mapped.measurements ?? [], signal)
    await publishBatches(db, mapped.batches ?? [], signal)
    await publishAnalyses(db, mapped.analysisEvents ?? [], signal)
    await publishReports(db, mapped.reports ?? [], signal)
    await publishRejections(db, mapped.rejections ?? [], signal)
    await insertGroups(db, mapped, signal)
    // Insert only after referenced heads exist. Use a fresh database-generated handle.
    for (const entry of mapped.trash ?? []) {
      signal.throwIfAborted()
      await db.query(`INSERT INTO trash_entries(space_id,kind,object_id,version,deleted_at)
        VALUES(current_space(),$1,$2,$3,$4)`, [entry.kind, entry.objectId, entry.version, entry.deletedAt])
    }
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    await checkUndos(db, mapped.batches ?? [], signal)
    await verifyRestoreIndexes(db, mapped.records.revisions)
    await db.query('SET CONSTRAINTS ALL DEFERRED')
    signal.throwIfAborted()
    await db.query('RELEASE SAVEPOINT publish_inventory')
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT publish_inventory')
    await db.query('RELEASE SAVEPOINT publish_inventory')
    throw error
  }
}
