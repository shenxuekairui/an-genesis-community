import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import type { PoolClient } from 'pg'
import type { CreateSource, SourceReceipt } from '../../../contracts/core.ts'
import { validDirectory } from '../../../contracts/directory.ts'
import type { SourceDetail, SourceVersion } from '../../../contracts/sources.ts'
import { Failure } from '../identity/service.ts'
import { originals } from '../storage/originals.ts'
import { checkAncestry, preserveParent } from './ancestry.ts'

export type Storage = { root: string, quotaBytes: number, freeReserveBytes: number, maxFileBytes: number }
type Actor = { id: string, spaceId: string }
type FileRow = { id: string, local_file_id: string, sha256: string, bytes: number, verified: boolean }
const invalid = () => new Failure(400, 'INVALID_INPUT')
const missing = () => new Failure(404, 'NOT_FOUND')
const quota = () => new Failure(507, 'QUOTA_EXCEEDED')
const reused = () => new Failure(409, 'OPERATION_REUSED')
const fileFields = 'f.id, f.local_file_id, f.sha256, f.bytes::int, f.verified_at IS NOT NULL AS verified'

async function previous(db: PoolClient, operation: string, route: string, payload: object) {
  const { rows: [row] } = await db.query(`SELECT route=$2 AND payload=$3::jsonb AS same, result
    FROM operations WHERE operation_id=$1`, [operation, route, payload])
  if (row && !row.same) throw reused()
  return row?.result as { sourceId: string, version: number } | undefined
}

async function record(db: PoolClient, operation: string, route: string, payload: object, sourceId: string, version: number) {
  await db.query('INSERT INTO operations VALUES (current_space(),$1,$2,$3,$4)',
    [operation, route, payload, { sourceId, version }])
}

function validCheckTime(value: string) {
  // Date.parse normalizes e.g. February 29 in non-leap years. Round-trip the local
  // calendar components separately so a legal offset crossing midnight stays intact.
  const local = value.slice(0, 19)
  const utc = new Date(local + 'Z')
  return Number.isFinite(Date.parse(value)) && Number.isFinite(utc.getTime()) &&
    utc.toISOString().slice(0, 19) === local
}

async function reserve(db: PoolClient, source: CreateSource, storage: Storage) {
  if (source.kind === 'text') {
    if (!source.text.trim()) throw invalid()
    return
  }
  if (source.kind === 'external') {
    if (source.device && source.details?.device && source.device !== source.details.device) throw invalid()
    if (!source.locator.trim() || (source.details?.checkedAt && !validCheckTime(source.details.checkedAt))) {
      throw invalid()
    }
    return
  }
  if (!validDirectory(source.files)) throw invalid()
  const ids = new Set<string>()
  let total = 0
  for (const file of source.files) {
    if (ids.has(file.localFileId) || !file.name.trim() || !file.mediaType.trim()) throw invalid()
    ids.add(file.localFileId)
    if (file.bytes > storage.maxFileBytes) throw new Failure(413, 'FILE_TOO_LARGE')
    total += file.bytes
    if (!Number.isSafeInteger(total)) throw quota()
  }
  await db.query('SELECT pg_advisory_xact_lock(134717, 1)')
  const volume = await statfs(storage.root, { bigint: true })
  const remaining = volume.bsize * volume.bavail - BigInt(storage.freeReserveBytes)
  const { rows: [result] } = await db.query(`SELECT can_reserve($1,$2) AND
      coalesce(sum(bytes),0) + $1 <= $3::bigint AS fits FROM files`, [total, remaining.toString(), storage.quotaBytes])
  if (!result.fits) throw quota()
}

