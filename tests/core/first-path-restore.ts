import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { backupReady, restoreCompleted, restoreValidated, type BackupReady } from '../../contracts/recovery.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { clearSynthetic } from './restore-fixture.ts'
import type { identityFixture } from './identity-fixture.ts'

type Fixture = Awaited<ReturnType<typeof identityFixture>>

// Simulate loss only for the invited account that just downloaded this package.
// Retain the host's authorization catalog and the operation FK of every backup.
async function emptySyntheticSpace(fixture: Fixture, originals: string, spaceId: string, job: BackupReady) {
  const root = await realpath(originals)
  const directory = join(root, spaceId)
  assert.equal(await realpath(directory), directory)
  const keys = await transaction(fixture.owner, async db => {
    const issued = await db.query(`SELECT 1 FROM private_backups
      WHERE current_database()='eln_test' AND space_id=$1 AND job_id=$2 AND bytes=$3 AND sha256=$4`,
    [spaceId, job.jobId, job.bytes, job.sha256])
    assert.equal(issued.rowCount, 1, 'Expected this exact backup in the isolated test space')
    // Export previews and workflow pins reference revisions. Drop these handles
    // before the shared fixture removes records and their verified originals.
    for (const table of ['markdown_previews', 'workflow_pins', 'workflow_versions', 'events', 'runs']) {
      await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [spaceId])
    }
    const { rows } = await db.query<{ id: string }>(`SELECT operation_id AS id FROM operations
      WHERE space_id=$1 AND route NOT IN ('POST /backups', 'PATCH /preferences', 'POST /restores/validate')`, [spaceId])
    return rows.map(row => row.id)
  })
  await clearSynthetic({ owner: fixture.owner, root, alpha: { spaceId } }, keys)
  assert.deepEqual(await readdir(directory), [])
}

export async function restoreFirstPath(page: Page, fixture: Fixture, originals: string, spaceId: string,
  check: () => Promise<void>) {
  const api = new URL('/api/v1/', page.url()).href
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  async function post(label: string, path: string): Promise<unknown> {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === api + path && r.request().method() === 'POST'),
      button(label).click(),
    ])
    assert.equal(response.status(), 201, label)
    return response.json()
  }

  await button('私有备份').click()
  const job = await post('创建备份', 'backups')
  assert(Check(backupReady, job))
  await page.getByText(job.sha256, { exact: true }).waitFor()
  const [download, response] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForResponse(api + 'backups/' + job.jobId + '/download'),
    button('下载备份').click(),
  ])
  assert.equal(response.status(), 200)
  const name = download.suggestedFilename()
  assert.equal(name, 'an-genesis-' + job.jobId + '.elnbackup')
  const buffer = await readFile(await download.path())
  await download.delete()
  assert.equal(buffer.length, job.bytes)
  assert.equal(createHash('sha256').update(buffer).digest('hex'), job.sha256)

  await emptySyntheticSpace(fixture, originals, spaceId, job)
  await page.getByLabel('选择私有备份包').setInputFiles({ name, mimeType: 'application/octet-stream', buffer })
  const validation = await post('预检备份', 'restores/validate')
  assert(Check(restoreValidated, validation))
  assert.equal(validation.packageBytes, buffer.length)
  assert(validation.counts.files > 0)
  await page.getByText('预检通过，目标空间为空。', { exact: true }).waitFor()
  assert(await button('确认恢复').isDisabled())
  await page.getByLabel(/确认目标为空空间/).check()
  try {
    const restored = await post('确认恢复', 'restores')
    assert(Check(restoreCompleted, restored))
    assert.deepEqual(restored.counts, validation.counts)
    assert.equal(restored.verifiedFiles, validation.counts.files)
    assert(restored.remapped > 0)
    await page.getByText('恢复完成，已核验原件和关联。', { exact: true }).waitFor()
    await check()
  } finally {
    // Schema 009 refuses a lossy downgrade with restored historical authors.
    // Remove only this fixture's issued space before the next migration rehearsal.
    await emptySyntheticSpace(fixture, originals, spaceId, job)
  }
}
