// @vitest-environment jsdom
import { formUser, splitField } from './tests/organize-test-support.tsx'
import { StrictMode } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  recordCommand,
  sourceRef,
  undo,
  type RecordCommand,
  type SourceRef,
  type Undo,
} from '../../../../contracts/records.ts'
import {
  DEFAULT_HARNESS_REVISIONS,
  DEFAULT_HARNESS_SOURCE,
  DEFAULT_HARNESS_TARGETS,
  DEFAULT_HARNESS_UNDO_IMPACTS,
  HARNESS_PARENT_RECORD_ID,
  HARNESS_PREVIEW_DIGEST_BLOCKED,
  HARNESS_PREVIEW_DIGEST_COMP,
  HARNESS_RECORD_B_ID,
  HARNESS_RECORD_C_ID,
  HARNESS_REV_BLOCKED_ID,
  HARNESS_REV_COMPENSATION_ID,
  HARNESS_SOURCE_ID,
  mountOrganizeViewHarness,
} from './harness.ts'
import {
  DEFAULT_ORGANIZE_ERROR_MESSAGE,
  DEFAULT_UNDO_BLOCK_REASON_MESSAGE,
  DEFAULT_UNDO_ERROR_MESSAGE,
  DEFAULT_UNDO_IMPACT_ERROR_MESSAGE,
  OrganizeView,
  buildArchiveCommand,
  buildMergeCommand,
  buildOccurredFromDraft,
  buildOrganizeIdentity,
  buildReferenceCommand,
  buildSplitCommand,
  buildUndoPayload,
  countCodePoints,
  createSplitPartDraft,
  extractSafeOrganizeErrorCode,
  findForbiddenUnicode,
  formatUndoBlockReason,
  isCountedRun,
  isValidGregorianDate,
  isValidLocator,
  isValidSourceRef,
  mapOrganizeError,
  summarizeSplitCounts,
  type OrganizeSourceInput,
  type UndoImpactPreview,
} from './index.ts'
import { ajv, renderOrganize, segmentControls, splitControls } from './tests/organize-test-support.tsx'
import { organizeReviewCases } from './tests/organize-review-cases.tsx'

const originalMatchMedia = window.matchMedia

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mockNarrowViewport(matches: boolean) {
  const listeners = new Set<() => void>()
  const mql = {
    matches,
    media: '(max-width: 767.98px)',
    onchange: null,
    addEventListener: vi.fn((_event: string, cb: () => void) => {
      listeners.add(cb)
    }),
    removeEventListener: vi.fn((_event: string, cb: () => void) => {
      listeners.delete(cb)
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockReturnValue(mql),
  })
  return {
    mql,
    setMatches(next: boolean) {
      mql.matches = next
      for (const cb of listeners) cb()
    },
  }
}

describe('organize-state pure helpers & Ajv closed contract invariants', () => {
  test('buildOrganizeIdentity unambiguously distinguishes types, undefined, and separator strings', () => {
    expect(buildOrganizeIdentity(1, HARNESS_SOURCE_ID, 1)).not.toBe(
      buildOrganizeIdentity('1', HARNESS_SOURCE_ID, 1),
    )
    expect(buildOrganizeIdentity(undefined, HARNESS_SOURCE_ID, 1)).not.toBe(
      buildOrganizeIdentity('undefined', HARNESS_SOURCE_ID, 1),
    )
    expect(buildOrganizeIdentity('a::b', 'c', 1)).not.toBe(
      buildOrganizeIdentity('a', 'b::c', 1),
    )
    expect(buildOrganizeIdentity('k', HARNESS_SOURCE_ID, 1)).not.toBe(
      buildOrganizeIdentity('k', HARNESS_SOURCE_ID, 2),
    )
  })

  test('Unicode, code-point length, and Gregorian date validation hold strictly', () => {
    expect(findForbiddenUnicode('正常文本 −1.40 V 500 ℃ 🧪')).toBeNull()
    expect(findForbiddenUnicode('bad\u0000text')).toBe('nul')
    expect(findForbiddenUnicode('bad\uD800text')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('bad\uDC00text')).toBe('lone_surrogate')

    expect(countCodePoints('🧪'.repeat(4096))).toBe(4096)
    expect(countCodePoints('🧪'.repeat(4097))).toBe(4097)

    expect(isValidGregorianDate('2024-02-29')).toBe(true)
    expect(isValidGregorianDate('2026-02-29')).toBe(false)
    expect(isValidGregorianDate('2026-02-30')).toBe(false)
    expect(isValidGregorianDate('0000-01-01')).toBe(false)
    expect(isValidGregorianDate('2026-04-14')).toBe(true)

    const unknownRes = buildOccurredFromDraft('unknown', '2026-04-14', '10:00', '')
    expect(unknownRes).toEqual({
      ok: true,
      occurred: { localDate: null, precision: 'unknown' },
    })

    const invalidDateRes = buildOccurredFromDraft('day', '2026-02-30', '', '')
    expect(invalidDateRes.ok).toBe(false)
  })

  test('isCountedRun and summarizeSplitCounts only count executed experiments and plans', () => {
    expect(isCountedRun('experiment', 'ended')).toBe(true)
    expect(isCountedRun('experiment', 'running')).toBe(true)
    expect(isCountedRun('experiment', 'aborted')).toBe(true)
    expect(isCountedRun('plan', 'running')).toBe(true)
    expect(isCountedRun('experiment', 'planned')).toBe(false)
    expect(isCountedRun('experiment', 'draft')).toBe(false)
    expect(isCountedRun('experiment', 'cancelled')).toBe(false)
    expect(isCountedRun('reservation', 'draft')).toBe(false)
    expect(isCountedRun('discussion', 'draft')).toBe(false)
    expect(isCountedRun('todo', 'draft')).toBe(false)

    const summary = summarizeSplitCounts([
      createSplitPartDraft('p1', { kind: 'experiment', execution: 'ended', confirmExecution: true }),
      createSplitPartDraft('p2', { kind: 'experiment', execution: 'running', confirmExecution: true }),
      createSplitPartDraft('p3', { kind: 'reservation', execution: 'draft' }),
      createSplitPartDraft('p4', { kind: 'discussion', execution: 'draft' }),
    ])
    expect(summary).toEqual({ totalCount: 4, countedRunCount: 2, nonRunCount: 2 })
  })

  test('allowlisted error mapping & block reason formatter never echo URLs, tokens, or raw messages', () => {
    expect(extractSafeOrganizeErrorCode({ code: 'VERSION_CONFLICT' })).toBe('VERSION_CONFLICT')
    expect(extractSafeOrganizeErrorCode({ error: { code: 'COMPENSATION_REQUIRED' } })).toBe(
      'COMPENSATION_REQUIRED',
    )
    expect(
      extractSafeOrganizeErrorCode(
        new Error('POST https://internal.example/api?token=secret_123 failed'),
      ),
    ).toBeNull()

    const mapped = mapOrganizeError(
      new Error('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig https://secret.host/v1'),
    )
    expect(mapped).toBe(DEFAULT_ORGANIZE_ERROR_MESSAGE)
    expect(mapped).not.toContain('https://')
    expect(mapped).not.toContain('Bearer')
    expect(mapped).not.toContain('eyJ')

    expect(formatUndoBlockReason('EXECUTION_RECORDED')).toContain('运行记录')
    const sanitizedBlock = formatUndoBlockReason('https://leak.example/token=abc')
    expect(sanitizedBlock).not.toContain('https://')
    expect(sanitizedBlock).not.toContain('leak.example')
  })

  test('pure builders emit exact Ajv-valid closed RecordCommand and Undo payloads', () => {
    const splitRes = buildSplitCommand({
      sourceDetail: DEFAULT_HARNESS_SOURCE.sourceDetail,
      parentTarget: DEFAULT_HARNESS_TARGETS[0],
      reason: 'AC06 拆分测试',
      segments: DEFAULT_HARNESS_SOURCE.segments,
      parts: [
        createSplitPartDraft('p1', {
          kind: 'experiment',
          execution: 'ended',
          confirmExecution: true,
          body: '主题 A 实验正文',
          occurredPrecision: 'day',
          occurredDate: '2026-04-14',
          segmentIds: ['seg-exp-a'],
          topicTag: '主题 A（仅展示）',
        }),
        createSplitPartDraft('p2', {
          kind: 'reservation',
          execution: 'draft',
          body: '预约 XRD 2 号机',
          occurredPrecision: 'unknown',
          segmentIds: ['seg-res-xrd'],
        }),
      ],
    })
    expect(splitRes.ok).toBe(true)
    if (splitRes.ok) {
      expect(ajv.validate(recordCommand, splitRes.command)).toBe(true)
      expect('topicTag' in (splitRes.command.parts?.[0] ?? {})).toBe(false)
    }

    const mergeRes = buildMergeCommand({
      selectedTargets: [DEFAULT_HARNESS_TARGETS[1]!, DEFAULT_HARNESS_TARGETS[0]!],
      reason: '同批样品合并归组',
    })
    expect(mergeRes.ok).toBe(true)
    if (mergeRes.ok) {
      expect(ajv.validate(recordCommand, mergeRes.command)).toBe(true)
    }

    const refRes = buildReferenceCommand({
      sourceDetail: DEFAULT_HARNESS_SOURCE.sourceDetail,
      selectedTargets: [DEFAULT_HARNESS_TARGETS[1]!, DEFAULT_HARNESS_TARGETS[2]!],
      selectedSegmentIds: ['seg-exp-a', 'seg-exp-b'],
      segments: DEFAULT_HARNESS_SOURCE.segments,
      reason: '共享纸质实验本第 12 页',
    })
    expect(refRes.ok).toBe(true)
    if (refRes.ok) {
      expect(ajv.validate(recordCommand, refRes.command)).toBe(true)
    }

    const archiveRes = buildArchiveCommand({
      selectedTargets: [DEFAULT_HARNESS_TARGETS[0]!],
      reason: '整理完成归档',
    })
    expect(archiveRes.ok).toBe(true)
    if (archiveRes.ok) {
      expect(ajv.validate(recordCommand, archiveRes.command)).toBe(true)
    }

    const undoRes = buildUndoPayload({
      impact: DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_COMPENSATION_ID]!,
      reason: '误合并需补偿撤销',
      confirmCompensation: true,
    })
    expect(undoRes.ok).toBe(true)
    if (undoRes.ok) {
      expect(ajv.validate(undo, undoRes.payload)).toBe(true)
      expect(undoRes.payload.confirmCompensation).toBe(true)
    }

    // Over-length reason (> 4096 code points) rejected
    const tooLongReason = buildMergeCommand({
      selectedTargets: [DEFAULT_HARNESS_TARGETS[0]!, DEFAULT_HARNESS_TARGETS[1]!],
      reason: '🧪'.repeat(4097),
    })
    expect(tooLongReason.ok).toBe(false)
  })
})

