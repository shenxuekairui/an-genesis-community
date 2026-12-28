/**
 * @vitest-environment jsdom
 */
import { StrictMode, createRef } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { RecordDetail, SourceRef } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import { executeCatalogSearch } from '../../../../server/src/features/catalog/search-engine.ts'
import type { FindResultItem } from '../../views/find/index.ts'
import type { SourcePagePreviewAsset } from '../revisions/index.ts'
import { CatalogWorkspace } from './CatalogWorkspace.tsx'
import type { CatalogWorkspaceHandle, CatalogWorkspacePort } from './types.ts'

afterEach(() => {
  cleanup()
})

// Five distinct synthetic 1x1 PNG payloads (zero external URLs)
const PNG_V1_P1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PNG_V1_P2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_V1_P3 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_V2_P1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
const PNG_V2_P2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIAAAUAAeImBZsAAAAASUVORK5CYII='

const IDS = {
  srcText: '10000000-0000-4000-8000-000000004100',
  srcImg: '10000000-0000-4000-8000-000000004200',
  srcUnrelated: '10000000-0000-4000-8000-000000004300',

  v1Local1: '10000000-0000-4000-8000-000000004211',
  v1File1: '10000000-0000-4000-8000-000000004212',
  v1Local2: '10000000-0000-4000-8000-000000004213',
  v1File2: '10000000-0000-4000-8000-000000004214',
  v1Local3: '10000000-0000-4000-8000-000000004215',
  v1File3: '10000000-0000-4000-8000-000000004216',

  v2Local1: '10000000-0000-4000-8000-000000004221',
  v2File1: '10000000-0000-4000-8000-000000004222',
  v2Local2: '10000000-0000-4000-8000-000000004223',
  v2File2: '10000000-0000-4000-8000-000000004224',

  unrelatedLocal: '10000000-0000-4000-8000-000000004311',
  unrelatedFile: '10000000-0000-4000-8000-000000004312',

  recV1: '20000000-0000-4000-8000-000000004501',
  revV1: '20000000-0000-4000-8000-000000004502',
  recV2: '20000000-0000-4000-8000-000000004601',
  revV2: '20000000-0000-4000-8000-000000004602',
  recBoth: '20000000-0000-4000-8000-000000004701',
  revBoth: '20000000-0000-4000-8000-000000004702',
} as const

const TEXT_V1_BODY = '旧版首段：柠檬酸缓冲液 pH 2.0；旧版尾段：电位 -1.25 V 待复核'
const TEXT_V2_BODY =
  '新版首段：苹果酸缓冲液 pH 3.5；新版中段：恒温 25℃ 搅拌；新版尾段：电位 -1.45 V 稳定'

function codePointRangeOf(fullText: string, needle: string): { readonly start: number, readonly end: number } {
  const idxUtf16 = fullText.indexOf(needle)
  if (idxUtf16 < 0) {
    throw new Error(`Needle not found in text fixture: ${needle}`)
  }
  const start = Array.from(fullText.slice(0, idxUtf16)).length
  const end = start + Array.from(needle).length
  return { start, end }
}

const TEXT_V1_SEG2_RANGE = codePointRangeOf(TEXT_V1_BODY, '旧版尾段：电位 -1.25 V 待复核')

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeTextSourceV1(): SourceDetail {
  return {
    sourceId: IDS.srcText,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-20T08:00:00.000Z',
    note: 'V1 原始笔录备注',
    files: [],
    source: {
      kind: 'text',
      title: '酸度滴定原始草稿-V1',
      text: TEXT_V1_BODY,
    },
  }
}

function makeTextSourceV2(): SourceDetail {
  return {
    sourceId: IDS.srcText,
    version: 2,
    parentVersion: 1,
    createdAt: '2026-12-22T10:30:00.000Z',
    note: 'V2 修订笔录备注',
    files: [],
    source: {
      kind: 'text',
      title: '酸度滴定修订终稿-V2',
      text: TEXT_V2_BODY,
    },
  }
}

function makeManagedSourceV1(): SourceDetail {
  return {
    sourceId: IDS.srcImg,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-20T09:00:00.000Z',
    note: 'V1 三页原始扫描',
    files: [
      { localFileId: IDS.v1Local1, fileId: IDS.v1File1, state: 'verified' },
      { localFileId: IDS.v1Local2, fileId: IDS.v1File2, state: 'verified' },
      { localFileId: IDS.v1Local3, fileId: IDS.v1File3, state: 'verified' },
    ],
    source: {
      kind: 'managed',
      title: '原始胶片三页图册-V1',
      files: [
        {
          localFileId: IDS.v1Local1,
          name: 'v1-p1-cover.png',
          mediaType: 'image/png',
          bytes: 1024,
          sha256: '1'.repeat(64),
        },
        {
          localFileId: IDS.v1Local2,
          name: 'v1-p2-spectrum.png',
          mediaType: 'image/png',
          bytes: 2048,
          sha256: '2'.repeat(64),
        },
        {
          localFileId: IDS.v1Local3,
          name: 'v1-p3-plate.png',
          mediaType: 'image/png',
          bytes: 3072,
          sha256: '3'.repeat(64),
        },
      ],
    },
  }
}

