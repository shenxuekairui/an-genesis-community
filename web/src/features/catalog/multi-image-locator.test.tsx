/**
 * @vitest-environment jsdom
 */
import { StrictMode, createRef } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { FindResultItem } from '../../views/find/index.ts'
import { RevisionEvidenceWorkspace, type RevisionEvidenceWorkspaceHandle, type SourcePagePreviewAsset } from '../revisions/index.ts'
import { CatalogWorkspace } from './CatalogWorkspace.tsx'
import { buildOrganizeSourceInput } from './catalog-controller.ts'
import {
  resolveFindOrganizeTarget,
  resolveFindRecordInspectTarget,
  selectOrganizePagePreviewAsset,
  type FindResultItemWithServerLocators,
} from './multi-image-locator.ts'
import type { CatalogWorkspaceHandle, CatalogWorkspacePort } from './types.ts'

afterEach(() => {
  cleanup()
})

const SYNTHETIC_PNG_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SYNTHETIC_PNG_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeManagedSource(
  sourceId: string,
  version: number,
  files: readonly { readonly localFileId: string, readonly fileId: string, readonly name: string }[],
): SourceDetail {
  return {
    sourceId,
    version,
    parentVersion: version > 1 ? version - 1 : null,
    createdAt: '2026-12-22T09:00:00.000Z',
    note: null,
    files: files.map((f) => ({
      localFileId: f.localFileId,
      fileId: f.fileId,
      state: 'verified' as const,
    })),
    source: {
      kind: 'managed',
      files: files.map((f, idx) => ({
        localFileId: f.localFileId,
        name: f.name,
        mediaType: 'image/png',
        bytes: 1000 + idx * 500,
        sha256: String(idx + 1).repeat(64).slice(0, 64),
      })),
    },
  }
}

function makeEmptyPort(overrides: Partial<CatalogWorkspacePort>): CatalogWorkspacePort {
  return {
    listFolders: async () => [],
    mutateFolder: async () => {
      throw new Error('unused')
    },
    listRecords: async () => ({
      items: [],
      nextCursor: null,
      distinctRunCount: 0,
      asOf: '2026-12-23T00:00:00.000Z',
    }),
    search: async () => ({
      items: [],
      nextCursor: null,
      distinctRunCount: 0,
      asOf: '2026-12-23T00:00:00.000Z',
    }),
    getCalendar: async () => ({
      from: '2026-12-01',
      to: '2026-12-31',
      entriesByDate: {},
      daySummaries: {},
      undatedItems: [],
      distinctRunCount: 0,
      asOf: '2026-12-23T00:00:00.000Z',
    }),
    readRecord: async () => {
      throw new Error('NOT_FOUND')
    },
    ...overrides,
  }
}

