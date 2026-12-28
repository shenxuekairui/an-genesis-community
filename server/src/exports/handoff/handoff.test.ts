import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { expect, test, vi } from 'vitest'
import { handoffDocuments, type HandoffInput } from '../../../../contracts/handoff-input.ts'
import { renderHandoff } from '../../../../modules/render/handoff/index.ts'
import { buildHandoffArchive, type HandoffAttachment } from './index.ts'

const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const bytes = Buffer.from([0, 255, 1, 2, 128])
const original = { name: '同名.dat', status: 'included' as const, path: 'files/000001.bin',
  bytes: bytes.length, sha256: digest(bytes) }
const source = { code: 'S-7', version: 3 }
const link = { code: 'S-1', version: 4 }

function sample(attached = true) {
  const files = [
    { name: original.name, status: 'missing' as const }, { ...original },
    { name: original.name, status: 'unselected' as const },
    { ...original, path: 'files/000002.bin', bytes: 0, sha256: digest(Buffer.alloc(0)) },
  ]
  const input: HandoffInput = {
    format: 'an-genesis-handoff-input', version: 1,
    process: {
      scope: 'workflow', code: 'WF-3', version: 7, title: '合成交接', question: '是否重复',
      asOf: '2026-12-20T10:00:00Z', distinctRunCount: 1, todos: [], gaps: [],
      steps: [{ action: '复核', records: ['E-4'], state: 'done', reason: '补充说明' }],
      records: [{
        code: 'E-4', version: 2, kind: 'experiment', execution: 'ended', body: '记录正文', events: [], sections: {},
        occurred: { localDate: null, precision: 'unknown' }, evidence: [{ ...link, status: 'external' }],
      }],
    },
    runs: [{ code: 'R-1', records: ['E-4'] }], analyses: [],
    measurements: [{ code: 'M-2', label: '合成测量', record: 'E-4', run: 'R-1', readings: [],
      sources: attached ? [source] : [link] }],
    sources: [{ ...link, kind: 'external' }],
  }
  if (attached) input.sources.push({ ...source, kind: 'managed', files })
  const documents = {
    'README.md': '# 合成交接\n', 'run.md': '第 7 版经过 · 复核\n', 'template.md': '未提供模板。\n',
    'sources.md': attached ? '仅引用、缺失、已附、未选择\n' : '仅引用\n', 'runs.csv': '"运行"\r\n"R-1"\r\n',
  }
  const readAttachment = vi.fn((ref: HandoffAttachment) => ref.slot === 2 ? Buffer.from(bytes) : Buffer.alloc(0))
  return { input, documents, readAttachment, generatedAt: '2026-12-20T10:00:01Z', snapshotId: 'sample-7' }
}

test('D03 streams authorized originals without falling back to a full read or accepting a changed digest', async () => {
  const request = sample()
  const expected = await buildHandoffArchive(sample())
  const slots: number[] = []
  let changed = false
  async function openAttachment(ref: HandoffAttachment) {
    slots.push(ref.slot)
    const data = ref.slot === 2 ? Buffer.from(bytes) : Buffer.alloc(0)
    if (changed && data.length) data[0] = 17
    return { crc: crc32(data), async stream(write: (chunk: Uint8Array) => Promise<void>) {
      for (let start = 0; start < data.length; start += 2) await write(data.subarray(start, start + 2))
    } }
  }
  const actual = await buildHandoffArchive({ ...request, openAttachment })
  expect(actual.zip.equals(expected.zip)).toBe(true)
  expect(slots).toEqual([2, 4])
  changed = true
  await expect(buildHandoffArchive({ ...request, openAttachment })).rejects.toMatchObject({
    code: 'HANDOFF_ATTACHMENT_MISMATCH', ref: { code: source.code, version: source.version, slot: 2 },
  })
  expect(slots).toEqual([2, 4, 2])
  expect(request.readAttachment).not.toHaveBeenCalled()
})

