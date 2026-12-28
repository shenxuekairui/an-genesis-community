import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceCatalogPort, SourceKey, SourceListQuery } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import {
  classifyRecordAvailability,
  createCatalogService,
  pinnedSourceKey,
} from './index.ts'

function createExternalPairSpace() {
  const records: RecordDetail[] = []
  const sources = new Map<string, SourceDetail[]>()
  let clockMs = Date.parse('2026-12-22T09:00:00.000Z')

  function nextIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addExternalSource(input: {
    readonly sourceId?: string | undefined
    readonly version?: number | undefined
    readonly locator: string
    readonly device?: string | undefined
    readonly detailsDevice?: string | undefined
    readonly detailsFilename?: string | undefined
    readonly detailsNote?: string | undefined
    readonly note?: string | null | undefined
  }) {
    const sourceId = input.sourceId ?? randomUUID()
    const version = input.version ?? 1
    const hasDetails =
      input.detailsDevice !== undefined ||
      input.detailsFilename !== undefined ||
      input.detailsNote !== undefined
    const detail: SourceDetail = {
      sourceId,
      version,
      parentVersion: version > 1 ? version - 1 : null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: input.note ?? null,
      files: [],
      source: {
        kind: 'external',
        locator: input.locator,
        ...(input.device !== undefined ? { device: input.device } : {}),
        ...(hasDetails
          ? {
              details: {
                ...(input.detailsDevice !== undefined ? { device: input.detailsDevice } : {}),
                ...(input.detailsFilename !== undefined ? { filename: input.detailsFilename } : {}),
                ...(input.detailsNote !== undefined ? { note: input.detailsNote } : {}),
              },
            }
          : {}),
      },
    }
    const list = sources.get(sourceId) ?? []
    list.push(structuredClone(detail))
    sources.set(sourceId, list)
    return { sourceId, version, detail }
  }

  function addManagedSource(names: readonly string[]) {
    const sourceId = randomUUID()
    const localIds = names.map(() => randomUUID())
    const fileIds = names.map(() => randomUUID())
    const detail: SourceDetail = {
      sourceId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: names.map((_, idx) => ({
        localFileId: localIds[idx]!,
        fileId: fileIds[idx]!,
        state: 'verified',
      })),
      source: {
        kind: 'managed',
        files: names.map((name, idx) => ({
          localFileId: localIds[idx]!,
          name,
          mediaType: 'image/png',
          bytes: 1024 + idx * 64,
          sha256: String((idx % 9) + 1).repeat(64),
        })),
      },
    }
    sources.set(sourceId, [structuredClone(detail)])
    return { sourceId, version: 1, detail }
  }

  function addRecord(input: {
    readonly body: string
    readonly sourceRefs: readonly SourceRef[]
    readonly events?: readonly RecordDetail['events'][number][] | undefined
  }): RecordDetail {
    const now = nextIso()
    const rec: RecordDetail = {
      recordId: randomUUID(),
      version: 1,
      revisionId: randomUUID(),
      kind: 'experiment',
      body: input.body,
      sourceRefs: structuredClone([...input.sourceRefs]),
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'draft',
      sections: {},
      relatedIds: [],
      filing: 'archived',
      createdAt: now,
      modifiedAt: now,
      events: structuredClone([...(input.events ?? [])]),
      mergedInto: null,
      mergedIds: [],
    }
    records.push(rec)
    return rec
  }

  const catalogPort: CatalogPort = {
    async list() {
      return { items: records.map((r) => structuredClone(r)), nextCursor: null }
    },
    async folders(): Promise<Folder[]> {
      return []
    },
    async mutate(_cmd: FolderCommand): Promise<Folder> {
      throw new Error('unused')
    },
  }

  const sourcePort: SourceCatalogPort = {
    async list(_query: SourceListQuery, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const latest = Array.from(sources.values())
        .map((vers) => vers[vers.length - 1]!)
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
        .map(({ parentVersion: _p, duplicates: _d, ...rest }) => structuredClone(rest))
      return { items: latest, nextCursor: null }
    },
    async read(key: SourceKey, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const hit = sources.get(key.sourceId)?.find((v) => v.version === key.version)
      return hit ? structuredClone(hit) : null
    },
  }

  const service = createCatalogService({
    catalog: catalogPort,
    sources: sourcePort,
    scopeBinding: 'external-pair-scope',
  })

  return { addExternalSource, addManagedSource, addRecord, service }
}

