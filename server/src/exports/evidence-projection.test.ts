import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { projectProcess } from './process-projection.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const asOf = '2026-12-01T13:00:00.020Z'
const selection = { scope: 'record', title: '合成回放', asOf } as const

function fixture() {
  const base = { version: 1, createdAt: asOf, parentVersion: null, files: [], note: 'PRIVATE_NOTE' }
  const text: SourceDetail = {
    ...base, sourceId: id(4), source: { kind: 'text', text: '甲🧪βPRIVATE_REST', title: 'PRIVATE_TITLE' },
  }
  const external: SourceDetail = {
    ...base, sourceId: id(5), source: {
      kind: 'external', locator: 'PRIVATE_PATH', details: { device: 'PRIVATE_DEVICE', filename: 'PRIVATE_FILE' },
    },
  }
  const managed: SourceDetail = {
    ...base, sourceId: id(6), files: [
      { localFileId: id(8), fileId: id(10), state: 'pending' },
      { localFileId: id(7), fileId: id(9), state: 'verified' },
    ],
    source: {
      kind: 'managed', files: [7, 8].map(n => ({
        name: 'PRIVATE_NAME', localFileId: id(n), bytes: 1, mediaType: 'image/jpeg', sha256: '1'.repeat(64),
      })),
    },
  }
  const row: RecordDetail = {
    recordId: id(1), revisionId: id(2), version: 3, kind: 'experiment', execution: 'aborted', runId: id(3),
    createdAt: asOf, modifiedAt: asOf, occurred: { localDate: null, precision: 'unknown' },
    body: '中止，记录保留', sections: { todo: '再核查' }, relatedIds: [id(11)],
    sourceRefs: [
      { sourceId: id(4), version: 1, locator: { kind: 'text', start: 1, end: 3 } },
      { sourceId: id(5), version: 1 },
      { sourceId: id(6), version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId: id(6), version: 1, locator: { kind: 'region', page: 2, x: 0, y: 0, w: 0.5, h: 1 } },
    ],
    events: [{
      id: id(12), recordedAt: asOf, kind: 'note', occurred: { localDate: null, precision: 'unknown' },
      body: '后补', sourceRefs: [
        { sourceId: id(4), version: 1 },
        { sourceId: id(5), version: 1, locator: { kind: 'cell', sheet: 'PRIVATE_SHEET', row: 1, column: 3 } },
      ],
    }],
    mergedIds: [], mergedInto: null, filing: 'partial',
  }
  return { text, external, managed, row, rows: new Map([['E-01', row]]) }
}

test('exposes only selected code points, local labels and page-specific evidence status', () => {
  const { text, external, managed, row, rows } = fixture()
  const snapshot = projectProcess(selection, rows, [text, external, managed])
  if (snapshot.scope !== 'record') throw new Error('single')
  const encoded = JSON.stringify(snapshot)
  expect(encoded).not.toContain('PRIVATE')
  expect(encoded).not.toContain('00000000-0000-4000')
  expect(encoded).not.toContain('1'.repeat(64))
  expect(snapshot.record.evidence.map(e => e.status)).toEqual(['text', 'external', 'unselected', 'missing'])
  expect(snapshot.record.evidence[0]?.excerpt).toBe('🧪β')
  expect(snapshot.record.events[0]?.evidence[0]?.excerpt).toBeUndefined()
  expect(snapshot.record.events[0]?.evidence[0]?.code).toBe(snapshot.record.evidence[0]?.code)
  expect(snapshot.record.events[0]?.evidence[1]?.location).toContain('第 3 列')
  expect(snapshot.distinctRunCount).toBe(1)
  expect(snapshot.gaps).toContain('S-03 v1 有原件未核实')
  expect(snapshot.todos).toContain('E-01 再核查')
  row.sections.todo = '后来编辑'
  row.occurred.localDate = '2026-01-01'
  managed.files[0]!.state = 'verified'
  expect(JSON.stringify(snapshot)).toEqual(encoded)
})

test('unknown evidence, newer revisions, malformed regions and ambiguous slots fail closed', () => {
  const { text, external, managed, row, rows } = fixture()
  for (const items of [
    [external, managed], [text, text, external, managed], [text, external, { ...managed, version: 2 }],
    [text, external, { ...managed, createdAt: '2026-12-01T13:00:00.020001Z' }],
    [text, external, { ...managed, files: managed.files.slice(0, 1) }],
    [text, external, { ...managed, files: managed.files.map(f => ({ ...f, fileId: id(10) })) }],
  ]) expect(() => projectProcess(selection, rows, items)).toThrow()
  row.sourceRefs[3]!.locator = { kind: 'region', page: 1, x: 0.75, y: 0, w: 0.5, h: 1 }
  expect(() => projectProcess(selection, rows, [text, external, managed])).toThrow()
})

