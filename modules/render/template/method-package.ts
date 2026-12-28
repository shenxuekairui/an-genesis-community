import { exportableMethod } from '../../../contracts/workflow-method.ts'
import type { TemplateSnapshot } from '../../../contracts/template.ts'
import { renderTemplate } from './render-template.ts'

const utf8 = new TextEncoder()
const instructions = '# 方法模板\n\n本模板尚未执行。请用 UTF-8 打开 template.md 阅读步骤、规则和拟定条件。\n\n' +
  'template.json 保存相同的结构和必要定义。manifest.json 列出文件大小与 SHA-256 校验值。\n'
const names = ['README.md', 'template.md', 'template.json', 'manifest.json'] as const
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

// Never serialize a workflow, a method binding, an experiment definition
// object or a source record into a public artifact. Enumerate each allowed
// property, including nested fields. New internal fields stay private.
export function methodDocument(value: TemplateSnapshot): TemplateSnapshot {
  if (!exportableMethod(value)) throw new Error('INVALID_TEMPLATE_SNAPSHOT')
  return {
    scope: 'method', execution: 'planned', title: value.title, version: value.version,
    steps: value.steps.map(step => ({
      action: step.action, optional: step.optional, dependsOn: [...step.dependsOn],
      inputs: [...step.inputs], outputs: [...step.outputs],
      ...(step.rule !== undefined ? { rule: step.rule } : {}),
      ...(step.experiment ? { experiment: { title: step.experiment.title, version: step.experiment.version } } : {}),
      fields: step.fields.map(field => ({
        label: field.label, ...(field.unit !== undefined ? { unit: field.unit } : {}),
        ...(field.proposed ? { proposed: { role: 'planned' as const, value: field.proposed.value } } : {}),
      })),
    })),
  }
}

async function sha256(data: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// ZIP's required CRC-32 for uncompressed entries. Filenames, header values
// and entry order are fixed. No timestamps from the host, extras or comments.
function crc32(data: Uint8Array) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}

function storedPackage(files: Uint8Array[]) {
  const entries = names.map((name, i) => ({ path: utf8.encode(name), bytes: files[i]!, crc: crc32(files[i]!), offset: 0 }))
  const size = entries.reduce((n, file) => n + 30 + 46 + file.path.length * 2 + file.bytes.length, 22)
  // The input is already bounded by the method write. Never truncate ZIP32 lengths.
  if (size > 0xffffffff) throw new RangeError('FILE_TOO_LARGE')
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  let cursor = 0
  function word(n: number) { view.setUint16(cursor, n, true); cursor += 2 }
  function dword(n: number) { view.setUint32(cursor, n, true); cursor += 4 }
  function put(data: Uint8Array) { bytes.set(data, cursor); cursor += data.length }
  function common(entry: typeof entries[number]) {
    word(20); word(0x0800); word(0); word(0); word(33)
    dword(entry.crc); dword(entry.bytes.length); dword(entry.bytes.length)
    word(entry.path.length); word(0)
  }
  for (const entry of entries) {
    entry.offset = cursor
    dword(0x04034b50)
    common(entry)
    put(entry.path)
    put(entry.bytes)
  }
  const start = cursor
  for (const entry of entries) {
    dword(0x02014b50); word(20)
    common(entry)
    word(0); word(0); word(0); dword(0); dword(entry.offset)
    put(entry.path)
  }
  const length = cursor - start
  dword(0x06054b50)
  word(0); word(0); word(entries.length); word(entries.length)
  dword(length); dword(start); word(0)
  if (cursor !== size) throw new Error('INVALID_METHOD_PACKAGE')
  return bytes
}

export async function methodPackage(input: TemplateSnapshot, approvedMarkdown: string) {
  const snapshot = methodDocument(input)
  const text = renderTemplate(snapshot)
  if (text !== approvedMarkdown) throw new Error('METHOD_VERSION_MISMATCH')
  const data = [instructions, text, json(snapshot)].map(value => utf8.encode(value))
  const files = await Promise.all(data.map(async (bytes, i) => ({
    name: names[i]!, bytes: bytes.length, sha256: await sha256(bytes),
  })))
  const manifest = { format: 'an-genesis-method', version: 1, methodVersion: snapshot.version, files }
  return storedPackage([...data, utf8.encode(json(manifest))])
}
