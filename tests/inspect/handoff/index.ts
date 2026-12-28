import { isHandoffInput, type HandoffInput } from '../../../contracts/handoff-input.ts'
import type { CsvTable } from '../../../contracts/csv.ts'
import { Audit, digest, type Entry } from './audit.ts'
import { checkCsv } from './csv.ts'
import { checkFieldText, validFieldPins } from './fields.ts'
import { inspectZip } from './archive.ts'
import { checkTemplate } from './method.ts'

export type { Entry, Finding } from './audit.ts'
export { inspectCsv } from './csv.ts'
export { inspectMethod, inspectMethodZip, type MethodExpectation } from './method.ts'

const pages = ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'] as const
const documents = [...pages, 'workflow.json'] as const

export type HandoffExpectation = {
  // Supply these from the approved projection and receipt, never from the inspected file.
  input: HandoffInput
  snapshotId: string
  generatedAt?: string
  forbidden: readonly string[]
  templateForbidden?: readonly string[]
  csv?: CsvTable
  // Independent, exact UTF-8 text for the five reader-facing files. A typed
  // CSV expectation supplements the text check, it cannot replace it.
  documents?: Partial<Record<typeof pages[number], string>>
}

function inventory(input: HandoffInput) {
  const entries: object[] = []
  const paths: string[] = [...documents, 'manifest.json']
  const external: { code: string, version: number, status: 'external' }[] = []
  const missing: { code: string, version: number, slot: number }[] = []
  const unselected: typeof missing = []
  const included = new Map<string, { bytes: number, sha256: string }>()
  for (const source of input.sources) {
    const { code, version } = source
    if (source.kind === 'external') {
      const ref = { code, version, status: 'external' } as const
      external.push(ref)
      entries.push(ref)
    } else if (source.kind === 'managed') {
      for (const [index, file] of source.files.entries()) {
        const ref = { code, version, slot: index + 1 }
        entries.push({ ...ref, ...file })
        if (file.status === 'included') {
          const path = 'files/' + String(included.size + 1).padStart(6, '0') + '.bin'
          included.set(path, { bytes: file.bytes, sha256: file.sha256 })
          paths.push(path)
        } else if (file.status === 'missing') missing.push(ref)
        else unselected.push(ref)
      }
    }
  }
  return { entries, paths, external, missing, unselected, included }
}

function checkWorkflow(audit: Audit, text: string, input: HandoffInput, externalFiles: object[],
  templateForbidden: readonly string[] = []) {
  const { asOf, steps, ...execution } = input.process
  const decisions: object[] = []
  const ordered = steps.map((row, i) => {
    const { decision, reason, next } = row
    if (decision || reason || next) {
      decisions.push({ step: i + 1, ...(decision && { decision }), ...(reason && { reason }), ...(next && { next }) })
    }
    return { order: i + 1, ...row, ...input.graph?.[i] }
  })
  const actual = audit.json('workflow.json', text)
  if (templateForbidden.length && actual && typeof actual === 'object' && 'method' in actual && actual.method) {
    audit.scan('workflow.json/method', JSON.stringify(actual.method), templateForbidden)
  }
  audit.compare('workflow.json', {
    format: 'eln-handoff', formatVersion: 1, asOf, method: input.method ?? null, execution,
    steps: ordered, decisions, externalFiles, runs: input.runs, measurements: input.measurements,
    analyses: input.analyses, sources: input.sources, ...(input.fields && { fields: input.fields }),
  }, actual)
}

function manifest(input: HandoffInput, entries: object[]) {
  return { format: 'eln-handoff-manifest', formatVersion: 1, asOf: input.process.asOf, entries }
}

