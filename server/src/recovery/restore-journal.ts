import { createHash } from 'node:crypto'
import { link, lstat, mkdir, opendir, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { restoreCompleted } from '../../../contracts/recovery.ts'
import { privateFiles } from '../platform/private-files.ts'

type Scope = { storage: string, journal: string, spaceId: string, operation: string }
type File = { fileId: string, bytes: number, sha256: string }
const closed = { additionalProperties: false }
const decimal = T.String({ pattern: '^[0-9]{1,32}$' })
const digest = T.String({ pattern: '^[0-9a-f]{64}$' })
const plan = T.Object({
  version: T.Literal(1), spaceId: id, operation: id,
  files: T.Array(T.Object({
    fileId: id, bytes: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    sha256: digest, device: decimal, inode: decimal, birth: decimal,
  }, closed), { minItems: 1 }),
}, closed)
type Entry = Static<typeof plan>['files'][number]
const limit = 16 * 1024 * 1024
function unsafe(): never { throw new Error('RESTORE_JOURNAL_UNSAFE') }
function sha(data: Buffer) { return createHash('sha256').update(data).digest('hex') }
function missing(error: unknown) { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }

async function directory(root: string, space: string, create = false) {
  privateFiles(root) // absolute, normalized, non-volume root
  if (!Check(id, space) || !(await lstat(root)).isDirectory() || await realpath(root) !== root) unsafe()
  const dir = join(root, space)
  if (create) {
    try { await mkdir(dir, { mode: 0o700 }) } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') unsafe()
    }
  }
  if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) unsafe()
  return dir
}

async function identity(path: string) {
  const s = await lstat(path, { bigint: true })
  if (!s.isFile() || s.nlink !== 1n || !s.ino) unsafe()
  return { device: String(s.dev), inode: String(s.ino), birth: String(s.birthtimeNs), bytes: Number(s.size) }
}

async function match(path: string, expected: Awaited<ReturnType<typeof identity>>) {
  const now = await identity(path)
  if (now.device !== expected.device || now.inode !== expected.inode ||
      now.birth !== expected.birth || now.bytes !== expected.bytes) unsafe()
}

async function check(root: string, space: string, entry: Entry) {
  const path = join(await directory(root, space), entry.fileId)
  await match(path, entry)
  const stream = await privateFiles(root).open(space, entry.fileId)
  const hash = createHash('sha256')
  try { for await (const chunk of stream) hash.update(chunk) } finally { stream.destroy() }
  if (hash.digest('hex') !== entry.sha256) unsafe()
  await match(path, entry)
}

// All roots are dedicated host-owned directories. The journal and the
// account lock must outlive the SQL transaction. A hard link publishes the
// precise measured inode and cannot overwrite an existing key (same volume).
export async function publishFiles(ctx: Scope & { staged: string }, files: readonly File[], signal: AbortSignal) {
  const { storage, staged, journal, spaceId, operation } = ctx
  signal.throwIfAborted()
  if (!Check(id, operation) || new Set([storage, staged, journal]).size !== 3) unsafe()
  if (!files.length) return
  const source = await directory(staged, spaceId)
  const target = await directory(storage, spaceId, true)
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const { fileId, bytes, sha256 } of files) {
    signal.throwIfAborted()
    if (!Check(id, fileId) || seen.has(fileId)) unsafe()
    seen.add(fileId)
    try { await lstat(join(target, fileId)); unsafe() } catch (e) { if (!missing(e)) throw e }
    const stat = await identity(join(source, fileId))
    if (stat.bytes !== bytes) unsafe()
    entries.push({ fileId, sha256, ...stat })
  }
  const body = { version: 1, spaceId, operation, files: entries }
  if (!Check(plan, body)) unsafe()
  const data = Buffer.from(JSON.stringify(body))
  const encoded = Buffer.concat([Buffer.from(sha(data)), data])
  if (encoded.length > limit) unsafe()
  async function* chunks() { yield encoded }
  await privateFiles(journal).put(spaceId, operation, chunks(), { bytes: encoded.length, sha256: sha(encoded) })
  for (const entry of entries) {
    signal.throwIfAborted()
    await check(staged, spaceId, entry)
    const from = join(source, entry.fileId)
    const to = join(await directory(storage, spaceId), entry.fileId)
    signal.throwIfAborted()
    await link(from, to)
    await unlink(from)
    await match(to, entry)
  }
  signal.throwIfAborted()
}

