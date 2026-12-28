// @vitest-environment jsdom
import { createRef, StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { Check } from '@sinclair/typebox/value'
import {
  createRecord as createRecordSchema,
  patchRecord as patchRecordSchema,
  type CreateRecord,
  type PatchRecord,
  type RecordReceipt,
  type SourceRef,
} from '../../../../contracts/records.ts'
import {
  RevisionEvidenceWorkspace,
  type RevisionEvidencePort,
  type RevisionEvidenceWorkspaceHandle,
  type RevisionResolutionOutcome,
} from './index.ts'
import {
  HARNESS_CREATED_ID,
  HARNESS_RECORD_A_ID,
  HARNESS_RECORD_B_ID,
  HARNESS_RUN_ID,
  HARNESS_SAMPLE_TEXT,
  HARNESS_SRC_MANAGED_ID,
  createHarnessConflictV2,
  createHarnessConflictV3,
  createHarnessPageAssets,
  createHarnessRecordA,
  createHarnessRecordB,
  createHarnessSourceVersions,
} from './harness.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('RevisionEvidenceWorkspace (React StrictMode + jsdom)', () => {
  test('renders pinned Chinese+emoji text, EXIF 6 rotated region, spreadsheet cell, whole-source no-precision, and cross-version reorder/derived projections', async () => {
    const user = userEvent.setup()
    const createdRefs: SourceRef[] = []

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-a"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          initialTab="evidence"
          onSourceRefCreated={(ref) => createdRefs.push(ref)}
        />
      </StrictMode>,
    )

    // 1. Pinned text excerpt preserves Chinese + astral emoji accurately
    const textExcerpt = screen.getByTestId('evidence-text-excerpt-0')
    expect(textExcerpt.textContent).toContain('阴极电位−1.40 V，🇨🇳控温25.0℃')

    // 2. Pinned EXIF 6 rotated region renders real raster PNG + overlay + raw/oriented pixel bounds
    const stage = screen.getByTestId('evidence-image-stage-1')
    const img = within(stage).getByRole('img')
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/)
    expect(screen.getByTestId('evidence-region-overlay-1')).toBeTruthy()
    expect(screen.getByTestId('evidence-region-meta-1').textContent).toContain('EXIF 6')

    // 3. Pinned spreadsheet cell shows AB12 without reading external bytes
    expect(screen.getByTestId('evidence-cell-2').textContent).toContain('AB12')
    expect(screen.getByTestId('evidence-cell-2').textContent).toContain('不读取外部字节')

    // 4. Whole-source ref explicitly shows no-precision (zero fabricated coordinates)
    expect(screen.getByTestId('evidence-none-3').textContent).toContain('未补造')

    // 5. Cross-version selector on region card: v1 -> v2 reorder maps page 1 -> page 2 while keeping v1 pinned
    const regionCard = screen.getByTestId('evidence-image-stage-1').closest('article')!
    const versionSelect = within(regionCard).getByRole('combobox')
    await user.selectOptions(versionSelect, '2')
    const projV2 = screen.getByTestId('evidence-projection-1')
    expect(projV2.getAttribute('data-projection-status')).toBe('reordered')
    expect(projV2.textContent).toContain('第 2 页')
    expect(regionCard.getAttribute('data-pinned-version')).toBe('1')

    // 6. Cross-version v3 derived marks unmappable instead of guessing
    await user.selectOptions(versionSelect, '3')
    expect(screen.getByTestId('evidence-projection-1').getAttribute('data-projection-status')).toBe(
      'unmappable',
    )

    // 7. Interactive locator builder: UTF-16 selection with emoji -> exact code points
    const textarea = screen.getByLabelText(/原文（可拖选/) as HTMLTextAreaElement
    const targetSpan = '👨‍🔬补加50 μL'
    const uStart = HARNESS_SAMPLE_TEXT.indexOf(targetSpan)
    const uEnd = uStart + targetSpan.length
    textarea.setSelectionRange(uStart, uEnd)
    await user.click(screen.getByRole('button', { name: '按当前选区换算码点' }))
    expect(screen.getByTestId('builder-text-preview').textContent).toContain(targetSpan)
    await user.click(screen.getByTestId('create-source-ref-btn'))
    expect(createdRefs).toHaveLength(1)
    expect(createdRefs[0]?.locator?.kind).toBe('text')

    // 8. Mid-surrogate selection boundary rejected cleanly
    textarea.setSelectionRange(0, 1) // splits 🧪
    await user.click(screen.getByRole('button', { name: '按当前选区换算码点' }))
    expect(screen.getByTestId('locator-builder-error').textContent).toContain('代理对')

    // 9. Whole-source tab creates SourceRef with strictly omitted locator
    await user.click(screen.getByRole('tab', { name: '整件无精度' }))
    await user.click(screen.getByTestId('create-source-ref-btn'))
    expect(createdRefs).toHaveLength(2)
    expect('locator' in createdRefs[1]!).toBe(false)
  })

  test('blocks unsafe SVG preview URLs without mounting any <img> element', () => {
    const unsafeAssets = createHarnessPageAssets().map((asset) => ({
      ...asset,
      imageUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
    }))

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-svg"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={unsafeAssets}
          initialTab="evidence"
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('unsafe-preview-1')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  test('blocks undecided conflicts from submitting, supports explicit merge_selected (TypeBox K3 PatchRecord), save_as_new, and Dialog focus restoration on adopt_server', async () => {
    const user = userEvent.setup()
    const patches: PatchRecord[] = []
    const creates: CreateRecord[] = []
    const outcomes: RevisionResolutionOutcome[] = []

    const port: RevisionEvidencePort = {
      patchRecord: vi.fn(async (recordId, patch): Promise<RecordReceipt> => {
        patches.push(patch)
        return {
          recordId,
          version: patch.baseVersion + 1,
          revisionId: '99999999-9999-4999-8999-999999999903',
          runId: HARNESS_RUN_ID,
        }
      }),
      createRecord: vi.fn(async (payload): Promise<RecordReceipt> => {
        creates.push(payload)
        return {
          recordId: HARNESS_CREATED_ID,
          version: 1,
          revisionId: '99999999-9999-4999-8999-9999999999c1',
        }
      }),
    }

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-conflict"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )

    // Subsequent revisions list & protected runId visible
    expect(screen.getByTestId('subsequent-revisions-list').textContent).toContain('陈博')
    expect(screen.getByTestId('preserved-run-badge').textContent).toContain(HARNESS_RUN_ID.slice(0, 8))

    // Submit button MUST be disabled while 4 conflicts are unresolved
    const submitBtn = screen.getByTestId('submit-merge-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    expect(screen.getByTestId('unresolved-conflict-count').textContent).toContain('4 项')

    // Open adopt-server dialog, verify safe initial focus on Cancel, Escape restores focus to trigger
    const adoptBtn = screen.getByTestId('adopt-server-btn')
    adoptBtn.focus()
    await user.click(adoptBtn)
    const cancelDialogBtn = screen.getByRole('button', { name: '取消并保留本机编辑' })
    expect(document.activeElement).toBe(cancelDialogBtn)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(document.activeElement).toBe(adoptBtn)
    })

    // Save as new on a running experiment MUST block until confirmExecution is explicitly checked
    await user.click(screen.getByTestId('save-as-new-btn'))
    expect(creates).toHaveLength(0)
    expect(screen.getByTestId('revision-error-alert').textContent).toContain('独立运行次数')

    await user.click(screen.getByTestId('confirm-execution-checkbox'))
    await user.click(screen.getByTestId('save-as-new-btn'))
    await waitFor(() => expect(creates).toHaveLength(1))
    expect(Check(createRecordSchema, creates[0])).toBe(true)
    expect(creates[0]!.body).toContain('本机修改正文')
    expect(creates[0]!.confirmExecution).toBe(true)

    // Now resolve all 4 conflicting fields explicitly
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    const customInput = document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement
    await user.clear(customInput)
    // Submit the complete edit in one paste. Per-key rerenders can outlive
    // the test on a busy runner and send keystrokes into the next dialog.
    expect(document.activeElement).toBe(customInput)
    await user.paste('🧪人工双侧合并正文：保留 −1.45 V 与 −1.50 V 复核对照。')

    await user.click(document.querySelector('[data-choice-btn="section:result:server"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:union"]')!)
    // Still 1 unresolved -> submit MUST remain disabled!
    expect(submitBtn.disabled).toBe(true)

    await user.click(document.querySelector('[data-choice-btn="relatedIds:union"]')!)
    expect(submitBtn.disabled).toBe(false)

    await user.click(screen.getByLabelText(/修订说明/))
    await user.paste('三方人工核对并合并全部原件与关联记录')
    await user.click(submitBtn)

    await waitFor(() => expect(patches).toHaveLength(1))
    expect(Check(patchRecordSchema, patches[0])).toBe(true)
    expect(patches[0]!.baseVersion).toBe(2)
    expect(patches[0]!.changes.body).toBe('🧪人工双侧合并正文：保留 −1.45 V 与 −1.50 V 复核对照。')
    // remote_only procedure is NOT overwritten; local_only purpose IS carried forward
    expect(patches[0]!.changes.sections).toEqual({
      purpose: '评估 Pt/C 与 Ru 掺杂催化层稳定性',
    })
    expect(outcomes.some((o) => o.strategy === 'merge_selected' && o.nextVersion === 3)).toBe(true)
  })

  test('blocks stale v2 submission when v3 arrives mid-resolution while preserving custom merge text, and rejects malformed receipt + masks secrets', async () => {
    const user = userEvent.setup()
    let mode: 'malformed' | 'secret' | 'conflict_v3' | 'ok' = 'malformed'
    const submittedPatches: PatchRecord[] = []
    const port: RevisionEvidencePort = {
      patchRecord: vi.fn(async (recordId, patch) => {
        submittedPatches.push(patch)
        if (mode === 'malformed') {
          return {
            recordId: HARNESS_RECORD_B_ID, // wrong recordId!
            version: patch.baseVersion, // stale version!
            revisionId: '99999999-9999-4999-8999-9999999999ee',
          }
        }
        if (mode === 'secret') {
          throw Object.assign(
            new Error('Bearer SECRET_A12_RAW_TOKEN https://private.host/internal.sqlite'),
            { code: 'TEMPORARY_FAILURE' },
          )
        }
        if (mode === 'conflict_v3') {
          // Real A05 server/src/records/store.ts:baseline(db, id, patch.baseVersion) returns baseVersion=2 & base=v2.current!
          const v2 = createHarnessConflictV2()
          const v3 = createHarnessConflictV3()
          throw Object.assign(new Error('VERSION_CONFLICT'), {
            code: 'VERSION_CONFLICT',
            details: {
              targetId: v3.recordId,
              baseVersion: patch.baseVersion,
              currentVersion: v3.currentVersion,
              base: v2.current,
              current: v3.current,
              subsequentRevisions: (v3.subsequentRevisions ?? []).filter(
                (rev) => rev.version > patch.baseVersion,
              ),
            },
          })
        }
        return {
          recordId,
          version: patch.baseVersion + 1,
          revisionId: '99999999-9999-4999-8999-999999999904',
          runId: HARNESS_RUN_ID,
        }
      }),
    }

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-stale"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
        />
      </StrictMode>,
    )

    // Decide all 4 conflicts with custom body text
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    const customInput = document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement
    await user.clear(customInput)
    expect(document.activeElement).toBe(customInput)
    await user.paste('我的关键自定义合并文本_PRESERVED')
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:union"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:union"]')!)

    // 1. Malformed receipt rejected without clearing conflict or custom text
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('revision-error-alert').textContent).toContain('修订回执'),
    )
    expect(
      (document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement).value,
    ).toBe('我的关键自定义合并文本_PRESERVED')

    // 2. Secret-bearing backend error NEVER echoed to DOM
    mode = 'secret'
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('revision-error-alert').textContent).toContain('服务暂不可用'),
    )
    expect(document.body.textContent).not.toContain('SECRET_A12_RAW_TOKEN')
    expect(document.body.textContent).not.toContain('Bearer')
    expect(document.body.textContent).not.toContain('private.host')

    // 3. Server advances to v3 via real A05 409 VERSION_CONFLICT (baseVersion: 2, base: v2.current)
    //    -> stale alert blocks BOTH submit AND adopt-server-btn while keeping custom text!
    mode = 'conflict_v3'
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() => expect(screen.getByTestId('stale-conflict-alert')).toBeTruthy())
    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('adopt-server-btn') as HTMLButtonElement).disabled).toBe(true)

    // Clicking load v3 preserves true v1 common ancestor (so v2 remote_only procedure stays remote_only!),
    // re-requires explicit choices, and STILL preserves custom merge text
    await user.click(screen.getByTestId('load-newer-conflict-btn'))
    expect(screen.getByTestId('unresolved-conflict-count').textContent).toContain('4 项')
    expect(
      document.querySelector('[data-diff-field="section:procedure"]')?.getAttribute('data-diff-status'),
    ).toBe('remote_only')
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    expect(
      (document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement).value,
    ).toBe('我的关键自定义合并文本_PRESERVED')

    // Submit v3 merge -> collaborator's v2 remote_only section:procedure MUST NOT be overwritten!
    await user.click(document.querySelector('[data-choice-btn="section:result:server"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:union"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:union"]')!)
    mode = 'ok'
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('revision-status-notice').textContent).toContain('已写入服务器 v4'),
    )
    const finalPatch = submittedPatches[submittedPatches.length - 1]!
    expect(finalPatch.baseVersion).toBe(3)
    expect(finalPatch.changes.sections?.procedure).toBeUndefined()
  })

  test('does not deadlock submitting on same-scope version update or port AbortError, and resolves inspectSourceRef accurately', async () => {
    const user = userEvent.setup()
    const deferred = createDeferred<RecordReceipt>()
    const inspected: Array<{ ok: boolean; precision?: string }> = []
    const handleRef = createRef<RevisionEvidenceWorkspaceHandle | null>()

    const port: RevisionEvidencePort = {
      patchRecord: vi.fn(() => deferred.promise),
    }

    const recordV2 = createHarnessRecordA()
    const { rerender } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="same-scope"
          record={recordV2}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onInspectPinnedRef={(_ref, resolved) => {
            inspected.push(
              resolved.ok ? { ok: true, precision: resolved.precision } : { ok: false },
            )
          }}
        />
      </StrictMode>,
    )

    // controllerRef.inspectSourceRef resolves actual pinned ref instead of hardcoded VERSION_MISSING
    act(() => {
      handleRef.current?.inspectSourceRef(recordV2.sourceRefs[0]!)
    })
    expect(inspected).toEqual([{ ok: true, precision: 'text' }])
    act(() => {
      handleRef.current?.openConflictDiff()
    })

    // Decide all conflicts & start in-flight patch
    await user.click(document.querySelector('[data-choice-btn="body:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)
    await user.click(screen.getByTestId('submit-merge-btn'))
    expect(handleRef.current?.getState().submitting).toBe(true)

    // Same-scope prop update while request is in flight MUST NOT abort or deadlock submitting!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="same-scope"
          record={{ ...recordV2, version: 3 }}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    // Port rejects with internal timeout AbortError (caller did NOT abort!) -> must recover submitting: false!
    await act(async () => {
      const abortErr = new Error('timeout')
      abortErr.name = 'AbortError'
      deferred.reject(abortErr)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(handleRef.current?.getState().submitting).toBe(false)
      expect(screen.getByTestId('revision-error-alert').textContent).toContain('网络连接中断')
    })
  })

  test('synchronously isolates scopeKey switches (0 -> -0 -> scope-b -> scope-a) and aborts/discards late patch promise', async () => {
    const user = userEvent.setup()
    const deferred = createDeferred<RecordReceipt>()
    let aborted = false
    const outcomes: RevisionResolutionOutcome[] = []
    const handleRef = createRef<RevisionEvidenceWorkspaceHandle | null>()

    const port: RevisionEvidencePort = {
      patchRecord: vi.fn((_recordId, _patch, signal) => {
        signal?.addEventListener('abort', () => {
          aborted = true
        })
        return deferred.promise
      }),
    }

    const { rerender } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey={0}
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )

    // Decide all conflicts & start in-flight patch
    await user.click(document.querySelector('[data-choice-btn="body:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)
    await user.click(screen.getByTestId('submit-merge-btn'))
    expect(handleRef.current?.getState().submitting).toBe(true)

    // Switch scopeKey 0 -> -0 (distinct identity!) & record B -> must abort & clear state synchronously
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey={-0}
          record={createHarnessRecordB()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={null}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )

    expect(aborted).toBe(true)
    expect(handleRef.current?.getState().recordId).toBe(HARNESS_RECORD_B_ID)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(handleRef.current?.getState().submitting).toBe(false)

    // Resolve stale promise from scope 0 after switching back to scope 0 — MUST be discarded by monotonic epoch!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey={0}
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )

    await act(async () => {
      deferred.resolve({
        recordId: HARNESS_RECORD_A_ID,
        version: 3,
        revisionId: '99999999-9999-4999-8999-999999999903',
      })
      await Promise.resolve()
    })

    expect(outcomes).toHaveLength(0)
    expect(handleRef.current?.getState().committedVersion).toBe(2)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
  })

  test('honestly disables all conflict write actions in readOnly and offline modes', () => {
    const { rerender } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="ro"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={{
            patchRecord: vi.fn(),
            createRecord: vi.fn(),
          }}
          readOnly
          initialTab="revisions"
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('save-as-new-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('adopt-server-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('revision-write-gate-notice').textContent).toContain('只读模式')

    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="off"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={{
            patchRecord: vi.fn(),
            createRecord: vi.fn(),
          }}
          offline
          initialTab="revisions"
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('save-as-new-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('revision-write-gate-notice').textContent).toContain('离线状态')
  })

  test('REQ-A12-01 #3a/#3b/#3e/#3f: blocks cross-record B conflict, blocks adopting stale v2 after record reaches v3, isolates stale scope handles, and requires re-confirm on same-version local.body change (not equal clone)', async () => {
    const user = userEvent.setup()
    const handleRef = createRef<RevisionEvidenceWorkspaceHandle | null>()
    const resolvedOutcomes: RevisionResolutionOutcome[] = []

    const port: RevisionEvidencePort = {
      patchRecord: vi.fn(async (_recordId, patch) => {
        const recB = createHarnessRecordB()
        throw Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: HARNESS_RECORD_B_ID,
            baseVersion: patch.baseVersion,
            currentVersion: 3,
            base: null,
            current: {
              body: recB.body,
              sections: recB.sections,
              occurred: recB.occurred,
              execution: recB.execution,
              filing: recB.filing,
              sourceRefs: recB.sourceRefs,
              relatedIds: recB.relatedIds,
            },
          },
        })
      }),
    }

    const recordA = createHarnessRecordA()
    const conflictV2 = createHarnessConflictV2()

    const { rerender } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-a"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={conflictV2}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )

    // Select local on all 4 conflicts + type custom text
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    const customBox = document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement
    await user.clear(customBox)
    await user.type(customBox, '用户手写保留内容_A12')
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)
    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(false)

    // Probe #3a: patch throws Record B's VERSION_CONFLICT v3 -> MUST NOT load Record B body or show load-newer-conflict-btn!
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('revision-error-alert').textContent).toContain('跨记录冲突'),
    )
    expect(screen.queryByTestId('load-newer-conflict-btn')).toBeNull()
    expect(document.body.textContent).not.toContain('账号 B 独立研究记录')

    // Probe #3f positive control: equal structuredClone(activeConflict) MUST NOT clear fieldChoices!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-a"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={structuredClone(conflictV2)}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(false)

    // Probe #3f negative: same version (v2) local.body changes -> MUST clear choices (disable submit) while preserving customTexts!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-a"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={{
            ...conflictV2,
            local: {
              ...conflictV2.local,
              body: '🧪同版本更新后的本机正文：电位 −1.48 V',
            },
          }}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(true)
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    expect(
      (document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement).value,
    ).toBe('用户手写保留内容_A12')

    // Probe #3b: Record A advances to v3 while conflict stays at v2 -> MUST disable adopt-server-btn & submit-merge-btn!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-a"
          record={{ ...recordA, version: 3, revisionId: '99999999-9999-4999-8999-999999999903' }}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={{
            ...conflictV2,
            local: {
              ...conflictV2.local,
              body: '🧪同版本更新后的本机正文：电位 −1.48 V',
            },
          }}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('stale-version-alert')).toBeTruthy()
    expect((screen.getByTestId('adopt-server-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('submit-merge-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(handleRef.current?.getState().committedVersion).toBe(3)
    expect(resolvedOutcomes).toHaveLength(0)

    // Probe #3e: capture oldHandle in scope-a, switch to scope-b, calling oldHandle.focusPanel MUST NOT operate on scope-b,
    // while the NEW handleRef.current MUST remain fully functional!
    const oldHandleScopeA = handleRef.current!
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="scope-b"
          record={createHarnessRecordB()}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={createHarnessPageAssets()}
          activeConflict={null}
          port={port}
          initialTab="evidence"
          controllerRef={handleRef}
          onConflictResolved={(o) => resolvedOutcomes.push(o)}
        />
      </StrictMode>,
    )
    expect(handleRef.current?.getState().activeTab).toBe('evidence')
    act(() => {
      oldHandleScopeA.focusPanel('revisions')
      oldHandleScopeA.openConflictDiff()
    })
    expect(handleRef.current?.getState().activeTab).toBe('evidence')

    // New handle in scope-b MUST work immediately after scope switch (P0-1 regression check!)
    act(() => {
      handleRef.current?.focusPanel('revisions')
    })
    expect(handleRef.current?.getState().activeTab).toBe('revisions')
  })

  test('REQ-A12-01 #3c/#3d: when v4 conflict arrives during in-flight v2->v3 patch, neither late v3 success nor late v3 failure can clear or downgrade pending v4', async () => {
    const user = userEvent.setup()
    const firstPatch = createDeferred<RecordReceipt>()
    const secondPatch = createDeferred<RecordReceipt>()
    const outcomes: RevisionResolutionOutcome[] = []
    const handleRef = createRef<RevisionEvidenceWorkspaceHandle | null>()
    let callNum = 0

    const port: RevisionEvidencePort = {
      patchRecord: vi.fn(() => {
        callNum += 1
        return callNum === 1 ? firstPatch.promise : secondPatch.promise
      }),
    }

    const recordA = createHarnessRecordA()
    const conflictV2 = createHarnessConflictV2()
    const conflictV3 = createHarnessConflictV3()
    const conflictV4 = {
      ...conflictV3,
      currentVersion: 4,
      current: {
        ...conflictV3.current,
        body: '🧪服务器 v4 终审正文：电位 −1.55 V',
      },
    }

    // Subcase #3c: late v3 SUCCESS after v4 conflict arrived MUST NOT clear v4 conflict!
    const { rerender, unmount } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="race-3c"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={conflictV2}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )

    await user.click(document.querySelector('[data-choice-btn="body:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)
    await user.click(screen.getByTestId('submit-merge-btn'))
    expect(handleRef.current?.getState().submitting).toBe(true)

    // Newer v4 conflict arrives before v2->v3 patch finishes
    rerender(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="race-3c"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={conflictV4}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={(o) => outcomes.push(o)}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('stale-conflict-alert').textContent).toContain('v4')

    // Now late v3 success arrives -> MUST keep v4 conflict pending, NOT clear conflict, NOT call onConflictResolved!
    await act(async () => {
      firstPatch.resolve({
        recordId: HARNESS_RECORD_A_ID,
        version: 3,
        revisionId: '99999999-9999-4999-8999-999999999933',
        runId: HARNESS_RUN_ID,
      })
      await Promise.resolve()
    })
    expect(handleRef.current?.getState().submitting).toBe(false)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(handleRef.current?.getState().staleConflictPending).toBe(true)
    expect(screen.getByTestId('stale-conflict-alert').textContent).toContain('v4')
    expect(outcomes).toHaveLength(0)
    unmount()

    // Subcase #3d: late v3 VERSION_CONFLICT failure after v4 conflict arrived MUST NOT replace pending v4!
    const { rerender: rerender2 } = render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="race-3d"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={conflictV2}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )

    await user.click(document.querySelector('[data-choice-btn="body:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)
    await user.click(screen.getByTestId('submit-merge-btn'))

    rerender2(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="race-3d"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={conflictV4}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('stale-conflict-alert').textContent).toContain('v4')

    await act(async () => {
      secondPatch.reject(
        Object.assign(new Error('VERSION_CONFLICT'), {
          code: 'VERSION_CONFLICT',
          details: {
            targetId: HARNESS_RECORD_A_ID,
            baseVersion: 2,
            currentVersion: 3,
            base: conflictV2.current,
            current: conflictV3.current,
          },
        }),
      )
      await Promise.resolve()
    })

    expect(handleRef.current?.getState().submitting).toBe(false)
    expect(screen.getByTestId('load-newer-conflict-btn').textContent).toContain('v4')
    expect(handleRef.current?.getState().saveState).toEqual({
      state: 'conflict',
      baseVersion: 1,
      currentVersion: 4,
    })
  })

  test('REQ-A12-01 #4a-#4e: rejects reused source recordId on save_as_new, reused revisionId / mutated runId / dropped events on patch, and isolates throwing onConflictResolved after valid v3', async () => {
    const user = userEvent.setup()
    const recordA = createHarnessRecordA()
    const handleRef = createRef<RevisionEvidenceWorkspaceHandle | null>()

    let patchStep = 0
    const port: RevisionEvidencePort = {
      createRecord: vi.fn(async () => ({
        // #4a: reuses source recordId!
        recordId: HARNESS_RECORD_A_ID,
        version: 1,
        revisionId: '99999999-9999-4999-8999-9999999999c9',
      })),
      patchRecord: vi.fn(async (recordId, patch) => {
        patchStep += 1
        if (patchStep === 1) {
          // #4b: reuses old revisionId
          return {
            recordId,
            version: patch.baseVersion + 1,
            revisionId: recordA.revisionId,
            runId: HARNESS_RUN_ID,
          }
        }
        if (patchStep === 2) {
          // #4c: mutates immutable runId
          return {
            recordId,
            version: patch.baseVersion + 1,
            revisionId: '99999999-9999-4999-8999-9999999999d2',
            runId: '44444444-4444-4444-8444-999999999999',
          }
        }
        if (patchStep === 3) {
          // #4d: full RecordDetail drops existing append-only events
          return {
            ...recordA,
            version: patch.baseVersion + 1,
            revisionId: '99999999-9999-4999-8999-9999999999d3',
            events: [],
          }
        }
        // #4e: valid v3 receipt
        return {
          recordId,
          version: patch.baseVersion + 1,
          revisionId: '99999999-9999-4999-8999-9999999999d4',
          runId: HARNESS_RUN_ID,
        }
      }),
    }

    const throwingObserver = vi.fn(() => {
      throw new Error('OBSERVER_EXPLODED')
    })

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="req-a12-receipts"
          record={recordA}
          sourceVersions={createHarnessSourceVersions()}
          activeConflict={createHarnessConflictV2()}
          port={port}
          initialTab="revisions"
          controllerRef={handleRef}
          onConflictResolved={throwingObserver}
        />
      </StrictMode>,
    )

    // #4a: save_as_new reusing source recordId MUST fail with INVALID_RECEIPT
    await user.click(screen.getByTestId('confirm-execution-checkbox'))
    await user.click(screen.getByTestId('save-as-new-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('revision-error-alert').textContent).toContain('修订回执'),
    )
    expect(throwingObserver).not.toHaveBeenCalled()

    // Select explicit choices with custom merge text
    await user.click(document.querySelector('[data-choice-btn="body:custom"]')!)
    const customBox = document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement
    await user.clear(customBox)
    await user.type(customBox, '🧪有效合并正文_KEEP')
    await user.click(document.querySelector('[data-choice-btn="section:result:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="sourceRefs:local"]')!)
    await user.click(document.querySelector('[data-choice-btn="relatedIds:local"]')!)

    // #4b: reused revisionId rejected, inputs & conflict preserved
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() => expect(port.patchRecord).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('revision-error-alert').textContent).toContain('修订回执')
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)

    // #4c: mutated runId rejected
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() => expect(port.patchRecord).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('revision-error-alert').textContent).toContain('修订回执')
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)

    // #4d: full detail dropping existing events rejected
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() => expect(port.patchRecord).toHaveBeenCalledTimes(3))
    expect(screen.getByTestId('revision-error-alert').textContent).toContain('修订回执')
    expect(handleRef.current?.getState().hasActiveConflict).toBe(true)
    expect(
      (document.querySelector('[data-custom-merge-input="body"]') as HTMLTextAreaElement).value,
    ).toBe('🧪有效合并正文_KEEP')
    expect(throwingObserver).not.toHaveBeenCalled()

    // #4e: valid v3 receipt succeeds AND observer throw MUST NOT flip workspace back to failed!
    await user.click(screen.getByTestId('submit-merge-btn'))
    await waitFor(() => expect(handleRef.current?.getState().committedVersion).toBe(3))
    expect(throwingObserver).toHaveBeenCalledTimes(1)
    expect(handleRef.current?.getState().hasActiveConflict).toBe(false)
    expect(handleRef.current?.getState().saveState).toEqual({ state: 'synced' })
    expect(screen.queryByTestId('revision-error-alert')).toBeNull()
    expect(screen.getByTestId('revision-status-notice').textContent).toContain('已写入服务器 v3')
  })

  test('REQ-A12-01 P1-3 & P1-4: isolates throwing onInspectPinnedRef button clicks and blocks conflicting duplicate pageAssets in region builder', async () => {
    const user = userEvent.setup()
    const baseAssets = createHarnessPageAssets()
    const conflictingAssets = [
      baseAssets[0]!,
      { ...baseAssets[0]!, orientation: 1 as const },
    ]
    const throwingInspect = vi.fn(() => {
      throw new Error('INSPECT_OBSERVER_CRASH')
    })

    render(
      <StrictMode>
        <RevisionEvidenceWorkspace
          scopeKey="p1-3-p1-4"
          record={createHarnessRecordA()}
          sourceVersions={createHarnessSourceVersions()}
          pageAssets={conflictingAssets}
          initialTab="evidence"
          onInspectPinnedRef={throwingInspect}
        />
      </StrictMode>,
    )

    // Clicking 核验原件 with a throwing observer MUST NOT throw uncaught
    const inspectBtns = screen.getAllByRole('button', { name: '核验原件' })
    await user.click(inspectBtns[0]!)
    expect(throwingInspect).toHaveBeenCalledTimes(1)

    // Region card 1 fails due to conflicting EXIF orientations 6 vs 1
    expect(screen.getByTestId('evidence-error-1').textContent).toContain('INVALID_ORIENTATION')

    // Interactive region builder MUST also reject conflicting duplicate pageAssets rather than picking first!
    await user.click(screen.getByRole('tab', { name: '旋转图区域' }))
    expect(screen.queryByTestId('builder-region-preview')).toBeNull()
    await user.click(screen.getByTestId('create-source-ref-btn'))
    expect(screen.getByTestId('locator-builder-error').textContent).toContain('相互矛盾的 EXIF 方向')
  })
})
