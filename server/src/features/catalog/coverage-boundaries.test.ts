import { randomUUID } from 'node:crypto'
import { describe, expect, test, vi } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceCatalogPort, SourceKey, SourceListQuery } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { createCatalogService } from './index.ts'

function createSyntheticBoundarySpace() {
  const records: RecordDetail[] = []
  const folders: Folder[] = []
  const sources = new Map<string, SourceDetail[]>()
  const undoneSplitIds = new Set<string>()
  let clockMs = Date.parse('2026-12-22T09:00:00.000Z')

  function nextIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addTextSource(text: string, opts?: { readonly sourceId?: string, readonly version?: number, readonly createdAt?: string }) {
    const sourceId = opts?.sourceId ?? randomUUID()
    const version = opts?.version ?? 1
    const detail: SourceDetail = {
      sourceId,
      version,
      parentVersion: version > 1 ? version - 1 : null,
      createdAt: opts?.createdAt ?? '2026-12-22T09:00:00.000Z',
      note: null,
      files: [],
      source: { kind: 'text', text },
    }
    const list = sources.get(sourceId) ?? []
    list.push(structuredClone(detail))
    sources.set(sourceId, list)
    return { sourceId, version, detail }
  }

  function addManagedSource(input: {
    readonly sourceId?: string | undefined
    readonly version?: number | undefined
    readonly createdAt?: string | undefined
    readonly note?: string | null | undefined
    readonly title?: string | undefined
    readonly files: readonly {
      readonly name: string
      readonly mediaType?: string | undefined
      readonly state?: 'verified' | 'pending' | undefined
    }[]
  }) {
    const sourceId = input.sourceId ?? randomUUID()
    const version = input.version ?? 1
    const localFileIds = input.files.map(() => randomUUID())
    const fileIds = input.files.map(() => randomUUID())
    const detail: SourceDetail = {
      sourceId,
      version,
      parentVersion: version > 1 ? version - 1 : null,
      createdAt: input.createdAt ?? '2026-12-22T09:00:00.000Z',
      note: input.note ?? null,
      files: input.files.map((f, idx) => ({
        localFileId: localFileIds[idx]!,
        fileId: fileIds[idx]!,
        state: f.state ?? 'verified',
      })),
      source: {
        kind: 'managed',
        ...(input.title ? { title: input.title } : {}),
        files: input.files.map((f, idx) => ({
          localFileId: localFileIds[idx]!,
          name: f.name,
          mediaType: f.mediaType ?? 'image/png',
          bytes: 1024 + idx * 128,
          sha256: String((idx % 9) + 1).repeat(64),
        })),
      },
    }
    const list = sources.get(sourceId) ?? []
    list.push(structuredClone(detail))
    sources.set(sourceId, list)
    return { sourceId, version, fileIds, localFileIds, detail }
  }

  function addExternalSource(input: {
    readonly locator: string
    readonly filename?: string | undefined
    readonly device?: string | undefined
    readonly note?: string | null | undefined
    readonly createdAt?: string | undefined
  }) {
    const sourceId = randomUUID()
    const detail: SourceDetail = {
      sourceId,
      version: 1,
      parentVersion: null,
      createdAt: input.createdAt ?? '2026-12-22T09:00:00.000Z',
      note: input.note ?? null,
      files: [],
      source: {
        kind: 'external',
        locator: input.locator,
        ...(input.device ? { device: input.device } : {}),
        ...(input.filename || input.device
          ? {
              details: {
                ...(input.filename ? { filename: input.filename } : {}),
                ...(input.device ? { device: input.device } : {}),
              },
            }
          : {}),
      },
    }
    sources.set(sourceId, [structuredClone(detail)])
    return { sourceId, version: 1, detail }
  }

  function addRecord(input: {
    readonly recordId?: string | undefined
    readonly kind?: RecordDetail['kind'] | undefined
    readonly filing?: RecordDetail['filing'] | undefined
    readonly execution?: RecordDetail['execution'] | undefined
    readonly body?: string | undefined
    readonly sourceRefs?: readonly SourceRef[] | undefined
    readonly relatedIds?: readonly string[] | undefined
    readonly events?: readonly RecordDetail['events'][number][] | undefined
    readonly markUndoneSplit?: boolean | undefined
  }): RecordDetail {
    const now = nextIso()
    const rec: RecordDetail = {
      recordId: input.recordId ?? randomUUID(),
      version: 1,
      revisionId: randomUUID(),
      kind: input.kind ?? 'note',
      body: input.body ?? '',
      sourceRefs: structuredClone([...(input.sourceRefs ?? [])]),
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: input.execution ?? 'draft',
      sections: {},
      relatedIds: [...(input.relatedIds ?? [])],
      filing: input.filing ?? 'unfiled',
      createdAt: now,
      modifiedAt: now,
      events: structuredClone([...(input.events ?? [])]),
      mergedInto: null,
      mergedIds: [],
    }
    records.push(rec)
    if (input.markUndoneSplit) {
      undoneSplitIds.add(rec.recordId)
    }
    return rec
  }

  function addFolder(kind: Folder['kind'], label: string, recordIds: readonly string[]): Folder {
    const f: Folder = {
      id: randomUUID(),
      kind,
      label,
      version: 1,
      recordIds: [...recordIds].sort(),
      removed: false,
    }
    folders.push(f)
    return f
  }

  const catalogPort: CatalogPort = {
    async list({ after, limit = 30 }) {
      const sorted = [...records].sort((a, b) =>
        a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0,
      )
      const afterId = after ? after.slice(0, 36) : null
      const filtered = afterId ? sorted.filter((r) => r.recordId > afterId) : sorted
      const slice = filtered.slice(0, limit)
      const nextCursor =
        filtered.length > limit
          ? `${slice[slice.length - 1]!.recordId}.${'a'.repeat(43)}`
          : null
      const pageUndone = slice
        .map((r) => r.recordId)
        .filter((rid) => undoneSplitIds.has(rid))
      return {
        items: slice.map((r) => structuredClone(r)),
        nextCursor,
        ...(pageUndone.length > 0 ? { undoneSplitIds: pageUndone } : {}),
      } as { items: RecordDetail[], nextCursor: string | null }
    },
    async folders() {
      return folders.filter((f) => !f.removed).map((f) => structuredClone(f))
    },
    async mutate(_cmd: FolderCommand) {
      throw new Error('unused')
    },
  }

  const sourcePort: SourceCatalogPort = {
    async list(query: SourceListQuery, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const limit = query.limit ?? 30
      const latest = Array.from(sources.values())
        .map((vers) => vers[vers.length - 1]!)
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
      const slice = latest
        .slice(0, limit)
        .map(({ parentVersion: _p, duplicates: _d, ...rest }) => structuredClone(rest))
      return { items: slice, nextCursor: null }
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
    scopeBinding: 'coverage-boundaries-scope',
  })

  return {
    records,
    sources,
    undoneSplitIds,
    addTextSource,
    addManagedSource,
    addExternalSource,
    addRecord,
    addFolder,
    catalogPort,
    sourcePort,
    service,
  }
}

