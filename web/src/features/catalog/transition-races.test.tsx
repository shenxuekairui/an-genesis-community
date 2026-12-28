/**
 * @vitest-environment jsdom
 */
import { StrictMode, createRef } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { FindSearchRequest } from '../../views/find/index.ts'
import { CatalogWorkspace } from './CatalogWorkspace.tsx'
import { createSyntheticBrowserCatalogSpace, HARNESS_ALPHA_IDS } from './harness.ts'
import type {
  CatalogRevisionRecord,
  CatalogSearchPageResult,
  CatalogWorkspaceHandle,
  CatalogWorkspacePort,
  CatalogWorkspaceTab,
} from './types.ts'

afterEach(() => {
  cleanup()
})

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('A06 CatalogWorkspace async transition & state races (behavioral negative suite)', () => {
  test('[RACE-1] Clean A -> pending readRecord(B) -> return to A and edit -> resolving B MUST NOT discard A unsaved edits', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recB = space.getRecord(HARNESS_ALPHA_IDS.recE019)!
    const pendingReadB = makeDeferred<RecordDetail>()

    const port: CatalogWorkspacePort = {
      ...space.port,
      readRecord: vi.fn((recordId, signal) => {
        if (recordId === HARNESS_ALPHA_IDS.recE019) {
          return pendingReadB.promise
        }
        return space.port.readRecord(recordId, signal)
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-1-clean-a-to-pending-b"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // 1. Open Record A (E-018) cleanly in Detail (no edits yet)
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() =>
      expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018),
    )

    // 2. Switch to Library and start opening Record B (E-019) while A is clean -> readRecord(B) stays pending
    await user.click(screen.getByTestId('catalog-tab-library'))
    let openBPromise: Promise<void> | undefined
    act(() => {
      openBPromise = handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'detail')
    })
    await waitFor(() =>
      expect(port.readRecord).toHaveBeenCalledWith(
        HARNESS_ALPHA_IDS.recE019,
        expect.anything(),
      ),
    )

    // 3. While readRecord(B) is still pending, user returns to Detail A and enters unsaved edits
    await user.click(screen.getByTestId('catalog-tab-detail'))
    const detailPanel = screen.getByTestId('record-detail-view')
    const bodyTa = detailPanel.querySelector('textarea') as HTMLTextAreaElement
    const editedBodyA = `${bodyTa.value}｜B加载期间回A新写未保存内容`
    fireEvent.change(bodyTa, { target: { value: editedBodyA } })
    expect(bodyTa.value).toBe(editedBodyA)

    // 4. Now release pending readRecord(B)
    await act(async () => {
      pendingReadB.resolve(structuredClone(recB))
      await openBPromise
      await Promise.resolve()
      await Promise.resolve()
    })

    // EXPECTED: Late resolution of B MUST NOT silently overwrite Detail with B or discard A's unsaved edit!
    expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018)
    const activeTa = screen
      .getByTestId('record-detail-view')
      .querySelector('textarea') as HTMLTextAreaElement
    expect(activeTa.value).toContain('B加载期间回A新写未保存内容')
  })

  test('[RACE-2A] Unsaved Organize Split draft MUST NOT be silently unmounted/discarded when switching source dropdown', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-2a-organize-select-switch"
          port={space.port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    const options = Array.from(select.options).map((o) => o.value)
    expect(options.length).toBeGreaterThanOrEqual(2)
    const firstSourceKey = options[0]!
    const secondSourceKey = options[1]!

    // Enter unsaved Split draft on source 1
    const partBody = document.querySelector(
      '[data-testid="split-part-0"] textarea',
    ) as HTMLTextAreaElement
    const draftMarker = '未提交拆分草稿-下拉切换来源不得静默丢弃'
    fireEvent.change(partBody, { target: { value: draftMarker } })
    expect(partBody.value).toBe(draftMarker)

    // Attempt to switch source dropdown to source 2
    await user.selectOptions(select, secondSourceKey)

    // EXPECTED: Either guarded (dialog blocks switch while keeping source 1 + draft intact)
    // OR per-source draft preservation keeps draft when switching back to source 1.
    const guardDialog = document.querySelector('[role="dialog"], [role="alertdialog"]')
    if (guardDialog && select.value === firstSourceKey) {
      const currentTa = document.querySelector(
        '[data-testid="split-part-0"] textarea',
      ) as HTMLTextAreaElement
      expect(currentTa.value).toContain(draftMarker)
    } else {
      await user.selectOptions(select, firstSourceKey)
      const returnedTa = document.querySelector(
        '[data-testid="split-part-0"] textarea',
      ) as HTMLTextAreaElement
      expect(returnedTa.value).toContain(draftMarker)
    }
  })

  test('[RACE-2B] Unsaved Organize Split draft MUST NOT be silently unmounted/discarded when jumping from Find unfiled_source hit', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const handleRef = createRef<CatalogWorkspaceHandle | null>()

    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-2b-find-unfiled-jump"
          port={space.port}
          initialTab="organize"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    const select = screen.getByTestId('organize-source-select') as HTMLSelectElement
    const initialSourceKey = select.value
    expect(initialSourceKey).toBe(`${HARNESS_ALPHA_IDS.srcQuickNote}@1`)

    // Enter unsaved Split draft on srcQuickNote@1
    const partBody = document.querySelector(
      '[data-testid="split-part-0"] textarea',
    ) as HTMLTextAreaElement
    const draftMarker = '未提交拆分草稿-查找未整理跳转不得静默丢弃'
    fireEvent.change(partBody, { target: { value: draftMarker } })
    expect(partBody.value).toBe(draftMarker)

    // Switch to Find, search unfiled image source (srcRawImage@1), and jump to Organize
    await user.click(screen.getByTestId('catalog-tab-find'))
    await act(async () => {
      await handleRef.current?.runSearch('plate-b-raw-scan.png', 'smart')
    })

    const unfiledCard = document.querySelector(
      `[data-result-id="${HARNESS_ALPHA_IDS.srcRawImage}"]`,
    ) as HTMLElement
    expect(unfiledCard).not.toBeNull()
    await user.click(within(unfiledCard).getByRole('button', { name: /查看原图|查看原件/ }))

    // EXPECTED: Either guarded (dialog blocks silent switch & preserves srcQuickNote draft)
    // OR switching back to initialSourceKey still preserves the unsaved Split draft.
    const guardDialog = document.querySelector('[role="dialog"], [role="alertdialog"]')
    const selectAfter = screen.getByTestId('organize-source-select') as HTMLSelectElement
    if (guardDialog && selectAfter.value === initialSourceKey) {
      const currentTa = document.querySelector(
        '[data-testid="split-part-0"] textarea',
      ) as HTMLTextAreaElement
      expect(currentTa.value).toContain(draftMarker)
    } else {
      await user.selectOptions(selectAfter, initialSourceKey)
      const returnedTa = document.querySelector(
        '[data-testid="split-part-0"] textarea',
      ) as HTMLTextAreaElement
      expect(returnedTa.value).toContain(draftMarker)
    }
  })

  test('[RACE-3] Stale 409 waiting on listRecordRevisions across A -> B -> A reopen of same recordId MUST NEVER inject old conflict into freshly reopened A', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recA = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const pendingConflictRevisions = makeDeferred<readonly CatalogRevisionRecord[]>()
    let patchAttempted = false
    let holdNextConflictRevisions = false

    const origListRevs = space.port.listRecordRevisions!
    const port: CatalogWorkspacePort = {
      ...space.port,
      patchRecord: vi.fn(async (recordId, patch, signal) => {
        if (recordId === HARNESS_ALPHA_IDS.recE018 && !patchAttempted) {
          patchAttempted = true
          holdNextConflictRevisions = true
          throw Object.assign(new Error('VERSION_CONFLICT'), {
            code: 'VERSION_CONFLICT',
            details: {
              targetId: recordId,
              baseVersion: patch.baseVersion,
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
                body: `${recA.body}（远端并发修改 v2）`,
                sections: recA.sections,
                occurred: recA.occurred,
                execution: recA.execution,
                filing: recA.filing,
                sourceRefs: recA.sourceRefs,
                relatedIds: recA.relatedIds,
              },
            },
          })
        }
        return space.port.patchRecord!(recordId, patch, signal)
      }),
      listRecordRevisions: vi.fn((recordId, signal) => {
        if (recordId === HARNESS_ALPHA_IDS.recE018 && holdNextConflictRevisions) {
          holdNextConflictRevisions = false
          return pendingConflictRevisions.promise
        }
        return origListRevs(recordId, signal)
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-3-old-409-a-b-a"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // 1. Open A (E-018), edit body, submit save -> 409 triggers pending listRecordRevisions(A)
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    const taA = screen
      .getByTestId('record-detail-view')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(taA, { target: { value: `${taA.value}｜旧会话编辑触发409` } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(patchAttempted).toBe(true))
    // Wait until 409 catch block invokes listRecordRevisions(A)
    await waitFor(() =>
      expect(port.listRecordRevisions).toHaveBeenCalledTimes(2),
    )

    // 2. While old 409's listRecordRevisions(A) is still pending: switch A -> B (discarding old dirty edit)
    await act(async () => {
      void handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE019, 'detail')
    })
    const discardBtn = screen.queryByRole('button', { name: /放弃未保存修改并切换/ })
    if (discardBtn) {
      await user.click(discardBtn)
    }
    await waitFor(() =>
      expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE019),
    )

    // 3. Switch B -> A (freshly reopen SAME recordId A, clean!)
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    await waitFor(() =>
      expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018),
    )
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)

    // 4. Now release the stale listRecordRevisions(A) from the old 409!
    await act(async () => {
      pendingConflictRevisions.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })

    // EXPECTED: Freshly reopened A MUST NOT receive the stale 409 conflict, conflict tab switch, or error alert!
    expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(handleRef.current?.getState().detailSubTab).toBe('detail')
    expect(screen.queryByTestId('catalog-error-alert')).toBeNull()
  })

  test('[RACE-4] Save v2 waiting on ancillary read while local refreshes to v3 MUST NEVER allow late v2 to overwrite v3', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const recV1 = space.getRecord(HARNESS_ALPHA_IDS.recE018)!
    const recV2: RecordDetail = {
      ...structuredClone(recV1),
      version: 2,
      revisionId: '90000000-0000-4000-8000-000000000402',
      body: 'E-018 本地保存 v2（迟到不可覆盖 v3）',
      modifiedAt: '2026-12-23T10:02:00.000Z',
    }
    const recV3: RecordDetail = {
      ...structuredClone(recV1),
      version: 3,
      revisionId: '90000000-0000-4000-8000-000000000403',
      body: 'E-018 远端最新 v3（必须保留不可回退）',
      modifiedAt: '2026-12-23T10:03:00.000Z',
    }

    const pendingV2Ancillary = makeDeferred<readonly CatalogRevisionRecord[]>()
    const pendingPostSaveList = makeDeferred<Awaited<ReturnType<CatalogWorkspacePort['listRecords']>>>()
    let holdV2Ancillary = false
    let serverAtV3 = false
    let holdNextListRecords = false
    const origListRevs = space.port.listRecordRevisions!
    const origListRecords = space.port.listRecords
    const origReadRecord = space.port.readRecord

    const port: CatalogWorkspacePort = {
      ...space.port,
      listRecords: vi.fn(async (q, sig) => {
        if (holdNextListRecords) {
          return pendingPostSaveList.promise
        }
        const res = await origListRecords(q, sig)
        if (!serverAtV3) return res
        return {
          ...res,
          items: res.items.map((r) =>
            r.recordId === HARNESS_ALPHA_IDS.recE018 ? structuredClone(recV3) : r,
          ),
        }
      }),
      readRecord: vi.fn(async (id, sig) => {
        if (id === HARNESS_ALPHA_IDS.recE018 && serverAtV3) {
          return structuredClone(recV3)
        }
        return origReadRecord(id, sig)
      }),
      patchRecord: vi.fn(async () => {
        holdV2Ancillary = true
        return structuredClone(recV2)
      }),
      listRecordRevisions: vi.fn((recordId, sig) => {
        if (recordId === HARNESS_ALPHA_IDS.recE018 && holdV2Ancillary) {
          holdV2Ancillary = false
          return pendingV2Ancillary.promise
        }
        return origListRevs(recordId, sig)
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-4-save-v2-vs-refresh-v3"
          port={port}
          initialTab="library"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // 1. Open Record A at v1, edit body, and save -> patchRecord returns v2, then awaits ancillary listRecordRevisions
    await act(async () => {
      await handleRef.current?.openRecord(HARNESS_ALPHA_IDS.recE018, 'detail')
    })
    const ta = screen
      .getByTestId('record-detail-view')
      .querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: recV2.body } })
    await user.click(screen.getByTestId('save-record-btn'))
    await waitFor(() => expect(port.patchRecord).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(port.listRecordRevisions).toHaveBeenCalledTimes(2))

    // 2. While v2 ancillary read is still pending, server advances to v3 and local refreshes to v3
    serverAtV3 = true
    await act(async () => {
      await handleRef.current?.refresh()
    })
    await waitFor(() => expect(handleRef.current?.getState().activeRecordVersion).toBe(3))

    // Hold any subsequent background listRecords so we observe the direct commit of the late v2 save
    holdNextListRecords = true

    // 3. Now release the late ancillary read from the earlier v2 save and let its full chain flush!
    await act(async () => {
      pendingV2Ancillary.resolve([])
      await new Promise((r) => setTimeout(r, 40))
    })

    // EXPECTED: Local activeRecord MUST stay at v3 and NEVER be downgraded/overwritten by late v2!
    expect(handleRef.current?.getState().activeRecordVersion).toBe(3)
    const detailHeading = document.querySelector('[id$="-panel-detail"] h2')
    expect(detailHeading?.textContent).toContain('v3')
    expect(document.body.textContent).not.toContain('已保存修订 v2')
  })

  test('[RACE-5] Search A -> open Detail -> top-bar search B -> return to Detail -> click Back to Origin MUST NEVER display query A with B results or B pagination cursor', async () => {
    const user = userEvent.setup()
    const space = createSyntheticBrowserCatalogSpace('alpha')
    const searchCalls: FindSearchRequest[] = []

    const pageA1: CatalogSearchPageResult = {
      items: [
        {
          kind: 'experiment',
          id: HARNESS_ALPHA_IDS.recE018,
          code: 'E-018',
          label: '结果A-第一页-E018',
          matchKind: 'title',
          snippet: '查询A命中片段第一页',
          availability: 'managed',
          filing: 'archived',
          execution: 'ended',
        },
      ],
      nextCursor: 'cursor-A-page2',
      distinctRunCount: 1,
      totalMatched: 2,
      asOf: '2026-12-23T10:00:00.000Z',
    }
    const pageA2: CatalogSearchPageResult = {
      items: [
        {
          kind: 'experiment',
          id: HARNESS_ALPHA_IDS.recUndated,
          code: 'E-020',
          label: '结果A-第二页-E020',
          matchKind: 'title',
          snippet: '查询A命中片段第二页',
          availability: 'managed',
          filing: 'unfiled',
          execution: 'draft',
        },
      ],
      nextCursor: null,
      distinctRunCount: 1,
      totalMatched: 2,
      asOf: '2026-12-23T10:00:00.000Z',
    }
    const pageB1: CatalogSearchPageResult = {
      items: [
        {
          kind: 'experiment',
          id: HARNESS_ALPHA_IDS.recE019,
          code: 'E-019',
          label: '结果B-第一页-E019',
          matchKind: 'title',
          snippet: '查询B命中片段第一页',
          availability: 'managed',
          filing: 'archived',
          execution: 'ended',
        },
      ],
      nextCursor: 'cursor-B-page2',
      distinctRunCount: 1,
      totalMatched: 2,
      asOf: '2026-12-23T10:05:00.000Z',
    }
    const pageB2: CatalogSearchPageResult = {
      items: [
        {
          kind: 'experiment',
          id: HARNESS_ALPHA_IDS.recQuickParent,
          code: 'E-021',
          label: '结果B-第二页-E021',
          matchKind: 'title',
          snippet: '查询B命中片段第二页',
          availability: 'managed',
          filing: 'partial',
          execution: 'draft',
        },
      ],
      nextCursor: null,
      distinctRunCount: 1,
      totalMatched: 2,
      asOf: '2026-12-23T10:05:00.000Z',
    }

    const port: CatalogWorkspacePort = {
      ...space.port,
      search: vi.fn(async (req) => {
        searchCalls.push(structuredClone(req))
        const q = req.query.trim()
        if (q === 'A') {
          return req.cursor === 'cursor-A-page2' ? pageA2 : pageA1
        }
        if (q === 'B') {
          return req.cursor === 'cursor-B-page2' ? pageB2 : pageB1
        }
        return {
          items: [],
          nextCursor: null,
          distinctRunCount: 0,
          totalMatched: 0,
          asOf: '2026-12-23T10:00:00.000Z',
        }
      }),
    }

    const handleRef = createRef<CatalogWorkspaceHandle | null>()
    render(
      <StrictMode>
        <CatalogWorkspace
          scopeKey="race-5-find-a-b-back-origin"
          port={port}
          initialTab="find"
          todayDate="2026-12-23"
          embedInShell={false}
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await waitFor(() => expect(handleRef.current?.getState().recordCount).toBe(4))

    // 1. Search "A" and open Record A's Detail from Find
    await act(async () => {
      await handleRef.current?.runSearch('A', 'smart')
    })
    const cardA = document.querySelector(`[data-result-id="${HARNESS_ALPHA_IDS.recE018}"]`) as HTMLElement
    expect(cardA).not.toBeNull()
    await user.click(cardA.querySelector('button') as HTMLButtonElement)
    const openDetailBtn = screen.queryByRole('button', { name: '打开条目详情' })
    if (openDetailBtn) {
      await user.click(openDetailBtn)
    }
    await waitFor(() =>
      expect(handleRef.current?.getState().activeRecordId).toBe(HARNESS_ALPHA_IDS.recE018),
    )

    // 2. Switch to Find via top workspace tab bar and search "B"
    await user.click(screen.getByTestId('catalog-tab-find'))
    await act(async () => {
      await handleRef.current?.runSearch('B', 'smart')
    })
    expect(document.querySelector(`[data-result-id="${HARNESS_ALPHA_IDS.recE019}"]`)).not.toBeNull()

    // 3. Switch back to Detail via top workspace tab bar, then click "返回上一处"
    await user.click(screen.getByTestId('catalog-tab-detail'))
    expect(handleRef.current?.getState().activeTab).toBe('detail')
    searchCalls.length = 0
    await user.click(screen.getByTestId('detail-back-origin-btn'))
    await waitFor(() => expect(handleRef.current?.getState().activeTab).toBe('find'))

    // Give any async re-search triggered by Back-to-Origin a chance to settle
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // EXPECTED: Search input, displayed result list, and pagination cursor MUST be strictly consistent!
    // Specifically, query "A" MUST NEVER display query B's items (结果B-第一页-E019) or paginate with cursor-B-page2!
    const findPanel = document.querySelector('[id$="-panel-find"]') as HTMLElement
    const searchInput = findPanel.querySelector('input[type="search"]') as HTMLInputElement
    expect(searchInput.value).toBe('A')
    expect(findPanel.textContent).toContain('结果A-第一页-E018')
    expect(findPanel.textContent).not.toContain('结果B-第一页-E019')

    const loadMoreBtn = screen.queryByRole('button', { name: /加载更多结果/ })
    if (loadMoreBtn) {
      searchCalls.length = 0
      await user.click(loadMoreBtn)
      await waitFor(() => expect(searchCalls.length).toBeGreaterThanOrEqual(1))
      expect(searchCalls[0]?.query).toBe('A')
      expect(searchCalls[0]?.cursor).toBe('cursor-A-page2')
      expect(searchCalls[0]?.cursor).not.toBe('cursor-B-page2')
    }
  })
})

