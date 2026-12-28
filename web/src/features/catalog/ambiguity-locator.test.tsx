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
import type { SourcePagePreviewAsset } from '../revisions/index.ts'
import { CatalogWorkspace } from './CatalogWorkspace.tsx'
import {
  resolveFindOrganizeTarget,
  resolveFindRecordInspectTarget,
  type FindResultItemWithServerLocators,
} from './multi-image-locator.ts'
import type { CatalogWorkspaceHandle, CatalogWorkspacePort } from './types.ts'

afterEach(() => {
  cleanup()
})

// Three distinct 1x1 synthetic PNG payloads (P1 = red/black, P2 = green, P3 = blue)
const SYNTHETIC_PNG_P1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SYNTHETIC_PNG_P2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const SYNTHETIC_PNG_P3 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const SYNTHETIC_PNG_BETA =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

const IDS = {
  srcOther: '10000000-0000-4000-8000-000000003100',
  localOther: '10000000-0000-4000-8000-000000003101',
  fileOther: '10000000-0000-4000-8000-000000003102',

  srcThreePage: '10000000-0000-4000-8000-000000003200',
  localP1: '10000000-0000-4000-8000-000000003201',
  fileP1: '10000000-0000-4000-8000-000000003202',
  localP2: '10000000-0000-4000-8000-000000003203',
  fileP2: '10000000-0000-4000-8000-000000003204',
  localP3: '10000000-0000-4000-8000-000000003205',
  fileP3: '10000000-0000-4000-8000-000000003206',

  recThreePage: '20000000-0000-4000-8000-000000003300',
  revThreePage: '90000000-0000-4000-8000-000000003300',
  runThreePage: '20000000-0000-4000-8000-000000003301',

  betaSrc: '10000000-0000-4000-8000-000000003900',
  betaLocal: '10000000-0000-4000-8000-000000003901',
  betaFile: '10000000-0000-4000-8000-000000003902',
  betaRec: '20000000-0000-4000-8000-000000003950',
  betaRev: '90000000-0000-4000-8000-000000003950',
  betaRun: '20000000-0000-4000-8000-000000003951',
} as const

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeThreePageSource(): SourceDetail {
  return {
    sourceId: IDS.srcThreePage,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-22T09:00:00.000Z',
    note: null,
    files: [
      { localFileId: IDS.localP1, fileId: IDS.fileP1, state: 'verified' },
      { localFileId: IDS.localP2, fileId: IDS.fileP2, state: 'verified' },
      { localFileId: IDS.localP3, fileId: IDS.fileP3, state: 'verified' },
    ],
    source: {
      kind: 'managed',
      files: [
        { localFileId: IDS.localP1, name: 'same.png', mediaType: 'image/png', bytes: 1100, sha256: '1'.repeat(64) },
        { localFileId: IDS.localP2, name: 'other.png', mediaType: 'image/png', bytes: 1200, sha256: '2'.repeat(64) },
        { localFileId: IDS.localP3, name: 'same.png', mediaType: 'image/png', bytes: 1300, sha256: '3'.repeat(64) },
      ],
    },
  }
}

function makeThreePageAssets(): readonly SourcePagePreviewAsset[] {
  return [
    { sourceId: IDS.srcThreePage, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_P1, rawWidth: 800, rawHeight: 600, orientation: 1 },
    { sourceId: IDS.srcThreePage, version: 1, page: 2, imageUrl: SYNTHETIC_PNG_P2, rawWidth: 700, rawHeight: 500, orientation: 1 },
    { sourceId: IDS.srcThreePage, version: 1, page: 3, imageUrl: SYNTHETIC_PNG_P3, rawWidth: 600, rawHeight: 400, orientation: 6 },
  ]
}

function makeOtherSource(): SourceDetail {
  return {
    sourceId: IDS.srcOther,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-21T08:00:00.000Z',
    note: null,
    files: [{ localFileId: IDS.localOther, fileId: IDS.fileOther, state: 'verified' }],
    source: {
      kind: 'managed',
      files: [
        { localFileId: IDS.localOther, name: 'unrelated.png', mediaType: 'image/png', bytes: 900, sha256: '9'.repeat(64) },
      ],
    },
  }
}

