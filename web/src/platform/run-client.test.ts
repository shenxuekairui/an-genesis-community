import { expect, test, vi } from 'vitest'
import type { AnalysisCommand, AnalysisEvent } from '../../../contracts/analyses.ts'
import type { MeasurementCommand } from '../../../contracts/measurements.ts'
import { runClient } from './run-client.ts'

const uuid = () => crypto.randomUUID()
const signal = new AbortController().signal
const run = { recordId: uuid(), revisionId: uuid(), version: 4, runId: uuid() }
const sample = { sampleId: uuid(), version: 2 }
const command = { role: 'input' as const, run, sample }
const use = { ...command, eventId: uuid() }
const state = { ...sample, consumed: false, eventId: uuid(), label: '合成样品', state: '在库' }
const measure: MeasurementCommand = {
  record: run, label: '合成测量', sample: { ...sample, useEventId: use.eventId },
  assets: [{ role: 'original', sourceId: uuid(), version: 1 }],
  readings: [{ status: 'quantified', label: '质量', raw: '0.00', unit: 'mg' }],
}
const measurement = { ...measure, measurementId: uuid() }
const create = {
  action: 'revise', baseSequence: 0, label: '合成分析', body: '首次分析', readings: [],
  inputs: { runs: [run], measurementIds: [measurement.measurementId] },
} satisfies AnalysisCommand
const analysisId = uuid()
const select = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: '采用初版' } satisfies AnalysisCommand
const revise = { ...create, analysisId, baseSequence: 2, body: '修订说明' } satisfies AnalysisCommand
const first: AnalysisEvent = { ...create, analysisId, sequence: 1, version: 1 }
const second: AnalysisEvent = { ...select, sequence: 2 }
const third: AnalysisEvent = { ...revise, sequence: 3, version: 2 }
const summary = { analysisId, sequence: 3, latestVersion: 2, selectedVersion: 1 }

function setup() {
  const transport = vi.fn<Parameters<typeof runClient>[0]>()
  const guard = vi.fn<() => void>()
  const owner = new AbortController()
  const client = runClient(transport, guard, owner.signal, code => new Error(code))
  return { transport, guard, owner, client }
}

test('posts immutable command snapshots with caller operation IDs and reads record-scoped lists', async () => {
  const { client, transport } = setup()
  const key = uuid()
  const draft = structuredClone(measure)
  transport.mockResolvedValueOnce(use).mockResolvedValueOnce(measurement)
    .mockResolvedValueOnce({ items: [{ use, state }], next: null })
    .mockResolvedValueOnce({ items: [measurement], next: null })
    .mockResolvedValueOnce({ items: [summary], next: null })
  expect(await client.use(command, key, signal)).toEqual(use)
  const nextKey = uuid()
  const saving = client.measure(draft, nextKey, signal)
  draft.readings.length = 0
  expect(await saving).toEqual(measurement)
  expect((await client.uses(run.recordId, null, signal)).items).toEqual([{ use, state }])
  expect((await client.measurements(run.recordId, null, signal)).items).toEqual([measurement])
  expect((await client.analyses(run.recordId, null, signal)).items).toEqual([summary])
  expect(transport.mock.calls.map(([path, options, status]) => [path, options.method, status])).toEqual([
    ['/run-samples', 'POST', 201], ['/measurements', 'POST', 201],
    ['/records/' + run.recordId + '/samples', 'GET', 200],
    ['/records/' + run.recordId + '/measurements', 'GET', 200],
    ['/records/' + run.recordId + '/analyses', 'GET', 200],
  ])
  expect(transport.mock.calls[0]![1]).toMatchObject({ operationId: key, body: command })
  expect(transport.mock.calls[1]![1]).toMatchObject({ operationId: nextKey, body: measure })
})

