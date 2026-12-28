// Offline, read-only. Only the coordinator supplies files. No discovery,
// extraction, links, production renderers, account access or human scoring.
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { isDeepStrictEqual as same } from 'node:util'

const commands = {
  handoff: ['handoff.zip', 'handoff-pins.json', 'case.json'],
  method: ['method.zip', 'method-pins.json'],
  plan: ['plan-reads.json', 'method-pins.json'],
  fragments: ['observations.json', 'fixture.json'],
}
const named = (v) => typeof v === 'string' && v.trim().length > 0
const markers = (v) => Array.isArray(v) && v.length > 0 && v.every(named)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const field = (v) => v && typeof v === 'object' && !Array.isArray(v)
const sameSource = (a, b) => a.code === b?.code && a.version === b?.version
const reference = (p) => field(p) && /^S-\d{1,12}$/.test(p.code) && Number.isInteger(p.version) && p.version > 0
const history = ['E-018', 'L-18', 'NMR_L18']

async function bytes(path) {
  if (!named(path) || /^[\\/]{2}|^[a-z][a-z\d+.-]+:/i.test(path)) throw Error('LOCAL_FILE_REQUIRED')
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error('FILE_LIMIT')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

async function json(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await bytes(path))
  const value = JSON.parse(text)
  if (!field(value)) throw Error('INVALID_INPUT')
  return value
}

// D1, S2 and F1 are exercise labels, not guaranteed archive IDs. Bind them
// to independent, versioned expectations. Never infer a source from a name.
function exercise(input, key, result) {
  const { records, sources, decisionStep, missing } = key
  const labels = ['S2', 'S4', 'S5', 'F1', 'F2']
  if (!field(records) || !field(sources) || !Number.isInteger(decisionStep) || decisionStep < 1 ||
      !labels.every(label => reference(sources[label])) ||
      new Set(labels.map(label => sources[label].code)).size !== labels.length ||
      !reference(missing) || !Number.isInteger(missing.slot) || missing.slot < 1) {
    throw Error('INVALID_CASE_KEY')
  }
  const flow = input.process
  const codes = [records.A, records.B, records.C]
  if (!codes.every(named) || new Set(codes).size !== 3) throw Error('INVALID_CASE_KEY')
  const series = codes.map(code => flow.records.find(record => record.code === code))
  const runs = codes.map(code => input.runs.find(run => run.records.includes(code))?.code)
  const returns = series.flatMap(record => record?.events.filter(e => e.kind === 'return') ?? [])
  const step = flow.steps[decisionStep - 1]
  const refs = flow.records.filter(record => step?.records.includes(record.code))
    .flatMap(record => [record, ...record.events].flatMap(entry => entry.evidence))
  const linked = (label) => refs.some(ref => sameSource(ref, sources[label]))
  const bRefs = [
    ...series[1]?.evidence ?? [],
    ...series[1]?.events.flatMap(event => event.evidence) ?? [],
    ...input.measurements.filter(row => row.record === records.B).flatMap(row => row.sources),
  ]
  const externalOnB = (label) => result.external.some(ref => sameSource(ref, sources[label])) &&
    bRefs.some(ref => sameSource(ref, sources[label]))
  return {
    threeSeriesRuns: runs.every(named) && new Set(runs).size === 3 &&
      series.every(row => row?.occurred.localDate === '2026-12-22' && row.execution === 'ended'),
    oneReturnOnB: returns.length === 1 && !!series[1]?.events.includes(returns[0]) &&
      returns[0].occurred.localDate === '2026-12-23',
    decisionAndReasonOnB: !!step && step.records.includes(records.B) && named(step.decision) && named(step.reason),
    threeDecisionReferences: ['S2', 'S4', 'S5'].every(linked),
    F1ExternalOnB: externalOnB('F1'),
    F2ExternalOnB: externalOnB('F2'),
    missingSlot: result.missing.some(ref => sameSource(ref, missing) && ref.slot === missing.slot),
    outstandingWorkListed: flow.gaps.length > 0 || flow.todos.length > 0,
    hasMethod: !!input.method,
  }
}