describe('A06 backend coverage & search boundaries (COVERAGE.patch)', () => {
  test('① undoneSplitIds child with independent follow-up event referencing source B preserves B coverage while excluding only original split coverage on A', async () => {
    const space = createSyntheticBoundarySpace()
    const srcA = space.addTextSource('先拆再拆剩余')
    const srcBWhole = space.addTextSource('独立回传原件B全文')
    const srcBPaged = space.addManagedSource({
      files: [{ name: 'b-page1.png' }, { name: 'b-page2.png' }],
    })

    // Parent A is currently partial with active split child [2, 4) ("再拆")
    const parent = space.addRecord({
      filing: 'partial',
      body: '源A父记录',
      sourceRefs: [{ sourceId: srcA.sourceId, version: 1 }],
    })
    space.addRecord({
      kind: 'observation',
      filing: 'unfiled',
      body: '重拆有效子项',
      relatedIds: [parent.recordId],
      sourceRefs: [{ sourceId: srcA.sourceId, version: 1, locator: { kind: 'text', start: 2, end: 4 } }],
    })

    // Undone split child C: original split ref is srcA [0, 2) ("先拆"), marked archived + in undoneSplitIds,
    // AND later appended independent return events referencing whole srcBWhole AND page 1 of srcBPaged!
    const undoneChild = space.addRecord({
      kind: 'observation',
      filing: 'archived',
      body: '撤销的首次拆分子记录',
      relatedIds: [parent.recordId],
      sourceRefs: [{ sourceId: srcA.sourceId, version: 1, locator: { kind: 'text', start: 0, end: 2 } }],
      events: [
        {
          id: randomUUID(),
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          recordedAt: '2026-12-23T10:00:00.000Z',
          body: '独立事件引用原件B全文',
          sourceRefs: [{ sourceId: srcBWhole.sourceId, version: 1 }],
        },
        {
          id: randomUUID(),
          kind: 'return',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          recordedAt: '2026-12-23T10:05:00.000Z',
          body: '独立事件引用B第1页',
          sourceRefs: [{ sourceId: srcBPaged.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
        },
      ],
      markUndoneSplit: true,
    })

    // 1. Source A original undone split slice [0, 2) MUST remain uncovered alongside [4, 6)!
    const remA = await space.service.search({
      query: '先拆',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(remA.items).toHaveLength(1)
    expect(remA.items[0]?.id).toBe(srcA.sourceId)
    expect(remA.items[0]?.sourceRefs).toEqual([
      { sourceId: srcA.sourceId, version: 1, locator: { kind: 'text', start: 0, end: 2 } },
      { sourceId: srcA.sourceId, version: 1, locator: { kind: 'text', start: 4, end: 6 } },
    ])

    // 2. Source B whole ref from undoneChild's event MUST remain covered -> NOT leaked as unfiled_source!
    const leakBWhole = await space.service.search({
      query: '独立回传原件B全文',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(leakBWhole.items).toEqual([])

    // 3. Source B paged ref from undoneChild's event covers page 1 (b-page1.png NOT unfiled), leaving page 2 (b-page2.png) unfiled!
    const leakBPage1 = await space.service.search({
      query: 'b-page1.png',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(leakBPage1.items).toEqual([])
    const remBPage2 = await space.service.search({
      query: 'b-page2.png',
      mode: 'literal',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(remBPage2.items).toHaveLength(1)
    expect(remBPage2.items[0]?.sourceRefs).toEqual([
      { sourceId: srcBPaged.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
    ])

    // 4. Undone child record itself remains intact in record search & history
    const recordHitB = await space.service.search({ query: '独立回传原件B全文', mode: 'literal' })
    expect(recordHitB.items.map((i) => i.id)).toEqual([undoneChild.recordId])
  })

  test('① undoneSplitIds per-page validation rejects non-page IDs, cross-page IDs, non-archived items, and duplicate markers', async () => {
    const space = createSyntheticBoundarySpace()
    const archivedRec1 = space.addRecord({
      recordId: '00000000-0000-4000-8000-000000000001',
      filing: 'archived',
      body: '第一页已归档',
    })
    const unfiledRec = space.addRecord({
      recordId: '00000000-0000-4000-8000-000000000002',
      filing: 'unfiled',
      body: '未归档项',
    })
    const partialRec = space.addRecord({
      recordId: '00000000-0000-4000-8000-000000000003',
      filing: 'partial',
      body: '部分归档项',
    })
    const archivedRec2 = space.addRecord({
      recordId: '00000000-0000-4000-8000-000000000004',
      filing: 'archived',
      body: '第二页已归档',
    })

    const cases: readonly { readonly name: string, readonly port: CatalogPort }[] = [
      {
        name: 'unknown UUID not present in page.items',
        port: {
          ...space.catalogPort,
          async list() {
            return {
              items: [structuredClone(archivedRec1)],
              nextCursor: null,
              undoneSplitIds: [randomUUID()],
            } as { items: RecordDetail[], nextCursor: string | null }
          },
        },
      },
      {
        name: 'duplicate UUID within the same page',
        port: {
          ...space.catalogPort,
          async list() {
            return {
              items: [structuredClone(archivedRec1)],
              nextCursor: null,
              undoneSplitIds: [archivedRec1.recordId, archivedRec1.recordId],
            } as { items: RecordDetail[], nextCursor: string | null }
          },
        },
      },
      {
        name: 'non-archived (unfiled) record marked in undoneSplitIds',
        port: {
          ...space.catalogPort,
          async list() {
            return {
              items: [structuredClone(unfiledRec)],
              nextCursor: null,
              undoneSplitIds: [unfiledRec.recordId],
            } as { items: RecordDetail[], nextCursor: string | null }
          },
        },
      },
      {
        name: 'non-archived (partial) record marked in undoneSplitIds',
        port: {
          ...space.catalogPort,
          async list() {
            return {
              items: [structuredClone(partialRec)],
              nextCursor: null,
              undoneSplitIds: [partialRec.recordId],
            } as { items: RecordDetail[], nextCursor: string | null }
          },
        },
      },
      {
        name: 'cross-page archived ID emitted on wrong page (page 2 references page 1 item)',
        port: {
          ...space.catalogPort,
          async list({ after }) {
            if (!after) {
              return {
                items: [structuredClone(archivedRec1)],
                nextCursor: `${archivedRec1.recordId}.${'a'.repeat(43)}`,
              }
            }
            return {
              items: [structuredClone(archivedRec2)],
              nextCursor: null,
              undoneSplitIds: [archivedRec1.recordId],
            } as { items: RecordDetail[], nextCursor: string | null }
          },
        },
      },
      {
        name: 'cross-page archived ID emitted ahead of time on page 1 for page 2 item',
        port: {
          ...space.catalogPort,
          async list({ after }) {
            if (!after) {
              return {
                items: [structuredClone(archivedRec1)],
                nextCursor: `${archivedRec1.recordId}.${'a'.repeat(43)}`,
                undoneSplitIds: [archivedRec2.recordId],
              } as { items: RecordDetail[], nextCursor: string | null }
            }
            return {
              items: [structuredClone(archivedRec2)],
              nextCursor: null,
            }
          },
        },
      },
    ]

    for (const tc of cases) {
      const svc = createCatalogService({ catalog: tc.port, sources: space.sourcePort })
      await expect(svc.search({ query: '' }), tc.name).rejects.toMatchObject({
        status: 500,
        code: 'TEMPORARY_FAILURE',
      })
    }

    // Valid multi-page emission where each page marks only its own archived undone item succeeds cleanly
    const validTwoPagePort: CatalogPort = {
      ...space.catalogPort,
      async list({ after }) {
        if (!after) {
          return {
            items: [structuredClone(archivedRec1)],
            nextCursor: `${archivedRec1.recordId}.${'a'.repeat(43)}`,
            undoneSplitIds: [archivedRec1.recordId],
          } as { items: RecordDetail[], nextCursor: string | null }
        }
        return {
          items: [structuredClone(archivedRec2)],
          nextCursor: null,
          undoneSplitIds: [archivedRec2.recordId],
        } as { items: RecordDetail[], nextCursor: string | null }
      },
    }
    const validSvc = createCatalogService({ catalog: validTwoPagePort, sources: space.sourcePort })
    const ok = await validSvc.search({ query: '' })
    expect(ok.items).toHaveLength(2)
  })

  test('② organized multi-image [plate-1.png, plate-scan.png] smart search "plate scan" locates plate-scan.png (never plate-1.png) and preserves ambiguity on ties', async () => {
    // Subcase A: Organized archived record with WHOLE-SOURCE ref [{ sourceId, version: 1 }]
    const wholeSpace = createSyntheticBoundarySpace()
    const wholeSrc = wholeSpace.addManagedSource({
      files: [{ name: 'plate-1.png' }, { name: 'plate-scan.png' }],
    })
    const wholeRec = wholeSpace.addRecord({
      kind: 'experiment',
      filing: 'archived',
      body: 'E-701 多图整件已整理记录',
      sourceRefs: [{ sourceId: wholeSrc.sourceId, version: 1 }],
    })
    const smartWhole = await wholeSpace.service.search({ query: 'plate scan', mode: 'smart' })
    expect(smartWhole.items).toHaveLength(1)
    expect(smartWhole.items[0]?.id).toBe(wholeRec.recordId)
    expect(smartWhole.items[0]?.matchKind).toBe('filename')
    // MUST locate plate-scan.png, NEVER mispoint to plate-1.png!
    expect(smartWhole.items[0]?.filename).toBe('plate-scan.png')
    expect(smartWhole.items[0]?.matchReason).toContain('plate-scan.png')
    expect(smartWhole.items[0]?.matchReason).not.toContain('plate-1.png')
    // Whole-source ref preserved untouched per existing contract
    expect(smartWhole.items[0]?.sourceRefs).toEqual([{ sourceId: wholeSrc.sourceId, version: 1 }])

    // Literal phrase "plate scan" (with literal space) stays literal (0 hits), while literal "plate-scan" hits plate-scan.png
    expect((await wholeSpace.service.search({ query: 'plate scan', mode: 'literal' })).items).toEqual([])
    const litHyphen = await wholeSpace.service.search({ query: 'plate-scan', mode: 'literal' })
    expect(litHyphen.items).toHaveLength(1)
    expect(litHyphen.items[0]?.filename).toBe('plate-scan.png')

    // Exact filename priority over substring match when combined with smart date chip
    const exactPrioSpace = createSyntheticBoundarySpace()
    const exactPrioSrc = exactPrioSpace.addManagedSource({
      files: [{ name: 'my-plate-scan.png' }, { name: 'plate-scan.png' }],
    })
    exactPrioSpace.addRecord({
      kind: 'experiment',
      filing: 'archived',
      body: 'E-701b 精确名优先于子串名',
      sourceRefs: [
        { sourceId: exactPrioSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
        { sourceId: exactPrioSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
      ],
    })
    const exactPrioHit = await exactPrioSpace.service.search({
      query: 'plate-scan.png 2026-12-22',
      mode: 'smart',
    })
    expect(exactPrioHit.items).toHaveLength(1)
    expect(exactPrioHit.items[0]?.filename).toBe('plate-scan.png')
    expect(exactPrioHit.items[0]?.sourceRefs?.[0]).toEqual({
      sourceId: exactPrioSrc.sourceId,
      version: 1,
      locator: { kind: 'page', page: 2 },
    })

    // Subcase B: Organized archived record with EXPLICIT PAGE REFS [page 1, page 2]
    const pagedSpace = createSyntheticBoundarySpace()
    const pagedSrc = pagedSpace.addManagedSource({
      files: [{ name: 'plate-1.png' }, { name: 'plate-scan.png' }],
    })
    const refP1: SourceRef = { sourceId: pagedSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }
    const refP2: SourceRef = { sourceId: pagedSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } }
    const pagedRec = pagedSpace.addRecord({
      kind: 'experiment',
      filing: 'archived',
      body: 'E-702 多页分页已整理记录',
      sourceRefs: [refP1, refP2],
    })
    const pagedRes = await pagedSpace.service.search({ query: 'plate scan', mode: 'smart' })
    expect(pagedRes.items).toHaveLength(1)
    expect(pagedRes.items[0]?.id).toBe(pagedRec.recordId)
    expect(pagedRes.items[0]?.filename).toBe('plate-scan.png')
    expect(pagedRes.items[0]?.matchReason).toContain('plate-scan.png')
    // Matched page 2 MUST be promoted ahead of page 1 while keeping both refs intact
    expect(pagedRes.items[0]?.sourceRefs).toEqual([refP2, refP1])

    // Subcase C: Duplicate same-named tie [plate-1.png, plate-scan.png, plate-scan.png] -> preserves ambiguity on pages [2, 3], excludes plate-1.png!
    const dupSpace = createSyntheticBoundarySpace()
    const dupSrc = dupSpace.addManagedSource({
      files: [{ name: 'plate-1.png' }, { name: 'plate-scan.png' }, { name: 'plate-scan.png' }],
    })
    const d1: SourceRef = { sourceId: dupSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }
    const d2: SourceRef = { sourceId: dupSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } }
    const d3: SourceRef = { sourceId: dupSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } }
    dupSpace.addRecord({
      kind: 'experiment',
      filing: 'archived',
      body: 'E-703 同名双匹配歧义记录',
      sourceRefs: [d1, d2, d3],
    })
    const dupRes = await dupSpace.service.search({ query: 'plate scan', mode: 'smart' })
    expect(dupRes.items).toHaveLength(1)
    expect(dupRes.items[0]?.filename).toBe('plate-scan.png')
    expect(dupRes.items[0]?.matchReason).toContain('plate-scan.png')
    expect(dupRes.items[0]?.matchReason).toContain('2')
    // Both matching pages [2, 3] promoted ahead of non-matching page 1 without collapsing to a single page!
    expect(dupRes.items[0]?.sourceRefs).toEqual([d2, d3, d1])

    // Subcase D: Distinct-name multi-match ties ([plate-scan-a.png, plate-scan-b.png] AND split-across-pages [plate-1.png, scan-2.png])
    // MUST NOT forge filename=page1 (mispointing to first image)!
    for (const fileNames of [
      ['plate-scan-a.png', 'plate-scan-b.png'],
      ['plate-1.png', 'scan-2.png'],
    ] as const) {
      const tieSpace = createSyntheticBoundarySpace()
      const tieSrc = tieSpace.addManagedSource({
        files: [{ name: fileNames[0] }, { name: fileNames[1] }],
      })
      const t1: SourceRef = { sourceId: tieSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }
      const t2: SourceRef = { sourceId: tieSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } }
      tieSpace.addRecord({
        kind: 'experiment',
        filing: 'archived',
        body: 'E-704 异名多命中歧义记录',
        sourceRefs: [t1, t2],
      })
      const tieRes = await tieSpace.service.search({ query: 'plate scan', mode: 'smart' })
      expect(tieRes.items, fileNames.join(',')).toHaveLength(1)
      expect(tieRes.items[0]?.matchKind).toBe('filename')
      // Omitting single filename prevents guessing page 1 when 2 distinct filenames tied!
      expect(tieRes.items[0]?.filename).toBeUndefined()
      expect(tieRes.items[0]?.matchReason).toContain('2')
      expect(tieRes.items[0]?.sourceRefs).toEqual([t1, t2])
    }
  })

  test('③ kinds=["file"] finds unreferenced managed PNG by exact filename (with exact fileId & page locator), handles multi-page/referenced/external/unfiledOnly/text boundaries without leaking unfiled_source', async () => {
    const space = createSyntheticBoundarySpace()
    const rawPng = space.addManagedSource({
      files: [{ name: 'unreferenced-gel.png' }],
    })
    const dupMulti = space.addManagedSource({
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    const filedPng = space.addManagedSource({
      files: [{ name: 'archived-spectrum.png' }],
    })
    const textOnly = space.addTextSource('unreferenced-gel.png 纯文本来源不应冒充文件')
    const extFile = space.addExternalSource({
      locator: 'NMR_L18/1/fid',
      filename: 'fid',
      device: '工作站-NMR01',
    })

    const archivedRec = space.addRecord({
      kind: 'experiment',
      filing: 'archived',
      body: 'E-801 已归档谱图记录',
      sourceRefs: [{ sourceId: filedPng.sourceId, version: 1 }],
    })
    const topicFolder = space.addFolder('project', '核磁课题', [archivedRec.recordId])

    // 1. Exact repro: kinds=['file'] searching exact name of unreferenced managed PNG MUST hit with kind='file', id=fileId, page=1!
    for (const mode of ['smart', 'literal'] as const) {
      const res = await space.service.search({
        query: 'unreferenced-gel.png',
        mode,
        filters: { kinds: ['file'] },
      })
      expect(res.items, `mode=${mode}`).toHaveLength(1)
      expect(res.items[0]).toMatchObject({
        kind: 'file',
        id: rawPng.fileIds[0],
        version: 1,
        label: 'unreferenced-gel.png',
        filename: 'unreferenced-gel.png',
        matchKind: 'filename',
        availability: 'untranscribed_image',
        unTranscribed: true,
        filing: 'unfiled',
        sourceRefs: [
          { sourceId: rawPng.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
        ],
      })
      expect(res.distinctRunCount).toBe(0)
      // Text source mentioning the exact filename MUST NOT leak into kind='file'!
      expect(res.items.some((i) => i.id === textOnly.sourceId)).toBe(false)
    }

    // 2. Multi-page duplicate [same.png, other.png, same.png] under kinds=['file'] emits BOTH distinct fileIds with exact pages [1, 3]!
    const sameFiles = await space.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['file'] },
    })
    expect(sameFiles.items).toHaveLength(2)
    expect(sameFiles.items.map((i) => ({ kind: i.kind, id: i.id, refs: i.sourceRefs }))).toEqual([
      {
        kind: 'file',
        id: dupMulti.fileIds[0],
        refs: [{ sourceId: dupMulti.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
      },
      {
        kind: 'file',
        id: dupMulti.fileIds[2],
        refs: [{ sourceId: dupMulti.sourceId, version: 1, locator: { kind: 'page', page: 3 } }],
      },
    ])

    // 3. Empty query with kinds=['file'] returns ONLY kind='file' (NEVER leaks unfiled_source or text source!)
    const allFiles = await space.service.search({ query: '', filters: { kinds: ['file'] } })
    expect(allFiles.items.length).toBeGreaterThanOrEqual(5)
    expect(allFiles.items.every((i) => i.kind === 'file')).toBe(true)
    expect(allFiles.items.some((i) => i.kind === 'unfiled_source')).toBe(false)
    expect(allFiles.items.some((i) => i.id === textOnly.sourceId)).toBe(false)

    // 4. unfiledOnly=true excludes archived-spectrum.png while keeping unreferenced-gel.png; folderId scopes to archived-spectrum.png only
    const unfiledOnlyFiles = await space.service.search({
      query: '',
      filters: { kinds: ['file'], unfiledOnly: true },
    })
    expect(unfiledOnlyFiles.items.some((i) => i.id === rawPng.fileIds[0])).toBe(true)
    expect(unfiledOnlyFiles.items.some((i) => i.id === filedPng.fileIds[0])).toBe(false)

    const folderScopedFiles = await space.service.search({
      query: '',
      filters: { kinds: ['file'], folderId: topicFolder.id },
    })
    expect(folderScopedFiles.items.map((i) => i.id)).toEqual([filedPng.fileIds[0]])

    // 5. External file reference is findable under kinds=['file'] with external metadata preserved
    const extRes = await space.service.search({
      query: 'NMR_L18/1/fid',
      mode: 'smart',
      filters: { kinds: ['file'] },
    })
    expect(extRes.items).toHaveLength(1)
    expect(extRes.items[0]).toMatchObject({
      kind: 'file',
      id: extFile.sourceId,
      availability: 'external',
      externalLocator: 'NMR_L18/1/fid',
      externalDevice: '工作站-NMR01',
    })

    // 6. Default search (kinds omitted) does NOT duplicate unreferenced PNG as both unfiled_source and file!
    const defaultSearch = await space.service.search({ query: 'unreferenced-gel.png', mode: 'smart' })
    expect(defaultSearch.items.filter((i) => i.filename === 'unreferenced-gel.png')).toHaveLength(1)
    expect(defaultSearch.items.find((i) => i.id === rawPng.sourceId)?.kind).toBe('unfiled_source')
    expect(defaultSearch.items.some((i) => i.kind === 'file')).toBe(false)

    // 7. Pagination works cleanly on kinds=['file'] with limit=1
    const p1 = await space.service.search({ query: 'same.png', mode: 'smart', filters: { kinds: ['file'] }, limit: 1 })
    expect(p1.items).toHaveLength(1)
    expect(p1.nextCursor).not.toBeNull()
    const p2 = await space.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['file'] },
      limit: 1,
      cursor: p1.nextCursor!,
    })
    expect(p2.items).toHaveLength(1)
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id)
    expect(p2.nextCursor).toBeNull()
  })

  test('④ long partial-remainder text with hundreds of uncovered segments reuses pre-extracted segments (single Array.from pass on full text, zero quadratic re-splitting) and promotes exact matching tail segment', async () => {
    const space = createSyntheticBoundarySpace()
    const segmentCount = 240
    const chunks: string[] = []
    const coveredLocators: { readonly start: number, readonly end: number }[] = []
    let cpOffset = 0
    let targetStart = 0
    let targetEnd = 0

    // Construct a long ~48k code-point text alternating uncovered & covered segments (with astral emoji for code-point fidelity)
    for (let i = 0; i < segmentCount; i += 1) {
      const uncoveredBody =
        i === segmentCount - 1
          ? `🧪末段命中目标-NEEDLE-ALPHA-BETA-${'甲'.repeat(120)}`
          : `🧪未拆余段${String(i).padStart(3, '0')}-${'甲'.repeat(120)}`
      const uncLen = Array.from(uncoveredBody).length
      if (i === segmentCount - 1) {
        targetStart = cpOffset
        targetEnd = cpOffset + uncLen
      }
      chunks.push(uncoveredBody)
      cpOffset += uncLen

      const coveredBody = `已拆段落${String(i).padStart(3, '0')}-${'乙'.repeat(60)}`
      const covLen = Array.from(coveredBody).length
      coveredLocators.push({ start: cpOffset, end: cpOffset + covLen })
      chunks.push(coveredBody)
      cpOffset += covLen
    }

    const longText = chunks.join('')
    const longSrc = space.addTextSource(longText)
    const parent = space.addRecord({
      filing: 'partial',
      body: '长文本拆分父记录',
      sourceRefs: [{ sourceId: longSrc.sourceId, version: 1 }],
    })
    // Cover all 240 covered slices via a single active split child holding all covered text locators
    space.addRecord({
      kind: 'observation',
      filing: 'archived',
      body: '已拆片段集合',
      relatedIds: [parent.recordId],
      sourceRefs: coveredLocators.map((loc) => ({
        sourceId: longSrc.sourceId,
        version: 1,
        locator: { kind: 'text' as const, start: loc.start, end: loc.end },
      })),
    })

    // Spy on Array.from to prove full-length longText is split AT MOST ONCE (O(N), NEVER O(K*N) per segment!)
    const origArrayFrom = Array.from
    let fullTextArrayFromCalls = 0
    const spy = vi.spyOn(Array, 'from').mockImplementation(((...args: Parameters<typeof Array.from>) => {
      if (args[0] === longText) {
        fullTextArrayFromCalls += 1
      }
      return origArrayFrom(...args)
    }) as typeof Array.from)

    try {
      const res = await space.service.search({
        query: 'NEEDLE-ALPHA-BETA',
        mode: 'literal',
        filters: { kinds: ['unfiled_source'] },
      })
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.sourceRefs).toHaveLength(segmentCount)
      // Matching last uncovered segment MUST be promoted to sourceRefs[0] with exact code-point boundaries!
      expect(res.items[0]?.sourceRefs?.[0]).toEqual({
        sourceId: longSrc.sourceId,
        version: 1,
        locator: { kind: 'text', start: targetStart, end: targetEnd },
      })
      expect(fullTextArrayFromCalls).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})
