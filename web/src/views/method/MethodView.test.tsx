// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { isTemplateSnapshot, type RenderTemplate } from '../../../../contracts/template.ts'
import { escapeMarkdownInline } from '../../../../modules/render/markdown/escape.ts'
import { renderTemplate } from '../../../../modules/render/template/index.ts'
import { METHOD_PRESET_SOURCES, mountMethodViewHarness } from './harness.ts'
import {
  HANDWRITTEN_CONFIRM_LABEL,
  MethodView,
  buildInitialActionsMap,
  buildInitialIncludedStepIds,
  buildMethodIdentity,
  buildMethodTemplateSnapshot,
  collectForbiddenDecoys,
  computeProposedFieldSignature,
  makeProposedFieldKey,
  mapMethodError,
  scanCandidateOutputsForDecoys,
  scanHandwrittenWarnings,
  scanRenderedMarkdownForDecoys,
  scrubDecoysFromText,
  scrubDecoysFromTextForSource,
  serializeContextKey,
  validateMethodSourceStructure,
  type MethodExtractionSource,
  type MethodTemplateExportPayload,
  type MethodViewProps,
  type NewPlanFromMethodPayload,
} from './index.ts'

afterEach(() => {
  cleanup()
})

function renderStrict(props: MethodViewProps) {
  return render(
    <StrictMode>
      <MethodView {...props} />
    </StrictMode>,
  )
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('method-state pure logic & closed TemplateSnapshot invariants', () => {
  test('serializeContextKey strictly separates undefined, 0, -0, NaN, and string lookalikes', () => {
    const keys: ReadonlyArray<string | number | undefined> = [
      undefined,
      0,
      -0,
      Number.NaN,
      '0',
      '-0',
      'NaN',
      'undefined',
      'ctx-a',
    ]
    const tokens = keys.map((key) => serializeContextKey(key))
    expect(new Set(tokens).size).toBe(keys.length)
    expect(serializeContextKey(Number.NaN)).toBe(serializeContextKey(0 / 0))
  })

  test('buildMethodTemplateSnapshot emits strictly closed TemplateSnapshot, preserves 0 and false when opted in, and never promotes actualHistoricalValue', () => {
    const source = METHOD_PRESET_SOURCES['ac18-clean']
    const baseParams = {
      source,
      draftTitle: source.title,
      includedStepIds: buildInitialIncludedStepIds(source),
      draftActionsByStepId: buildInitialActionsMap(source),
    }

    // 1. Without opt-in: ZERO fields have `proposed` property.
    const noOptIn = buildMethodTemplateSnapshot({
      ...baseParams,
      optedInProposedKeys: new Set<string>(),
    })
    expect(noOptIn.ok).toBe(true)
    if (!noOptIn.ok) return
    expect(isTemplateSnapshot(noOptIn.snapshot)).toBe(true)
    expect(noOptIn.snapshot.scope).toBe('method')
    expect(noOptIn.snapshot.execution).toBe('planned')
    expect(noOptIn.snapshot.version).toBe(3) // currentMethodVersion 2 -> next 3
    const convergeNoOpt = noOptIn.snapshot.steps[3]
    expect(convergeNoOpt).toBeDefined()
    for (const f of convergeNoOpt?.fields ?? []) {
      expect('proposed' in f).toBe(false)
    }

    // 2. Opt in index 0 (0 mV), index 1 (false), AND forcibly attempt index 2 (only actualHistoricalValue: 3)
    const optedIn = buildMethodTemplateSnapshot({
      ...baseParams,
      optedInProposedKeys: new Set<string>([
        makeProposedFieldKey('step-converge', 0),
        makeProposedFieldKey('step-converge', 1),
        makeProposedFieldKey('step-converge', 2),
      ]),
    })
    expect(optedIn.ok).toBe(true)
    if (!optedIn.ok) return
    expect(isTemplateSnapshot(optedIn.snapshot)).toBe(true)
    const fields = optedIn.snapshot.steps[3]?.fields
    expect(fields?.[0]).toEqual({
      label: '偏移',
      unit: 'mV',
      proposed: { role: 'planned', value: 0 },
    })
    expect(fields?.[1]).toEqual({
      label: '启用补偿',
      proposed: { role: 'planned', value: false },
    })
    // Field 2 has only actualHistoricalValue: 3 -> MUST NOT emit `proposed`!
    expect(fields?.[2]).toEqual({ label: '重复次数' })
    expect(JSON.stringify(optedIn.snapshot)).not.toContain('-1.42')
    expect(JSON.stringify(optedIn.snapshot)).not.toContain('E-018')
    expect(JSON.stringify(optedIn.snapshot)).not.toContain('L-18')
    expect(JSON.stringify(optedIn.snapshot)).not.toContain('PRIVATE_PATH')
  })

  test('scrubDecoysFromText removes decoy tokens, Windows/POSIX paths, and emails cleanly', () => {
    const source = METHOD_PRESET_SOURCES['ac18-decoys']
    const decoys = collectForbiddenDecoys(source)

    const scrubbedAction = scrubDecoysFromText(
      '准备处理组（参考 E-018 / L-18，详见 PRIVATE_USER 的 PRIVATE_PATH）',
      decoys,
      '通用操作步骤',
    )
    expect(scrubbedAction).toBe('准备处理组')

    const scrubbedPathAndEmail = scrubDecoysFromText(
      '导入 C:\\Users\\alice\\data.csv 与 /home/bob/scan.dat 并邮件 researcher@lab.example',
      decoys,
      '通用操作步骤',
    )
    expect(scrubbedPathAndEmail).not.toContain('C:\\Users')
    expect(scrubbedPathAndEmail).not.toContain('/home/bob')
    expect(scrubbedPathAndEmail).not.toContain('researcher@lab.example')
  })

  test('mapMethodError sanitizes unknown errors and never echoes raw URLs, paths, or tokens', () => {
    const mapped = mapMethodError(
      new Error('https://secret.lab/api?token=SECRET_999 C:\\Users\\alice\\private.db'),
    )
    expect(mapped.code).toBe('UNKNOWN_FAILURE')
    expect(mapped.message).not.toContain('SECRET_999')
    expect(mapped.message).not.toContain('https://')
    expect(mapped.message).not.toContain('C:\\Users')
  })
})

describe('MethodView — Retained/Cleared Audit, Decoy Hard Block & Handwritten Confirmation (AC18)', () => {
  test('renders retained whitelist vs mandatory cleared list, hard-blocks private decoys without echoing raw secrets in alert, scrubs cleanly, and enforces handwritten confirmation gate', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-decoys'],
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    expect(screen.getByTestId('method-view-root')).toBeTruthy()

    // Retained vs Cleared auditable checklists
    const retained = screen.getByTestId('method-retained-list')
    expect(retained.textContent).toContain('v3')
    expect(retained.textContent).toContain('v2')
    expect(retained.textContent).toContain('scope: method')

    const cleared = screen.getByTestId('method-cleared-list')
    expect(cleared.textContent).toContain('历史实验与记录编号：已清空 2 项')
    expect(cleared.textContent).toContain('历史样本编号：已清空 2 项')
    expect(cleared.textContent).toContain('历史实测值与结果：已清空 3 项')
    expect(cleared.textContent).toContain('零历史数据进入纯方法模板')
    // Cleared audit must not echo raw private secret strings
    expect(cleared.textContent).not.toContain('PRIVATE_PATH')
    expect(cleared.textContent).not.toContain('PRIVATE_USER')
    expect(cleared.textContent).not.toContain('PRIVATE_DISCUSSION')

    // Decoy alert active and does NOT echo raw secret tokens
    const decoyAlert = screen.getByTestId('method-decoy-alert')
    expect(decoyAlert.getAttribute('role')).toBe('alert')
    expect(decoyAlert.textContent).toContain('step-branch-b')
    expect(decoyAlert.textContent).not.toContain('PRIVATE_PATH')
    expect(decoyAlert.textContent).not.toContain('PRIVATE_USER')

    // Preview, Export, and Create Plan are all blocked by private decoy
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()

    // One-click scrub clears decoys cleanly from step-branch-b
    await user.click(screen.getByTestId('method-scrub-decoys-btn'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect(
      (screen.getByTestId('method-action-input-step-branch-b') as HTMLInputElement).value,
    ).toBe('准备处理组')

    // Preview is now enabled so user can inspect pure Markdown while checking handwritten warnings
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(false)

    // Handwritten warning confirmation gate STILL blocks export & plan creation until checked
    const warningsBox = screen.getByTestId('method-handwritten-warnings')
    expect(warningsBox.textContent).toContain('疑似历史日期')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    const confirmCheckbox = screen.getByTestId('method-handwritten-confirm') as HTMLInputElement
    expect(screen.getByLabelText(HANDWRITTEN_CONFIRM_LABEL)).toBe(confirmCheckbox)
    await user.click(confirmCheckbox)

    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(false)

    // Editing a step action to add a Windows path immediately re-triggers hard block & resets confirmation
    const actionInputA = screen.getByTestId('method-action-input-step-branch-a') as HTMLInputElement
    await user.clear(actionInputA)
    const editedAction = '读取 C:\\Users\\alice\\secret.csv'
    await user.paste(editedAction)
    expect(actionInputA.value).toBe(editedAction)
    expect(screen.getByTestId('method-decoy-alert').textContent).toContain('本机绝对路径特征')
    expect(screen.getByTestId('method-decoy-alert').textContent).not.toContain('C:\\Users\\alice')
    expect(confirmCheckbox.checked).toBe(false)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('MethodView — Step Deletion Impact, Opt-In Proposed Values (0/false), Markdown Preview & Export', () => {
  test('removing optional step displays downstream dependency impact, re-indexes dependsOn, preserves 0 and false proposed values, and exports pure Markdown without HTML injection', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )

    renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-clean'],
      onExportMethodTemplate: onExport,
    })

    // Initially no step deletion impact banner
    expect(screen.queryByTestId('method-step-delete-impact')).toBeNull()

    // Uncheck optional QC step (depended on by step-converge)
    const optionalToggle = screen.getByTestId(
      'method-step-toggle-step-optional-qc',
    ) as HTMLInputElement
    expect(optionalToggle.checked).toBe(true)
    await user.click(optionalToggle)
    expect(optionalToggle.checked).toBe(false)

    // Dependency impact banner explicitly names removed step and affected downstream step
    const impactBanner = screen.getByTestId('method-step-delete-impact')
    expect(impactBanner.getAttribute('role')).toBe('status')
    expect(impactBanner.textContent).toContain('可选质控抽检')
    expect(impactBanner.textContent).toContain('比较')
    expect(impactBanner.textContent).toContain('步骤 1、2')

    // Opt in `0` mV and `false` compensation; index 2 (only actualHistoricalValue) must remain disabled
    const prop0 = screen.getByTestId(
      'method-proposed-toggle-step-converge-0',
    ) as HTMLInputElement
    const prop1 = screen.getByTestId(
      'method-proposed-toggle-step-converge-1',
    ) as HTMLInputElement
    const prop2 = screen.getByTestId(
      'method-proposed-toggle-step-converge-2',
    ) as HTMLInputElement
    expect(prop0.checked).toBe(false)
    expect(prop1.checked).toBe(false)
    expect(prop2.disabled).toBe(true)

    await user.click(prop0)
    await user.click(prop1)

    // Retained list visibly includes both 0 and false
    const retained = screen.getByTestId('method-retained-list')
    expect(retained.textContent).toContain('偏移 = 0 mV')
    expect(retained.textContent).toContain('启用补偿 = false')

    // Preview pure Markdown rendered by real renderTemplate
    await user.click(screen.getByTestId('method-preview-md-btn'))
    const mdOutput = screen.getByTestId('method-markdown-output')
    expect(mdOutput.tagName).toBe('PRE')
    expect(mdOutput.textContent).toContain('对照方案')
    expect(mdOutput.textContent).toContain('准备对照')
    expect(mdOutput.textContent).toContain('准备处理组')
    expect(mdOutput.textContent).toContain('比较')
    expect(mdOutput.textContent).toContain('0')
    expect(mdOutput.textContent).toContain('false')
    expect(mdOutput.textContent).not.toContain('可选质控抽检')
    expect(mdOutput.textContent).not.toContain('-1.42')
    expect(mdOutput.textContent).not.toContain('PRIVATE_PATH')
    expect(mdOutput.textContent).not.toContain('PRIVATE_USER')
    expect(mdOutput.textContent).not.toContain('PRIVATE_DISCUSSION')
    expect(mdOutput.textContent).not.toContain('E-018')
    expect(mdOutput.textContent).not.toContain('L-18')
    expect(mdOutput.textContent).not.toContain('raw_l18_scan.png')

    // Export invokes callback with strictly closed snapshot, remapped dependsOn [1, 2], and clean Markdown
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => {
      expect(onExport).toHaveBeenCalledTimes(1)
    })

    const exported = onExport.mock.calls[0]?.[0]
    expect(exported).toBeDefined()
    if (!exported) return
    expect(isTemplateSnapshot(exported.snapshot)).toBe(true)
    expect(exported.snapshot.version).toBe(3)
    expect(exported.snapshot.steps).toHaveLength(3)
    expect(exported.snapshot.steps[2]?.dependsOn).toEqual([1, 2])
    expect(exported.snapshot.steps[2]?.fields).toEqual([
      { label: '偏移', unit: 'mV', proposed: { role: 'planned', value: 0 } },
      { label: '启用补偿', proposed: { role: 'planned', value: false } },
      { label: '重复次数' },
    ])
    expect(exported.markdown).toBe(mdOutput.textContent)
    expect(exported.clientOperationId).toMatch(/^method-export-/)
  })

  test('renders HTML-like template text strictly as plain text in <pre> (zero XSS) and blocks if injected renderer leaks a decoy or throws', async () => {
    const user = userEvent.setup()
    const htmlPayloadSource: MethodExtractionSource = {
      ...METHOD_PRESET_SOURCES['ac18-clean'],
      title: '对照<img src=x onerror=alert(1)>方案',
    }

    const { rerender } = renderStrict({
      source: htmlPayloadSource,
      onExportMethodTemplate: vi.fn(),
    })

    await user.click(screen.getByTestId('method-preview-md-btn'))
    const mdPre = screen.getByTestId('method-markdown-output')
    expect(mdPre.querySelector('img')).toBeNull()
    expect(mdPre.querySelector('script')).toBeNull()

    // Defense-in-depth: if an injected renderer emits a private decoy, hard-block display and export
    const leakyRenderer: RenderTemplate = () => '# 方案\n泄漏 PRIVATE_USER'
    rerender(
      <StrictMode>
        <MethodView
          contextKey="leaky"
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          renderTemplate={leakyRenderer}
          onExportMethodTemplate={vi.fn()}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    // Throwing renderer is handled gracefully without crashing
    const throwingRenderer: RenderTemplate = () => {
      throw new Error('INVALID_TEMPLATE_SNAPSHOT')
    }
    rerender(
      <StrictMode>
        <MethodView
          contextKey="throwing"
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          renderTemplate={throwingRenderer}
          onExportMethodTemplate={vi.fn()}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  test('cannot uncheck the last remaining included step', async () => {
    const user = userEvent.setup()
    renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-clean'],
    })

    await user.click(screen.getByTestId('method-step-toggle-step-branch-b'))
    await user.click(screen.getByTestId('method-step-toggle-step-optional-qc'))
    await user.click(screen.getByTestId('method-step-toggle-step-converge'))

    const lastToggle = screen.getByTestId('method-step-toggle-step-branch-a') as HTMLInputElement
    expect(lastToggle.checked).toBe(true)
    expect(lastToggle.disabled).toBe(true)
  })
})

describe('MethodView — Create New Unexecuted Plan & AC19 Zero-Sample Computational Preset', () => {
  test('validates plan group count, opens native Dialog with safe focus on Cancel, and emits execution="planned" with countedRuns=0', async () => {
    const user = userEvent.setup()
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-clean'],
      onCreatePlanFromMethod: onCreatePlan,
    })

    const groupInput = screen.getByTestId('method-plan-group-count') as HTMLInputElement
    expect(groupInput.value).toBe('1')

    // Invalid value ("0") shows accessible validation error and moves focus back to input
    await user.clear(groupInput)
    await user.type(groupInput, '0')
    await user.click(screen.getByTestId('method-create-plan-btn'))
    expect(groupInput.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(groupInput)
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Valid value ("3") opens native Dialog with safe initial focus on Cancel
    await user.clear(groupInput)
    await user.type(groupInput, '3')
    await user.click(screen.getByTestId('method-create-plan-btn'))

    const dialog = document.querySelector('dialog[open]') as HTMLElement
    expect(dialog).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(dialog.textContent).toContain('execution: planned')
    expect(dialog.textContent).toContain('countedRuns: 0')
    expect(dialog.textContent).toContain('3 组')

    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => {
      expect(onCreatePlan).toHaveBeenCalledTimes(1)
    })

    const payload = onCreatePlan.mock.calls[0]?.[0]
    expect(payload).toBeDefined()
    if (!payload) return
    expect(payload.execution).toBe('planned')
    expect(payload.countedRuns).toBe(0)
    expect(payload.methodVersion).toBe(3)
    expect(payload.groupCount).toBe(3)
    expect(isTemplateSnapshot(payload.snapshot)).toBe(true)
    expect(screen.getByTestId('method-status-banner').textContent).toContain('3 组未执行新计划')
  })

  test('AC19 zero-sample computational preset previews, exports, and creates unexecuted plan with 0 physical samples', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    renderStrict({
      source: METHOD_PRESET_SOURCES['ac19-compute-no-samples'],
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    const cleared = screen.getByTestId('method-cleared-list')
    expect(cleared.textContent).toContain('历史样本编号：已清空 0 项')
    expect(cleared.textContent).toContain('无物理样本')

    // Opt in 0 damping bias & false adaptive step
    await user.click(screen.getByTestId('method-proposed-toggle-step-param-sweep-0'))
    await user.click(screen.getByTestId('method-proposed-toggle-step-param-sweep-1'))

    await user.click(screen.getByTestId('method-preview-md-btn'))
    const md = screen.getByTestId('method-markdown-output')
    expect(md.textContent).toContain('数值网格参数扫描与收敛方法')
    expect(md.textContent).not.toContain('C-009')
    expect(md.textContent).not.toContain('solver_log_009.txt')

    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.snapshot.version).toBe(2)

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlan).toHaveBeenCalledTimes(1))
    expect(onCreatePlan.mock.calls[0]?.[0]?.execution).toBe('planned')
    expect(onCreatePlan.mock.calls[0]?.[0]?.countedRuns).toBe(0)
  })
})

