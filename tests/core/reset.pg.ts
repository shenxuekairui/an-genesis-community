import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resetTest } from '../../infra/local/reset.ts'
import { expect, test } from 'vitest'
import { cluster } from '../../infra/local/cluster.ts'
import { localPool, migrate, spaces } from '../../infra/local/database.ts'
import { inSpace } from '../../server/src/platform/database.ts'

test('wrong instance, missing test identity and a foreign root all fail closed before rollback', async () => {
  const local = cluster('test')
  await expect(migrate({ ...local, mode: 'dev' }, 0)).rejects.toThrow('Only synthetic')
  await expect(migrate({ ...local, id: '0'.repeat(64) }, 0)).rejects.toThrow('marker')
  await expect(migrate({ ...local, data: local.blobs }, 0)).rejects.toThrow('Wrong PostgreSQL')
  await expect(migrate({ ...local, owner: { ...local.owner, database: 'postgres' } }, 0)).rejects.toThrow()
  const stamp = join(local.blobs, '.instance')
  const saved = stamp + '-' + randomUUID()
  await rename(stamp, saved)
  try {
    await writeFile(stamp, 'wrong instance', { flag: 'wx' })
    await expect(resetTest()).rejects.toThrow('Wrong blob root')
  } finally {
    await unlink(stamp)
    await rename(saved, stamp)
  }
  const dir = join(local.blobs, randomUUID())
  await mkdir(dir)
  const partial = join(dir, randomUUID() + '.part')
  try {
    await writeFile(partial, 'synthetic')
    await expect(resetTest()).rejects.toThrow('Unexpected test file')
    expect(await readFile(partial, 'utf8')).toBe('synthetic')
  } finally {
    await unlink(partial)
    await rmdir(dir)
  }
  const pool = await localPool('test')
  try {
    for (const id of spaces) {
      const result = await inSpace(pool, id, db => db.query('SELECT space_id FROM preferences'))
      expect(result.rows).toEqual([{ space_id: id }])
    }
  } finally { await pool.end() }
})