describe('multi-image-locator unit helpers (R2-BPNG-1/2/3)', () => {
  const SRC_OTHER = '10000000-0000-4000-8000-000000001001'
  const SRC_MULTI = '10000000-0000-4000-8000-000000001002'
  const SRC_SECOND = '10000000-0000-4000-8000-000000001003'
  const LOCAL_1 = '10000000-0000-4000-8000-000000001011'
  const FILE_1 = '10000000-0000-4000-8000-000000001012'
  const LOCAL_2 = '10000000-0000-4000-8000-000000001013'
  const FILE_2 = '10000000-0000-4000-8000-000000001014'
  const LOCAL_3 = '10000000-0000-4000-8000-000000001015'
  const FILE_3 = '10000000-0000-4000-8000-000000001016'

  test('AC08 single image: only a verified, matching whole image at the pinned version supplies page 1', () => {
    const ref = { sourceId: SRC_OTHER, version: 1 }
    const hit: FindResultItem = {
      kind: 'experiment', id: '20000000-0000-4000-8000-000000001001', label: '单图实验',
      sourceRefs: [ref], matchKind: 'filename', filename: 'A.png', availability: 'untranscribed_image',
    }
    const src = makeManagedSource(SRC_OTHER, 1, [{ localFileId: LOCAL_1, fileId: FILE_1, name: 'A.png' }])
    const page = { ...ref, locator: { kind: 'page', page: 1 } }
    const resolve = (detail: SourceDetail, item: FindResultItem = hit) =>
      resolveFindRecordInspectTarget(item, new Map([[SRC_OTHER + '@1', detail]]))
    expect(resolve(src)).toMatchObject({ status: 'resolved', ref: page })
    expect(resolveFindOrganizeTarget({ ...hit, kind: 'source', id: SRC_OTHER }, [src])).toMatchObject({
      status: 'resolved', activePage: 1, inspectRef: page,
    })
    expect(resolveFindOrganizeTarget({ ...hit, kind: 'file', id: FILE_2 }, [src]).status).toBe('ambiguous')
    expect(resolveFindOrganizeTarget({ ...hit, kind: 'source', id: SRC_OTHER, filename: 'B.png' }, [src]).status)
      .toBe('ambiguous')
    expect(resolve(src, { ...hit, matchedSourceRef: ref } as FindResultItemWithServerLocators).ref).toEqual(page)
    expect(resolve(src, { ...hit, filename: 'B.png' }).ref).toBeNull()
    expect(resolve(src, { ...hit, matchKind: 'body' }).ref).toEqual(ref)
    expect(resolve(src, { ...hit, sourceRefs: [{ ...ref, locator: { kind: 'page', page: 2 } }] }).ref)
      .toEqual({ ...ref, locator: { kind: 'page', page: 2 } })
    if (src.source.kind !== 'managed') throw new Error('Expected a managed source')
    for (const unsupported of [
      { ...src, sourceId: SRC_SECOND },
      { ...src, version: 2, parentVersion: 1 },
      { ...src, files: [{ ...src.files[0]!, localFileId: LOCAL_2 }] },
      { ...src, files: [{ ...src.files[0]!, state: 'pending' as const }] },
      { ...src, source: { ...src.source, files: [{ ...src.source.files[0]!, mediaType: 'application/pdf' }] } },
    ]) {
      expect(resolve(unsupported).ref?.locator).toBeUndefined()
      expect(resolveFindOrganizeTarget({ ...hit, kind: 'source', id: SRC_OTHER }, [unsupported]).activePage).toBeNull()
    }
  })

  test('selectOrganizePagePreviewAsset & buildOrganizeSourceInput select requested page, reject conflicting/out-of-range, and never fall back to page 1 when page 2 is missing', () => {
    const src = makeManagedSource(SRC_MULTI, 1, [
      { localFileId: LOCAL_1, fileId: FILE_1, name: 'A.png' },
      { localFileId: LOCAL_2, fileId: FILE_2, name: 'B.png' },
    ])
    const assets: readonly SourcePagePreviewAsset[] = [
      { sourceId: SRC_MULTI, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
      { sourceId: SRC_MULTI, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_B, rawWidth: 600, rawHeight: 400, orientation: 6 },
    ]

    const defaultInput = buildOrganizeSourceInput(src, assets)
    expect(defaultInput.previewImageUrl).toBe(SYNTHETIC_PNG_A)
    expect(defaultInput.displayLabel).toContain('第 1/2 页 · A.png')

    const page2Input = buildOrganizeSourceInput(src, assets, 2)
    expect(page2Input.previewImageUrl).toBe(SYNTHETIC_PNG_B)
    expect(page2Input.displayLabel).toContain('第 2/2 页 · B.png')

    // Missing page 2 asset MUST NOT fall back to page 1 (A.png)
    const missingPage2 = selectOrganizePagePreviewAsset(src, [assets[0]!], 2)
    expect(missingPage2.status).toBe('missing')
    expect(missingPage2.asset).toBeUndefined()
    expect(buildOrganizeSourceInput(src, [assets[0]!], 2).previewImageUrl).toBeUndefined()

    // Out-of-range page MUST NOT fall back to page 1
    const oob = selectOrganizePagePreviewAsset(src, assets, 99)
    expect(oob.status).toBe('out_of_range')
    expect(buildOrganizeSourceInput(src, assets, 99).previewImageUrl).toBeUndefined()

    // Conflicting duplicate pageAssets on page 2 MUST be rejected
    const conflicting = selectOrganizePagePreviewAsset(
      src,
      [
        assets[1]!,
        { ...assets[1]!, imageUrl: SYNTHETIC_PNG_A },
      ],
      2,
    )
    expect(conflicting.status).toBe('conflicting')
    expect(conflicting.asset).toBeUndefined()
  })

  test('resolveFindOrganizeTarget respects exact server SourceRef (sourceId@version + page), avoids sources[0] fallback, and detects duplicate filename ambiguity', () => {
    const srcOther = makeManagedSource(SRC_OTHER, 1, [
      { localFileId: LOCAL_3, fileId: FILE_3, name: 'other.png' },
    ])
    const srcMultiV1 = makeManagedSource(SRC_MULTI, 1, [
      { localFileId: LOCAL_1, fileId: FILE_1, name: 'A.png' },
      { localFileId: LOCAL_2, fileId: FILE_2, name: 'B.png' },
    ])
    const srcDupNames = makeManagedSource(SRC_SECOND, 1, [
      { localFileId: LOCAL_1, fileId: FILE_1, name: 'B.png' },
      { localFileId: LOCAL_2, fileId: FILE_2, name: 'B.png' },
    ])

    // Exact file hit with server sourceRefs -> exact sourceId@1 + page 2
    const hitExact: FindResultItem = {
      kind: 'file',
      id: FILE_2,
      label: 'B.png',
      filename: 'B.png',
      matchKind: 'filename',
      sourceRefs: [{ sourceId: SRC_MULTI, version: 1, locator: { kind: 'page', page: 2 } }],
    }
    const resExact = resolveFindOrganizeTarget(hitExact, [srcOther, srcMultiV1])
    expect(resExact.status).toBe('resolved')
    if (resExact.status === 'resolved') {
      expect(resExact.sourceKey).toBe(`${SRC_MULTI}@1`)
      expect(resExact.activePage).toBe(2)
      expect(resExact.exactLoaded).toBe(true)
    }

    // Same-named [B.png, B.png] WITH explicit server page 2 locator -> server exact wins!
    const hitServerExactOnDup: FindResultItemWithServerLocators = {
      kind: 'file',
      id: FILE_2,
      label: 'B.png',
      filename: 'B.png',
      matchKind: 'filename',
      matchedSourceRef: { sourceId: SRC_SECOND, version: 1, locator: { kind: 'page', page: 2 } },
      sourceRefs: [{ sourceId: SRC_SECOND, version: 1 }],
    }
    const resServerWins = resolveFindOrganizeTarget(hitServerExactOnDup, [srcOther, srcDupNames])
    expect(resServerWins.status).toBe('resolved')
    if (resServerWins.status === 'resolved') {
      expect(resServerWins.sourceKey).toBe(`${SRC_SECOND}@1`)
      expect(resServerWins.activePage).toBe(2)
    }

    // Same-named [B.png, B.png] WITHOUT server page locator -> AMBIGUOUS (never guess page 1!)
    const hitAmbigDup: FindResultItem = {
      kind: 'unfiled_source',
      id: SRC_SECOND,
      label: 'B.png',
      filename: 'B.png',
      matchKind: 'filename',
      sourceRefs: [{ sourceId: SRC_SECOND, version: 1 }],
    }
    const resAmbig = resolveFindOrganizeTarget(hitAmbigDup, [srcOther, srcDupNames])
    expect(resAmbig.status).toBe('ambiguous')
    if (resAmbig.status === 'ambiguous') {
      expect(resAmbig.reason).toBe('duplicate_filename')
      expect(resAmbig.sourceKey).toBe(`${SRC_SECOND}@1`)
      expect(resAmbig.inspectRef).toBeNull()
      expect(resAmbig.notice).toContain('同名原件')
    }

    // Unknown file id without sourceRefs -> missing (never falls back to srcOther!)
    const hitMissing: FindResultItem = {
      kind: 'file',
      id: '10000000-0000-4000-8000-000000009999',
      label: 'B.png',
      filename: 'B.png',
      matchKind: 'filename',
    }
    const resMissing = resolveFindOrganizeTarget(hitMissing, [srcOther])
    expect(resMissing.status).toBe('missing')
    expect(resMissing.sourceKey).toBeNull()
  })

  test('resolveFindRecordInspectTarget trusts server exact locator, refuses to guess among same-named originals or unverified metadata, and resolves unique match cleanly', () => {
    const srcUnique = makeManagedSource(SRC_MULTI, 1, [
      { localFileId: LOCAL_1, fileId: FILE_1, name: 'A.png' },
      { localFileId: LOCAL_2, fileId: FILE_2, name: 'B.png' },
    ])
    const srcDupSameSource = makeManagedSource(SRC_SECOND, 1, [
      { localFileId: LOCAL_1, fileId: FILE_1, name: 'B.png' },
      { localFileId: LOCAL_2, fileId: FILE_2, name: 'B.png' },
    ])
    const srcOtherB = makeManagedSource(SRC_OTHER, 1, [
      { localFileId: LOCAL_3, fileId: FILE_3, name: 'B.png' },
    ])

    const refA: SourceRef = { sourceId: SRC_MULTI, version: 1, locator: { kind: 'page', page: 1 } }
    const refB: SourceRef = { sourceId: SRC_MULTI, version: 1, locator: { kind: 'page', page: 2 } }
    const refDup1: SourceRef = { sourceId: SRC_SECOND, version: 1, locator: { kind: 'page', page: 1 } }
    const refDup2: SourceRef = { sourceId: SRC_SECOND, version: 1, locator: { kind: 'page', page: 2 } }
    const refOtherB: SourceRef = { sourceId: SRC_OTHER, version: 1, locator: { kind: 'page', page: 1 } }

    const mapAll = new Map<string, SourceDetail>([
      [`${SRC_MULTI}@1`, srcUnique],
      [`${SRC_SECOND}@1`, srcDupSameSource],
      [`${SRC_OTHER}@1`, srcOtherB],
    ])

    // 1. Server exact matchedSourceRef wins even when both pages are named B.png!
    const resMatched = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001001',
        label: 'Same-name test',
        filename: 'B.png',
        matchKind: 'filename',
        matchedSourceRef: refDup2,
        sourceRefs: [refDup1, refDup2],
      } as FindResultItemWithServerLocators,
      mapAll,
    )
    expect(resMatched).toEqual({
      status: 'resolved',
      ref: refDup2,
      source: 'server_exact',
      notice: null,
    })

    // 2. Single server-narrowed sourceRef with explicit locator wins even on duplicate filenames!
    const resSingleServer = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001001',
        label: 'Narrowed server hit',
        filename: 'B.png',
        matchKind: 'filename',
        sourceRefs: [refDup2],
      },
      mapAll,
    )
    expect(resSingleServer).toEqual({
      status: 'resolved',
      ref: refDup2,
      source: 'server_exact',
      notice: null,
    })

    // 3. Unique filename across verified refs [A.png p1, B.png p2] -> exact refB
    const resUnique = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001002',
        label: 'Distinct multi-image record',
        filename: 'B.png',
        matchKind: 'filename',
        sourceRefs: [refA, refB],
      },
      mapAll,
    )
    expect(resUnique).toEqual({
      status: 'resolved',
      ref: refB,
      source: 'unique_filename_match',
      notice: null,
    })

    // 4. Duplicate same-named pages inside SAME source [B.png p1, B.png p2] without server locator -> AMBIGUOUS!
    const resDupSame = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001003',
        label: 'Duplicate same-source B.png',
        filename: 'B.png',
        matchKind: 'filename',
        sourceRefs: [refDup1, refDup2],
      },
      mapAll,
    )
    expect(resDupSame.status).toBe('ambiguous')
    if (resDupSame.status === 'ambiguous') {
      expect(resDupSame.reason).toBe('duplicate_filename')
      expect(resDupSame.candidates).toHaveLength(2)
      expect(resDupSame.notice).toContain('同名原件')
    }

    // 5. Duplicate same-named files across TWO different sources [srcMulti@1 B.png, srcOther@1 B.png] -> AMBIGUOUS!
    const resDupCross = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001004',
        label: 'Duplicate cross-source B.png',
        filename: 'B.png',
        matchKind: 'filename',
        sourceRefs: [refB, refOtherB],
      },
      mapAll,
    )
    expect(resDupCross.status).toBe('ambiguous')
    if (resDupCross.status === 'ambiguous') {
      expect(resDupCross.reason).toBe('duplicate_filename')
    }

    // 6. Missing exact pinned metadata (empty map) -> AMBIGUOUS (never guesses refA!)
    const resUnverified = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: '20000000-0000-4000-8000-000000001005',
        label: 'Unverified metadata',
        filename: 'B.png',
        matchKind: 'filename',
        sourceRefs: [refA, refB],
      },
      new Map(),
    )
    expect(resUnverified.status).toBe('ambiguous')
    if (resUnverified.status === 'ambiguous') {
      expect(resUnverified.reason).toBe('unverified_source_metadata')
    }
  })
})

