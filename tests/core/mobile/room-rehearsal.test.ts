import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { compareReopen } from './room-rehearsal.ts'

const previous = {
  packageName: 'org.angenesis.eln.debug', signer: 'a'.repeat(64), sha256: 'b'.repeat(64),
  versionCode: 1, versionName: '0.1.0-debug',
}
const pair = { previous, candidate: { ...previous, sha256: 'c'.repeat(64), versionCode: 3, versionName: '0.1.2-debug' } }
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const before = {
  drafts: ['离线合成记录🧪0', '离线合成记录🧪1', '仅本机第二版🧪'].map((text, i) => ({
    id: hash('draft' + i), textSha256: hash(text), revision: i === 2 ? 2 : 1,
    pendingKeys: i === 2 ? [hash('pending')] : [],
    slots: [0, 1].map(j => ({
      localFileId: hash(i + '-' + j), bytes: 16387,
      sha256: hash(Buffer.from(Array.from({ length: 16387 }, (_, n) => (n + i + j) % 128))),
    })),
  })),
  historySha256: hash('synthetic history'), revisions: 4, confirmed: 2, pending: 1,
}

test('Room rehearsal requires both independent file evidence and the full journal fingerprint', () => {
  expect(() => compareReopen(before, structuredClone(before), pair)).not.toThrow()
  for (const mutate of [
    (data: typeof before) => { data.drafts[1]!.slots.reverse() },
    (data: typeof before) => { data.drafts[2]!.pendingKeys = [] },
    (data: typeof before) => { data.drafts[0]!.slots[0]!.sha256 = hash('changed') },
    (data: typeof before) => { data.drafts[1]!.textSha256 = hash('changed') },
    (data: typeof before) => { data.revisions-- },
  ]) {
    const corrupt = structuredClone(before)
    mutate(corrupt)
    expect(() => compareReopen(corrupt, structuredClone(corrupt), pair)).toThrow()
  }
  expect(() => compareReopen(before, { ...before, historySha256: hash('old version changed') }, pair))
    .toThrow('HISTORY_CHANGED')
})

test('N13 sees changed pending operation IDs and duplicate slots even when counts and hashes match', () => {
  const changed = structuredClone(before)
  changed.drafts[2]!.pendingKeys = [hash('another operation')]
  expect(() => compareReopen(before, changed, pair)).toThrow('N13_')
  const reused = structuredClone(before)
  reused.drafts[1]!.slots[0]!.localFileId = reused.drafts[0]!.slots[1]!.localFileId
  expect(() => compareReopen(reused, structuredClone(reused), pair)).toThrow('N13_INVALID')
  expect(() => compareReopen(before, before, { ...pair, candidate: { ...pair.candidate, signer: 'e'.repeat(64) } }))
    .toThrow('SIGNER_CHANGED')
})