function makeBetaSource(): SourceDetail {
  return {
    sourceId: IDS.betaSrc,
    version: 1,
    parentVersion: null,
    createdAt: '2026-12-23T08:00:00.000Z',
    note: null,
    files: [{ localFileId: IDS.betaLocal, fileId: IDS.betaFile, state: 'verified' }],
    source: {
      kind: 'managed',
      files: [
        { localFileId: IDS.betaLocal, name: 'beta-only.png', mediaType: 'image/png', bytes: 800, sha256: 'b'.repeat(64) },
      ],
    },
  }
}

const REF_P1: SourceRef = { sourceId: IDS.srcThreePage, version: 1, locator: { kind: 'page', page: 1 } }
const REF_P2: SourceRef = { sourceId: IDS.srcThreePage, version: 1, locator: { kind: 'page', page: 2 } }
const REF_P3: SourceRef = { sourceId: IDS.srcThreePage, version: 1, locator: { kind: 'page', page: 3 } }
const REF_WHOLE: SourceRef = { sourceId: IDS.srcThreePage, version: 1 }

function makeThreePageRecord(sourceRefs: readonly SourceRef[] = [REF_P1, REF_P2, REF_P3]): RecordDetail {
  return {
    recordId: IDS.recThreePage,
    version: 1,
    revisionId: IDS.revThreePage,
    runId: IDS.runThreePage,
    kind: 'experiment',
    body: 'E-3300 同源三页同名原件测试记录',
    sections: {},
    occurred: { precision: 'day', localDate: '2026-12-22' },
    execution: 'ended',
    filing: 'archived',
    sourceRefs: [...sourceRefs],
    relatedIds: [],
    createdAt: '2026-12-22T09:00:00.000Z',
    modifiedAt: '2026-12-22T09:00:00.000Z',
    events: [],
    mergedInto: null,
    mergedIds: [],
  }
}

function makeBetaRecord(): RecordDetail {
  return {
    recordId: IDS.betaRec,
    version: 1,
    revisionId: IDS.betaRev,
    runId: IDS.betaRun,
    kind: 'experiment',
    body: 'B-950 乙账号独立记录',
    sections: {},
    occurred: { precision: 'day', localDate: '2026-12-23' },
    execution: 'ended',
    filing: 'archived',
    sourceRefs: [{ sourceId: IDS.betaSrc, version: 1, locator: { kind: 'page', page: 1 } }],
    relatedIds: [],
    createdAt: '2026-12-23T09:00:00.000Z',
    modifiedAt: '2026-12-23T09:00:00.000Z',
    events: [],
    mergedInto: null,
    mergedIds: [],
  }
}