test('D06 fixes one revision before reads, with verified document bytes and original slot numbering', async () => {
  const request = sample()
  const plan = renderHandoff(request.input)
  const data = Buffer.from(bytes)
  request.readAttachment.mockImplementationOnce(() => {
    request.input.process.title = '后续编辑'
    request.input.sources.length = 0
    request.documents['run.md'] = '后续编辑'
    return data
  })
  const { entries, zip } = await buildHandoffArchive(request)
  data.fill(0)
  expect([...entries.keys()]).toEqual([...handoffDocuments, 'files/000001.bin', 'files/000002.bin'])
  expect(request.readAttachment.mock.calls.map(([ref]) => ref.slot)).toEqual([2, 4])
  expect(entries.get('workflow.json')!.toString()).toBe(plan.workflowJson)
  expect(entries.get('run.md')!.toString()).toBe('第 7 版经过 · 复核\n')
  expect(entries.get('runs.csv')!.toString()).toBe(request.documents['runs.csv'])
  expect(entries.get('files/000001.bin')).toEqual(bytes)
  expect(entries.get('files/000002.bin')!.length).toBe(0)
  const manifest = JSON.parse(entries.get('manifest.json')!.toString())
  const docs = handoffDocuments.slice(0, -1).map(path => {
    const content = entries.get(path)!
    return { path, status: 'included', bytes: content.byteLength, sha256: digest(content) }
  })
  expect(manifest).toEqual({
    format: 'eln-handoff-manifest', formatVersion: 1, asOf: request.input.process.asOf,
    generatedAt: request.generatedAt, snapshotId: request.snapshotId,
    entries: [...docs, { ...link, status: 'external' },
      { ...source, slot: 1, name: original.name, status: 'missing' },
      { ...source, slot: 2, ...original }, { ...source, slot: 3, name: original.name, status: 'unselected' },
      { ...source, slot: 4, ...original, bytes: 0, sha256: digest(Buffer.alloc(0)), path: 'files/000002.bin' }],
  })
  expect(zip).toEqual((await buildHandoffArchive(sample())).zip)
})

test('external-only ZIP contains exactly the seven offline documents and no attachment reads', async () => {
  const request = sample(false)
  const { entries, zip } = await buildHandoffArchive(request)
  expect(request.readAttachment).not.toHaveBeenCalled()
  expect([...entries.keys()]).toEqual(handoffDocuments)
  const end = zip.length - 22
  expect(zip.readUInt32LE(end)).toBe(0x06054b50)
  expect(zip.readUInt16LE(end + 10)).toBe(handoffDocuments.length)
  let offset = 0, central = zip.readUInt32LE(end + 16)
  for (const [name, content] of entries) {
    expect(zip.readUInt32LE(central)).toBe(0x02014b50)
    expect(zip.readUInt32LE(central + 42)).toBe(offset)
    expect(zip.readUInt32LE(offset)).toBe(0x04034b50)
    expect(zip.readUInt16LE(offset + 8)).toBe(0)
    expect(zip.readUInt32LE(offset + 14)).toBe(crc32(content))
    expect(zip.readUInt32LE(central + 24)).toBe(content.length)
    expect(zip.toString('ascii', central + 46, central + 46 + name.length)).toBe(name)
    offset += 30 + name.length + content.length
    central += 46 + name.length
  }
  expect(offset).toBe(zip.readUInt32LE(end + 16))
  expect(central).toBe(end)
})

test('failed reads stop at the affected slot without silently publishing a partial archive', async () => {
  const request = sample()
  const ref = { ...source, slot: 2 }
  request.readAttachment.mockImplementationOnce(() => { throw new Error('synthetic private path') })
  await expect(buildHandoffArchive(request)).rejects.toMatchObject({
    name: 'HandoffAttachmentError', message: 'HANDOFF_ATTACHMENT_UNAVAILABLE', ref,
  })
  expect(request.readAttachment).toHaveBeenCalledTimes(1)
  for (const bad of [bytes.subarray(1), Buffer.alloc(bytes.length)]) {
    await expect(buildHandoffArchive({ ...request, readAttachment: () => bad })).rejects.toMatchObject({
      code: 'HANDOFF_ATTACHMENT_MISMATCH', ref,
    })
  }
  // A separately approved missing-file projection is complete without a payload.
  request.input.sources[1] = { ...source, kind: 'managed', files: [{ name: original.name, status: 'missing' }] }
  request.documents['sources.md'] = '仅引用、缺失\n'
  const { entries } = await buildHandoffArchive(request)
  expect(request.readAttachment).toHaveBeenCalledTimes(1)
  expect([...entries.keys()]).toEqual(handoffDocuments)
  expect(JSON.parse(entries.get('manifest.json')!.toString()).entries.at(-1)).toEqual({
    ...source, slot: 1, name: original.name, status: 'missing',
  })
})

test('rejects changed paths, extra documents, invalid time and oversized ZIP before reading originals', async () => {
  const request = sample()
  const documents = { ...request.documents, 'workflow.json': '替代内容' }
  await expect(buildHandoffArchive({ ...request, documents })).rejects.toThrow('INVALID_HANDOFF_ARCHIVE')
  await expect(buildHandoffArchive({ ...request, generatedAt: '2026-12-20T09:59:59Z' })).rejects.toThrow('INVALID_HANDOFF_ARCHIVE')
  const maxBytes = (await buildHandoffArchive(sample())).zip.length - 1
  await expect(buildHandoffArchive({ ...request, maxBytes })).rejects.toThrow('HANDOFF_TOO_LARGE')
  request.input.sources[1] = { ...source, kind: 'managed', files: [{ ...original, path: '../outside' }] }
  await expect(buildHandoffArchive(request)).rejects.toThrow('INVALID_HANDOFF_INPUT')
  expect(request.readAttachment).not.toHaveBeenCalled()
})
