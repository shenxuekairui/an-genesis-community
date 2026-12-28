import { expect, test } from 'vitest'
import { inspectHandoff, inspectHandoffDraft } from '../../../inspect/handoff/index.ts'
import { bait, encode, hash, old, sample } from './example.ts'

test('accepts the independent draft and final archive, reporting missing and unselected same-name slots', () => {
  const { files, expected, draft } = sample()
  expect(inspectHandoffDraft(draft, expected.input)).toEqual({ ok: true, issues: [] })
  expect(inspectHandoff(files, expected)).toEqual({
    ok: true, fullyVerified: true, issues: [], unpinned: [], missing: [{ code: 'S-4', version: 3, slot: 1 }],
    unselected: [{ code: 'S-4', version: 3, slot: 3 }],
    external: [{ code: 'S-1', version: 2, status: 'external' }, { code: 'S-2', version: 1, status: 'external' }],
  })
})

const documents = ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'] as const

test.each(documents)('omitting the %s pin permits only a partial check', path => {
  const { files, expected } = sample()
  delete expected.documents![path]
  expect(inspectHandoff(files, expected)).toMatchObject({ ok: true, fullyVerified: false, issues: [], unpinned: [path] })
})

test.each(documents)('a different independent %s text blocks full verification', path => {
  const { files, expected } = sample()
  expected.documents![path] += '\r\n'
  expect(inspectHandoff(files, expected)).toMatchObject({
    ok: false, fullyVerified: false, issues: [{ code: 'DOCUMENT', at: path }], unpinned: [],
  })
})

test('five matching reader-facing documents cannot override an invalid snapshot or a missing attachment', () => {
  const { files, expected } = sample()
  expect(inspectHandoff(files, { ...expected, snapshotId: '' }).fullyVerified).toBe(false)
  files.delete('files/000001.bin')
  expect(inspectHandoff(files, expected)).toMatchObject({ ok: false, fullyVerified: false, unpinned: [] })
})

test('reference-only handoffs never imply original bytes', () => {
  const { files, expected, draft } = sample(true)
  expect(inspectHandoff(files, expected)).toMatchObject({ ok: true, missing: [], unselected: [] })
  expect(inspectHandoffDraft(draft, expected.input).ok).toBe(true)
  files.set('files/000001.bin', Buffer.from('外链'))
  expect(inspectHandoff(files, expected).issues).toContainEqual({ code: 'UNKNOWN_PATH', at: 'member/8' })
  Object.assign(draft.manifestDraft.entries[6]!, { path: 'files/000001.bin' })
  expect(inspectHandoffDraft(draft, expected.input).ok).toBe(false)
})

test('reports exactly which frozen revisions, source links and graph decisions differ', () => {
  const { workflow, draft, expected } = sample()
  workflow.execution.records[0]!.version++
  workflow.measurements[0]!.sources[0]!.version++
  workflow.analyses[1]!.selected = true
  workflow.steps[1]!.dependsOn = []
  workflow.decisions.pop()
  workflow.externalFiles.pop()
  draft.workflowJson = encode(workflow)
  draft.paths.push('../fid')
  const result = inspectHandoffDraft(draft, expected.input)
  expect(result.ok).toBe(false)
  expect(result.issues).toEqual(expect.arrayContaining([
    { code: 'VERSION', at: 'workflow.json/execution/records/0/version' },
    { code: 'VERSION', at: 'workflow.json/measurements/0/sources/0/version' },
    { code: 'MISMATCH', at: 'workflow.json/analyses/1/selected' },
    { code: 'MISSING', at: 'workflow.json/steps/1/dependsOn/0' },
    { code: 'MISSING', at: 'workflow.json/decisions/0' }, { code: 'MISSING', at: 'workflow.json/externalFiles/1' },
    { code: 'UNEXPECTED', at: 'paths' },
  ]))
})

test('rejects rehashed replacements even if both packaged inventories were rewritten', () => {
  const { files, expected, workflow, manifest } = sample()
  const replacement = Buffer.from('SYNTH-B')
  files.set('files/000001.bin', replacement)
  const source = workflow.sources.at(-1)!
  if (source.kind !== 'managed') throw Error()
  Object.assign(source.files[1]!, { sha256: hash(replacement) })
  Object.assign(manifest.entries[9]!, { sha256: hash(replacement) })
  const json = Buffer.from(encode(workflow))
  files.set('workflow.json', json)
  Object.assign(manifest.entries[5]!, { sha256: hash(json) })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  expect(inspectHandoff(files, expected).issues).toEqual(expect.arrayContaining([
    { code: 'DIGEST', at: 'files/000001.bin/sha256' }, { code: 'DIGEST', at: 'manifest.json/entries/9/sha256' },
    { code: 'DIGEST', at: 'workflow.json/sources/3/files/1/sha256' },
  ]))
})

