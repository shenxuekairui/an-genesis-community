// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { HandoffPreview } from '../../../contracts/handoff-export.ts'
import { HandoffReview } from './HandoffReview.tsx'

afterEach(cleanup)

const generate = '确认生成交接包'
const consent = '我确认在缺少 1 件原件的情况下生成交接包'
const first = '附带 原件 1 · 原版 S-02 · 第 1 版 · 包内 S-01'
const newer = '附带 原件 1 · 原版 S-02 · 第 2 版 · 包内 S-01'
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const checkbox = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement
const file = { code: 'S-01', selectionCode: 'S-02', slot: 1, name: '原件 1', bytes: 23 }
const external = { code: 'S-02', selectionCode: 'S-04', version: 3, status: 'external' } as const

function fixture(included = false): HandoffPreview {
  return {
    snapshotId: crypto.randomUUID(), generatedAt: '2026-12-02T14:00:00.000Z',
    preview: {
      token: (included ? 'b' : 'a').repeat(64),
      workflow: { code: 'WF-03', version: 4, asOf: '2026-12-01T01:23:45.123456Z' },
      stepOrders: [1, 3],
      items: [
        { ...file, version: 1, status: 'unselected' },
        { ...file, version: 2, status: included ? 'included' : 'unselected' },
        { ...file, version: 2, slot: 2, name: '原件 2', status: 'missing' },
        external,
      ],
      totals: {
        included: included ? 1 : 0, includedBytes: included ? 23 : 0, unselected: included ? 1 : 2,
        unselectedBytes: included ? 23 : 46, missing: 1, missingBytes: 23, external: 1,
      },
    },
    counts: { records: 4, steps: 2, distinctRuns: 1, events: 2, sources: 3, measurements: 1, analysisVersions: 2, discussions: 1 },
    external: 1, missing: 1, privateWarnings: ['包内包含讨论记录 R-04，请核对参与者和内容。'],
    methodVersion: 6, bytes: included ? 5003 : 4823, byteScope: 'content',
  }
}

function setup(review = fixture(), disabled = false) {
  const props = { review, disabled, reselect: vi.fn(), confirm: vi.fn(), cancel: vi.fn() }
  const page = render(<HandoffReview {...props} />)
  return { ...props, update: (next: HandoffPreview) => page.rerender(<HandoffReview {...props} review={next} />) }
}

const documents = {
  'README.md': '# 交接说明\n',
  'run.md': '### 步骤 1 · 维持原值\n\n' + '测'.repeat(10_000),
  'template.md': '# 空白方法模板\n',
  'sources.md': 'S-02 第 1 版 · 摘录　−1.50 V\n<a href="https://example.invalid">原话</a>\n',
  'runs.csv': '"记录","判断"\r\n"R-01","维持原值"\r\n',
}
const originalText = { name: '预览包内原文' }
function summary(name: keyof typeof documents) {
  return within(screen.getByRole('region', originalText)).getByText(name).closest('summary')!
}

test('未分享结构化字段时仍可逐件核对原文，折叠时不挂载大文本，展开时不解析标签和链接', async () => {
  const { confirm, reselect, cancel } = setup({ ...fixture(), documents })
  const panel = screen.getByRole('region', originalText)
  expect(screen.queryByRole('region', { name: '包内字段与量值' })).toBeNull()
  expect(screen.getByText(/记录正文或来源摘录仍可能含有数值/).textContent).toContain('判断或原始量值')
  expect(panel.querySelectorAll('summary')).toHaveLength(5)
  expect(panel.querySelector('pre')).toBeNull()
  expect(document.body.textContent).not.toContain('−1.50 V')
  expect(document.body.textContent).not.toContain(documents['run.md'])
  for (const name of Object.keys(documents) as Array<keyof typeof documents>) {
    const control = summary(name)
    fireEvent.click(control)
    const text = await within(panel).findByRole('group', { name: name + ' 原文' })
    expect(text.textContent).toBe(documents[name])
    expect(text.tabIndex).toBe(0)
    expect(panel.querySelectorAll('pre')).toHaveLength(1)
    expect(text.childElementCount).toBe(0)
    fireEvent.click(control)
    await waitFor(() => expect(panel.querySelector('pre')).toBeNull())
  }
  expect(button(generate).disabled).toBe(true)
  expect(confirm).not.toHaveBeenCalled()
  expect(reselect).not.toHaveBeenCalled()
  fireEvent.click(button('返回修改范围'))
  expect(cancel).toHaveBeenCalledOnce()
})

