import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import type { Static } from '@sinclair/typebox'
import type { searchQuery } from '../../contracts/catalog-query.ts'
import type { StructuredRequest } from '../../contracts/structured-search.ts'
import { sourceReceipt, type CreateSource } from '../../contracts/core.ts'
import { recordReceipt, type CreateRecord } from '../../contracts/records.ts'
import { isMeasurement, type MeasurementCommand } from '../../contracts/measurements.ts'

export const seed = 20261227
export const fullSize = 10_000
const fragments = ['琥珀微粒', '蓝色纹路', '清澈液面', '浅灰细纹', '粉色边缘',
  '暗红光斑', '橙色薄片', '灰白沉积', '环形印迹', '绿色条带']
export const categories = ['number', 'fragment', 'fields', 'file', 'date'] as const
export type Category = typeof categories[number]
export type Query =
  | { path: '/search', body: Static<typeof searchQuery> }
  | { path: '/search/structured', body: StructuredRequest }

export function syntheticRow(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= fullSize) throw new Error('INVALID_INDEX')
  const number = 'G34-' + String(index + 1).padStart(5, '0')
  const sample = index < fragments.length
  const fragment = fragments[index] ?? '合成对照'
  const value = sample ? '-1.4' + index : '-0.' + ((seed + index * 17) % 90 + 10)
  const day = sample ? index + 1 : 11 + (seed + index * 19) % 18
  const date = '2026-11-' + String(day).padStart(2, '0')
  const record: CreateRecord = {
    kind: 'experiment', execution: 'ended', confirmExecution: true,
    body: [number, fragment, '合成观察', '分组' + index % 53].join(' '),
    occurred: { precision: 'day', localDate: date },
  }
  // More background records than files. Include file and measurement distractors outside the query set.
  return { record, number, fragment, date, value, filename: 'g34-scan-' + String(index).padStart(5, '0') + '.txt',
    withFile: sample || index % 100 === 0, withReading: sample || index % 10 === 0 }
}

// Deterministic fixture-only v4-shaped operation keys. Replaying in the same isolated
// test space must put the same bytes on the same operation, never mint duplicate records.
function operation(index: number, step: number) {
  return seed + '-0000-4000-800' + step + '-' + String(index).padStart(12, '0')
}

export type Writer = {
  // An opaque handle for a disposable binding. Do not provide account identifiers or session material.
  binding: symbol
  post(path: '/records' | '/measurements' | '/sources',
    input: CreateRecord | MeasurementCommand | CreateSource, key: string): Promise<unknown>
  put(path: string, bytes: Uint8Array, key: string): Promise<unknown>
  countRecords(): Promise<number>
}

async function attach(port: Writer, index: number, name: string) {
  const bytes = new TextEncoder().encode('G34 synthetic file ' + index)
  const localFileId = operation(index, 0)
  const reply = await port.post('/sources', { kind: 'managed', files: [{
    localFileId, name, bytes: bytes.length, mediaType: 'text/plain',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }] }, operation(index, 1))
  if (!Check(sourceReceipt, reply) || reply.files.length !== 1 || reply.files[0]!.localFileId !== localFileId) {
    throw new Error('SOURCE_RECEIPT')
  }
  const fileId = reply.files[0]!.fileId
  const verified = await port.put('/sources/' + reply.sourceId + '/files/' + fileId, bytes, operation(index, 2))
  if (!Check(sourceReceipt, verified) || verified.sourceId !== reply.sourceId || verified.version !== reply.version ||
    verified.files.length !== 1 || verified.files[0]!.fileId !== fileId || verified.files[0]!.state !== 'verified') {
    throw new Error('FILE_RECEIPT')
  }
  return { fileId, ref: { sourceId: reply.sourceId, version: reply.version } }
}

type Target = { recordId: string, fileId: string }
export type Fixture = { size: number, targets: Target[], interference: Target[] }

async function populate(port: Writer, size: number) {
  const targets: Target[] = []
  const ids = new Set<string>()
  for (let index = 0; index < size; index++) {
    const row = syntheticRow(index)
    const file = row.withFile ? await attach(port, index, row.filename) : undefined
    if (file) row.record.sourceRefs = [file.ref]
    const record = await port.post('/records', row.record, operation(index, 3))
    if (!Check(recordReceipt, record) || record.version !== 1 || !record.runId || ids.has(record.recordId)) {
      throw new Error('RECORD_RECEIPT')
    }
    ids.add(record.recordId)
    if (row.withReading) {
      const measurement = await port.post('/measurements', {
        record, label: '合成测量', assets: [],
        readings: [{ label: '电位', status: 'quantified', raw: row.value, unit: 'V' }],
      }, operation(index, 4))
      if (!isMeasurement(measurement) || measurement.record.recordId !== record.recordId) {
        throw new Error('MEASUREMENT_RECEIPT')
      }
    }
    if (file && index < fragments.length) targets.push({ recordId: record.recordId, fileId: file.fileId })
  }
  if (await port.countRecords() !== size) throw new Error('UNEXPECTED_RECORD_COUNT')
  return targets
}

export async function loadFixture(primary: Writer, other: Writer, size = fullSize): Promise<Fixture> {
  if (typeof primary.binding !== 'symbol' || typeof other.binding !== 'symbol' || primary.binding === other.binding ||
    !Number.isInteger(size) || size < fragments.length || size > fullSize) throw new Error('INVALID_FIXTURE')
  const interference = await populate(other, fragments.length)
  const targets = await populate(primary, size)
  const foreign = new Set(interference.flatMap(t => [t.recordId, t.fileId]))
  if (targets.some(t => foreign.has(t.recordId) || foreign.has(t.fileId))) throw new Error('SPACE_OVERLAP')
  return { size, targets, interference }
}

export function probe(category: Category, index: number, limit: number): Query {
  if (index >= fragments.length) throw new Error('INVALID_PROBE')
  const row = syntheticRow(index)
  if (category === 'fields') return {
    path: '/search/structured', body: { mode: 'confirmed', limit, criteria: {
      keyword: '合成观察', execution: 'ended', field: { label: '电位', unit: 'V', min: row.value, max: row.value },
    } },
  }
  const query = { number: row.number, fragment: row.fragment, file: row.filename, date: '' }[category]
  return { path: '/search', body: { query, mode: 'literal', limit, filters: {
    kinds: [category === 'file' ? 'file' : 'experiment'],
    ...(category === 'date' && { dateFrom: row.date, dateTo: row.date }),
  } } }
}
