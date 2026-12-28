import { expect, test, vi } from 'vitest'
import type {
  FieldGrant, HandoffBuildRequest, HandoffChoices, HandoffFieldChoice, HandoffPreview, HandoffPreviewRequest, HandoffResult,
} from '../../../contracts/handoff-export.ts'
import type { HandoffField } from '../../../contracts/handoff-input.ts'
import { handoffRequests } from './handoff-requests.ts'
import { SessionRequestError } from './request-error.ts'

const signal = new AbortController().signal
const target = { workflowId: crypto.randomUUID(), version: 4 }
const selected = [{ selectionCode: 'S-02', version: 2, slot: 1 }]
const request = { selection: target, selected }
const operation = crypto.randomUUID()
const menu: HandoffChoices = {
  workflow: { code: 'WF-12', version: 4, asOf: '2026-12-28T10:00:00.123456Z' }, methodVersion: 3,
  steps: [
    { order: 1, state: 'done', records: ['R-01'] }, { order: 2, state: 'done', records: ['R-02'] },
    { order: 3, state: 'running', records: ['R-01', 'R-02'] },
  ],
  discussions: ['R-01'],
  records: [
    { code: 'R-01', kind: 'discussion', version: 1, sources: [{ code: 'S-01', version: 1 }], events: [] },
    { code: 'R-02', kind: 'experiment', version: 2, sources: [{ code: 'S-02', version: 2 }],
      events: [{ order: 1, kind: 'return', sources: [{ code: 'S-03', version: 1 }] }] },
  ],
  sources: [
    { code: 'S-01', version: 1, kind: 'text', files: 0 },
    { code: 'S-02', version: 2, kind: 'managed', files: 2 },
    { code: 'S-03', version: 1, kind: 'external', files: 0 },
  ],
}
const review: HandoffPreview = {
  snapshotId: crypto.randomUUID(), generatedAt: '2026-12-28T11:00:00.000Z', methodVersion: null,
  preview: {
    workflow: menu.workflow, stepOrders: [2, 3], token: 'b'.repeat(64),
    items: [
      { ...selected[0]!, code: 'S-01', status: 'included', name: '原件 1', bytes: 3 },
      { ...selected[0]!, code: 'S-01', status: 'missing', slot: 2, name: '原件 2', bytes: 2 },
      { code: 'S-02', selectionCode: 'S-03', version: 1, status: 'external' },
    ],
    totals: { included: 1, includedBytes: 3, unselected: 0, unselectedBytes: 0, missing: 1, missingBytes: 2, external: 1 },
  },
  counts: { steps: 2, records: 1, distinctRuns: 1, discussions: 0, events: 1, sources: 2, measurements: 2, analysisVersions: 3 },
  missing: 1, external: 1, privateWarnings: ['核对原件和缺件'], bytes: 2051, byteScope: 'content',
}
const receipt: HandoffResult = {
  snapshotId: review.snapshotId, generatedAt: review.generatedAt, missing: 1, bytes: 4210, sha256: 'd'.repeat(64),
}
const invalid = { code: 'INVALID_INPUT', written: false }
const unexpected = { code: 'INVALID_RESPONSE' }

function setup(...responses: unknown[]) {
  const guard = vi.fn<() => void>()
  const header: { operation: string | null } = { operation }
  const send = vi.fn<Parameters<typeof handoffRequests>[0]>(async (_, _options, transfer) => {
    transfer.handoffOperation?.(header.operation)
    if (!responses.length) throw new Error('unexpected request')
    const data = await responses.shift()
    if (data instanceof Error) throw data
    return structuredClone(data)
  })
  return { client: handoffRequests(send, guard), send, guard, header }
}

