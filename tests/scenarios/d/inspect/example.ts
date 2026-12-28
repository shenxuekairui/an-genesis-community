import { createHash } from 'node:crypto'
import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import type { HandoffExpectation } from '../../../inspect/handoff/index.ts'

export const bait = '不公开的讨论-四棱锥'
export const old = '实测值 38.5 mV'
export const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
export const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

export function sample(onlyLinks = false) {
  const asOf = '2026-12-24T03:00:00Z'
  const generatedAt = '2026-12-24T03:01:00Z', snapshotId = 'test-snapshot-12'
  const records = [{ code: 'E-018', version: 4, kind: 'experiment' as const, execution: 'ended' as const,
    body: old, sections: {}, occurred: { precision: 'unknown' as const, localDate: null }, events: [], evidence: [
      { code: 'S-1', version: 2, status: 'external' as const }, { code: 'S-2', version: 1, status: 'external' as const },
      { code: 'S-3', version: 1, status: 'text' as const },
    ] }]
  const execution = { scope: 'workflow' as const, code: 'WF-1', version: 7, title: '合成电解', question: '是否复测',
    todos: ['补测'], gaps: ['暂无产率'], distinctRunCount: 1, records }
  const first = { action: '电解', state: 'done' as const, records: ['E-018'] }
  const second = { action: '复核', state: 'done' as const, records: ['E-018'], reason: '气泡', next: '复测' }
  const links = [{ code: 'S-1', version: 2 }, { code: 'S-2', version: 1 }]
  const externalFiles = links.map(link => ({ ...link, status: 'external' }))
  const runs = [{ code: 'R-1', records: ['E-018'] }]
  const readings = [{ label: '含量', raw: '0.00', unit: 'mM', status: 'quantified' as const }]
  const measurements = [{ code: 'M-1', record: 'E-018', run: 'R-1', label: '定量', readings,
    sources: onlyLinks ? links : [...links, { code: 'S-4', version: 3 }] }]
  const analysis = { code: 'A-1', label: '峰面积', runs: ['R-1'], measurements: ['M-1'], body: '合成谱图' }
  const analyses = [{ ...analysis, version: 1, selected: true, readings },
    { ...analysis, version: 2, selected: false, readings: [] }]
  const bytes = Buffer.from('SYNTH-A')
  const path = 'files/000001.bin'
  const included = { name: 'fid', status: 'included' as const, path, bytes: bytes.length, sha256: hash(bytes) }
  const managed = { code: 'S-4', version: 3 }
  const assets = [{ name: 'fid', status: 'missing' as const }, included, { name: 'fid', status: 'unselected' as const }]
  const sources: HandoffInput['sources'] = [
    ...links.map(link => ({ ...link, kind: 'external' as const })), { code: 'S-3', version: 1, kind: 'text' },
  ]
  if (!onlyLinks) sources.push({ ...managed, kind: 'managed', files: assets })
  const common = { runs, sources, measurements, analyses }
  const input: HandoffInput = { format: 'an-genesis-handoff-input', version: 1,
    process: { ...execution, steps: [first, second], asOf }, graph: [{ dependsOn: [] }, { dependsOn: [1] }], ...common }
  const workflow = structuredClone({ format: 'eln-handoff', formatVersion: 1, asOf, method: null, execution,
    steps: [{ ...first, order: 1, dependsOn: [] }, { ...second, order: 2, dependsOn: [1] }],
    decisions: [{ step: 2, reason: '气泡', next: '复测' }], externalFiles, ...common })
  const documents = { 'README.md': '# 电解交接说明\n', 'run.md': 'WF-1 第 7 版 · E-018 第 4 版\n因气泡决定复测\n',
    'template.md': '未提供方法模板。\n', 'sources.md': 'S-1、S-2 仅引用，S-3 文字\n' +
      (onlyLinks ? '' : 'S-4 第 3 版 缺失、已附、未选择\n'), 'runs.csv': '"运行","含量 (mM)"\r\n"R-1",0\r\n' }
  const expected: HandoffExpectation = { input, snapshotId, generatedAt, forbidden: [bait], templateForbidden: [old],
    csv: { columns: [{ header: '运行', kind: 'text' }, { header: '含量 (mM)', kind: 'number' }], rows: [['R-1', 0]] },
    documents: { ...documents } }
  const files = new Map<string, Buffer>()
  for (const [key, value] of Object.entries(documents)) files.set(key, Buffer.from(value))
  files.set('workflow.json', Buffer.from(encode(workflow)))
  const paths = [...files.keys(), 'manifest.json']
  const rows = [...files].map(([path, data]) => ({ path, status: 'included', bytes: data.length, sha256: hash(data) }))
  const items = onlyLinks ? [] : assets.map((asset, index) => ({ ...managed, slot: index + 1, ...asset }))
  const format = { format: 'eln-handoff-manifest', formatVersion: 1, asOf }
  const manifest = structuredClone({ ...format, snapshotId, generatedAt, entries: [...rows, ...externalFiles, ...items] })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  if (!onlyLinks) {
    paths.push(path)
    files.set(path, bytes)
  }
  const draft = structuredClone({ workflowJson: encode(workflow), paths, manifestDraft: { ...format,
    entries: [...rows.map(({ path, status }) => ({ path, status })), ...externalFiles, ...items] } })
  return { expected, files, draft, workflow, manifest }
}
