import type { PoolClient } from 'pg'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { originals } from '../storage/originals.ts'
import { validBackupSource } from './restore-sources.ts'
import { validateSourceAncestry } from './source-ancestry.ts'

type Head = { sourceId: string, version: number, createdAt: string }
type Version = { authorId: string, detail: SourceDetail }
type File = { fileId: string, bytes: number, sha256: string, verifiedAt: string }
type Slot = Omit<File, 'verifiedAt'> & {
  verifiedAt: string | null, sourceId: string, localFileId: string, name: string, mediaType: string, relativePath: string | null,
  capturedAt: string | null,
}
type Link = { sourceId: string, version: number, position: number, fileId: string }

function invalid(): never { throw new Error('INVALID_BACKUP_SOURCES') }
function missing(): never { throw new Error('ATTACHMENT_MISSING') }

// Require a complete correspondence between each stored manifest, its ordered
// relational index and the actual private file. A later archive writer must
// recheck its own stream against these pins before releasing the package.
function assemble(heads: Head[], versions: Version[], files: Slot[], links: Link[]) {
  const byId = new Map(files.map(file => [file.fileId, file]))
  const seen = new Set<string>()
  let v = 0, i = 0
  for (const head of heads) {
    for (let n = 1; n <= head.version; n++) {
      const { detail } = versions[v++] ?? invalid()
      if (head.sourceId !== detail.sourceId || n !== detail.version || !validBackupSource(detail)) invalid()
      if (detail.source.kind !== 'managed') continue
      for (const [position, entry] of detail.source.files.entries()) {
        const link = links[i++] ?? invalid()
        const slot = byId.get(link.fileId) ?? invalid()
        if (link.sourceId !== head.sourceId || link.version !== n || link.position !== position ||
            slot.sourceId !== head.sourceId || slot.localFileId !== entry.localFileId ||
            slot.capturedAt !== (entry.capturedAt ?? null) ||
            slot.relativePath !== (entry.relativePath ?? null) || slot.name !== entry.name || slot.mediaType !== entry.mediaType ||
            slot.bytes !== entry.bytes || slot.sha256 !== entry.sha256) invalid()
        if (!slot.verifiedAt) missing()
        detail.files.push({ localFileId: entry.localFileId, fileId: slot.fileId, state: 'verified' })
        seen.add(slot.fileId)
      }
    }
  }
  if (v !== versions.length || i !== links.length || seen.size !== files.length) invalid()
}

// Only inside authorized() after enterBusiness(), with the user lock held.
// The caller cannot specify a space or any path inside the storage root.
export async function readBackupSources(db: PoolClient, root: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const { rows: [scope] } = await db.query<{ id: string }>('SELECT current_space() AS id')
  if (!scope?.id) invalid()
  const { rows: heads } = await db.query<Head>(`SELECT id AS "sourceId", version,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM sources WHERE space_id=current_space() ORDER BY id`)
  const { rows } = await db.query<Omit<SourceDetail, 'files'> & { authorId: string }>(`SELECT
    source_id AS "sourceId", version, author_id AS "authorId", parent_version AS "parentVersion",
    source, note, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM source_versions WHERE space_id=current_space() ORDER BY source_id,version`)
  const versions: Version[] = rows.map(({ authorId, ...rest }) => ({ authorId, detail: { ...rest, files: [] } }))
  const { rows: slots } = await db.query<Slot>(`SELECT id AS "fileId", source_id AS "sourceId",
    local_file_id AS "localFileId", name, relative_path AS "relativePath", captured_at AS "capturedAt", media_type AS "mediaType", bytes::float8 AS bytes, sha256,
    to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "verifiedAt"
    FROM files WHERE space_id=current_space() ORDER BY id`)
  const { rows: links } = await db.query<Link>(`SELECT source_id AS "sourceId", version, position, file_id AS "fileId"
    FROM source_files WHERE space_id=current_space() ORDER BY source_id,version,position`)
  signal.throwIfAborted()
  assemble(heads, versions, slots, links)
  validateSourceAncestry(versions.map(row => row.detail))
  const store = originals(root)
  const files: File[] = []
  for (const { fileId, bytes, sha256, verifiedAt } of slots) {
    signal.throwIfAborted()
    if (!verifiedAt || !Number.isSafeInteger(bytes) ||
        !await store.present(scope.id, fileId, { bytes, sha256 })) missing()
    files.push({ fileId, bytes, sha256, verifiedAt })
  }
  signal.throwIfAborted()
  return { heads, versions, files }
}
