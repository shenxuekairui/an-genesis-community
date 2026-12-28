import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import { session } from '../../contracts/core.ts'
import { invitationList, invitationReceipt } from '../../contracts/identity.ts'
import { backupReady } from '../../contracts/recovery.ts'
import type { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { resetTest } from '../../infra/local/reset.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { checkBackup } from '../portability/backup.ts'
import { seedAnalysis } from './cold-pair-analysis.ts'
import { seedMaterial } from './cold-pair-material.ts'
import { digest, transport, type Actor } from './cold-pair-port.ts'
import { sourceFixture } from './source-fixture.ts'

export type Database = ReturnType<typeof cluster>
export const quotaBytes = 4194304
export const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
type Fixture = Awaited<ReturnType<typeof sourceFixture>>

async function issue(f: Fixture, directory: string, actor: Actor, tag: 'A' | 'B', file: string, step: string) {
  const send = transport(f.app, actor)
  const material = await seedMaterial(send, tag, file, step)
  const analysis = await seedAnalysis(send, tag, material.measurementId)
  const job: unknown = (await send('POST', '/backups', 201, {})).json()
  assert(Check(backupReady, job))
  const path = '/backups/' + job.jobId + '/download'
  const bytes = (await send('GET', path, 200)).rawPayload
  assert(bytes.length === job.bytes && digest(bytes) === job.sha256)
  assert.equal(checkBackup(bytes, job).status, 'copy-verified')
  const copy = join(directory, tag + '.elnbackup')
  await writeFile(copy, bytes, { flag: 'wx', mode: 0o600 })
  // Model a separate, trusted operator snapshot. Never take the owner, the
  // space or any authority from the uploaded package. No login is copied.
  const { rows } = await f.owner.query<{ grant: string }>(`SELECT json_build_object(
    'grant',row_to_json(b),'operation',row_to_json(o))::text AS grant
    FROM private_backups b JOIN operations o USING(space_id,operation_id)
    WHERE current_database()='eln_test' AND b.space_id=$1 AND b.job_id=$2
      AND b.bytes=$3 AND b.sha256=$4 AND b.expires_at>clock_timestamp() AND o.route='POST /backups'`,
  [actor.spaceId, job.jobId, job.bytes, job.sha256])
  assert.equal(rows.length, 1)
  const grant = rows[0]!.grant
  for (const value of [material.word, material.recordId, actor.cookie.split('=')[1]!, actor.csrf, 'password_hash']) {
    assert(!grant.includes(value))
  }
  // Authority stays in the operator process. Only the two archives go to disk.
  return { tag, copy, path, job, material, analysis, grant, prior: actor,
    user: { login: 'cold-' + tag.toLowerCase() + '-' + randomUUID(), password: randomUUID() } }
}

export type Issued = Awaited<ReturnType<typeof issue>>
export async function issuePair(source: Database, directory: string) {
  if (!source.control('start')) throw new Error('Test cluster already in use')
  try {
    await bootstrap(source)
    const issuer = join(dirname(source.blobs), 'pair-issuer-' + randomUUID())
    await mkdir(issuer)
    try {
      const f = await sourceFixture({ backupRoot: issuer, limits, quotaBytes })
      try {
        const admin = transport(f.app, f.alpha)
        const invite: unknown = (await admin('POST', '/invitations', 201, {})).json()
        assert(Check(invitationReceipt, invite))
        const file = randomUUID(), step = randomUUID()
        const a = await issue(f, directory, f.alpha, 'A', file, step)
        const b = await issue(f, directory, f.beta, 'B', file, step)
        assert(a.job.sha256 !== b.job.sha256 && f.alpha.spaceId !== f.beta.spaceId)
        await admin('GET', b.path, 404)
        await transport(f.app, f.beta)('GET', a.path, 404)
        // Confirm that the very same sessions and unclaimed invitation
        // are still usable immediately before taking the issuer offline.
        for (const actor of [f.alpha, f.beta]) {
          const current: unknown = (await transport(f.app, actor)('GET', '/session', 200)).json()
          assert(Check(session, current) && current.spaceId === actor.spaceId && !current.aiEnabled)
        }
        const list: unknown = (await admin('GET', '/invitations', 200)).json()
        assert(Check(invitationList, list) && list.items.some(row =>
          row.id === invite.invitationId && row.status === 'active' && row.expiresAt === invite.expiresAt))
        return { a, b, invite: invite.token }
      } finally {
        try {
          // Return only our fixtures to the empty state required by 014–020.
          await transaction(f.owner, async db => {
            const spaces = [f.alpha.spaceId, f.beta.spaceId]
            for (const table of ['analysis_events', 'measurements', 'template_versions', 'field_versions']) {
              await db.query('DELETE FROM ' + table + " WHERE current_database()='eln_test' AND space_id=ANY($1::uuid[])", [spaces])
            }
          })
        } finally { await f.close() }
      }
    } finally {
      assert.equal(await realpath(issuer), issuer)
      await rm(issuer, { recursive: true })
      await resetTest()
    }
  } finally { source.control('stop') }
}