test('原文只随主动预览返回，确认时不回传正文或预览开关', async () => {
  const docs = { 'README.md': '说明', 'run.md': '正文', 'sources.md': '摘录', 'runs.csv': '运行', 'template.md': '模板' }
  const full = { ...review, documents: docs }
  const ask = { ...request, includeDocuments: true as const }
  const { client, send } = setup(menu, full, review, { ...full, documents: { ...docs, 'sources.md': '' } }, full, receipt)
  await expect(client.preview(request, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview(ask, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview(ask, signal)).rejects.toMatchObject(unexpected)
  const result = await client.preview(ask, signal)
  expect(result.documents).toStrictEqual(docs)
  expect(Object.isFrozen(result.documents)).toBe(true)
  await client.prepare(result, true).save(signal)
  expect(send.mock.calls.at(-1)![1].body).toStrictEqual({
    ...request, preview: review.preview.token, confirmed: true, allowMissing: true,
  })
})

test('撤下预览或达到本地时限后不能首次生成，已派发的未决请求仍用原键原体核对', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    const expired = { code: 'STALE_PREVIEW', status: 409, written: false }
    const { client, send } = setup(menu, review, review, review, new SessionRequestError('TIMEOUT'), receipt)
    const removed = await client.preview(request, signal)
    const unsent = client.prepare(removed, true)
    client.discard(removed)
    expect(() => client.prepare(removed, true)).toThrow('INVALID_INPUT')
    await expect(unsent.save(signal)).rejects.toMatchObject(expired)
    const timed = await client.preview(request, signal)
    const delayed = client.prepare(timed, true)
    const shown = await client.preview(request, signal)
    const pending = client.prepare(shown, true)
    await expect(pending.save(signal)).rejects.toMatchObject({ code: 'TIMEOUT' })
    client.discard(shown)
    now.mockReturnValue(1000 + 15 * 60 * 1000)
    expect(() => client.prepare(timed, true)).toThrow('STALE_PREVIEW')
    await expect(delayed.save(signal)).rejects.toMatchObject(expired)
    await expect(pending.save(signal)).resolves.toStrictEqual(receipt)
    const writes = send.mock.calls.filter(([path]) => path === '/handoffs')
    expect(writes).toHaveLength(2)
    expect(writes[0]![1].operationId).toBe(operation)
    expect(writes[1]![1]).toStrictEqual(writes[0]![1])
  } finally {
    now.mockRestore()
  }
})

function withFields() {
  const choices = structuredClone(menu), shown = structuredClone(review)
  const excluded = { code: 'S-02', version: 1 }
  const text = { code: 'S-03', version: 3 }
  choices.records[1]!.sources = [excluded, { code: 'S-02', version: 2 }, text]
  choices.records[1]!.events[0]!.sources[0]!.code = 'S-04'
  choices.sources = [choices.sources[0]!, { ...excluded, kind: 'managed', files: 1 }, choices.sources[1]!,
    { ...text, kind: 'text', files: 0 }, { code: 'S-04', version: 1, kind: 'external', files: 0 }]
  const option: HandoffFieldChoice = {
    record: 'R-02', version: 2, slot: 3, canShareQuantity: true, role: 'actual', status: 'confirmed',
    judgment: 'uphold', unit: 'V', sources: [{ code: 'S-02', version: 2, position: 2 }, { ...text, position: 3 }],
  }
  const undone: HandoffFieldChoice = {
    ...option, slot: 5, canShareQuantity: false, status: 'disputed', judgment: 'undo-uphold', sources: [option.sources[1]!],
  }
  choices.fields = [option, undone]
  const grant: FieldGrant = { record: 'R-02', version: 2, slot: 3, quantity: true }
  const second = { ...grant, slot: 5, quantity: false }
  const selection = { ...target, excludeSources: [excluded], fields: [grant, second] }
  const primary: HandoffField = {
    record: 'R-01', version: 2, role: 'actual', status: 'confirmed', unit: 'V', judgment: 'uphold',
    quantity: { raw: '−1.400', reference: 'Ag/AgCl' },
    sources: [{ code: 'S-01', version: 2, position: 1 }, { code: 'S-02', version: 3, position: 2 }],
  }
  const reduced: HandoffField = {
    record: 'R-01', version: 2, role: 'actual', status: 'disputed', unit: 'V', sources: [primary.sources[1]!],
  }
  shown.counts.sources = 3
  shown.preview.items[2] = { code: 'S-03', selectionCode: 'S-04', version: 1, status: 'external' }
  shown.fields = [primary, reduced]
  return { choices, option, undone, grant, second, selection, shown, primary, reduced }
}

test('字段按原版槽位授权，裁剪后重排记录号、来源号和定位，允许收窄复核判断', async () => {
  const { choices, selection, shown } = withFields()
  const original = structuredClone(selection)
  const { client, send } = setup(choices, shown, receipt)
  const pending = client.preview({ selection, selected }, signal)
  selection.fields[0]!.quantity = false
  const result = await pending
  expect(result).toStrictEqual(shown)
  expect(Object.isFrozen(result.fields![0]!.quantity)).toBe(true)
  expect(result.fields![1]).not.toHaveProperty('judgment')
  await client.prepare(result, true).save(signal)
  expect(send.mock.calls[1]![1].body).toStrictEqual({ selection: original, selected })
  expect(send.mock.calls[2]![1].body).toStrictEqual({
    selection: original, selected, preview: shown.preview.token, confirmed: true, allowMissing: true,
  })
})

