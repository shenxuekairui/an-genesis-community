import { createHash } from 'node:crypto'
import { exampleRestoreEvidence } from '../../contracts/restore-snapshot.ts'
import type { RecordDetail } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'

const key = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const clock = '2026-12-24T03:00:00.000000Z'
const hash = (data: Buffer) => createHash('sha256').update(data).digest()
export function pin(data: Buffer) {
  return { bytes: data.length, sha256: hash(data).toString('hex') }
}

// Hand-built fixture. Interoperability with the actual encoder is checked separately by Vitest.
export function sample(original = Buffer.from('abc')) {
  const authorId = key(9), fileId = key(4), localFileId = key(5)
  const version = (n: number): SourceDetail => ({
    sourceId: key(2), version: n, createdAt: clock, parentVersion: n === 1 ? null : n - 1, note: null,
    files: [{ fileId, localFileId, state: 'verified' }],
    source: { kind: 'managed', files: [{ localFileId, ...pin(original), name: 'synthetic.bin',
      mediaType: 'application/octet-stream' }] },
  })
  const external: SourceDetail = {
    sourceId: key(3), version: 1, createdAt: clock, parentVersion: null, note: null,
    files: [], source: { kind: 'external', locator: 'synthetic-only/1/fid' },
  }
  const snapshot: RecordDetail = {
    recordId: key(1), revisionId: key(6), version: 1, body: '仅合成迁出核对', kind: 'note',
    sourceRefs: [{ sourceId: key(2), version: 2 }, { sourceId: key(3), version: 1 }],
    occurred: { precision: 'unknown', localDate: null }, execution: 'draft', sections: {}, filing: 'unfiled',
    createdAt: '2026-12-24T03:00:00.000Z', modifiedAt: '2026-12-24T03:00:00.000Z',
    relatedIds: [], mergedInto: null, mergedIds: [], events: [],
  }
  const inventory = {
    sources: {
      heads: [{ sourceId: key(2), version: 2, createdAt: clock }, { sourceId: key(3), version: 1, createdAt: clock }],
      versions: [version(1), version(2), external].map(detail => ({ authorId, detail })),
      files: [{ fileId, verifiedAt: clock, ...pin(original) }],
    },
    records: { heads: [structuredClone(snapshot)], revisions: [{ snapshot, operationId: key(7), authorId,
      createdAt: clock, reason: null, undoes: null, restores: null, action: 'create', evidence: [] }] },
    folders: [], workflows: [],
  }
  const evidence = Buffer.from(JSON.stringify(exampleRestoreEvidence()))
  return { inventory, original, evidence }
}

export function frame(json: string, content: Buffer) {
  const manifest = Buffer.from(json)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(manifest.length)
  const body = Buffer.concat([Buffer.from('eln-backup/1\n'), size, manifest, content])
  return Buffer.concat([body, hash(body)])
}