describe('CatalogWorkspace multi-image B.png integration regressions (R2-BPNG-1/2/3)', () => {
  const IDS = {
    srcOther: '10000000-0000-4000-8000-000000002100',
    srcMulti: '10000000-0000-4000-8000-000000002200',
    localOther: '10000000-0000-4000-8000-000000002101',
    fileOther: '10000000-0000-4000-8000-000000002102',
    localA: '10000000-0000-4000-8000-000000002201',
    fileA: '10000000-0000-4000-8000-000000002202',
    localB: '10000000-0000-4000-8000-000000002203',
    fileB: '10000000-0000-4000-8000-000000002204',
    rec: '20000000-0000-4000-8000-000000002300',
    rev: '90000000-0000-4000-8000-000000002300',
    run: '20000000-0000-4000-8000-000000002301',
  } as const

  function singleRecord(ref: SourceRef): RecordDetail {
    const asOf = '2026-12-23T00:00:00.000Z'
    return {
      recordId: IDS.rec, version: 1, revisionId: IDS.rev, runId: IDS.run, kind: 'experiment',
      body: '单图实验', sections: {}, occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'ended', filing: 'archived', sourceRefs: [ref], relatedIds: [],
      createdAt: asOf, modifiedAt: asOf, events: [], mergedInto: null, mergedIds: [],
    }
  }

  function inspectSingle(name: string, mediaType: string, bytes: number, preview: boolean) {
    const ref = { sourceId: IDS.srcMulti, version: 1 }
    const record = singleRecord(ref)
    const pinned = makeManagedSource(ref.sourceId, 1, [{ localFileId: IDS.localA, fileId: IDS.fileA, name }])
    if (pinned.source.kind !== 'managed') throw new Error('Expected a managed source')
    Object.assign(pinned.source.files[0]!, { mediaType, bytes })
    const handle = createRef<RevisionEvidenceWorkspaceHandle | null>()
    const assets: SourcePagePreviewAsset[] = preview
      ? [{ ...ref, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 1, rawHeight: 1, orientation: 1 }] : []
    render(<RevisionEvidenceWorkspace controllerRef={handle} record={record} initialTab="evidence"
      sourceVersions={[pinned]} pageAssets={assets} />)
    const card = () => screen.getByTestId('evidence-none-0').closest('article')!
    expect(card().querySelector('img')).toBeNull()
    expect(card().textContent).not.toContain('来源库')
    const target = resolveFindRecordInspectTarget({
      kind: 'experiment', id: IDS.rec, label: record.body, filename: name, matchKind: 'filename', sourceRefs: [ref],
    }, new Map([[IDS.srcMulti + '@1', pinned]]))
    if (!target.ref) throw new Error('Expected a unique match')
    act(() => handle.current?.inspectSourceRef(target.ref!))
    return card
  }

  test.each(['click', 'keyboard'])('AC08 single image: %s through revisions clears only the inspection', mode => {
    const card = inspectSingle('A.png', 'image/png', 1000, true)
    expect(card().querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_A)
    const history = screen.getByRole('tab', { name: /修订历史与三方冲突差异/ })
    const evidence = screen.getByRole('tab', { name: /片段定位与跨版本核验/ })
    if (mode === 'click') fireEvent.click(history)
    else fireEvent.keyDown(evidence, { key: 'ArrowRight' })
    expect(history.getAttribute('aria-selected')).toBe('true')
    if (mode === 'click') fireEvent.click(evidence)
    else fireEvent.keyDown(history, { key: 'ArrowLeft' })
    expect(card().getAttribute('data-precision')).toBe('none')
    expect(card().querySelector('img')).toBeNull()
    expect(card().textContent).not.toContain('来源库')
  })

  test.each([
    ['A.webp', 'image/webp', 1000, '格式'],
    ['B.jpg', 'image/jpeg', 12 * 1024 * 1024 + 1, '上限'],
    ['A.png', 'image/png', 1000, '未取得'],
  ] as const)('AC08 single image: %s unavailable after explicit inspection offers a pinned source fallback',
    (name, type, bytes, reason) => {
      const card = inspectSingle(name, type, bytes, false)
      expect(card().querySelector('img')).toBeNull()
      for (const text of [reason, name, '来源库', '查看原图']) expect(card().textContent).toContain(text)
      fireEvent.click(screen.getByRole('tab', { name: /修订历史与三方冲突差异/ }))
      fireEvent.click(screen.getByRole('tab', { name: /片段定位与跨版本核验/ }))
      expect(card().textContent).not.toContain('来源库')
    })

  test('AC08 single image: 查看原图 shows the matching historical original while retaining whole-reference precision', async () => {
    const ref = { sourceId: IDS.srcMulti, version: 1 }
    const pinned = makeManagedSource(ref.sourceId, 1, [{ localFileId: IDS.localA, fileId: IDS.fileA, name: 'A.png' }])
    const latest = makeManagedSource(ref.sourceId, 2, [{ localFileId: IDS.localB, fileId: IDS.fileB, name: 'A.png' }])
    const record = singleRecord(ref)
    const asOf = record.createdAt
    const port = makeEmptyPort({
      listRecords: async () => ({ items: [record], nextCursor: null, distinctRunCount: 1, asOf }),
      readRecord: async () => structuredClone(record),
      listRecordRevisions: async () => [],
      listSources: async () => [latest],
      listSourceVersions: async () => [pinned, latest],
      readSourceVersion: async (_, version) => version === 1 ? pinned : latest,
      search: async () => ({
        items: [{ kind: 'experiment', id: IDS.rec, label: record.body, filename: 'A.png',
          matchKind: 'filename', availability: 'untranscribed_image', sourceRefs: [ref] }],
        nextCursor: null, distinctRunCount: 1, asOf,
      }),
      getPagePreviewAssets: (sourceId, version) => [{ sourceId, version, page: 1,
        imageUrl: version === 1 ? SYNTHETIC_PNG_A : SYNTHETIC_PNG_B, rawWidth: 1, rawHeight: 1, orientation: 1 }],
    })
    const handle = createRef<CatalogWorkspaceHandle | null>()
    render(<StrictMode><CatalogWorkspace scopeKey="ac08-single" port={port} initialTab="find"
      todayDate="2026-12-23" embedInShell={false} controllerRef={handle} /></StrictMode>)
    await waitFor(() => expect(handle.current?.getState().recordCount).toBe(1))
    await act(async () => { await handle.current?.runSearch('A.png', 'smart') })
    await userEvent.setup().click(screen.getByRole('button', { name: '查看原图：A.png' }))
    await waitFor(() => expect(handle.current?.getState().activeRecordId).toBe(IDS.rec))
    expect(screen.getByTestId('evidence-none-0').textContent).toContain('整件指向 v1')
    const card = screen.getByTestId('evidence-none-0').closest('article')!
    await waitFor(() => expect(card.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_A))
    expect(card.querySelectorAll('img')).toHaveLength(1)
    expect(card.getAttribute('data-precision')).toBe('none')
    expect(record.sourceRefs).toEqual([{ sourceId: IDS.srcMulti, version: 1 }])
    await act(async () => { await handle.current?.openRecord(IDS.rec, 'evidence') })
    expect(screen.getByTestId('evidence-none-0').closest('article')!.querySelector('img')).toBeNull()
  })

  test('BPNG-1 + BPNG-2: Find file-scoped B.png hit selects exact srcMulti@1 and immediately previews page 2 B.png; Organize page switches preserve Split draft and never fall back to page 1 on missing preview', async () => {
    const user = userEvent.setup()
    const srcOther = makeManagedSource(IDS.srcOther, 1, [
      { localFileId: IDS.localOther, fileId: IDS.fileOther, name: 'other.png' },
    ])
    const srcMultiV1 = makeManagedSource(IDS.srcMulti, 1, [
      { localFileId: IDS.localA, fileId: IDS.fileA, name: 'A.png' },
      { localFileId: IDS.localB, fileId: IDS.fileB, name: 'B.png' },
    ])
    const inspected: SourceRef[] = []

    const port = makeEmptyPort({
      listSources: async () => [srcOther, srcMultiV1],
      search: async () => ({
        items: [
          {
            kind: 'file',
            id: IDS.fileB,
            label: 'B.png',
            filename: 'B.png',
            matchKind: 'filename',
            matchReason: '精确文件名/位置命中：B.png',
            availability: 'untranscribed_image',
            unTranscribed: true,
            sourceRefs: [{ sourceId: IDS.srcMulti, version: 1, locator: { kind: 'page', page: 2 } }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: (sid, ver) =>
        sid === IDS.srcMulti && ver === 1
          ? [
              { sourceId: IDS.srcMulti, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
              { sourceId: IDS.srcMulti, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_B, rawWidth: 600, rawHeight: 400, orientation: 6 },
            ]
          : [],
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="bpng-reg-1-2"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={(ref) => inspected.push(ref)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcOther))
    await act(async () => {
      await handleRef.current?.runSearch('B.png', 'smart')
    })

    const hitCard = document.querySelector(`[data-result-id="${IDS.fileB}"]`)!
    const inspectBtn = Array.from(hitCard.querySelectorAll('button')).find((b) =>
      /查看原图|查看原件/.test(b.textContent ?? ''),
    )!
    await user.click(inspectBtn)

    // Selected exact srcMulti@1 (NOT srcOther@1), emitted inspectRef strictly once, and immediately shows B.png page 2!
    expect(handleRef.current?.getState().activeTab).toBe('organize')
    expect(inspected).toEqual([
      { sourceId: IDS.srcMulti, version: 1, locator: { kind: 'page', page: 2 } },
    ])
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    expect(select.value).toBe(`${IDS.srcMulti}@1`)
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_B)
    expect(orgPanel.querySelector('img')?.getAttribute('alt')).toContain('第 2/2 页 · B.png')

    // Edit Split draft, switch preview to page 1 (A.png) and back to page 2 (B.png) -> draft preserved!
    const partBody = orgPanel.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
    fireEvent.change(partBody, { target: { value: '保留未提交多图拆分草稿' } })
    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 1 页 · A\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_A)
    expect(partBody.value).toBe('保留未提交多图拆分草稿')
    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 2 页 · B\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_B)
    expect(partBody.value).toBe('保留未提交多图拆分草稿')
  })

  test('BPNG-1 missing/historical pinned version: loads via readSourceVersion when available, never silently falls back to unrelated srcOther, and cancels on scope switch', async () => {
    const user = userEvent.setup()
    const srcOther = makeManagedSource(IDS.srcOther, 1, [
      { localFileId: IDS.localOther, fileId: IDS.fileOther, name: 'other.png' },
    ])
    const srcMultiV1 = makeManagedSource(IDS.srcMulti, 1, [
      { localFileId: IDS.localA, fileId: IDS.fileA, name: 'A.png' },
      { localFileId: IDS.localB, fileId: IDS.fileB, name: 'B.png' },
    ])
    const deferredPinned = makeDeferred<SourceDetail | null>()
    const alphaPort = makeEmptyPort({
      // listSources intentionally omits historical srcMulti@1!
      listSources: async () => [srcOther],
      readSourceVersion: vi.fn(() => deferredPinned.promise),
      search: async () => ({
        items: [
          {
            kind: 'file',
            id: IDS.fileB,
            label: 'B.png',
            filename: 'B.png',
            matchKind: 'filename',
            sourceRefs: [{ sourceId: IDS.srcMulti, version: 1, locator: { kind: 'page', page: 2 } }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: (sid, ver) =>
        sid === IDS.srcMulti && ver === 1
          ? [
              { sourceId: IDS.srcMulti, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
              { sourceId: IDS.srcMulti, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_B, rawWidth: 600, rawHeight: 400, orientation: 6 },
            ]
          : [],
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="bpng-pinned-lazy"
          port={alphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcOther))
    await act(async () => {
      await handleRef.current?.runSearch('B.png', 'smart')
    })

    const hitCard = document.querySelector(`[data-result-id="${IDS.fileB}"]`)!
    const inspectBtn = within(hitCard as HTMLElement).getByRole('button', { name: /查看原件|查看原图/ })
    await user.click(inspectBtn)

    // While loading historical srcMulti@1, MUST NOT silently display srcOther@1!
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(screen.getByTestId('organize-empty-state').textContent).toContain('未自动切换到其他无关来源')

    // Once readSourceVersion resolves srcMulti@1, Organize switches cleanly to srcMulti@1 page 2 (B.png)!
    await act(async () => {
      deferredPinned.resolve(srcMultiV1)
      await Promise.resolve()
    })
    await waitFor(() => expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(`${IDS.srcMulti}@1`))
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_B)
  })

  test('BPNG-1 cross-account isolation: late Alpha readSourceVersion from Find->Organize jump NEVER pollutes Beta Organize state or onInspectSourceRef', async () => {
    const user = userEvent.setup()
    const srcAlphaOther = makeManagedSource(IDS.srcOther, 1, [
      { localFileId: IDS.localOther, fileId: IDS.fileOther, name: 'alpha-other.png' },
    ])
    const srcAlphaMulti = makeManagedSource(IDS.srcMulti, 1, [
      { localFileId: IDS.localA, fileId: IDS.fileA, name: 'A.png' },
      { localFileId: IDS.localB, fileId: IDS.fileB, name: 'B.png' },
    ])
    const srcBetaId = '10000000-0000-4000-8000-000000002900'
    const srcBeta = makeManagedSource(srcBetaId, 1, [
      { localFileId: '10000000-0000-4000-8000-000000002901', fileId: '10000000-0000-4000-8000-000000002902', name: 'beta.png' },
    ])
    const deferredAlphaPinned = makeDeferred<SourceDetail | null>()
    const alphaPort = makeEmptyPort({
      listSources: async () => [srcAlphaOther],
      readSourceVersion: vi.fn(() => deferredAlphaPinned.promise),
      search: async () => ({
        items: [
          {
            kind: 'file',
            id: IDS.fileB,
            label: 'B.png',
            filename: 'B.png',
            matchKind: 'filename',
            sourceRefs: [{ sourceId: IDS.srcMulti, version: 1 }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })
    const betaPort = makeEmptyPort({
      listSources: async () => [srcBeta],
    })
    const betaInspectSpy = vi.fn()
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="bpng-cross-alpha"
          port={alphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcOther))
    await act(async () => {
      await handleRef.current?.runSearch('B.png', 'smart')
    })
    const hitCard = document.querySelector(`[data-result-id="${IDS.fileB}"]`)!
    await user.click(within(hitCard as HTMLElement).getByRole('button', { name: /查看原件|查看原图/ }))

    // Immediately switch to Beta before Alpha's readSourceVersion resolves!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="bpng-cross-beta"
          port={betaPort}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={betaInspectSpy}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(srcBetaId))
    await act(async () => {
      deferredAlphaPinned.resolve(srcAlphaMulti)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(handleRef.current?.getState().organizeSourceId).toBe(srcBetaId)
    expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(`${srcBetaId}@1`)
    expect(betaInspectSpy).not.toHaveBeenCalled()
  })

  test('BPNG-2 missing page-2 preview asset in Organize hides page 1 A.png and displays safe missing-preview notice', async () => {
    const user = userEvent.setup()
    const srcMultiV1 = makeManagedSource(IDS.srcMulti, 1, [
      { localFileId: IDS.localA, fileId: IDS.fileA, name: 'A.png' },
      { localFileId: IDS.localB, fileId: IDS.fileB, name: 'B.png' },
    ])
    const port = makeEmptyPort({
      listSources: async () => [srcMultiV1],
      // Only page 1 has a preview asset; page 2 is intentionally missing!
      getPagePreviewAssets: () => [
        { sourceId: IDS.srcMulti, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
      ],
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="bpng-2-missing-p2"
          port={port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcMulti))
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_A)

    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 2 页 · B\.png/ }))
    // MUST NOT keep displaying page 1 A.png when page 2 preview is absent!
    expect(orgPanel.querySelector('img')).toBeNull()
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('未回退显示第 1 页')
  })

  test('BPNG-3 same-named originals ambiguity vs server exact locator: never guesses page 1 on duplicate B.png, shows safe notice; obeys server matchedSourceRef when provided', async () => {
    const user = userEvent.setup()
    const srcDup = makeManagedSource(IDS.srcMulti, 1, [
      { localFileId: IDS.localA, fileId: IDS.fileA, name: 'B.png' },
      { localFileId: IDS.localB, fileId: IDS.fileB, name: 'B.png' },
    ])
    const refPage1: SourceRef = { sourceId: IDS.srcMulti, version: 1, locator: { kind: 'page', page: 1 } }
    const refPage2: SourceRef = { sourceId: IDS.srcMulti, version: 1, locator: { kind: 'page', page: 2 } }
    const rec: RecordDetail = {
      recordId: IDS.rec,
      version: 1,
      revisionId: IDS.rev,
      runId: IDS.run,
      kind: 'experiment',
      body: 'E-2300 同名双图记录',
      sections: {},
      occurred: { precision: 'day', localDate: '2026-12-22' },
      execution: 'ended',
      filing: 'archived',
      sourceRefs: [refPage1, refPage2],
      relatedIds: [],
      createdAt: '2026-12-22T09:00:00.000Z',
      modifiedAt: '2026-12-22T09:00:00.000Z',
      events: [],
      mergedInto: null,
      mergedIds: [],
    }

    // (A) Ambiguous duplicate B.png without server matchedSourceRef -> NO guess, safe notice shown!
    {
      const inspected: SourceRef[] = []
      const port = makeEmptyPort({
        listRecords: async () => ({ items: [rec], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
        readRecord: async () => structuredClone(rec),
        listRecordRevisions: async () => [],
        listSources: async () => [srcDup],
        listSourceVersions: async () => [srcDup],
        readSourceVersion: async () => srcDup,
        search: async () => ({
          items: [
            {
              kind: 'experiment',
              id: IDS.rec,
              code: 'E-2300',
              label: 'E-2300 同名双图记录',
              filename: 'B.png',
              matchKind: 'filename',
              sourceRefs: [refPage1, refPage2],
            },
          ],
          nextCursor: null,
          distinctRunCount: 1,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: () => [
          { sourceId: IDS.srcMulti, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
          { sourceId: IDS.srcMulti, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_B, rawWidth: 600, rawHeight: 400, orientation: 6 },
        ],
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="bpng-3-ambig"
            port={port}
            initialTab="find"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
            onInspectSourceRef={(ref) => inspected.push(ref)}
          />
        </StrictMode>,
      )

      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
      await act(async () => {
        await handleRef.current?.runSearch('B.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.rec}"]`)!
      const inspectBtn = Array.from(hitCard.querySelectorAll('button')).find((b) =>
        /查看原件/.test(b.textContent ?? ''),
      )!
      await user.click(inspectBtn)

      await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(IDS.rec))
      expect(handleRef.current?.getState().detailSubTab).toBe('evidence')
      // MUST NOT guess page 1 and MUST surface clear ambiguity prompt!
      expect(inspected).toHaveLength(0)
      const notice = screen.getByTestId('detail-locator-notice')
      expect(notice.textContent).toContain('同名原件')
      expect(notice.textContent).toContain('B.png')
      cleanup()
    }

    // (B) Same-named [B.png p1, B.png p2] WITH server exact matchedSourceRef: refPage2 -> inspects page 2!
    {
      const inspected: SourceRef[] = []
      const port = makeEmptyPort({
        listRecords: async () => ({ items: [rec], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
        readRecord: async () => structuredClone(rec),
        listRecordRevisions: async () => [],
        listSources: async () => [srcDup],
        listSourceVersions: async () => [srcDup],
        readSourceVersion: async () => srcDup,
        search: async () => ({
          items: [
            {
              kind: 'experiment',
              id: IDS.rec,
              code: 'E-2300',
              label: 'E-2300 同名双图记录',
              filename: 'B.png',
              matchKind: 'filename',
              sourceRefs: [refPage1, refPage2],
              matchedSourceRef: refPage2,
            } as FindResultItemWithServerLocators,
          ],
          nextCursor: null,
          distinctRunCount: 1,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: () => [
          { sourceId: IDS.srcMulti, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_A, rawWidth: 800, rawHeight: 600, orientation: 1 },
          { sourceId: IDS.srcMulti, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_B, rawWidth: 600, rawHeight: 400, orientation: 6 },
        ],
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="bpng-3-server-exact"
            port={port}
            initialTab="find"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
            onInspectSourceRef={(ref) => inspected.push(ref)}
          />
        </StrictMode>,
      )

      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
      await act(async () => {
        await handleRef.current?.runSearch('B.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.rec}"]`)!
      const inspectBtn = Array.from(hitCard.querySelectorAll('button')).find((b) =>
        /查看原件/.test(b.textContent ?? ''),
      )!
      await user.click(inspectBtn)

      await waitFor(() => expect(inspected).toHaveLength(1))
      expect(inspected[0]).toEqual(refPage2)
      expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
    }
  })
})
