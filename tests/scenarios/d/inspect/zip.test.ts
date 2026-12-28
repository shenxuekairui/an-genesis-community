import { crc32, deflateRawSync } from 'node:zlib'
import { expect, test } from 'vitest'
import { inspectHandoffZip, inspectMethodZip, type MethodExpectation } from '../../../inspect/handoff/index.ts'
import { bait, encode, hash, old, sample } from './example.ts'

// Minimal synthetic ZIP writer, independent of application code. No filesystem.
function zip(files: Map<string, Buffer>, deflate = false, descriptor = false) {
  const local: Buffer[] = [], directory: Buffer[] = []
  let offset = 0, length = 0
  for (const [path, bytes] of files) {
    const name = Buffer.from(path)
    const member = deflate ? deflateRawSync(bytes) : bytes
    const header = Buffer.alloc(30), central = Buffer.alloc(46), trailer = Buffer.alloc(16)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(descriptor ? 0x808 : 0x800, 6)
    header.writeUInt16LE(deflate ? 8 : 0, 8)
    header.writeUInt16LE(33, 12)
    header.writeUInt16LE(name.length, 26)
    trailer.writeUInt32LE(0x08074b50)
    trailer.writeUInt32LE(crc32(bytes), 4)
    trailer.writeUInt32LE(member.byteLength, 8)
    trailer.writeUInt32LE(bytes.byteLength, 12)
    if (!descriptor) trailer.copy(header, 14, 4)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    header.copy(central, 6, 4, 14)
    trailer.copy(central, 16, 4)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    local.push(header, name, member)
    if (descriptor) local.push(trailer)
    offset += header.length + name.length + member.length + (descriptor ? trailer.length : 0)
    length += central.length + name.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...directory, end])
}

test.each([[true, true], [true, false], [false, true], [false, false]])(
  'synthetic ZIP32 can use deflate=%s and a streamed descriptor=%s', (deflate, descriptor) => {
    const { files, expected } = sample()
    expect(inspectHandoffZip(zip(files, deflate, descriptor), expected).fullyVerified).toBe(true)
  })

test('ZIP structure and digests alone cannot verify the reader-facing text', () => {
  const { files, expected } = sample()
  delete expected.documents
  expect(inspectHandoffZip(zip(files), expected)).toMatchObject({
    ok: true, fullyVerified: false, unpinned: ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'],
  })
})

test('archive framing, metadata, local and central integrity must all agree', () => {
  const { files, expected } = sample()
  const data = zip(files)
  const central = data.readUInt32LE(data.length - 6)
  for (const offset of [0, 6, 14, 18, 28, 30, 40, central, central + 16, central + 28, central + 30,
    central + 32, central + 38, central + 42, central + 46, data.length - 6, data.length - 2]) {
    const damaged = Buffer.from(data)
    damaged[offset] = damaged[offset]! ^ 1
    expect(inspectHandoffZip(damaged, expected)).toEqual({
      ok: false, fullyVerified: false, issues: [{ code: 'INVALID_ZIP', at: 'zip' }],
    })
  }
  for (const changed of [Buffer.alloc(0), data.subarray(0, -1), Buffer.concat([data, Buffer.from(bait)])]) {
    expect(inspectHandoffZip(changed, expected).ok).toBe(false)
  }
  const link = Buffer.from(data)
  link.writeUInt32LE(0xa1ff0000, central + 38)
  expect(inspectHandoffZip(link, expected).ok).toBe(false)
  const streamed = zip(files, false, true)
  const start = streamed.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]))
  streamed.writeUInt32LE(0, start + 4)
  expect(inspectHandoffZip(streamed, expected).ok).toBe(false)
})

test.each(['files/../README.md', 'files\\000001.bin', 'C:/fid', '//local/fid', '/fid', 'README.MD', '.hidden'])(
  'a consistent directory cannot authorize unexpected path %s', path => {
    const { files, expected } = sample()
    files.set(path, Buffer.from(bait))
    expect(inspectHandoffZip(zip(files), expected).issues).toContainEqual({ code: 'UNKNOWN_PATH', at: 'member/9' })
  })

function pure() {
  const expected: MethodExpectation = {
    method: { title: '空白方法', execution: 'planned', scope: 'method', version: 2, steps: [{
      action: '准备材料', optional: false, dependsOn: [], inputs: [], outputs: [],
      fields: [{ label: '预设值', proposed: { role: 'planned', value: 0 } }],
    }] },
    templateMarkdown: '# 空白方法\n\n第 2 版 · 未执行\n\n准备材料，预设值 0\n', forbidden: [old, bait],
  }
  const readme = '# 方法模板\n\n本模板尚未执行。请用 UTF-8 打开 template.md 阅读步骤、规则和拟定条件。\n\n' +
    'template.json 保存相同的结构和必要定义。manifest.json 列出文件大小与 SHA-256 校验值。\n'
  const members = new Map([['README.md', Buffer.from(readme)], ['template.md', Buffer.from(expected.templateMarkdown)],
    ['template.json', Buffer.from(encode(expected.method))]])
  const finish = () => {
    const files = [...members].map(([name, bytes]) => ({ name, bytes: bytes.length, sha256: hash(bytes) }))
    const manifest = { format: 'an-genesis-method', version: 1, methodVersion: 2, files }
    return zip(new Map([...members, ['manifest.json', Buffer.from(encode(manifest))]]))
  }
  return { expected, members, finish }
}

test('pure method accepts only the approved unexecuted version, with no concealed old measurements', () => {
  const { expected, members, finish } = pure()
  expect(inspectMethodZip(finish(), expected)).toEqual({ ok: true, issues: [] })
  members.set('template.md', Buffer.from(expected.templateMarkdown + '<!-- ' + old + ' -->'))
  expect(inspectMethodZip(finish(), expected).issues).toContainEqual({ code: 'LEAK', at: 'template.md' })
  members.set('template.md', Buffer.from(expected.templateMarkdown))
  members.set('template.json', Buffer.from(encode({ ...expected.method, version: 3, records: ['E-018'] })))
  const result = inspectMethodZip(finish(), expected)
  expect(result.issues).toContainEqual({ code: 'VERSION', at: 'template.json/version' })
  expect(result.issues).toContainEqual({ code: 'UNEXPECTED', at: 'template.json' })
  members.set('workflow.json', Buffer.from('{}'))
  expect(inspectMethodZip(finish(), expected).issues).toContainEqual({ code: 'UNKNOWN_PATH', at: 'member/4' })
})

test('an old value or a path inside an apparently approved method is still invalid', () => {
  const { expected, finish } = pure()
  for (const title of [old, '读取 /mnt/work/run/fid', '重用 E-018']) {
    expect(inspectMethodZip(finish(), { ...expected, method: { ...expected.method, title } }).issues)
      .toContainEqual({ code: 'INVALID_EXPECTATION', at: 'method' })
  }
})