test.each(['README.md', 'run.md', 'sources.md', 'runs.csv', 'template.md', 'manifest.json', 'workflow.json',
  'files/000001.bin'])('no leakage in %s and no sensitive diagnostics', name => {
  const { files, expected } = sample()
  files.set(name, Buffer.from('<!-- ' + bait + ' -->'))
  const result = inspectHandoff(files, expected)
  expect(result.issues).toContainEqual({ code: 'LEAK', at: name })
  expect(JSON.stringify(result)).not.toContain(bait)
})

test('detects concealed old measurements and duplicate JSON keys even without trusted document text', () => {
  const { files, expected } = sample()
  delete expected.documents
  files.set('template.md', Buffer.from('未提供\n<!-- ' + old.replace('实', '&#x5b9e;\u200b') + ' -->'))
  files.set('workflow.json', Buffer.from(files.get('workflow.json')!.toString().replace('{\n', '{\n  "method": {},\n')))
  expect(inspectHandoff(files, expected).issues).toEqual(expect.arrayContaining([
    { code: 'LEAK', at: 'template.md' }, { code: 'NON_CANONICAL', at: 'workflow.json' },
  ]))
})

test('duplicate or missing members, malicious file names and stale snapshot ids fail closed', () => {
  const { files, manifest, expected } = sample()
  files.delete('run.md')
  manifest.snapshotId = 'another'
  Object.assign(manifest.entries[8]!, { path: '../' + bait })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  const result = inspectHandoff([...files, ['runs.csv', Buffer.alloc(0)], ['../' + bait, Buffer.alloc(0)]], expected)
  expect(result.ok).toBe(false)
  expect(JSON.stringify(result)).not.toContain(bait)
  expect(result.issues.map(item => item.code)).toEqual(expect.arrayContaining(
    ['DUPLICATE_PATH', 'UNKNOWN_PATH', 'MISSING', 'UNEXPECTED', 'VERSION', 'LEAK']))
})

test('a template-only canary is allowed in the history but forbidden even in an approved-looking method', () => {
  const { expected, files, workflow, manifest } = sample()
  const tag = '原批次雪杉编号'
  expected.templateForbidden = [tag]
  expected.input.method = { title: '合成方法', version: 3, scope: 'method', execution: 'planned',
    steps: [{ action: '制备', fields: [], inputs: [tag], outputs: [], optional: false, dependsOn: [] }] }
  const data = Buffer.from(encode({ ...workflow, method: expected.input.method }))
  const method = Buffer.from('合成方法 第 3 版 · 未执行\n制备\n')
  files.set('workflow.json', data)
  files.set('template.md', method)
  Object.assign(manifest.entries[5]!, { sha256: hash(data), bytes: data.byteLength })
  Object.assign(manifest.entries[2]!, { sha256: hash(method), bytes: method.byteLength })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  delete expected.documents
  expect(inspectHandoff(files, expected).issues).toEqual([{ code: 'LEAK', at: 'workflow.json/method' }])
})

test('recover an approved fixed method without using the current execution as its template', () => {
  const { expected, files, workflow, manifest } = sample()
  expected.input.method = { title: '独立方法', version: 2, scope: 'method', execution: 'planned',
    steps: [{ action: '复测', fields: [], inputs: [], outputs: [], optional: true, dependsOn: [] }] }
  const data = Buffer.from(encode({ ...workflow, method: expected.input.method }))
  const method = Buffer.from('独立方法 第 2 版 · 未执行\n复测\n')
  files.set('workflow.json', data)
  files.set('template.md', method)
  Object.assign(manifest.entries[5]!, { sha256: hash(data), bytes: data.byteLength })
  Object.assign(manifest.entries[2]!, { sha256: hash(method), bytes: method.byteLength })
  files.set('manifest.json', Buffer.from(encode(manifest)))
  expected.documents!['template.md'] = method.toString()
  expect(inspectHandoff(files, expected).ok).toBe(true)
  expected.input.method.version++
  expect(inspectHandoff(files, expected).issues).toContainEqual({ code: 'VERSION', at: 'workflow.json/method/version' })
})