async function read(ctx: Scope) {
  const { journal, spaceId, operation } = ctx
  const path = join(await directory(journal, spaceId), operation)
  const stat = await identity(path)
  if (stat.bytes > limit || stat.bytes <= 64) unsafe()
  const stream = await privateFiles(journal).open(spaceId, operation)
  const chunks: Buffer[] = []
  let length = 0
  try {
    for await (const block of stream) {
      length += block.length
      if (length > stat.bytes) unsafe()
      chunks.push(block)
    }
  } finally { stream.destroy() }
  const bytes = Buffer.concat(chunks)
  const data = bytes.subarray(64)
  if (length !== stat.bytes || bytes.subarray(0, 64).toString() !== sha(data)) unsafe()
  const body: unknown = JSON.parse(data.toString())
  if (!Check(plan, body) || body.spaceId !== spaceId || body.operation !== operation ||
      new Set(body.files.map(f => f.fileId)).size !== body.files.length ||
      !Buffer.from(JSON.stringify(body)).equals(data)) unsafe()
  await match(path, stat)
  return { path, stat, files: body.files }
}

// A fresh authorized() transaction must acquire the account lock before
// this runs. Never infer rollback from an exception or a missing response.
export async function settleFiles(db: PoolClient, ctx: Scope): Promise<'absent' | 'retained' | 'removed'> {
  const { storage, spaceId, operation } = ctx
  if (!Check(id, operation) || !Check(id, spaceId) ||
      (await db.query('SELECT current_space() AS id')).rows[0]?.id !== spaceId) unsafe()
  let record: Awaited<ReturnType<typeof read>>
  try { record = await read(ctx) } catch (e) {
    if (missing(e)) return 'absent'
    unsafe()
  }
  const { rows: [prior] } = await db.query('SELECT route,result FROM operations WHERE operation_id=$1', [operation])
  const { rows } = await db.query<{ id: string, bytes: number, sha256: string }>(
    'SELECT id,bytes::float8 AS bytes,sha256 FROM files WHERE id=ANY($1::uuid[])', [record.files.map(f => f.fileId)])
  if (prior) {
    if (prior.route !== 'POST /restores' || !Check(restoreCompleted, prior.result) ||
        prior.result.verifiedFiles !== record.files.length || rows.length !== record.files.length) unsafe()
  } else if (rows.length) unsafe()
  // A missing or disconnected volume is never evidence that the original
  // files have gone. Publication created this directory before the journal.
  await directory(storage, spaceId)
  const dbFiles = new Map(rows.map(row => [row.id, row]))
  const remove: Entry[] = []
  for (const entry of record.files) {
    const row = dbFiles.get(entry.fileId)
    if (prior && (row?.bytes !== entry.bytes || row.sha256 !== entry.sha256)) unsafe()
    try { await check(storage, spaceId, entry) } catch (e) {
      if (!prior && missing(e)) continue
      unsafe()
    }
    if (!prior) remove.push(entry)
  }
  // First verify the entire set, then recheck identity before each unlink.
  for (const entry of remove) {
    const path = join(await directory(storage, spaceId), entry.fileId)
    await match(path, entry)
    await unlink(path)
  }
  await match(record.path, record.stat)
  await unlink(record.path)
  return prior ? 'retained' : 'removed'
}

// Under a fresh account lock, reconcile abandoned publications even when
// the browser lost its operation key. Ignore unrelated names (including
// partial writes). An ambiguous journal stops this account's preflight.
export async function settlePending(db: PoolClient, ctx: Omit<Scope, 'operation'>, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!Check(id, ctx.spaceId) || (await db.query('SELECT current_space() AS id')).rows[0]?.id !== ctx.spaceId) unsafe()
  privateFiles(ctx.journal)
  if (!(await lstat(ctx.journal)).isDirectory() || await realpath(ctx.journal) !== ctx.journal) unsafe()
  let folder: string
  try { folder = await directory(ctx.journal, ctx.spaceId) } catch (e) {
    if (missing(e)) return
    unsafe()
  }
  // Snapshot the names before unlinking. A bounded batch prevents a large
  // directory from being silently accepted after only a partial inspection.
  const pending: string[] = []
  for await (const entry of await opendir(folder)) {
    signal.throwIfAborted()
    if (!Check(id, entry.name)) continue
    if (!entry.isFile() || pending.length >= 64) unsafe()
    pending.push(entry.name)
  }
  for (const operation of pending) {
    signal.throwIfAborted()
    if (await settleFiles(db, { ...ctx, operation }) === 'absent') unsafe()
  }
}