test('同一快照的预览令牌变化会收起原文，改选原件后立即撤下旧内容', async () => {
  const review = { ...fixture(), documents }
  const { update } = setup(review)
  fireEvent.click(summary('sources.md'))
  await screen.findByText(/−1\.50 V/)
  fireEvent.click(checkbox(consent))
  update({ ...review, preview: { ...review.preview, token: 'f'.repeat(64) },
    documents: { ...documents, 'sources.md': 'S-01 第 2 版 · 新摘录' } })
  expect(summary('sources.md').closest('details')!.open).toBe(false)
  expect(screen.queryByText(/−1\.50 V|新摘录/)).toBeNull()
  expect(checkbox(consent).checked).toBe(false)
  fireEvent.click(summary('sources.md'))
  await screen.findByText(/新摘录/)
  fireEvent.click(checkbox(newer))
  expect(screen.queryByRole('region', originalText)).toBeNull()
  expect(document.body.textContent).not.toContain('新摘录')
  expect(screen.queryByRole('button', { name: generate })).toBeNull()
  expect(button('重新预览').disabled).toBe(false)
})

test('脱敏预览只显示包内字段及获准量值，保留原值精度、参比、依据版次和位置', () => {
  const review = fixture()
  review.fields = [
    { record: 'R-01', version: 6, role: 'actual', status: 'confirmed', judgment: 'uphold', unit: 'V',
      sources: [{ code: 'S-01', version: 2, position: 1 }, { code: 'S-03', version: 5, position: 3 }],
      quantity: { raw: '−1.400', reference: 'Ag/AgCl' } },
    { record: 'R-02', version: 3, role: 'result', status: 'disputed', detection: 'below_loq', sources: [] },
  ]
  const { update } = setup(review)
  const text = screen.getByRole('region', { name: '包内字段与量值' }).textContent!
  for (const expected of ['包内字段 2 项', '附带量值 1 项', 'R-01 · 第 6 版', '实测 · 已确认', '复核维持原值',
    'S-03 · 第 5 版 · 记录依据第 3 项', '量值 −1.400 V · 参比 Ag/AgCl', 'R-02 · 第 3 版',
    '结果 · 有争议 · 低于定量限', '未附带量值', '未附复核判断']) expect(text).toContain(expected)
  expect(text).not.toMatch(/原版|槽位|S-02/)
  expect(screen.getByText(/正文或来源摘录仍可能含有数值/)).toBeTruthy()
  update(fixture())
  expect(document.body.textContent).not.toContain('−1.400')
  expect(screen.queryByRole('region', { name: '包内字段与量值' })).toBeNull()
})