describe('OrganizeView AC06 split, remaining segments, and original source locating', () => {
  test('AC06: 2 topics / 4 items split validates confirmExecution, counts exactly 2 runs, and emits Ajv-valid RecordCommand', async () => {
    const { user, onExecuteCommand } = renderOrganize({}, formUser())

    // Fill each row before adding the next, keeping the same form and final four entries.
    const addBtn = splitControls().getByRole('button', { name: '添加拆分条目' })

    // Part 1: Topic A executed experiment (ended)
    const part1 = screen.getByTestId('split-part-0')
    fireEvent.change(splitField(part1, '记录类型（条目 #1）'), {
      target: { value: 'experiment' },
    })
    fireEvent.change(splitField(part1, '执行状态（条目 #1）'), {
      target: { value: 'ended' },
    })
    fireEvent.change(splitField(part1, '主题分类标签（条目 #1，仅展示用）'), {
      target: { value: '主题 A' },
    })
    fireEvent.change(splitField(part1, '正文内容（条目 #1，必填）'), {
      target: { value: 'Ni-Fe 500 ℃ 煅烧实验已完成，10 mA/cm² 过电位 248 mV。' },
    })
    fireEvent.change(splitField(part1, '发生时间精度（条目 #1）'), {
      target: { value: 'day' },
    })
    fireEvent.change(splitField(part1, '发生日期 YYYY-MM-DD（条目 #1）'), {
      target: { value: '2026-04-14' },
    })

    // Part 2: Topic B executed experiment (running), unknown date (never fabricated!)
    await user.click(addBtn)
    const part2 = screen.getByTestId('split-part-1')
    fireEvent.change(splitField(part2, '记录类型（条目 #2）'), {
      target: { value: 'experiment' },
    })
    fireEvent.change(splitField(part2, '执行状态（条目 #2）'), {
      target: { value: 'running' },
    })
    fireEvent.change(splitField(part2, '主题分类标签（条目 #2，仅展示用）'), {
      target: { value: '主题 B' },
    })
    fireEvent.change(splitField(part2, '正文内容（条目 #2，必填）'), {
      target: { value: 'Cu 电极 1.0 M KOH 析氢极化曲线测试进行中。' },
    })
    await user.click(within(part2).getByLabelText(/片段 2 · 主题 B 实验/))

    // Part 3: Reservation (non-executable -> execution locked to draft, NOT counted as run)
    await user.click(addBtn)
    const part3 = screen.getByTestId('split-part-2')
    fireEvent.change(splitField(part3, '记录类型（条目 #3）'), {
      target: { value: 'reservation' },
    })
    expect((splitField(part3, '执行状态（条目 #3）') as HTMLSelectElement).disabled).toBe(
      true,
    )
    expect(within(part3).queryByLabelText(/确认条目 #3 已实际执行/)).toBeNull()
    fireEvent.change(splitField(part3, '正文内容（条目 #3，必填）'), {
      target: { value: '预约周四 09:30 XRD 2 号机。' },
    })
    await user.click(within(part3).getByLabelText(/片段 3 · 仪器预约/))

    // Part 4: Discussion (non-executable -> execution locked to draft, NOT counted as run)
    await user.click(addBtn)
    const part4 = screen.getByTestId('split-part-3')
    fireEvent.change(splitField(part4, '记录类型（条目 #4）'), {
      target: { value: 'discussion' },
    })
    expect((splitField(part4, '执行状态（条目 #4）') as HTMLSelectElement).disabled).toBe(
      true,
    )
    fireEvent.change(splitField(part4, '正文内容（条目 #4，必填）'), {
      target: { value: '组会讨论：补充 550 ℃ 中间温度点并安排 BET。' },
    })
    await user.click(within(part4).getByLabelText(/片段 4 · 组会讨论/))

    // Verify accurate live run count preview: 4 items total, 2 counted runs
    expect(screen.getByTestId('split-total-count').textContent).toBe('4')
    expect(screen.getByTestId('split-counted-runs').textContent).toBe('2')
    expect(screen.getByTestId('organize-run-count-summary').textContent).toContain(
      '预约、讨论、待办与未开始计划不计入运行次数',
    )

    // Attempt submit WITHOUT checking confirmExecution on parts 1 & 2 -> must block!
    await user.click(splitControls().getByRole('button', { name: '执行拆分' }))
    expect(onExecuteCommand).not.toHaveBeenCalled()
    expect(screen.getByTestId('organize-validation-alert').textContent).toContain(
      '请勾选确认已实际执行',
    )

    // Now check confirmExecution for both executed experiments
    await user.click(within(part1).getByLabelText(/确认条目 #1 已实际执行/))
    await user.click(within(part2).getByLabelText(/确认条目 #2 已实际执行/))

    await user.click(splitControls().getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted: RecordCommand = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.action).toBe('split')
    expect(emitted.targets).toEqual([{ id: HARNESS_PARENT_RECORD_ID, baseVersion: 2 }])
    expect(emitted.parts).toHaveLength(4)

    const [c1, c2, c3, c4] = emitted.parts!
    expect(c1?.kind).toBe('experiment')
    expect(c1?.execution).toBe('ended')
    expect(c1?.confirmExecution).toBe(true)
    expect(c1?.occurred).toEqual({ localDate: '2026-04-14', precision: 'day' })
    expect('topicTag' in c1!).toBe(false)

    expect(c2?.kind).toBe('experiment')
    expect(c2?.execution).toBe('running')
    expect(c2?.confirmExecution).toBe(true)
    expect(c2?.occurred).toEqual({ localDate: null, precision: 'unknown' })

    expect(c3?.kind).toBe('reservation')
    expect(c3?.execution).toBe('draft')
    expect(c3?.confirmExecution).toBeUndefined()

    expect(c4?.kind).toBe('discussion')
    expect(c4?.execution).toBe('draft')
    expect(c4?.confirmExecution).toBeUndefined()
  })

  test('remaining unfiled segments stay tracked after partial split and support deferring or partial filing', async () => {
    const { user, onExecuteCommand, onDeferSegment } = renderOrganize()

    // Part 1 already defaults to seg-exp-a (1 of 4 segments)
    const part1 = screen.getByTestId('split-part-0')
    fireEvent.change(within(part1).getByLabelText('正文内容（条目 #1，必填）'), {
      target: { value: '先拆分第 1 个实验，其余 3 段稍后续办。' },
    })
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    // Remaining banner MUST stay visible showing 3 unhandled segments (never silently dropped)
    const remainingBanner = screen.getByTestId('organize-remaining-segments-banner')
    expect(remainingBanner.textContent).toContain('待续办余段（剩余 3 段未处理）')
    expect(remainingBanner.textContent).toContain('未静默丢弃')

    // Mark explicit partial filing
    await user.click(within(remainingBanner).getByRole('button', { name: '保留为部分整理' }))
    expect(screen.getByTestId('organize-kept-partial-note').textContent).toContain(
      '部分整理状态（partial）',
    )

    // Defer one segment (seg-res-xrd)
    await user.click(screen.getByRole('button', { name: /稍后处理：片段 3 · 仪器预约/ }))
    expect(onDeferSegment).toHaveBeenCalledWith('seg-res-xrd')
    expect(screen.getByTestId('organize-remaining-segments-banner').textContent).toContain(
      '待续办余段（剩余 2 段未处理）',
    )

    // Click continue remaining split -> seeds draft with next unfiled segment excerpt
    await user.click(within(remainingBanner).getByRole('button', { name: '继续拆分余段' }))
    const nextBody = within(screen.getByTestId('split-part-0')).getByLabelText(
      '正文内容（条目 #1，必填）',
    ) as HTMLTextAreaElement
    expect(nextBody.value).toContain('Cu 电极')
  })

  test('managed preview renders with safe URL and alt text; external source explicitly labels location-only and omits preview image', async () => {
    const { unmount } = renderOrganize({
      source: {
        ...DEFAULT_HARNESS_SOURCE,
        previewImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    })
    const img = screen.getByRole('img') as HTMLImageElement
    expect(img.alt).toContain(DEFAULT_HARNESS_SOURCE.displayLabel)
    unmount()

    const externalSource: OrganizeSourceInput = {
      displayLabel: 'XRD 共享目录原始文件',
      previewImageUrl: 'https://example.invalid/should-not-render.png',
      externalNote: '仅存于仪器工作站 D 盘',
      sourceDetail: {
        sourceId: HARNESS_SOURCE_ID,
        version: 2,
        parentVersion: 1,
        note: null,
        createdAt: '2026-04-14T10:00:00Z',
        files: [],
        source: {
          kind: 'external',
          locator: 'XRD-2号机 / D:\\Raw\\20260414_NiFe.raw',
          device: 'XRD-2号机',
        },
      },
      segments: [
        {
          id: 'ext-seg-1',
          label: '峰位表第 3 行',
          excerpt: '2θ = 35.4° 特征峰强度记录',
          locator: { kind: 'cell', sheet: 'Peaks', row: 3, column: 2 },
          status: 'unfiled',
        },
      ],
    }

    const { user, onInspectLocator } = renderOrganize({ source: externalSource })

    expect(screen.getByTestId('organize-external-only-notice').textContent).toContain(
      '仅外部位置引用（未随附原件字节）',
    )
    expect(screen.queryByRole('img')).toBeNull()

    await user.click(screen.getByRole('button', { name: '定位原件：峰位表第 3 行' }))
    expect(onInspectLocator).toHaveBeenCalledTimes(1)
    const ref: SourceRef = onInspectLocator.mock.calls[0]![0]
    expect(ajv.validate(sourceRef, ref)).toBe(true)
    expect(ref).toEqual({
      sourceId: HARNESS_SOURCE_ID,
      version: 2,
      locator: { kind: 'cell', sheet: 'Peaks', row: 3, column: 2 },
    })
  })
})

describe('OrganizeView Merge, Multi-Reference, Archive, and Undo Impact Dialog', () => {
  test('Merge requires >= 2 targets + reason, supports primary target reordering, and emits Ajv-valid command', async () => {
    const { user, onExecuteCommand } = renderOrganize()

    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '合并记录' }))

    const mergePanel = screen.getByRole('tabpanel', { name: '合并记录' })

    // Select 2 targets inside merge panel
    await user.click(within(mergePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(mergePanel).getByLabelText(/E-2026-0412-01/))

    // Reorder E-2026-0412-01 to primary
    await user.click(
      within(mergePanel).getByRole('button', { name: '设为主记录：E-2026-0412-01' }),
    )
    const orderedItems = within(screen.getByTestId('merge-ordered-targets')).getAllByRole(
      'listitem',
    )
    expect(orderedItems[0]?.getAttribute('data-primary-target')).toBe('true')
    expect(orderedItems[0]?.textContent).toContain('主记录')
    expect(orderedItems[0]?.textContent).toContain('E-2026-0412-01')

    // Empty reason must fail validation
    await user.click(within(mergePanel).getByRole('button', { name: '执行合并' }))
    expect(onExecuteCommand).not.toHaveBeenCalled()
    expect(screen.getByTestId('organize-validation-alert').textContent).toContain('请填写合并原因')

    fireEvent.change(within(mergePanel).getByLabelText('合并原因（必填）'), {
      target: { value: '两项记录属于同一 500 ℃ 催化批次' },
    })
    await user.click(within(mergePanel).getByRole('button', { name: '执行合并' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted).toEqual({
      action: 'merge',
      targets: [
        { id: HARNESS_RECORD_B_ID, baseVersion: 3 },
        { id: HARNESS_PARENT_RECORD_ID, baseVersion: 2 },
      ],
      reason: '两项记录属于同一 500 ℃ 催化批次',
    })
  })

  test('Reference links source segments to multiple targets without duplicating files', async () => {
    const { user, onExecuteCommand } = renderOrganize()

    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '多项引用' }))

    const refPanel = screen.getByRole('tabpanel', { name: '多项引用' })
    await user.click(within(refPanel).getByLabelText(/E-2026-0412-01/))
    await user.click(within(refPanel).getByLabelText(/E-2026-0413-02/))
    await user.click(within(refPanel).getByLabelText(/片段 1 · 主题 A 实验/))

    await user.click(within(refPanel).getByRole('button', { name: '建立多项引用' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.action).toBe('reference')
    expect(emitted.targets).toHaveLength(2)
    expect(emitted.sourceRefs).toEqual([
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: DEFAULT_HARNESS_SOURCE.segments![0]!.locator,
      },
    ])
  })

  test('Archive warns on remaining unfiled segments and confirms via Dialog before emitting command', async () => {
    const { user, onExecuteCommand } = renderOrganize()

    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '归档处理' }))

    const archivePanel = screen.getByRole('tabpanel', { name: '归档处理' })
    expect(within(archivePanel).getByTestId('archive-unfiled-warning').textContent).toContain(
      '尚有 4 个未处理余段，建议先处理或保留为部分整理',
    )

    await user.click(within(archivePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(archivePanel).getByRole('button', { name: '归档所选记录' }))

    // Confirmation dialog opens with safe initial focus on Cancel
    const cancelBtn = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)
    expect(screen.getByRole('button', { name: '确认归档' })).not.toBeNull()

    await user.click(screen.getByRole('button', { name: '确认归档' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted).toEqual({
      action: 'archive',
      targets: [{ id: HARNESS_PARENT_RECORD_ID, baseVersion: 2 }],
    })
  })

  test('Undo Dialog: blocked impact shows alert and disables confirm; Escape closes and restores focus to trigger', async () => {
    const { user, onConfirmUndo } = renderOrganize()

    const blockedTrigger = screen.getByRole('button', {
      name: /查看撤销影响：拆分早期测试草稿/,
    })
    blockedTrigger.focus()
    await user.click(blockedTrigger)

    await waitFor(() => {
      expect(screen.getByTestId('undo-blocked-alert')).not.toBeNull()
    })
    expect(screen.getByTestId('undo-blocked-alert').textContent).toContain('正式运行记录')

    const confirmBtn = screen.getByRole('button', { name: '确认撤销' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)
    expect(onConfirmUndo).not.toHaveBeenCalled()

    // Initial focus safely lands on Cancel
    const cancelBtn = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelBtn)

    // Escape closes dialog and restores focus back to the trigger button
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByTestId('undo-blocked-alert')).toBeNull()
    })
    expect(document.activeElement).toBe(blockedTrigger)
  })

  test('Undo Dialog: compensationRequired gates Confirm on checkbox and emits Ajv-valid Undo payload', async () => {
    const { user, onConfirmUndo } = renderOrganize()

    const compTrigger = screen.getByRole('button', {
      name: /查看撤销影响：合并 IN-2026-0414-01/,
    })
    await user.click(compTrigger)

    const confirmBtn = screen.getByRole('button', { name: '确认撤销' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    // Check required compensation checkbox
    const compCheckbox = screen.getByLabelText('我已核对后续影响，确认执行补偿撤销')
    await user.click(compCheckbox)
    expect(confirmBtn.disabled).toBe(false)

    // Reason is still required
    await user.click(confirmBtn)
    expect(onConfirmUndo).not.toHaveBeenCalled()
    expect(screen.getByTestId('undo-validation-alert').textContent).toContain('请填写撤销原因')

    fireEvent.change(screen.getByLabelText('撤销原因（必填）'), {
      target: { value: '误选记录，按补偿方式回滚合并' },
    })
    await user.click(confirmBtn)

    await waitFor(() => expect(onConfirmUndo).toHaveBeenCalledTimes(1))
    const [revId, payload]: [string, Undo] = onConfirmUndo.mock.calls[0]!
    expect(revId).toBe(HARNESS_REV_COMPENSATION_ID)
    expect(ajv.validate(undo, payload)).toBe(true)
    expect(payload).toEqual({
      baseVersion: 2,
      reason: '误选记录，按补偿方式回滚合并',
      preview: HARNESS_PREVIEW_DIGEST_COMP,
      confirmCompensation: true,
    })
  })
})

describe('OrganizeView narrow-screen tabs, persistence honesty, reset safety & error isolation', () => {
  test('narrow-screen tablist switches via ArrowLeft/ArrowRight/Home/End without losing unsaved split drafts and auto-switches on Locate', async () => {
    mockNarrowViewport(true)
    const { user, onInspectLocator } = renderOrganize()

    const mobileTablist = screen.getByTestId('organize-mobile-tablist')
    const sourceTab = within(mobileTablist).getByRole('tab', { name: /原件与依据/ })
    const workspaceTab = within(mobileTablist).getByRole('tab', { name: '整理与操作' })

    expect(sourceTab.getAttribute('aria-selected')).toBe('true')
    expect(workspaceTab.getAttribute('aria-selected')).toBe('false')

    // ArrowRight moves selection & focus to 整理与操作
    sourceTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(workspaceTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(workspaceTab)

    // Type an unsaved split draft body
    const bodyInput = screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement
    fireEvent.change(bodyInput, { target: { value: '未提交的移动端拆分草稿内容' } })
    expect(bodyInput.value).toBe('未提交的移动端拆分草稿内容')

    // Click workspace quick Locate button -> auto-switches to 原件与依据 and invokes onInspectLocator
    await user.click(
      screen.getByRole('button', { name: /定位原件：.*（切换查看原件）/ }),
    )
    expect(sourceTab.getAttribute('aria-selected')).toBe('true')
    expect(onInspectLocator).toHaveBeenCalledTimes(1)

    // Switch back to 整理与操作 via End key -> unsaved draft MUST be preserved!
    sourceTab.focus()
    await user.keyboard('{End}')
    expect(workspaceTab.getAttribute('aria-selected')).toBe('true')
    expect(
      (screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value,
    ).toBe('未提交的移动端拆分草稿内容')

    // Home returns to 原件与依据
    await user.keyboard('{Home}')
    expect(sourceTab.getAttribute('aria-selected')).toBe('true')
  })

  test('omitted callbacks honestly disable mutating controls and show persistence notice; readOnly & offline display banners', async () => {
    const user = userEvent.setup()
    const onRetrySave = vi.fn()
    const { rerender } = render(
      <StrictMode>
        <OrganizeView
          organizeKey="no-cb"
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          undoImpact={DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_COMPENSATION_ID]}
          offline={true}
          saveState={{ state: 'failed', code: 'NETWORK_INTERRUPTED', localCopy: true }}
          onRetrySave={onRetrySave}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('organize-no-persistence-banner').textContent).toContain(
      '未接入持久化保存接口',
    )
    expect(screen.getByTestId('organize-offline-banner').textContent).toContain('当前处于离线状态')
    expect((screen.getByRole('button', { name: '执行拆分' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(
      (screen.getByRole('button', { name: '余段稍后处理' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetrySave).toHaveBeenCalledTimes(1)

    // Undo dialog also honestly disables confirm when onConfirmUndo is omitted
    await user.click(screen.getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }))
    expect(screen.getByText('未接入持久化撤销接口')).not.toBeNull()
    expect((screen.getByRole('button', { name: '确认撤销' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    rerender(
      <StrictMode>
        <OrganizeView
          organizeKey="readonly-mode"
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          readOnly={true}
          onExecuteCommand={vi.fn()}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('organize-readonly-banner').textContent).toContain('只读模式')
    expect((screen.getByRole('button', { name: '执行拆分' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  test('switching organizeKey hard-resets drafts and discards late async completions; errors never echo URLs/tokens', async () => {
    const deferredCmd = createDeferred<void>()
    const deferredUndoImpact = createDeferred<UndoImpactPreview>()

    const onExecuteCommand = vi.fn(() => deferredCmd.promise)
    const onRequestUndoImpact = vi.fn(() => deferredUndoImpact.promise)
    const onConfirmUndo = vi.fn(() =>
      Promise.reject(
        new Error('Bearer eyJhbGciOiJIUzI1NiJ9 https://leak.internal/undo?token=secret'),
      ),
    )

    const user = userEvent.setup()
    const { rerender } = render(
      <StrictMode>
        <OrganizeView
          organizeKey="key-1"
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          onExecuteCommand={onExecuteCommand}
          onRequestUndoImpact={onRequestUndoImpact}
          onConfirmUndo={onConfirmUndo}
        />
      </StrictMode>,
    )

    // Start an async split command on key-1
    fireEvent.change(screen.getByLabelText('正文内容（条目 #1，必填）'), {
      target: { value: '旧任务的草稿' },
    })
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    expect(onExecuteCommand).toHaveBeenCalledTimes(1)

    // Switch organizeKey before promise settles -> synchronous reset
    rerender(
      <StrictMode>
        <OrganizeView
          organizeKey={1}
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          onExecuteCommand={onExecuteCommand}
          onRequestUndoImpact={onRequestUndoImpact}
          onConfirmUndo={onConfirmUndo}
        />
      </StrictMode>,
    )

    expect(
      (screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value,
    ).toBe('')

    // Reject late promise from key-1 with raw sensitive error -> MUST be discarded!
    await act(async () => {
      deferredCmd.reject(new Error('https://stale.example/api?token=leaked_secret'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('organize-submit-error')).toBeNull()

    // Now test raw error sanitization on active key: reject onRequestUndoImpact with raw URL/token
    await user.click(screen.getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }))
    await act(async () => {
      deferredUndoImpact.reject(new Error('https://secret.example/impact?token=xyz Bearer abc'))
      await Promise.resolve()
    })
    const impactError = await screen.findByTestId('undo-impact-error')
    expect(impactError.textContent).toContain(DEFAULT_UNDO_IMPACT_ERROR_MESSAGE)
    expect(impactError.textContent).not.toContain('https://')
    expect(impactError.textContent).not.toContain('token=xyz')
    expect(impactError.textContent).not.toContain('Bearer')

    // Reopen with valid prop preview and verify onConfirmUndo raw error is also sanitized
    rerender(
      <StrictMode>
        <OrganizeView
          organizeKey="key-undo-err"
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          undoImpact={{
            ...DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_COMPENSATION_ID]!,
            preview: HARNESS_PREVIEW_DIGEST_BLOCKED,
            compensationRequired: false,
            blocked: [],
          }}
          onExecuteCommand={onExecuteCommand}
          onConfirmUndo={onConfirmUndo}
        />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }))
    fireEvent.change(screen.getByLabelText('撤销原因（必填）'), {
      target: { value: '测试错误脱敏' },
    })
    await user.click(screen.getByRole('button', { name: '确认撤销' }))

    const undoErr = await screen.findByTestId('undo-submit-error')
    expect(undoErr.textContent).toContain(DEFAULT_UNDO_ERROR_MESSAGE)
    expect(undoErr.textContent).not.toContain('https://')
    expect(undoErr.textContent).not.toContain('eyJ')
    expect(undoErr.textContent).not.toContain('secret')
  })

  test('mountOrganizeViewHarness mounts cleanly under StrictMode with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const container = document.createElement('div')
    document.body.appendChild(container)

    let handle: ReturnType<typeof mountOrganizeViewHarness> | undefined
    await act(async () => {
      handle = mountOrganizeViewHarness(container)
    })

    try {
      expect(within(container).getByText('人工整理与归类')).not.toBeNull()
      expect(within(container).getByTestId('harness-status').textContent).toBe('ready')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        handle?.unmount()
      })
      container.remove()
    }
  })
})

describe('Adversarial audit fixes: P0/P1/P2 invariants, focus restoration & race safety', () => {
  test('P2-4: buildOrganizeIdentity isolates NaN, Infinity, -Infinity, -0, 0, and string equivalents', () => {
    const keys = [
      buildOrganizeIdentity(NaN, HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity(Infinity, HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity(-Infinity, HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity(-0, HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity(0, HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity('NaN', HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity('Infinity', HARNESS_SOURCE_ID, 1),
      buildOrganizeIdentity('-0', HARNESS_SOURCE_ID, 1),
    ]
    expect(new Set(keys).size).toBe(keys.length)

    // UI hard-resets when organizeKey changes from NaN to Infinity
    const { rerender } = renderOrganize({ organizeKey: NaN })
    fireEvent.change(screen.getByLabelText('正文内容（条目 #1，必填）'), {
      target: { value: 'NaN 草稿内容' },
    })
    expect((screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value).toBe(
      'NaN 草稿内容',
    )

    rerender(
      <StrictMode>
        <OrganizeView
          organizeKey={Infinity}
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          onExecuteCommand={vi.fn()}
        />
      </StrictMode>,
    )
    expect((screen.getByLabelText('正文内容（条目 #1，必填）') as HTMLTextAreaElement).value).toBe(
      '',
    )
  })

  test('P1-2: formatUndoBlockReason enforces strict allowlist and never echoes paths, SQL, stack traces, or raw strings', async () => {
    expect(formatUndoBlockReason('ALREADY_REVERSED')).toContain('重复撤销')
    expect(formatUndoBlockReason('MEMBERSHIP_CHANGED')).toContain('合并分组')
    expect(formatUndoBlockReason('EXECUTION_RECORDED')).toContain('运行记录')
    expect(formatUndoBlockReason('DEPENDENT_CREATION')).toContain('新记录')
    expect(formatUndoBlockReason('EXECUTION_CHANGED')).toContain('执行状态')
    expect(formatUndoBlockReason('EVENT_RECORDED')).toContain('后续事件')
    expect(formatUndoBlockReason('FIELD_CHANGED')).toContain('字段')

    const sensitiveRawReasons = [
      'C:\\Users\\lab\\eln\\server\\db.sqlite: permission denied',
      '/var/lib/postgresql/data/pg_hba.conf',
      'ERROR: update or delete on table "records" violates foreign key constraint "fk_runs"',
      'Error: boom\n    at undoRevision (/srv/eln/server/src/undo.ts:142:9)',
      'UNKNOWN_INTERNAL_CODE_99',
      'raw developer note leaking internals',
    ]
    for (const raw of sensitiveRawReasons) {
      const formatted = formatUndoBlockReason(raw)
      expect(formatted).toBe(DEFAULT_UNDO_BLOCK_REASON_MESSAGE)
      expect(formatted).not.toContain('sqlite')
      expect(formatted).not.toContain('pg_hba')
      expect(formatted).not.toContain('foreign key')
      expect(formatted).not.toContain('undo.ts')
      expect(formatted).not.toContain('UNKNOWN_INTERNAL_CODE_99')
      expect(formatted).not.toContain('raw developer')
    }

    // Verify rendered role="alert" never echoes raw SQL / file path / stack trace
    const { user } = renderOrganize({
      onRequestUndoImpact: () => ({
        ...DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_BLOCKED_ID]!,
        blocked: [
          'ERROR: foreign key constraint "fk_runs" on table records',
          'C:\\secrets\\eln.db at /srv/app.ts:42',
        ],
      }),
    })
    await user.click(screen.getByRole('button', { name: /查看撤销影响：拆分早期测试草稿/ }))
    const alert = await screen.findByTestId('undo-blocked-alert')
    expect(alert.textContent).toContain(DEFAULT_UNDO_BLOCK_REASON_MESSAGE)
    expect(alert.textContent).not.toContain('fk_runs')
    expect(alert.textContent).not.toContain('eln.db')
    expect(alert.textContent).not.toContain('/srv/app.ts')
  })

  test('P1-6: unknown precision never validates or emits zone and clears hidden date/time/zone in UI', async () => {
    expect(buildOccurredFromDraft('unknown', '2026-04-14', '09:30', 'Invalid/Zone')).toEqual({
      ok: true,
      occurred: { localDate: null, precision: 'unknown' },
    })
    expect(buildOccurredFromDraft('unknown', '2026-04-14', '09:30', 'Asia/Shanghai')).toEqual({
      ok: true,
      occurred: { localDate: null, precision: 'unknown' },
    })

    const { user, onExecuteCommand } = renderOrganize()
    const part1 = screen.getByTestId('split-part-0')
    fireEvent.change(within(part1).getByLabelText('正文内容（条目 #1，必填）'), {
      target: { value: '未知发生日期条目，不应残留隐藏时区。' },
    })
    fireEvent.change(within(part1).getByLabelText('发生时间精度（条目 #1）'), {
      target: { value: 'minute' },
    })
    fireEvent.change(within(part1).getByLabelText('发生日期 YYYY-MM-DD（条目 #1）'), {
      target: { value: '2026-04-14' },
    })
    fireEvent.change(within(part1).getByLabelText('发生时间（条目 #1）'), {
      target: { value: '09:30' },
    })
    fireEvent.change(within(part1).getByLabelText('时区（条目 #1，选填）'), {
      target: { value: 'Not/A_Real_Zone' },
    })

    // Switch back to unknown -> hidden date/time/zone must be cleared & not block submit
    fireEvent.change(within(part1).getByLabelText('发生时间精度（条目 #1）'), {
      target: { value: 'unknown' },
    })
    expect(within(part1).queryByLabelText('时区（条目 #1，选填）')).toBeNull()

    // Temporarily switch back to day BEFORE submit to confirm date & zone were actually cleared
    fireEvent.change(within(part1).getByLabelText('发生时间精度（条目 #1）'), {
      target: { value: 'day' },
    })
    expect(
      (within(part1).getByLabelText('发生日期 YYYY-MM-DD（条目 #1）') as HTMLInputElement).value,
    ).toBe('')
    expect((within(part1).getByLabelText('时区（条目 #1，选填）') as HTMLInputElement).value).toBe(
      '',
    )

    // Switch back to unknown and submit -> Ajv-valid with no zone key
    fireEvent.change(within(part1).getByLabelText('发生时间精度（条目 #1）'), {
      target: { value: 'unknown' },
    })
    await user.click(screen.getByRole('button', { name: '执行拆分' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted: RecordCommand = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.parts?.[0]?.occurred).toEqual({ localDate: null, precision: 'unknown' })
    expect('zone' in (emitted.parts?.[0]?.occurred ?? {})).toBe(false)
  })

  test('768px breakpoint alignment: CSS uses @media (min-width: 768px) matching JS matchMedia', () => {
    const cssPath = resolve(process.cwd(), 'web/src/views/organize/organize.module.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toContain('@media (min-width: 768px)')
    expect(css).not.toContain('@container organize-view (inline-size >= 768px)')
    expect(css).toContain('minmax(240px, 0.95fr) minmax(0, 1.35fr)')
  })

  test('P1-8: buildMergeCommand validates UUIDv4 sourceId, positive integer version, and closed locator on sourceRefs', () => {
    const validRefs: SourceRef[] = [
      { sourceId: HARNESS_SOURCE_ID, version: 1, locator: { kind: 'page', page: 2 } },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'region', page: 1, x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
      },
      { sourceId: HARNESS_SOURCE_ID, version: 1, locator: { kind: 'text', start: 0, end: 12 } },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'cell', sheet: 'Sheet1', row: 2, column: 3 },
      },
      { sourceId: HARNESS_SOURCE_ID, version: 1, locator: { kind: 'page', page: 2 } }, // duplicate
    ]
    const validRes = buildMergeCommand({
      selectedTargets: [DEFAULT_HARNESS_TARGETS[0]!, DEFAULT_HARNESS_TARGETS[1]!],
      reason: '附带合法原件引用的合并',
      sourceRefs: validRefs,
    })
    expect(validRes.ok).toBe(true)
    if (validRes.ok) {
      expect(ajv.validate(recordCommand, validRes.command)).toBe(true)
      expect(validRes.command.sourceRefs).toHaveLength(4)
    }

    const invalidCases: unknown[] = [
      { sourceId: 'not-a-uuid', version: 1 },
      { sourceId: HARNESS_SOURCE_ID, version: 0 },
      { sourceId: HARNESS_SOURCE_ID, version: 1.5 },
      { sourceId: HARNESS_SOURCE_ID, version: 1, extraProp: true },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'page', page: 1, extra: 'bad' },
      },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'region', page: 1, x: -0.1, y: 0, w: 0.5, h: 0.5 },
      },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'text', start: 10, end: 5 },
      },
      {
        sourceId: HARNESS_SOURCE_ID,
        version: 1,
        locator: { kind: 'cell', sheet: '', row: 1, column: 1 },
      },
    ]

    for (const badRef of invalidCases) {
      expect(isValidSourceRef(badRef)).toBe(false)
      const res = buildMergeCommand({
        selectedTargets: [DEFAULT_HARNESS_TARGETS[0]!, DEFAULT_HARNESS_TARGETS[1]!],
        reason: '校验非法 sourceRef',
        sourceRefs: [badRef as SourceRef],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((issue) => issue.code === 'INVALID_SOURCE_REF')).toBe(true)
      }
    }

    expect(isValidLocator({ kind: 'page', page: 1 })).toBe(true)
    expect(isValidLocator({ kind: 'unknown', page: 1 })).toBe(false)
  })

  test('P0-2: Undo dialog clears stale localUndoImpact on reopen/failed refetch, drops late responses, and blocks close while submitting', async () => {
    const revAImpact = DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_COMPENSATION_ID]!
    const revBImpact = DEFAULT_HARNESS_UNDO_IMPACTS[HARNESS_REV_BLOCKED_ID]!
    const deferredRefetchFail = createDeferred<UndoImpactPreview>()
    const deferredStaleA = createDeferred<UndoImpactPreview>()
    const deferredFreshB = createDeferred<UndoImpactPreview>()
    const deferredConfirm = createDeferred<void>()

    let callCount = 0
    const onRequestUndoImpact = vi.fn((revisionId: string) => {
      callCount += 1
      if (callCount === 1) return revAImpact
      if (callCount === 2) return deferredRefetchFail.promise
      if (callCount === 3) return deferredStaleA.promise
      if (callCount === 4) return deferredFreshB.promise
      return revisionId === HARNESS_REV_COMPENSATION_ID
        ? { ...revAImpact, compensationRequired: false, blocked: [] }
        : revBImpact
    })
    const onConfirmUndo = vi.fn(() => deferredConfirm.promise)

    const { user, rerender } = renderOrganize({
      onRequestUndoImpact,
      onConfirmUndo,
    })

    const compTrigger = screen.getByRole('button', {
      name: /查看撤销影响：合并 IN-2026-0414-01/,
    })
    const blockedTrigger = screen.getByRole('button', {
      name: /查看撤销影响：拆分早期测试草稿/,
    })

    // 1. Open rev A -> loads localUndoImpact
    await user.click(compTrigger)
    expect(screen.getByLabelText('我已核对后续影响，确认执行补偿撤销')).not.toBeNull()

    // Close -> clears localUndoImpact
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByLabelText('我已核对后续影响，确认执行补偿撤销')).toBeNull()

    // 2. Reopen rev A -> refetch fails -> stale localUndoImpact MUST NOT render!
    await user.click(compTrigger)
    await act(async () => {
      deferredRefetchFail.reject(new Error('network fail'))
      await Promise.resolve()
    })
    expect(await screen.findByTestId('undo-impact-error')).not.toBeNull()
    expect(screen.queryByLabelText('我已核对后续影响，确认执行补偿撤销')).toBeNull()
    expect((screen.getByRole('button', { name: '确认撤销' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(screen.getByRole('button', { name: '取消' }))

    // 3. Close/reopen race: open rev A (pending) -> close -> open rev B (resolves) -> late rev A discarded
    await user.click(compTrigger)
    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(blockedTrigger)
    await act(async () => {
      deferredFreshB.resolve(revBImpact)
      await Promise.resolve()
    })
    expect(await screen.findByTestId('undo-blocked-alert')).not.toBeNull()

    await act(async () => {
      deferredStaleA.resolve(revAImpact)
      await Promise.resolve()
    })
    // Still showing rev B blocked alert, not overwritten by stale rev A
    expect(screen.getByTestId('undo-blocked-alert')).not.toBeNull()
    await user.click(screen.getByRole('button', { name: '取消' }))

    // 4. While undoSubmitting is true: Cancel is disabled and Escape cannot close dialog
    await user.click(compTrigger)
    fireEvent.change(screen.getByLabelText('撤销原因（必填）'), {
      target: { value: '提交中禁止关闭测试' },
    })
    await user.click(screen.getByRole('button', { name: '确认撤销' }))
    expect(onConfirmUndo).toHaveBeenCalledTimes(1)

    const cancelWhileSubmitting = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement
    expect(cancelWhileSubmitting.disabled).toBe(true)

    await user.keyboard('{Escape}')
    // Dialog remains open while submitting
    expect(screen.getByRole('button', { name: '正在撤销…' })).not.toBeNull()

    // Switch organizeKey while onConfirmUndo is still in flight -> resets & ignores late settlement
    rerender(
      <StrictMode>
        <OrganizeView
          organizeKey="after-undo-switch"
          source={DEFAULT_HARNESS_SOURCE}
          targetRecords={DEFAULT_HARNESS_TARGETS}
          revisions={DEFAULT_HARNESS_REVISIONS}
          onRequestUndoImpact={onRequestUndoImpact}
          onConfirmUndo={onConfirmUndo}
        />
      </StrictMode>,
    )
    await act(async () => {
      deferredConfirm.reject(new Error('stale undo reject'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('undo-submit-error')).toBeNull()
  })

  test('P0-2 & P2-3: Archive dialog blocks close and segment action buttons disable during commandSubmitting', async () => {
    const deferredArchive = createDeferred<void>()
    const onExecuteCommand = vi.fn(() => deferredArchive.promise)
    const { user, onDeferSegment } = renderOrganize({ onExecuteCommand })

    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '归档处理' }))

    const archivePanel = screen.getByRole('tabpanel', { name: '归档处理' })
    await user.click(within(archivePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(archivePanel).getByRole('button', { name: '归档所选记录' }))

    await user.click(screen.getByRole('button', { name: '确认归档' }))
    expect(onExecuteCommand).toHaveBeenCalledTimes(1)

    // Archive dialog cancel is disabled & Escape cannot dismiss during commandSubmitting
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true)
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: '正在归档…' })).not.toBeNull()

    // Segment buttons in source pane are disabled during commandSubmitting
    expect(
      (screen.getByRole('button', { name: '继续拆分余段' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '余段稍后处理' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /加入拆分：片段 1/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /稍后处理：片段 1/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(onDeferSegment).not.toHaveBeenCalled()

    await act(async () => {
      deferredArchive.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '正在归档…' })).toBeNull()
    })
  })

  test('P2-2: Merge reorder prunes stale IDs and resolves index by target ID inside state updater', async () => {
    const { user, rerender, onExecuteCommand, props } = renderOrganize()

    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '合并记录' }))
    const mergePanel = screen.getByRole('tabpanel', { name: '合并记录' })

    // Select all 3 targets: [PARENT, B, C]
    await user.click(within(mergePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(mergePanel).getByLabelText(/E-2026-0412-01/))
    await user.click(within(mergePanel).getByLabelText(/E-2026-0413-02/))

    // Parent removes first target (PARENT) from targetRecords -> visible selected order is [B, C]
    rerender(
      <StrictMode>
        <OrganizeView
          {...props}
          targetRecords={[DEFAULT_HARNESS_TARGETS[1]!, DEFAULT_HARNESS_TARGETS[2]!]}
        />
      </StrictMode>,
    )

    // Promote C to primary (must resolve C inside pruned [B, C], not stale [PARENT, B, C])
    await user.click(
      within(mergePanel).getByRole('button', { name: '设为主记录：E-2026-0413-02' }),
    )
    const items = within(screen.getByTestId('merge-ordered-targets')).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]?.textContent).toContain('E-2026-0413-02')
    expect(items[1]?.textContent).toContain('E-2026-0412-01')

    fireEvent.change(within(mergePanel).getByLabelText('合并原因（必填）'), {
      target: { value: '剔除失效目标后的正确顺序合并' },
    })
    await user.click(within(mergePanel).getByRole('button', { name: '执行合并' }))
    await waitFor(() => expect(onExecuteCommand).toHaveBeenCalledTimes(1))

    const emitted: RecordCommand = onExecuteCommand.mock.calls[0]![0]
    expect(ajv.validate(recordCommand, emitted)).toBe(true)
    expect(emitted.targets).toEqual([
      { id: HARNESS_RECORD_C_ID, baseVersion: 1 },
      { id: HARNESS_RECORD_B_ID, baseVersion: 3 },
    ])
  })

  test('P1-3: focus never strands on document.body after split removal, merge boundary reorder, segment defer, narrow switch, or dialog fallback', async () => {
    const { user } = renderOrganize()

    // 1. Split part removal: 3 -> 2 focuses neighbor Remove button; 2 -> 1 focuses remaining Kind select
    const addBtn = splitControls().getByRole('button', { name: '添加拆分条目' })
    const secondRemove = () =>
      within(screen.getByTestId('split-part-1')).getByRole('button', { name: '移除拆分条目 #2' })
    await user.click(addBtn)
    await user.click(addBtn)
    await user.click(secondRemove())
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(secondRemove())

    await user.click(secondRemove())
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toBe(within(screen.getByTestId('split-part-0')).getByLabelText('记录类型（条目 #1）'))

    // 2. Merge boundary reorder: makePrimary -> moveDown; moveDown to last -> moveUp; moveUp to first -> moveDown
    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '合并记录' }))
    const mergePanel = screen.getByRole('tabpanel', { name: '合并记录' })
    await user.click(within(mergePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(mergePanel).getByLabelText(/E-2026-0412-01/))
    await user.click(within(mergePanel).getByLabelText(/E-2026-0413-02/))

    await user.click(
      within(mergePanel).getByRole('button', { name: '设为主记录：E-2026-0413-02' }),
    )
    expect(document.activeElement).toBe(
      within(mergePanel).getByRole('button', { name: '下移：E-2026-0413-02' }),
    )
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false)

    // Move index 1 (IN-2026-0414-01) down to last (index 2) -> focus shifts to enabled 上移
    await user.click(within(mergePanel).getByRole('button', { name: '下移：IN-2026-0414-01' }))
    expect(document.activeElement).toBe(
      within(mergePanel).getByRole('button', { name: '上移：IN-2026-0414-01' }),
    )
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false)

    // Move index 1 (E-2026-0412-01) up to index 0 -> focus shifts to enabled 下移
    await user.click(within(mergePanel).getByRole('button', { name: '上移：E-2026-0412-01' }))
    expect(document.activeElement).toBe(
      within(mergePanel).getByRole('button', { name: '下移：E-2026-0412-01' }),
    )
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false)

    // 3. Segment defer one -> focuses next remaining segment defer button; defer all -> focuses Split tab
    await user.click(segmentControls(/^片段 1 ·/).getByRole('button', { name: /稍后处理：片段 1/ }))
    expect(document.activeElement).toBe(segmentControls(/^片段 2 ·/).getByRole('button', { name: /稍后处理：片段 2/ }))

    const remaining = within(screen.getByTestId('organize-remaining-segments-banner'))
    await user.click(remaining.getByRole('button', { name: '余段稍后处理' }))
    expect(document.activeElement).toBe(within(modeTablist).getByRole('tab', { name: '拆分新建' }))
  })

  test('P1-3: narrow-viewport auto-switches move focus to newly visible pane heading or seeded input', async () => {
    mockNarrowViewport(true)
    const { user } = renderOrganize()

    // From source pane, click 加入拆分 -> switches to workspace and focuses seeded body textarea
    await user.click(segmentControls(/^片段 1 ·/).getByRole('button', { name: /加入拆分：片段 1/ }))
    expect(document.activeElement).toBe(within(screen.getByTestId('split-part-0')).getByLabelText('正文内容（条目 #1，必填）'))
    expect(document.activeElement).not.toBe(document.body)

    // From workspace pane, click 定位原件 -> switches to source and focuses source heading
    const workspaceHeader = screen.getByText('整理与操作', { selector: 'section h2' }).parentElement!
    await user.click(within(workspaceHeader).getByRole('button', { name: /定位原件：.*（切换查看原件）/ }))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '原件与依据' }))
    expect(document.activeElement).not.toBe(document.body)

    // From source pane, click 继续拆分余段 -> switches to workspace and focuses seeded body textarea
    const remaining = within(screen.getByTestId('organize-remaining-segments-banner'))
    await user.click(remaining.getByRole('button', { name: '继续拆分余段' }))
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
    expect(document.activeElement).not.toBe(document.body)
  })

  test('P1-3 & P1-4: Archive and Undo dialogs use getFallbackFocusTarget when trigger disables or unmounts', async () => {
    const { user, rerender, props } = renderOrganize()

    // Archive dialog trigger becomes disabled (readOnly=true) while dialog is open
    const modeTablist = screen.getByTestId('organize-mode-tablist')
    await user.click(within(modeTablist).getByRole('tab', { name: '归档处理' }))
    const archivePanel = screen.getByRole('tabpanel', { name: '归档处理' })
    await user.click(within(archivePanel).getByLabelText(/IN-2026-0414-01/))
    await user.click(within(archivePanel).getByRole('button', { name: '归档所选记录' }))

    rerender(
      <StrictMode>
        <OrganizeView {...props} readOnly={true} />
      </StrictMode>,
    )
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '确认归档' })).toBeNull()
    })
    expect(document.activeElement).toBe(within(modeTablist).getByRole('tab', { name: '归档处理' }))
    expect(document.activeElement).not.toBe(document.body)

    // Undo dialog trigger unmounts while dialog is open -> focuses surviving visible operable control
    rerender(
      <StrictMode>
        <OrganizeView {...props} readOnly={false} />
      </StrictMode>,
    )
    await user.click(screen.getByRole('button', { name: /查看撤销影响：合并 IN-2026-0414-01/ }))
    rerender(
      <StrictMode>
        <OrganizeView {...props} revisions={[DEFAULT_HARNESS_REVISIONS[1]!]} />
      </StrictMode>,
    )
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByLabelText('撤销原因（必填）')).toBeNull()
    })
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: /查看撤销影响：拆分早期测试草稿/ }),
    )
    expect(document.activeElement).not.toBe(document.body)
  })
})

describe('REQ-G05-01 Codex review fixes: stale targets/segments, undo invalidation, placeholder reuse & preview URL safety', organizeReviewCases)
