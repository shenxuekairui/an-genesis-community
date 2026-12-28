import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import type { CatalogPort, Folder, FolderCommand } from '../../../../contracts/catalog.ts'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceCatalogPort, SourceKey, SourceListQuery } from '../../../../contracts/source-catalog.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { createCatalogService } from './index.ts'

function createSyntheticSameNameSpace() {
  const records: RecordDetail[] = []
  const sources = new Map<string, SourceDetail[]>()
  let clockMs = Date.parse('2026-12-22T09:00:00.000Z')

  function nextIso(): string {
    clockMs += 1000
    return new Date(clockMs).toISOString()
  }

  function addManagedSource(input: {
    readonly sourceId?: string | undefined
    readonly version?: number | undefined
    readonly createdAt?: string | undefined
    readonly note?: string | null | undefined
    readonly title?: string | undefined
    readonly files: readonly { readonly name: string, readonly state?: 'verified' | 'pending' | undefined }[]
  }): {
    readonly sourceId: string
    readonly version: number
    readonly fileIds: readonly string[]
    readonly localFileIds: readonly string[]
    readonly detail: SourceDetail
  } {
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
          mediaType: 'image/png',
          bytes: 1024 + idx * 128,
          sha256: String((idx % 9) + 1).repeat(64),
        })),
      },
    }
    const existing = sources.get(sourceId) ?? []
    existing.push(structuredClone(detail))
    sources.set(sourceId, existing)
    return { sourceId, version, fileIds, localFileIds, detail }
  }

  function addRecord(input: {
    readonly kind?: RecordDetail['kind'] | undefined
    readonly filing?: RecordDetail['filing'] | undefined
    readonly body?: string | undefined
    readonly sourceRefs?: readonly SourceRef[] | undefined
    readonly relatedIds?: readonly string[] | undefined
  }): RecordDetail {
    const now = nextIso()
    const rec: RecordDetail = {
      recordId: randomUUID(),
      version: 1,
      revisionId: randomUUID(),
      kind: input.kind ?? 'note',
      body: input.body ?? '合成测试记录',
      sourceRefs: structuredClone([...(input.sourceRefs ?? [])]),
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'draft',
      sections: {},
      relatedIds: [...(input.relatedIds ?? [])],
      filing: input.filing ?? 'unfiled',
      createdAt: now,
      modifiedAt: now,
      events: [],
      mergedInto: null,
      mergedIds: [],
    }
    records.push(rec)
    return rec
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
      return { items: slice.map((r) => structuredClone(r)), nextCursor }
    },
    async folders(): Promise<Folder[]> {
      return []
    },
    async mutate(_cmd: FolderCommand): Promise<Folder> {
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
    scopeBinding: 'same-name-regression-scope',
  })

  return { addManagedSource, addRecord, service }
}

