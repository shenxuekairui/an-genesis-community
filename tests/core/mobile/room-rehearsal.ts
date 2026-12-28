import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { deviceSnapshot } from '../../../contracts/device-snapshot.ts'
import { assertUpgrade, type ApkEvidence } from '../../../infra/mobile/apk-pair.ts'
import { compareUpgradeSnapshots } from '../../device/n13/index.ts'

const sample = T.Object({
  drafts: deviceSnapshot.properties.drafts, historySha256: T.String({ pattern: '^[a-f0-9]{64}$' }),
  revisions: T.Literal(4), confirmed: T.Literal(2), pending: T.Literal(1),
}, { additionalProperties: false })

function checked(value: unknown) {
  if (!Check(sample, value) || value.drafts.length !== 3) throw new Error('INVALID_ROOM_SAMPLE')
  const heads = new Map(value.drafts.map(draft => [draft.textSha256, draft]))
  for (let i = 0; i < 3; i++) {
    const latest = i === 2
    const body = latest ? '仅本机第二版🧪' : '离线合成记录🧪' + i
    const head = heads.get(createHash('sha256').update(body).digest('hex'))
    if (!head || head.revision !== (latest ? 2 : 1) || head.pendingKeys.length !== (latest ? 1 : 0) ||
        head.slots.length !== 2) throw new Error('UNEXPECTED_ROOM_HEAD')
    for (const [index, slot] of head.slots.entries()) {
      const original = Buffer.alloc(16387)
      for (let n = 0; n < original.length; n++) original[n] = (n + index + i) % 128
      if (slot.bytes !== original.length || slot.sha256 !== createHash('sha256').update(original).digest('hex')) {
        throw new Error('UNEXPECTED_ROOM_SLOT')
      }
    }
  }
  return value
}

// The two samples come from one JVM build across a Room close/reopen.
// Package metadata identifies independently checked archives, never an installation.
export function compareReopen(before: unknown, after: unknown, pair?: { previous: ApkEvidence, candidate: ApkEvidence }) {
  const a = checked(before)
  const b = checked(after)
  if (a.historySha256 !== b.historySha256) throw new Error('HISTORY_CHANGED')
  if (pair) {
    assertUpgrade(pair.previous, pair.candidate)
    const bind = (apk: ApkEvidence, data: typeof a) => ({
      format: 'device-snapshot/1', partitionAlias: 'synthetic-room-rehearsal', drafts: data.drafts,
      packageName: apk.packageName, versionCode: apk.versionCode, certificateSha256: apk.signer,
    })
    const result = compareUpgradeSnapshots(bind(pair.previous, a), bind(pair.candidate, b))
    if (!result.ok) throw new Error('N13_' + result.status.toUpperCase())
  }
  if (!isDeepStrictEqual(a, b)) throw new Error('ROOM_SAMPLE_CHANGED')
}