function makeManagedSourceV2(): SourceDetail {
  // Same sourceId, v2: distinct files & SHRUNK to 2 pages (page 3 does not exist in v2!)
  return {
    sourceId: IDS.srcImg,
    version: 2,
    parentVersion: 1,
    createdAt: '2026-12-22T11:00:00.000Z',
    note: 'V2 精选重排两页',
    files: [
      { localFileId: IDS.v2Local1, fileId: IDS.v2File1, state: 'verified' },
      { localFileId: IDS.v2Local2, fileId: IDS.v2File2, state: 'verified' },
    ],
    source: {
      kind: 'managed',
      title: '精选重排两页图册-V2',
      files: [
        {
          localFileId: IDS.v2Local1,
          name: 'v2-p1-reordered.png',
          mediaType: 'image/png',
          bytes: 3072,
          sha256: '5'.repeat(64),
        },
        {
          localFileId: IDS.v2Local2,
          name: 'v2-p2-summary.png',
          mediaType: 'image/png',
          bytes: 4096,
          sha256: '4'.repeat(64),
        },
      ],
    },
  }
}

function getFindCardContaining(text: string): HTMLElement {
  const scrollArea = screen.getByTestId('find-results-scroll')
  const cards = Array.from(scrollArea.querySelectorAll('article')) as HTMLElement[]
  const match = cards.find((card) => card.textContent?.includes(text))
  if (!match) {
    throw new Error(`Expected Find result card containing "${text}"`)
  }
  return match
}

function getFindCardMainButton(card: HTMLElement): HTMLButtonElement {
  const btn = card.querySelector('button')
  if (!btn) {
    throw new Error('Expected primary card button inside Find result card')
  }
  return btn
}

function getOrganizeSourcePane(): HTMLElement {
  const orgPanel = document.querySelector('[id$="-panel-organize"]')
  const pane = orgPanel?.querySelector('[data-mobile-pane="source"]')
  if (!(pane instanceof HTMLElement)) {
    throw new Error('Expected OrganizeView source pane ([data-mobile-pane="source"])')
  }
  return pane
}

function makeUnrelatedSource(): SourceDetail {
  return {
    sourceId: IDS.srcUnrelated,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-21T07:00:00.000Z',
    note: '无关对照组原件',
    files: [{ localFileId: IDS.unrelatedLocal, fileId: IDS.unrelatedFile, state: 'verified' }],
    source: {
      kind: 'managed',
      title: '无关来源对照',
      files: [
        {
          localFileId: IDS.unrelatedLocal,
          name: 'unrelated-control.png',
          mediaType: 'image/png',
          bytes: 512,
          sha256: '9'.repeat(64),
        },
      ],
    },
  }
}

function makeImgPreviewAssets(sourceId: string, version: number): readonly SourcePagePreviewAsset[] {
  if (sourceId !== IDS.srcImg) return []
  if (version === 1) {
    return [
      {
        sourceId: IDS.srcImg,
        version: 1,
        page: 1,
        imageUrl: PNG_V1_P1,
        rawWidth: 800,
        rawHeight: 600,
        orientation: 1,
        alt: 'V1 第1页封面',
      },
      {
        sourceId: IDS.srcImg,
        version: 1,
        page: 2,
        imageUrl: PNG_V1_P2,
        rawWidth: 800,
        rawHeight: 600,
        orientation: 1,
        alt: 'V1 第2页谱图',
      },
      {
        sourceId: IDS.srcImg,
        version: 1,
        page: 3,
        imageUrl: PNG_V1_P3,
        rawWidth: 600,
        rawHeight: 400,
        orientation: 6,
        alt: 'V1 第3页电化学极板（EXIF 6）',
      },
    ]
  }
  if (version === 2) {
    return [
      {
        sourceId: IDS.srcImg,
        version: 2,
        page: 1,
        imageUrl: PNG_V2_P1,
        rawWidth: 600,
        rawHeight: 400,
        orientation: 1,
        alt: 'V2 第1页重排图',
      },
      {
        sourceId: IDS.srcImg,
        version: 2,
        page: 2,
        imageUrl: PNG_V2_P2,
        rawWidth: 800,
        rawHeight: 600,
        orientation: 1,
        alt: 'V2 第2页汇总图',
      },
    ]
  }
  return []
}

function makeRecord(
  recordId: string,
  revisionId: string,
  body: string,
  sourceRefs: readonly SourceRef[],
): RecordDetail {
  return {
    recordId,
    version: 1,
    revisionId,
    kind: 'experiment',
    body,
    sections: { observation: `观察：${body}` },
    occurred: { precision: 'day', localDate: '2026-12-22' },
    execution: 'draft',
    filing: 'partial',
    sourceRefs: [...sourceRefs],
    relatedIds: [],
    createdAt: '2026-12-22T09:00:00.000Z',
    modifiedAt: '2026-12-22T09:00:00.000Z',
    events: [],
    mergedInto: null,
    mergedIds: [],
  }
}

function makeBasePort(overrides: Partial<CatalogWorkspacePort>): CatalogWorkspacePort {
  return {
    listFolders: async () => [],
    mutateFolder: async () => {
      throw new Error('NOT_USED')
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
      throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
    },
    listRecordRevisions: async () => [],
    listSources: async () => [],
    readSourceVersion: async () => null,
    listSourceVersions: async () => [],
    getPagePreviewAssets: () => [],
    ...overrides,
  }
}

