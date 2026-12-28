import assert from 'node:assert/strict'
import { isAnalysisEvent, type AnalysisCommand, type AnalysisHistory, type AnalysisPage } from '../../contracts/analyses.ts'
import { isMeasurement } from '../../contracts/measurements.ts'
import type { RecordDetail } from '../../contracts/records.ts'
import type { Send } from './cold-pair-port.ts'

async function measurementPin(send: Send, measurementId: string) {
  const measured = (await send('GET', '/measurements/' + measurementId, 200)).json<unknown>()
  assert(isMeasurement(measured))
  assert.equal(measured.measurementId, measurementId)
  assert.equal(measured.record.version, 1)
  return measured.record
}

function summary(analysisId: string) {
  return { analysisId, sequence: 3, latestVersion: 2, selectedVersion: 1 }
}

export async function seedAnalysis(send: Send, tag: 'A' | 'B', measurementId: string) {
  const record = await measurementPin(send, measurementId)
  const inputs = { measurementIds: [measurementId], runs: [] }
  const reading = (raw: string) => ({ label: '合成读数 ' + tag, status: 'quantified' as const, raw, unit: 'mV' })
  async function append(command: AnalysisCommand) {
    const event = (await send('POST', '/analysis-events', 201, command)).json<unknown>()
    assert(isAnalysisEvent(event))
    return event
  }
  const initial: AnalysisCommand = {
    action: 'revise', baseSequence: 0, inputs, label: tag + ' 初步分析', body: tag + ' 合成首次处理',
    readings: [reading(tag === 'A' ? '0.00' : '1.20')],
  }
  const first = await append(initial)
  const { analysisId } = first
  assert.deepEqual(first, { ...initial, analysisId, version: 1, sequence: 1 })
  const choice: AnalysisCommand = {
    action: 'select', analysisId, baseSequence: 1, version: 1, reason: tag + ' 核对后选用第一版',
  }
  const selected = await append(choice)
  assert.deepEqual(selected, { ...choice, sequence: 2 })
  const revision: AnalysisCommand = {
    action: 'revise', baseSequence: 2, analysisId, inputs, label: tag + ' 二次分析', body: tag + ' 合成重新处理',
    readings: [reading(tag === 'A' ? '0.025' : '1.180')],
  }
  const second = await append(revision)
  assert.deepEqual(second, { ...revision, sequence: 3, version: 2 })
  const items = [first, selected, second]
  const history = (await send('GET', '/analyses/' + analysisId, 200)).json<AnalysisHistory>()
  assert.deepEqual(history, { ...summary(analysisId), items, next: null })
  return { analysisId, measurementId, record, items }
}

export async function verifyAnalysis(send: Send, other: Send, expected: Awaited<ReturnType<typeof seedAnalysis>>,
  measurementId: string): Promise<string> {
  // Discover the new analysis through the restored measurement and its
  // record. The record has advanced but the input must still point to v1.
  const record = await measurementPin(send, measurementId)
  const base = '/records/' + record.recordId
  const revisions = (await send('GET', base + '/revisions', 200)).json<{ items: { snapshot: RecordDetail }[] }>()
  assert.deepEqual(revisions.items.map(item => item.snapshot.version), [1, 2])
  const original = revisions.items[0]!.snapshot
  assert.equal(original.recordId, record.recordId)
  assert.equal(original.revisionId, record.revisionId)
  assert.equal(original.runId, record.runId)

  const list = base + '/analyses'
  const page = (await send('GET', list, 200)).json<AnalysisPage>()
  assert.equal(page.items.length, 1)
  const { analysisId } = page.items[0]!
  assert.deepEqual(page, { items: [summary(analysisId)], next: null })
  const old = [expected.analysisId, expected.measurementId, expected.record.recordId, expected.record.revisionId]
  for (const id of [analysisId, measurementId, record.recordId, record.revisionId]) assert(!old.includes(id))
  const path = '/analyses/' + analysisId
  const history = (await send('GET', path, 200)).json<AnalysisHistory>()
  const items = expected.items.map(event => event.action === 'select'
    ? { ...event, analysisId }
    : { ...event, analysisId, inputs: { measurementIds: [measurementId], runs: [] } })
  assert.deepEqual(history, { ...summary(analysisId), items, next: null })
  await send('GET', '/analyses/' + expected.analysisId, 404)
  await other('GET', list, 404)
  await other('GET', path, 404)
  return analysisId
}