test('菜单拒绝跨记录版本、错位依据、同槽多项、撤销后授权量值及提前泄露原值', async () => {
  const { choices, option, undone, primary } = withFields()
  const bad = [
    [option, option], [{ ...option, version: 3 }], [{ ...option, quantity: primary.quantity }],
    [{ ...option, sources: [{ ...option.sources[0]!, position: 1 }, option.sources[1]] }],
    [{ ...option, sources: [option.sources[0]] }], [{ ...undone, canShareQuantity: true }],
    [{ ...undone, status: 'confirmed' }], [{ ...undone, sources: [{ code: 'S-04', version: 1, position: 1 }] }],
  ]
  const { client } = setup(...bad.map(fields => ({ ...choices, fields })))
  for (const _ of bad) await expect(client.choices(target, signal)).rejects.toMatchObject(unexpected)
})

test('不能向旧菜单、已剔除记录或来源、重复槽位、无权量值及其他版提交字段', async () => {
  const { choices, selection, grant, second } = withFields()
  const { client, send } = setup(choices)
  await client.choices(target, signal)
  for (const change of [
    { fields: [{ ...grant, version: 3 }] }, { fields: [{ ...grant, slot: 1 }] },
    { fields: [grant, { ...grant, quantity: false }] }, { fields: [{ ...second, quantity: true }] },
    { steps: [1], excludeRefs: [] }, { excludeSources: [{ code: 'S-03', version: 3 }] },
  ]) await expect(client.preview({ selection: { ...selection, ...change } }, signal)).rejects.toMatchObject(invalid)
  expect(send).toHaveBeenCalledOnce()
  const legacy = setup(menu)
  await expect(legacy.client.preview({ selection: { ...target, fields: [grant] } }, signal)).rejects.toMatchObject(invalid)
  expect(legacy.send).toHaveBeenCalledOnce()
})