describe('A06 same-name multi-page managed unfiled_source regressions (SAME.patch)', () => {
  test('zero-ref 3-page [same.png, other.png, same.png] (distinct fileIds) preserves page 1 & page 3 ambiguity without forging unique page 1 or including other.png', async () => {
    const space = createSyntheticSameNameSpace()
    const src = space.addManagedSource({
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    expect(new Set(src.fileIds).size).toBe(3)
    expect(new Set(src.localFileIds).size).toBe(3)

    for (const mode of ['smart', 'literal'] as const) {
      const res = await space.service.search({
        query: 'same.png',
        mode,
        filters: { kinds: ['unfiled_source'] },
      })
      expect(res.items, `mode=${mode}`).toHaveLength(1)
      const hit = res.items[0]!
      expect(hit.kind).toBe('unfiled_source')
      expect(hit.id).toBe(src.sourceId)
      expect(hit.version).toBe(1)
      expect(hit.matchKind).toBe('filename')
      expect(hit.filename).toBe('same.png')
      expect(hit.matchReason).toContain('same.png')
      expect(hit.matchReason).toContain('2')
      // MUST NOT forge unique page 1 — MUST expose both visible matching pages [1, 3] and exclude page 2 (other.png)!
      expect(hit.sourceRefs).toEqual([
        { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
        { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
      ])
    }

    // Searching the unique middle page other.png still resolves strictly to page 2
    const otherRes = await space.service.search({
      query: 'other.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(otherRes.items).toHaveLength(1)
    expect(otherRes.items[0]?.filename).toBe('other.png')
    expect(otherRes.items[0]?.sourceRefs).toEqual([
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
    ])
  })

  test('page 1 referenced on [same.png, other.png, same.png] resolves strictly to visible page 3 (never [2, 3] / never jumping to other.png)', async () => {
    const space = createSyntheticSameNameSpace()
    const src = space.addManagedSource({
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    space.addRecord({
      body: '仅引用第 1 页 same.png',
      sourceRefs: [{ sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })

    for (const mode of ['smart', 'literal'] as const) {
      const res = await space.service.search({
        query: 'same.png',
        mode,
        filters: { kinds: ['unfiled_source'] },
      })
      expect(res.items, `mode=${mode}`).toHaveLength(1)
      const hit = res.items[0]!
      expect(hit.kind).toBe('unfiled_source')
      expect(hit.id).toBe(src.sourceId)
      expect(hit.version).toBe(1)
      expect(hit.matchKind).toBe('filename')
      expect(hit.filename).toBe('same.png')
      expect(hit.label).toBe('same.png')
      // Single unique visible match -> strictly [{ page: 3 }] so both plain sourceRefs[0] AND G06 BPNG.patch resolve directly to page 3!
      expect(hit.sourceRefs).toEqual([
        { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
      ])
    }

    // Also works identically when filters.kinds=['source']
    const sourceKindRes = await space.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['source'] },
    })
    expect(sourceKindRes.items).toHaveLength(1)
    expect(sourceKindRes.items[0]?.kind).toBe('source')
    expect(sourceKindRes.items[0]?.sourceRefs).toEqual([
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    // Empty query on the same partial remainder still exposes ALL uncovered pages [2, 3]
    const emptyRes = await space.service.search({
      query: '',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(emptyRes.items).toHaveLength(1)
    expect(emptyRes.items[0]?.sourceRefs).toEqual([
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
      { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
  })

  test('K3 partial split & region locator on page 1, reverse case (page 3 referenced -> page 1), and both matching pages referenced -> zero ghost unfiled hit', async () => {
    // Subcase A: K3 partial split parent (whole ref + filing='partial') + child holding region locator on page 1
    const k3Space = createSyntheticSameNameSpace()
    const k3Src = k3Space.addManagedSource({
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    const parent = k3Space.addRecord({
      filing: 'partial',
      body: 'K3 拆分父记录',
      sourceRefs: [{ sourceId: k3Src.sourceId, version: 1 }],
    })
    k3Space.addRecord({
      kind: 'observation',
      body: '仅拆出第 1 页区域',
      relatedIds: [parent.recordId],
      sourceRefs: [
        {
          sourceId: k3Src.sourceId,
          version: 1,
          locator: { kind: 'region', page: 1, x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
        },
      ],
    })
    const k3Hit = await k3Space.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(k3Hit.items).toHaveLength(1)
    expect(k3Hit.items[0]?.sourceRefs).toEqual([
      { sourceId: k3Src.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    // Subcase B: page 3 referenced -> visible pages [1: same.png, 2: other.png] -> strictly page 1
    const revSpace = createSyntheticSameNameSpace()
    const revSrc = revSpace.addManagedSource({
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    revSpace.addRecord({
      body: '仅引用第 3 页 same.png',
      sourceRefs: [{ sourceId: revSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } }],
    })
    const revHit = await revSpace.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(revHit.items).toHaveLength(1)
    expect(revHit.items[0]?.sourceRefs).toEqual([
      { sourceId: revSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
    ])

    // Subcase C: BOTH page 1 and page 3 referenced -> only page 2 (other.png) remains uncovered -> searching same.png MUST return 0 items!
    revSpace.addRecord({
      body: '再引用第 1 页 same.png',
      sourceRefs: [{ sourceId: revSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const ghostProbe = await revSpace.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(ghostProbe.items).toEqual([])
    const remainingOther = await revSpace.service.search({
      query: 'other.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(remainingOther.items).toHaveLength(1)
    expect(remainingOther.items[0]?.sourceRefs).toEqual([
      { sourceId: revSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
    ])
  })

  test('4-page partial remainder [same.png, same.png, other.png, same.png] with page 1 referenced preserves multi-hit ambiguity strictly on visible pages [2, 4]', async () => {
    const space = createSyntheticSameNameSpace()
    const src = space.addManagedSource({
      files: [
        { name: 'same.png' },
        { name: 'same.png' },
        { name: 'other.png' },
        { name: 'same.png' },
      ],
    })
    space.addRecord({
      body: '已引用第 1 页',
      sourceRefs: [{ sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })

    for (const mode of ['smart', 'literal'] as const) {
      const res = await space.service.search({
        query: 'same.png',
        mode,
        filters: { kinds: ['unfiled_source'] },
      })
      expect(res.items, `mode=${mode}`).toHaveLength(1)
      expect(res.items[0]?.filename).toBe('same.png')
      // Excludes invisible page 1 AND non-matching page 3 (other.png); never collapses [2, 4] to single page 2!
      expect(res.items[0]?.sourceRefs).toEqual([
        { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
        { sourceId: src.sourceId, version: 1, locator: { kind: 'page', page: 4 } },
      ])
    }
  })

  test('case-insensitive duplicates, path basenames, partial queries, multi-term partial queries, and smart date+filename queries stay strictly visible-scoped', async () => {
    // 1. Case-variant duplicates [SAME.PNG, other.png, same.png]
    const caseSpace = createSyntheticSameNameSpace()
    const caseSrc = caseSpace.addManagedSource({
      files: [{ name: 'SAME.PNG' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    const caseAll = await caseSpace.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(caseAll.items).toHaveLength(1)
    expect(caseAll.items[0]?.sourceRefs).toEqual([
      { sourceId: caseSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: caseSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    caseSpace.addRecord({
      body: '引用大写第一页',
      sourceRefs: [{ sourceId: caseSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const caseAfterRef = await caseSpace.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(caseAfterRef.items).toHaveLength(1)
    expect(caseAfterRef.items[0]?.sourceRefs).toEqual([
      { sourceId: caseSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    // 2. Path basename duplicates [dir-a/same.png, other.png, dir-b/same.png]
    const pathSpace = createSyntheticSameNameSpace()
    const pathSrc = pathSpace.addManagedSource({
      files: [{ name: 'dir-a/same.png' }, { name: 'other.png' }, { name: 'dir-b/same.png' }],
    })
    const baseHit = await pathSpace.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(baseHit.items[0]?.sourceRefs).toEqual([
      { sourceId: pathSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: pathSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    const fullPathHit = await pathSpace.service.search({
      query: 'dir-b/same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(fullPathHit.items[0]?.sourceRefs).toEqual([
      { sourceId: pathSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    // 3. Partial filename queries ('same') & multi-term partial query ('plate scan')
    const partialSpace = createSyntheticSameNameSpace()
    const partialSrc = partialSpace.addManagedSource({
      files: [{ name: 'same-1.png' }, { name: 'other.png' }, { name: 'same-2.png' }],
    })
    const partialBoth = await partialSpace.service.search({
      query: 'same',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(partialBoth.items[0]?.sourceRefs).toEqual([
      { sourceId: partialSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: partialSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    partialSpace.addRecord({
      body: '引用 same-1.png',
      sourceRefs: [{ sourceId: partialSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const partialUnique = await partialSpace.service.search({
      query: 'same',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(partialUnique.items[0]?.filename).toBe('same-2.png')
    expect(partialUnique.items[0]?.sourceRefs).toEqual([
      { sourceId: partialSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])

    const multiTermSpace = createSyntheticSameNameSpace()
    const multiTermSrc = multiTermSpace.addManagedSource({
      files: [{ name: 'plate-1.png' }, { name: 'plate-scan.png' }],
    })
    const multiTermHit = await multiTermSpace.service.search({
      query: 'plate scan',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(multiTermHit.items).toHaveLength(1)
    expect(multiTermHit.items[0]?.filename).toBe('plate-scan.png')
    expect(multiTermHit.items[0]?.matchReason).toContain('plate-scan.png')
    expect(multiTermHit.items[0]?.sourceRefs).toEqual([
      { sourceId: multiTermSrc.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
    ])

    // 4. Smart date chip + duplicate filename ('same.png 2026-12-22')
    const dateSpace = createSyntheticSameNameSpace()
    const dateSrc = dateSpace.addManagedSource({
      createdAt: '2026-12-22T09:00:00.000Z',
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    const dateAmbig = await dateSpace.service.search({
      query: 'same.png 2026-12-22',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(dateAmbig.items[0]?.sourceRefs).toEqual([
      { sourceId: dateSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: dateSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    dateSpace.addRecord({
      body: '引用第 1 页',
      sourceRefs: [{ sourceId: dateSrc.sourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })
    const dateUnique = await dateSpace.service.search({
      query: 'same.png 2026-12-22',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(dateUnique.items[0]?.sourceRefs).toEqual([
      { sourceId: dateSrc.sourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
  })

  test('preserves single-page whole ref, exact sourceId UUID lookup, distinct [A.png, B.png] unique page 2, and pinned v1/v2 version isolation', async () => {
    const space = createSyntheticSameNameSpace()

    // Single-page managed source keeps whole-source ref without fabricating a page locator
    const single = space.addManagedSource({ files: [{ name: 'solo-same.png' }] })
    const soloHit = await space.service.search({
      query: 'solo-same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(soloHit.items).toHaveLength(1)
    expect(soloHit.items[0]?.sourceRefs).toEqual([{ sourceId: single.sourceId, version: 1 }])

    // Distinct [A.png, B.png] still resolves B.png strictly to page 2
    const distinct = space.addManagedSource({ files: [{ name: 'A.png' }, { name: 'B.png' }] })
    const bHit = await space.service.search({
      query: 'B.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    expect(bHit.items).toHaveLength(1)
    expect(bHit.items[0]?.sourceRefs).toEqual([
      { sourceId: distinct.sourceId, version: 1, locator: { kind: 'page', page: 2 } },
    ])

    // Multi-version pinned isolation: v1 has page 1 referenced -> unique page 3; v2 is unreferenced -> ambiguous [1, 3]
    const verSourceId = randomUUID()
    space.addManagedSource({
      sourceId: verSourceId,
      version: 1,
      createdAt: '2026-12-21T09:00:00.000Z',
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    space.addManagedSource({
      sourceId: verSourceId,
      version: 2,
      createdAt: '2026-12-22T09:00:00.000Z',
      files: [{ name: 'same.png' }, { name: 'other.png' }, { name: 'same.png' }],
    })
    space.addRecord({
      body: '仅固定引用 v1 第 1 页',
      sourceRefs: [{ sourceId: verSourceId, version: 1, locator: { kind: 'page', page: 1 } }],
    })

    const verRes = await space.service.search({
      query: 'same.png',
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    const v1Hit = verRes.items.find((i) => i.id === verSourceId && i.version === 1)
    const v2Hit = verRes.items.find((i) => i.id === verSourceId && i.version === 2)
    expect(v1Hit?.sourceRefs).toEqual([
      { sourceId: verSourceId, version: 1, locator: { kind: 'page', page: 3 } },
    ])
    expect(v2Hit?.sourceRefs).toEqual([
      { sourceId: verSourceId, version: 2, locator: { kind: 'page', page: 1 } },
      { sourceId: verSourceId, version: 2, locator: { kind: 'page', page: 3 } },
    ])

    // Exact sourceId lookup on unreferenced v2 preserves whole-source ref and exact_code matchKind
    const uuidHit = await space.service.search({
      query: verSourceId,
      mode: 'smart',
      filters: { kinds: ['unfiled_source'] },
    })
    const v2Uuid = uuidHit.items.find((i) => i.id === verSourceId && i.version === 2)
    expect(v2Uuid?.matchKind).toBe('exact_code')
    expect(v2Uuid?.sourceRefs).toEqual([{ sourceId: verSourceId, version: 2 }])
  })
})
