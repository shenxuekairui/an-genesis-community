import { exportableMethod } from '../../../contracts/workflow-method.ts'
import type { TemplateSnapshot } from '../../../contracts/template.ts'
import { Audit, digest, type Entry } from './audit.ts'
import { inspectZip } from './archive.ts'

const readme = '# 方法模板\n\n本模板尚未执行。请用 UTF-8 打开 template.md 阅读步骤、规则和拟定条件。\n\n' +
  'template.json 保存相同的结构和必要定义。manifest.json 列出文件大小与 SHA-256 校验值。\n'
const names = ['README.md', 'template.md', 'template.json']

export type MethodExpectation = {
  method: TemplateSnapshot
  templateMarkdown: string
  forbidden: readonly string[]
}

export function checkTemplate(audit: Audit, text: string) {
  const clean = text.normalize('NFKC').replace(/[\p{Cf}\\]/gu, '')
  if (/(?:实测|测得|上次读数|历史读数|测量结果)\s*(?:值|结果)?\s*(?:为|约|[:=])?\s*[+−-]?(?:\d|\.\d)/u.test(clean) ||
      /\b(?:WF|R|E|L|S|F|B|P|T)-\d+\b|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/iu.test(clean)) {
    audit.fail('TEMPLATE', 'template.md')
  }
}

export function inspectMethod(files: Iterable<Entry>, expected: MethodExpectation) {
  const { method, templateMarkdown, forbidden } = expected
  const audit = new Audit(forbidden)
  if (!exportableMethod(method)) {
    audit.fail('INVALID_EXPECTATION', 'method')
    return { ok: false, issues: audit.issues }
  }
  const members = audit.members(files, [...names, 'manifest.json'])
  const pins: object[] = []
  for (const name of names) {
    const bytes = members.get(name)
    if (!bytes) continue
    const text = audit.read(name, bytes)
    pins.push({ name, ...digest(bytes) })
    if (name === 'README.md') {
      if (text !== readme) audit.fail('DOCUMENT', name)
    } else if (name === 'template.md') {
      checkTemplate(audit, text)
      if (text !== templateMarkdown || !text.includes('未执行')) audit.fail('TEMPLATE', name)
    } else audit.compare(name, method, audit.json(name, text))
  }
  const manifest = members.get('manifest.json')
  if (manifest) {
    audit.compare('manifest.json', {
      format: 'an-genesis-method', version: 1, methodVersion: method.version, files: pins,
    }, audit.json('manifest.json', audit.read('manifest.json', manifest)))
  }
  return { ok: !audit.issues.length, issues: audit.issues }
}

export function inspectMethodZip(zip: Uint8Array, expected: MethodExpectation) {
  return inspectZip(zip, files => inspectMethod(files, expected))
}