test('预览不得更换依据、判断或量值授权，也不得静默漏掉勾选内容', async () => {
  const { choices, selection, shown, primary, reduced } = withFields()
  const bad = [
    [primary], [reduced, primary], [primary, { ...reduced, judgment: 'dispute' }],
    ...[
      { version: 1 }, { record: 'R-02' }, { unit: 'mV' }, { role: 'result' }, { detection: 'failed' },
      { quantity: { raw: '私密正文' } }, { quantity: { raw: '1', reference: '私密参比' } },
      { judgment: 'undo-dispute' }, { sources: primary.sources.toReversed() },
      ...[{ code: 'S-03' }, { version: 2 }, { position: 3 }].map(edit =>
        ({ sources: [primary.sources[0], { ...primary.sources[1]!, ...edit }] })),
    ].map(edit => [{ ...primary, ...edit }, reduced]),
  ]
  const hidden = { ...primary }
  delete hidden.quantity
  const noValue = { ...shown, fields: [hidden, reduced] }
  const { client } = setup(choices, ...bad.map(fields => ({ ...shown, fields })), noValue, shown, shown, noValue)
  for (const _ of bad) await expect(client.preview({ selection, selected }, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview({ selection, selected }, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview({ selection: { ...target, excludeSources: selection.excludeSources }, selected }, signal))
    .rejects.toMatchObject(unexpected)
  selection.fields[0]!.quantity = false
  await expect(client.preview({ selection, selected }, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview({ selection, selected }, signal)).resolves.toStrictEqual(noValue)
})

test('同版菜单保留全流程原件编码，裁剪后固定原选择、显式缺件确认和丢回执的操作号', async () => {
  const { client, send } = setup(menu, review, new SessionRequestError('NETWORK_INTERRUPTED'), receipt)
  const draft = structuredClone(request)
  const choices = await client.choices(target, signal)
  expect(Object.isFrozen(choices.records[0])).toBe(true)
  const pending = client.preview(draft, signal)
  draft.selection.version++
  draft.selected[0]!.slot = 2
  const shown = await pending
  expect(shown).toEqual(review)
  expect(Object.isFrozen(shown.preview.items[0])).toBe(true)
  expect(JSON.stringify(shown)).not.toContain(operation)
  expect(() => client.prepare(shown, false)).toThrow('INVALID_INPUT')
  expect(() => client.prepare(structuredClone(shown), true)).toThrow('INVALID_INPUT')
  expect(() => setup().client.prepare(shown, true)).toThrow('INVALID_INPUT')
  const attempt = client.prepare(shown, true)
  expect(send).toHaveBeenCalledTimes(2)
  await expect(attempt.save(signal)).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED' })
  const sent = send.mock.calls[2]![1].body as HandoffBuildRequest
  sent.selected.length = 0
  expect(client.prepare(shown, true)).toBe(attempt)
  expect(() => client.prepare(shown, false)).toThrow('INVALID_INPUT')
  const saved = await attempt.save(signal)
  expect(saved).toEqual(receipt)
  expect(await attempt.save(signal)).toBe(saved)
  expect(send.mock.calls.map(([path, , transfer]) => [path, transfer.status])).toEqual([
    ['/handoffs/choices', 200], ['/handoffs/preview', 200], ['/handoffs', 201], ['/handoffs', 201],
  ])
  expect(send.mock.calls[0]![1]).toEqual({ method: 'POST', body: target, signal })
  expect(send.mock.calls[1]![1]).toEqual({ method: 'POST', body: request, signal })
  expect(send.mock.calls[2]![1].operationId).toBe(operation)
  expect(send.mock.calls[3]![1]).toEqual({
    method: 'POST', signal, operationId: operation,
    body: { ...request, preview: review.preview.token, confirmed: true, allowMissing: true },
  })
})

test('只在明示时带讨论和指定版方法，未选原件以空列表提交，不宽泛允许缺件', async () => {
  const selection = { ...target, steps: [1], excludeRefs: [], methodVersion: 3 }
  const data: HandoffPreview = {
    ...review, methodVersion: 3, missing: 0, external: 0,
    counts: { records: 1, steps: 1, discussions: 1, events: 0, sources: 1, distinctRuns: 0, measurements: 0, analysisVersions: 0 },
    preview: { ...review.preview, stepOrders: [1], items: [],
      totals: { included: 0, includedBytes: 0, unselected: 0, unselectedBytes: 0, missing: 0, missingBytes: 0, external: 0 } },
  }
  const { client, send } = setup(menu, data, { ...receipt, missing: 0 })
  const shown = await client.preview({ selection }, signal)
  expect(() => client.prepare(shown, true)).toThrow('INVALID_INPUT')
  await client.prepare(shown, false).save(signal)
  expect(send.mock.calls[2]![1].body).toEqual({
    selection, selected: [], preview: data.preview.token, confirmed: true, allowMissing: false,
  })
})

test('跨版重复引用同一事件时允许服务端同步排除，未勾选的原件不能转为随包附带', async () => {
  const versions = structuredClone(menu)
  versions.records.push({ ...versions.records[1]!, version: 3, code: 'R-03' })
  versions.steps[2]!.records = ['R-03']
  const input = { selection: { ...target, excludeEvents: [{ record: 'R-02', order: 1 }] } }
  const cropped = structuredClone(review)
  cropped.counts = { ...review.counts, records: 2, events: 0, sources: 1 }
  cropped.external = 0
  cropped.preview.items.pop()
  cropped.preview.totals.external = 0
  const unselected = structuredClone(cropped)
  unselected.preview.items[0]!.status = 'unselected'
  unselected.preview.totals = { ...cropped.preview.totals, included: 0, includedBytes: 0,
    unselected: 1, unselectedBytes: 3 }
  const { client } = setup(versions, cropped, unselected)
  await expect(client.preview(input, signal)).rejects.toMatchObject(unexpected)
  await expect(client.preview(input, signal)).resolves.toEqual(unselected)
})

test('拒绝错版菜单、悬空记录或来源、讨论标记错位和无授权选项', async () => {
  const broken = [
    { ...menu, workflow: { ...menu.workflow, version: 5 } }, { ...menu, discussions: [] },
    { ...menu, records: menu.records.slice(1) }, { ...menu, sources: menu.sources.slice(1) },
    { ...menu, steps: menu.steps.toReversed() }, { ...menu, workflowId: target.workflowId },
  ]
  const { client, send } = setup(...broken, menu)
  await expect(client.choices({ ...target, version: 0 }, signal)).rejects.toMatchObject(invalid)
  for (const _ of broken) await expect(client.choices(target, signal)).rejects.toMatchObject(unexpected)
  await client.choices(target, signal)
  const bad: HandoffPreviewRequest[] = [
    { selection: { ...target, excludeRefs: ['R-02'] } }, { selection: { ...target, methodVersion: 4 } },
    { selection: { ...target, excludeEvents: [{ record: 'R-02', order: 2 }] } },
    { selection: { ...target, steps: [1] } }, { selection: { ...target, steps: [4] } },
    { selection: { ...target, excludeSources: [{ code: 'S-02', version: 2 }] }, selected },
    { selection: target, selected: [{ ...selected[0]!, slot: 3 }] },
    { selection: target, selected: [{ ...selected[0]!, selectionCode: 'S-01' }] },
  ]
  for (const input of bad) await expect(client.preview(input, signal)).rejects.toMatchObject(invalid)
  expect(send).toHaveBeenCalledTimes(broken.length + 1)
})

test('核对授权头、截止时点、默认私密、方法、附件槽及件数和字节', async () => {
  const changed = (edit: (value: HandoffPreview) => void) => {
    const data = structuredClone(review)
    edit(data)
    return data
  }
  const bad = [
    { ...review, seal: {} }, { ...review, generatedAt: '2026-02-30T00:00:00Z' }, { ...review, methodVersion: 3 },
    { ...review, missing: 0 }, { ...review, external: 0 }, { ...review, bytes: 3 },
    changed(r => { r.preview.workflow.code = 'WF-13' }), changed(r => { r.preview.workflow.asOf = r.generatedAt }),
    changed(r => { r.counts.discussions++ }), changed(r => { r.counts.distinctRuns++ }),
    changed(r => { r.counts.events++ }), changed(r => { r.counts.sources-- }),
    changed(r => { r.preview.stepOrders = [1, 2] }), changed(r => { r.preview.totals.includedBytes++ }),
    changed(r => { r.preview.items[0]!.selectionCode = 'S-01' }), changed(r => { r.preview.items[0]!.code = 'S-02' }),
    changed(r => { r.preview.items[0]!.version++ }), changed(r => { r.preview.items.pop() }),
    changed(r => { r.preview.items[0] = r.preview.items[1]! }), changed(r => { r.preview.items[0]!.status = 'unselected' }),
  ]
  const { client, header } = setup(menu, review, review, ...bad)
  for (const value of [null, 'bad']) {
    header.operation = value
    await expect(client.preview(request, signal)).rejects.toMatchObject(unexpected)
  }
  header.operation = operation
  for (const _ of bad) await expect(client.preview(request, signal)).rejects.toMatchObject(unexpected)
})

test('错版、缺件数不符、截断或不完整的回执只可原键重试，明确过期须重新预览', async () => {
  const bad = [
    { ...receipt, snapshotId: crypto.randomUUID() }, { ...receipt, generatedAt: menu.workflow.asOf },
    { ...receipt, missing: 0 }, { ...receipt, bytes: review.bytes }, { ...receipt, sha256: 'bad' },
    { ...receipt, bytes: 64 * 1024 * 1024 + 1 }, { ...receipt, download: '/other' },
  ]
  const { client, send, header } = setup(menu, review, ...bad, new SessionRequestError('STALE_PREVIEW', 409), review, receipt)
  const shown = await client.preview(request, signal)
  const attempt = client.prepare(shown, true)
  for (const _ of bad) await expect(attempt.save(signal)).rejects.toMatchObject(unexpected)
  const expired = { code: 'STALE_PREVIEW', status: 409, written: false }
  await expect(attempt.save(signal)).rejects.toMatchObject(expired)
  await expect(attempt.save(signal)).rejects.toMatchObject(expired)
  expect(() => client.prepare(shown, true)).toThrow('STALE_PREVIEW')
  expect(send).toHaveBeenCalledTimes(bad.length + 3)
  for (const [, options] of send.mock.calls.slice(2)) expect(options.operationId).toBe(operation)
  header.operation = crypto.randomUUID()
  const fresh = await client.preview(request, signal)
  expect(await client.prepare(fresh, true).save(signal)).toEqual(receipt)
  expect(send.mock.calls.at(-1)![1].operationId).toBe(header.operation)
})

test('同次确认不并发写，换号或取消后不交付迟到的结果', async () => {
  const { client, send, guard } = setup(menu, review, receipt)
  const shown = await client.preview(request, signal)
  const attempt = client.prepare(shown, true)
  await expect(attempt.save(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  const pending = attempt.save(signal)
  const again = attempt.save(signal)
  guard.mockImplementation(() => { throw new SessionRequestError('STALE_SESSION') })
  await expect(again).rejects.toMatchObject({ code: 'BUSY' })
  await expect(pending).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(attempt.save(signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(send).toHaveBeenCalledTimes(3)
})