async function leaveDuringReload(via: 'back' | 'click' | 'keyboard') {
  const space = createSyntheticBrowserCatalogSpace('alpha')
  const id = HARNESS_ALPHA_IDS.recE018
  const delayed = makeDeferred<RecordDetail>()
  let waiting = false
  let inFlight: AbortSignal | undefined
  const port: CatalogWorkspacePort = { ...space.port, readRecord(recordId, signal) {
    if (!waiting || recordId !== id) return space.port.readRecord(recordId, signal)
    inFlight = signal
    return delayed.promise
  } }
  const ref = createRef<CatalogWorkspaceHandle | null>()
  render(<CatalogWorkspace scopeKey="ac07-back" port={port} initialTab="library" todayDate="2026-12-23"
    embedInShell={false} controllerRef={ref} />)
  await waitFor(() => expect(ref.current?.getState().recordCount).toBe(4))
  const open = () => fireEvent.click(within(document.querySelector<HTMLElement>('[data-record-id="' + id + '"]')!)
    .getByRole('button', { name: /^打开详情/ }))
  open()
  fireEvent.click(await screen.findByTestId('detail-back-origin-btn'))
  await waitFor(() => expect(ref.current?.getState().activeTab).toBe('library'))
  waiting = true
  open()
  const back = await screen.findByTestId('detail-back-origin-btn')
  expect(inFlight).toBeDefined()
  expect(ref.current?.getState().activeTab).toBe('detail')
  const target = via === 'click' ? 'calendar' : 'library'
  const destination = screen.getByTestId('catalog-tab-' + target)
  if (via === 'back') fireEvent.click(back)
  else if (via === 'click') fireEvent.click(destination)
  else {
    const detail = screen.getByTestId('catalog-tab-detail')
    detail.focus()
    fireEvent.keyDown(detail, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(destination)
  }
  expect(ref.current?.getState().activeTab).toBe(target)
  await act(async () => delayed.resolve(space.getRecord(id)!))
  expect(ref.current?.getState().activeTab).toBe(target)
  expect(destination.getAttribute('aria-selected')).toBe('true')
  expect(inFlight?.aborted).toBe(true)
}

test('AC07 returning while the same record reloads keeps its origin open after the delayed response', () => {
  return leaveDuringReload('back')
})

test('AC07 clicking the calendar tab during a same-record reload keeps the calendar selected', () => {
  return leaveDuringReload('click')
})

test('AC07 arrow navigation during a same-record reload keeps the selected tab open', () => {
  return leaveDuringReload('keyboard')
})

// The record list alongside the workspace can open a record from any tab. Its
// first read leaves that tab interactive until the record and evidence arrive.
async function firstDetailRead(initialTab: CatalogWorkspaceTab = 'library', embedInShell = false) {
  const space = createSyntheticBrowserCatalogSpace('alpha')
  const id = HARNESS_ALPHA_IDS.recE018
  const delayed = makeDeferred<RecordDetail>()
  let inFlight: AbortSignal | undefined
  const port: CatalogWorkspacePort = { ...space.port, readRecord(recordId, signal) {
    if (recordId !== id) return space.port.readRecord(recordId, signal)
    inFlight = signal
    return delayed.promise
  } }
  const ref = createRef<CatalogWorkspaceHandle | null>()
  render(<CatalogWorkspace scopeKey="ac07-new" port={port} initialTab={initialTab} todayDate="2026-12-23"
    embedInShell={embedInShell} controllerRef={ref} />)
  await waitFor(() => expect(ref.current?.getState()).toMatchObject({ recordCount: 4, loading: false }))
  const handle = ref.current!
  let pending: Promise<void>
  const open = () => {
    pending = handle.openRecord(id)
    expect(inFlight).toBeDefined()
  }
  const release = async () => {
    await act(async () => {
      delayed.resolve(space.getRecord(id)!)
      await pending
    })
    return inFlight?.aborted
  }
  const finish = async (tab: CatalogWorkspaceTab) => {
    expect(handle.getState()).toMatchObject({ activeTab: tab, activeRecordId: null })
    const aborted = await release()
    expect(handle.getState()).toMatchObject({ activeTab: tab, activeRecordId: null, loading: false })
    expect(aborted).toBe(true)
    expect(screen.getByTestId('catalog-tab-' + tab).getAttribute('aria-selected')).toBe('true')
  }
  return { handle, open, finish, release }
}

const imageQuery = 'plate-b-raw-scan.png'

test('AC07 host search supersedes opening a different record even before the pending read renders', async () => {
  const { handle, open, finish } = await firstDetailRead()
  await act(async () => {
    open()
    await handle.runSearch(imageQuery)
  })
  await finish('find')
  expect(handle.getState().searchQuery).toBe(imageQuery)
  expect(document.querySelector('[data-result-id="' + HARNESS_ALPHA_IDS.srcRawImage + '"]')).not.toBeNull()
})

test('AC07 a search submitted inside Find supersedes the open from the record list', async () => {
  const { handle, open, finish } = await firstDetailRead('find')
  act(open)
  const field = screen.getByRole('searchbox', { name: '关键词、实验编号或文件名' })
  fireEvent.change(field, { target: { value: imageQuery } })
  fireEvent.click(screen.getByRole('button', { name: '查找' }))
  await waitFor(() => expect(handle.getState().searchResultCount).toBeGreaterThan(0))
  await finish('find')
  expect(handle.getState().searchQuery).toBe(imageQuery)
})

test('AC07 inspecting an unfiled image from Find supersedes opening a record', async () => {
  const { handle, open, finish } = await firstDetailRead('find')
  await act(async () => { await handle.runSearch(imageQuery) })
  act(open)
  const card = document.querySelector<HTMLElement>('[data-result-id="' + HARNESS_ALPHA_IDS.srcRawImage + '"]')!
  fireEvent.click(within(card).getByRole('button', { name: /查看原图|查看原件/ }))
  await finish('organize')
  expect(handle.getState().organizeSourceId).toBe(HARNESS_ALPHA_IDS.srcRawImage)
})

test('AC07 browsing by topic from Calendar supersedes opening a record', async () => {
  const { open, finish } = await firstDetailRead('calendar')
  act(open)
  fireEvent.click(screen.getByRole('button', { name: '按课题浏览' }))
  await finish('library')
})

test('AC07 opening a specific source for organizing supersedes opening a record', async () => {
  const { handle, open, finish } = await firstDetailRead()
  act(open)
  act(() => handle.openOrganize(HARNESS_ALPHA_IDS.srcRawImage))
  await finish('organize')
  expect(handle.getState().organizeSourceId).toBe(HARNESS_ALPHA_IDS.srcRawImage)
})

test('AC07 embedded sidebar navigation supersedes opening a record', async () => {
  const { open, finish } = await firstDetailRead('library', true)
  act(open)
  const sidebar = screen.getByRole('navigation', { name: '主导航' })
  fireEvent.click(within(sidebar).getByRole('button', { name: '每日记录' }))
  await finish('calendar')
})

test('AC07 embedded mobile Find navigation supersedes opening a record', async () => {
  const { open, finish } = await firstDetailRead('library', true)
  act(open)
  const bottomBar = screen.getByRole('navigation', { name: '移动端主导航' })
  fireEvent.click(within(bottomBar).getByRole('button', { name: '查找' }))
  await finish('find')
})

test('AC07 embedded top search supersedes opening a record', async () => {
  const { handle, open, finish } = await firstDetailRead('library', true)
  act(open)
  const form = screen.getByRole('search')
  fireEvent.change(within(form).getByRole('searchbox'), { target: { value: imageQuery } })
  fireEvent.click(within(form).getByRole('button', { name: '查找' }))
  await waitFor(() => expect(handle.getState().searchResultCount).toBeGreaterThan(0))
  await finish('find')
  expect(handle.getState().searchQuery).toBe(imageQuery)
})

test('AC07 a delayed conflict merge receipt updates the editor without navigating away from Calendar', async () => {
  const space = createSyntheticBrowserCatalogSpace('alpha')
  const id = HARNESS_ALPHA_IDS.recE018
  const delayed = makeDeferred<void>()
  let mergeRequest: AbortSignal | undefined
  const port: CatalogWorkspacePort = {
    ...space.port,
    async patchRecord(recordId, patch, signal) {
      const receipt = await space.port.patchRecord!(recordId, patch, signal)
      if (recordId === id && patch.baseVersion === 2) {
        mergeRequest = signal
        await delayed.promise
      }
      return receipt
    },
  }
  const ref = createRef<CatalogWorkspaceHandle | null>()
  render(<CatalogWorkspace scopeKey="ac07-merge" port={port} initialTab="library" todayDate="2026-12-23"
    embedInShell={false} controllerRef={ref} />)
  await waitFor(() => expect(ref.current?.getState().recordCount).toBe(4))
  await act(async () => { await ref.current!.openRecord(id) })
  space.injectNextPatchVersionConflict()
  const body = () => document.querySelector<HTMLTextAreaElement>('[data-testid="record-detail-view"] textarea')!
  fireEvent.change(body(), { target: { value: body().value + '（本机编辑）' } })
  fireEvent.click(screen.getByTestId('save-record-btn'))
  await waitFor(() => expect(ref.current!.getState().hasActiveConflict).toBe(true))
  fireEvent.click(document.querySelector<HTMLButtonElement>('[data-choice-btn="body:custom"]')!)
  const merged = 'E-018 核对本机与远端后的合并正文'
  fireEvent.change(document.querySelector<HTMLTextAreaElement>('[id$="-custom-body"]')!, { target: { value: merged } })
  fireEvent.click(screen.getByTestId('submit-merge-btn'))
  await waitFor(() => expect(mergeRequest).toBeDefined())
  fireEvent.click(screen.getByTestId('catalog-tab-calendar'))
  expect(ref.current!.getState()).toMatchObject({ activeTab: 'calendar', hasActiveConflict: true })
  expect(ref.current!.canLeave()).toBe(false)
  await act(async () => delayed.resolve())
  await waitFor(() => expect(ref.current!.getState()).toMatchObject({
    activeRecordVersion: 3, hasActiveConflict: false,
  }))
  expect(mergeRequest?.aborted).toBe(false)
  expect(ref.current!.getState().activeTab).toBe('calendar')
  fireEvent.click(screen.getByTestId('catalog-tab-detail'))
  expect(body().value).toBe(merged)
})

test('AC07 selecting undated records supersedes the pending first detail open', async () => {
  const { open, finish } = await firstDetailRead('calendar')
  act(open)
  const undated = screen.getByRole('tab', { name: /日期待补/ })
  fireEvent.click(undated)
  await finish('calendar')
  expect(undated.getAttribute('aria-selected')).toBe('true')
})

test('AC07 choosing another day supersedes the pending first detail open', async () => {
  const { handle, open, finish } = await firstDetailRead('calendar')
  act(open)
  fireEvent.click(document.querySelector('button[data-date="2026-12-24"]')!)
  await finish('calendar')
  expect(handle.getState().calendarDate).toBe('2026-12-24')
})

test('AC07 changing month supersedes the pending first detail open', async () => {
  const { handle, open, finish } = await firstDetailRead('calendar')
  act(open)
  fireEvent.click(screen.getByRole('button', { name: '下个月' }))
  await finish('calendar')
  expect(handle.getState().calendarMonth).toBe('2027-01')
})

test('AC07 switching calendar topic supersedes the pending first detail open', async () => {
  const { open, finish } = await firstDetailRead('calendar')
  const topic = screen.getByRole('combobox', { name: '课题筛选' }) as HTMLSelectElement
  act(open)
  fireEvent.change(topic, { target: { value: '电化学课题' } })
  await finish('calendar')
  expect(topic.value).toBe('电化学课题')
})

test('AC07 changing library folder supersedes the pending first detail open', async () => {
  const { handle, open, finish } = await firstDetailRead()
  act(open)
  fireEvent.click(screen.getByRole('button', { name: /^系列对照/ }))
  await finish('library')
  expect(handle.getState().selectedFolderId).toBe(HARNESS_ALPHA_IDS.folderSeries)
})

test('AC07 a local library text filter supersedes the pending first detail open', async () => {
  const { open, finish } = await firstDetailRead()
  act(open)
  const input = screen.getByRole('searchbox', { name: '目录内筛选' }) as HTMLInputElement
  fireEvent.change(input, { target: { value: 'E-019' } })
  await finish('library')
  expect(input.value).toBe('E-019')
})

test('AC07 a library record type filter supersedes the pending first detail open', async () => {
  const { open, finish } = await firstDetailRead()
  act(open)
  const kind = screen.getByRole('combobox', { name: '记录类型' }) as HTMLSelectElement
  fireEvent.change(kind, { target: { value: 'experiment' } })
  await finish('library')
  expect(kind.value).toBe('experiment')
})

test('AC07 moving calendar focus, scrolling and refreshing data keep the pending first detail open', async () => {
  const { handle, open, release } = await firstDetailRead('calendar')
  act(open)
  const day = document.querySelector<HTMLButtonElement>('button[data-date="2026-12-23"]')!
  act(() => day.focus())
  fireEvent.keyDown(day, { key: 'ArrowRight' })
  expect(document.activeElement).toBe(document.querySelector('button[data-date="2026-12-24"]'))
  fireEvent.scroll(screen.getByTestId('daily-timeline-panel'))
  await act(async () => { await handle.refresh() })
  expect(handle.getState().calendarDate).toBe('2026-12-23')
  expect(await release()).toBe(false)
  expect(handle.getState()).toMatchObject({ activeTab: 'detail', activeRecordId: HARNESS_ALPHA_IDS.recE018 })
})

test('AC07 library scroll and field focus alone keep the pending first detail open', async () => {
  const { handle, open, release } = await firstDetailRead()
  act(open)
  fireEvent.scroll(screen.getByTestId('library-record-scroll'), { target: { scrollTop: 150 } })
  act(() => screen.getByRole('searchbox', { name: '目录内筛选' }).focus())
  expect(await release()).toBe(false)
  expect(handle.getState()).toMatchObject({ activeTab: 'detail', activeRecordId: HARNESS_ALPHA_IDS.recE018 })
})

test('AC07 confirming a guarded source switch supersedes a record open started while the dialog was visible', async () => {
  const { handle, open, finish } = await firstDetailRead('organize')
  const draft = document.querySelector<HTMLTextAreaElement>('[data-testid="split-part-0"] textarea')!
  fireEvent.change(draft, { target: { value: '切换来源前先核对未提交的拆分' } })
  act(() => handle.openOrganize(HARNESS_ALPHA_IDS.srcRawImage))
  const confirm = screen.getByTestId('discard-and-switch-organize-btn')
  expect(handle.getState().organizeSourceId).toBe(HARNESS_ALPHA_IDS.srcQuickNote)
  act(open)
  expect(draft.value).toBe('切换来源前先核对未提交的拆分')
  fireEvent.click(confirm)
  await finish('organize')
  expect(handle.getState().organizeSourceId).toBe(HARNESS_ALPHA_IDS.srcRawImage)
})