function makeBasePort(overrides: Partial<CatalogWorkspacePort>): CatalogWorkspacePort {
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

describe('A06 G08 3-page same-name ambiguity & locating ([same.png, other.png, same.png])', () => {
  test('[AMBIG-UNIT-1] Pure helpers: ambiguous match on pages 1 & 3 never defaults to page 1 or unrelated page 2; unique match on page 3 jumps directly to page 3', () => {
    const srcOther = makeOtherSource()
    const src3 = makeThreePageSource()
    const pinnedMap = new Map<string, SourceDetail>([
      [`${IDS.srcOther}@1`, srcOther],
      [`${IDS.srcThreePage}@1`, src3],
    ])

    // --- Record hits: ambiguous 1 & 3 (3 representations) ---
    const recAmbigAll3 = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P1, REF_P2, REF_P3],
      },
      pinnedMap,
    )
    expect(recAmbigAll3.status).toBe('ambiguous')
    if (recAmbigAll3.status === 'ambiguous') {
      expect(recAmbigAll3.reason).toBe('duplicate_filename')
      expect(recAmbigAll3.candidates).toEqual([REF_P1, REF_P3])
    }

    const recAmbigServerMulti = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P1, REF_P2, REF_P3],
        matchedSourceRefs: [REF_P1, REF_P3],
      } as FindResultItemWithServerLocators,
      pinnedMap,
    )
    expect(recAmbigServerMulti.status).toBe('ambiguous')
    if (recAmbigServerMulti.status === 'ambiguous') {
      expect(recAmbigServerMulti.reason).toBe('multiple_server_matches')
      expect(recAmbigServerMulti.candidates).toEqual([REF_P1, REF_P3])
    }

    const recAmbigWhole = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_WHOLE],
      },
      pinnedMap,
    )
    expect(recAmbigWhole.status).toBe('ambiguous')
    if (recAmbigWhole.status === 'ambiguous') {
      expect(recAmbigWhole.reason).toBe('duplicate_filename')
      expect(recAmbigWhole.candidates).toEqual([REF_P1, REF_P3])
    }

    // --- Record hits: unique page 3 only ---
    const recP3Matched = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P1, REF_P2, REF_P3],
        matchedSourceRef: REF_P3,
      } as FindResultItemWithServerLocators,
      pinnedMap,
    )
    expect(recP3Matched).toEqual({
      status: 'resolved',
      ref: REF_P3,
      source: 'server_exact',
      notice: null,
    })

    const recP3Narrowed = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P3],
      },
      pinnedMap,
    )
    expect(recP3Narrowed).toEqual({
      status: 'resolved',
      ref: REF_P3,
      source: 'server_exact',
      notice: null,
    })

    // Record referencing only [page 2 other.png, page 3 same.png] -> unique page 3
    const recP2P3Only = resolveFindRecordInspectTarget(
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        label: 'E-3300',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P2, REF_P3],
      },
      pinnedMap,
    )
    expect(recP2P3Only).toEqual({
      status: 'resolved',
      ref: REF_P3,
      source: 'unique_filename_match',
      notice: null,
    })

    // --- unfiled_source hits: ambiguous 1 & 3 vs unique page 3 ---
    const unfiledAmbigWhole = resolveFindOrganizeTarget(
      {
        kind: 'unfiled_source',
        id: IDS.srcThreePage,
        label: 'same.png',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_WHOLE],
      },
      [srcOther, src3],
    )
    expect(unfiledAmbigWhole.status).toBe('ambiguous')
    if (unfiledAmbigWhole.status === 'ambiguous') {
      expect(unfiledAmbigWhole.sourceKey).toBe(`${IDS.srcThreePage}@1`)
      expect(unfiledAmbigWhole.activePage).toBeNull()
      expect(unfiledAmbigWhole.inspectRef).toBeNull()
    }

    const unfiledAmbigMulti = resolveFindOrganizeTarget(
      {
        kind: 'unfiled_source',
        id: IDS.srcThreePage,
        label: 'same.png',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P1, REF_P3],
      },
      [srcOther, src3],
    )
    expect(unfiledAmbigMulti.status).toBe('ambiguous')
    if (unfiledAmbigMulti.status === 'ambiguous') {
      expect(unfiledAmbigMulti.sourceKey).toBe(`${IDS.srcThreePage}@1`)
      expect(unfiledAmbigMulti.activePage).toBeNull()
      expect(unfiledAmbigMulti.inspectRef).toBeNull()
    }

    const unfiledP3Only = resolveFindOrganizeTarget(
      {
        kind: 'unfiled_source',
        id: IDS.srcThreePage,
        label: 'same.png',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P3],
      },
      [srcOther, src3],
    )
    expect(unfiledP3Only.status).toBe('resolved')
    if (unfiledP3Only.status === 'resolved') {
      expect(unfiledP3Only.sourceKey).toBe(`${IDS.srcThreePage}@1`)
      expect(unfiledP3Only.activePage).toBe(3)
      expect(unfiledP3Only.inspectRef).toEqual(REF_P3)
    }
  })

  test('[AMBIG-REC-1] record hit matching pages 1 & 3 (no unique locator): never defaults to page 1 or unrelated page 2, surfaces safe notice, and allows explicit manual page-3 inspect', async () => {
    const user = userEvent.setup()
    const src3 = makeThreePageSource()
    const rec = makeThreePageRecord([REF_P1, REF_P2, REF_P3])

    const variants: readonly { readonly name: string, readonly item: FindResultItemWithServerLocators }[] = [
      {
        name: 'unnarrowed-3-refs',
        item: {
          kind: 'experiment',
          id: IDS.recThreePage,
          code: 'E-3300',
          label: 'E-3300 同源三页同名原件测试记录',
          filename: 'same.png',
          matchKind: 'filename',
          sourceRefs: [REF_P1, REF_P2, REF_P3],
        },
      },
      {
        name: 'server-matchedSourceRefs-1-and-3',
        item: {
          kind: 'experiment',
          id: IDS.recThreePage,
          code: 'E-3300',
          label: 'E-3300 同源三页同名原件测试记录',
          filename: 'same.png',
          matchKind: 'filename',
          sourceRefs: [REF_P1, REF_P2, REF_P3],
          matchedSourceRefs: [REF_P1, REF_P3],
        },
      },
    ]

    for (const variant of variants) {
      const inspected: SourceRef[] = []
      const port = makeBasePort({
        listRecords: async () => ({ items: [rec], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
        readRecord: async () => structuredClone(rec),
        listRecordRevisions: async () => [],
        listSources: async () => [src3],
        listSourceVersions: async () => [src3],
        readSourceVersion: async () => src3,
        search: async () => ({
          items: [variant.item],
          nextCursor: null,
          distinctRunCount: 1,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: () => makeThreePageAssets(),
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey={`ambig-rec-1-${variant.name}`}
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
        await handleRef.current?.runSearch('same.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.recThreePage}"]`) as HTMLElement
      await user.click(within(hitCard).getByRole('button', { name: /查看原件/ }))

      await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(IDS.recThreePage))
      expect(handleRef.current?.getState().detailSubTab).toBe('evidence')

      // MUST NOT default to page 1 (REF_P1) or jump to unrelated page 2 (REF_P2)!
      expect(inspected).toHaveLength(0)
      const notice = screen.getByTestId('detail-locator-notice')
      expect(notice.textContent).toMatch(/未按文件名自动猜测|未自动猜测/)

      // All 3 evidence cards render neutrally with distinct page images; manual click on card 3 inspects page 3 & clears notice
      const cards = document.querySelectorAll('[data-evidence-card]')
      expect(cards).toHaveLength(3)
      expect(cards[0]?.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P1)
      expect(cards[1]?.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P2)
      expect(cards[2]?.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P3)

      await user.click(within(cards[2] as HTMLElement).getByRole('button', { name: '核验原件' }))
      expect(inspected).toEqual([REF_P3])
      expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
      cleanup()
    }
  })

  test('[AMBIG-REC-2] record hit matching ONLY page 3 (same.png p3): jumps directly to page 3 (never page 1 or page 2)', async () => {
    const user = userEvent.setup()
    const src3 = makeThreePageSource()

    const cases: readonly {
      readonly key: string
      readonly recRefs: readonly SourceRef[]
      readonly item: FindResultItemWithServerLocators
    }[] = [
      {
        key: 'server-matchedSourceRef-p3',
        recRefs: [REF_P1, REF_P2, REF_P3],
        item: {
          kind: 'experiment',
          id: IDS.recThreePage,
          code: 'E-3300',
          label: 'E-3300 同源三页同名原件测试记录',
          filename: 'same.png',
          matchKind: 'filename',
          sourceRefs: [REF_P1, REF_P2, REF_P3],
          matchedSourceRef: REF_P3,
        },
      },
      {
        key: 'server-narrowed-sourceRefs-p3',
        recRefs: [REF_P1, REF_P2, REF_P3],
        item: {
          kind: 'experiment',
          id: IDS.recThreePage,
          code: 'E-3300',
          label: 'E-3300 同源三页同名原件测试记录',
          filename: 'same.png',
          matchKind: 'filename',
          sourceRefs: [REF_P3],
        },
      },
      {
        key: 'record-only-p2-other-and-p3-same',
        recRefs: [REF_P2, REF_P3],
        item: {
          kind: 'experiment',
          id: IDS.recThreePage,
          code: 'E-3300',
          label: 'E-3300 仅引用第2与第3页记录',
          filename: 'same.png',
          matchKind: 'filename',
          sourceRefs: [REF_P2, REF_P3],
        },
      },
    ]

    for (const c of cases) {
      const rec = makeThreePageRecord(c.recRefs)
      const inspected: SourceRef[] = []
      const port = makeBasePort({
        listRecords: async () => ({ items: [rec], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
        readRecord: async () => structuredClone(rec),
        listRecordRevisions: async () => [],
        listSources: async () => [src3],
        listSourceVersions: async () => [src3],
        readSourceVersion: async () => src3,
        search: async () => ({
          items: [c.item],
          nextCursor: null,
          distinctRunCount: 1,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: () => makeThreePageAssets(),
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey={`ambig-rec-2-${c.key}`}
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
        await handleRef.current?.runSearch('same.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.recThreePage}"]`) as HTMLElement
      await user.click(within(hitCard).getByRole('button', { name: /查看原件/ }))

      await waitFor(() => expect(inspected).toHaveLength(1))
      expect(inspected[0]).toEqual(REF_P3)
      expect(handleRef.current?.getState().detailSubTab).toBe('evidence')
      expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
      cleanup()
    }
  })

  test('[AMBIG-UNFILED-1A] unfiled_source hit matching pages 1 & 3 (no unique locator): selects exact srcThreePage@1 (not unrelated srcOther), blocks guessed onInspectSourceRef, and shows safe notice', async () => {
    const user = userEvent.setup()
    const srcOther = makeOtherSource()
    const src3 = makeThreePageSource()

    const items: readonly { readonly name: string, readonly item: FindResultItemWithServerLocators }[] = [
      {
        name: 'whole-source-dup-filename',
        item: {
          kind: 'unfiled_source',
          id: IDS.srcThreePage,
          label: 'same.png',
          filename: 'same.png',
          matchKind: 'filename',
          availability: 'untranscribed_image',
          unTranscribed: true,
          sourceRefs: [REF_WHOLE],
        },
      },
      {
        name: 'multi-refs-1-and-3',
        item: {
          kind: 'unfiled_source',
          id: IDS.srcThreePage,
          label: 'same.png',
          filename: 'same.png',
          matchKind: 'filename',
          availability: 'untranscribed_image',
          unTranscribed: true,
          sourceRefs: [REF_P1, REF_P3],
        },
      },
    ]

    for (const entry of items) {
      const inspected: SourceRef[] = []
      const port = makeBasePort({
        listSources: async () => [srcOther, src3],
        search: async () => ({
          items: [entry.item],
          nextCursor: null,
          distinctRunCount: 0,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: (sid, ver) =>
          sid === IDS.srcThreePage && ver === 1 ? makeThreePageAssets() : [],
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey={`ambig-unfiled-1a-${entry.name}`}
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
        await handleRef.current?.runSearch('same.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`) as HTMLElement
      await user.click(within(hitCard).getByRole('button', { name: /查看原图|查看原件/ }))

      expect(handleRef.current?.getState().activeTab).toBe('organize')
      expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(
        `${IDS.srcThreePage}@1`,
      )
      expect(inspected).toHaveLength(0)
      expect(screen.getByTestId('organize-locator-notice').textContent).toMatch(/未按文件名自动猜测|未自动猜测/)
      cleanup()
    }
  })

  test('[AMBIG-UNFILED-1B] Expected: unfiled_source ambiguous pages 1 & 3 jump to Organize MUST NOT default visual preview <img> to page 1 (SYNTHETIC_PNG_P1) or unrelated page 2 (SYNTHETIC_PNG_P2)', async () => {
    const user = userEvent.setup()
    const srcOther = makeOtherSource()
    const src3 = makeThreePageSource()

    const port = makeBasePort({
      listSources: async () => [srcOther, src3],
      search: async () => ({
        items: [
          {
            kind: 'unfiled_source',
            id: IDS.srcThreePage,
            label: 'same.png',
            filename: 'same.png',
            matchKind: 'filename',
            availability: 'untranscribed_image',
            unTranscribed: true,
            sourceRefs: [REF_P1, REF_P3],
          },
        ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: (sid, ver) =>
        sid === IDS.srcThreePage && ver === 1 ? makeThreePageAssets() : [],
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="ambig-unfiled-1b-preview"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.srcOther))
    await act(async () => {
      await handleRef.current?.runSearch('same.png', 'smart')
    })

    const hitCard = document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`) as HTMLElement
    await user.click(within(hitCard).getByRole('button', { name: /查看原图|查看原件/ }))

    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    const previewSrc = orgPanel.querySelector('img')?.getAttribute('src') ?? null
    // EXPECTED: Ambiguous 1 & 3 MUST NOT default rendered preview image to page 1 (first image) or unrelated page 2!
    expect(previewSrc).not.toBe(SYNTHETIC_PNG_P1)
    expect(previewSrc).not.toBe(SYNTHETIC_PNG_P2)

    // Once user explicitly picks page 3, preview MUST switch cleanly to SYNTHETIC_PNG_P3!
    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P3)
  })

  test('[AMBIG-UNFILED-2] unfiled_source hit matching ONLY page 3 (same.png p3): jumps directly to srcThreePage@1 page 3 preview (SYNTHETIC_PNG_P3) and emits REF_P3 once', async () => {
    const user = userEvent.setup()
    const srcOther = makeOtherSource()
    const src3 = makeThreePageSource()

    const cases: readonly { readonly key: string, readonly item: FindResultItemWithServerLocators }[] = [
      {
        key: 'narrowed-sourceRefs-p3',
        item: {
          kind: 'unfiled_source',
          id: IDS.srcThreePage,
          label: 'same.png',
          filename: 'same.png',
          matchKind: 'filename',
          availability: 'untranscribed_image',
          unTranscribed: true,
          sourceRefs: [REF_P3],
        },
      },
      {
        key: 'matchedSourceRef-p3',
        item: {
          kind: 'unfiled_source',
          id: IDS.srcThreePage,
          label: 'same.png',
          filename: 'same.png',
          matchKind: 'filename',
          availability: 'untranscribed_image',
          unTranscribed: true,
          sourceRefs: [REF_P1, REF_P2, REF_P3],
          matchedSourceRef: REF_P3,
        },
      },
    ]

    for (const c of cases) {
      const inspected: SourceRef[] = []
      const port = makeBasePort({
        listSources: async () => [srcOther, src3],
        search: async () => ({
          items: [c.item],
          nextCursor: null,
          distinctRunCount: 0,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        getPagePreviewAssets: (sid, ver) =>
          sid === IDS.srcThreePage && ver === 1 ? makeThreePageAssets() : [],
      })

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey={`ambig-unfiled-2-${c.key}`}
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
        await handleRef.current?.runSearch('same.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`) as HTMLElement
      await user.click(within(hitCard).getByRole('button', { name: /查看原图|查看原件/ }))

      expect(handleRef.current?.getState().activeTab).toBe('organize')
      expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(
        `${IDS.srcThreePage}@1`,
      )
      expect(inspected).toEqual([REF_P3])

      const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
      const img = orgPanel.querySelector('img')
      expect(img?.getAttribute('src')).toBe(SYNTHETIC_PNG_P3)
      expect(img?.getAttribute('alt')).toContain('第 3/3 页 · same.png')
      expect(screen.getByTestId('organize-locator-notice').textContent).toContain('第 3 页 · same.png')
      cleanup()
    }
  })

  test('[AMBIG-SOURCE-LOCATE] Direct source locating in record Detail (A12) and unfiled_source Organize distinguishes page 1 same.png, page 2 other.png, and page 3 same.png cleanly', async () => {
    const user = userEvent.setup()
    const src3 = makeThreePageSource()
    const rec = makeThreePageRecord([REF_P1, REF_P2, REF_P3])
    const inspected: SourceRef[] = []

    const port = makeBasePort({
      listRecords: async () => ({ items: [rec], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
      readRecord: async () => structuredClone(rec),
      listRecordRevisions: async () => [],
      listSources: async () => [src3],
      listSourceVersions: async () => [src3],
      readSourceVersion: async () => src3,
      getPagePreviewAssets: () => makeThreePageAssets(),
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="ambig-source-locate"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={(ref) => inspected.push(ref)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))

    // (1) Record Detail: click 3rd "查看原文" -> locates page 3 same.png (EXIF 6, SYNTHETIC_PNG_P3)
    await act(async () => {
      await handleRef.current?.openRecord(IDS.recThreePage, 'detail')
    })
    const detailPanel = screen.getByTestId('record-detail-view')
    const inspectBtns = within(detailPanel).getAllByRole('button', { name: /查看原文/ })
    expect(inspectBtns).toHaveLength(3)
    await user.click(inspectBtns[2]!)
    await waitFor(() => expect(inspected).toEqual([REF_P3]))
    const cards = document.querySelectorAll('[data-evidence-card]')
    expect(cards[2]?.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P3)
    expect(cards[2]?.querySelector('img')?.style.transform).toContain('rotate(90deg)')

    // (2) Organize (unfiled_source): switch between page 3, page 2, and page 1 while keeping Split draft intact
    await user.click(screen.getByTestId('catalog-tab-organize'))
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    const partBody = orgPanel.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
    fireEvent.change(partBody, { target: { value: '三页同源拆分草稿' } })

    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P3)
    expect(partBody.value).toBe('三页同源拆分草稿')

    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 2 页 · other\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P2)
    expect(partBody.value).toBe('三页同源拆分草稿')

    await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 1 页 · same\.png/ }))
    expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(SYNTHETIC_PNG_P1)
    expect(partBody.value).toBe('三页同源拆分草稿')
  })

  test('[AMBIG-ACCOUNT-1] Account switch (Alpha -> Beta) discards late in-flight Alpha search, record read, and unfiled_source readSourceVersion (even when AbortSignal is ignored)', async () => {
    const user = userEvent.setup()
    const srcAlphaOther = makeOtherSource()
    const srcAlpha3 = makeThreePageSource()
    const recAlpha = makeThreePageRecord([REF_P1, REF_P2, REF_P3])
    const srcBeta = makeBetaSource()
    const recBeta = makeBetaRecord()

    const slowSearch = makeDeferred<Awaited<ReturnType<CatalogWorkspacePort['search']>>>()
    const slowReadRecord = makeDeferred<RecordDetail>()
    const slowReadSourceVersion = makeDeferred<SourceDetail | null>()

    const alphaItems: readonly FindResultItem[] = [
      {
        kind: 'experiment',
        id: IDS.recThreePage,
        code: 'E-3300',
        label: 'E-3300 甲账号三页记录',
        filename: 'same.png',
        matchKind: 'filename',
        sourceRefs: [REF_P1, REF_P2, REF_P3],
      },
      {
        kind: 'unfiled_source',
        id: IDS.srcThreePage,
        label: 'same.png',
        filename: 'same.png',
        matchKind: 'filename',
        availability: 'untranscribed_image',
        unTranscribed: true,
        sourceRefs: [REF_P3],
      },
    ]

    const alphaPort = makeBasePort({
      listRecords: async () => ({ items: [recAlpha], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
      listSources: async () => [srcAlphaOther], // omits srcAlpha3 so unfiled_source triggers readSourceVersion
      readRecord: vi.fn(() => slowReadRecord.promise), // ignores AbortSignal
      readSourceVersion: vi.fn(() => slowReadSourceVersion.promise), // ignores AbortSignal
      search: vi.fn((req) => {
        if (req.mode === 'literal') {
          return slowSearch.promise // ignores AbortSignal
        }
        return Promise.resolve({
          items: alphaItems,
          nextCursor: null,
          distinctRunCount: 1,
          asOf: '2026-12-23T00:00:00.000Z',
        })
      }),
      getPagePreviewAssets: () => makeThreePageAssets(),
    })

    const betaPort = makeBasePort({
      listRecords: async () => ({ items: [recBeta], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
      listSources: async () => [srcBeta],
      readRecord: async () => structuredClone(recBeta),
      listRecordRevisions: async () => [],
      search: async () => ({
        items: [],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: () => [
        { sourceId: IDS.betaSrc, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_BETA, rawWidth: 500, rawHeight: 500, orientation: 1 },
      ],
    })

    const betaInspectCalls: SourceRef[] = []
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="acct-alpha-1"
          port={alphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    await act(async () => {
      await handleRef.current?.runSearch('same.png', 'smart')
    })

    // Fire 3 in-flight Alpha requests: (1) unfiled_source readSourceVersion, (2) record readRecord, (3) slow search
    const unfiledCard = document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`) as HTMLElement
    await user.click(within(unfiledCard).getByRole('button', { name: /查看原图|查看原件/ }))
    await user.click(screen.getByTestId('catalog-tab-find'))
    const recCard = document.querySelector(`[data-result-id="${IDS.recThreePage}"]`) as HTMLElement
    await user.click(within(recCard).getByRole('button', { name: /查看原件/ }))
    act(() => {
      void handleRef.current?.runSearch('same.png', 'literal')
    })

    // Switch immediately to Account Beta BEFORE Alpha's 3 requests finish
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="acct-beta-1"
          port={betaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={(ref) => betaInspectCalls.push(ref)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.betaSrc))

    // Now resolve ALL 3 stale Alpha requests (even though AbortSignal was ignored!)
    await act(async () => {
      slowSearch.resolve({
        items: alphaItems,
        nextCursor: null,
        distinctRunCount: 1,
        asOf: '2026-12-23T00:00:00.000Z',
      })
      slowReadRecord.resolve(structuredClone(recAlpha))
      slowReadSourceVersion.resolve(srcAlpha3)
      await Promise.resolve()
      await Promise.resolve()
    })

    // Beta MUST show zero Alpha results, zero Alpha notices, zero Alpha previews, zero Beta inspect callbacks!
    expect(document.querySelector(`[data-result-id="${IDS.recThreePage}"]`)).toBeNull()
    expect(document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`)).toBeNull()
    expect(document.body.textContent).not.toContain('E-3300 甲账号三页记录')
    expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
    expect(betaInspectCalls).toHaveLength(0)

    await user.click(screen.getByTestId('catalog-tab-organize'))
    const betaSelect = screen.getByTestId('organize-source-select') as HTMLSelectElement
    expect(betaSelect.value).toBe(`${IDS.betaSrc}@1`)
    expect(document.querySelector('[id$="-panel-organize"] img')?.getAttribute('src')).toBe(
      SYNTHETIC_PNG_BETA,
    )
  })

  test('[AMBIG-ACCOUNT-2] Account switch (Alpha -> Beta -> Alpha) immediately clears already-displayed Alpha ambiguous results/notices and invalidates old Alpha handle', async () => {
    const user = userEvent.setup()
    const srcAlpha3 = makeThreePageSource()
    const recAlpha = makeThreePageRecord([REF_P1, REF_P2, REF_P3])
    const srcBeta = makeBetaSource()
    const recBeta = makeBetaRecord()

    const alphaPort = makeBasePort({
      listRecords: async () => ({ items: [recAlpha], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
      listSources: async () => [srcAlpha3],
      readRecord: async () => structuredClone(recAlpha),
      listRecordRevisions: async () => [],
      listSourceVersions: async () => [srcAlpha3],
      readSourceVersion: async () => srcAlpha3,
      search: async (req) => ({
        items:
          req.query.trim() === 'same.png'
            ? [
                {
                  kind: 'experiment',
                  id: IDS.recThreePage,
                  code: 'E-3300',
                  label: 'E-3300 甲账号同名记录',
                  filename: 'same.png',
                  matchKind: 'filename',
                  sourceRefs: [REF_P1, REF_P2, REF_P3],
                },
                {
                  kind: 'unfiled_source',
                  id: IDS.srcThreePage,
                  label: 'same.png',
                  filename: 'same.png',
                  matchKind: 'filename',
                  availability: 'untranscribed_image',
                  unTranscribed: true,
                  sourceRefs: [REF_P1, REF_P3],
                },
              ]
            : [],
        nextCursor: null,
        distinctRunCount: req.query.trim() === 'same.png' ? 1 : 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: () => makeThreePageAssets(),
    })

    const betaPort = makeBasePort({
      listRecords: async () => ({ items: [recBeta], nextCursor: null, distinctRunCount: 1, asOf: '2026-12-23T00:00:00.000Z' }),
      listSources: async () => [srcBeta],
      readRecord: async () => structuredClone(recBeta),
      listRecordRevisions: async () => [],
      search: async () => ({
        items: [],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T00:00:00.000Z',
      }),
      getPagePreviewAssets: () => [
        { sourceId: IDS.betaSrc, version: 1, page: 1, imageUrl: SYNTHETIC_PNG_BETA, rawWidth: 500, rawHeight: 500, orientation: 1 },
      ],
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="acct-alpha-2"
          port={alphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    const oldAlphaHandle = handleRef.current!
    await act(async () => {
      await oldAlphaHandle.runSearch('same.png', 'smart')
    })

    // Display BOTH Alpha ambiguous notices (Organize + Detail)
    await user.click(
      within(document.querySelector(`[data-result-id="${IDS.srcThreePage}"]`) as HTMLElement).getByRole('button', {
        name: /查看原图|查看原件/,
      }),
    )
    expect(screen.getByTestId('organize-locator-notice').textContent).toContain('未自动猜测')

    await user.click(screen.getByTestId('catalog-tab-find'))
    await user.click(
      within(document.querySelector(`[data-result-id="${IDS.recThreePage}"]`) as HTMLElement).getByRole('button', {
        name: /查看原件/,
      }),
    )
    await waitFor(() => expect(screen.getByTestId('detail-locator-notice').textContent).toContain('same.png'))

    // Switch Alpha -> Beta: ALL old Alpha results & notices disappear immediately!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="acct-beta-2"
          port={betaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
    expect(document.body.textContent).not.toContain('E-3300 甲账号同名记录')
    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(IDS.betaSrc))

    // Switch Beta -> Alpha (new generation): oldAlphaHandle is permanently dead and old notices stay cleared!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="acct-alpha-2"
          port={alphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    await act(async () => {
      await oldAlphaHandle.runSearch('same.png', 'smart')
      oldAlphaHandle.openTab('organize')
    })
    expect(handleRef.current?.getState().activeTab).toBe('find')
    expect(handleRef.current?.getState().searchResultCount).toBe(0)
    expect(screen.queryByTestId('detail-locator-notice')).toBeNull()
    expect(screen.queryByTestId('organize-locator-notice')).toBeNull()
  })
})
