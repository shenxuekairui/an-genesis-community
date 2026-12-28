import { Type as T, type Static } from '@sinclair/typebox'

// N13 / N11: offline upgrade evidence, synthetic account aliases only.
// No file paths, tokens, record bodies or real device identifiers.
const closed = { additionalProperties: false }
const alias = T.String({ pattern: '^[a-zA-Z0-9_-]{1,80}$' })
const digest = T.String({ pattern: '^[0-9a-f]{64}$' })
const version = T.Integer({ minimum: 1 })
const slot = T.Object({
  localFileId: alias, bytes: T.Integer({ minimum: 0 }), sha256: digest,
}, closed)
const draft = T.Object({
  id: alias, revision: version, textSha256: digest, slots: T.Array(slot),
  pendingKeys: T.Array(alias, { uniqueItems: true }),
}, closed)

export const deviceSnapshot = T.Object({
  format: T.Literal('device-snapshot/1'),
  packageName: T.Literal('org.angenesis.eln.debug'),
  versionCode: version,
  certificateSha256: digest,
  partitionAlias: alias,
  drafts: T.Array(draft),
}, closed)
export type DeviceSnapshot = Static<typeof deviceSnapshot>

export const exampleSnapshot: DeviceSnapshot = {
  format: 'device-snapshot/1', packageName: 'org.angenesis.eln.debug',
  versionCode: 1, certificateSha256: '0'.repeat(64), partitionAlias: 'test-a',
  drafts: [{
    id: 'draft-1', revision: 2,
    textSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    slots: [{
      localFileId: 'slot-1', bytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    }],
    pendingKeys: ['op-1'],
  }],
}