async function append(db: PoolClient, actor: Actor, sourceId: string, version: number, source: CreateSource,
  note: string | null, storage: Storage, existing?: SourceReceipt['files']) {
  if (!existing) await reserve(db, source, storage)
  if (version === 1) {
    await db.query('INSERT INTO sources(space_id,id,version) VALUES ($1,$2,1)', [actor.spaceId, sourceId])
  } else {
    await db.query('UPDATE sources SET version=$2 WHERE id=$1', [sourceId, version])
  }
  await db.query(`INSERT INTO source_versions(space_id,source_id,version,author_id,parent_version,source,note)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.spaceId, sourceId, version, actor.id, version === 1 ? null : version - 1, source, note])
  if (source.kind !== 'managed') return
  for (const [position, file] of source.files.entries()) {
    const fileId = existing?.[position]?.fileId ?? randomUUID()
    if (!existing) {
      const duplicate = await db.query('SELECT 1 FROM files WHERE source_id=$1 AND local_file_id=$2',
        [sourceId, file.localFileId])
      if (duplicate.rowCount) throw invalid()
      // Keep the flat-manifest write compatible with the pre-directory upgrade drills.
      const values = [actor.spaceId, fileId, sourceId, file.localFileId, file.name, file.mediaType, file.bytes, file.sha256]
      if (file.relativePath === undefined && file.capturedAt === undefined) {
        await db.query(`INSERT INTO files(space_id,id,source_id,local_file_id,name,media_type,bytes,sha256)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, values)
      } else {
        await db.query(`INSERT INTO files(space_id,id,source_id,local_file_id,name,media_type,bytes,sha256,relative_path,captured_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...values, file.relativePath ?? null, file.capturedAt ?? null])
      }
    }
    await db.query('INSERT INTO source_files VALUES ($1,$2,$3,$4,$5)', [actor.spaceId, sourceId, version, position, fileId])
  }
}

// Read a single node, never recursively load an unchecked chain via detail().
async function visibleVersion(db: PoolClient, sourceId: string, version?: number) {
  const { rows: [row] } = await db.query(`SELECT v.version,v.source,v.note,v.parent_version,v.created_at
    FROM sources s JOIN source_versions v ON (s.space_id,s.id)=(v.space_id,v.source_id)
    WHERE s.space_id=current_space() AND s.id=$1 AND NOT is_trashed('source',s.id)
      AND v.version=coalesce($2::int,s.version)`, [sourceId, version])
  if (!row) throw missing()
  return row
}

export async function detail(db: PoolClient, sourceId: string, version?: number): Promise<SourceDetail> {
  // Receipts, versioned reads and revisions share this gate under the owner lock.
  // The backup reader uses the unfiltered history and all bytes still count toward quota.
  const row = await visibleVersion(db, sourceId, version)
  await checkAncestry(sourceId, row.source, 'pinned', (id, pin) => visibleVersion(db, id, pin))
  const { rows } = await db.query<FileRow & { position: number, relative_path: string | null, captured_at: string | null,
    name: string, media_type: string }>(
    `SELECT sf.position, ${fileFields}, to_jsonb(f)->>'relative_path' AS relative_path, to_jsonb(f)->>'captured_at' AS captured_at,
      f.name, f.media_type FROM source_files sf
    JOIN files f ON (sf.space_id,sf.file_id)=(f.space_id,f.id)
    WHERE sf.source_id=$1 AND sf.version=$2 ORDER BY sf.position`, [sourceId, row.version])
  const manifest = row.source.kind === 'managed' ? row.source.files : []
  if (!validDirectory(manifest) || manifest.length !== rows.length || rows.some((file, i) => file.position !== i ||
      file.local_file_id !== manifest[i].localFileId || file.bytes !== manifest[i].bytes ||
      file.captured_at !== (manifest[i].capturedAt ?? null) ||
      file.relative_path !== (manifest[i].relativePath ?? null) || file.name !== manifest[i].name ||
      file.media_type !== manifest[i].mediaType || file.sha256 !== manifest[i].sha256)) throw new Failure(409, 'ATTACHMENT_MISSING')
  const duplicates = rows.length ? (await db.query(`
    SELECT f.id AS "fileId", array_agg(other.id ORDER BY other.id) AS matches
    FROM files f JOIN files other ON f.space_id=other.space_id AND f.sha256=other.sha256
      AND f.bytes=other.bytes AND f.id<>other.id AND other.verified_at IS NOT NULL AND NOT is_trashed('source',other.source_id)
    WHERE f.id=ANY($1::uuid[]) GROUP BY f.id ORDER BY f.id`, [rows.map(row => row.id)])).rows : []
  return {
    ...(duplicates.length ? { duplicates } : {}),
    sourceId, version: row.version, source: row.source, parentVersion: row.parent_version, note: row.note,
    createdAt: row.created_at.toISOString(),
    files: rows.map(file => ({
      fileId: file.id, localFileId: file.local_file_id, state: file.verified ? 'verified' : 'pending',
    })),
  }
}

async function confirm(db: PoolClient, id: string) {
  await db.query('SELECT pg_advisory_xact_lock(134717, 1)')
  const result = await db.query(`UPDATE files SET verified_at=clock_timestamp()
    WHERE id=$1 AND NOT is_trashed('source',source_id)`, [id])
  if (!result.rowCount) throw missing()
}

export async function reconcile(db: PoolClient, actor: Actor, view: SourceDetail, storage: Storage) {
  if (view.source.kind !== 'managed') return
  const store = originals(storage.root)
  for (const [i, file] of view.files.entries()) {
    try {
      if (await store.present(actor.spaceId, file.fileId, view.source.files[i]!)) {
        if (file.state === 'pending') {
          await confirm(db, file.fileId)
          file.state = 'verified'
        }
      } else if (file.state === 'verified') throw new Error('ATTACHMENT_MISSING')
    } catch (error) { fileFailure(error) }
  }
}

async function receipt(db: PoolClient, actor: Actor, storage: Storage, sourceId: string, version: number): Promise<SourceReceipt> {
  const view = await detail(db, sourceId, version)
  await reconcile(db, actor, view, storage)
  return { sourceId, version: view.version, files: view.files }
}

export async function create(db: PoolClient, actor: Actor, operation: string, source: CreateSource, storage: Storage) {
  const route = 'POST /sources'
  const prior = await previous(db, operation, route, source)
  if (prior) return receipt(db, actor, storage, prior.sourceId, prior.version)
  const id = randomUUID()
  await checkAncestry(id, source, 'create', (parent, version) => visibleVersion(db, parent, version))
  await append(db, actor, id, 1, source, null, storage)
  await record(db, operation, route, source, id, 1)
  return receipt(db, actor, storage, id, 1)
}

export async function revise(db: PoolClient, actor: Actor, operation: string, id: string,
  input: SourceVersion, storage: Storage) {
  const route = 'POST /sources/' + id + '/versions'
  const prior = await previous(db, operation, route, input)
  if (prior) return receipt(db, actor, storage, id, prior.version)
  const current = await detail(db, id)
  if (input.baseVersion !== current.version) {
    const base = input.baseVersion < current.version ? await detail(db, id, input.baseVersion) : null
    throw new Failure(409, 'VERSION_CONFLICT', {
      targetId: id, baseVersion: input.baseVersion, currentVersion: current.version,
      base, current, actions: ['reload', 'save-as'],
    })
  }
  const { change } = input
  if (change.kind === 'derive') preserveParent(current.source, change.source)
  await reconcile(db, actor, current, storage)
  if (current.files.some(file => file.state !== 'verified')) throw new Failure(409, 'ATTACHMENT_MISSING')
  let source = current.source
  let note = current.note
  let existing: SourceReceipt['files'] | undefined = current.files
  if (change.kind === 'note') note = change.note
  if (change.kind === 'missing') {
    if (source.kind !== 'external' || source.details?.missing) throw invalid()
    source = { ...source, details: { ...source.details, missing: true } }
  }
  if (change.kind === 'location') {
    if (source.kind !== 'external' || !change.locator.trim() || change.details?.missing) throw invalid()
    // Relocation invalidates the prior check even if title and notes remain unchanged.
    const { details: oldDetails, ...rest } = source
    const { checkedAt: _oldCheck, missing: _oldMissing, ...retained } = oldDetails ?? {}
    source = { ...rest, locator: change.locator, details: { ...retained, ...change.details } }
    if (change.details?.device) source.device = change.details.device
    await reserve(db, source, storage)
  }
  if (change.kind === 'derive') {
    source = change.source
    note = change.note ?? null
    existing = undefined
  }
  if (change.kind === 'reorder') {
    if (source.kind !== 'managed' || change.fileIds.length !== current.files.length) throw invalid()
    const indices = change.fileIds.map(fid => current.files.findIndex(file => file.fileId === fid))
    if (indices.some(index => index < 0)) throw invalid()
    const files = source.files
    source = { ...source, files: indices.map(index => files[index]!) }
    existing = indices.map(index => current.files[index]!)
  }
  const version = current.version + 1
  await append(db, actor, id, version, source, note, storage, existing)
  await record(db, operation, route, input, id, version)
  return receipt(db, actor, storage, id, version)
}

function fileFailure(error: unknown, replay = false): never {
  if (error instanceof Error) {
    if (error.message === 'FILE_MISMATCH') throw replay ? reused() : invalid()
    if (error.message === 'FORMAT_UNSUPPORTED') throw new Failure(422, 'FORMAT_UNSUPPORTED')
    if (error.message === 'ATTACHMENT_MISSING') throw new Failure(409, 'ATTACHMENT_MISSING')
    if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw quota()
  }
  throw error
}

export async function upload(db: PoolClient, actor: Actor, operation: string, id: string, fileId: string,
  body: AsyncIterable<Uint8Array>, storage: Storage) {
  const route = 'PUT /sources/' + id + '/files/' + fileId
  const { rows: [file] } = await db.query<FileRow>(`SELECT ${fileFields} FROM files f
    WHERE f.source_id=$1 AND f.id=$2 AND NOT is_trashed('source',f.source_id) FOR UPDATE`, [id, fileId])
  if (!file) throw missing()
  const payload = { sha256: file.sha256, bytes: file.bytes }
  const prior = await previous(db, operation, route, payload)
  try {
    await originals(storage.root).put(actor.spaceId, fileId, body, payload)
  } catch (error) { fileFailure(error, Boolean(prior)) }
  if (!file.verified) await confirm(db, fileId)
  const { rows: [slot] } = await db.query(`SELECT min(version) AS version FROM source_files
    WHERE source_id=$1 AND file_id=$2`, [id, fileId])
  const result = await receipt(db, actor, storage, id, prior?.version ?? slot.version)
  if (!prior) await record(db, operation, route, payload, id, result.version)
  return result
}

async function readableFile(db: PoolClient, fileId: string) {
  const { rows: [file] } = await db.query<FileRow>(`SELECT ${fileFields} FROM files f
    WHERE f.id=$1 AND NOT is_trashed('source',f.source_id)`, [fileId])
  if (!file) throw missing()
  if (!file.verified) throw new Failure(409, 'ATTACHMENT_MISSING')
  return file
}

export async function download(db: PoolClient, actor: Actor, fileId: string, preview: boolean, storage: Storage) {
  const file = await readableFile(db, fileId)
  const store = originals(storage.root)
  try {
    return await (preview ? store.thumbnail : store.read)(actor.spaceId, fileId, file)
  } catch (error) { fileFailure(error) }
}

// Only stage bytes in the caller's authorized transaction. Never pass a
// response writer: length and SHA-256 are final only once this resolves.
export async function streamOriginal(db: PoolClient, actor: Actor, fileId: string, storage: Storage,
  write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const file = await readableFile(db, fileId)
  const store = originals(storage.root)
  try {
    await store.stream(actor.spaceId, fileId, file, write)
  } catch (error) { fileFailure(error) }
}
