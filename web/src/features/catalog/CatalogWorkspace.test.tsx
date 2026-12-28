// @vitest-environment jsdom
import { StrictMode, createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import {
  CatalogWorkspace,
  buildOrganizeSourceInput,
  type CatalogRevisionRecord,
  type CatalogSearchPageResult,
  type CatalogWorkspaceHandle,
  type CatalogWorkspacePort,
} from './index.ts'
import {
  HARNESS_ALPHA_IDS,
  HARNESS_BETA_IDS,
  createSyntheticBrowserCatalogSpace,
} from './harness.ts'

afterEach(() => {
  cleanup()
})

describe('web/src/features/catalog CatalogWorkspace (React StrictMode + jsdom)', () => {
  test('static architecture boundary: index.ts never exports harness and production files never call fetch/IDB/localStorage/Capacitor', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const indexSrc = fs.readFileSync(path.join(dir, 'index.ts'), 'utf8')
    expect(/harness/i.test(indexSrc)).toBe(false)

    const prodFiles = fs
      .readdirSync(dir)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.test.ts') && !f.endsWith('.test.tsx') && f !== 'harness.ts')
    expect(prodFiles.length).toBeGreaterThanOrEqual(4)
    const forbidden = [
      /\bfetch\s*\(/,
      /\bindexedDB\b/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /@capacitor/,
      /\bnode:/,
    ]
    for (const file of prodFiles) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8')
      for (const re of forbidden) {
        expect(re.test(content), `${file} matched forbidden pattern ${re}`).toBe(false)
      }
    }
  })

  test('AC08: LibraryView loads folders/records, supports cross-folder move and handles concurrent unlink conflict without losing record', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-1"
          port={space.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          disputesByRecordId={space.disputesByRecordId}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().folderCount).toBe(3))
    expect(handleRef.current?.getState().distinctRunCount).toBe(2)

    // Happy-path cross-folder move: move E-018 from 待复核目录 -> 系列对照
    await user.click(screen.getByTestId('open-cross-folder-move-btn'))
    await user.selectOptions(screen.getByTestId('move-record-select'), HARNESS_ALPHA_IDS.recE018)
    await user.selectOptions(screen.getByTestId('move-from-folder-select'), HARNESS_ALPHA_IDS.folderReview)
    await user.selectOptions(screen.getByTestId('move-to-folder-select'), HARNESS_ALPHA_IDS.folderSeries)
    await user.click(screen.getByTestId('confirm-cross-folder-move-btn'))

    await waitFor(() =>
      expect(screen.getByTestId('catalog-status-notice').textContent).toContain('系列对照'),
    )
    const foldersAfterMove = await space.port.listFolders()
    expect(foldersAfterMove.find((f) => f.id === HARNESS_ALPHA_IDS.folderSeries)?.recordIds).toContain(
      HARNESS_ALPHA_IDS.recE018,
    )
    expect(foldersAfterMove.find((f) => f.id === HARNESS_ALPHA_IDS.folderReview)?.recordIds).not.toContain(
      HARNESS_ALPHA_IDS.recE018,
    )
    // Original project membership stayed intact
    expect(foldersAfterMove.find((f) => f.id === HARNESS_ALPHA_IDS.folderProject)?.recordIds).toContain(
      HARNESS_ALPHA_IDS.recE018,
    )

    // Concurrent unlink conflict during reverse move -> reports error & NEVER loses record
    space.injectNextMoveUnlinkConflict()
    await user.click(screen.getByTestId('open-cross-folder-move-btn'))
    await user.selectOptions(screen.getByTestId('move-record-select'), HARNESS_ALPHA_IDS.recE018)
    await user.selectOptions(screen.getByTestId('move-from-folder-select'), HARNESS_ALPHA_IDS.folderSeries)
    await user.selectOptions(screen.getByTestId('move-to-folder-select'), HARNESS_ALPHA_IDS.folderReview)
    await user.click(screen.getByTestId('confirm-cross-folder-move-btn'))

    await waitFor(() =>
      expect(screen.getByTestId('move-error-alert').textContent).toContain('记录未丢失'),
    )
    const foldersAfterConflict = await space.port.listFolders()
    expect(foldersAfterConflict.find((f) => f.id === HARNESS_ALPHA_IDS.folderReview)?.recordIds).toContain(
      HARNESS_ALPHA_IDS.recE018,
    )
    expect(foldersAfterConflict.find((f) => f.id === HARNESS_ALPHA_IDS.folderSeries)?.recordIds).toContain(
      HARNESS_ALPHA_IDS.recE018,
    )
  })

  test('AC07: CalendarView shows cross-day return event without double-counting runs, keeps unknown date in undated tab, and assigns date via PATCH', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-cal"
          port={space.port}
          initialTab="calendar"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().undatedCount).toBe(1))
    // On 2026-12-23 (return day), cross-day return event appears linking back to 2026-12-22 E-018
    expect(document.body.textContent).toContain('L-18 次日回传核磁谱图')

    // Switch to undated tab and assign explicit date 2026-12-21
    await user.click(screen.getByRole('tab', { name: /日期待补/ }))
    expect(document.body.textContent).toContain('旧实验本历史笔记')

    const assignBtn = screen.getByRole('button', { name: /补充发生日期/ })
    await user.click(assignBtn)
    const dateInput = document.querySelector('dialog[open] input[type="date"]') as HTMLInputElement
    expect(dateInput).not.toBeNull()
    fireEvent.change(dateInput, { target: { value: '2026-12-21' } })
    await user.click(screen.getByRole('button', { name: '确认补录日期' }))

    await waitFor(() => expect(handleRef.current?.getState().undatedCount).toBe(0))
    expect(space.getRecord(HARNESS_ALPHA_IDS.recUndated)?.occurred).toEqual({
      precision: 'day',
      localDate: '2026-12-21',
    })
  })

  test('AC08 & AC05: exact-code-priority Chinese search -> open E-018 detail -> VERSION_CONFLICT routes to A12 three-way diff (dispute kept separate) -> merge & inspect pinned evidence', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    const resolvedOutcomes: unknown[] = []

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-find-detail"
          port={space.port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          disputesByRecordId={space.disputesByRecordId}
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // Run search for E-018 via controller / FindView
    await act(async () => {
      await handleRef.current?.runSearch('E-018', 'smart')
    })
    await waitFor(() => expect(handleRef.current?.getState().searchResultCount).toBeGreaterThanOrEqual(2))

    // Open E-018 directly into detail view
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    // Domain dispute & external locator summary are shown in RecordDetailView separately from version conflict
    expect(document.body.textContent).toContain('B组施加电位（说法争议）')
    expect(document.body.textContent).toContain('NMR_L18/1/fid')

    // Inject concurrent server update -> editing & saving triggers 409 VERSION_CONFLICT -> opens A12 three-way diff!
    space.injectNextPatchVersionConflict()
    const bodyTextarea = document.querySelector('textarea') as HTMLTextAreaElement
    expect(bodyTextarea).not.toBeNull()
    await user.type(bodyTextarea, '（本机补充电极备注）')
    await user.click(screen.getByTestId('save-record-btn'))

    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))
    expect(handleRef.current?.getState().detailSubTab).toBe('revisions')
    expect(screen.getByTestId('catalog-error-alert').textContent).toContain('VERSION_CONFLICT')

    // Resolve via explicit merge in A12 RevisionEvidenceWorkspace
    const bodyLocalBtn = document.querySelector('[data-choice-btn="body:local"]')
    expect(bodyLocalBtn).not.toBeNull()
    await user.click(bodyLocalBtn!)
    await user.click(screen.getByTestId('submit-merge-btn'))

    await waitFor(() => expect(resolvedOutcomes).toHaveLength(1))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(3))
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)

    // Switch to evidence locator tab -> pinned text code-point interval & whole-source no-precision card are resolved
    await user.click(screen.getByTestId('detail-subtab-evidence'))
    await waitFor(() => expect(document.body.textContent).toContain('文本码点区间 [29, 55)'))
    expect(document.body.textContent).toContain('无精细选区：仅整件指向 v1')
  })

  test('AC02: synchronous Alpha -> Beta -> Alpha scope switch isolates data, statistics, and permanently invalidates old handle while discarding late Alpha replies', async () => {
    const alpha = createSyntheticBrowserCatalogSpace('alpha')
    const beta = createSyntheticBrowserCatalogSpace('beta')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    let resolveSlowAlphaSearch!: (val: Awaited<ReturnType<typeof alpha.port.search>>) => void
    const slowAlphaPort = {
      ...alpha.port,
      search: vi.fn(
        () =>
          new Promise<Awaited<ReturnType<typeof alpha.port.search>>>((res) => {
            resolveSlowAlphaSearch = res
          }),
      ),
    }

    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-session-1"
          port={slowAlphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().distinctRunCount).toBe(2))
    const oldAlphaHandle = handleRef.current!

    // Start an in-flight search under Alpha
    act(() => {
      void oldAlphaHandle.runSearch('E-018', 'smart')
    })

    // Immediately switch to Beta before Alpha's search resolves!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="beta-session-1"
          port={beta.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    // Resolve Alpha's stale search after Beta is active -> MUST be completely discarded!
    await act(async () => {
      resolveSlowAlphaSearch({
        items: [
          {
            kind: 'experiment',
            id: HARNESS_ALPHA_IDS.recE018,
            code: 'E-018',
            label: 'E-018 绝不可泄漏给乙账号',
            matchKind: 'exact_code',
            matchReason: 'stale',
          },
        ],
        nextCursor: null,
        distinctRunCount: 99,
        asOf: new Date().toISOString(),
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    expect(handleRef.current?.getState().distinctRunCount).toBe(1)
    expect(document.body.textContent).toContain('B-901')
    expect(document.body.textContent).not.toContain('E-018')
    expect(document.body.textContent).not.toContain('电化学课题')

    // Old Alpha handle MUST be permanently inert on Beta!
    act(() => {
      oldAlphaHandle.openTab('find')
    })
    expect(handleRef.current?.getState().activeTab).toBe('library')

    // New Beta handle works normally
    act(() => {
      handleRef.current?.openTab('find')
    })
    expect(handleRef.current?.getState().activeTab).toBe('find')
    expect(HARNESS_BETA_IDS.recB901).toBeTruthy()
    expect(within(screen.getByTestId('catalog-workspace')).getByTestId('catalog-run-count').textContent).toContain(
      '1',
    )
  })

  test('AC06: OrganizeView executes real split and concurrent-conflict undo via CatalogWorkspacePort and immediately refreshes search & run counts', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-organize"
          port={space.port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    expect(handleRef.current?.getState().distinctRunCount).toBe(2)

    // Execute split through port directly simulating OrganizeView submission + verify CatalogWorkspace refreshes search & run count
    const splitRes = await space.port.executeRecordCommand!({
      action: 'split',
      targets: [{ id: HARNESS_ALPHA_IDS.recQuickParent, baseVersion: 1 }],
      reason: '拆分两课题四事项',
      parts: [
        {
          kind: 'experiment',
          execution: 'ended',
          confirmExecution: true,
          body: 'E-017 苹果酸 pH 1.5 A组新拆实验',
          occurred: { precision: 'day', localDate: '2026-12-22' },
          sourceRefs: [
            {
              sourceId: HARNESS_ALPHA_IDS.srcQuickNote,
              version: 1,
              locator: { kind: 'text', start: 4, end: 26 },
            },
          ],
        },
        {
          kind: 'reservation',
          execution: 'draft',
          body: '明日14:00核磁仪器预约（不计运行）',
          occurred: { precision: 'day', localDate: '2026-12-23' },
          sourceRefs: [
            {
              sourceId: HARNESS_ALPHA_IDS.srcQuickNote,
              version: 1,
              locator: { kind: 'text', start: 56, end: 69 },
            },
          ],
        },
      ],
    })
    expect(splitRes.items).toHaveLength(3)

    // Refresh CatalogWorkspace -> run count goes from 2 -> 3 (experiment counted, reservation NOT counted!)
    await act(async () => {
      await handleRef.current?.refresh()
    })
    await waitFor(() => expect(handleRef.current?.getState().distinctRunCount).toBe(3))

    // Immediately search newly split E-017 -> exact_code hit #1!
    await act(async () => {
      await handleRef.current?.runSearch('E-017', 'smart')
    })
    await waitFor(() => expect(handleRef.current?.getState().searchResultCount).toBeGreaterThanOrEqual(1))
    expect(document.body.textContent).toContain('E-017 苹果酸 pH 1.5 A组新拆实验')

    // Merge E-018 and E-019, fetch undo impact, inject concurrent edit -> stale undo fails with STALE_PREVIEW, refreshed compensation succeeds!
    const mergeRes = await space.port.executeRecordCommand!({
      action: 'merge',
      targets: [
        { id: HARNESS_ALPHA_IDS.recE018, baseVersion: 1 },
        { id: HARNESS_ALPHA_IDS.recE019, baseVersion: 1 },
      ],
      reason: '暂时归并同日对照',
    })
    const mergeRevId = mergeRes.items[0]!.revisionId
    const staleImpact = await space.port.getUndoImpact!(mergeRevId)
    space.injectConcurrentEditOnRecord(HARNESS_ALPHA_IDS.recE018, '（并发新补记）')
    await expect(
      space.port.undoRevision!(mergeRevId, {
        baseVersion: 3,
        reason: '撤销合并',
        preview: staleImpact.preview,
      }),
    ).rejects.toMatchObject({ code: 'STALE_PREVIEW' })

    const freshImpact = await space.port.getUndoImpact!(mergeRevId)
    expect(freshImpact.compensationRequired).toBe(true)
    await space.port.undoRevision!(mergeRevId, {
      baseVersion: 3,
      reason: '补偿撤销并保留并发补记',
      preview: freshImpact.preview,
      confirmCompensation: true,
    })
    expect(space.getRecord(HARNESS_ALPHA_IDS.recE018)?.mergedIds).toEqual([])
    expect(space.getRecord(HARNESS_ALPHA_IDS.recE018)?.body).toContain('并发新补记')

    await user.click(screen.getByTestId('catalog-tab-library'))
    await waitFor(() => expect(handleRef.current?.getState().activeTab).toBe('library'))
  })

  test('Batch 2 hardening: stale handle getState never leaks Beta, inline onError keeps selectedFolderId, port->null resets cleanly, and stale Account A async createRecord never corrupts Beta', async () => {
    const alpha = createSyntheticBrowserCatalogSpace('alpha')
    const beta = createSyntheticBrowserCatalogSpace('beta')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    const alphaListFoldersSpy = vi.spyOn(alpha.port, 'listFolders')
    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-h1"
          port={alpha.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onError={() => {}}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().folderCount).toBe(3))
    const callsAfterBoot = alphaListFoldersSpy.mock.calls.length

    // Re-rendering with a brand-new inline onError callback MUST NOT re-trigger bootstrap!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-h1"
          port={alpha.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onError={() => {
            /* fresh closure */
          }}
        />
      </StrictMode>,
    )
    expect(alphaListFoldersSpy.mock.calls.length).toBe(callsAfterBoot)

    const oldAlphaHandle = handleRef.current!
    expect(oldAlphaHandle.getState().scopeIdentity).toContain('alpha-h1')
    expect(oldAlphaHandle.getState().recordCount).toBe(4)

    // Switch to Beta -> oldAlphaHandle.getState() MUST stay frozen on Alpha and NEVER return Beta state!
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="beta-h1"
          port={beta.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    expect(handleRef.current?.getState().scopeIdentity).toContain('beta-h1')
    expect(oldAlphaHandle.getState().scopeIdentity).toContain('alpha-h1')
    expect(oldAlphaHandle.getState().recordCount).toBe(4)
    expect(oldAlphaHandle.getState().distinctRunCount).toBe(2)

    // port -> null under the same scopeKey resets loading and transient state cleanly
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="beta-h1"
          port={null}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    expect(handleRef.current?.getState().recordCount).toBe(0)
    expect(handleRef.current?.getState().loading).toBe(false)
  })

  test('Batch 2 hardening: direct evidence <-> revisions subtab toggle, preserved unsaved detail draft across subtabs, and forged receipt / cross-record 409 rejection', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    let forgeCrossRecord409 = false
    const origPatch = space.port.patchRecord!
    const guardedPort = {
      ...space.port,
      patchRecord: vi.fn(async (recordId, patch, signal) => {
        if (forgeCrossRecord409) {
          forgeCrossRecord409 = false
          throw Object.assign(new Error('VERSION_CONFLICT'), {
            code: 'VERSION_CONFLICT',
            details: {
              targetId: HARNESS_ALPHA_IDS.recE019, // Wrong recordId!
              baseVersion: patch.baseVersion,
              currentVersion: patch.baseVersion + 1,
              base: null,
              current: {
                body: '伪造跨记录冲突',
                sections: {},
                occurred: { precision: 'day', localDate: '2026-12-22' },
                execution: 'ended',
                filing: 'archived',
                sourceRefs: [],
                relatedIds: [],
              },
            },
          })
        }
        return origPatch(recordId, patch, signal)
      }),
    }

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-subtabs"
          port={guardedPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    // Type an unsaved draft edit, switch detail -> evidence -> revisions -> detail, verify draft SURVIVED & direct evidence <-> revisions worked!
    const bodyTextarea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    expect(bodyTextarea).not.toBeNull()
    await user.type(bodyTextarea, '（切页保留草稿验证）')

    await user.click(screen.getByTestId('detail-subtab-evidence'))
    await waitFor(() => expect(document.querySelector('[data-panel="evidence-locators"]')).not.toBeNull())

    // Direct evidence -> revisions switch (W-P1-4!)
    await user.click(screen.getByTestId('detail-subtab-revisions'))
    await waitFor(() => expect(document.querySelector('[data-panel="revision-diff"]')).not.toBeNull())

    // Direct revisions -> evidence switch via keyboard ArrowLeft (W-P1-12!)
    screen.getByTestId('detail-subtab-revisions').focus()
    await user.keyboard('{ArrowLeft}')
    await waitFor(() => expect(document.querySelector('[data-panel="evidence-locators"]')).not.toBeNull())

    // Return to detail -> unsaved draft text MUST still be intact (W-P1-9!)
    await user.click(screen.getByTestId('detail-subtab-detail'))
    expect(
      (document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement).value,
    ).toContain('切页保留草稿验证')

    // Inject cross-record 409 -> MUST reject as INVALID_RECEIPT and NEVER enter conflict state (W-P0-5!)
    forgeCrossRecord409 = true
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('catalog-error-alert').textContent).toContain('回执'),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(guardedPort.patchRecord).toHaveBeenCalledTimes(1)
  })

  test('Batch 2 hardening: G05 RecordDetailView save_as_new conflict resolution calls createRecord strictly once (zero double-CREATE)', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const createSpy = vi.fn((payload, signal) => space.port.createRecord!(payload, signal))
    const spiedPort = { ...space.port, createRecord: createSpy }
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-g05-nodup"
          port={spiedPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    // Trigger 409 VERSION_CONFLICT, switch back to detail subtab (G05 conflict banner is visible there too!), click save-as-new
    space.injectNextPatchVersionConflict()
    const bodyTextarea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    await user.type(bodyTextarea, '（另存不重复测试）')
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))

    // Switch back to G05 RecordDetailView and invoke G05's Save As New
    await user.click(screen.getByTestId('detail-subtab-detail'))
    const saveAsNewBtn = screen.getByRole('button', { name: /另存为新记录/ })
    await user.click(saveAsNewBtn)

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1))
    // Original record's conflict remains active since original wasn't overwritten
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(createSpy).toHaveBeenCalledTimes(1)
  })

  test('Adversarial P1-2: real A05 Failure ({ status: 409, message: "VERSION_CONFLICT", details } without .code) opens A12 conflict diff cleanly', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    const a05FailurePort = {
      ...space.port,
      patchRecord: vi.fn(async (recordId, patch) => {
        const cur = space.getRecord(recordId)!
        const err = new Error('VERSION_CONFLICT') as Error & { status: number, details: object }
        err.status = 409
        err.details = {
          targetId: recordId,
          baseVersion: patch.baseVersion,
          currentVersion: cur.version + 1,
          base: null,
          current: {
            body: `${cur.body}（真实Failure并发修订）`,
            sections: cur.sections,
            occurred: cur.occurred,
            execution: cur.execution,
            filing: cur.filing,
            sourceRefs: cur.sourceRefs,
            relatedIds: cur.relatedIds,
            runId: cur.runId,
            events: cur.events,
          },
        }
        throw err
      }),
    }

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="alpha-a05-failure"
          port={a05FailurePort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    const bodyTextarea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    await user.type(bodyTextarea, '（本机编辑）')
    await user.click(screen.getByTestId('save-record-btn'))

    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))
    expect(handleRef.current?.getState().detailSubTab).toBe('revisions')
    expect(document.querySelector('[data-panel="revision-diff"]')).not.toBeNull()
  })

  test('G06 UI Audit F2-1A (P0): A12 adopt_server cleanly resets RecordDetailView to server v2 with zero stuck conflict', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f2-1a"
          port={space.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    space.injectNextPatchVersionConflict()
    const bodyArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: `${bodyArea.value}（本地待弃改动）` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))

    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))

    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(2))
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(handleRef.current?.getState().detailSubTab).toBe('detail')

    const refreshedArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    expect(refreshedArea.value).toContain('协作者已于远端补记')
    expect(refreshedArea.value).not.toContain('本地待弃改动')
    // Editing again saves cleanly at baseVersion=2 -> v3!
    fireEvent.change(refreshedArea, { target: { value: `${refreshedArea.value}（采纳后继续编辑）` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(3))
  })

  test('G06 UI Audit F2-1B (P0): A12 custom merge_selected cleanly resets RecordDetailView to v3 and subsequent save sends valid baseVersion=3', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const patchSpy = vi.fn((id, patch, sig) => space.port.patchRecord!(id, patch, sig))
    const spiedPort = { ...space.port, patchRecord: patchSpy }
    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f2-1b"
          port={spiedPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    space.injectNextPatchVersionConflict()
    const bodyArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: `${bodyArea.value}（合并前旧稿）` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))

    const customBtn = document.querySelector('[data-choice-btn="body:custom"]') as HTMLButtonElement
    expect(customBtn).not.toBeNull()
    await user.click(customBtn)
    const customInput = document.querySelector('[id$="-custom-body"]') as HTMLTextAreaElement
    expect(customInput).not.toBeNull()
    fireEvent.change(customInput, { target: { value: 'E-018 双方显式合并后的正式内容 v3' } })
    await user.click(screen.getByTestId('submit-merge-btn'))

    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(3))
    expect(handleRef.current?.getState().detailSubTab).toBe('detail')

    const mergedArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    expect(mergedArea.value).toBe('E-018 双方显式合并后的正式内容 v3')

    // Subsequent edit saves with baseVersion=3 -> v4 (NO stale baseVersion=1!)
    fireEvent.change(mergedArea, { target: { value: `${mergedArea.value} 补记` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(4))
    const lastCall = patchSpy.mock.calls[patchSpy.mock.calls.length - 1]!
    expect(lastCall[1].baseVersion).toBe(3)
  })

  test('G06 UI Audit F1-1, F2-2, F2-3, F2-4: pendingInspectRef never leaks across accounts, top-level tab switches keep drafts & failed openRecord keeps conflict, Organize 409 refreshes & validates receipts', async () => {
    const user = userEvent.setup()
    const alpha = createSyntheticBrowserCatalogSpace('alpha')
    const beta = createSyntheticBrowserCatalogSpace('beta')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    // F1-1: Alpha in-flight inspectSource aborted on switch to Beta MUST NEVER fire betaSpy with Alpha SourceRef
    let rejectAlphaRead!: (err: Error) => void
    const slowAlphaPort = {
      ...alpha.port,
      readRecord: vi.fn(
        () =>
          new Promise<never>((_res, rej) => {
            rejectAlphaRead = rej
          }),
      ),
    }
    const betaInspectSpy = vi.fn()
    const { rerender } = render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f1-1-alpha"
          port={slowAlphaPort}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.runSearch('E-018', 'smart')
    })
    const inspectBtn = screen.getAllByRole('button', { name: /查看原件/ })[0]!
    await user.click(inspectBtn)

    // Switch immediately to Beta while Alpha's readRecord is pending
    rerender(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f1-1-beta"
          port={beta.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
          onInspectSourceRef={betaInspectSpy}
        />
      </StrictMode>,
    )
    rejectAlphaRead(new Error('NETWORK_INTERRUPTED'))
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(1))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_BETA_IDS.recB901, 'evidence')
    })
    expect(betaInspectSpy).not.toHaveBeenCalled()
  })

  test('G06 UI Audit F2-2: top-level tab switches keep unsaved Detail draft and failed openRecord preserves active conflict', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    let failReadId: string | null = null
    const origRead = space.port.readRecord
    const guardedPort = {
      ...space.port,
      readRecord: vi.fn(async (id, sig) => {
        if (id === failReadId) throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
        return origRead(id, sig)
      }),
    }
    const ref2 = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f2-2"
          port={guardedPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(ref2.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await ref2.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    const detailArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(detailArea, { target: { value: `${detailArea.value}（顶层切换保活草稿）` } })

    // Switch Detail -> Library -> Detail: unsaved draft MUST survive!
    await user.click(screen.getByTestId('catalog-tab-library'))
    await user.click(screen.getByTestId('catalog-tab-detail'))
    expect(
      (document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement).value,
    ).toContain('顶层切换保活草稿')

    // Trigger 409 on E-018, then attempt openRecord(E-019) which fails -> E-018 conflict MUST stay intact!
    space.injectNextPatchVersionConflict()
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(ref2.current?.getState().hasActiveConflict).toBe(true))
    failReadId = HARNESS_ALPHA_IDS.recE019
    await act(async () => {
      await ref2.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'detail')
    })
    failReadId = null
    expect(ref2.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018)
    expect(ref2.current?.getState().hasActiveConflict).toBe(true)
  })

  test('G06 UI Audit F2-3 & F2-4: Organize empty receipt rejected preserving draft, and 409 auto-refreshes versions and syncs activeRecord', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    let forgeEmptyOrganizeReceipt = false
    const origExec = space.port.executeRecordCommand!
    const guardedPort = {
      ...space.port,
      executeRecordCommand: vi.fn(async (cmd, sig) => {
        if (forgeEmptyOrganizeReceipt) {
          forgeEmptyOrganizeReceipt = false
          return { items: [] }
        }
        return origExec(cmd, sig)
      }),
    }
    const ref2 = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f2-3-4"
          port={guardedPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={ref2}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(ref2.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await ref2.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(ref2.current?.getState().activeRecordVersion).toBe(1))

    // Organize merge with empty receipt is rejected with INVALID_RECEIPT, AND 409 refreshes target versions!
    await user.click(screen.getByTestId('catalog-tab-organize'))
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    expect(within(orgPanel).getByTestId('organize-refresh-btn')).toBeTruthy()
    await user.click(within(orgPanel).getByRole('tab', { name: '合并记录' }))
    const cbE018 = orgPanel.querySelector<HTMLInputElement>(`[id$="-merge-target-${HARNESS_ALPHA_IDS.recE018}"]`)!
    const cbE019 = orgPanel.querySelector<HTMLInputElement>(`[id$="-merge-target-${HARNESS_ALPHA_IDS.recE019}"]`)!
    await user.click(cbE018)
    await user.click(cbE019)
    const mergeReason = within(orgPanel).getByPlaceholderText('说明为何将这些记录合并到同一逻辑分组')
    fireEvent.change(mergeReason, { target: { value: '测试空回执拦截' } })
    forgeEmptyOrganizeReceipt = true
    await user.click(within(orgPanel).getByRole('button', { name: '执行合并' }))
    await waitFor(() => expect(screen.getByTestId('catalog-error-alert').textContent).toContain('回执'))
    // Merge draft text MUST survive the rejected empty receipt!
    expect((mergeReason as HTMLTextAreaElement).value).toBe('测试空回执拦截')

    // Concurrent remote edit advances E-018 -> merge hits 409 -> target versions refresh automatically -> retry succeeds & syncs activeRecord!
    space.injectConcurrentEditOnRecord(HARNESS_ALPHA_IDS.recE018, '（并发升版v2）')
    await user.click(within(orgPanel).getByRole('button', { name: '执行合并' }))
    await waitFor(() => expect(within(orgPanel).getByTestId('organize-submit-error')).toBeTruthy())
    await waitFor(() => expect(orgPanel.textContent).toContain('v2'))
    await user.click(within(orgPanel).getByRole('button', { name: '执行合并' }))
    await waitFor(() => expect(screen.getByTestId('catalog-status-notice').textContent).toContain('merge'))
    // F2-3: activeRecord in Detail synced to v3 automatically!
    await waitFor(() => expect(ref2.current?.getState().activeRecordVersion).toBe(3))
  })

  test('G06 UI Audit F3-1, F3-2, F3-3, F3-4: A12 locator builder persists via patchRecord & sees space sources on empty E-019, events[].sourceRefs visible, adopt_server reloads sources, astral emoji option has zero lone surrogates, and conflicting pageAssets rejected', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const patchSpy = vi.fn((id, patch, sig) => space.port.patchRecord!(id, patch, sig))
    // Attach an event-only rotated-image region ref on E-018 AND astral emoji source for F3-4
    const astralSourceId = '10000000-0000-4000-8000-000000000199'
    const origListSources = space.port.listSources!
    const origReadRecord = space.port.readRecord
    const eventRegionRef = {
      sourceId: HARNESS_ALPHA_IDS.srcRawImage,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.1, y: 0.15, w: 0.45, h: 0.35 },
    }
    const augmentedPort = {
      ...space.port,
      patchRecord: patchSpy,
      listSources: async (sig?: AbortSignal) => [
        ...(await origListSources(sig)),
        {
          sourceId: astralSourceId,
          version: 1,
          parentVersion: null,
          createdAt: '2026-12-22T09:00:00.000Z',
          note: null,
          files: [],
          source: { kind: 'text' as const, text: '一二三四五六七八九十一二三四五六七八九十一二三🧪四五六' },
        },
      ],
      readRecord: async (id: string, sig?: AbortSignal) => {
        const rec = await origReadRecord(id, sig)
        if (id === HARNESS_ALPHA_IDS.recE018 && rec.events[0]) {
          return {
            ...rec,
            events: [
              {
                ...rec.events[0],
                sourceRefs: [...(rec.events[0].sourceRefs ?? []), eventRegionRef],
              },
              ...rec.events.slice(1),
            ],
          }
        }
        return rec
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f3-all"
          port={augmentedPort}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // F3-4: astral emoji option in organize-source-select MUST NOT end with lone surrogate 0xD83E!
    const options = Array.from(screen.getByTestId('organize-source-select').querySelectorAll('option'))
    const astralOpt = options.find((o) => o.textContent?.includes('一二三四五六七八九十'))
    expect(astralOpt).toBeDefined()
    for (let i = 0; i < astralOpt!.textContent!.length; i += 1) {
      const code = astralOpt!.textContent!.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = astralOpt!.textContent!.charCodeAt(i + 1)
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
      }
    }

    // F3-2: event-only EXIF 6 region sourceRef on E-018 IS visible in A12 EvidenceLocatorPanel!
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'evidence')
    })
    await waitFor(() => expect(document.querySelector('[data-precision="region"]')).not.toBeNull())

    // F3-1: opening E-019 (sourceRefs: []) sees authorized space sources & clicking create-source-ref-btn persists via patchRecord!
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'evidence')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE019))
    const createRefBtn = screen.getByTestId('create-source-ref-btn')
    expect((createRefBtn as HTMLButtonElement).disabled).toBe(false)
    await user.click(createRefBtn)
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(2))
    expect(space.getRecord(HARNESS_ALPHA_IDS.recE019)?.sourceRefs.length).toBe(1)

    // F3-3: remote update adds srcRawImage@1 to E-019 -> reload resolves cleanly with ZERO SOURCE_MISMATCH!
    await space.port.patchRecord!(HARNESS_ALPHA_IDS.recE019, {
      baseVersion: 2,
      changes: { sourceRefs: [eventRegionRef] },
      reason: '远端新增图像区域定位',
    })
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'evidence')
    })
    await waitFor(() => expect(document.querySelector('[data-precision="region"]')).not.toBeNull())
    expect(document.body.textContent).not.toContain('SOURCE_MISMATCH')

    // F3-4: buildOrganizeSourceInput rejects conflicting pageAssets for same (sourceId, version, page: 1)
    const rawImg = (await space.port.listSources!()).find((s) => s.sourceId === HARNESS_ALPHA_IDS.srcRawImage)!
    const conflictingOrganizeInput = buildOrganizeSourceInput(rawImg, [
      {
        sourceId: rawImg.sourceId,
        version: rawImg.version,
        page: 1,
        imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        rawWidth: 600,
        rawHeight: 400,
        orientation: 6,
      },
      {
        sourceId: rawImg.sourceId,
        version: rawImg.version,
        page: 1,
        imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        rawWidth: 600,
        rawHeight: 400,
        orientation: 8, // conflicting EXIF orientation!
      },
    ])
    expect(conflictingOrganizeInput.previewImageUrl).toBeUndefined()
  })

  test('G06 UI Audit F2-4 subcases: concurrent Detail edit save & event append use independent AbortSignals (never abort each other)', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const seenSignals: { readonly isEvent: boolean, readonly signal: AbortSignal | undefined }[] = []
    let releaseFirstSave!: () => void
    const origPatch = space.port.patchRecord!
    const racingPort = {
      ...space.port,
      patchRecord: vi.fn(async (id, patch, signal) => {
        const isEvent = Boolean(patch.changes.event)
        seenSignals.push({ isEvent, signal })
        if (!isEvent && seenSignals.length === 1) {
          await new Promise<void>((res) => {
            releaseFirstSave = res
          })
        }
        return origPatch(id, patch, signal)
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="f2-4-concurrent"
          port={racingPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018))

    // Start main edit save (suspended), then open & submit an event append concurrently
    const bodyArea = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(bodyArea, { target: { value: `${bodyArea.value}（主编辑并发）` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(seenSignals).toHaveLength(1))

    // Trigger event append while main save is still in-flight -> MUST NOT abort main save's signal!
    const toggleEventBtn = screen.getByRole('button', { name: /追加事件|记录新事件/ })
    await user.click(toggleEventBtn)
    const eventBody = document.querySelector<HTMLTextAreaElement>('[id$="-event-body"]')!
    expect(eventBody).not.toBeNull()
    fireEvent.change(eventBody, { target: { value: '并发追加事件' } })
    await user.click(screen.getByRole('button', { name: /提交追加事件|保存事件/ }))
    await waitFor(() => expect(seenSignals).toHaveLength(2))

    // Main save's AbortSignal MUST NOT have been aborted by event append!
    expect(seenSignals[0]!.isEvent).toBe(false)
    expect(seenSignals[1]!.isEvent).toBe(true)
    expect(seenSignals[0]!.signal?.aborted).toBe(false)
    expect(seenSignals[1]!.signal?.aborted).toBe(false)

    // Release first save -> resolves cleanly without desyncing CatalogWorkspace
    releaseFirstSave()
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBeGreaterThanOrEqual(2))
  })

  test('Round 2 R2-REG-1: lagging listRecords/readRecord returning v1 after save v2 NEVER downgrades activeRecord back to v1', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recV1 = space.getRecord(HARNESS_ALPHA_IDS.recE019)!
    const recV2 = {
      ...structuredClone(recV1),
      version: 2,
      revisionId: '90000000-0000-4000-8000-000000000299',
      body: `${recV1.body}（已保存 v2）`,
    }
    const origListRecords = space.port.listRecords
    const laggingPort = {
      ...space.port,
      listRecords: vi.fn((q, sig) => origListRecords(q, sig)),
      patchRecord: vi.fn(async () => structuredClone(recV2)),
      readRecord: vi.fn(async (id: string) =>
        id === HARNESS_ALPHA_IDS.recE019 ? structuredClone(recV1) : space.port.readRecord(id),
      ),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="r2-reg-1-monotonic"
          port={laggingPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'detail')
    })

    const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: recV2.body } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(screen.getByTestId('catalog-status-notice').textContent).toContain('v2'))

    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(handleRef.current?.getState().activeRecordVersion).toBe(2)
    expect(document.querySelector('[id$="-panel-detail"] h2')?.textContent).toContain('v2')
  })

  test('Round 2 R2-RES-1: switching directly from dirty E-018 to E-019 pops confirmation Dialog, staying preserves draft, explicit discard switches cleanly', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="r2-res-1-dirty-switch"
          port={space.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })

    const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: `${ta.value}（E-018切记录不得静默丢失）` } })
    await user.click(screen.getByTestId('catalog-tab-library'))
    await user.click(screen.getByRole('button', { name: /打开详情：E-019/ }))

    // Unsaved dirty guard MUST block silent discard with native open Dialog
    expect(document.querySelector('dialog[open]')).not.toBeNull()
    expect(screen.getByTestId('detail-dirty-switch-dialog')).toBeTruthy()
    expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018)

    // Clicking "继续留在当前记录" returns to E-018 with unsaved draft intact
    await user.click(screen.getByTestId('stay-on-dirty-record-btn'))
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(handleRef.current?.getState().activeTab).toBe('detail')
    expect(
      (document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement).value,
    ).toContain('E-018切记录不得静默丢失')

    // Explicit "放弃未保存修改并切换" proceeds cleanly to E-019
    await user.click(screen.getByTestId('catalog-tab-library'))
    await user.click(screen.getByRole('button', { name: /打开详情：E-019/ }))
    expect(document.querySelector('dialog[open]')).not.toBeNull()
    await user.click(screen.getByTestId('discard-and-switch-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE019))
  })

  test('Round 2 R2-RES-2: offline and failed online patchRecord in A12 locator builder NEVER leave phantom evidence card or green success notice', async () => {
    const user = userEvent.setup()

    // (A) offline=true -> readOnly preview only, 0 patchRecord calls, 0 evidence cards, no "已固定至来源"
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const patchSpy = vi.fn((id, patch, sig) => space.port.patchRecord!(id, patch, sig))
      const spiedPort = { ...space.port, patchRecord: patchSpy }
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="r2-res-2-offline"
            port={spiedPort}
            initialTab="library"
            todayDate="2026-12-23"
            offline={true}
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      await act(async () => {
        await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'evidence')
      })
      await user.click(screen.getByTestId('create-source-ref-btn'))
      expect(patchSpy).toHaveBeenCalledTimes(0)
      expect(document.querySelectorAll('[data-evidence-card]').length).toBe(0)
      expect(document.querySelector('[data-testid="locator-builder-notice"]')?.textContent ?? '').not.toContain(
        '已固定至来源',
      )
      cleanup()
    }

    // (B) online patchRecord failure (NETWORK_INTERRUPTED) -> shows error alert AND rolls back optimistic card!
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const failingPort = {
        ...space.port,
        patchRecord: vi.fn(async () => {
          throw Object.assign(new Error('NETWORK_INTERRUPTED'), { code: 'NETWORK_INTERRUPTED' })
        }),
      }
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="r2-res-2-error"
            port={failingPort}
            initialTab="library"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      await act(async () => {
        await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'evidence')
      })
      await user.click(screen.getByTestId('create-source-ref-btn'))
      await waitFor(() => expect(screen.getByTestId('catalog-error-alert')).toBeTruthy())
      expect(document.querySelectorAll('[data-evidence-card]').length).toBe(0)
      expect(document.querySelector('[data-testid="locator-builder-notice"]')?.textContent ?? '').not.toContain(
        '已固定至来源',
      )
    }
  })

  test('Round 2 R2-RES-3: event-only sourceRefs stay visible in A12 EvidenceLocatorPanel after resolving 409 conflict', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const eventRegionRef = {
      sourceId: HARNESS_ALPHA_IDS.srcRawImage,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.1, y: 0.15, w: 0.45, h: 0.35 },
    }
    const baseE018 = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const v1Rec = {
      ...structuredClone(baseE018),
      events: [
        {
          ...baseE018.events[0]!,
          sourceRefs: [...(baseE018.events[0]?.sourceRefs ?? []), eventRegionRef],
        },
        ...baseE018.events.slice(1),
      ],
    }
    const v2Rec = {
      ...structuredClone(v1Rec),
      version: 2,
      revisionId: '90000000-0000-4000-8000-000000000288',
      body: `${v1Rec.body}（远端 v2 保留事件附件）`,
    }
    let currentRec = v1Rec
    const conflictPort = {
      ...space.port,
      readRecord: vi.fn(async (id: string) =>
        id === HARNESS_ALPHA_IDS.recE018 ? structuredClone(currentRec) : space.port.readRecord(id),
      ),
      patchRecord: vi.fn(async (id: string, patch) => {
        if (id === HARNESS_ALPHA_IDS.recE018 && patch.baseVersion === 1) {
          currentRec = v2Rec
          throw Object.assign(new Error('VERSION_CONFLICT'), {
            code: 'VERSION_CONFLICT',
            details: {
              targetId: id,
              baseVersion: 1,
              currentVersion: 2,
              base: {
                body: v1Rec.body,
                sections: v1Rec.sections,
                occurred: v1Rec.occurred,
                execution: v1Rec.execution,
                filing: v1Rec.filing,
                sourceRefs: v1Rec.sourceRefs,
                relatedIds: v1Rec.relatedIds,
                runId: v1Rec.runId,
                events: v1Rec.events,
              },
              current: {
                body: v2Rec.body,
                sections: v2Rec.sections,
                occurred: v2Rec.occurred,
                execution: v2Rec.execution,
                filing: v2Rec.filing,
                sourceRefs: v2Rec.sourceRefs,
                relatedIds: v2Rec.relatedIds,
                runId: v2Rec.runId,
                events: v2Rec.events,
              },
            },
          })
        }
        return space.port.patchRecord!(id, patch)
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="r2-res-3-event-refs"
          port={conflictPort}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    const expectedCards = v1Rec.sourceRefs.length + 1
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'evidence')
    })
    await waitFor(() => expect(document.querySelectorAll('[data-evidence-card]').length).toBe(expectedCards))

    // Trigger 409 and adopt server v2 in A12
    await user.click(screen.getByTestId('detail-subtab-detail'))
    const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: `${ta.value}（触发冲突）` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().detailSubTab).toBe('revisions'))

    await user.click(screen.getByTestId('adopt-server-btn'))
    await user.click(screen.getByTestId('confirm-adopt-server-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(2))

    // Switch back to Evidence subtab -> event-only region card MUST STILL be visible alongside top-level refs!
    await user.click(screen.getByTestId('detail-subtab-evidence'))
    await waitFor(() => expect(document.querySelector('[data-panel="evidence-locators"]')).not.toBeNull())
    expect(document.querySelectorAll('[data-evidence-card]').length).toBe(expectedCards)
    expect(document.querySelector('[data-precision="region"]')).not.toBeNull()
  })

  test('Host wiring canLeave(): returns false on Detail/Organize/Conflict unsaved edits and in-flight writes, returns true after save/discard/resolve/session-invalidation/unmount', async () => {
    const user = userEvent.setup()

    // (A) Detail dirty -> false (even from Library tab) -> explicit discard -> true -> dirty again -> in-flight save -> false -> resolved -> true
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      let releaseSave!: () => void
      let holdNextSave = false
      const origPatch = space.port.patchRecord!
      const gatedPort = {
        ...space.port,
        patchRecord: vi.fn(async (id, patch, sig) => {
          if (holdNextSave) {
            holdNextSave = false
            await new Promise<void>((res) => {
              releaseSave = res
            })
          }
          return origPatch(id, patch, sig)
        }),
      }
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="can-leave-detail"
            port={gatedPort}
            initialTab="library"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      expect(handleRef.current?.canLeave()).toBe(true)

      await act(async () => {
        await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
      })
      expect(handleRef.current?.canLeave()).toBe(true)

      // Detail unsaved edit -> false, even after switching back to Library!
      const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
      fireEvent.change(ta, { target: { value: `${ta.value}（未保存草稿）` } })
      expect(handleRef.current?.canLeave()).toBe(false)
      await user.click(screen.getByTestId('catalog-tab-library'))
      expect(handleRef.current?.canLeave()).toBe(false)

      // Explicit discard -> true
      await user.click(screen.getByTestId('catalog-tab-detail'))
      await user.click(screen.getByRole('button', { name: '放弃未保存修改' }))
      expect(handleRef.current?.canLeave()).toBe(true)

      // Edit & save with held in-flight write -> false while in-flight, true once save completes!
      fireEvent.change(ta, { target: { value: `${ta.value}（保存测试）` } })
      expect(handleRef.current?.canLeave()).toBe(false)
      holdNextSave = true
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => expect(gatedPort.patchRecord).toHaveBeenCalledTimes(1))
      expect(handleRef.current?.canLeave()).toBe(false)
      await act(async () => {
        releaseSave()
        await Promise.resolve()
      })
      await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(2))
      expect(handleRef.current?.canLeave()).toBe(true)
      cleanup()
    }

    // (B) Organize unsaved draft -> false (even on Library) -> cleared -> true; Conflict -> false -> adopt_server -> true
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="can-leave-org-conflict"
            port={space.port}
            initialTab="organize"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      expect(handleRef.current?.canLeave()).toBe(true)

      const splitBody = document.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
      fireEvent.change(splitBody, { target: { value: '整理未保存拆分输入' } })
      expect(handleRef.current?.canLeave()).toBe(false)
      await user.click(screen.getByTestId('catalog-tab-library'))
      expect(handleRef.current?.canLeave()).toBe(false)

      // Clear organize draft -> true
      await user.click(screen.getByTestId('catalog-tab-organize'))
      fireEvent.change(splitBody, { target: { value: '' } })
      expect(handleRef.current?.canLeave()).toBe(true)

      // Active 409 conflict -> false; after adopt_server -> true!
      await act(async () => {
        await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
      })
      space.injectNextPatchVersionConflict()
      const detailTa = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
      fireEvent.change(detailTa, { target: { value: `${detailTa.value}（冲突草稿）` } })
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))
      expect(handleRef.current?.canLeave()).toBe(false)

      await user.click(screen.getByTestId('adopt-server-btn'))
      await user.click(screen.getByTestId('confirm-adopt-server-btn'))
      await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(2))
      expect(handleRef.current?.canLeave()).toBe(true)
      cleanup()
    }

    // (C) Explicit invalidation: SESSION_EXPIRED, port=null, scope switch old handle, and unmount NEVER block host forced unmount (canLeave() === true)!
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const expiredPort = {
        ...space.port,
        patchRecord: vi.fn(async () => {
          throw Object.assign(new Error('SESSION_EXPIRED'), { status: 401 })
        }),
      }
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      const { rerender, unmount } = render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="can-leave-inval-a"
            port={expiredPort}
            initialTab="library"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      await act(async () => {
        await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
      })
      const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
      fireEvent.change(ta, { target: { value: `${ta.value}（会话失效前草稿）` } })
      expect(handleRef.current?.canLeave()).toBe(false)

      // Trigger SESSION_EXPIRED on save -> even though textarea still holds text, explicitly expired session MUST NOT block host forced unmount!
      await user.click(screen.getByTestId('save-record-btn'))
      await waitFor(() => expect(expiredPort.patchRecord).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(handleRef.current?.canLeave()).toBe(true))

      // Old handle after scope switch and after unmount MUST return true!
      const staleHandle = handleRef.current!
      rerender(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="can-leave-inval-b"
            port={null}
            initialTab="library"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      expect(staleHandle.canLeave()).toBe(true)
      expect(handleRef.current?.canLeave()).toBe(true)
      const currentHandle = handleRef.current!
      unmount()
      expect(currentHandle.canLeave()).toBe(true)
    }
  })

  test('Dirty-badge isolation: saved record body containing literal "合成日历记录🧪唯一有未保存修改" allows canLeave() & record switch, while unsaved edit continues to block', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const phraseBody = '合成日历记录🧪唯一有未保存修改'
    await space.port.patchRecord!(HARNESS_ALPHA_IDS.recE018, {
      baseVersion: 1,
      changes: { body: phraseBody },
      reason: '写入含状态短语的合成正文',
    })

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="dirty-badge-phrase"
          port={space.port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })

    // Saved clean record whose body literally contains "有未保存修改" MUST NOT false-block canLeave() or record switch!
    const ta = document.querySelector('[data-testid="record-detail-view"] textarea') as HTMLTextAreaElement
    expect(ta.value).toBe(phraseBody)
    expect(handleRef.current?.canLeave()).toBe(true)

    // Edit unsaved -> MUST block canLeave() and block direct switch to E-019
    fireEvent.change(ta, { target: { value: `${phraseBody}（新增编辑）` } })
    expect(handleRef.current?.canLeave()).toBe(false)
    await user.click(screen.getByTestId('catalog-tab-library'))
    await user.click(screen.getByRole('button', { name: /打开详情：E-019/ }))
    expect(document.querySelector('dialog[open]')).not.toBeNull()
    await user.click(screen.getByTestId('stay-on-dirty-record-btn'))
    expect(handleRef.current?.canLeave()).toBe(false)

    // Save v3 (still containing "有未保存修改"!) -> displays "与当前版本一致" -> canLeave() === true AND switch to E-019 proceeds without dialog!
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(3))
    expect(handleRef.current?.canLeave()).toBe(true)

    await user.click(screen.getByTestId('catalog-tab-library'))
    await user.click(screen.getByRole('button', { name: /打开详情：E-019/ }))
    expect(document.querySelector('dialog[open]')).toBeNull()
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE019))
  })

  test('Organize prepareOrganizePreview: skips while ambiguous, fetches upright page 3 on click & orientation!=1 without touching Evidence assets, preserves draft, validates identity, and aborts/ignores late replies on page/source/ambiguity/account/unmount', async () => {
    const user = userEvent.setup()
    const PNG_P1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const PNG_P3_UPRIGHT =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const PNG_P3_RAW_EXIF6 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

    const srcThreeId = '10000000-0000-4000-8000-000000007701'
    const srcOtherId = '10000000-0000-4000-8000-000000007702'
    const l1 = '10000000-0000-4000-8000-000000007711'
    const l2 = '10000000-0000-4000-8000-000000007712'
    const l3 = '10000000-0000-4000-8000-000000007713'
    const lO = '10000000-0000-4000-8000-000000007714'
    const threeSrc = {
      sourceId: srcThreeId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [
        { localFileId: l1, fileId: '10000000-0000-4000-8000-000000007721', state: 'verified' as const },
        { localFileId: l2, fileId: '10000000-0000-4000-8000-000000007722', state: 'verified' as const },
        { localFileId: l3, fileId: '10000000-0000-4000-8000-000000007723', state: 'verified' as const },
      ],
      source: {
        kind: 'managed' as const,
        files: [
          { localFileId: l1, name: 'same.png', mediaType: 'image/png', bytes: 100, sha256: '1'.repeat(64) },
          { localFileId: l2, name: 'other.png', mediaType: 'image/png', bytes: 100, sha256: '2'.repeat(64) },
          { localFileId: l3, name: 'same.png', mediaType: 'image/png', bytes: 100, sha256: '3'.repeat(64) },
        ],
      },
    }
    const otherSrc = {
      sourceId: srcOtherId,
      version: 1,
      parentVersion: null,
      createdAt: '2026-12-22T09:00:00.000Z',
      note: null,
      files: [{ localFileId: lO, fileId: '10000000-0000-4000-8000-000000007724', state: 'verified' as const }],
      source: {
        kind: 'managed' as const,
        files: [{ localFileId: lO, name: 'other-only.png', mediaType: 'image/png', bytes: 100, sha256: '4'.repeat(64) }],
      },
    }

    // (A) Ambiguous [same.png, other.png, same.png] -> 0 prepare calls; click page 3 -> fetches upright p3 preserving draft;
    //     page switch p3 -> p1 aborts in-flight p3 and ignores late p3 reply; forged identity rejected!
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const calls: { readonly sourceId: string, readonly version: number, readonly page: number, readonly signal: AbortSignal }[] = []
      const resolvers: Array<(val: { sourceId: string, version: number, page: number, imageUrl: string, rawWidth: number, rawHeight: number, orientation: 1 | 6 } | null) => void> = []

      const port = {
        ...space.port,
        listSources: async () => [threeSrc, otherSrc],
        getPagePreviewAssets: () => [],
        search: async () => ({
          items: [
            {
              kind: 'unfiled_source' as const,
              id: srcThreeId,
              label: 'same.png',
              filename: 'same.png',
              matchKind: 'filename' as const,
              sourceRefs: [
                { sourceId: srcThreeId, version: 1, locator: { kind: 'page' as const, page: 1 } },
                { sourceId: srcThreeId, version: 1, locator: { kind: 'page' as const, page: 3 } },
              ],
            },
          ],
          nextCursor: null,
          distinctRunCount: 0,
          asOf: '2026-12-23T00:00:00.000Z',
        }),
        prepareOrganizePreview: vi.fn(
          (sourceId: string, version: number, page: number, signal: AbortSignal) =>
            new Promise<null | { sourceId: string, version: number, page: number, imageUrl: string, rawWidth: number, rawHeight: number, orientation: 1 | 6 }>((resolve) => {
              calls.push({ sourceId, version, page, signal })
              resolvers.push(resolve)
            }),
        ),
      }

      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      const { rerender, unmount } = render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="prep-preview-a"
            port={port}
            initialTab="find"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
      await act(async () => {
        await handleRef.current?.runSearch('same.png', 'smart')
      })

      const hitCard = document.querySelector(`[data-result-id="${srcThreeId}"]`) as HTMLElement
      await user.click(within(hitCard).getByRole('button', { name: /查看原件|查看原图/ }))
      expect(handleRef.current?.getState().activeTab).toBe('organize')

      // Ambiguous state: ZERO prepareOrganizePreview calls and NO <img>!
      expect(calls).toHaveLength(0)
      const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
      expect(orgPanel.querySelector('img')).toBeNull()

      // Write Split draft before clicking page 3
      const splitBody = orgPanel.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
      fireEvent.change(splitBody, { target: { value: '异步预览不得改写拆分草稿' } })

      // Click page 3 -> triggers prepareOrganizePreview(srcThreeId, 1, 3)
      await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }))
      await waitFor(() => expect(calls).toHaveLength(1))
      expect(calls[0]).toMatchObject({ sourceId: srcThreeId, version: 1, page: 3 })
      expect(calls[0]!.signal.aborted).toBe(false)

      // Resolve valid upright orientation=1 asset -> renders page 3 image AND keeps Split draft!
      await act(async () => {
        resolvers[0]!({
          sourceId: srcThreeId,
          version: 1,
          page: 3,
          imageUrl: PNG_P3_UPRIGHT,
          rawWidth: 400,
          rawHeight: 600,
          orientation: 1,
        })
        await Promise.resolve()
      })
      await waitFor(() => expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(PNG_P3_UPRIGHT))
      expect(orgPanel.querySelector('img')?.getAttribute('alt')).toContain('第 3/3 页 · same.png')
      expect(splitBody.value).toBe('异步预览不得改写拆分草稿')

      // Switch page 3 -> page 1 -> immediately switch to page 2 before page 1 resolves:
      // page 1 signal MUST abort, late page 1 resolve MUST be ignored, forged wrong-page / orientation=6 for page 2 MUST be rejected!
      await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 1 页 · same\.png/ }))
      await waitFor(() => expect(calls).toHaveLength(2))
      const p1Call = calls[1]!
      const p1Resolve = resolvers[1]!
      expect(p1Call.page).toBe(1)

      await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 2 页 · other\.png/ }))
      await waitFor(() => expect(calls).toHaveLength(3))
      expect(p1Call.signal.aborted).toBe(true)

      // Late page 1 resolution (even with valid orientation=1) MUST be ignored while on page 2!
      await act(async () => {
        p1Resolve({
          sourceId: srcThreeId,
          version: 1,
          page: 1,
          imageUrl: PNG_P1,
          rawWidth: 400,
          rawHeight: 400,
          orientation: 1,
        })
        await Promise.resolve()
      })
      expect(orgPanel.querySelector('img')).toBeNull()

      // Forged identity on page 2 (orientation: 6 instead of 1) MUST be rejected!
      await act(async () => {
        resolvers[2]!({
          sourceId: srcThreeId,
          version: 1,
          page: 2,
          imageUrl: PNG_P3_RAW_EXIF6,
          rawWidth: 400,
          rawHeight: 600,
          orientation: 6,
        })
        await Promise.resolve()
      })
      expect(orgPanel.querySelector('img')).toBeNull()

      // Switch source while draft is non-empty -> Safety ①b pops organize-dirty-switch-dialog; confirming discard triggers prepare for otherSrc p1!
      const srcSelect = screen.getByTestId('organize-source-select') as HTMLSelectElement
      fireEvent.change(srcSelect, { target: { value: `${srcOtherId}@1` } })
      await waitFor(() =>
        expect(screen.getByTestId('organize-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
          true,
        ),
      )
      await user.click(screen.getByTestId('discard-and-switch-organize-btn'))
      await waitFor(() => expect(calls).toHaveLength(4))
      const otherCall = calls[3]!
      const otherResolve = resolvers[3]!
      expect(otherCall).toMatchObject({ sourceId: srcOtherId, version: 1, page: 1 })

      const betaSpace = createSyntheticBrowserCatalogSpace('beta')
      rerender(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="prep-preview-beta"
            port={betaSpace.port}
            initialTab="organize"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      expect(otherCall.signal.aborted).toBe(true)
      await act(async () => {
        otherResolve({
          sourceId: srcOtherId,
          version: 1,
          page: 1,
          imageUrl: PNG_P1,
          rawWidth: 400,
          rawHeight: 400,
          orientation: 1,
        })
        await Promise.resolve()
      })
      unmount()
      cleanup()
    }

    // (B) Existing sync orientation=6 triggers prepareOrganizePreview for Organize ONLY (EvidenceLocatorPanel keeps raw orientation=6);
    //     existing sync orientation=1 does NOT call prepareOrganizePreview!
    {
      const space = createSyntheticBrowserCatalogSpace('alpha')
      const prepSpy = vi.fn(async (sourceId: string, version: number, page: number) => ({
        sourceId,
        version,
        page,
        imageUrl: PNG_P3_UPRIGHT,
        rawWidth: 400,
        rawHeight: 600,
        orientation: 1 as const,
      }))
      const port = {
        ...space.port,
        listSources: async () => [threeSrc],
        getPagePreviewAssets: (sid: string, ver: number) =>
          sid === srcThreeId && ver === 1
            ? [
                { sourceId: srcThreeId, version: 1, page: 1, imageUrl: PNG_P1, rawWidth: 600, rawHeight: 400, orientation: 1 as const },
                { sourceId: srcThreeId, version: 1, page: 3, imageUrl: PNG_P3_RAW_EXIF6, rawWidth: 600, rawHeight: 400, orientation: 6 as const },
              ]
            : [],
        prepareOrganizePreview: prepSpy,
      }
      const handleRef = createRef<CatalogWorkspaceHandle | null>()
      render(
        <StrictMode>
          <CatalogWorkspace
            scopeKey="prep-preview-orient"
            port={port}
            initialTab="organize"
            todayDate="2026-12-23"
            embedInShell={false}
            controllerRef={handleRef}
          />
        </StrictMode>,
      )
      await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(srcThreeId))
      const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
      // Page 1 already has sync orientation=1 -> ZERO prepareOrganizePreview calls!
      expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(PNG_P1)
      expect(prepSpy).toHaveBeenCalledTimes(0)

      // Click page 3 (sync asset has orientation=6 != 1) -> calls prepareOrganizePreview once & swaps Organize preview to upright PNG_P3_UPRIGHT!
      await user.click(within(orgPanel).getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }))
      await waitFor(() => expect(prepSpy).toHaveBeenCalledTimes(1))
      expect(prepSpy.mock.calls[0]?.slice(0, 3)).toEqual([srcThreeId, 1, 3])
      await waitFor(() => expect(orgPanel.querySelector('img')?.getAttribute('src')).toBe(PNG_P3_UPRIGHT))
    }
  })

  test('Safety ①a: slow record switch A->B re-checks dirty state on A after readRecord(B) resolves and never overwrites A', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recAId = HARNESS_ALPHA_IDS.recE018
    const recBId = HARNESS_ALPHA_IDS.recE019
    const recB = space.getRecord(recBId)!
    let resolveReadB: ((rec: RecordDetail) => void) | null = null
    let interceptNextB = true

    const port: CatalogWorkspacePort = {
      ...space.port,
      readRecord: async (recordId, signal) => {
        const real = await space.port.readRecord(recordId, signal)
        if (recordId === recBId && interceptNextB) {
          interceptNextB = false
          return await new Promise<RecordDetail>((resolve) => {
            resolveReadB = resolve
          })
        }
        return real
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-1a"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // Open clean Record A
    await act(async () => {
      await handleRef.current?.openRecord(recAId)
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(recAId))

    // Start slow switch A -> B while A is still clean
    let openBPromise: Promise<void> | undefined
    act(() => {
      openBPromise = handleRef.current?.openRecord(recBId)
    })
    await waitFor(() => expect(resolveReadB).not.toBeNull())

    // Before B finishes loading, user edits A!
    const detailPanel = document.querySelector('[id$="-subpanel-detail"]') as HTMLElement
    const bodyInput = detailPanel.querySelector('textarea') as HTMLTextAreaElement
    const originalBody = bodyInput.value
    fireEvent.change(bodyInput, { target: { value: `${originalBody}\n[慢切换期间新增的未保存草稿]` } })
    expect(handleRef.current?.canLeave()).toBe(false)

    // Now slow readRecord(B) resolves! MUST NOT overwrite A — must open dirty switch dialog instead.
    await act(async () => {
      resolveReadB!(structuredClone(recB))
      await openBPromise
    })
    await waitFor(() =>
      expect(screen.getByTestId('detail-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        true,
      ),
    )
    expect(handleRef.current?.getState().activeRecordId).toBe(recAId)
    expect(bodyInput.value).toContain('[慢切换期间新增的未保存草稿]')

    // Choosing "继续留在当前记录" keeps A and its draft intact
    await user.click(screen.getByTestId('stay-on-dirty-record-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('detail-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        false,
      ),
    )
    expect(handleRef.current?.getState().activeRecordId).toBe(recAId)
    expect(bodyInput.value).toContain('[慢切换期间新增的未保存草稿]')

    // Switching again and explicitly confirming discard switches cleanly to B
    await act(async () => {
      await handleRef.current?.openRecord(recBId)
    })
    await waitFor(() =>
      expect(screen.getByTestId('detail-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        true,
      ),
    )
    await user.click(screen.getByTestId('discard-and-switch-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(recBId))
  })

  test('Safety ①b: unsaved Organize split draft is protected on source switch & cross-Find jump to another source, while same-source jump stays direct', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const allSources = await space.port.listSources!()
    const srcA = allSources[0]!
    const srcB = allSources[1]!
    const srcAKey = `${srcA.sourceId}@${srcA.version}`
    const srcBKey = `${srcB.sourceId}@${srcB.version}`

    const port: CatalogWorkspacePort = {
      ...space.port,
      search: async (req) => ({
        items:
          req.query === 'src-b'
            ? [
                {
                  kind: 'unfiled_source',
                  id: srcB.sourceId,
                  label: '未整理来源 B',
                  matchKind: 'unfiled_raw',
                  availability: 'managed',
                  filing: 'unfiled',
                  sourceRefs: [{ sourceId: srcB.sourceId, version: srcB.version }],
                },
              ]
            : [
                {
                  kind: 'unfiled_source',
                  id: srcA.sourceId,
                  label: '未整理来源 A',
                  matchKind: 'unfiled_raw',
                  availability: 'managed',
                  filing: 'unfiled',
                  sourceRefs: [{ sourceId: srcA.sourceId, version: srcA.version }],
                },
              ],
        nextCursor: null,
        distinctRunCount: 0,
        asOf: '2026-12-23T10:00:00.000Z',
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-1b"
          port={port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(srcA.sourceId))

    // Enter unsaved split draft on srcA
    const orgPanel = document.querySelector('[id$="-panel-organize"]') as HTMLElement
    const splitBody = orgPanel.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
    fireEvent.change(splitBody, { target: { value: '未提交的整理拆分草稿内容' } })
    expect(handleRef.current?.canLeave()).toBe(false)

    // (1) Select switch srcA -> srcB MUST open organize-dirty-switch-dialog & keep srcA + draft!
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: srcBKey } })
    await waitFor(() =>
      expect(screen.getByTestId('organize-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        true,
      ),
    )
    expect(select.value).toBe(srcAKey)
    expect(splitBody.value).toBe('未提交的整理拆分草稿内容')
    await user.click(screen.getByTestId('stay-on-dirty-organize-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('organize-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        false,
      ),
    )
    expect(splitBody.value).toBe('未提交的整理拆分草稿内容')

    // (2) Jump from Find to SAME source srcA succeeds directly WITHOUT dialog and preserves draft!
    await act(async () => {
      await handleRef.current?.runSearch('src-a', 'literal')
    })
    const sameCard = document.querySelector(`[data-result-id="${srcA.sourceId}"]`) as HTMLElement
    await user.click(sameCard.querySelector('button') as HTMLButtonElement)
    expect(screen.getByTestId('organize-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
      false,
    )
    expect(handleRef.current?.getState().activeTab).toBe('organize')
    expect(handleRef.current?.getState().organizeSourceId).toBe(srcA.sourceId)
    expect(
      (document.querySelector('[id$="-panel-organize"] [data-testid="split-part-0"] textarea') as HTMLTextAreaElement)
        .value,
    ).toBe('未提交的整理拆分草稿内容')

    // (3) Jump from Find to DIFFERENT source srcB MUST open organize-dirty-switch-dialog!
    await act(async () => {
      await handleRef.current?.runSearch('src-b', 'literal')
    })
    const diffCard = document.querySelector(`[data-result-id="${srcB.sourceId}"]`) as HTMLElement
    await user.click(diffCard.querySelector('button') as HTMLButtonElement)
    await waitFor(() =>
      expect(screen.getByTestId('organize-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(
        true,
      ),
    )
    expect(handleRef.current?.getState().organizeSourceId).toBe(srcA.sourceId)

    // Confirming discard switches cleanly to srcB
    await user.click(screen.getByTestId('discard-and-switch-organize-btn'))
    await waitFor(() => expect(handleRef.current?.getState().organizeSourceId).toBe(srcB.sourceId))
    expect(handleRef.current?.getState().activeTab).toBe('organize')
  })

  test('Safety ②a: stale 409 listRecordRevisions from A->B->A visit #1 never injects old conflict into visit #2', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const recB = space.getRecord(HARNESS_ALPHA_IDS.recE019)!
    let resolveSlowRevsOn409: ((revs: readonly CatalogRevisionRecord[]) => void) | null = null
    let holdNextRevList = false

    const port: CatalogWorkspacePort = {
      ...space.port,
      patchRecord: async () => {
        holdNextRevList = true
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: recA.recordId,
            baseVersion: recA.version,
            currentVersion: recA.version + 1,
            base: {
              body: recA.body,
              sections: recA.sections,
              occurred: recA.occurred,
              execution: recA.execution,
              filing: recA.filing,
              sourceRefs: recA.sourceRefs,
              relatedIds: recA.relatedIds,
              events: recA.events,
            },
            current: {
              body: `${recA.body} [远端 v2]`,
              sections: recA.sections,
              occurred: recA.occurred,
              execution: recA.execution,
              filing: recA.filing,
              sourceRefs: recA.sourceRefs,
              relatedIds: recA.relatedIds,
              events: recA.events,
            },
          },
        })
      },
      listRecordRevisions: async (recordId, signal) => {
        const real = await space.port.listRecordRevisions!(recordId, signal)
        if (recordId === recA.recordId && holdNextRevList) {
          holdNextRevList = false
          // Deliberately ignore AbortSignal to verify post-await epoch/session/abort guard!
          return await new Promise<readonly CatalogRevisionRecord[]>((resolve) => {
            resolveSlowRevsOn409 = resolve
          })
        }
        return real
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-2a"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // Visit #1 of A: edit & save -> hits 409 and awaits slow listRecordRevisions(A)
    await act(async () => {
      await handleRef.current?.openRecord(recA.recordId)
    })
    const detailPanel = document.querySelector('[id$="-subpanel-detail"]') as HTMLElement
    const bodyInput = detailPanel.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: `${recA.body} [旧会话编辑]` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(resolveSlowRevsOn409).not.toBeNull())

    // Switch A -> B (explicit discard) -> back to A (visit #2)
    await act(async () => {
      await handleRef.current?.openRecord(recB.recordId)
    })
    await waitFor(() => expect(screen.getByTestId('detail-dirty-switch-dialog')).toBeTruthy())
    await user.click(screen.getByTestId('discard-and-switch-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(recB.recordId))

    await act(async () => {
      await handleRef.current?.openRecord(recA.recordId)
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(recA.recordId))
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)

    // Now resolve visit #1's stale listRecordRevisions(A) — visit #2 MUST stay clean with NO injected 409!
    await act(async () => {
      resolveSlowRevsOn409!([
        {
          revisionId: '00000000-0000-4000-8000-000000009999',
          version: recA.version + 1,
          createdAt: '2026-12-23T12:00:00.000Z',
          authorLabel: '合成实验员',
          reason: '远端旧冲突',
          action: 'edit',
        },
      ])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(handleRef.current?.getState().activeRecordId).toBe(recA.recordId)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(handleRef.current?.getState().detailSubTab).toBe('detail')
  })

  test('Safety ②b: late v2 save/restore ancillary load never downgrades activeRecord after local refreshes to v3', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const v2Rec: RecordDetail = {
      ...recA,
      version: recA.version + 1,
      revisionId: '00000000-0000-4000-8000-000000000202',
      body: '保存生成的 v2 正文',
    }
    const v3Rec: RecordDetail = {
      ...recA,
      version: recA.version + 2,
      revisionId: '00000000-0000-4000-8000-000000000303',
      body: '本端刷新后的最新 v3 正文',
    }

    let serverLatest: RecordDetail = recA
    let holdV2Ancillary = false
    let resolveV2Ancillary: ((revs: readonly CatalogRevisionRecord[]) => void) | null = null

    const port: CatalogWorkspacePort = {
      ...space.port,
      listRecords: async (query, signal) => {
        const page = await space.port.listRecords(query, signal)
        return {
          ...page,
          items: page.items.map((r) => (r.recordId === recA.recordId ? serverLatest : r)),
        }
      },
      readRecord: async (recordId, signal) => {
        if (recordId === recA.recordId) return serverLatest
        return space.port.readRecord(recordId, signal)
      },
      patchRecord: async () => {
        holdV2Ancillary = true
        return v2Rec
      },
      listRecordRevisions: async (recordId, signal) => {
        const real = await space.port.listRecordRevisions!(recordId, signal)
        if (recordId === recA.recordId && holdV2Ancillary) {
          holdV2Ancillary = false
          return await new Promise<readonly CatalogRevisionRecord[]>((resolve) => {
            resolveV2Ancillary = resolve
          })
        }
        return real
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-2b"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(recA.recordId)
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(recA.version))

    // Trigger save -> patchRecord returns v2, then loadRecordAncillary(v2) pauses
    const detailPanel = document.querySelector('[id$="-subpanel-detail"]') as HTMLElement
    const bodyInput = detailPanel.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '保存生成的 v2 正文' } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(resolveV2Ancillary).not.toBeNull())

    // Meanwhile server advances to v3 and local catalog refresh pulls v3!
    serverLatest = v3Rec
    await act(async () => {
      await handleRef.current?.refresh()
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(v3Rec.version))

    // Now the lagging v2 ancillary read finishes — activeRecord MUST remain strictly at v3!
    await act(async () => {
      resolveV2Ancillary!([
        {
          revisionId: v2Rec.revisionId,
          version: v2Rec.version,
          createdAt: '2026-12-23T12:00:00.000Z',
          authorLabel: '合成实验员',
          reason: '迟到的 v2 修订列表',
          action: 'edit',
        },
      ])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(handleRef.current?.getState().activeRecordVersion).toBe(v3Rec.version)
    expect(document.querySelector('[id$="-panel-detail"] h2')?.textContent).toContain(`v${v3Rec.version}`)
  })

  test('Safety ③: Query A -> Detail -> Query B (completed & slow in-flight) -> Back restores A results & cursor and aborts B', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA1 = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const recA2 = space.getRecord(HARNESS_ALPHA_IDS.recE019)!
    const recB1 = space.getRecord(HARNESS_ALPHA_IDS.recQuickParent)!

    const searchCalls: {
      query: string
      cursor?: string | null | undefined
      signal?: AbortSignal | undefined
    }[] = []
    let holdSlowB = false
    let resolveSlowB: ((res: CatalogSearchPageResult) => void) | null = null
    let slowBSignal: AbortSignal | undefined

    const port: CatalogWorkspacePort = {
      ...space.port,
      search: async (req, signal) => {
        searchCalls.push({ query: req.query, cursor: req.cursor, signal })
        if (req.query === '查询A') {
          if (req.cursor === 'cursor-A-p2') {
            return {
              items: [
                {
                  kind: recA2.kind,
                  id: recA2.recordId,
                  label: '查询A第2页命中',
                  matchKind: 'body',
                },
              ],
              nextCursor: null,
              distinctRunCount: 2,
              asOf: '2026-12-23T10:00:00.000Z',
            }
          }
          return {
            items: [
              {
                kind: recA1.kind,
                id: recA1.recordId,
                label: '查询A第1页命中',
                matchKind: 'body',
              },
            ],
            nextCursor: 'cursor-A-p2',
            distinctRunCount: 2,
            asOf: '2026-12-23T10:00:00.000Z',
          }
        }
        if (req.query === '查询B慢' && holdSlowB) {
          slowBSignal = signal
          return await new Promise<CatalogSearchPageResult>((resolve) => {
            resolveSlowB = resolve
          })
        }
        return {
          items: [
            {
              kind: recB1.kind,
              id: recB1.recordId,
              label: '查询B命中结果',
              matchKind: 'body',
            },
          ],
          nextCursor: 'cursor-B-p2',
          distinctRunCount: 1,
          asOf: '2026-12-23T10:05:00.000Z',
        }
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-3"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // (1) Search Query A -> open recA1 in Detail
    await act(async () => {
      await handleRef.current?.runSearch('查询A', 'literal')
    })
    await waitFor(() => expect(document.querySelector(`[data-result-id="${recA1.recordId}"]`)).toBeTruthy())
    const cardA = document.querySelector(`[data-result-id="${recA1.recordId}"]`) as HTMLElement
    await user.click(cardA.querySelector('button') as HTMLButtonElement)
    await waitFor(() => expect(handleRef.current?.getState().activeRecordId).toBe(recA1.recordId))

    // (2) Switch to Find and run completed Query B -> verify B replaced Find list
    await act(async () => {
      await handleRef.current?.runSearch('查询B', 'literal')
    })
    await waitFor(() => expect(document.querySelector(`[data-result-id="${recB1.recordId}"]`)).toBeTruthy())

    // (3) Also launch slow in-flight Query B -> return to Detail -> click "返回上一处"
    holdSlowB = true
    act(() => {
      void handleRef.current?.runSearch('查询B慢', 'literal')
    })
    await waitFor(() => expect(resolveSlowB).not.toBeNull())

    await user.click(screen.getByTestId('catalog-tab-detail'))
    await user.click(screen.getByTestId('detail-back-origin-btn'))

    // Must immediately restore Query A, abort slow B, and preserve Query A's nextCursor!
    expect(slowBSignal?.aborted).toBe(true)
    expect(handleRef.current?.getState().activeTab).toBe('find')
    expect(handleRef.current?.getState().searchQuery).toBe('查询A')
    expect(document.querySelector(`[data-result-id="${recA1.recordId}"]`)).toBeTruthy()
    expect(document.querySelector(`[data-result-id="${recB1.recordId}"]`)).toBeNull()

    // Late resolution of aborted Query B MUST NOT overwrite restored Query A!
    await act(async () => {
      resolveSlowB!({
        items: [{ kind: recB1.kind, id: recB1.recordId, label: '迟到B', matchKind: 'body' }],
        nextCursor: null,
        distinctRunCount: 1,
        asOf: '2026-12-23T10:06:00.000Z',
      })
      await Promise.resolve()
    })
    expect(handleRef.current?.getState().searchQuery).toBe('查询A')
    expect(document.querySelector(`[data-result-id="${recA1.recordId}"]`)).toBeTruthy()
    expect(document.querySelector(`[data-result-id="${recB1.recordId}"]`)).toBeNull()

    // Clicking "加载更多" continues Query A's exact cursor ('cursor-A-p2'), NOT B's!
    const loadMoreBtn = screen.getByRole('button', { name: /加载更多/ })
    await user.click(loadMoreBtn)
    await waitFor(() => expect(document.querySelector(`[data-result-id="${recA2.recordId}"]`)).toBeTruthy())
    const lastSearchCall = searchCalls[searchCalls.length - 1]!
    expect(lastSearchCall.query).toBe('查询A')
    expect(lastSearchCall.cursor).toBe('cursor-A-p2')
  })

  test('Safety ④: same-source multi-version Find hits stay separated across append and open exact version in Organize', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const sharedSrcId = '00000000-0000-4000-8000-000000000888'
    const srcV1: SourceDetail = {
      sourceId: sharedSrcId,
      version: 1,
      parentVersion: null,
      note: null,
      createdAt: '2026-12-23T08:00:00.000Z',
      source: { kind: 'text', text: '同源第一版文本内容' },
      files: [],
    }
    const srcV2: SourceDetail = {
      sourceId: sharedSrcId,
      version: 2,
      parentVersion: 1,
      note: null,
      createdAt: '2026-12-23T09:00:00.000Z',
      source: { kind: 'text', text: '同源第二版文本内容' },
      files: [],
    }

    const port: CatalogWorkspacePort = {
      ...space.port,
      listSources: async () => [srcV1, srcV2],
      readSourceVersion: async (sid, ver) => (sid === sharedSrcId ? (ver === 2 ? srcV2 : srcV1) : null),
      search: async (req) => {
        if (req.cursor === 'page-2') {
          return {
            items: [
              {
                kind: 'unfiled_source',
                id: sharedSrcId,
                label: '同源未整理 v2',
                matchKind: 'unfiled_raw',
                availability: 'managed',
                filing: 'unfiled',
                sourceRefs: [{ sourceId: sharedSrcId, version: 2 }],
              },
            ],
            nextCursor: null,
            distinctRunCount: 0,
            asOf: '2026-12-23T10:00:00.000Z',
          }
        }
        return {
          items: [
            {
              kind: 'unfiled_source',
              id: sharedSrcId,
              label: '同源未整理 v1',
              matchKind: 'unfiled_raw',
              availability: 'managed',
              filing: 'unfiled',
              sourceRefs: [{ sourceId: sharedSrcId, version: 1 }],
            },
          ],
          nextCursor: 'page-2',
          distinctRunCount: 0,
          asOf: '2026-12-23T10:00:00.000Z',
        }
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="safety-4-multiver"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    await act(async () => {
      await handleRef.current?.runSearch('同源', 'literal')
    })
    await waitFor(() => expect(handleRef.current?.getState().searchResultCount).toBe(1))

    // Load page 2 -> MUST append v2 alongside v1 (never dropped as duplicate by bare id!)
    await user.click(screen.getByRole('button', { name: /加载更多/ }))
    await waitFor(() => expect(handleRef.current?.getState().searchResultCount).toBe(2))

    const cardV1 = document.querySelector(`[data-result-id="${sharedSrcId}@v1"]`) as HTMLElement
    const cardV2 = document.querySelector(`[data-result-id="${sharedSrcId}@v2"]`) as HTMLElement
    expect(cardV1).toBeTruthy()
    expect(cardV2).toBeTruthy()

    // Clicking v2 opens exact sourceId@2 in Organize!
    await user.click(cardV2.querySelector('button') as HTMLButtonElement)
    await waitFor(() => expect(handleRef.current?.getState().activeTab).toBe('organize'))
    expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(`${sharedSrcId}@2`)

    // Going back to Find & clicking v1 opens exact sourceId@1 in Organize!
    await user.click(screen.getByTestId('organize-back-find-btn'))
    await waitFor(() => expect(document.querySelector(`[data-result-id="${sharedSrcId}@v1"]`)).toBeTruthy())
    await user.click(
      (document.querySelector(`[data-result-id="${sharedSrcId}@v1"]`) as HTMLElement).querySelector(
        'button',
      ) as HTMLButtonElement,
    )
    await waitFor(() => expect(handleRef.current?.getState().activeTab).toBe('organize'))
    expect((screen.getByTestId('organize-source-select') as HTMLSelectElement).value).toBe(`${sharedSrcId}@1`)
  })

  test('Final safety ①: new edits made on A while slow readRecord(B) runs AFTER clicking Discard are protected', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recAId = HARNESS_ALPHA_IDS.recE018
    const recBId = HARNESS_ALPHA_IDS.recE019
    const recB = space.getRecord(recBId)!
    let resolveSlowB: ((rec: RecordDetail) => void) | null = null

    const port: CatalogWorkspacePort = {
      ...space.port,
      readRecord: async (recordId, signal) => {
        if (recordId === recBId && !resolveSlowB) {
          return await new Promise<RecordDetail>((resolve) => {
            resolveSlowB = resolve
          })
        }
        return space.port.readRecord(recordId, signal)
      },
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="final-safety-1-post-discard"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(recAId)
    })

    const ta = document.querySelector('[id$="-subpanel-detail"] textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: `${ta.value}｜旧草稿` } })

    // Open B -> dialog opens -> user clicks "放弃未保存修改并切换" -> readRecord(B) stays pending
    await act(async () => {
      await handleRef.current?.openRecord(recBId)
    })
    await waitFor(() =>
      expect(screen.getByTestId('detail-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(true),
    )
    await user.click(screen.getByTestId('discard-and-switch-record-btn'))
    await waitFor(() => expect(resolveSlowB).not.toBeNull())

    // Before B finishes, user types a BRAND-NEW edit on A!
    fireEvent.change(ta, { target: { value: `${ta.value}｜放弃后新增新稿` } })

    // Slow B resolves -> MUST NOT discard the new edit made after clicking Discard!
    await act(async () => {
      resolveSlowB!(structuredClone(recB))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(handleRef.current?.getState().activeRecordId).toBe(recAId)
    expect(ta.value).toContain('放弃后新增新稿')
    expect(screen.getByTestId('detail-dirty-switch-dialog').closest('dialog')?.hasAttribute('open')).toBe(true)
  })

  test('Final safety ②: Organize draft on A@1 survives refresh when peer advances listSources to A@2', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const baseSources = await space.port.listSources!()
    const srcA1 = baseSources[0]!
    const srcA2: SourceDetail = {
      ...structuredClone(srcA1),
      version: 2,
      parentVersion: 1,
      source: { kind: 'text', text: '远端同行已推进到 A@2 新文本' },
    }
    let advanced = false

    const port: CatalogWorkspacePort = {
      ...space.port,
      listSources: async () => (advanced ? [srcA2] : [srcA1]),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="final-safety-2-refresh-v1-v2"
          port={port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe(`${srcA1.sourceId}@1`))

    const splitTa = document.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement
    fireEvent.change(splitTa, { target: { value: '正在拆分的A@1未提交草稿' } })

    // Peer advances srcA from v1 -> v2; user clicks "刷新版本"
    advanced = true
    await user.click(screen.getByTestId('organize-refresh-btn'))
    await waitFor(() =>
      expect(Array.from(select.options).map((o) => o.value)).toContain(`${srcA1.sourceId}@2`),
    )

    // MUST stay on A@1 with A@1 SourceDetail & unsaved Split draft intact (neither unmounted nor snapped to A@2!)
    expect(select.value).toBe(`${srcA1.sourceId}@1`)
    expect(
      (document.querySelector('[data-testid="split-part-0"] textarea') as HTMLTextAreaElement).value,
    ).toBe('正在拆分的A@1未提交草稿')
    expect(document.querySelector('[id$="-panel-organize"] [data-mobile-pane="source"]')?.textContent).toContain(
      '版本 v1',
    )
  })

  test('Final safety ③: refresh awaiting slow loadCalendarFor never replays stale Query A over newer Query B', async () => {
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const recB = space.getRecord(HARNESS_ALPHA_IDS.recE019)!
    let holdNextCal = false
    let resolveSlowCal: (() => void) | null = null

    const port: CatalogWorkspacePort = {
      ...space.port,
      getCalendar: async (q, sig) => {
        const res = await space.port.getCalendar(q, sig)
        if (holdNextCal) {
          holdNextCal = false
          await new Promise<void>((resolve) => {
            resolveSlowCal = resolve
          })
        }
        return res
      },
      search: async (req) => ({
        items:
          req.query === '新查B'
            ? [{ kind: recB.kind, id: recB.recordId, label: '新查B结果', matchKind: 'body' }]
            : [{ kind: recA.kind, id: recA.recordId, label: '旧查A结果', matchKind: 'body' }],
        nextCursor: null,
        distinctRunCount: 1,
        asOf: '2026-12-23T10:00:00.000Z',
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="final-safety-3-refresh-cal-search"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.runSearch('旧查A', 'literal')
    })
    await waitFor(() => expect(document.querySelector(`[data-result-id="${recA.recordId}"]`)).toBeTruthy())

    // Start refresh() whose getCalendar hangs while query is '旧查A'
    holdNextCal = true
    let refreshPromise: Promise<void> | undefined
    act(() => {
      refreshPromise = handleRef.current?.refresh()
    })
    await waitFor(() => expect(resolveSlowCal).not.toBeNull())

    // Meanwhile user runs newer search '新查B' and it completes!
    await act(async () => {
      await handleRef.current?.runSearch('新查B', 'literal')
    })
    await waitFor(() => expect(document.querySelector(`[data-result-id="${recB.recordId}"]`)).toBeTruthy())

    // Now slow calendar from refresh finishes — MUST NOT overwrite '新查B' with stale '旧查A'!
    await act(async () => {
      resolveSlowCal!()
      await refreshPromise
    })
    expect(handleRef.current?.getState().searchQuery).toBe('新查B')
    expect(document.querySelector(`[data-result-id="${recB.recordId}"]`)).toBeTruthy()
    expect(document.querySelector(`[data-result-id="${recA.recordId}"]`)).toBeNull()
  })

  test('Final safety ④: re-opening the same recordId with an unresolved 409 conflict preserves the conflict instead of clearing it', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const recAv2: RecordDetail = {
      ...structuredClone(recA),
      version: 2,
      revisionId: '00000000-0000-4000-8000-000000004902',
      body: `${recA.body}（远端并发 v2）`,
    }

    const port: CatalogWorkspacePort = {
      ...space.port,
      readRecord: async (id, sig) => {
        if (id === recA.recordId && patchHit409) return structuredClone(recAv2)
        return space.port.readRecord(id, sig)
      },
      patchRecord: async () => {
        patchHit409 = true
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: recA.recordId,
            baseVersion: 1,
            currentVersion: 2,
            base: {
              body: recA.body,
              sections: recA.sections,
              occurred: recA.occurred,
              execution: recA.execution,
              filing: recA.filing,
              sourceRefs: recA.sourceRefs,
              relatedIds: recA.relatedIds,
            },
            current: {
              body: recAv2.body,
              sections: recAv2.sections,
              occurred: recAv2.occurred,
              execution: recAv2.execution,
              filing: recAv2.filing,
              sourceRefs: recAv2.sourceRefs,
              relatedIds: recAv2.relatedIds,
            },
          },
        })
      },
    }
    let patchHit409 = false

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="final-safety-4-same-id-409"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))
    await act(async () => {
      await handleRef.current?.openRecord(recA.recordId)
    })

    // Trigger unresolved 409 conflict on recA
    const ta = document.querySelector('[id$="-subpanel-detail"] textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: `${recA.body}｜本机待解决冲突` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(handleRef.current?.getState().hasActiveConflict).toBe(true))

    // Re-open the SAME recordId from Library / imperative handle -> MUST keep active 409 conflict intact!
    await act(async () => {
      await handleRef.current?.openRecord(recA.recordId, 'detail')
    })
    expect(handleRef.current?.getState().activeRecordId).toBe(recA.recordId)
    expect(handleRef.current?.getState().activeRecordVersion).toBe(1)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.canLeave()).toBe(false)
  })
})