test('source lineage and original lengths must be representable even for one selected revision', () => {
  const { row, managed, rows } = fixture()
  if (managed.source.kind !== 'managed') throw new Error('managed')
  row.events = []
  row.sourceRefs = [{ sourceId: managed.sourceId, version: 1 }]
  const project = () => projectProcess(selection, rows, [managed])
  expect(project()).toMatchObject({ record: { evidence: [{ status: 'missing' }] } })
  managed.parentVersion = 1
  expect(project).toThrow('INVALID_PROCESS_INPUT')
  row.sourceRefs[0]!.version = managed.version = 2147483648
  managed.parentVersion = 2147483647
  expect(project).toThrow('INVALID_PROCESS_INPUT')
  row.sourceRefs[0]!.version = managed.version = 2147483647
  managed.parentVersion = 2147483646
  expect(project).not.toThrow()
  managed.source.files[0]!.bytes = Number.MAX_SAFE_INTEGER + 1
  expect(project).toThrow('INVALID_PROCESS_INPUT')
})

test('multiple pinned revisions of the same run count once and display distinct history', () => {
  const { text, external, managed, row, rows } = fixture()
  rows.set('E-02', { ...row, revisionId: id(13), execution: 'running', version: 2, body: '首次执行' })
  const workflow = {
    scope: 'workflow' as const, title: '合成历史', asOf, question: '哪一步停止？', code: 'WF-01', version: 2,
    steps: [{ state: 'aborted' as const, action: '复查', records: ['E-02', 'E-01'] }],
  }
  const view = projectProcess(workflow, rows, [text, external, managed])
  if (view.scope !== 'workflow') throw new Error('workflow')
  expect(view.distinctRunCount).toBe(1)
  expect(view.records.map(r => r.version)).toEqual([3, 2])
  expect(view.gaps).toContain('第 1 步原因待补')
  expect(() => projectProcess({ ...workflow, code: id(12) }, rows, [text, external, managed])).toThrow()
  rows.get('E-02')!.runId = id(14)
  expect(() => projectProcess(workflow, rows, [text, external, managed])).toThrow()
})

function pairedSources() {
  const { text, external, managed, row, rows } = fixture()
  const later = structuredClone(managed)
  later.version = 3
  later.parentVersion = 2
  if (later.source.kind !== 'managed') throw new Error('managed')
  const manifest = later.source.files.reverse()
  const pin = { sourceId: later.sourceId, version: 3, locator: { kind: 'page' as const, page: 1 } }
  row.sourceRefs.push(pin)
  const project = () => projectProcess(selection, rows, [later, text, managed, external])
  return { managed, later, manifest, pin, project }
}

test('sparse source versions resolve the same page number through each pinned manifest', () => {
  const { project } = pairedSources()
  const view = project()
  if (view.scope !== 'record') throw new Error('single')
  expect(view.record.evidence.slice(2)).toMatchObject([
    { code: 'S-03', version: 1, status: 'unselected' },
    { code: 'S-03', version: 1, status: 'missing' },
    { code: 'S-03', version: 3, status: 'missing' },
  ])
})

test.each(['parent', 'local ID', 'file ID', 'bytes', 'digest', 'state'])(
  'rejects conflicting %s across pinned versions of one source', fault => {
    const { later, manifest, project } = pairedSources()
    const slot = later.files[0]!
    switch (fault) {
      case 'parent': later.parentVersion = 1; break
      case 'local ID': slot.localFileId = manifest[0]!.localFileId = id(20); break
      case 'file ID': slot.fileId = id(21); break
      case 'bytes': manifest[0]!.bytes++; break
      case 'digest': manifest[0]!.sha256 = '2'.repeat(64); break
      case 'state': slot.state = 'verified'; break
    }
    expect(project).toThrow('INVALID_PROCESS_INPUT')
  },
)

test('local IDs are scoped to a source but a server file cannot belong to two sources', () => {
  const { managed, later, pin, project } = pairedSources()
  later.sourceId = pin.sourceId = id(22)
  later.files.forEach((file, i) => { file.fileId = id(23 + i) })
  expect(project).not.toThrow()
  later.files[0]!.fileId = managed.files[0]!.fileId
  expect(project).toThrow('INVALID_PROCESS_INPUT')
})