test('shows cropped counts and material names, never grants missing files or external locations', () => {
  const { confirm, review } = setup()
  const text = screen.getByRole('region', { name: '交接包预览' }).textContent!
  expect(text).toContain('本次预览未提供包内原文')
  expect(screen.queryByRole('region', originalText)).toBeNull()
  for (const expected of [
    'WF-03 第 4 版', review.preview.workflow.asOf, '保留原版第 1、3 步', '步骤2', '记录4', '独立运行1', '讨论1',
    '事件2', '来源3', '测量1', '分析版本2', '空白方法模板 · 第 6 版', '内容共 4823 字节，不含清单和 ZIP 封装',
    'README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv', 'workflow.json', 'manifest.json',
    '原件缺失，无法附带', '仅位置引用，未附外部文件', review.privateWarnings[0]!,
  ]) expect(text).toContain(expected)
  for (const hidden of ['files/', review.preview.token, review.snapshotId]) expect(text).not.toContain(hidden)
  expect(screen.getAllByRole('checkbox')).toHaveLength(3)
  expect(checkbox(first).checked || checkbox(newer).checked || checkbox(consent).checked).toBe(false)
  expect(button(generate).disabled).toBe(true)
  fireEvent.click(button(generate))
  expect(confirm).not.toHaveBeenCalled()
  fireEvent.click(checkbox(consent))
  fireEvent.click(button(generate))
  expect(confirm.mock.calls).toEqual([[true]])
})

test('changed choices require a fresh preview and send only full-version code, version and slot', () => {
  const { update, reselect, confirm } = setup()
  fireEvent.click(checkbox(consent))
  fireEvent.click(checkbox(newer))
  expect(screen.queryByRole('button', { name: generate })).toBeNull()
  expect(screen.queryByRole('checkbox', { name: consent })).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('当前选中 1 件')
  expect(reselect).not.toHaveBeenCalled()
  fireEvent.click(button('重新预览'))
  expect(reselect.mock.calls).toEqual([[[{ selectionCode: 'S-02', version: 2, slot: 1 }]]])
  expect(confirm).not.toHaveBeenCalled()
  update(fixture(true))
  expect(screen.getByText('files/')).toBeTruthy()
  expect(checkbox(newer).checked).toBe(true)
  expect(checkbox(first).checked).toBe(false)
  expect(checkbox(consent).checked).toBe(false)
  expect(button(generate).disabled).toBe(true)
  fireEvent.click(checkbox(newer))
  fireEvent.click(button('重新预览'))
  expect(reselect.mock.calls[1]).toEqual([[]])
})

test('a replacement preview clears draft and consent, including when the server returned the same item list', () => {
  const { update, reselect } = setup()
  fireEvent.click(checkbox(first))
  fireEvent.click(checkbox(first))
  expect(screen.queryByRole('button', { name: generate })).toBeNull()
  fireEvent.click(checkbox(newer))
  update(fixture())
  expect(checkbox(newer).checked).toBe(false)
  fireEvent.click(checkbox(consent))
  expect(button(generate).disabled).toBe(false)
  update(fixture())
  expect(button(generate).disabled).toBe(true)
  fireEvent.click(checkbox(consent))
  fireEvent.click(button('补取后重新预览'))
  expect(reselect.mock.calls).toEqual([[[]]])
  expect(checkbox(consent).checked).toBe(false)
})

test('an external-only handoff needs no missing-file waiver and can return to scope', () => {
  const review = fixture()
  review.preview.items = [external]
  review.preview.totals = { included: 0, includedBytes: 0, missing: 0, missingBytes: 0, unselected: 0, unselectedBytes: 0, external: 1 }
  review.missing = 0
  review.counts.sources = 1
  review.methodVersion = null
  const { cancel, confirm } = setup(review)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByText(/未提供方法模板的说明/)).toBeTruthy()
  fireEvent.click(button(generate))
  expect(confirm.mock.calls).toEqual([[false]])
  fireEvent.click(button('返回修改范围'))
  expect(cancel).toHaveBeenCalledOnce()
})

test('disabled review cannot change, retry, confirm or cancel', () => {
  const { confirm, reselect, cancel } = setup(fixture(), true)
  for (const input of screen.getAllByRole('checkbox')) expect((input as HTMLInputElement).disabled).toBe(true)
  for (const action of screen.getAllByRole('button')) {
    expect((action as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(action)
  }
  for (const fn of [confirm, reselect, cancel]) expect(fn).not.toHaveBeenCalled()
})