describe('MethodView — ContextKey Synchronous Reset, ReadOnly/Offline, In-Flight Mutex & Retry Idempotency', () => {
  test('synchronous contextKey switch (0 -> -0 -> NaN) resets edits, preview, dialog, and ignores stale in-flight completions', async () => {
    const user = userEvent.setup()
    const deferredExport = createDeferred<void>()
    const onExport = vi.fn(() => deferredExport.promise)
    const onCreatePlan = vi.fn(async () => undefined)

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey={0}
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // Mutate title, open preview, open plan dialog, and start in-flight export
    const titleInput = screen.getByTestId('method-title-input') as HTMLInputElement
    await user.clear(titleInput)
    await user.type(titleInput, '已编辑临时标题')
    await user.click(screen.getByTestId('method-preview-md-btn'))
    expect(screen.getByTestId('method-markdown-output')).toBeTruthy()
    await user.click(screen.getByTestId('method-create-plan-btn'))
    expect(document.querySelector('dialog[open]')).toBeTruthy()

    // Start in-flight export via button click before closing dialog (test synchronous switch)
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExport).toHaveBeenCalledTimes(1)

    // Switch contextKey from 0 to -0 -> MUST synchronously reset title, preview, and dialog!
    rerender(
      <StrictMode>
        <MethodView
          contextKey={-0}
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('对照方案')
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Resolving the stale export from contextKey=0 MUST NOT mutate contextKey=-0 banner
    await act(async () => {
      deferredExport.resolve(undefined)
      await Promise.resolve()
    })
    expect(screen.getByTestId('method-status-banner').textContent).not.toContain('已编辑临时标题')

    // Switching -0 -> NaN also resets cleanly
    const titleAfter = screen.getByTestId('method-title-input') as HTMLInputElement
    await user.clear(titleAfter)
    await user.type(titleAfter, '第二上下文修改')
    rerender(
      <StrictMode>
        <MethodView
          contextKey={Number.NaN}
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('对照方案')
  })

  test('enforces readOnly and offline guards while keeping local Markdown preview accessible offline', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onCreatePlan = vi.fn()

    const { rerender } = renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-clean'],
      readOnly: true,
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    expect((screen.getByTestId('method-title-input') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(false)

    // Switch to offline (writable locally, network mutations disabled)
    rerender(
      <StrictMode>
        <MethodView
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          readOnly={false}
          offline={true}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('method-preview-md-btn'))
    expect(screen.getByTestId('method-markdown-output')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(onExport).not.toHaveBeenCalled()
    expect(onCreatePlan).not.toHaveBeenCalled()
  })

  test('blocks synchronous double-click in-flight and preserves stable clientOperationId across failed retries', async () => {
    const user = userEvent.setup()
    const firstExportDeferred = createDeferred<void>()
    let exportCalls = 0
    const onExport = vi.fn((_payload: MethodTemplateExportPayload) => {
      exportCalls += 1
      if (exportCalls === 1) return firstExportDeferred.promise
      return Promise.resolve()
    })

    let planCalls = 0
    const onCreatePlan = vi.fn((_payload: NewPlanFromMethodPayload) => {
      planCalls += 1
      if (planCalls === 1) return Promise.reject({ code: 'TEMPORARY_FAILURE' })
      return Promise.resolve()
    })

    renderStrict({
      source: METHOD_PRESET_SOURCES['ac18-clean'],
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    // Rapid synchronous double-click on export -> only 1 call dispatched!
    const exportBtn = screen.getByTestId('method-export-btn')
    fireEvent.click(exportBtn)
    fireEvent.click(exportBtn)
    expect(onExport).toHaveBeenCalledTimes(1)
    const firstExportOpId = onExport.mock.calls[0]?.[0]?.clientOperationId
    expect(firstExportOpId).toBeTruthy()

    // Fail first export -> retry MUST reuse exact same clientOperationId!
    await act(async () => {
      firstExportDeferred.reject({ code: 'TEMPORARY_FAILURE' })
      await Promise.resolve()
    })
    await waitFor(() => {
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)
    })

    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => {
      expect(onExport).toHaveBeenCalledTimes(2)
    })
    expect(onExport.mock.calls[1]?.[0]?.clientOperationId).toBe(firstExportOpId)

    // Third export after success gets a fresh clientOperationId!
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => {
      expect(onExport).toHaveBeenCalledTimes(3)
    })
    expect(onExport.mock.calls[2]?.[0]?.clientOperationId).not.toBe(firstExportOpId)

    // Create plan fail + retry -> reuses exact same clientOperationId!
    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => {
      expect(onCreatePlan).toHaveBeenCalledTimes(1)
    })
    const firstPlanOpId = onCreatePlan.mock.calls[0]?.[0]?.clientOperationId
    expect(firstPlanOpId).toBeTruthy()
    // Dialog remains open with error alert on failure
    const openDialog = document.querySelector('dialog[open]') as HTMLElement
    expect(openDialog).toBeTruthy()
    expect(within(openDialog).getByRole('alert').textContent).toContain('重试')

    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => {
      expect(onCreatePlan).toHaveBeenCalledTimes(2)
    })
    expect(onCreatePlan.mock.calls[1]?.[0]?.clientOperationId).toBe(firstPlanOpId)
  })
})

describe('mountMethodViewHarness — presets, updates, retry flags & event log', () => {
  test('mounts ac18-decoys, switches presets via update(), logs exports/plans, and supports failNextExport / failNextCreatePlan', async () => {
    const user = userEvent.setup()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const handle = mountMethodViewHarness(container, {
      preset: 'ac18-clean',
      failNextExport: true,
      failNextCreatePlan: true,
    })

    try {
      await waitFor(() => {
        expect(within(container).getByTestId('method-view-root')).toBeTruthy()
      })

      // First export fails, second succeeds with identical clientOperationId
      await user.click(within(container).getByTestId('method-export-btn'))
      await waitFor(() => {
        expect(handle.getLog().exports).toHaveLength(1)
      })
      await user.click(within(container).getByTestId('method-export-btn'))
      await waitFor(() => {
        expect(handle.getLog().exports).toHaveLength(2)
      })
      expect(handle.getLog().exports[0]?.clientOperationId).toBe(
        handle.getLog().exports[1]?.clientOperationId,
      )

      // First create plan fails, second succeeds with identical clientOperationId
      await user.click(within(container).getByTestId('method-create-plan-btn'))
      await user.click(within(container).getByTestId('method-new-plan-dialog-confirm'))
      await waitFor(() => {
        expect(handle.getLog().createdPlans).toHaveLength(1)
      })
      await user.click(within(container).getByTestId('method-new-plan-dialog-confirm'))
      await waitFor(() => {
        expect(handle.getLog().createdPlans).toHaveLength(2)
      })
      expect(handle.getLog().createdPlans[0]?.clientOperationId).toBe(
        handle.getLog().createdPlans[1]?.clientOperationId,
      )

      // Switch to ac19-compute-no-samples preset via update()
      await act(async () => {
        handle.update({ preset: 'ac19-compute-no-samples' })
      })
      await waitFor(() => {
        expect(within(container).getByTestId('method-cleared-list').textContent).toContain(
          '历史样本编号：已清空 0 项',
        )
      })
    } finally {
      await act(async () => {
        handle.unmount()
      })
      container.remove()
    }
  })
})