test('rejects mismatched pins, invalid measurement rows and stale or foreign cursors', async () => {
  const { client, transport } = setup()
  const cursor = use.eventId
  for (const bad of [{ use, state: { ...state, version: 1 } }, { use, state: { ...state, consumed: true } },
    { use: { ...use, run: { ...run, recordId: uuid() } }, state }]) {
    transport.mockResolvedValueOnce({ items: [bad], next: cursor })
    await expect(client.uses(run.recordId, null, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  for (const bad of [{ ...measurement, record: { ...run, recordId: uuid() } },
    { ...measurement, readings: [], assets: [] }]) {
    transport.mockResolvedValueOnce({ items: [bad], next: null })
    await expect(client.measurements(run.recordId, null, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  transport.mockResolvedValueOnce({ items: [{ use, state }], next: uuid() })
  await expect(client.uses(run.recordId, null, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.uses(run.recordId, cursor, signal)).rejects.toThrow('INVALID_INPUT')
  transport.mockResolvedValueOnce({ items: [{ use, state }], next: cursor })
  await client.uses(run.recordId, null, signal)
  const before = transport.mock.calls.length
  await expect(client.uses(uuid(), cursor, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.measurements(run.recordId, cursor, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(setup().client.uses(run.recordId, cursor, signal)).rejects.toThrow('INVALID_INPUT')
  expect(transport.mock.calls).toHaveLength(before)
  transport.mockResolvedValueOnce({ items: [{ use, state }], next: null })
  await expect(client.uses(run.recordId, cursor, signal)).rejects.toThrow('INVALID_RESPONSE')
  transport.mockResolvedValueOnce({ items: [], next: null })
  await expect(client.uses(run.recordId, cursor, signal)).resolves.toEqual({ items: [], next: null })
  expect(transport.mock.lastCall?.[0]).toBe('/records/' + run.recordId + '/samples?after=' + cursor)
})

test('writes revise, select and revise with distinct event sequence and content version', async () => {
  const { client, transport } = setup()
  for (const [body, event] of [[create, first], [select, second], [revise, third]] as const) {
    const operationId = uuid()
    transport.mockResolvedValueOnce(event)
    expect(await client.analyse(body, operationId, signal)).toEqual(event)
    expect(transport).toHaveBeenLastCalledWith('/analysis-events',
      expect.objectContaining({ operationId, method: 'POST', body }), 201)
  }
  transport.mockResolvedValueOnce({ ...third, version: 3 })
  await expect(client.analyse(revise, uuid(), signal)).rejects.toThrow('INVALID_RESPONSE')
  transport.mockResolvedValueOnce({ items: [{ ...summary, selectedVersion: 2 }], next: null })
  await expect(client.analyses(run.recordId, null, signal)).rejects.toThrow('INVALID_RESPONSE')
  transport.mockResolvedValueOnce({ items: [summary], next: null })
  expect((await client.analyses(run.recordId, null, signal)).items).toEqual([summary])
})

test('rejects invalid commands before dispatch and does not accept substituted receipts', async () => {
  const { client, transport } = setup()
  await expect(client.use(command, 'bad', signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.measure({ ...measure, assets: [], readings: [] }, uuid(), signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.analyse({ ...select, version: 2 }, uuid(), signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.uses('../records', null, signal)).rejects.toThrow('INVALID_INPUT')
  expect(transport).not.toHaveBeenCalled()
  transport.mockResolvedValueOnce({ ...use, role: 'output' }).mockResolvedValueOnce({ ...measurement, assets: [] })
  await expect(client.use(command, uuid(), signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.measure(measure, uuid(), signal)).rejects.toThrow('INVALID_RESPONSE')
  for (const bad of [{ ...third, body: '换文' }, { ...third, analysisId: uuid() },
    { ...third, sequence: 4 }, { ...third, version: 1 }]) {
    transport.mockResolvedValueOnce(bad)
    await expect(client.analyse(revise, uuid(), signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  transport.mockResolvedValueOnce({ ...second, reason: '替换理由' })
  await expect(client.analyse(select, uuid(), signal)).rejects.toThrow('INVALID_RESPONSE')
})

test('history validates contiguous pages, stable inputs, selection and summary across page boundaries', async () => {
  const { client, transport } = setup()
  const start = { ...summary, items: [first, second], next: 2 }
  const end = { ...summary, items: [third], next: null }
  transport.mockResolvedValueOnce(structuredClone(start))
  const page = await client.history(analysisId, null, signal)
  expect(transport.mock.calls[0]?.[0]).toBe('/analyses/' + analysisId)
  const row = page.items[0]!
  if (row.action === 'revise') row.inputs.measurementIds.length = 0
  await expect(client.history(uuid(), 2, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(client.history(analysisId, 1, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(setup().client.history(analysisId, 2, signal)).rejects.toThrow('INVALID_INPUT')
  expect(transport).toHaveBeenCalledTimes(1)
  for (const bad of [{ ...end, analysisId: uuid() }, { ...end, items: [second] },
    { ...end, selectedVersion: 2 }, { ...end, next: 3 }, { ...end, items: [{ ...third, version: 3 }] },
    { ...end, items: [{ ...third, inputs: { runs: [run], measurementIds: [] } }] }]) {
    transport.mockResolvedValueOnce(bad)
    await expect(client.history(analysisId, 2, signal)).rejects.toThrow('INVALID_RESPONSE')
  }
  transport.mockResolvedValueOnce(end)
  expect(await client.history(analysisId, page.next, signal)).toEqual(end)
  expect(transport.mock.lastCall?.[0]).toBe('/analyses/' + analysisId + '?after=2')
  transport.mockResolvedValueOnce({ items: [{ ...summary, selectedVersion: null }], next: null })
  await expect(client.analyses(run.recordId, null, signal)).rejects.toThrow('INVALID_RESPONSE')
})

test('aborted reads and late writes cannot cross session boundaries even if transport ignores cancellation', async () => {
  const { client, transport, guard, owner } = setup()
  const request = new AbortController()
  transport.mockResolvedValueOnce({ items: [], next: null }).mockResolvedValueOnce(measurement).mockResolvedValueOnce(use)
  const read = client.uses(run.recordId, null, request.signal)
  request.abort()
  await expect(read).rejects.toMatchObject({ name: 'AbortError' })
  expect(transport.mock.calls[0]![1].signal.aborted).toBe(true)
  const write = client.measure(measure, uuid(), signal)
  guard.mockImplementationOnce(() => { throw new Error('STALE_SESSION') })
  await expect(write).rejects.toThrow('STALE_SESSION')
  const pending = client.use(command, uuid(), signal)
  owner.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.analyses(run.recordId, null, signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(transport).toHaveBeenCalledTimes(3)
})