/** D06 structure and approved facts only. A draft cannot establish full document verification. */
export function inspectHandoffDraft(draft: { workflowJson: string, manifestDraft: unknown, paths: readonly string[] },
  input: HandoffInput, forbidden: readonly string[] = []) {
  const audit = new Audit(forbidden)
  if (!isHandoffInput(input) || !validFieldPins(input)) audit.fail('INVALID_EXPECTATION', 'input')
  else {
    const { entries, paths, external } = inventory(input)
    audit.scan('workflow.json', draft.workflowJson)
    checkWorkflow(audit, draft.workflowJson, input, external)
    audit.compare('paths', paths, draft.paths)
    audit.compare('manifestDraft', manifest(input, [
      ...documents.map(path => ({ path, status: 'included' })), ...entries,
    ]), draft.manifestDraft)
  }
  return { ok: !audit.issues.length, issues: audit.issues }
}

function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
}

/**
 * Gate formal verification on result.fullyVerified. result.ok only reports
 * checks possible with the supplied evidence. When unpinned is nonempty,
 * obtain those texts independently and rerun before claiming full coverage.
 */
export function inspectHandoff(files: Iterable<Entry>, expected: HandoffExpectation) {
  const { input, snapshotId, forbidden } = expected
  const audit = new Audit(forbidden)
  if (!isHandoffInput(input) || !validFieldPins(input) || !snapshotId.trim()) {
    audit.fail('INVALID_EXPECTATION', 'input')
    return { ok: false, fullyVerified: false, issues: audit.issues }
  }
  const pins = { ...expected.documents }
  const unpinned = pages.filter(page => typeof pins[page] !== 'string')
  const { paths, entries, external, missing, unselected, included } = inventory(input)
  const data = audit.members(files, paths)
  const checked: object[] = []
  for (const path of documents) {
    const bytes = data.get(path)
    checked.push({ path, status: 'included', ...(bytes && digest(bytes)) })
    if (!bytes) continue
    if (path === 'workflow.json') {
      const text = audit.read(path, bytes)
      checkWorkflow(audit, text, input, external, expected.templateForbidden)
    } else {
      const text = audit.read(path, bytes, path === 'template.md' ? expected.templateForbidden : [])
      const pinned = pins[path]
      if (pinned !== undefined && pinned !== text) audit.fail('DOCUMENT', path)
      if (path === 'runs.csv') checkCsv(audit, text, expected.csv, input)
      else checkFieldText(audit, path, text, input)
      if (path === 'template.md') {
        checkTemplate(audit, text)
        if (!input.method && !text.includes('未提供')) audit.fail('TEMPLATE', path)
        if (input.method && !text.includes('未执行')) audit.fail('TEMPLATE', path)
      }
    }
  }
  for (const [path, pin] of included) {
    const bytes = data.get(path)
    if (!bytes) continue
    audit.compare(path, pin, digest(bytes))
    // Raw originals remain byte-for-byte pinned even when no canary is available.
    if (forbidden.length) {
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (forbidden.some(word => buffer.includes(word) || buffer.includes(word, 0, 'utf16le'))) audit.fail('LEAK', path)
    }
  }
  const raw = data.get('manifest.json')
  if (raw) {
    const actual = audit.json('manifest.json', audit.read('manifest.json', raw))
    const time = actual && typeof actual === 'object' && 'generatedAt' in actual ? actual.generatedAt : undefined
    if (!instant(time) || Date.parse(time) < Date.parse(input.process.asOf)) audit.fail('VERSION', 'manifest.json/generatedAt')
    audit.compare('manifest.json', {
      ...manifest(input, [...checked, ...entries]), snapshotId, generatedAt: expected.generatedAt ?? time,
    }, actual)
  }
  const ok = audit.issues.length === 0
  return { ok, fullyVerified: ok && unpinned.length === 0, issues: audit.issues, external, missing, unselected, unpinned }
}

/** Use inspectHandoffZip(zip, expected).fullyVerified for the complete ZIP and text check. */
export function inspectHandoffZip(zip: Uint8Array, expected: HandoffExpectation) {
  const result = inspectZip(zip, files => inspectHandoff(files, expected))
  return 'fullyVerified' in result ? result : { ...result, fullyVerified: false }
}