describe('A06 same-sourceId multi-version (v1 historical vs v2 current) display & locating regressions', () => {
  test('[PINNED-1] Text v1 (historical) vs v2 (current) of same sourceId: Find opens v1 text locator -> Organize displays v1 body/segments & emits v1 ref; switching to v2 displays v2 body/segments and clears v1 locator', async () => {
    const user = userEvent.setup()
    const textV1 = makeTextSourceV1()
    const textV2 = makeTextSourceV2()
    const inspected: SourceRef[] = []

    const v1FindHit: FindResultItem = {
      kind: 'unfiled_source',
      id: IDS.srcText,
      label: '酸度滴定原始草稿-V1',
      matchKind: 'unfiled_raw',
      snippet: '旧版尾段：电位 -1.25 V 待复核',
      sourceRefs: [
        {
          sourceId: IDS.srcText,
          version: 1,
          locator: { kind: 'text', start: TEXT_V1_SEG2_RANGE.start, end: TEXT_V1_SEG2_RANGE.end },
        },
      ],
    }

    const port = makeBasePort({
      // Latest-only catalog list contains only v2; historical v1 is fetched via readSourceVersion
      listSources: async () => [textV2],
      readSourceVersion: vi.fn(async (sid, ver) => {
        if (sid === IDS.srcText && ver === 1) return structuredClone(textV1)
        if (sid === IDS.srcText && ver === 2) return structuredClone(textV2)
        return null
      }),
      search: async () => ({
        items: [v1FindHit],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-1-text-v1-v2"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={(ref) => inspected.push(ref)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcText))
    await act(async () => {
      await handleRef.current?.runSearch('电位 -1.25 V', 'smart')
    })

    // Open historical v1 hit from Find -> jumps to Organize and loads v1
    const hitCard = getFindCardContaining('酸度滴定原始草稿-V1')
    await user.click(getFindCardMainButton(hitCard))

    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcText}@1`))

    const sourcePane = getOrganizeSourcePane()
    expect(sourcePane.textContent).toContain('版本 v1')
    expect(sourcePane.textContent).toContain('柠檬酸缓冲液 pH 2.0')
    expect(sourcePane.textContent).toContain('电位 -1.25 V 待复核')
    expect(sourcePane.textContent).not.toContain('苹果酸缓冲液 pH 3.5')
    expect(sourcePane.textContent).not.toContain('电位 -1.45 V 稳定')
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('@v1')
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain(
      `[${TEXT_V1_SEG2_RANGE.start}, ${TEXT_V1_SEG2_RANGE.end})`,
    )

    // Locating segment 2 on v1 must emit exact v1 SourceRef (never v2)
    await user.click(within(sourcePane).getByRole('button', { name: '定位原件：片段 2' }))
    expect(inspected).toContainEqual({
      sourceId: IDS.srcText,
      version: 1,
      locator: { kind: 'text', start: TEXT_V1_SEG2_RANGE.start, end: TEXT_V1_SEG2_RANGE.end },
    })

    // Switch to current v2 in Organize dropdown -> v2 body/3 segments shown, v1 body & locator cleared
    await user.selectOptions(select, `${IDS.srcText}@2`)
    expect(select.value).toBe(`${IDS.srcText}@2`)
    const sourcePaneV2 = getOrganizeSourcePane()
    expect(sourcePaneV2.textContent).toContain('版本 v2')
    expect(sourcePaneV2.textContent).toContain('苹果酸缓冲液 pH 3.5')
    expect(sourcePaneV2.textContent).toContain('恒温 25℃ 搅拌')
    expect(sourcePaneV2.textContent).toContain('电位 -1.45 V 稳定')
    expect(sourcePaneV2.textContent).not.toContain('柠檬酸缓冲液 pH 2.0')
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
  })

  test('[PINNED-2] Managed v1 (3 pages) vs v2 (2 reordered pages) of same sourceId: Find opens v1 page 3 -> Organize shows v1 page 3 preview/files; switching to v2 MUST NOT apply v1 page 3 onto 2-page v2', async () => {
    const user = userEvent.setup()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()

    const v1Page3Hit: FindResultItem = {
      kind: 'unfiled_source',
      id: IDS.srcImg,
      label: 'v1-p3-plate.png',
      filename: 'v1-p3-plate.png',
      matchKind: 'filename',
      sourceRefs: [{ sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } }],
    }

    const port = makeBasePort({
      listSources: async () => [imgV2],
      readSourceVersion: vi.fn(async (sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return structuredClone(imgV1)
        if (sid === IDS.srcImg && ver === 2) return structuredClone(imgV2)
        return null
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items: [v1Page3Hit],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-2-managed-v1-v2"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcImg))
    await act(async () => {
      await handleRef.current?.runSearch('v1-p3-plate.png', 'smart')
    })

    const hitCard = getFindCardContaining('v1-p3-plate.png')
    await user.click(getFindCardMainButton(hitCard))

    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcImg}@1`))

    const sourcePane = getOrganizeSourcePane()
    expect(sourcePane.querySelector('img')?.getAttribute('src')).toBe(PNG_V1_P3)
    expect(sourcePane.textContent).toContain('v1-p1-cover.png')
    expect(sourcePane.textContent).toContain('v1-p3-plate.png')
    expect(sourcePane.textContent).not.toContain('v2-p1-reordered.png')
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('第 3 页 · v1-p3-plate.png')

    // Switch to v2 (which only has 2 pages!): must reset active page to v2 page 1, NEVER carry over v1 page 3
    await user.selectOptions(select, `${IDS.srcImg}@2`)
    expect(select.value).toBe(`${IDS.srcImg}@2`)
    const sourcePaneV2 = getOrganizeSourcePane()
    expect(sourcePaneV2.querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P1)
    expect(sourcePaneV2.textContent).toContain('v2-p1-reordered.png')
    expect(sourcePaneV2.textContent).toContain('v2-p2-summary.png')
    expect(sourcePaneV2.textContent).not.toContain('v1-p3-plate.png')
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
  })

  test('[PINNED-3] Same sourceId v1 vs v2 with distinct contract source.title (text & managed): Organize and Record Detail MUST visibly display each version title', async () => {
    const user = userEvent.setup()
    const textV1 = makeTextSourceV1()
    const textV2 = makeTextSourceV2()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()
    const rec = makeRecord(IDS.recBoth, IDS.revBoth, 'E-401 同源双版对照记录', [
      { sourceId: IDS.srcText, version: 1, locator: { kind: 'text', start: 0, end: 14 } },
      { sourceId: IDS.srcText, version: 2, locator: { kind: 'text', start: 0, end: 14 } },
    ])

    const port = makeBasePort({
      listRecords: async () => ({
        items: [rec],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      readRecord: async () => structuredClone(rec),
      listSources: async () => [textV1, textV2, imgV1, imgV2],
      listSourceVersions: async (sid) =>
        sid === IDS.srcText ? [structuredClone(textV1), structuredClone(textV2)] : [structuredClone(imgV1), structuredClone(imgV2)],
      readSourceVersion: async (sid, ver) => {
        if (sid === IDS.srcText) return ver === 1 ? structuredClone(textV1) : structuredClone(textV2)
        if (sid === IDS.srcImg) return ver === 1 ? structuredClone(imgV1) : structuredClone(imgV2)
        return null
      },
      getPagePreviewAssets: makeImgPreviewAssets,
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-3-source-titles"
          port={port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcText}@1`))

    // Text v1 -> v2 distinct source.title must be visibly rendered in Organize source pane
    expect(getOrganizeSourcePane().textContent).toContain('酸度滴定原始草稿-V1')
    expect(getOrganizeSourcePane().textContent).not.toContain('酸度滴定修订终稿-V2')

    await user.selectOptions(select, `${IDS.srcText}@2`)
    expect(getOrganizeSourcePane().textContent).toContain('酸度滴定修订终稿-V2')
    expect(getOrganizeSourcePane().textContent).not.toContain('酸度滴定原始草稿-V1')

    // Managed v1 -> v2 distinct source.title must also be visibly rendered in Organize source pane
    await user.selectOptions(select, `${IDS.srcImg}@1`)
    expect(getOrganizeSourcePane().textContent).toContain('原始胶片三页图册-V1')
    expect(getOrganizeSourcePane().textContent).not.toContain('精选重排两页图册-V2')
    await user.selectOptions(select, `${IDS.srcImg}@2`)
    expect(getOrganizeSourcePane().textContent).toContain('精选重排两页图册-V2')
    expect(getOrganizeSourcePane().textContent).not.toContain('原始胶片三页图册-V1')

    // Record Detail referencing both v1 and v2 must display each version's distinct title
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recBoth, 'detail')
    })
    const sourcesSection = screen.getByTestId('detail-sources-section')
    expect(sourcesSection.textContent).toContain('酸度滴定原始草稿-V1')
    expect(sourcesSection.textContent).toContain('酸度滴定修订终稿-V2')
  })

  test('[PINNED-4] Selecting pinned historical v1 back from Organize dropdown after visiting v2 from Find MUST switch to v1 instead of erasing v1 and snapping back to v2', async () => {
    const user = userEvent.setup()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()
    let searchMode: 'v1' | 'v2' = 'v1'

    const port = makeBasePort({
      listSources: async () => [imgV2],
      readSourceVersion: vi.fn(async (sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return structuredClone(imgV1)
        if (sid === IDS.srcImg && ver === 2) return structuredClone(imgV2)
        return null
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items:
          searchMode === 'v1'
            ? [
                {
                  kind: 'unfiled_source',
                  id: IDS.srcImg,
                  label: 'v1-p3-plate.png',
                  filename: 'v1-p3-plate.png',
                  matchKind: 'filename',
                  sourceRefs: [{ sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } }],
                },
              ]
            : [
                {
                  kind: 'unfiled_source',
                  id: IDS.srcImg,
                  label: 'v2-p2-summary.png',
                  filename: 'v2-p2-summary.png',
                  matchKind: 'filename',
                  sourceRefs: [{ sourceId: IDS.srcImg, version: 2, locator: { kind: 'page', page: 2 } }],
                },
              ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-4-select-back-v1"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcImg))

    // 1. Open historical v1 from Find -> Organize pins v1 into dropdown alongside v2
    await act(async () => {
      await handleRef.current?.runSearch('v1-p3-plate.png', 'smart')
    })
    await user.click(getFindCardMainButton(getFindCardContaining('v1-p3-plate.png')))
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcImg}@1`))

    // 2. Return to Find and open current v2 page 2 -> dropdown visibly lists BOTH v1 and v2 with v2 active
    await user.click(screen.getByTestId('organize-back-find-btn'))
    searchMode = 'v2'
    await act(async () => {
      await handleRef.current?.runSearch('v2-p2-summary.png', 'smart')
    })
    await user.click(getFindCardMainButton(getFindCardContaining('v2-p2-summary.png')))
    await waitFor(() => expect(select.value).toBe(`${IDS.srcImg}@2`))
    const optionValues = Array.from(select.options).map((o) => o.value)
    expect(optionValues).toContain(`${IDS.srcImg}@1`)
    expect(optionValues).toContain(`${IDS.srcImg}@2`)

    // 3. User explicitly selects the visible v1 option in the dropdown -> MUST switch to v1 (page 1), NOT snap back to v2!
    await user.selectOptions(select, `${IDS.srcImg}@1`)
    expect(select.value).toBe(`${IDS.srcImg}@1`)
    const sourcePaneV1 = getOrganizeSourcePane()
    expect(sourcePaneV1.textContent).toContain('版本 v1')
    expect(sourcePaneV1.textContent).toContain('v1-p1-cover.png')
    expect(sourcePaneV1.textContent).not.toContain('v2-p1-reordered.png')
    expect(sourcePaneV1.querySelector('img')?.getAttribute('src')).toBe(PNG_V1_P1)
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
  })

  test('[PINNED-5A] Rapid switch (Find v1 pending -> user selects v2 in Organize dropdown -> late v1 resolves ignoring AbortSignal): MUST keep v2 page 1 and never overwrite with v1 page 3', async () => {
    const user = userEvent.setup()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()
    const slowReadV1 = makeDeferred<SourceDetail | null>()

    const port = makeBasePort({
      listSources: async () => [imgV2],
      // Intentionally ignores AbortSignal to verify monotonic guard on late v1 response
      readSourceVersion: vi.fn((sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return slowReadV1.promise
        if (sid === IDS.srcImg && ver === 2) return Promise.resolve(structuredClone(imgV2))
        return Promise.resolve(null)
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items: [
          {
            kind: 'unfiled_source',
            id: IDS.srcImg,
            label: 'v1-p3-plate.png',
            filename: 'v1-p3-plate.png',
            matchKind: 'filename',
            sourceRefs: [{ sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-5a-race-select-v2"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcImg))
    await act(async () => {
      await handleRef.current?.runSearch('v1-p3-plate.png', 'smart')
    })

    // 1. Open v1 page 3 from Find -> readSourceVersion(S, 1, signal, 'metadata') stays pending
    await user.click(getFindCardMainButton(getFindCardContaining('v1-p3-plate.png')))
    expect(port.readSourceVersion).toHaveBeenCalledWith(IDS.srcImg, 1, expect.anything(), 'metadata')

    // 2. Immediately switch Organize dropdown to v2 while v1 is still in flight
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await user.selectOptions(select, `${IDS.srcImg}@2`)
    expect(select.value).toBe(`${IDS.srcImg}@2`)
    expect(getOrganizeSourcePane().querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P1)

    // 3. Stale readSourceVersion(S, 1) now resolves late
    await act(async () => {
      slowReadV1.resolve(structuredClone(imgV1))
      await Promise.resolve()
      await Promise.resolve()
    })

    // MUST stay on v2 page 1; late v1 must not overwrite version, preview, or locator notice
    expect(select.value).toBe(`${IDS.srcImg}@2`)
    const sourcePane = getOrganizeSourcePane()
    expect(sourcePane.textContent).toContain('版本 v2')
    expect(sourcePane.textContent).toContain('v2-p1-reordered.png')
    expect(sourcePane.textContent).not.toContain('v1-p3-plate.png')
    expect(sourcePane.querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P1)
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
  })

  test('[PINNED-5B] Rapid switch between two lazy-loaded versions (Find v1 page 3 slow -> Find v2 page 2 fast -> stale v1 resolves after v2): MUST keep v2 page 2 and never apply v1 page 3', async () => {
    const user = userEvent.setup()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()
    const unrelated = makeUnrelatedSource()
    const slowReadV1 = makeDeferred<SourceDetail | null>()
    const fastReadV2 = makeDeferred<SourceDetail | null>()
    let searchTarget: 'v1' | 'v2' = 'v1'

    const port = makeBasePort({
      // Neither v1 nor v2 is in latest listSources (e.g. a newer v3 or unrelated source is listed),
      // so both jumps trigger asynchronous readSourceVersion for the same sourceId.
      listSources: async () => [unrelated],
      readSourceVersion: vi.fn((sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return slowReadV1.promise
        if (sid === IDS.srcImg && ver === 2) return fastReadV2.promise
        return Promise.resolve(null)
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items:
          searchTarget === 'v1'
            ? [
                {
                  kind: 'unfiled_source',
                  id: IDS.srcImg,
                  label: 'v1-p3-plate.png',
                  filename: 'v1-p3-plate.png',
                  matchKind: 'filename',
                  sourceRefs: [{ sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } }],
                },
              ]
            : [
                {
                  kind: 'unfiled_source',
                  id: IDS.srcImg,
                  label: 'v2-p2-summary.png',
                  filename: 'v2-p2-summary.png',
                  matchKind: 'filename',
                  sourceRefs: [{ sourceId: IDS.srcImg, version: 2, locator: { kind: 'page', page: 2 } }],
                },
              ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-5b-race-two-versions"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcUnrelated))

    // 1. Open v1 page 3 (slow readSourceVersion(S, 1, signal, 'metadata') stays pending)
    await act(async () => {
      await handleRef.current?.runSearch('v1-p3-plate.png', 'smart')
    })
    await user.click(getFindCardMainButton(getFindCardContaining('v1-p3-plate.png')))
    expect(port.readSourceVersion).toHaveBeenCalledWith(IDS.srcImg, 1, expect.anything(), 'metadata')

    // 2. Immediately return to Find and open v2 page 2 before v1 finishes
    await user.click(screen.getByTestId('organize-back-find-btn'))
    searchTarget = 'v2'
    await act(async () => {
      await handleRef.current?.runSearch('v2-p2-summary.png', 'smart')
    })
    await user.click(getFindCardMainButton(getFindCardContaining('v2-p2-summary.png')))
    expect(port.readSourceVersion).toHaveBeenCalledWith(IDS.srcImg, 2, expect.anything(), 'metadata')

    // 3. v2 resolves first -> Organize renders v2 page 2
    await act(async () => {
      fastReadV2.resolve(structuredClone(imgV2))
      await Promise.resolve()
      await Promise.resolve()
    })
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcImg}@2`))
    expect(getOrganizeSourcePane().querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P2)

    // 4. Stale v1 now resolves late -> MUST NOT revert to v1 or apply page 3 onto v2!
    await act(async () => {
      slowReadV1.resolve(structuredClone(imgV1))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(select.value).toBe(`${IDS.srcImg}@2`)
    const sourcePane = getOrganizeSourcePane()
    expect(sourcePane.textContent).toContain('版本 v2')
    expect(sourcePane.textContent).toContain('v2-p2-summary.png')
    expect(sourcePane.textContent).not.toContain('v1-p3-plate.png')
    expect(sourcePane.querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P2)
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('@v2')
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('第 2 页 · v2-p2-summary.png')
  })

  test('[PINNED-6A] Missing historical v1 while current v2 exists: Find inspect on v1 page 2 MUST NOT fall back to v2, MUST NOT apply page 2 to v2, and MUST NOT emit onInspectSourceRef for unloaded missing v1', async () => {
    const user = userEvent.setup()
    const imgV2 = makeManagedSourceV2()
    const inspected: SourceRef[] = []

    const port = makeBasePort({
      listSources: async () => [imgV2],
      readSourceVersion: vi.fn(async (sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return null
        if (sid === IDS.srcImg && ver === 2) return structuredClone(imgV2)
        return null
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items: [
          {
            kind: 'unfiled_source',
            id: IDS.srcImg,
            label: 'v1-p2-spectrum.png',
            filename: 'v1-p2-spectrum.png',
            matchKind: 'filename',
            sourceRefs: [{ sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 2 } }],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-6a-missing-v1"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={(ref) => inspected.push(ref)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcImg))
    await act(async () => {
      await handleRef.current?.runSearch('v1-p2-spectrum.png', 'smart')
    })

    const hitCard = getFindCardContaining('v1-p2-spectrum.png')
    await user.click(within(hitCard).getByRole('button', { name: /查看原件|查看原图/ }))

    await waitFor(() =>
      expect(screen.getByTestId('organize-locator-notice').textContent).toContain('未能加载目标原件'),
    )
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(screen.getByTestId('organize-empty-state').textContent).toContain('未自动切换到其他无关来源')
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    expect(orgPanel.querySelector('img')).toBeNull()
    expect(orgPanel.textContent).not.toContain('v2-p2-summary.png')

    // Missing/unloaded v1 MUST NOT have emitted a premature onInspectSourceRef callback
    expect(inspected).toEqual([])
  })

  test('[PINNED-6B] Record Detail referencing both missing v1 (page 3) and loaded v2 (page 1) of same sourceId: RecordDetailView MUST NOT fall back v1 card metadata to v2', async () => {
    const imgV2 = makeManagedSourceV2()
    const recBoth = makeRecord(IDS.recBoth, IDS.revBoth, 'E-402 同源历史版缺失记录', [
      { sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } },
      { sourceId: IDS.srcImg, version: 2, locator: { kind: 'page', page: 1 } },
    ])

    const port = makeBasePort({
      listRecords: async () => ({
        items: [recBoth],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      readRecord: async () => structuredClone(recBoth),
      listSources: async () => [imgV2],
      // Historical v1 is unavailable; only current v2 exists
      listSourceVersions: async () => [structuredClone(imgV2)],
      readSourceVersion: async (_sid, ver) => (ver === 2 ? structuredClone(imgV2) : null),
      getPagePreviewAssets: makeImgPreviewAssets,
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-6b-detail-missing-v1"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recBoth, 'detail')
    })

    const sourcesSection = screen.getByTestId('detail-sources-section')
    const sourceItems = sourcesSection.querySelectorAll('li[data-source-id]')
    expect(sourceItems).toHaveLength(2)

    const v1Row = sourceItems[0]!
    const v2Row = sourceItems[1]!
    expect(v1Row.textContent).toContain('v1')
    expect(v2Row.textContent).toContain('v2')
    expect(v2Row.textContent).toContain('v2-p1-reordered.png')

    // Missing v1 row MUST NOT display v2's title, filenames, or note via same-sourceId fallback!
    expect(v1Row.textContent).not.toContain('v2-p1-reordered.png')
    expect(v1Row.textContent).not.toContain('v2-p2-summary.png')
    expect(v1Row.textContent).not.toContain('托管原件 v2')
    expect(v1Row.textContent).not.toContain('V2 精选重排两页')

    // A12 Evidence tab must report v1 missing while keeping v2 resolved cleanly
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recBoth, 'evidence')
    })
    expect(screen.getByTestId('evidence-error-0').textContent).toContain('VERSION_MISSING')
    const cards = document.querySelectorAll('[data-evidence-card]')
    expect(cards[1]?.getAttribute('data-pinned-version')).toBe('2')
    expect(cards[1]?.querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P1)
  })

  test('[PINNED-7] Real search returning BOTH historical v1 remainder and current v2 of same sourceId: selecting v2 in Find MUST NOT collide with v1 via shared sourceId', async () => {
    const user = userEvent.setup()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()
    // Record covers only v1 page 1 & page 2 so v1 page 3 (v1-p3-plate.png) remains an unfiled remainder,
    // while v2 is an unreferenced newer version of the SAME sourceId.
    const recPartialV1 = makeRecord(IDS.recV1, IDS.revV1, 'E-403 仅引用V1前两页', [
      { sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 2 } },
    ])

    const { parentVersion: _p1, duplicates: _d1, ...v1CatalogEntry } = imgV1
    const { parentVersion: _p2, duplicates: _d2, ...v2CatalogEntry } = imgV2

    const searchOut = executeCatalogSearch({
      records: [recPartialV1],
      folders: [],
      sources: [v2CatalogEntry],
      pinnedSources: [v1CatalogEntry, v2CatalogEntry],
      hasSourcePort: true,
      query: '',
      mode: 'smart',
      filters: { unfiledOnly: true },
    })
    const versionHits = searchOut.candidates
      .map((c) => c.hit)
      .filter((h) => h.id === IDS.srcImg)
    // Sanity check real server search engine emits BOTH v1 remainder and v2 for the same sourceId
    expect(versionHits).toHaveLength(2)
    expect(versionHits.map((h) => h.version).sort()).toEqual([1, 2])

    const port = makeBasePort({
      listRecords: async () => ({
        items: [recPartialV1],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      listSources: async () => [imgV2],
      readSourceVersion: async (sid, ver) => {
        if (sid === IDS.srcImg && ver === 1) return structuredClone(imgV1)
        if (sid === IDS.srcImg && ver === 2) return structuredClone(imgV2)
        return null
      },
      getPagePreviewAssets: makeImgPreviewAssets,
      search: async () => ({
        items: versionHits,
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-7-find-dual-versions"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcImg))
    await act(async () => {
      await handleRef.current?.runSearch('', 'smart')
    })

    const cards = Array.from(
      screen.getByTestId('find-results-scroll').querySelectorAll('article'),
    ) as HTMLElement[]
    expect(cards).toHaveLength(2)

    // Click the second rendered version card (the one that is NOT index 0) -> open Organize -> return to Find
    const secondCard = cards[1]!
    const secondVersion = secondCard.textContent?.includes('v1-p3-plate.png') ? 1 : 2
    const expectedFilename = secondVersion === 1 ? 'v1-p3-plate.png' : 'v2-p1-reordered.png'
    const otherFilename = secondVersion === 1 ? 'v2-p1-reordered.png' : 'v1-p3-plate.png'

    await user.click(getFindCardMainButton(secondCard))
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${IDS.srcImg}@${secondVersion}`))

    await user.click(screen.getByTestId('organize-back-find-btn'))

    // Returning to Find MUST select ONLY the opened version card (1 selected, NOT both!) and preview its content!
    const selectedCards = document.querySelectorAll('article[data-selected="true"]')
    expect(selectedCards).toHaveLength(1)
    const previewPane = screen.getByTestId('find-detail-preview')
    expect(previewPane.textContent).toContain(expectedFilename)
    expect(previewPane.textContent).not.toContain(otherFilename)
  })

  test('[PINNED-8] Record Detail & A12 Evidence pinned v1 isolation while v2 exists + rapid Rec(v1) -> Rec(v2) switch with late readSourceVersion(S, 1)', async () => {
    const user = userEvent.setup()
    const textV1 = makeTextSourceV1()
    const textV2 = makeTextSourceV2()
    const imgV1 = makeManagedSourceV1()
    const imgV2 = makeManagedSourceV2()

    const recV1 = makeRecord(IDS.recV1, IDS.revV1, 'E-404 固定V1依据记录', [
      { sourceId: IDS.srcImg, version: 1, locator: { kind: 'page', page: 3 } },
      {
        sourceId: IDS.srcText,
        version: 1,
        locator: { kind: 'text', start: TEXT_V1_SEG2_RANGE.start, end: TEXT_V1_SEG2_RANGE.end },
      },
    ])
    const recV2 = makeRecord(IDS.recV2, IDS.revV2, 'E-405 固定V2依据记录', [
      { sourceId: IDS.srcImg, version: 2, locator: { kind: 'page', page: 1 } },
    ])

    let deferImgV1Read = false
    const slowImgV1Read = makeDeferred<SourceDetail | null>()

    const port = makeBasePort({
      listRecords: async () => ({
        items: [recV1, recV2],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      readRecord: async (rid) => {
        if (rid === IDS.recV1) return structuredClone(recV1)
        if (rid === IDS.recV2) return structuredClone(recV2)
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })
      },
      listSources: async () => [imgV2, textV2],
      listSourceVersions: async (sid) => {
        if (deferImgV1Read && sid === IDS.srcImg) {
          // Force readSourceVersion(srcImg, 1) path for Rec(v1) during the race phase
          return [structuredClone(imgV2)]
        }
        if (sid === IDS.srcImg) return [structuredClone(imgV1), structuredClone(imgV2)]
        if (sid === IDS.srcText) return [structuredClone(textV1), structuredClone(textV2)]
        return []
      },
      readSourceVersion: vi.fn((sid, ver) => {
        if (deferImgV1Read && sid === IDS.srcImg && ver === 1) {
          return slowImgV1Read.promise
        }
        if (sid === IDS.srcImg) {
          return Promise.resolve(ver === 1 ? structuredClone(imgV1) : structuredClone(imgV2))
        }
        if (sid === IDS.srcText) {
          return Promise.resolve(ver === 1 ? structuredClone(textV1) : structuredClone(textV2))
        }
        return Promise.resolve(null)
      }),
      getPagePreviewAssets: makeImgPreviewAssets,
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="pinned-8-detail-evidence-isolation"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(2))

    // 1. Open Rec(v1) in Evidence while v2 exists -> must show exact v1 page 3 & v1 text slice (never v2)
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recV1, 'evidence')
    })
    const cards = document.querySelectorAll('[data-evidence-card]')
    expect(cards).toHaveLength(2)
    expect(cards[0]?.getAttribute('data-pinned-version')).toBe('1')
    expect(cards[0]?.textContent).toContain('第 3 页 · v1-p3-plate.png')
    expect(cards[0]?.querySelector('img')?.getAttribute('src')).toBe(PNG_V1_P3)
    expect(screen.getByTestId('evidence-text-excerpt-1').textContent).toContain('电位 -1.25 V 待复核')
    expect(screen.getByTestId('evidence-text-excerpt-1').textContent).not.toContain('苹果酸')

    // Cross-version comparison v1 -> v2 reports unmappable (distinct v2 files) while keeping pinned version fixed at v1
    const compareSelect = within(cards[0] as HTMLElement).getByRole('combobox')
    await user.selectOptions(compareSelect, '2')
    expect(cards[0]?.getAttribute('data-pinned-version')).toBe('1')
    expect(cards[0]?.querySelector('img')?.getAttribute('src')).toBe(PNG_V1_P3)
    expect(cards[0]?.textContent).toContain('保持固定于 v1')
    expect(cards[0]?.textContent).not.toContain('v2-p1-reordered.png')

    // 2. Rapidly switch to Rec(v2), then trigger Rec(v1) with slow readSourceVersion(S, 1) -> immediately back to Rec(v2)
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recV2, 'evidence')
    })
    expect(handleRef.current?.getState().activeRecordId).toBe(IDS.recV2)

    deferImgV1Read = true
    let pendingOpenV1: Promise<void> | undefined
    act(() => {
      pendingOpenV1 = handleRef.current?.openRecord(IDS.recV1, 'evidence')
    })
    await waitFor(() =>
      expect(port.readSourceVersion).toHaveBeenCalledWith(IDS.srcImg, 1, expect.anything()),
    )

    // User immediately re-opens Rec(v2) before Rec(v1)'s readSourceVersion(S, 1) returns
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recV2, 'evidence')
    })

    // Release stale readSourceVersion(S, 1) late
    await act(async () => {
      slowImgV1Read.resolve(structuredClone(imgV1))
      await pendingOpenV1
      await Promise.resolve()
      await Promise.resolve()
    })

    // MUST stay on Rec(v2) showing v2 page 1, NEVER overwritten by late Rec(v1)/v1
    expect(handleRef.current?.getState().activeRecordId).toBe(IDS.recV2)
    const activeCards = document.querySelectorAll('[data-evidence-card]')
    expect(activeCards).toHaveLength(1)
    expect(activeCards[0]?.getAttribute('data-pinned-version')).toBe('2')
    expect(activeCards[0]?.textContent).toContain('第 1 页 · v2-p1-reordered.png')
    expect(activeCards[0]?.querySelector('img')?.getAttribute('src')).toBe(PNG_V2_P1)
  })
})