describe('MethodView — Adversarial Hardening Regressions', () => {
  test('prototype-key stepIds (__proto__, constructor, toString) render, edit, toggle, and preview without hitting Object.prototype', async () => {
    const user = userEvent.setup()
    const protoSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-PROTO-01',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '原型安全验证模板',
      steps: [
        {
          stepId: '__proto__',
          action: '准备基准相',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['基准相'],
          fields: [],
        },
        {
          stepId: 'constructor',
          action: '可选中间校验',
          optional: true,
          dependsOnIds: ['__proto__'],
          inputs: ['基准相'],
          outputs: ['校验结果'],
          fields: [],
        },
        {
          stepId: 'toString',
          action: '汇总判定',
          optional: false,
          dependsOnIds: ['__proto__', 'constructor'],
          inputs: ['基准相'],
          outputs: ['最终结论'],
          fields: [],
        },
      ],
      historicalStripped: {
        recordCodes: [],
        sampleCodes: [],
        actualDates: [],
        attachmentNames: [],
        personalIdentifiers: [],
        privatePaths: [],
        discussionComments: [],
        reworkLinks: [],
      },
      privateDecoys: [],
    }

    renderStrict({
      source: protoSource,
      onExportMethodTemplate: vi.fn(),
      onCreatePlanFromMethod: vi.fn(),
    })

    const protoInput = screen.getByTestId('method-action-input-__proto__') as HTMLInputElement
    const toStringInput = screen.getByTestId('method-action-input-toString') as HTMLInputElement
    expect(protoInput.value).toBe('准备基准相')
    expect(toStringInput.value).toBe('汇总判定')
    expect(toStringInput.value).not.toContain('function toString')

    await user.clear(protoInput)
    await user.type(protoInput, '准备标准基准相')
    await user.click(screen.getByTestId('method-step-toggle-constructor'))

    const impact = screen.getByTestId('method-step-delete-impact')
    expect(impact.textContent).toContain('可选中间校验')
    expect(impact.textContent).toContain('汇总判定')

    await user.click(screen.getByTestId('method-preview-md-btn'))
    const md = screen.getByTestId('method-markdown-output')
    expect(md.textContent).toContain('准备标准基准相')
    expect(md.textContent).toContain('汇总判定')
    expect(md.textContent).not.toContain('function toString')
  })

  test('BiDi override \\u202e and throwing renderTemplate disable BOTH export and create-plan and never claim ready', () => {
    const bidiSource: MethodExtractionSource = {
      ...METHOD_PRESET_SOURCES['ac18-clean'],
      title: '对照\u202e方案',
    }

    const { rerender } = renderStrict({
      contextKey: 'bidi-test',
      source: bidiSource,
      onExportMethodTemplate: vi.fn(),
      onCreatePlanFromMethod: vi.fn(),
    })

    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    const bidiBanner = screen.getByTestId('method-status-banner')
    expect(bidiBanner.textContent).not.toContain('提取就绪')
    expect(bidiBanner.textContent).toContain('控制字符')

    // Injected throwing renderTemplate MUST also disable BOTH export & create-plan and surface error
    const throwingRenderer: RenderTemplate = () => {
      throw new Error('INVALID_TEMPLATE_SNAPSHOT')
    }
    rerender(
      <StrictMode>
        <MethodView
          contextKey="throwing-renderer-gate"
          source={METHOD_PRESET_SOURCES['ac18-clean']}
          renderTemplate={throwingRenderer}
          onExportMethodTemplate={vi.fn()}
          onCreatePlanFromMethod={vi.fn()}
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    const throwBanner = screen.getByTestId('method-status-banner')
    expect(throwBanner.textContent).not.toContain('提取就绪')
    expect(throwBanner.textContent).toContain('校验未通过')
  })

  test('detects and scrubs forward-slash Windows drive path D:/Raw/20260412_E01.dta, nested split decoys, and stays honest when non-editable metadata still has decoys', async () => {
    const user = userEvent.setup()

    // Multi-pass fixpoint scrub removes nested split tokens in one call
    const nestedScrubbed = scrubDecoysFromText(
      '处理 PRIVATE_(PRIVATE_USER)USER 数据',
      ['PRIVATE_USER'],
      '通用操作步骤',
    )
    expect(nestedScrubbed).not.toContain('PRIVATE_USER')

    // Forward-slash Windows drive path detection + scrub in UI
    const drivePathSource: MethodExtractionSource = {
      ...METHOD_PRESET_SOURCES['ac18-clean'],
      steps: METHOD_PRESET_SOURCES['ac18-clean'].steps.map((step) =>
        step.stepId === 'step-branch-b'
          ? { ...step, action: '读取 D:/Raw/20260412_E01.dta 并归一化' }
          : step,
      ),
    }

    const { rerender } = renderStrict({
      contextKey: 'drive-path',
      source: drivePathSource,
      onExportMethodTemplate: vi.fn(),
      onCreatePlanFromMethod: vi.fn(),
    })

    const alert = screen.getByTestId('method-decoy-alert')
    expect(alert.textContent).toContain('本机绝对路径特征')
    expect(alert.textContent).not.toContain('D:/Raw')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    await user.click(screen.getByTestId('method-scrub-decoys-btn'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    const scrubbedInput = screen.getByTestId(
      'method-action-input-step-branch-b',
    ) as HTMLInputElement
    expect(scrubbedInput.value).not.toContain('D:/Raw')
    expect(scrubbedInput.value).toContain('读取')
    expect(scrubbedInput.value).toContain('并归一化')

    // Non-editable rule decoy stays blocked after scrub and NEVER shows a green success message
    const mixedDecoySource: MethodExtractionSource = {
      ...METHOD_PRESET_SOURCES['ac18-clean'],
      steps: METHOD_PRESET_SOURCES['ac18-clean'].steps.map((step) =>
        step.stepId === 'step-branch-b'
          ? {
              ...step,
              action: '准备处理组（详见 PRIVATE_USER）',
              rule: '必须参考 PRIVATE_PATH 执行',
            }
          : step,
      ),
    }
    rerender(
      <StrictMode>
        <MethodView
          contextKey="mixed-noneditable"
          source={mixedDecoySource}
          onExportMethodTemplate={vi.fn()}
          onCreatePlanFromMethod={vi.fn()}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('method-scrub-decoys-btn'))
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect(screen.getByTestId('method-status-banner').textContent).toContain('不可编辑元数据仍存在')
    expect(screen.getByTestId('method-status-banner').textContent).not.toContain('已一键清除可编辑文本')
  })
})

function makeEmptyHistorical(): MethodExtractionSource['historicalStripped'] {
  return {
    recordCodes: [],
    sampleCodes: [],
    actualDates: [],
    attachmentNames: [],
    personalIdentifiers: [],
    privatePaths: [],
    discussionComments: [],
    reworkLinks: [],
  }
}

function makeSimpleCandidateSource(params: {
  sourceWorkflowCode: string
  sourceWorkflowVersion?: number
  currentMethodVersion?: number
  title: string
  fields: MethodExtractionSource['steps'][number]['fields']
}): MethodExtractionSource {
  return {
    sourceWorkflowCode: params.sourceWorkflowCode,
    sourceWorkflowVersion: params.sourceWorkflowVersion ?? 1,
    currentMethodVersion: params.currentMethodVersion ?? 1,
    title: params.title,
    steps: [
      {
        stepId: 's',
        action: '执行标准步骤',
        optional: false,
        dependsOnIds: [],
        inputs: ['原料'],
        outputs: ['结果'],
        fields: params.fields,
      },
    ],
    historicalStripped: makeEmptyHistorical(),
    privateDecoys: [],
  }
}

describe('MethodView — G14 Rework Regressions (Identity Collisions, Structure Validation, Reconfirmation & Late Responses)', () => {
  test('buildMethodIdentity is collision-free across pipe delimiters, JSON syntax chars, and special numbers, and switching ("a", "X|Y") -> ("a|X", "Y") fully resets title & candidate selection', async () => {
    const user = userEvent.setup()
    const sourceAlpha = makeSimpleCandidateSource({
      sourceWorkflowCode: 'X|Y',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: 'alpha-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 7 }],
    })
    const sourceBeta = makeSimpleCandidateSource({
      sourceWorkflowCode: 'Y',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: 'beta-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 789 }],
    })

    // Exact Codex repro collision pair + additional adversarial delimiter/number pairs
    const idA = buildMethodIdentity('a', sourceAlpha)
    const idB = buildMethodIdentity('a|X', sourceBeta)
    expect(idA).not.toBe(idB)

    const adversarialIds = [
      idA,
      idB,
      buildMethodIdentity('a", "b', { ...sourceAlpha, sourceWorkflowCode: 'c' }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowCode: 'b", "c' }),
      buildMethodIdentity('a\0X', { ...sourceAlpha, sourceWorkflowCode: 'Y' }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowCode: '\0XY' }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowVersion: 0 }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowVersion: -0 }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowVersion: Number.NaN }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowVersion: Number.POSITIVE_INFINITY }),
      buildMethodIdentity('a', { ...sourceAlpha, sourceWorkflowVersion: Number.NEGATIVE_INFINITY }),
      buildMethodIdentity(undefined, { ...sourceAlpha, sourceWorkflowCode: '' }),
      buildMethodIdentity('', { ...sourceAlpha, sourceWorkflowCode: '' }),
    ]
    expect(new Set(adversarialIds).size).toBe(adversarialIds.length)

    // Real jsdom + StrictMode render switching ('a', 'X|Y') -> ('a|X', 'Y')
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="a"
          source={sourceAlpha}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('alpha-only')
    const toggleAlpha = screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement
    await user.click(toggleAlpha)
    expect(toggleAlpha.checked).toBe(true)

    await user.click(screen.getByTestId('method-preview-md-btn'))
    expect(screen.getByTestId('method-markdown-output').textContent).toContain('7')

    // Switch to previously colliding ('a|X', 'Y') with beta-only & candidate 789
    rerender(
      <StrictMode>
        <MethodView
          contextKey="a|X"
          source={sourceBeta}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )

    // Title MUST reset to beta-only, candidate MUST be unchecked, preview closed
    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('beta-only')
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()

    // Exporting context B emits beta-only with ZERO proposed value (neither alpha-only nor 789!)
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    const exported = onExport.mock.calls[0]?.[0]
    expect(exported).toBeDefined()
    if (!exported) return
    expect(exported.snapshot.title).toBe('beta-only')
    expect(exported.snapshot.steps[0]?.fields).toEqual([{ label: '温度', unit: '℃' }])
    expect(JSON.stringify(exported.snapshot)).not.toContain('alpha-only')
    expect(JSON.stringify(exported.snapshot)).not.toContain('789')
    expect(exported.markdown).toContain('beta-only')
    expect(exported.markdown).not.toContain('alpha-only')
    expect(exported.markdown).not.toContain('789')
  })

  test('same-identity candidate change (7 -> 789), revert (789 -> 7), and field reordering ([A(7), B(789)] -> [B(789), A(7)]) prune opt-ins, strip 789 from snapshot/Markdown, and block export until reconfirmed', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    // Verify field signature distinguishes value, type, label, unit, and index
    expect(
      computeProposedFieldSignature('s', 0, { label: 'A', plannedCandidate: 7 }),
    ).not.toBe(
      computeProposedFieldSignature('s', 0, { label: 'A', plannedCandidate: 789 }),
    )
    expect(
      computeProposedFieldSignature('s', 0, { label: 'A', plannedCandidate: 0 }),
    ).not.toBe(
      computeProposedFieldSignature('s', 0, { label: 'A', plannedCandidate: -0 }),
    )

    const source7 = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-SAME',
      title: 'alpha-only',
      fields: [
        { label: '参数A', unit: 'mV', plannedCandidate: 7 },
        { label: '参数B', unit: 'mV', plannedCandidate: 789 },
      ],
    })
    const source789 = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-SAME',
      title: 'alpha-only',
      fields: [
        { label: '参数A', unit: 'mV', plannedCandidate: 789 },
        { label: '参数B', unit: 'mV', plannedCandidate: 789 },
      ],
    })
    const sourceReordered = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-SAME',
      title: 'alpha-only',
      fields: [
        { label: '参数B', unit: 'mV', plannedCandidate: 789 },
        { label: '参数A', unit: 'mV', plannedCandidate: 7 },
      ],
    })

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="same-ctx"
          source={source7}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // User opts in 参数A = 7 and opens preview
    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      true,
    )
    await user.click(screen.getByTestId('method-preview-md-btn'))
    expect(screen.getByTestId('method-markdown-output').textContent).toContain('7')

    // 1. Same-identity candidate mutation 7 -> 789
    rerender(
      <StrictMode>
        <MethodView
          contextKey="same-ctx"
          source={source789}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // Immediately unchecks s::0, closes stale preview, shows reconfirm banner, blocks export & create-plan
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()
    const reconfirmBanner = screen.getByTestId('method-source-reconfirm-banner')
    expect(reconfirmBanner.getAttribute('role')).toBe('alert')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Clicking disabled export invokes callback 0 times
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExport).toHaveBeenCalledTimes(0)

    // Previewing fresh Markdown does NOT leak 789
    await user.click(screen.getByTestId('method-preview-md-btn'))
    expect(screen.getByTestId('method-markdown-output').textContent).not.toContain('789')

    // 2. Reverting 789 -> 7 MUST NOT resurrect the pruned opt-in
    rerender(
      <StrictMode>
        <MethodView
          contextKey="same-ctx"
          source={source7}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    // Explicitly reconfirming unlocks export without resurrecting 7 or leaking 789
    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    expect(screen.queryByTestId('method-source-reconfirm-banner')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.snapshot.steps[0]?.fields).toEqual([
      { label: '参数A', unit: 'mV' },
      { label: '参数B', unit: 'mV' },
    ])
    expect(onExport.mock.calls[0]?.[0]?.markdown).not.toContain('789')

    // 3. Opt into 参数A = 7 at index 0, then reorder fields [A(7), B(789)] -> [B(789), A(7)]
    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      true,
    )

    rerender(
      <StrictMode>
        <MethodView
          contextKey="same-ctx"
          source={sourceReordered}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // Both checkboxes MUST be unchecked and export blocked until reconfirmed!
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect((screen.getByTestId('method-proposed-toggle-s-1') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Opting into the new position (index 1: 参数A = 7) updates selection,
    // while reconfirm gate stays active until method-reconfirm-changes-btn is explicitly clicked
    await user.click(screen.getByTestId('method-proposed-toggle-s-1'))
    expect((screen.getByTestId('method-proposed-toggle-s-1') as HTMLInputElement).checked).toBe(
      true,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    expect(screen.queryByTestId('method-source-reconfirm-banner')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(2))
    const reorderedExport = onExport.mock.calls[1]?.[0]
    expect(reorderedExport?.snapshot.steps[0]?.fields).toEqual([
      { label: '参数B', unit: 'mV' },
      { label: '参数A', unit: 'mV', proposed: { role: 'planned', value: 7 } },
    ])
    expect(reorderedExport?.markdown).not.toContain('789')
  })

  test('unchecking an unrelated proposed checkbox does NOT clear method-source-reconfirm-banner or unlock export/create-plan until method-reconfirm-changes-btn is explicitly clicked', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const initialSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-UNRELATED-TOGGLE',
      title: 'alpha-only',
      fields: [
        { label: '参数A', unit: 'mV', plannedCandidate: 7 },
        { label: '参数B', unit: 'mV', plannedCandidate: 10 },
      ],
    })
    const mutatedSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-UNRELATED-TOGGLE',
      title: 'alpha-only',
      fields: [
        { label: '参数A', unit: 'mV', plannedCandidate: 789 },
        { label: '参数B', unit: 'mV', plannedCandidate: 10 },
      ],
    })

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="unrelated-toggle-ctx"
          source={initialSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // User opts into both A(7) and B(10)
    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    await user.click(screen.getByTestId('method-proposed-toggle-s-1'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      true,
    )
    expect((screen.getByTestId('method-proposed-toggle-s-1') as HTMLInputElement).checked).toBe(
      true,
    )

    // Same-identity rerender changes A(7 -> 789) while leaving B(10) untouched
    rerender(
      <StrictMode>
        <MethodView
          contextKey="unrelated-toggle-ctx"
          source={mutatedSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect((screen.getByTestId('method-proposed-toggle-s-1') as HTMLInputElement).checked).toBe(
      true,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Unchecking unrelated B(10) MUST NOT dismiss the reconfirm banner or enable Export / Create Plan
    await user.click(screen.getByTestId('method-proposed-toggle-s-1'))
    expect((screen.getByTestId('method-proposed-toggle-s-1') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('method-export-btn'))
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)

    // Explicit click on method-reconfirm-changes-btn clears the banner and unlocks Export & Create Plan
    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    expect(screen.queryByTestId('method-source-reconfirm-banner')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(false)
  })

  test('rejects duplicate stepIds, self-loops, unknown/invalid stepIds, and preserves real DAG dependencies in both buildMethodTemplateSnapshot and <MethodView />', () => {
    // 1. Exact Codex repro: two steps both having stepId='s', field 0 candidates 7 & 789
    const duplicateStepSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-DUP',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '重复步骤标识模板',
      steps: [
        {
          stepId: 's',
          action: '步骤甲',
          optional: false,
          dependsOnIds: [],
          inputs: [],
          outputs: [],
          fields: [{ label: '数值', plannedCandidate: 7 }],
        },
        {
          stepId: 's',
          action: '步骤乙',
          optional: false,
          dependsOnIds: [],
          inputs: [],
          outputs: [],
          fields: [{ label: '数值', plannedCandidate: 789 }],
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    expect(validateMethodSourceStructure(duplicateStepSource).length).toBeGreaterThan(0)
    const dupRes = buildMethodTemplateSnapshot({
      source: duplicateStepSource,
      draftTitle: duplicateStepSource.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(duplicateStepSource),
      optedInProposedKeys: new Set(['s::0']),
    })
    expect(dupRes.ok).toBe(false)
    if (!dupRes.ok) {
      expect(dupRes.reasons.join(' ')).toContain('重复步骤标识')
    }

    // 2. Exact Codex repro: single step 's' with self-loop dependsOnIds: ['s']
    const selfLoopSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-SELF',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '自环依赖模板',
      steps: [
        {
          stepId: 's',
          action: '自环步骤',
          optional: false,
          dependsOnIds: ['s'],
          inputs: [],
          outputs: [],
          fields: [],
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    expect(validateMethodSourceStructure(selfLoopSource).length).toBeGreaterThan(0)
    const selfLoopRes = buildMethodTemplateSnapshot({
      source: selfLoopSource,
      draftTitle: selfLoopSource.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(selfLoopSource),
      optedInProposedKeys: new Set(),
    })
    expect(selfLoopRes.ok).toBe(false)
    if (!selfLoopRes.ok) {
      expect(selfLoopRes.reasons.join(' ')).toContain('自环依赖')
    }

    // 3. Unknown depId and empty/invalid stepId are rejected
    const unknownDepSource: MethodExtractionSource = {
      ...selfLoopSource,
      sourceWorkflowCode: 'WF-UNKNOWN-DEP',
      steps: [
        {
          stepId: 's1',
          action: '有效步骤',
          optional: false,
          dependsOnIds: ['missing-step'],
          inputs: [],
          outputs: [],
          fields: [],
        },
      ],
    }
    expect(buildMethodTemplateSnapshot({
      source: unknownDepSource,
      draftTitle: unknownDepSource.title,
      includedStepIds: ['s1'],
      draftActionsByStepId: buildInitialActionsMap(unknownDepSource),
      optedInProposedKeys: new Set(),
    }).ok).toBe(false)

    const emptyStepIdSource: MethodExtractionSource = {
      ...selfLoopSource,
      sourceWorkflowCode: 'WF-EMPTY-ID',
      steps: [
        {
          stepId: '   ',
          action: '无标识步骤',
          optional: false,
          dependsOnIds: [],
          inputs: [],
          outputs: [],
          fields: [],
        },
      ],
    }
    expect(validateMethodSourceStructure(emptyStepIdSource).length).toBeGreaterThan(0)
    expect(buildMethodTemplateSnapshot({
      source: emptyStepIdSource,
      draftTitle: emptyStepIdSource.title,
      includedStepIds: ['   '],
      draftActionsByStepId: buildInitialActionsMap(emptyStepIdSource),
      optedInProposedKeys: new Set(),
    }).ok).toBe(false)

    // 4. Positive DAG test: real 1-based dependencies (s1 -> s2, s1+s2 -> s3) preserved verbatim
    const dagSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-DAG',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '真实依赖有向无环模板',
      steps: [
        {
          stepId: 's1',
          action: '准备底物',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['底物'],
          fields: [],
        },
        {
          stepId: 's2',
          action: '催化反应',
          optional: false,
          dependsOnIds: ['s1'],
          inputs: ['底物'],
          outputs: ['中间产物'],
          fields: [],
        },
        {
          stepId: 's3',
          action: '对照汇合表征',
          optional: false,
          dependsOnIds: ['s1', 's2'],
          inputs: ['底物', '中间产物'],
          outputs: ['表征结论'],
          fields: [],
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }
    expect(validateMethodSourceStructure(dagSource)).toEqual([])
    const dagRes = buildMethodTemplateSnapshot({
      source: dagSource,
      draftTitle: dagSource.title,
      includedStepIds: ['s1', 's2', 's3'],
      draftActionsByStepId: buildInitialActionsMap(dagSource),
      optedInProposedKeys: new Set(),
    })
    expect(dagRes.ok).toBe(true)
    if (dagRes.ok) {
      expect(dagRes.snapshot.steps[0]?.dependsOn).toEqual([])
      expect(dagRes.snapshot.steps[1]?.dependsOn).toEqual([1])
      expect(dagRes.snapshot.steps[2]?.dependsOn).toEqual([1, 2])
    }

    // 5. Real <MethodView /> blocks duplicate stepId and self-loop with method-structure-error alert
    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="dup-ui"
          source={duplicateStepSource}
          onExportMethodTemplate={vi.fn()}
          onCreatePlanFromMethod={vi.fn()}
        />
      </StrictMode>,
    )
    const dupAlert = screen.getByTestId('method-structure-error')
    expect(dupAlert.getAttribute('role')).toBe('alert')
    expect(dupAlert.textContent).toContain('重复步骤标识')
    const dupActionInputs = screen.getAllByTestId('method-action-input-s') as HTMLInputElement[]
    expect(dupActionInputs).toHaveLength(2)
    expect(dupActionInputs[0]?.value).toBe('步骤甲')
    expect(dupActionInputs[1]?.value).toBe('步骤乙')
    expect(dupActionInputs[0]?.disabled).toBe(true)
    expect(dupActionInputs[1]?.disabled).toBe(true)
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('method-status-banner').textContent).not.toContain('提取就绪')

    rerender(
      <StrictMode>
        <MethodView
          contextKey="self-loop-ui"
          source={selfLoopSource}
          onExportMethodTemplate={vi.fn()}
          onCreatePlanFromMethod={vi.fn()}
        />
      </StrictMode>,
    )
    const loopAlert = screen.getByTestId('method-structure-error')
    expect(loopAlert.getAttribute('role')).toBe('alert')
    expect(loopAlert.textContent).toContain('自环依赖')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('method-status-banner').textContent).not.toContain('提取就绪')
  })

  test('discards late async export and create-plan responses across (a) identity-collision switch and (b) same-identity candidate update', async () => {
    const user = userEvent.setup()

    // Part A: Identity-collision switch ('a', 'X|Y') -> ('a|X', 'Y') while export & create-plan are in-flight
    const staleExportA = createDeferred<void>()
    const stalePlanA = createDeferred<void>()
    let exportCallsA = 0
    let planCallsA = 0
    const onExportA = vi.fn((_payload: MethodTemplateExportPayload) => {
      exportCallsA += 1
      return exportCallsA === 1 ? staleExportA.promise : Promise.resolve()
    })
    const onCreatePlanA = vi.fn((_payload: NewPlanFromMethodPayload) => {
      planCallsA += 1
      return planCallsA === 1 ? stalePlanA.promise : Promise.resolve()
    })

    const sourceXY = makeSimpleCandidateSource({
      sourceWorkflowCode: 'X|Y',
      title: 'alpha-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 7 }],
    })
    const sourceY = makeSimpleCandidateSource({
      sourceWorkflowCode: 'Y',
      title: 'beta-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 789 }],
    })

    const { rerender, unmount } = render(
      <StrictMode>
        <MethodView
          contextKey="a"
          source={sourceXY}
          onExportMethodTemplate={onExportA}
          onCreatePlanFromMethod={onCreatePlanA}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExportA).toHaveBeenCalledTimes(1)
    const staleExportOpIdA = onExportA.mock.calls[0]?.[0]?.clientOperationId

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    expect(onCreatePlanA).toHaveBeenCalledTimes(1)
    const stalePlanOpIdA = onCreatePlanA.mock.calls[0]?.[0]?.clientOperationId

    // Switch to colliding context ('a|X', 'Y') while BOTH requests are still pending
    rerender(
      <StrictMode>
        <MethodView
          contextKey="a|X"
          source={sourceY}
          onExportMethodTemplate={onExportA}
          onCreatePlanFromMethod={onCreatePlanA}
        />
      </StrictMode>,
    )

    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('beta-only')
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Settle stale export (resolve) & stale create-plan (reject) -> MUST be completely ignored!
    await act(async () => {
      staleExportA.resolve(undefined)
      stalePlanA.reject({ code: 'TEMPORARY_FAILURE' })
      await Promise.resolve()
      await Promise.resolve()
    })

    const bannerAfterA = screen.getByTestId('method-status-banner').textContent ?? ''
    expect(bannerAfterA).not.toContain('alpha-only')
    expect(bannerAfterA).not.toContain('暂时失败')
    expect(document.querySelector('dialog[open]')).toBeNull()

    // Fresh export and fresh create-plan on ('a|X', 'Y') work cleanly with new clientOperationIds
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportA).toHaveBeenCalledTimes(2))
    expect(onExportA.mock.calls[1]?.[0]?.clientOperationId).not.toBe(staleExportOpIdA)
    expect(onExportA.mock.calls[1]?.[0]?.snapshot.title).toBe('beta-only')
    expect(onExportA.mock.calls[1]?.[0]?.markdown).not.toContain('789')

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlanA).toHaveBeenCalledTimes(2))
    expect(onCreatePlanA.mock.calls[1]?.[0]?.clientOperationId).not.toBe(stalePlanOpIdA)
    expect(onCreatePlanA.mock.calls[1]?.[0]?.snapshot.title).toBe('beta-only')

    unmount()

    // Part B: Same-identity candidate change 7 -> 789 while BOTH async export & create-plan are in-flight
    const staleExportB = createDeferred<void>()
    const stalePlanB = createDeferred<void>()
    let exportCallsB = 0
    let planCallsB = 0
    const onExportB = vi.fn((_payload: MethodTemplateExportPayload) => {
      exportCallsB += 1
      return exportCallsB === 1 ? staleExportB.promise : Promise.resolve()
    })
    const onCreatePlanB = vi.fn((_payload: NewPlanFromMethodPayload) => {
      planCallsB += 1
      return planCallsB === 1 ? stalePlanB.promise : Promise.resolve()
    })

    const sourceSame7 = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-LATE-SAME',
      title: 'alpha-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 7 }],
    })
    const sourceSame789 = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-LATE-SAME',
      title: 'alpha-only',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 789 }],
    })

    const viewB = render(
      <StrictMode>
        <MethodView
          contextKey="same-late"
          source={sourceSame7}
          onExportMethodTemplate={onExportB}
          onCreatePlanFromMethod={onCreatePlanB}
        />
      </StrictMode>,
    )

    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExportB).toHaveBeenCalledTimes(1)
    const staleExportOpIdB = onExportB.mock.calls[0]?.[0]?.clientOperationId

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    expect(onCreatePlanB).toHaveBeenCalledTimes(1)
    const stalePlanOpIdB = onCreatePlanB.mock.calls[0]?.[0]?.clientOperationId

    // Same-identity rerender changes candidate 7 -> 789 while both requests are pending
    viewB.rerender(
      <StrictMode>
        <MethodView
          contextKey="same-late"
          source={sourceSame789}
          onExportMethodTemplate={onExportB}
          onCreatePlanFromMethod={onCreatePlanB}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Settle stale responses (resolve export, reject create-plan) -> MUST be completely ignored!
    await act(async () => {
      staleExportB.resolve(undefined)
      stalePlanB.reject({ code: 'TEMPORARY_FAILURE' })
      await Promise.resolve()
      await Promise.resolve()
    })

    const bannerAfterB = screen.getByTestId('method-status-banner').textContent ?? ''
    expect(bannerAfterB).not.toContain('已导出纯方法模板')
    expect(bannerAfterB).not.toContain('暂时失败')
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    // After explicit reconfirmation, fresh export and create-plan succeed cleanly with new op IDs and zero 789
    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportB).toHaveBeenCalledTimes(2))
    expect(onExportB.mock.calls[1]?.[0]?.clientOperationId).not.toBe(staleExportOpIdB)
    expect(onExportB.mock.calls[1]?.[0]?.snapshot.steps[0]?.fields).toEqual([
      { label: '温度', unit: '℃' },
    ])
    expect(onExportB.mock.calls[1]?.[0]?.markdown).not.toContain('789')

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlanB).toHaveBeenCalledTimes(2))
    expect(onCreatePlanB.mock.calls[1]?.[0]?.clientOperationId).not.toBe(stalePlanOpIdB)
    expect(onCreatePlanB.mock.calls[1]?.[0]?.snapshot.steps[0]?.fields).toEqual([
      { label: '温度', unit: '℃' },
    ])
  })

  test('adding a new privateDecoys token under the same identity while export/create-plan is in-flight increments scopeEpoch, discards late completion, and keeps method-decoy-alert dominant', async () => {
    const user = userEvent.setup()
    const staleExport = createDeferred<void>()
    const stalePlan = createDeferred<void>()
    const onExport = vi.fn(() => staleExport.promise)
    const onCreatePlan = vi.fn(() => stalePlan.promise)

    const cleanSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-DECOY-RACE',
      title: '含敏感代号 SECRET_LATE_DECOY 的方法模板',
      fields: [{ label: '温度', unit: '℃', plannedCandidate: 7 }],
    })
    const tightenedDecoySource: MethodExtractionSource = {
      ...cleanSource,
      privateDecoys: ['SECRET_LATE_DECOY'],
    }

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="decoy-race"
          source={cleanSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    // Start in-flight export AND in-flight create-plan before decoy list is tightened
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExport).toHaveBeenCalledTimes(1)

    await user.click(screen.getByTestId('method-create-plan-btn'))
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    expect(onCreatePlan).toHaveBeenCalledTimes(1)

    // Parent adds 'SECRET_LATE_DECOY' to privateDecoys under the SAME identity while requests are in-flight
    rerender(
      <StrictMode>
        <MethodView
          contextKey="decoy-race"
          source={tightenedDecoySource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect(screen.getByTestId('method-decoy-alert').textContent).not.toContain('SECRET_LATE_DECOY')
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Resolve BOTH stale in-flight promises -> MUST be discarded; no green export success banner or secret echo!
    await act(async () => {
      staleExport.resolve(undefined)
      stalePlan.resolve(undefined)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    const statusBannerText = screen.getByTestId('method-status-banner').textContent ?? ''
    expect(statusBannerText).toContain('检测到私有标识')
    expect(statusBannerText).not.toContain('已导出纯方法模板')
    expect(statusBannerText).not.toContain('已基于纯方法模板')
    expect(statusBannerText).not.toContain('SECRET_LATE_DECOY')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('MethodView — G14 R2 Regressions (Historical Value Free-Text Leaks M1–M4 & In-Place Source Mutation M5–M6)', () => {
  function makeHistoricalLeakSource(overrides: {
    sourceWorkflowCode: string
    rule: string
    action?: string
    actualDates?: readonly string[]
    reworkLinks?: readonly string[]
    stepActualDate?: string
    stepRetryOfStepId?: string
    fields?: MethodExtractionSource['steps'][number]['fields']
  }): MethodExtractionSource {
    return {
      sourceWorkflowCode: overrides.sourceWorkflowCode,
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '纯方法历史泄露防线模板',
      steps: [
        {
          stepId: 's',
          action: overrides.action ?? '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          rule: overrides.rule,
          fields: overrides.fields ?? [],
          ...(overrides.stepActualDate !== undefined
            ? { actualDate: overrides.stepActualDate }
            : {}),
          ...(overrides.stepRetryOfStepId !== undefined
            ? { retryOfStepId: overrides.stepRetryOfStepId }
            : {}),
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        actualDates: overrides.actualDates ?? [],
        reworkLinks: overrides.reworkLinks ?? [],
      },
      privateDecoys: [],
    }
  }

  test('M1–M4: blocks known historical dates & rework/retry links leaking into free text (step.rule) across inventory and per-step fields, with 0 export calls and 0 snapshot/Markdown leak', async () => {
    const user = userEvent.setup()

    const cases: readonly {
      name: string
      token: string
      source: MethodExtractionSource
    }[] = [
      {
        name: 'M1 historicalStripped.actualDates',
        token: '2026-11-14',
        source: makeHistoricalLeakSource({
          sourceWorkflowCode: 'WF-R2-M1',
          rule: '遵循 2026-11-14 建立',
          actualDates: ['2026-11-14'],
        }),
      },
      {
        name: 'M2 historicalStripped.reworkLinks',
        token: 'PRIVATE-OLD-LINK',
        source: makeHistoricalLeakSource({
          sourceWorkflowCode: 'WF-R2-M2',
          rule: '遵循 PRIVATE-OLD-LINK 建立',
          reworkLinks: ['PRIVATE-OLD-LINK'],
        }),
      },
      {
        name: 'M3 step.actualDate only',
        token: '2026-11-14',
        source: makeHistoricalLeakSource({
          sourceWorkflowCode: 'WF-R2-M3',
          rule: '遵循 2026-11-14 建立',
          stepActualDate: '2026-11-14',
        }),
      },
      {
        name: 'M4 step.retryOfStepId only',
        token: 'PRIVATE-OLD-LINK',
        source: makeHistoricalLeakSource({
          sourceWorkflowCode: 'WF-R2-M4',
          rule: '遵循 PRIVATE-OLD-LINK 建立',
          stepRetryOfStepId: 'PRIVATE-OLD-LINK',
        }),
      },
      {
        name: 'M4-short step.retryOfStepId="s1" boundary match',
        token: 's1',
        source: makeHistoricalLeakSource({
          sourceWorkflowCode: 'WF-R2-M4-SHORT',
          rule: '遵循 s1 建立',
          stepRetryOfStepId: 's1',
        }),
      },
    ]

    for (const c of cases) {
      const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
        async () => undefined,
      )
      const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
        async () => undefined,
      )

      expect(collectForbiddenDecoys(c.source)).toContain(c.token)

      const view = render(
        <StrictMode>
          <MethodView
            contextKey={c.name}
            source={c.source}
            onExportMethodTemplate={onExport}
            onCreatePlanFromMethod={onCreatePlan}
          />
        </StrictMode>,
      )

      const decoyAlert = screen.getByTestId('method-decoy-alert')
      expect(decoyAlert.getAttribute('role')).toBe('alert')
      expect(decoyAlert.textContent).toContain('分列/判断规则')
      expect(decoyAlert.textContent).toContain('不可直接编辑')
      expect(decoyAlert.textContent).not.toContain(c.token)

      // Scrub button disabled because hit is non-editable step.rule; preview/export/create-plan all blocked
      expect((screen.getByTestId('method-scrub-decoys-btn') as HTMLButtonElement).disabled).toBe(
        true,
      )
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(
        true,
      )
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(
        true,
      )
      expect(screen.queryByTestId('method-markdown-output')).toBeNull()

      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(onExport).toHaveBeenCalledTimes(0)
      expect(onCreatePlan).toHaveBeenCalledTimes(0)

      view.unmount()
    }

    // Editable action containing M1/M4 historical values CAN be scrubbed cleanly without corrupting 'alpha'
    const editableActionLeakSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-R2-SCRUB',
      action: 'alpha 阶段（参考 2026-11-14 与 PRIVATE-OLD-LINK 及 a）',
      rule: 'alpha 条件下恒温处理',
      stepActualDate: '2026-11-14',
      stepRetryOfStepId: 'a',
      reworkLinks: ['PRIVATE-OLD-LINK'],
    })
    const onExportClean = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    renderStrict({
      contextKey: 'editable-historical-scrub',
      source: editableActionLeakSource,
      onExportMethodTemplate: onExportClean,
    })

    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    await user.click(screen.getByTestId('method-scrub-decoys-btn'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-action-input-s') as HTMLInputElement).value).toBe(
      'alpha 阶段',
    )
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportClean).toHaveBeenCalledTimes(1))
    expect(onExportClean.mock.calls[0]?.[0]?.markdown).toContain('alpha 阶段')
    expect(onExportClean.mock.calls[0]?.[0]?.markdown).not.toContain('2026-11-14')
    expect(onExportClean.mock.calls[0]?.[0]?.markdown).not.toContain('PRIVATE-OLD-LINK')
  })

  test('Control: normal scientific conditions (alpha, 25 °C, pH 7.0, 30 min, 100 °C) are NOT false-blocked when actualDates, reworkLinks, short retryOfStepId ("a" / "1"), and actualHistoricalValue are present', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )

    const controlSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-R2-CONTROL',
      action: '标准控温反应',
      rule: 'alpha 条件下温度 25 °C、pH 7.0 恒温 30 min',
      actualDates: ['2026-11-14'],
      reworkLinks: ['PRIVATE-OLD-LINK'],
      stepActualDate: '2026-11-14',
      stepRetryOfStepId: 'a',
      fields: [
        { label: '设定温度', unit: '°C', plannedCandidate: 25, actualHistoricalValue: 25 },
      ],
    })

    const { rerender } = renderStrict({
      contextKey: 'control-alpha',
      source: controlSource,
      onExportMethodTemplate: onExport,
    })

    // Zero decoy alert and export works cleanly
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.snapshot.steps[0]?.rule).toBe(
      'alpha 条件下温度 25 °C、pH 7.0 恒温 30 min',
    )
    expect(onExport.mock.calls[0]?.[0]?.snapshot.steps[0]?.fields).toEqual([
      { label: '设定温度', unit: '°C', proposed: { role: 'planned', value: 25 } },
    ])
    expect(onExport.mock.calls[0]?.[0]?.markdown).toContain('alpha 条件下温度 25 °C')
    expect(onExport.mock.calls[0]?.[0]?.markdown).not.toContain('2026-11-14')
    expect(onExport.mock.calls[0]?.[0]?.markdown).not.toContain('PRIVATE-OLD-LINK')

    // Numeric short retryOfStepId='1' must not false-block '100 °C', step numbering '步骤 1', or plannedCandidate: 1
    const numericRetryControl = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-R2-CONTROL-NUM',
      action: '高温退火',
      rule: '100 °C 恒温处理',
      stepRetryOfStepId: '1',
      fields: [{ label: '重复阶次', plannedCandidate: 1, actualHistoricalValue: 1 }],
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="control-numeric-retry"
          source={numericRetryControl}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(2))
    expect(onExport.mock.calls[1]?.[0]?.markdown).toContain('100 °C')
  })

  test('M5: in-place mutation of source.privateDecoys on the SAME source reference immediately blocks export both WITH rerender and WITHOUT rerender', async () => {
    const user = userEvent.setup()

    // Part A: In-place push + rerender with SAME source object reference
    const onExportWithRerender = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutablePrivateDecoysA: string[] = []
    const sourceA: MethodExtractionSource = {
      ...makeSimpleCandidateSource({
        sourceWorkflowCode: 'WF-R2-M5-A',
        title: '含 TITLE-SECRET-99 的对照方法',
        fields: [],
      }),
      privateDecoys: mutablePrivateDecoysA,
    }

    const viewA = render(
      <StrictMode>
        <MethodView
          contextKey="m5-rerender"
          source={sourceA}
          onExportMethodTemplate={onExportWithRerender}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    // Mutate IN PLACE on the exact same `sourceA` reference and rerender
    mutablePrivateDecoysA.push('TITLE-SECRET-99')
    viewA.rerender(
      <StrictMode>
        <MethodView
          contextKey="m5-rerender"
          source={sourceA}
          onExportMethodTemplate={onExportWithRerender}
        />
      </StrictMode>,
    )

    const alertA = screen.getByTestId('method-decoy-alert')
    expect(alertA.getAttribute('role')).toBe('alert')
    expect(alertA.textContent).not.toContain('TITLE-SECRET-99')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('method-export-btn'))
    expect(onExportWithRerender).toHaveBeenCalledTimes(0)
    viewA.unmount()

    // Part B: In-place push WITHOUT rerender before clicking Export
    const onExportNoRerender = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutablePrivateDecoysB: string[] = []
    const sourceB: MethodExtractionSource = {
      ...makeSimpleCandidateSource({
        sourceWorkflowCode: 'WF-R2-M5-B',
        title: '含 TITLE-SECRET-99 的对照方法',
        fields: [],
      }),
      privateDecoys: mutablePrivateDecoysB,
    }

    renderStrict({
      contextKey: 'm5-no-rerender',
      source: sourceB,
      onExportMethodTemplate: onExportNoRerender,
    })

    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    // Mutate IN PLACE without rerender, then immediately click Export!
    mutablePrivateDecoysB.push('TITLE-SECRET-99')
    await user.click(screen.getByTestId('method-export-btn'))

    expect(onExportNoRerender).toHaveBeenCalledTimes(0)
    const alertB = screen.getByTestId('method-decoy-alert')
    expect(alertB.getAttribute('role')).toBe('alert')
    expect(alertB.textContent).not.toContain('TITLE-SECRET-99')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    cleanup()

    // Part C: In-place mutation of step.actualDate and step.retryOfStepId when value is already in step.rule
    const onExportStepHist = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutableStepC: {
      stepId: string
      action: string
      optional: boolean
      dependsOnIds: readonly string[]
      inputs: readonly string[]
      outputs: readonly string[]
      rule: string
      fields: readonly []
      actualDate?: string
      retryOfStepId?: string
    } = {
      stepId: 's',
      action: '执行标准步骤',
      optional: false,
      dependsOnIds: [],
      inputs: ['原料'],
      outputs: ['产物'],
      rule: '遵循 2026-11-14 与 PRIVATE-OLD-LINK 建立',
      fields: [],
    }
    const sourceC: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-R2-M5-C',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '步骤历史字段原地变更防线',
      steps: [mutableStepC],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }
    const viewC = render(
      <StrictMode>
        <MethodView
          contextKey="m5-step-historical-inplace"
          source={sourceC}
          onExportMethodTemplate={onExportStepHist}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()

    mutableStepC.actualDate = '2026-11-14'
    viewC.rerender(
      <StrictMode>
        <MethodView
          contextKey="m5-step-historical-inplace"
          source={sourceC}
          onExportMethodTemplate={onExportStepHist}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect(screen.getByTestId('method-decoy-alert').textContent).not.toContain('2026-11-14')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(onExportStepHist).toHaveBeenCalledTimes(0)
    viewC.unmount()
  })

  test('M6: in-place mutation of plannedCandidate (7 -> 789) on the SAME source reference prunes stale authorization, prevents generic reconfirm from exporting 789, and works both WITH and WITHOUT rerender', async () => {
    const user = userEvent.setup()

    // Part A: In-place plannedCandidate 7 -> 789 + rerender with SAME source reference
    const onExportA = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutableFieldA: { label: string; unit: string; plannedCandidate: number } = {
      label: '设定偏压',
      unit: 'mV',
      plannedCandidate: 7,
    }
    const sourceA: MethodExtractionSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-R2-M6-A',
      title: '原地变更候选防线',
      fields: [mutableFieldA],
    })

    const viewA = render(
      <StrictMode>
        <MethodView
          contextKey="m6-rerender"
          source={sourceA}
          onExportMethodTemplate={onExportA}
        />
      </StrictMode>,
    )

    // Explicitly opt into 7
    const toggleA = screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement
    await user.click(toggleA)
    expect(toggleA.checked).toBe(true)

    // Mutate plannedCandidate IN PLACE 7 -> 789 on SAME source object and rerender
    mutableFieldA.plannedCandidate = 789
    viewA.rerender(
      <StrictMode>
        <MethodView
          contextKey="m6-rerender"
          source={sourceA}
          onExportMethodTemplate={onExportA}
        />
      </StrictMode>,
    )

    // Checkbox MUST immediately be unchecked, banner MUST report 1 pruned item, export disabled
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    const reconfirmBannerA = screen.getByTestId('method-source-reconfirm-banner')
    expect(reconfirmBannerA.getAttribute('role')).toBe('alert')
    expect(reconfirmBannerA.textContent).toContain('已自动清空 1 项失效的推荐条件勾选')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    // Click ONLY generic reconfirm button -> checkbox MUST REMAIN unchecked!
    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    expect(screen.queryByTestId('method-source-reconfirm-banner')).toBeNull()
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )

    // Export now -> MUST emit proposed: undefined and Markdown '未设拟定值' (ZERO 789!)
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportA).toHaveBeenCalledTimes(1))
    const exportedWithoutReopt = onExportA.mock.calls[0]?.[0]
    expect(exportedWithoutReopt?.snapshot.steps[0]?.fields).toEqual([
      { label: '设定偏压', unit: 'mV' },
    ])
    expect(exportedWithoutReopt?.snapshot.steps[0]?.fields[0]?.proposed).toBeUndefined()
    expect(exportedWithoutReopt?.markdown).toContain('未设拟定值')
    expect(exportedWithoutReopt?.markdown).not.toContain('789')

    // Only after EXPLICITLY re-checking the 789 checkbox does 789 enter snapshot and Markdown
    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      true,
    )
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportA).toHaveBeenCalledTimes(2))
    const exportedWithReopt = onExportA.mock.calls[1]?.[0]
    expect(exportedWithReopt?.snapshot.steps[0]?.fields).toEqual([
      { label: '设定偏压', unit: 'mV', proposed: { role: 'planned', value: 789 } },
    ])
    expect(exportedWithReopt?.markdown).toContain('789')

    viewA.unmount()

    // Part B: In-place plannedCandidate 7 -> 789 WITHOUT rerender before clicking Export
    const onExportB = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutableFieldB: { label: string; unit: string; plannedCandidate: number } = {
      label: '设定偏压',
      unit: 'mV',
      plannedCandidate: 7,
    }
    const sourceB: MethodExtractionSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-R2-M6-B',
      title: '无重绘原地变更防线',
      fields: [mutableFieldB],
    })

    renderStrict({
      contextKey: 'm6-no-rerender',
      source: sourceB,
      onExportMethodTemplate: onExportB,
    })

    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      true,
    )

    // Mutate IN PLACE 7 -> 789 WITHOUT calling rerender, then immediately click Export
    mutableFieldB.plannedCandidate = 789
    await user.click(screen.getByTestId('method-export-btn'))

    // Export MUST be aborted (0 calls!), checkbox pruned to unchecked, reconfirm banner visible!
    expect(onExportB).toHaveBeenCalledTimes(0)
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner').textContent).toContain(
      '已自动清空 1 项失效的推荐条件勾选',
    )
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    // Clicking ONLY generic reconfirm still keeps checkbox unchecked and exports ZERO 789!
    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportB).toHaveBeenCalledTimes(1))
    expect(onExportB.mock.calls[0]?.[0]?.snapshot.steps[0]?.fields[0]?.proposed).toBeUndefined()
    expect(onExportB.mock.calls[0]?.[0]?.markdown).toContain('未设拟定值')
    expect(onExportB.mock.calls[0]?.[0]?.markdown).not.toContain('789')

    // Part C: Create-plan dialog already open when plannedCandidate mutates in place 7 -> 789 without rerender
    const onCreatePlanC = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutableFieldC: { label: string; unit: string; plannedCandidate: number } = {
      label: '设定偏压',
      unit: 'mV',
      plannedCandidate: 7,
    }
    const sourceC: MethodExtractionSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-R2-M6-C',
      title: '新计划弹窗原地变更防线',
      fields: [mutableFieldC],
    })
    cleanup()
    renderStrict({
      contextKey: 'm6-plan-dialog-no-rerender',
      source: sourceC,
      onCreatePlanFromMethod: onCreatePlanC,
    })

    await user.click(screen.getByTestId('method-proposed-toggle-s-0'))
    await user.click(screen.getByTestId('method-create-plan-btn'))
    expect(document.querySelector('dialog[open]')).toBeTruthy()

    // Mutate IN PLACE 7 -> 789 while confirmation dialog is open (without rerender), then click Confirm!
    mutableFieldC.plannedCandidate = 789
    await user.click(screen.getByTestId('method-new-plan-dialog-confirm'))

    expect(onCreatePlanC).toHaveBeenCalledTimes(0)
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
  })

  test('Audit P1-1/P1-5: clean templates with retryOfStepId in {planned, method, scope, plan, true, false, v100} (including opted-in booleans & v100 versions) have 0 false positives while genuine leaks remain blocked', async () => {
    const user = userEvent.setup()
    const chromeLookalikeIds = ['planned', 'method', 'scope', 'plan', 'true', 'false', 'v100']
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )

    const source: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-CHROME-ALL',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 99, // next version = v100
      title: '模板结构词防误杀验证',
      steps: chromeLookalikeIds.map((retryId, idx) => ({
        stepId: `s-${String(idx)}`,
        action: `标准控温反应 ${String(idx + 1)}`,
        optional: idx === 1,
        dependsOnIds: idx > 0 ? [`s-${String(idx - 1)}`] : [],
        inputs: ['原料'],
        outputs: ['产物'],
        rule: '按标准流程恒温反应',
        ...(idx === 6 ? { experiment: { title: '通用检验', version: 100 } } : {}),
        fields:
          idx === 6
            ? [
                { label: '启用基线校正', plannedCandidate: true },
                { label: '启用补偿', plannedCandidate: false },
              ]
            : [],
        retryOfStepId: retryId,
      })),
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    const { rerender } = renderStrict({
      contextKey: 'chrome-all',
      source,
      onExportMethodTemplate: onExport,
    })

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    await user.click(screen.getByTestId('method-proposed-toggle-s-6-0'))
    await user.click(screen.getByTestId('method-proposed-toggle-s-6-1'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.snapshot.version).toBe(100)
    expect(onExport.mock.calls[0]?.[0]?.snapshot.steps[6]?.fields).toEqual([
      { label: '启用基线校正', proposed: { role: 'planned', value: true } },
      { label: '启用补偿', proposed: { role: 'planned', value: false } },
    ])

    // Genuine leak of 'planned' inside step.rule MUST still be blocked
    const leakingPlannedSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-CHROME-LEAK',
      rule: '遵循 planned 建立',
      stepRetryOfStepId: 'planned',
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="chrome-genuine-leak"
          source={leakingPlannedSource}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(onExport).toHaveBeenCalledTimes(1)
  })

  test('Audit P1-2: decimal-point boundary guard prevents short numeric retryOfStepId (0, 7, 1) from false-blocking or corrupting scientific decimals (pH 7.0, 1.5 mL, 0.1 M)', async () => {
    const user = userEvent.setup()

    for (const shortNum of ['0', '7', '1']) {
      const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
        async () => undefined,
      )
      const decimalSource = makeHistoricalLeakSource({
        sourceWorkflowCode: `WF-DEC-${shortNum}`,
        action: '配制 pH 7.0 缓冲液并加样 1.5 mL（0.1 M）',
        rule: '维持 pH 7.0、浓度 0.1 M、体积 1.5 mL、温度 25.0 °C',
        stepRetryOfStepId: shortNum,
      })

      const view = render(
        <StrictMode>
          <MethodView
            contextKey={`decimal-${shortNum}`}
            source={decimalSource}
            onExportMethodTemplate={onExport}
          />
        </StrictMode>,
      )

      expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
      // Confirm handwritten warning checkbox if triggered by 'pH 7.0' / '1.5 mL' / '25.0 °C'
      const confirmBox = screen.getByTestId('method-handwritten-confirm') as HTMLInputElement
      if (!confirmBox.checked) {
        await user.click(confirmBox)
      }
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)
      await user.click(screen.getByTestId('method-export-btn'))
      await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
      expect(onExport.mock.calls[0]?.[0]?.markdown).toContain('pH 7.0')
      expect(onExport.mock.calls[0]?.[0]?.markdown).toContain('1.5 mL')
      expect(onExport.mock.calls[0]?.[0]?.markdown).toContain('0.1 M')

      // Scrubbing an editable string containing BOTH 'pH 7.0' and standalone shortNum preserves 'pH 7.0' intact
      const scrubbed = scrubDecoysFromTextForSource(
        `维持 pH 7.0 与 1.5 mL（参考 ${shortNum}）`,
        decimalSource,
        '通用操作步骤',
      )
      expect(scrubbed).toBe('维持 pH 7.0 与 1.5 mL')

      view.unmount()
    }

    // Standalone '遵循 7 建立' and 'follow step 7.' MUST still be caught
    const standaloneHitSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-DEC-HIT',
      rule: 'follow step 7.',
      stepRetryOfStepId: '7',
    })
    renderStrict({
      contextKey: 'decimal-standalone-hit',
      source: standaloneHitSource,
      onExportMethodTemplate: vi.fn(),
    })
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  test('Audit P1-3: short historicalStripped.reworkLinks (a, 1, s1) use boundary matching (0 false positives on alpha / 100 °C / s100, clean scrub, standalone s1 still blocked)', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )

    const cleanShortReworkSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-REWORK-SHORT-CLEAN',
      action: 'alpha 阶段 100 °C 样本 s100 处理',
      rule: 'alpha 条件下 100 °C 处理 s100 通道',
      reworkLinks: ['a', '1', 's1'],
    })

    const { rerender } = renderStrict({
      contextKey: 'rework-short-clean',
      source: cleanShortReworkSource,
      onExportMethodTemplate: onExport,
    })

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    await user.click(screen.getByTestId('method-handwritten-confirm'))
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.markdown).toContain('alpha 条件下 100 °C 处理 s100 通道')

    expect(
      scrubDecoysFromTextForSource(
        'alpha 通道 s100（参考 s1）',
        cleanShortReworkSource,
        '通用操作步骤',
      ),
    ).toBe('alpha 通道 s100')

    // Standalone '遵循 s1 建立' MUST still be blocked
    const blockedShortReworkSource = makeHistoricalLeakSource({
      sourceWorkflowCode: 'WF-REWORK-SHORT-BLOCK',
      rule: '遵循 s1 建立',
      reworkLinks: ['a', '1', 's1'],
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="rework-short-block"
          source={blockedShortReworkSource}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(onExport).toHaveBeenCalledTimes(1)
  })

  test('Audit P1-4/P1-5: scanRenderedMarkdownForDecoys blocks Markdown-escaped leaks and fake-chrome smuggling (- 版本：v99, fake proposed 99)', () => {
    const richSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-MD-ESCAPE',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '转义与伪造结构头防线',
      steps: [
        {
          stepId: 's',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          fields: [{ label: '设定温度', unit: '°C', plannedCandidate: 25 }],
          retryOfStepId: '99',
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        reworkLinks: ['step-optional-qc <- retryOf(step-branch-b)', 'v99'],
        privatePaths: ['https://internal.lab/exp/18'],
      },
      privateDecoys: [],
    }

    const snapRes = buildMethodTemplateSnapshot({
      source: richSource,
      draftTitle: richSource.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(richSource),
      optedInProposedKeys: new Set(),
    })
    expect(snapRes.ok).toBe(true)
    if (!snapRes.ok) return

    // 1. Markdown-escaped email
    const escapedEmail = escapeMarkdownInline('alice@lab.example')
    expect(escapedEmail).toContain('\\@')
    expect(
      scanRenderedMarkdownForDecoys(`# 标题\n- 通用判断规则：${escapedEmail}`, richSource, snapRes.snapshot)
        .some((hit) => hit.category === 'email-address'),
    ).toBe(true)

    // 2. Markdown-escaped UNC path
    const escapedUnc = escapeMarkdownInline('\\\\fileserver\\private')
    expect(
      scanRenderedMarkdownForDecoys(`# 标题\n- 通用判断规则：${escapedUnc}`, richSource, snapRes.snapshot)
        .some((hit) => hit.category === 'private-path'),
    ).toBe(true)

    // 3. Markdown-escaped reworkLink containing `<` and `(...)`
    const escapedRework = escapeMarkdownInline('step-optional-qc <- retryOf(step-branch-b)')
    expect(escapedRework).toContain('&lt;')
    expect(escapedRework).toContain('\\(')
    expect(
      scanRenderedMarkdownForDecoys(`# 标题\n- 通用判断规则：${escapedRework}`, richSource, snapRes.snapshot)
        .some((hit) => hit.category === 'private-decoy'),
    ).toBe(true)

    // 4. Markdown-escaped private URL (`\://`)
    const escapedUrl = escapeMarkdownInline('https://internal.lab/exp/18')
    expect(escapedUrl).toContain('\\://')
    expect(
      scanRenderedMarkdownForDecoys(`# 标题\n- 通用判断规则：${escapedUrl}`, richSource, snapRes.snapshot)
        .some((hit) => hit.category === 'private-decoy'),
    ).toBe(true)

    // 5. Fake-chrome smuggling: `- 版本：v99` when actual snapshot.version is 2 (both with and without snapshot!)
    expect(
      scanRenderedMarkdownForDecoys('- 版本：v99', richSource, snapRes.snapshot).length,
    ).toBeGreaterThan(0)
    expect(scanRenderedMarkdownForDecoys('- 版本：v99', richSource).length).toBeGreaterThan(0)

    // 6. Fake-chrome smuggling: `  - 泄露：拟定条件（planned）：99` when 99 is NOT an opted-in value in snapshot
    expect(
      scanRenderedMarkdownForDecoys('  - 泄露：拟定条件（planned）：99', richSource, snapRes.snapshot)
        .length,
    ).toBeGreaterThan(0)
    expect(
      scanRenderedMarkdownForDecoys('  - 泄露：拟定条件（planned）：99', richSource).length,
    ).toBeGreaterThan(0)
  })

  test('Audit P2-1/P2-2: in-place plannedCandidate 7 -> 789 without rerender followed by clicking toggle aborts opt-in & triggers reconfirm; leaky custom renderTemplate + scrub shows error status (not green success)', async () => {
    const user = userEvent.setup()

    // Part A: In-place plannedCandidate 7 -> 789 without rerender, then immediately click proposed toggle checkbox
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const mutableField: { label: string; unit: string; plannedCandidate: number } = {
      label: '设定偏压',
      unit: 'mV',
      plannedCandidate: 7,
    }
    const sourceA = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-TOGGLE-DRIFT',
      title: '勾选瞬间原地变更防线',
      fields: [mutableField],
    })

    const viewA = render(
      <StrictMode>
        <MethodView
          contextKey="toggle-drift"
          source={sourceA}
          onExportMethodTemplate={onExport}
        />
      </StrictMode>,
    )

    const toggleA = screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement
    expect(toggleA.checked).toBe(false)

    // Mutate IN PLACE 7 -> 789 without rerender, then click the checkbox while UI still displayed 7!
    mutableField.plannedCandidate = 789
    await user.click(toggleA)

    // MUST abort opt-in (stays unchecked!), display reconfirm banner, and NEVER authorize 789
    expect((screen.getByTestId('method-proposed-toggle-s-0') as HTMLInputElement).checked).toBe(
      false,
    )
    expect(screen.getByTestId('method-source-reconfirm-banner')).toBeTruthy()
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)

    await user.click(screen.getByTestId('method-reconfirm-changes-btn'))
    await user.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    expect(onExport.mock.calls[0]?.[0]?.snapshot.steps[0]?.fields[0]?.proposed).toBeUndefined()
    expect(onExport.mock.calls[0]?.[0]?.markdown).not.toContain('789')
    viewA.unmount()

    // Part B: Custom leaky renderTemplate + scrub editable action -> status banner MUST show error, NOT green success!
    const leakyRenderer: RenderTemplate = () => '# 模板\n渲染器泄漏 PRIVATE_USER'
    const editableDecoySource: MethodExtractionSource = {
      ...METHOD_PRESET_SOURCES['ac18-clean'],
      steps: METHOD_PRESET_SOURCES['ac18-clean'].steps.map((step) =>
        step.stepId === 'step-branch-b'
          ? { ...step, action: '准备处理组（详见 PRIVATE_USER）' }
          : step,
      ),
    }

    renderStrict({
      contextKey: 'leaky-renderer-scrub',
      source: editableDecoySource,
      renderTemplate: leakyRenderer,
      onExportMethodTemplate: vi.fn(),
    })

    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    await user.click(screen.getByTestId('method-scrub-decoys-btn'))

    // Editable action was scrubbed, yet leaky renderer STILL triggers decoy alert and error status banner (not green success!)
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    const banner = screen.getByTestId('method-status-banner')
    expect(banner.textContent).toContain('渲染后的纯方法模板仍检测到私有标识')
    expect(banner.textContent).not.toContain('已一键清除可编辑文本')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  test('Rehearsal G14-P1: numeric plannedCandidate matching decoy is blocked in candidate & Markdown scans, and HTML entities / backslash escapes / chrome spoofing are caught', () => {
    const numSource = makeSimpleCandidateSource({
      sourceWorkflowCode: 'WF-NUM-DECOY',
      title: '数值诱饵复核模板',
      fields: [{ label: '批次编号参数', plannedCandidate: 20260314 }],
    })
    const withNumDecoy: MethodExtractionSource = {
      ...numSource,
      privateDecoys: ['20260314'],
    }
    const opted = new Set<string>(['s::0'])
    const candHits = scanCandidateOutputsForDecoys({
      source: withNumDecoy,
      draftTitle: withNumDecoy.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(withNumDecoy),
      optedInProposedKeys: opted,
    })
    expect(candHits.length).toBeGreaterThan(0)
    const snapRes = buildMethodTemplateSnapshot({
      source: withNumDecoy,
      draftTitle: withNumDecoy.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(withNumDecoy),
      optedInProposedKeys: opted,
    })
    expect(snapRes.ok).toBe(true)
    if (snapRes.ok) {
      const rendered = renderTemplate(snapRes.snapshot)
      expect(scanRenderedMarkdownForDecoys(rendered, withNumDecoy, snapRes.snapshot).length).toBeGreaterThan(0)
    }

    // HTML entity & backslash punctuation smuggling must be caught
    const escapeSource: MethodExtractionSource = {
      ...numSource,
      privateDecoys: ['E-017', 'lot/2026/01', 'R&D-99'],
    }
    const smuggledPayloads = [
      'E&#45;017',
      'E&#x2d;017',
      'alice&#64;lab.org',
      'alice&commat;lab.org',
      '/Users&#47;alice&#47;secret',
      'C&#58;\\Users\\alice\\data',
      '\\/Users\\/alice\\/secret',
      'lot\\/2026\\/01',
      'R\\&D-99',
    ]
    for (const md of smuggledPayloads) {
      expect(scanRenderedMarkdownForDecoys(md, escapeSource).length, md).toBeGreaterThan(0)
    }

    // Spoofed template chrome with zero proposed fields or pre-step-heading must not strip decoys
    const plannedDecoySource: MethodExtractionSource = {
      ...numSource,
      steps: [
        {
          ...numSource.steps[0]!,
          fields: [{ label: '参数', plannedCandidate: 25 }],
          retryOfStepId: 'planned',
        },
      ],
    }
    const zeroProposedSnap = buildMethodTemplateSnapshot({
      source: plannedDecoySource,
      draftTitle: plannedDecoySource.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(plannedDecoySource),
      optedInProposedKeys: new Set(),
    })
    expect(zeroProposedSnap.ok).toBe(true)
    if (zeroProposedSnap.ok) {
      const spoofedLine = '# 数值诱饵复核模板\n  - 伪造：拟定条件（planned）：正常'
      expect(
        scanRenderedMarkdownForDecoys(spoofedLine, plannedDecoySource, zeroProposedSnap.snapshot).length,
      ).toBeGreaterThan(0)
      const duplicateBoilerplate =
        '- 执行状态：未执行（planned）\n- 执行状态：未执行（planned）'
      expect(
        scanRenderedMarkdownForDecoys(
          duplicateBoilerplate,
          plannedDecoySource,
          zeroProposedSnap.snapshot,
        ).length,
      ).toBeGreaterThan(0)
    }
  })
})