describe('A06 paired external source metadata isolation (PAIR.patch)', () => {
  test('record with external A (locator, no device) + external B (locator + device): availInfo, filter-only, and body hits NEVER mix A locator with B device', async () => {
    const space = createExternalPairSpace()
    const extA = space.addExternalSource({
      locator: '/data/run-A/raw.dat',
    })
    const extB = space.addExternalSource({
      locator: '/data/run-B/spec.csv',
      device: '工作站-NMR02',
      detailsDevice: '工作站-NMR02',
      detailsFilename: 'spec.csv',
    })
    const rec = space.addRecord({
      body: 'E-901 双外链标题\n第二行正文：双外链正文命中配对校验',
      sourceRefs: [
        { sourceId: extA.sourceId, version: 1 },
        { sourceId: extB.sourceId, version: 1 },
      ],
    })

    // 1. Direct classifyRecordAvailability unit invariant
    const srcMap = new Map([
      [pinnedSourceKey(extA.sourceId, 1), extA.detail],
      [pinnedSourceKey(extB.sourceId, 1), extB.detail],
    ])
    const avail = classifyRecordAvailability(rec, srcMap, true)
    expect(avail.availability).toBe('external')
    expect(avail.hasExternalOnly).toBe(true)
    expect(avail.externalLocator).toBe('/data/run-A/raw.dat')
    expect(avail.externalDevice).toBeUndefined()
    expect(avail.primaryFilename).toBe('/data/run-A/raw.dat')

    // 2. Body hit (smart & literal): locator & filename strictly from A, device MUST remain undefined (never B's device!)
    for (const mode of ['smart', 'literal'] as const) {
      const bodyRes = await space.service.search({ query: '双外链正文命中配对校验', mode })
      expect(bodyRes.items, `body mode=${mode}`).toHaveLength(1)
      expect(bodyRes.items[0]?.matchKind).toBe('body')
      expect(bodyRes.items[0]?.externalLocator).toBe('/data/run-A/raw.dat')
      expect(bodyRes.items[0]?.externalDevice).toBeUndefined()
      expect(bodyRes.items[0]?.filename).toBe('/data/run-A/raw.dat')
    }

    // 3. Filter-only empty query: same atomic pairing from A, never backfilling B's device
    const filterOnly = await space.service.search({ query: '', mode: 'smart' })
    expect(filterOnly.items).toHaveLength(1)
    expect(filterOnly.items[0]?.externalLocator).toBe('/data/run-A/raw.dat')
    expect(filterOnly.items[0]?.externalDevice).toBeUndefined()
    expect(filterOnly.items[0]?.filename).toBe('/data/run-A/raw.dat')
  })

  test('matching ONLY second external B filename binds filename, externalLocator, externalDevice, and sourceRefs[0] strictly to B (both when B has device and when only A has device)', async () => {
    // Subcase 1: A has no device, B has device -> searching B's filename 'spec.csv' returns strictly B's locator + B's device!
    const space1 = createExternalPairSpace()
    const extA1 = space1.addExternalSource({
      locator: '/data/run-A/raw.dat',
    })
    const extB1 = space1.addExternalSource({
      locator: '/data/run-B/spec.csv',
      device: '工作站-NMR02',
      detailsDevice: '工作站-NMR02',
      detailsFilename: 'spec.csv',
    })
    const refA1: SourceRef = { sourceId: extA1.sourceId, version: 1 }
    const refB1: SourceRef = { sourceId: extB1.sourceId, version: 1 }
    space1.addRecord({
      body: 'E-902 命中第二外链有设备',
      sourceRefs: [refA1, refB1],
    })

    for (const mode of ['smart', 'literal'] as const) {
      const resB = await space1.service.search({ query: 'spec.csv', mode })
      expect(resB.items, `B with device mode=${mode}`).toHaveLength(1)
      expect(resB.items[0]?.matchKind).toBe('filename')
      expect(resB.items[0]?.filename).toBe('/data/run-B/spec.csv')
      expect(resB.items[0]?.externalLocator).toBe('/data/run-B/spec.csv')
      expect(resB.items[0]?.externalDevice).toBe('工作站-NMR02')
      expect(resB.items[0]?.sourceRefs).toEqual([refB1, refA1])
    }

    // Searching ONLY B's device ('工作站-NMR02', source_text hit) also pairs strictly to B!
    const resBDevice = await space1.service.search({ query: '工作站-NMR02', mode: 'smart' })
    expect(resBDevice.items).toHaveLength(1)
    expect(resBDevice.items[0]?.matchKind).toBe('source_text')
    expect(resBDevice.items[0]?.filename).toBe('spec.csv')
    expect(resBDevice.items[0]?.externalLocator).toBe('/data/run-B/spec.csv')
    expect(resBDevice.items[0]?.externalDevice).toBe('工作站-NMR02')
    expect(resBDevice.items[0]?.sourceRefs).toEqual([refB1, refA1])

    // Subcase 2 (reverse): A HAS device, B has NO device -> searching B's filename 'target-b.fid' MUST emit B's locator with device=undefined (never A's device!)
    const space2 = createExternalPairSpace()
    const extA2 = space2.addExternalSource({
      locator: '/data/run-A/raw.dat',
      device: '工作站-A01',
      detailsDevice: '工作站-A01',
      detailsFilename: 'raw.dat',
    })
    const extB2 = space2.addExternalSource({
      locator: '/data/run-B/dir01',
      detailsFilename: 'target-b.fid',
    })
    const refA2: SourceRef = { sourceId: extA2.sourceId, version: 1 }
    const refB2: SourceRef = { sourceId: extB2.sourceId, version: 1 }
    space2.addRecord({
      body: 'E-903 命中第二外链无设备',
      sourceRefs: [refA2, refB2],
    })

    const resBNoDev = await space2.service.search({ query: 'target-b.fid', mode: 'smart' })
    expect(resBNoDev.items).toHaveLength(1)
    expect(resBNoDev.items[0]?.matchKind).toBe('filename')
    expect(resBNoDev.items[0]?.filename).toBe('target-b.fid')
    expect(resBNoDev.items[0]?.externalLocator).toBe('/data/run-B/dir01')
    expect(resBNoDev.items[0]?.externalDevice).toBeUndefined()
    expect(resBNoDev.items[0]?.sourceRefs).toEqual([refB2, refA2])

    // Mixed body + second external filename query ('无设备 target-b.fid') stays strictly paired to B!
    const mixedB = await space2.service.search({ query: '无设备 target-b.fid', mode: 'smart' })
    expect(mixedB.items).toHaveLength(1)
    expect(mixedB.items[0]?.filename).toBe('target-b.fid')
    expect(mixedB.items[0]?.externalLocator).toBe('/data/run-B/dir01')
    expect(mixedB.items[0]?.externalDevice).toBeUndefined()
    expect(mixedB.items[0]?.sourceRefs).toEqual([refB2, refA2])
  })

  test('never mixes managed filename with external locator/device, nor pairs ambiguous duplicate basenames across two distinct external sources', async () => {
    // Subcase 1: Managed A + External B on same record
    const mixedSpace = createExternalPairSpace()
    const managedA = mixedSpace.addManagedSource(['plate-a.png'])
    const extB = mixedSpace.addExternalSource({
      locator: '/data/nmr/b.fid',
      device: '工作站-NMR03',
      detailsDevice: '工作站-NMR03',
      detailsFilename: 'b.fid',
    })
    const refManaged: SourceRef = { sourceId: managedA.sourceId, version: 1 }
    const refExt: SourceRef = { sourceId: extB.sourceId, version: 1 }
    mixedSpace.addRecord({
      body: 'E-904 托管与外链混挂记录',
      sourceRefs: [refManaged, refExt],
    })

    // Body hit binds atomically to primary Managed A -> filename='plate-a.png' with ZERO externalLocator/externalDevice from B!
    const bodyMixed = await mixedSpace.service.search({ query: '托管与外链混挂记录', mode: 'smart' })
    expect(bodyMixed.items).toHaveLength(1)
    expect(bodyMixed.items[0]?.filename).toBe('plate-a.png')
    expect(bodyMixed.items[0]?.externalLocator).toBeUndefined()
    expect(bodyMixed.items[0]?.externalDevice).toBeUndefined()

    // Searching Managed A filename 'plate-a.png' -> ZERO externalLocator/externalDevice from B!
    const imgHit = await mixedSpace.service.search({ query: 'plate-a.png', mode: 'smart' })
    expect(imgHit.items).toHaveLength(1)
    expect(imgHit.items[0]?.filename).toBe('plate-a.png')
    expect(imgHit.items[0]?.externalLocator).toBeUndefined()
    expect(imgHit.items[0]?.externalDevice).toBeUndefined()

    // Searching External B filename 'b.fid' -> strictly External B's locator & device & promoted ref!
    const extHit = await mixedSpace.service.search({ query: 'b.fid', mode: 'smart' })
    expect(extHit.items).toHaveLength(1)
    expect(extHit.items[0]?.filename).toBe('/data/nmr/b.fid')
    expect(extHit.items[0]?.externalLocator).toBe('/data/nmr/b.fid')
    expect(extHit.items[0]?.externalDevice).toBe('工作站-NMR03')
    expect(extHit.items[0]?.sourceRefs).toEqual([refExt, refManaged])

    // Subcase 2: Duplicate basename 'fid' across TWO distinct external sources (A without device, B with device)
    const ambigSpace = createExternalPairSpace()
    const ambA = ambigSpace.addExternalSource({
      locator: '/run-1/fid',
    })
    const ambB = ambigSpace.addExternalSource({
      locator: '/run-2/fid',
      device: '工作站-NMR04',
      detailsDevice: '工作站-NMR04',
      detailsFilename: 'fid',
    })
    ambigSpace.addRecord({
      body: 'E-905 跨外链同名歧义记录',
      sourceRefs: [
        { sourceId: ambA.sourceId, version: 1 },
        { sourceId: ambB.sourceId, version: 1 },
      ],
    })

    // Ambiguous match across two distinct external sources MUST NOT guess A's locator or mix B's device!
    const ambigHit = await ambigSpace.service.search({ query: 'fid', mode: 'smart' })
    expect(ambigHit.items).toHaveLength(1)
    expect(ambigHit.items[0]?.matchKind).toBe('filename')
    expect(ambigHit.items[0]?.matchReason).toContain('2')
    expect(ambigHit.items[0]?.externalLocator).toBeUndefined()
    expect(ambigHit.items[0]?.externalDevice).toBeUndefined()

    // Subcase 3: External A in record.sourceRefs (no device) + External B in record.events[0].sourceRefs (with device)
    const evSpace = createExternalPairSpace()
    const evA = evSpace.addExternalSource({ locator: '/ev-A/orig.dat' })
    const evB = evSpace.addExternalSource({
      locator: '/ev-B/return.csv',
      device: '工作站-回传05',
      detailsDevice: '工作站-回传05',
      detailsFilename: 'return.csv',
    })
    evSpace.addRecord({
      body: 'E-906 事件外链隔离校验',
      sourceRefs: [{ sourceId: evA.sourceId, version: 1 }],
      events: [
        {
          id: randomUUID(),
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          recordedAt: '2026-12-23T10:00:00.000Z',
          body: '次日回传外链B',
          sourceRefs: [{ sourceId: evB.sourceId, version: 1 }],
        },
      ],
    })
    const evBody = await evSpace.service.search({ query: '事件外链隔离校验', mode: 'smart' })
    expect(evBody.items[0]?.externalLocator).toBe('/ev-A/orig.dat')
    expect(evBody.items[0]?.externalDevice).toBeUndefined()
    const evFileB = await evSpace.service.search({ query: 'return.csv', mode: 'smart' })
    expect(evFileB.items[0]?.externalLocator).toBe('/ev-B/return.csv')
    expect(evFileB.items[0]?.externalDevice).toBe('工作站-回传05')
  })
})
