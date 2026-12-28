import assert from 'node:assert/strict'
import { lstat, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { transaction } from '../../server/src/platform/database.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>

// This fixture owns a new synthetic space. Retain the host's backup authorization
// catalog and its operation FK, removing only the supplied data operation keys.
export async function clearSynthetic(fixture: Pick<Fixture, 'owner' | 'root'> & { alpha: { spaceId: string } }, keys: string[]) {
  const space = fixture.alpha.spaceId
  const files = await transaction(fixture.owner, async db => {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM files WHERE space_id=$1 AND verified_at IS NOT NULL', [space])
    for (const table of ['record_sources', 'record_links', 'revisions', 'records',
      'source_files', 'files', 'source_versions', 'sources']) {
      await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [space])
    }
    await db.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', [space, keys])
    // Keep the real account author. Only synthetic historical authors prevent 009 rollback.
    await db.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [space])
    return rows
  })
  for (const { id } of files) {
    const path = join(fixture.root, space, id)
    const stat = await lstat(path)
    assert(stat.isFile() && stat.nlink === 1 && await realpath(path) === path)
    await unlink(path)
  }
}
