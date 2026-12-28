import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { TemplateSnapshot } from '../../contracts/template.ts'

const readme = '# 方法模板\n\n本模板尚未执行。请用 UTF-8 打开 template.md 阅读步骤、规则和拟定条件。\n\n' +
  'template.json 保存相同的结构和必要定义。manifest.json 列出文件大小与 SHA-256 校验值。\n'
const names = ['README.md', 'template.md', 'template.json', 'manifest.json']

// Read sequentially, never seek to offsets supplied by the archive. This also
// rules out a preamble, unlisted local entries, padding, comments and a trailer.
function storedFiles(zip: Buffer) {
  let offset = 0
  function take(length: number) {
    const start = offset
    offset += length
    assert(offset <= zip.length, 'truncated method package')
    return zip.subarray(start, offset)
  }
  const short = () => take(2).readUInt16LE()
  const long = () => take(4).readUInt32LE()
  function commonHeader() {
    // Extractor version, UTF-8 flag only, stored, fixed DOS time and date.
    assert.deepEqual([short(), short(), short(), short(), short()], [20, 0x800, 0, 0, 33])
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const entries = names.map(name => {
    const start = offset
    assert.equal(long(), 0x04034b50)
    commonHeader()
    const crc = long()
    const bytes = long()
    assert.equal(long(), bytes)
    assert.deepEqual([short(), short()], [Buffer.byteLength(name), 0])
    assert.deepEqual(take(Buffer.byteLength(name)), Buffer.from(name))
    const data = take(bytes)
    assert.equal(crc32(data), crc, name)
    const sha256 = createHash('sha256').update(data).digest('hex')
    return { start, crc, name, bytes, sha256, text: decoder.decode(data) }
  })

  const central = offset
  for (const { start, crc, name, bytes } of entries) {
    assert.equal(long(), 0x02014b50)
    assert.equal(short(), 20)
    commonHeader()
    assert.deepEqual([long(), long(), long()], [crc, bytes, bytes])
    assert.equal(short(), Buffer.byteLength(name))
    // No extra field, comment, other disk, or internal/external attributes.
    assert.deepEqual([short(), short(), short(), short(), long()], [0, 0, 0, 0, 0])
    assert.equal(long(), start)
    assert.deepEqual(take(Buffer.byteLength(name)), Buffer.from(name))
  }
  const size = offset - central
  assert.equal(long(), 0x06054b50)
  assert.deepEqual([short(), short(), short(), short()], [0, 0, names.length, names.length])
  assert.deepEqual([long(), long(), short()], [size, central, 0])
  assert.equal(offset, zip.length)
  return entries
}

function checkJson(text: string, expected: unknown) {
  const value: unknown = JSON.parse(text)
  assert.deepEqual(value, expected)
  // Database field order may differ. Reject duplicate keys, extra whitespace
  // or concealed values that a comparison of parsed JSON alone would miss.
  assert.equal(text, JSON.stringify(value, null, 2) + '\n')
}

export function checkMethodPackage(zip: Buffer, snapshot: TemplateSnapshot, preview: string, version = 1) {
  const entries = storedFiles(zip)
  assert.equal(snapshot.version, version)
  assert.equal(entries[0]!.text, readme)
  assert.equal(entries[1]!.text, preview)
  checkJson(entries[2]!.text, snapshot)
  checkJson(entries[3]!.text, {
    format: 'an-genesis-method', version: 1, methodVersion: version,
    files: entries.slice(0, 3).map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
  })
  for (const { text } of entries) {
    assert.doesNotMatch(text, /E-018|L-18|实测值|38\.5|私人|合成计算|未收敛|重做自|WF-\d+/i)
    assert.doesNotMatch(text, /合成求解尝试|牛顿迭代法|共轭梯度法|合成解|合成收敛复核/)
    assert.doesNotMatch(text, /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i)
    assert.doesNotMatch(text, /"(?:id|workflowId|recordRefs|retryOf|experiments|templateId|runId|reason|state)"\s*:/)
  }
}