async function handoff(zip, expected, mapping) {
  const { inspectHandoffZip } = await import('../../inspect/handoff/index.ts')
  if (!markers(expected.forbidden)) throw Error('PRIVATE_MARKERS_REQUIRED')
  const extra = expected.templateForbidden ?? []
  if (!Array.isArray(extra) || !extra.every(named)) throw Error('INVALID_MARKERS')
  const report = inspectHandoffZip(zip, { ...expected, templateForbidden: [...history, ...extra] })
  const out = { sha256: sha256(zip), issues: report.issues, fullyVerified: report.fullyVerified }
  if (!report.ok) return { ...out, status: '失败' }
  // Inventory comes from G33's verified comparison with the approved projection.
  const { external, missing, unselected, unpinned } = report
  const included = expected.input.sources.flatMap(source => source.kind !== 'managed' ? [] :
    source.files.flatMap((file, i) => file.status === 'included' ?
      [{ code: source.code, version: source.version, slot: i + 1 }] : []))
  const result = { ...out, unpinned, external, missing, unselected, included }
  if (!report.fullyVerified) return { ...result, status: '证据不足' }
  const checks = exercise(expected.input, mapping, report)
  checks.attachedAndUnselected = included.length > 0 && unselected.length > 0
  checks.typedCsv = !!expected.csv
  checks.templateMarkers = markers(extra)
  checks.pinnedGenerationTime = named(expected.generatedAt)
  return { ...result, checks, status: Object.values(checks).every(Boolean) ? '工具核对一致' : '场景覆盖不足' }
}

async function method(zip, expected) {
  const { inspectMethodZip } = await import('../../inspect/handoff/index.ts')
  if (!markers(expected.forbidden) || !named(expected.templateMarkdown)) throw Error('METHOD_PINS_REQUIRED')
  const report = inspectMethodZip(zip, { ...expected, forbidden: [...history, ...expected.forbidden] })
  return { sha256: sha256(zip), issues: report.issues, status: report.ok ? '工具核对一致' : '失败' }
}

// Check the POST receipt and both actual product reads. A method ZIP alone
// cannot prove that a plan was created, reopened or showed zero runs.
async function plan(reads, expected) {
  const { isWorkflowDetail } = await import('../../../contracts/workflows.ts')
  const { exportableMethod } = await import('../../../contracts/workflow-method.ts')
  const { Audit } = await import('../../inspect/handoff/audit.ts')
  const { receipt, first, reopened, template, groups, firstRuns, reopenedRuns } = reads
  if (!exportableMethod(expected.method) || !markers(expected.forbidden)) throw Error('METHOD_PINS_REQUIRED')
  if (!isWorkflowDetail(template) || !isWorkflowDetail(first) || !isWorkflowDetail(reopened) ||
      !field(receipt) || !Number.isInteger(groups) || groups < 1 || groups > 20 ||
      !Number.isInteger(firstRuns) || !Number.isInteger(reopenedRuns)) throw Error('INVALID_PLAN_EVIDENCE')
  const audit = new Audit([...history, ...expected.forbidden])
  audit.scan('new-plan', JSON.stringify(first))
  const checks = {
    methodVersion: template.method?.kind === 'template' && same(template.method.snapshot, expected.method),
    newIdentity: first.workflowId !== template.workflowId && first.code !== template.code,
    firstRevision: first.version === 1 && same(receipt, { workflowId: first.workflowId, version: 1 }),
    sameOnReopen: same(first, reopened),
    pinnedMethod: first.method?.kind === 'plan' && first.method.code === template.code &&
      first.method.groups === groups && same(first.method.snapshot, expected.method) &&
      same(first.method.experiments ?? [], template.method?.experiments ?? []),
    noHistory: first.steps.length === groups * expected.method.steps.length &&
      first.steps.every(step => step.state === 'planned' && step.recordRefs.length === 0) &&
      first.gaps.length === 0 && first.todos.length === 0 && audit.issues.length === 0,
    zeroDisplayedRuns: firstRuns === 0 && reopenedRuns === 0,
  }
  return { checks, issues: audit.issues, status: Object.values(checks).every(Boolean) ? '工具核对一致' : '失败' }
}

async function main([mode, ...files]) {
  if (!Object.hasOwn(commands, mode) || files.length !== commands[mode].length) {
    return { status: '未测', usage: commands }
  }
  const pins = await json(files[1])
  if (mode === 'fragments') {
    const { scoreFragments } = await import('./fragments.mjs')
    return scoreFragments(await json(files[0]), pins)
  }
  if (mode === 'handoff') return handoff(await bytes(files[0]), pins, await json(files[2]))
  if (mode === 'method') return method(await bytes(files[0]), pins)
  return plan(await json(files[0]), pins)
}

const args = process.argv.slice(2)
let result
try {
  result = await main(args)
} catch (error) {
  const missing = error?.code === 'ENOENT' || error?.code === 'ERR_MODULE_NOT_FOUND'
  const reason = missing ? '缺少文件或离线依赖' : '输入、文件或核对过程异常'
  result = { status: missing ? '未测' : '失败', reason }
}
console.log(JSON.stringify({
  mode: Object.hasOwn(commands, args[0]) ? args[0] : null,
  tool: result,
  reader: '未测，须另记无账号真人结果',
  device: '未测，须另记跨端现场证据',
}, null, 2))
process.exitCode = result.status === '工具核对一致' ? 0 : result.status === '失败' ? 1 : 2