describe('MethodView — G14-D1 / G14-D2 / G14-D3 Rehearsal Fixes', () => {
  test('G14-D1 negative: numeric decoy (20260314 with unit ms) is hard-blocked across real <MethodView /> Preview, Export, Create-Plan, and Markdown scan', async () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const source: MethodExtractionSource = {
      ...makeSimpleCandidateSource({
        sourceWorkflowCode: 'WF-G14-D1-NUM-DECOY',
        title: '带单位数值诱饵拦截模板',
        fields: [{ label: '批次号参数', unit: 'ms', plannedCandidate: 20260314 }],
      }),
      privateDecoys: ['20260314'],
    }

    renderStrict({
      contextKey: 'g14-d1-num-decoy',
      source,
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    // Before opting in: no decoy leak yet
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(false)

    // Opt in numeric decoy field (20260314 ms) -> immediate hard block across Preview, Export, Create-Plan
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s-0'))

    const alert = screen.getByTestId('method-decoy-alert')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('推荐条件值')
    expect(alert.textContent).not.toContain('20260314')

    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    fireEvent.click(screen.getByTestId('method-export-btn'))
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)

    // Candidate scan AND Markdown scan both independently catch 20260314 ms
    const opted = new Set<string>(['s::0'])
    expect(
      scanCandidateOutputsForDecoys({
        source,
        draftTitle: source.title,
        includedStepIds: ['s'],
        draftActionsByStepId: buildInitialActionsMap(source),
        optedInProposedKeys: opted,
      }).length,
    ).toBeGreaterThan(0)

    const snapRes = buildMethodTemplateSnapshot({
      source,
      draftTitle: source.title,
      includedStepIds: ['s'],
      draftActionsByStepId: buildInitialActionsMap(source),
      optedInProposedKeys: opted,
    })
    expect(snapRes.ok).toBe(true)
    if (snapRes.ok) {
      const rendered = renderTemplate(snapRes.snapshot)
      expect(rendered).toContain('批次号参数（单位：ms）：拟定条件（planned）：20260314 ms')
      expect(scanRenderedMarkdownForDecoys(rendered, source, snapRes.snapshot).length).toBeGreaterThan(0)
    }
  })

  test('G14-D1 + G14-D2 positive: scientific numbers WITH units (0 mV, 25 °C, -1.4 V, 0.001 mol/L, 1e-3 mol/L, false) + retryOfStepId in [planned, 0, 25, 1, false, 2, a, m2] + scientific rule have 0 false positives across Preview, Export, and Create-Plan', async () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const retryIds = ['planned', '0', '25', '1', 'false', '2', 'a', 'm2'] as const
    const stepNames = ['配制基准液', '控温平衡', '电极活化', '梯度稀释', '校准基线', '恒流测试', '光谱采集', '汇总判定'] as const
    const scientificRule =
      '收率 85%，温度 25.0 °C，电流密度 10 mA/cm²，100% 乙醇，50% 缓冲液，pH 7.0，浓度 0.1 M，1.5e-3 mol/L，cm⁻²，alpha 晶相'

    const source: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-G14-D1-POS',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '科学数值带单位零误报模板',
      steps: retryIds.map((retryId, idx) => ({
        stepId: `st-${String(idx)}`,
        action: stepNames[idx]!,
        optional: false,
        dependsOnIds: idx > 0 ? [`st-${String(idx - 1)}`] : [],
        inputs: ['标准试剂'],
        outputs: ['中间产物'],
        rule: scientificRule,
        retryOfStepId: retryId,
        fields:
          idx === retryIds.length - 1
            ? [
                { label: '偏移', unit: 'mV', plannedCandidate: 0 },
                { label: '设定温度', unit: '°C', plannedCandidate: 25 },
                { label: '施加电位', unit: 'V', plannedCandidate: -1.4 },
                { label: '底物浓度', unit: 'mol/L', plannedCandidate: 0.001 },
                { label: '催化剂浓度', unit: 'mol/L', plannedCandidate: 1e-3 },
                { label: '微量指示剂', unit: 'mol/L', plannedCandidate: 1e-7 },
                { label: '启用补偿', unit: '开关', plannedCandidate: false },
                { label: '启用基线', plannedCandidate: false },
              ]
            : [],
      })),
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    renderStrict({
      contextKey: 'g14-d1-positive-units',
      source,
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()

    // Opt in all 8 positive scientific fields (numbers WITH units + boolean false)
    for (let fieldIdx = 0; fieldIdx < 8; fieldIdx += 1) {
      fireEvent.click(screen.getByTestId(`method-proposed-toggle-st-7-${String(fieldIdx)}`))
    }

    // Zero false positives!
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(false)

    // 1. Preview succeeds and preserves all scientific values & units
    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    const md = screen.getByTestId('method-markdown-output').textContent ?? ''
    expect(md).toContain('0 mV')
    expect(md).toContain('25 °C')
    expect(md).toContain('-1.4 V')
    expect(md).toContain('0.001 mol/L')
    expect(md).toContain('1e-7 mol/L')
    expect(md).toContain('否（false）')
    expect(md).toContain('收率 85%')
    expect(md).toContain('10 mA/cm²')
    expect(md).toContain('pH 7.0')
    expect(md).toContain('0.1 M')
    expect(md).toContain('alpha 晶相')

    // 2. Export succeeds with valid closed TemplateSnapshot
    fireEvent.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    const exported = onExport.mock.calls[0]?.[0]
    expect(exported).toBeDefined()
    if (!exported) return
    expect(isTemplateSnapshot(exported.snapshot)).toBe(true)
    expect(exported.snapshot.steps[7]?.fields).toEqual([
      { label: '偏移', unit: 'mV', proposed: { role: 'planned', value: 0 } },
      { label: '设定温度', unit: '°C', proposed: { role: 'planned', value: 25 } },
      { label: '施加电位', unit: 'V', proposed: { role: 'planned', value: -1.4 } },
      { label: '底物浓度', unit: 'mol/L', proposed: { role: 'planned', value: 0.001 } },
      { label: '催化剂浓度', unit: 'mol/L', proposed: { role: 'planned', value: 0.001 } },
      { label: '微量指示剂', unit: 'mol/L', proposed: { role: 'planned', value: 1e-7 } },
      { label: '启用补偿', unit: '开关', proposed: { role: 'planned', value: false } },
      { label: '启用基线', proposed: { role: 'planned', value: false } },
    ])

    // 3. Create-Plan succeeds with execution='planned' and countedRuns=0
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    expect(document.querySelector('dialog[open]')).toBeTruthy()
    fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlan).toHaveBeenCalledTimes(1))
    expect(onCreatePlan.mock.calls[0]?.[0]?.execution).toBe('planned')
    expect(onCreatePlan.mock.calls[0]?.[0]?.countedRuns).toBe(0)
  })

  test('G14-D2: encoded historical/private text (HTML entities, backslash escapes, percent-encoding, invisible splitters, fullwidth NFKC) in step.rule, editable title, and opted-in string plannedCandidate is hard-blocked across real <MethodView /> Preview, Export, and Create-Plan', async () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const baseHistorical: MethodExtractionSource['historicalStripped'] = {
      ...makeEmptyHistorical(),
      recordCodes: ['E-017'],
      actualDates: ['2026-11-14'],
      reworkLinks: ['PRIVATE-OLD-LINK'],
      personalIdentifiers: ['PRIVATE_USER'],
    }

    const makeEncodedSource = (overrides: {
      code: string
      title?: string
      rule?: string
      plannedCandidate?: string
    }): MethodExtractionSource => ({
      sourceWorkflowCode: overrides.code,
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: overrides.title ?? '编码防绕过纯方法模板',
      steps: [
        {
          stepId: 's',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          ...(overrides.rule !== undefined ? { rule: overrides.rule } : {}),
          fields:
            overrides.plannedCandidate !== undefined
              ? [{ label: '条件备注', plannedCandidate: overrides.plannedCandidate }]
              : [],
        },
      ],
      historicalStripped: baseHistorical,
      privateDecoys: ['R&D-99'],
    })

    const rulePayloads: readonly { label: string; payload: string; forbiddenEcho: string }[] = [
      { label: 'html-dec', payload: '参考 E&#45;017 规则', forbiddenEcho: 'E-017' },
      { label: 'html-leading-zero', payload: '参考 E&#00045;017 规则', forbiddenEcho: 'E-017' },
      { label: 'html-hex-date', payload: '遵循 2026&#x2d;11&#x2d;14 方案', forbiddenEcho: '2026-11-14' },
      { label: 'html-dec-rework', payload: '沿用 PRIVATE&#45;OLD&#45;LINK 逻辑', forbiddenEcho: 'PRIVATE-OLD-LINK' },
      { label: 'html-email', payload: '联系 alice&#64;lab.org 确认', forbiddenEcho: 'alice@lab.org' },
      { label: 'html-posix', payload: '目录 /Users&#47;alice&#47;secret 数据', forbiddenEcho: '/Users/alice/secret' },
      { label: 'bs-record', payload: '参考 E\\-017 规则', forbiddenEcho: 'E-017' },
      { label: 'bs-posix', payload: '路径 \\/Users\\/alice\\/secret 数据', forbiddenEcho: '/Users/alice/secret' },
      { label: 'bs-amp', payload: '内部编号 R\\&D-99 规则', forbiddenEcho: 'R&D-99' },
      { label: 'pct-record', payload: '参考 E%2D017 规则', forbiddenEcho: 'E-017' },
      { label: 'pct-email', payload: '联系 alice%40lab.org 确认', forbiddenEcho: 'alice@lab.org' },
      { label: 'pct-posix', payload: '目录 %2FUsers%2Falice%2Fsecret 数据', forbiddenEcho: '/Users/alice/secret' },
      { label: 'pct-date', payload: '遵循 2026%2D11%2D14 方案', forbiddenEcho: '2026-11-14' },
      { label: 'zwsp-date', payload: '遵循 2026-\u200B11-14 方案', forbiddenEcho: '2026-11-14' },
      { label: 'zwj-rework', payload: '沿用 PRIVATE\u200B-\u200COLD\u200D-\uFEFFLI\u00ADNK 逻辑', forbiddenEcho: 'PRIVATE-OLD-LINK' },
      { label: 'nfkc-date', payload: '遵循 ２０２６－１１－１４ 方案', forbiddenEcho: '2026-11-14' },
      { label: 'nfkc-record', payload: '参考 Ｅ－０１７ 规则', forbiddenEcho: 'E-017' },
      { label: 'nfkc-user', payload: '归属 ＰＲＩＶＡＴＥ＿ＵＳＥＲ 团队', forbiddenEcho: 'PRIVATE_USER' },
      { label: 'nfkc-bs-record', payload: '参考 Ｅ＼－０１７ 规则', forbiddenEcho: 'E-017' },
      { label: 'nfkc-bs-email', payload: '联系 ａｌｉｃｅ＼＠ｌａｂ．ｏｒｇ', forbiddenEcho: 'alice@lab.org' },
      { label: 'nfkc-double-pct', payload: '参考 Ｅ％２５２Ｄ０１７ 规则', forbiddenEcho: 'E-017' },
      { label: 'nfkc-unc', payload: '路径 ＼＼fileserver＼private 数据', forbiddenEcho: 'fileserver' },
      { label: 'bidi-lrm-date', payload: '遵循 2026-\u200E11-14 方案', forbiddenEcho: '2026-11-14' },
      { label: 'bidi-rlm-record', payload: '参考 E-\u200F017 规则', forbiddenEcho: 'E-017' },
      { label: 'bidi-alm-record', payload: '参考 E-\u061C017 规则', forbiddenEcho: 'E-017' },
    ]

    const firstSource = makeEncodedSource({
      code: 'WF-G14-D2-0',
      rule: rulePayloads[0]!.payload,
    })
    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="g14-d2-rule-0"
          source={firstSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    for (let i = 0; i < rulePayloads.length; i += 1) {
      const entry = rulePayloads[i]!
      const src = makeEncodedSource({
        code: `WF-G14-D2-${String(i)}`,
        rule: entry.payload,
      })
      if (i > 0) {
        rerender(
          <StrictMode>
            <MethodView
              contextKey={`g14-d2-rule-${String(i)}`}
              source={src}
              onExportMethodTemplate={onExport}
              onCreatePlanFromMethod={onCreatePlan}
            />
          </StrictMode>,
        )
      }

      const alert = screen.getByTestId('method-decoy-alert')
      expect(alert.getAttribute('role'), entry.label).toBe('alert')
      expect(alert.textContent, entry.label).not.toContain(entry.forbiddenEcho)
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)

      fireEvent.click(screen.getByTestId('method-preview-md-btn'))
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(screen.queryByTestId('method-markdown-output'), entry.label).toBeNull()
      expect(document.querySelector('dialog[open]'), entry.label).toBeNull()

      // Defense-in-depth: rendered Markdown (after renderTemplate double-escaping `&` / `\`) is ALSO caught!
      const snapRes = buildMethodTemplateSnapshot({
        source: src,
        draftTitle: src.title,
        includedStepIds: ['s'],
        draftActionsByStepId: buildInitialActionsMap(src),
        optedInProposedKeys: new Set(),
      })
      expect(snapRes.ok, entry.label).toBe(true)
      if (snapRes.ok) {
        const rendered = renderTemplate(snapRes.snapshot)
        expect(
          scanRenderedMarkdownForDecoys(rendered, src, snapRes.snapshot).length,
          `markdown:${entry.label}`,
        ).toBeGreaterThan(0)
      }
    }

    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)

    // Editable title with encoded/ZWSP decoy is hard-blocked AND cleanly scrubbed by one-click scrub
    const editableTitleSource = makeEncodedSource({
      code: 'WF-G14-D2-TITLE',
      title: '对照方案（参考 E&#45;017 与 2026-\u200B11-14）',
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="g14-d2-title"
          source={editableTitleSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('method-scrub-decoys-btn'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    expect((screen.getByTestId('method-title-input') as HTMLInputElement).value).toBe('对照方案')
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(false)

    // Opted-in string plannedCandidate with encoded decoy hard-blocks Preview, Export, and Create-Plan
    const stringCandidateSource = makeEncodedSource({
      code: 'WF-G14-D2-CANDIDATE',
      plannedCandidate: '参考 E%2D017 与 ２０２６－１１－１４',
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="g14-d2-candidate"
          source={stringCandidateSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s-0'))
    expect(screen.getByTestId('method-decoy-alert').textContent).toContain('推荐条件值')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    fireEvent.click(screen.getByTestId('method-export-btn'))
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)
  })

  test('G14-D3: duplicate dependsOnIds (["s1", "s1"]) is rejected in validateMethodSourceStructure, buildMethodTemplateSnapshot, and real <MethodView /> with method-structure-error and Preview/Export/Create-Plan disabled', () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const dupDepSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-G14-D3-DUP-DEP',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '重复前置依赖拦截模板',
      steps: [
        {
          stepId: 's1',
          action: '准备基准底物',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['基准底物'],
          fields: [],
        },
        {
          stepId: 's2',
          action: '汇总测定',
          optional: false,
          dependsOnIds: ['s1', 's1'],
          inputs: ['基准底物'],
          outputs: ['结论'],
          fields: [],
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    const errors = validateMethodSourceStructure(dupDepSource)
    expect(errors).toEqual(['步骤「s2」包含重复的前置依赖标识「s1」，已拒绝生成纯方法模板。'])

    const snapRes = buildMethodTemplateSnapshot({
      source: dupDepSource,
      draftTitle: dupDepSource.title,
      includedStepIds: ['s1', 's2'],
      draftActionsByStepId: buildInitialActionsMap(dupDepSource),
      optedInProposedKeys: new Set(),
    })
    expect(snapRes.ok).toBe(false)
    if (!snapRes.ok) {
      expect(snapRes.reasons).toContain(
        '步骤「s2」包含重复的前置依赖标识「s1」，已拒绝生成纯方法模板。',
      )
    }

    renderStrict({
      contextKey: 'g14-d3-dup-dep',
      source: dupDepSource,
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    const structureAlert = screen.getByTestId('method-structure-error')
    expect(structureAlert.getAttribute('role')).toBe('alert')
    expect(structureAlert.textContent).toContain('步骤「s2」包含重复的前置依赖标识「s1」')

    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('method-status-banner').textContent).not.toContain('提取就绪')

    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    fireEvent.click(screen.getByTestId('method-export-btn'))
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    expect(screen.queryByTestId('method-markdown-output')).toBeNull()
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)
  })

  test('Codex 2bf2af0: bidirectional NFC/NFD & ZWSP decoy equivalence (including excluded-step sampleCodes) blocks candidate/preview/create-plan/export while preserving legitimate accents and ZWJ emoji verbatim', async () => {
    const onExportBlocked = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlanBlocked = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const NFC_SAMPLE = 'L-\u00E9-18' // L-é-18 (NFC)
    const NFD_SAMPLE = 'L-e\u0301-18' // L-é-18 (NFD)
    expect(NFC_SAMPLE).not.toBe(NFD_SAMPLE)

    // Cases 1–3: (1) NFC sample vs NFD rule, (2) NFD sample vs NFC rule, (3) L-18 sample vs L-\u200B18 rule
    const singleStepCases: readonly {
      label: string
      sampleCodes: readonly string[]
      rule: string
      forbiddenEcho: string
    }[] = [
      {
        label: 'nfc-sample-vs-nfd-rule',
        sampleCodes: [NFC_SAMPLE],
        rule: `遵循 ${NFD_SAMPLE} 建立`,
        forbiddenEcho: NFC_SAMPLE,
      },
      {
        label: 'nfd-sample-vs-nfc-rule',
        sampleCodes: [NFD_SAMPLE],
        rule: `遵循 ${NFC_SAMPLE} 建立`,
        forbiddenEcho: NFD_SAMPLE,
      },
      {
        label: 'zwsp-after-hyphen',
        sampleCodes: ['L-18'],
        rule: '遵循 L-\u200B18 建立',
        forbiddenEcho: 'L-18',
      },
    ]

    const buildSingleStepSource = (
      idx: number,
      c: (typeof singleStepCases)[number],
    ): MethodExtractionSource => ({
      sourceWorkflowCode: `WF-2BF2AF0-${String(idx)}`,
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '双向 Unicode 等价防线模板',
      steps: [
        {
          stepId: 's1',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          rule: c.rule,
          fields: [],
          sampleCodes: c.sampleCodes,
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: c.sampleCodes,
      },
      privateDecoys: [],
    })

    const initialSingle = buildSingleStepSource(0, singleStepCases[0]!)
    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="2bf2af0-single-0"
          source={initialSingle}
          onExportMethodTemplate={onExportBlocked}
          onCreatePlanFromMethod={onCreatePlanBlocked}
        />
      </StrictMode>,
    )

    for (let i = 0; i < singleStepCases.length; i += 1) {
      const c = singleStepCases[i]!
      const src = buildSingleStepSource(i, c)
      if (i > 0) {
        rerender(
          <StrictMode>
            <MethodView
              contextKey={`2bf2af0-single-${String(i)}`}
              source={src}
              onExportMethodTemplate={onExportBlocked}
              onCreatePlanFromMethod={onCreatePlanBlocked}
            />
          </StrictMode>,
        )
      }

      // Candidate scan directly detects hit
      expect(
        scanCandidateOutputsForDecoys({
          source: src,
          draftTitle: src.title,
          includedStepIds: ['s1'],
          draftActionsByStepId: buildInitialActionsMap(src),
          optedInProposedKeys: new Set(),
        }).length,
        `candidate:${c.label}`,
      ).toBeGreaterThan(0)

      // Real <MethodView /> blocks Preview, Export, and Create-Plan without echoing raw secret
      const alert = screen.getByTestId('method-decoy-alert')
      expect(alert.getAttribute('role'), c.label).toBe('alert')
      expect(alert.textContent, c.label).not.toContain(c.forbiddenEcho)
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, c.label).toBe(true)

      fireEvent.click(screen.getByTestId('method-preview-md-btn'))
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(screen.queryByTestId('method-markdown-output'), c.label).toBeNull()
      expect(document.querySelector('dialog[open]'), c.label).toBeNull()

      // Markdown defense-in-depth scan ALSO catches rendered output
      const snapRes = buildMethodTemplateSnapshot({
        source: src,
        draftTitle: src.title,
        includedStepIds: ['s1'],
        draftActionsByStepId: buildInitialActionsMap(src),
        optedInProposedKeys: new Set(),
      })
      expect(snapRes.ok, c.label).toBe(true)
      if (snapRes.ok) {
        expect(
          scanRenderedMarkdownForDecoys(renderTemplate(snapRes.snapshot), src, snapRes.snapshot).length,
          `markdown:${c.label}`,
        ).toBeGreaterThan(0)
      }
    }

    // Case 4: Excluded step source (s2 unchecked via method-step-toggle-s2) still blocks s1.rule
    const excludedStepRules: readonly { label: string; rule: string }[] = [
      { label: 'excluded-s2-nfc-rule', rule: `遵循 ${NFC_SAMPLE} 建立` },
      { label: 'excluded-s2-zwsp-rule', rule: '遵循 L-\u200B18 建立' },
    ]
    for (let i = 0; i < excludedStepRules.length; i += 1) {
      const entry = excludedStepRules[i]!
      const excludedSource: MethodExtractionSource = {
        sourceWorkflowCode: `WF-2BF2AF0-EXCL-${String(i)}`,
        sourceWorkflowVersion: 1,
        currentMethodVersion: 1,
        title: '未纳入步骤来源诱饵防线',
        steps: [
          {
            stepId: 's1',
            action: '保留步骤',
            optional: false,
            dependsOnIds: [],
            inputs: ['原料'],
            outputs: ['中间体'],
            rule: entry.rule,
            fields: [],
          },
          {
            stepId: 's2',
            action: '排除步骤',
            optional: true,
            dependsOnIds: ['s1'],
            inputs: ['中间体'],
            outputs: ['归档'],
            fields: [],
            sampleCodes: [NFD_SAMPLE, 'L-18'],
          },
        ],
        historicalStripped: makeEmptyHistorical(),
        privateDecoys: [],
      }

      rerender(
        <StrictMode>
          <MethodView
            contextKey={`2bf2af0-excl-${String(i)}`}
            source={excludedSource}
            onExportMethodTemplate={onExportBlocked}
            onCreatePlanFromMethod={onCreatePlanBlocked}
          />
        </StrictMode>,
      )

      const s2Toggle = screen.getByTestId('method-step-toggle-s2') as HTMLInputElement
      expect(s2Toggle.checked, entry.label).toBe(true)
      fireEvent.click(s2Toggle)
      expect(s2Toggle.checked, entry.label).toBe(false)

      // Candidate scan with s2 excluded STILL detects s2's sampleCodes leaking in s1.rule!
      expect(
        scanCandidateOutputsForDecoys({
          source: excludedSource,
          draftTitle: excludedSource.title,
          includedStepIds: ['s1'],
          draftActionsByStepId: buildInitialActionsMap(excludedSource),
          optedInProposedKeys: new Set(),
        }).length,
        `excluded-candidate:${entry.label}`,
      ).toBeGreaterThan(0)

      expect(screen.getByTestId('method-decoy-alert').getAttribute('role'), entry.label).toBe('alert')
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)

      fireEvent.click(screen.getByTestId('method-preview-md-btn'))
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(screen.queryByTestId('method-markdown-output'), entry.label).toBeNull()
      expect(document.querySelector('dialog[open]'), entry.label).toBeNull()
    }

    expect(onExportBlocked).toHaveBeenCalledTimes(0)
    expect(onCreatePlanBlocked).toHaveBeenCalledTimes(0)

    // Case 5: Positive controls & preservation of legitimate accents (Ångström, café, NFD e\u0301) and ZWJ emoji (👨‍🔬)
    const ZWJ_SCIENTIST = '👨\u200D🔬'
    const ACCENTED_ACTION = `${ZWJ_SCIENTIST} Ångström 2.5 Å 标定（café / e\u0301）`
    const ACCENTED_RULE = `温度 25.0 °C，恒温 30 min，pH 7.0，${ZWJ_SCIENTIST} 间距 2.5 Å，café / e\u0301 标准基线`
    const onExportClean = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlanClean = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const positiveSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-2BF2AF0-POS',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: `${ZWJ_SCIENTIST} Ångström 标准对照方法`,
      steps: [
        {
          stepId: 's1',
          action: ACCENTED_ACTION,
          optional: false,
          dependsOnIds: [],
          inputs: ['标准样品'],
          outputs: ['校准结果'],
          rule: ACCENTED_RULE,
          fields: [
            { label: '温度', unit: '°C', plannedCandidate: 25 },
            { label: '时间', unit: 'min', plannedCandidate: 30 },
          ],
          sampleCodes: [NFD_SAMPLE, 'L-18'],
          retryOfStepId: 'e',
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: [NFC_SAMPLE, NFD_SAMPLE, 'L-18'],
      },
      privateDecoys: [],
    }

    rerender(
      <StrictMode>
        <MethodView
          contextKey="2bf2af0-positive"
          source={positiveSource}
          onExportMethodTemplate={onExportClean}
          onCreatePlanFromMethod={onCreatePlanClean}
        />
      </StrictMode>,
    )

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-0'))
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-1'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()

    // Preview, Export, and Create-Plan all succeed with accents & ZWJ preserved verbatim!
    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    const previewText = screen.getByTestId('method-markdown-output').textContent ?? ''
    expect(previewText).toContain(ZWJ_SCIENTIST)
    expect(previewText).toContain('Ångström 2.5 Å')
    expect(previewText).toContain('café / e\u0301')

    fireEvent.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExportClean).toHaveBeenCalledTimes(1))
    const exported = onExportClean.mock.calls[0]?.[0]
    expect(exported).toBeDefined()
    if (!exported) return
    expect(exported.snapshot.title).toBe(`${ZWJ_SCIENTIST} Ångström 标准对照方法`)
    expect(exported.snapshot.steps[0]?.action).toBe(ACCENTED_ACTION)
    expect(exported.snapshot.steps[0]?.rule).toBe(ACCENTED_RULE)
    expect(exported.markdown).toContain(ZWJ_SCIENTIST)
    expect(exported.markdown).toContain('Ångström 2.5 Å')
    expect(exported.markdown).toContain('café / e\u0301')

    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlanClean).toHaveBeenCalledTimes(1))
    expect(onCreatePlanClean.mock.calls[0]?.[0]?.execution).toBe('planned')
    expect(onCreatePlanClean.mock.calls[0]?.[0]?.countedRuns).toBe(0)

    // Scrubbing removes ONLY the decoy segments while preserving unrelated accents and ZWJ emoji verbatim!
    const scrubbedParenthetical = scrubDecoysFromTextForSource(
      `${ZWJ_SCIENTIST} Ångström 2.5 Å café e\u0301（参考 L-\u200B18 与 ${NFD_SAMPLE}）`,
      positiveSource,
      '通用操作步骤',
    )
    expect(scrubbedParenthetical).toBe(`${ZWJ_SCIENTIST} Ångström 2.5 Å café e\u0301`)
    expect(scrubbedParenthetical).toContain('\u200D')
    expect(scrubbedParenthetical).toContain('e\u0301')

    const scrubbedInline = scrubDecoysFromTextForSource(
      `${ZWJ_SCIENTIST} Ångström 2.5 Å café e\u0301 参考 L-\u200B18 恒温`,
      positiveSource,
      '通用操作步骤',
    )
    expect(scrubbedInline).toBe(`${ZWJ_SCIENTIST} Ångström 2.5 Å café e\u0301 参考 恒温`)
    expect(scrubbedInline).toContain('\u200D')
    expect(scrubbedInline).toContain('e\u0301')
  })

  test('Codex 511abe8 Repros #4/#5/#6 + extended Unicode default-ignorable/variation-selector, HTML entities, and percent-encoded splitters in step.rule hard-block Preview, Export, and Create-Plan', () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const makeRuleSource = (idx: number, rule: string): MethodExtractionSource => ({
      sourceWorkflowCode: `WF-511ABE8-RULE-${String(idx)}`,
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '不可见字符防绕过纯方法模板',
      steps: [
        {
          stepId: 's1',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          rule,
          fields: [],
          sampleCodes: ['L-18'],
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: ['L-18'],
      },
      privateDecoys: [],
    })

    const uiCases: readonly { label: string; rule: string }[] = [
      // Codex 511abe8 Repros #4, #5, #6
      { label: 'repro-4-cgj-u034f', rule: '遵循 L-\u034F18 规则' },
      { label: 'repro-5-vs16-ufe0f', rule: '遵循 L-\uFE0F18 规则' },
      { label: 'repro-6-invis-sep-u2063', rule: '遵循 L-\u206318 规则' },
      // Extended Unicode default-ignorable / Cf / variation selectors
      { label: 'u2061-apply-fn', rule: '遵循 L-\u206118 规则' },
      { label: 'u2062-invis-times', rule: '遵循 L-\u206218 规则' },
      { label: 'u2064-invis-plus', rule: '遵循 L-\u206418 规则' },
      { label: 'ufe0e-vs15', rule: '遵循 L-\uFE0E18 规则' },
      { label: 'u180e-mvs', rule: '遵循 L-\u180E18 规则' },
      { label: 'ue0020-tag-space', rule: '遵循 L-\u{E0020}18 规则' },
      // HTML numeric & named invisible entities
      { label: 'html-hex-u034f', rule: '遵循 L-&#x034f;18 规则' },
      { label: 'html-hex-ufe0f', rule: '遵循 L-&#xfe0f;18 规则' },
      { label: 'html-dec-8291', rule: '遵循 L-&#8291;18 规则' },
      { label: 'html-named-invisiblecomma', rule: '遵循 L-&InvisibleComma;18 规则' },
      // Percent-encoded UTF-8 invisible splitters
      { label: 'pct-u034f', rule: '遵循 L-%CD%8F18 规则' },
      { label: 'pct-ufe0f', rule: '遵循 L-%EF%B8%8F18 规则' },
      { label: 'pct-u2063', rule: '遵循 L-%E2%81%A318 规则' },
    ]

    const firstSrc = makeRuleSource(0, uiCases[0]!.rule)
    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="511abe8-rule-0"
          source={firstSrc}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    for (let i = 0; i < uiCases.length; i += 1) {
      const entry = uiCases[i]!
      const src = makeRuleSource(i, entry.rule)
      if (i > 0) {
        rerender(
          <StrictMode>
            <MethodView
              contextKey={`511abe8-rule-${String(i)}`}
              source={src}
              onExportMethodTemplate={onExport}
              onCreatePlanFromMethod={onCreatePlan}
            />
          </StrictMode>,
        )
      }

      const alert = screen.getByTestId('method-decoy-alert')
      expect(alert.getAttribute('role'), entry.label).toBe('alert')
      expect(alert.textContent, entry.label).not.toContain('L-18')
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, entry.label).toBe(true)

      fireEvent.click(screen.getByTestId('method-preview-md-btn'))
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(screen.queryByTestId('method-markdown-output'), entry.label).toBeNull()
      expect(document.querySelector('dialog[open]'), entry.label).toBeNull()

      // Defense-in-depth: rendered Markdown (including HTML entity `&amp;` double-encoding) is also caught
      const snapRes = buildMethodTemplateSnapshot({
        source: src,
        draftTitle: src.title,
        includedStepIds: ['s1'],
        draftActionsByStepId: buildInitialActionsMap(src),
        optedInProposedKeys: new Set(),
      })
      expect(snapRes.ok, entry.label).toBe(true)
      if (snapRes.ok) {
        expect(
          scanRenderedMarkdownForDecoys(renderTemplate(snapRes.snapshot), src, snapRes.snapshot).length,
          `markdown:${entry.label}`,
        ).toBeGreaterThan(0)
      }
    }

    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)

    // Pure scan verification for all additional HTML5 invisible named entities
    const extraNamedEntities = [
      '&zwj;',
      '&zwnj;',
      '&ZeroWidthSpace;',
      '&lrm;',
      '&rlm;',
      '&shy;',
      '&NoBreak;',
      '&ApplyFunction;',
      '&af;',
      '&InvisibleTimes;',
      '&it;',
      '&InvisibleComma;',
      '&ic;',
    ] as const
    for (const entity of extraNamedEntities) {
      const src = makeRuleSource(99, `遵循 L-${entity}18 规则`)
      expect(
        scanCandidateOutputsForDecoys({
          source: src,
          draftTitle: src.title,
          includedStepIds: ['s1'],
          draftActionsByStepId: buildInitialActionsMap(src),
          optedInProposedKeys: new Set(),
        }).length,
        `candidate:${entity}`,
      ).toBeGreaterThan(0)
      const snapRes = buildMethodTemplateSnapshot({
        source: src,
        draftTitle: src.title,
        includedStepIds: ['s1'],
        draftActionsByStepId: buildInitialActionsMap(src),
        optedInProposedKeys: new Set(),
      })
      expect(snapRes.ok, entity).toBe(true)
      if (snapRes.ok) {
        expect(
          scanRenderedMarkdownForDecoys(renderTemplate(snapRes.snapshot), src, snapRes.snapshot).length,
          `markdown:${entity}`,
        ).toBeGreaterThan(0)
      }
    }
  })

  test('Codex 511abe8: reverse direction, excluded step sampleCodes, bidirectional canonical equivalence, other fields, and custom renderTemplate are all hard-blocked', () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    // 1. Reverse direction (invisible chars inside sampleCodes vs plain L-18 in rule) + canonical equivalence
    const bidirectionalCases: readonly {
      label: string
      sampleCodes: readonly string[]
      rule: string
    }[] = [
      { label: 'reverse-u034f-in-sample', sampleCodes: ['L-\u034F18'], rule: '遵循 L-18 规则' },
      { label: 'reverse-ufe0f-in-sample', sampleCodes: ['L-\uFE0F18'], rule: '遵循 L-18 规则' },
      { label: 'reverse-u2063-in-sample', sampleCodes: ['L-\u206318'], rule: '遵循 L-18 规则' },
      { label: 'canon-angstrom-212b-vs-00c5', sampleCodes: ['L-\u212B-18'], rule: '遵循 L-\u00C5-18 规则' },
      { label: 'canon-angstrom-00c5-vs-212b', sampleCodes: ['L-\u00C5-18'], rule: '遵循 L-\u212B-18 规则' },
      { label: 'canon-angstrom-00c5-vs-cgj-nfd', sampleCodes: ['L-\u00C5-18'], rule: '遵循 L-A\u034F\u030A-18 规则' },
      { label: 'canon-angstrom-cgj-nfd-vs-212b', sampleCodes: ['L-A\u034F\u030A-18'], rule: '遵循 L-\u212B-18 规则' },
      { label: 'canon-ohm-2126-vs-03a9', sampleCodes: ['L-\u2126-18'], rule: '遵循 L-\u03A9-18 规则' },
      { label: 'canon-ohm-03a9-vs-2126', sampleCodes: ['L-\u03A9-18'], rule: '遵循 L-\u2126-18 规则' },
      { label: 'canon-combining-order-cgj', sampleCodes: ['L-q\u0323\u0307-18'], rule: '遵循 L-q\u0307\u034F\u0323-18 规则' },
      { label: 'canon-casefold-nfc-j-caron', sampleCodes: ['L-\u01F0-18'], rule: '遵循 L-J\u030C-18 规则' },
    ]

    const makeCanonSource = (idx: number, c: (typeof bidirectionalCases)[number]): MethodExtractionSource => ({
      sourceWorkflowCode: `WF-511ABE8-CANON-${String(idx)}`,
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '规范等价防线模板',
      steps: [
        {
          stepId: 's1',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          rule: c.rule,
          fields: [],
          sampleCodes: c.sampleCodes,
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: c.sampleCodes,
      },
      privateDecoys: [],
    })

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="511abe8-canon-0"
          source={makeCanonSource(0, bidirectionalCases[0]!)}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    for (let i = 0; i < bidirectionalCases.length; i += 1) {
      const c = bidirectionalCases[i]!
      const src = makeCanonSource(i, c)
      if (i > 0) {
        rerender(
          <StrictMode>
            <MethodView
              contextKey={`511abe8-canon-${String(i)}`}
              source={src}
              onExportMethodTemplate={onExport}
              onCreatePlanFromMethod={onCreatePlan}
            />
          </StrictMode>,
        )
      }
      expect(screen.getByTestId('method-decoy-alert').getAttribute('role'), c.label).toBe('alert')
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    }

    // 2. Excluded step sampleCodes still block s1.rule with U+034F / U+FE0F / U+2063
    const excludedSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-511ABE8-EXCL',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '排除步骤样本编号防线',
      steps: [
        {
          stepId: 's1',
          action: '保留步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['中间体'],
          rule: '遵循 L-\u034F18 与 L-\uFE0F18 与 L-\u206318',
          fields: [],
        },
        {
          stepId: 's2',
          action: '排除步骤',
          optional: true,
          dependsOnIds: ['s1'],
          inputs: ['中间体'],
          outputs: ['归档'],
          fields: [],
          sampleCodes: ['L-18'],
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }
    rerender(
      <StrictMode>
        <MethodView
          contextKey="511abe8-excl"
          source={excludedSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    fireEvent.click(screen.getByTestId('method-step-toggle-s2'))
    expect((screen.getByTestId('method-step-toggle-s2') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByTestId('method-decoy-alert')).toBeTruthy()
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // 3. Other fields: draftTitle, step.action, field.label, opted-in field.proposed, custom renderTemplate
    const baseClean = (overrides: Partial<MethodExtractionSource> & {
      stepAction?: string
      fieldLabel?: string
      plannedCandidate?: string
    }): MethodExtractionSource => ({
      sourceWorkflowCode: overrides.sourceWorkflowCode ?? 'WF-511ABE8-FIELDS',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: overrides.title ?? '标准对照模板',
      steps: [
        {
          stepId: 's1',
          action: overrides.stepAction ?? '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          fields:
            overrides.fieldLabel !== undefined || overrides.plannedCandidate !== undefined
              ? [
                  {
                    label: overrides.fieldLabel ?? '参数备注',
                    ...(overrides.plannedCandidate !== undefined
                      ? { plannedCandidate: overrides.plannedCandidate }
                      : {}),
                  },
                ]
              : [],
          sampleCodes: ['L-18'],
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: ['L-18'],
      },
      privateDecoys: [],
    })

    const fieldCases: readonly { key: string; expectedFieldLabel: string; source: MethodExtractionSource }[] = [
      {
        key: '511abe8-title',
        expectedFieldLabel: '模板标题',
        source: baseClean({ sourceWorkflowCode: 'WF-511-T', title: '对照方案 L-\u034F18' }),
      },
      {
        key: '511abe8-action',
        expectedFieldLabel: '步骤说明',
        source: baseClean({ sourceWorkflowCode: 'WF-511-A', stepAction: '执行 L-\uFE0F18 校准' }),
      },
      {
        key: '511abe8-label',
        expectedFieldLabel: '参数名称',
        source: baseClean({ sourceWorkflowCode: 'WF-511-L', fieldLabel: '参考 L-\u206318 参数' }),
      },
    ]
    for (const fc of fieldCases) {
      rerender(
        <StrictMode>
          <MethodView
            contextKey={fc.key}
            source={fc.source}
            onExportMethodTemplate={onExport}
            onCreatePlanFromMethod={onCreatePlan}
          />
        </StrictMode>,
      )
      const alert = screen.getByTestId('method-decoy-alert')
      expect(alert.textContent, fc.key).toContain(fc.expectedFieldLabel)
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, fc.key).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, fc.key).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, fc.key).toBe(true)
    }

    // Opted-in field.proposed with &InvisibleComma;
    const proposedSource = baseClean({
      sourceWorkflowCode: 'WF-511-P',
      plannedCandidate: '参考 L-&InvisibleComma;18 条件',
    })
    rerender(
      <StrictMode>
        <MethodView
          contextKey="511abe8-proposed"
          source={proposedSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-0'))
    expect(screen.getByTestId('method-decoy-alert').textContent).toContain('推荐条件值')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    // Custom renderTemplate leaking L-\u034F18 / L-\uFE0F18 / L-\u206318
    const leakyCustomRenderer: RenderTemplate = () => '# 模板\n- 隐藏注释：L-\u034F18 / L-\uFE0F18 / L-\u206318'
    rerender(
      <StrictMode>
        <MethodView
          contextKey="511abe8-custom-renderer"
          source={baseClean({ sourceWorkflowCode: 'WF-511-R' })}
          renderTemplate={leakyCustomRenderer}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId('method-decoy-alert').textContent).toContain('Markdown 渲染输出')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)

    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)
  })

  test('Codex 511abe8: short retryOfStepId with invisible char stays boundary-matched and invisible-char-split handwritten notes still warn without altering text', () => {
    const source: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-511ABE8-BOUNDARY-WARN',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '边界匹配与手写提示模板',
      steps: [
        {
          stepId: 's1',
          action: '校准 alpha 晶相，2.5 Å 基线',
          optional: false,
          dependsOnIds: [],
          inputs: ['标准试剂'],
          outputs: ['校准结果'],
          rule: '温度 25.0 °C，30 min，pH 7.0，10 mA/cm²，85%，1.5e-3 mol/L，alpha 晶相，Ångström 2.5 Å',
          fields: [],
          retryOfStepId: 'A\u034F',
          handwrittenNote: '2026-\u034F03-14 实\uFE0F测 L-\u206318 读数 25\u034F °C',
        },
        {
          stepId: 's2',
          action: '复核标准曲线',
          optional: false,
          dependsOnIds: ['s1'],
          inputs: ['校准结果'],
          outputs: ['最终结论'],
          fields: [],
          retryOfStepId: '2\uFE0F',
        },
      ],
      historicalStripped: makeEmptyHistorical(),
      privateDecoys: [],
    }

    // 1. Short retryOfStepId ('A\u034F', '2\uFE0F') must NOT false-positive on scientific prose ('alpha', 'mA/cm²', '25.0 °C', '2.5 Å')
    expect(
      scanCandidateOutputsForDecoys({
        source,
        draftTitle: source.title,
        includedStepIds: ['s1', 's2'],
        draftActionsByStepId: buildInitialActionsMap(source),
        optedInProposedKeys: new Set(),
      }),
    ).toHaveLength(0)

    // 2. Standalone boundary occurrences of 'A' / 'A\u034F' / '2\u2063' ARE still caught!
    for (const badAction of ['参考 A 失败', '参考 A\u034F 失败', '参考 2\u2063 失败']) {
      expect(
        scanCandidateOutputsForDecoys({
          source,
          draftTitle: source.title,
          includedStepIds: ['s1', 's2'],
          draftActionsByStepId: { ...buildInitialActionsMap(source), s1: badAction },
          optedInProposedKeys: new Set(),
        }).length,
        badAction,
      ).toBeGreaterThan(0)
    }

    // 3. Invisible-char-split handwritten notes still trigger all 3 warning reasons without mutating displayed text
    const warnings = scanHandwrittenWarnings({
      source,
      draftTitle: source.title,
      includedStepIds: ['s1', 's2'],
      draftActionsByStepId: buildInitialActionsMap(source),
    })
    expect(warnings.some((w) => w.reason.includes('包含疑似历史日期'))).toBe(true)
    expect(warnings.some((w) => w.reason.includes('包含疑似历史记录/样本/批次编号'))).toBe(true)
    expect(warnings.some((w) => w.reason.includes('包含疑似历史实测数值或量纲'))).toBe(true)
    expect(source.steps[0]?.handwrittenNote).toBe('2026-\u034F03-14 实\uFE0F测 L-\u206318 读数 25\u034F °C')
  })

  test('Codex 511abe8 positive controls: legitimate scientific prose, accents, and VS16/ZWJ emoji are preserved verbatim across Preview, Export, Create-Plan, and scrubDecoysFromTextForSource', async () => {
    const WARNING_EMOJI = '\u26A0\uFE0F' // ⚠️
    const ALEMBIC_EMOJI = '\u2697\uFE0F' // ⚗️
    const SCIENTIST_EMOJI = '\u{1F468}\u200D\u{1F52C}' // 👨‍🔬
    const CLEAN_TITLE = `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 标准对照方法`
    const CLEAN_ACTION = `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 2.5 Å 标定（café / e\u0301）`
    const CLEAN_RULE =
      `条件：25.0 °C，30 min，pH 7.0，10 mA/cm²，10 mA/cm⁻²，85%，20–25 °C，−1.40 V，1.5e-3 mol/L，Ångström 2.5 Å，café / e\u0301，${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI}`

    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    const positiveSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-511ABE8-POS',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: CLEAN_TITLE,
      steps: [
        {
          stepId: 's1',
          action: CLEAN_ACTION,
          optional: false,
          dependsOnIds: [],
          inputs: ['标准试剂'],
          outputs: ['校准结果'],
          rule: CLEAN_RULE,
          fields: [
            { label: '设定温度', unit: '°C', plannedCandidate: 25 },
            { label: '恒温时间', unit: 'min', plannedCandidate: 30 },
            { label: '缓冲液 pH', plannedCandidate: 7 },
          ],
          sampleCodes: ['L-18', 'L-\u212B-18', 'L-\u03A9-18'],
          retryOfStepId: 'A\u034F',
        },
        {
          stepId: 's2',
          action: '汇总校准指标',
          optional: false,
          dependsOnIds: ['s1'],
          inputs: ['校准结果'],
          outputs: ['方法模板结论'],
          fields: [],
          retryOfStepId: '2\uFE0F',
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: ['L-18', 'L-\u212B-18', 'L-\u03A9-18'],
      },
      privateDecoys: [],
    }

    renderStrict({
      contextKey: '511abe8-positive',
      source: positiveSource,
      onExportMethodTemplate: onExport,
      onCreatePlanFromMethod: onCreatePlan,
    })

    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-0'))
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-1'))
    fireEvent.click(screen.getByTestId('method-proposed-toggle-s1-2'))
    expect(screen.queryByTestId('method-decoy-alert')).toBeNull()

    // 1. Preview preserves all scientific prose, accents, VS16, and ZWJ verbatim
    fireEvent.click(screen.getByTestId('method-preview-md-btn'))
    const previewMd = screen.getByTestId('method-markdown-output').textContent ?? ''
    for (const token of [
      '25.0 °C',
      '30 min',
      'pH 7.0',
      '10 mA/cm²',
      '10 mA/cm⁻²',
      '85%',
      '20–25 °C',
      '−1.40 V',
      '1.5e-3 mol/L',
      'Ångström 2.5 Å',
      'café / e\u0301',
      WARNING_EMOJI,
      ALEMBIC_EMOJI,
      SCIENTIST_EMOJI,
    ]) {
      expect(previewMd, `preview:${token}`).toContain(token)
    }

    // 2. Export preserves snapshot & Markdown verbatim
    fireEvent.click(screen.getByTestId('method-export-btn'))
    await waitFor(() => expect(onExport).toHaveBeenCalledTimes(1))
    const exported = onExport.mock.calls[0]?.[0]
    expect(exported).toBeDefined()
    if (!exported) return
    expect(isTemplateSnapshot(exported.snapshot)).toBe(true)
    expect(exported.snapshot.title).toBe(CLEAN_TITLE)
    expect(exported.snapshot.steps[0]?.action).toBe(CLEAN_ACTION)
    expect(exported.snapshot.steps[0]?.rule).toBe(CLEAN_RULE)
    expect(exported.markdown).toContain(WARNING_EMOJI)
    expect(exported.markdown).toContain(ALEMBIC_EMOJI)
    expect(exported.markdown).toContain(SCIENTIST_EMOJI)
    expect(exported.markdown).toContain('e\u0301')

    // 3. Create-Plan succeeds with execution='planned' and countedRuns=0
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))
    fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
    await waitFor(() => expect(onCreatePlan).toHaveBeenCalledTimes(1))
    expect(onCreatePlan.mock.calls[0]?.[0]?.execution).toBe('planned')
    expect(onCreatePlan.mock.calls[0]?.[0]?.countedRuns).toBe(0)

    // 4. scrubDecoysFromTextForSource removes ONLY decoy segments (including U+034F / U+FE0F / U+2063 / &InvisibleComma;)
    //    while keeping unrelated ⚠️ / ⚗️ / 👨‍🔬 / Ångström / e\u0301 100% verbatim!
    const scrubbedParenthetical = scrubDecoysFromTextForSource(
      `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 2.5 Å café e\u0301（参考 L-\u034F18，L-\uFE0F18，L-\u206318，L-&InvisibleComma;18）`,
      positiveSource,
      '通用操作步骤',
    )
    expect(scrubbedParenthetical).toBe(
      `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 2.5 Å café e\u0301`,
    )
    expect(scrubbedParenthetical).toContain(WARNING_EMOJI)
    expect(scrubbedParenthetical).toContain(ALEMBIC_EMOJI)
    expect(scrubbedParenthetical).toContain(SCIENTIST_EMOJI)
    expect(scrubbedParenthetical).toContain('e\u0301')

    const scrubbedInline = scrubDecoysFromTextForSource(
      `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 2.5 Å café e\u0301 参考 L-\u034F18 L-\uFE0F18 L-\u206318 恒温`,
      positiveSource,
      '通用操作步骤',
    )
    expect(scrubbedInline).toBe(
      `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} Ångström 2.5 Å café e\u0301 参考 恒温`,
    )
    expect(scrubbedInline).toContain(WARNING_EMOJI)
    expect(scrubbedInline).toContain(ALEMBIC_EMOJI)
    expect(scrubbedInline).toContain(SCIENTIST_EMOJI)
    expect(scrubbedInline).toContain('e\u0301')
  })

  test('Codex 511abe8 audit P1-2 & P1-3: fullwidth short reworkLinks ("ｓ１"), Unicode hyphen/minus lookalikes, leading-zero numeric entities, and Negative*Space entities hard-block Preview, Export, and Create-Plan', () => {
    const onExport = vi.fn<(payload: MethodTemplateExportPayload) => Promise<void>>(
      async () => undefined,
    )
    const onCreatePlan = vi.fn<(payload: NewPlanFromMethodPayload) => Promise<void>>(
      async () => undefined,
    )

    // P1-2: Fullwidth short reworkLinks ('ｓ１') must stay substring-matched and block ASCII 's1'
    const fullwidthReworkSource: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-511-P1-2',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '全角返工标识防绕过模板',
      steps: [
        {
          stepId: 'step-a',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['原料'],
          outputs: ['产物'],
          rule: '参考 s1 步骤',
          fields: [],
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        reworkLinks: ['ｓ１'],
      },
      privateDecoys: [],
    }

    const { rerender } = render(
      <StrictMode>
        <MethodView
          contextKey="511-p1-2-rework"
          source={fullwidthReworkSource}
          onExportMethodTemplate={onExport}
          onCreatePlanFromMethod={onCreatePlan}
        />
      </StrictMode>,
    )

    expect(screen.getByTestId('method-decoy-alert').getAttribute('role')).toBe('alert')
    expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('method-export-btn'))
    fireEvent.click(screen.getByTestId('method-create-plan-btn'))

    const fwSnap = buildMethodTemplateSnapshot({
      source: fullwidthReworkSource,
      draftTitle: fullwidthReworkSource.title,
      includedStepIds: ['step-a'],
      draftActionsByStepId: buildInitialActionsMap(fullwidthReworkSource),
      optedInProposedKeys: new Set(),
    })
    expect(fwSnap.ok).toBe(true)
    if (fwSnap.ok) {
      expect(
        scanRenderedMarkdownForDecoys(
          renderTemplate(fwSnap.snapshot),
          fullwidthReworkSource,
          fwSnap.snapshot,
        ).length,
      ).toBeGreaterThan(0)
    }

    // P1-3: Unicode hyphen/minus lookalikes, leading-zero numeric entities, and Negative*Space entities
    const p13Cases: readonly { label: string; sampleCodes: readonly string[]; rule: string }[] = [
      { label: 'u2010-hyphen', sampleCodes: ['L-18'], rule: '遵循 L\u201018 规则' },
      { label: 'u2011-nb-hyphen', sampleCodes: ['L-18'], rule: '遵循 L\u201118 规则' },
      { label: 'u2012-figure-dash', sampleCodes: ['L-18'], rule: '遵循 L\u201218 规则' },
      { label: 'u2013-en-dash', sampleCodes: ['L-18'], rule: '遵循 L\u201318 规则' },
      { label: 'u2212-minus', sampleCodes: ['L-18'], rule: '遵循 L\u221218 规则' },
      { label: 'reverse-u2212-in-sample', sampleCodes: ['L\u221218'], rule: '遵循 L-18 规则' },
      { label: 'entity-x2010', sampleCodes: ['L-18'], rule: '遵循 L&#x2010;18 规则' },
      { label: 'entity-x2011', sampleCodes: ['L-18'], rule: '遵循 L&#x2011;18 规则' },
      { label: 'entity-x2212', sampleCodes: ['L-18'], rule: '遵循 L&#x2212;18 规则' },
      { label: 'entity-leading-zero-hex', sampleCodes: ['L-18'], rule: '遵循 L&#x00000002d;18 规则' },
      { label: 'entity-leading-zero-dec', sampleCodes: ['L-18'], rule: '遵循 L&#00000000045;18 规则' },
      { label: 'entity-neg-thin', sampleCodes: ['L-18'], rule: '遵循 L-&NegativeThinSpace;18 规则' },
      { label: 'entity-neg-medium', sampleCodes: ['L-18'], rule: '遵循 L-&NegativeMediumSpace;18 规则' },
      { label: 'entity-neg-thick', sampleCodes: ['L-18'], rule: '遵循 L-&NegativeThickSpace;18 规则' },
      { label: 'entity-neg-very-thin', sampleCodes: ['L-18'], rule: '遵循 L-&NegativeVeryThinSpace;18 规则' },
    ]

    for (let i = 0; i < p13Cases.length; i += 1) {
      const c = p13Cases[i]!
      const src: MethodExtractionSource = {
        sourceWorkflowCode: `WF-511-P1-3-${String(i)}`,
        sourceWorkflowVersion: 1,
        currentMethodVersion: 1,
        title: '连字符与长实体防绕过模板',
        steps: [
          {
            stepId: 's1',
            action: '执行标准步骤',
            optional: false,
            dependsOnIds: [],
            inputs: ['原料'],
            outputs: ['产物'],
            rule: c.rule,
            fields: [],
            sampleCodes: c.sampleCodes,
          },
        ],
        historicalStripped: {
          ...makeEmptyHistorical(),
          sampleCodes: c.sampleCodes,
        },
        privateDecoys: [],
      }

      rerender(
        <StrictMode>
          <MethodView
            contextKey={`511-p1-3-${String(i)}`}
            source={src}
            onExportMethodTemplate={onExport}
            onCreatePlanFromMethod={onCreatePlan}
          />
        </StrictMode>,
      )

      const alert = screen.getByTestId('method-decoy-alert')
      expect(alert.getAttribute('role'), c.label).toBe('alert')
      expect(alert.textContent, c.label).not.toContain('L-18')
      expect((screen.getByTestId('method-preview-md-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-export-btn') as HTMLButtonElement).disabled, c.label).toBe(true)
      expect((screen.getByTestId('method-create-plan-btn') as HTMLButtonElement).disabled, c.label).toBe(true)

      fireEvent.click(screen.getByTestId('method-preview-md-btn'))
      fireEvent.click(screen.getByTestId('method-export-btn'))
      fireEvent.click(screen.getByTestId('method-create-plan-btn'))
      expect(screen.queryByTestId('method-markdown-output'), c.label).toBeNull()
      expect(document.querySelector('dialog[open]'), c.label).toBeNull()

      const snapRes = buildMethodTemplateSnapshot({
        source: src,
        draftTitle: src.title,
        includedStepIds: ['s1'],
        draftActionsByStepId: buildInitialActionsMap(src),
        optedInProposedKeys: new Set(),
      })
      expect(snapRes.ok, c.label).toBe(true)
      if (snapRes.ok) {
        expect(
          scanRenderedMarkdownForDecoys(renderTemplate(snapRes.snapshot), src, snapRes.snapshot).length,
          `markdown:${c.label}`,
        ).toBeGreaterThan(0)
      }
    }

    expect(onExport).toHaveBeenCalledTimes(0)
    expect(onCreatePlan).toHaveBeenCalledTimes(0)
  })

  test('Codex 511abe8 audit P2-1: scrubDecoysFromTextForSource scrubs multi-word invisible-split decoys, CJK-glued decoys, and hyphen-lookalike decoys while preserving scientific prose, accents, and VS16/ZWJ emoji verbatim', () => {
    const WARNING_EMOJI = '\u26A0\uFE0F' // ⚠️
    const ALEMBIC_EMOJI = '\u2697\uFE0F' // ⚗️
    const SCIENTIST_EMOJI = '\u{1F468}\u200D\u{1F52C}' // 👨‍🔬

    const source: MethodExtractionSource = {
      sourceWorkflowCode: 'WF-511-P2-1',
      sourceWorkflowVersion: 1,
      currentMethodVersion: 1,
      title: '多词脱敏验证模板',
      steps: [
        {
          stepId: 's1',
          action: '执行标准步骤',
          optional: false,
          dependsOnIds: [],
          inputs: ['标准试剂'],
          outputs: ['产物'],
          fields: [],
          sampleCodes: ['L-18'],
          retryOfStepId: 'A\u034F',
        },
        {
          stepId: 's2',
          action: '复核指标',
          optional: false,
          dependsOnIds: ['s1'],
          inputs: ['产物'],
          outputs: ['结论'],
          fields: [],
          retryOfStepId: '2\uFE0F',
        },
      ],
      historicalStripped: {
        ...makeEmptyHistorical(),
        sampleCodes: ['L-18'],
        personalIdentifiers: ['Alice Chen', '张 三'],
        discussionComments: ['Run 1 failed'],
        reworkLinks: ['ｓ１'],
      },
      privateDecoys: [],
    }

    // Multi-word invisible-split decoys scrubbed cleanly (inline & parenthetical)
    const multiWordInline = scrubDecoysFromTextForSource(
      `${WARNING_EMOJI} 准备处理组 Alice\u034F Chen 与 张\u2063 三 记录 Run\uFE0F 1 failed 恒温`,
      source,
      '通用操作步骤',
    )
    expect(multiWordInline).not.toContain('Alice')
    expect(multiWordInline).not.toContain('Chen')
    expect(multiWordInline).not.toContain('张')
    expect(multiWordInline).not.toContain('三')
    expect(multiWordInline).not.toContain('Run')
    expect(multiWordInline).not.toContain('failed')
    expect(multiWordInline).toContain(WARNING_EMOJI)
    expect(
      scanCandidateOutputsForDecoys({
        source,
        draftTitle: source.title,
        includedStepIds: ['s1', 's2'],
        draftActionsByStepId: { s1: multiWordInline, s2: '复核指标' },
        optedInProposedKeys: new Set(),
      }),
    ).toHaveLength(0)

    const multiWordParen = scrubDecoysFromTextForSource(
      `${ALEMBIC_EMOJI} 准备处理组（参考 Alice\u034F Chen，张\u2063 三，Run\uFE0F 1 failed）`,
      source,
      '通用操作步骤',
    )
    expect(multiWordParen).toBe(`${ALEMBIC_EMOJI} 准备处理组`)

    // CJK-glued invisible-split decoy & hyphen-lookalike decoy preserve adjacent ⚠️ verbatim
    expect(
      scrubDecoysFromTextForSource(`${WARNING_EMOJI}参考L-\u034F18恒温`, source, '通用操作步骤'),
    ).toBe(`${WARNING_EMOJI}参考 恒温`)

    expect(
      scrubDecoysFromTextForSource(`${WARNING_EMOJI}参考L\u201018与L\u221218恒温`, source, '通用操作步骤'),
    ).toBe(`${WARNING_EMOJI}参考 与 恒温`)

    // Fullwidth reworkLinks ('ｓ１') -> ASCII 's1' also scrubs cleanly
    expect(
      scrubDecoysFromTextForSource('准备基准液（参考 s1）', source, '通用操作步骤'),
    ).toBe('准备基准液')

    // Normal scientific prose, accents, and VS16/ZWJ emoji pass through 100% verbatim with 0 hits
    const cleanScientific =
      `${WARNING_EMOJI} ${ALEMBIC_EMOJI} ${SCIENTIST_EMOJI} 25.0 °C，pH 7.0，10 mA/cm²，10 mA/cm⁻²，85%，20–25 °C，−1.40 V，Ångström 2.5 Å，café / e\u0301`
    expect(scrubDecoysFromTextForSource(cleanScientific, source, '通用操作步骤')).toBe(
      cleanScientific,
    )
    expect(
      scanCandidateOutputsForDecoys({
        source,
        draftTitle: source.title,
        includedStepIds: ['s1', 's2'],
        draftActionsByStepId: { s1: cleanScientific, s2: '复核指标' },
        optedInProposedKeys: new Set(),
      }),
    ).toHaveLength(0)
  })
})
