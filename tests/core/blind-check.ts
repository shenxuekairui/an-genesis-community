import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../trial/blind/check.mjs', import.meta.url))
const inputs = {
  handoff: ['handoff.zip', 'handoff-pins.json', 'case.json'],
  method: ['method.zip', 'method-pins.json'],
  plan: ['plan-reads.json', 'method-pins.json'],
} as const
type Mode = keyof typeof inputs
const limit = 64 * 1024 * 1024

// Only these fixed labels may appear in diagnostics. Never forward paths,
// issue locations, CLI output, caller-supplied strings or child process errors.
const checks: Record<Mode, string[]> = {
  handoff: ['threeSeriesRuns', 'oneReturnOnB', 'decisionAndReasonOnB', 'threeDecisionReferences',
    'F1ExternalOnB', 'F2ExternalOnB', 'missingSlot', 'outstandingWorkListed', 'hasMethod',
    'attachedAndUnselected', 'typedCsv', 'templateMarkers', 'pinnedGenerationTime'],
  method: [],
  plan: ['methodVersion', 'newIdentity', 'firstRevision', 'sameOnReopen', 'pinnedMethod', 'noHistory', 'zeroDisplayedRuns'],
}
const issueCodes = ['INVALID_EXPECTATION', 'INVALID_ZIP', 'UNKNOWN_PATH', 'DUPLICATE_PATH', 'MISSING',
  'INVALID_TEXT', 'INVALID_JSON', 'NON_CANONICAL', 'UNEXPECTED', 'VERSION', 'MISMATCH',
  'LEAK', 'DIGEST', 'TEMPLATE', 'DOCUMENT', 'FORMULA', 'CSV']
const statuses = ['工具核对一致', '失败', '未测', '证据不足', '场景覆盖不足']

function fail(detail: string): never {
  const error = new Error('Blind check failed ' + detail)
  error.stack = error.message
  throw error
}

function row(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value)
}

function json(value: unknown) {
  if (!row(value)) throw new Error()
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > limit) throw new Error()
  return text
}

function archive(value: object) {
  if (!Buffer.isBuffer(value) || value.length > limit) throw new Error()
  return Buffer.from(value)
}

function invoke(cwd: string, mode: Mode) {
  return new Promise<{ exit: number | null, stdout: string }>(resolve => {
    // Run the real checker by absolute path. Only its explicit relative input
    // names are interpreted against cwd, including on Windows drive volumes.
    execFile(process.execPath, [cli, mode, ...inputs[mode]], {
      cwd, env: {}, windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    }, (error, stdout) => {
      const exit = error === null ? 0 : typeof error.code === 'number' && error.code !== 0 ? error.code : null
      resolve({ exit, stdout })
    })
  })
}

function assess(mode: Mode, exit: number | null, stdout: string, data: Buffer | string) {
  const result: unknown = JSON.parse(stdout)
  if (!row(result) || result.mode !== mode || !row(result.tool)) throw new Error()
  const tool = result.tool
  const status = statuses.find(item => item === tool.status) ?? '未知'
  const reason = ['缺少文件或离线依赖', '输入、文件或核对过程异常'].find(item => item === tool.reason)
  const reader = result.reader === '未测，须另记无账号真人结果'
  const device = result.device === '未测，须另记跨端现场证据'
  const actual: Record<string, unknown> = row(tool.checks) ? tool.checks : {}
  const unmet = checks[mode].filter(key => actual[key] !== true)
  const issues = Array.isArray(tool.issues) ? tool.issues : null
  const codes = issueCodes.filter(code => issues?.some(issue => row(issue) && issue.code === code))
  const digestMatches = typeof data === 'string' || tool.sha256 === createHash('sha256').update(data).digest('hex')
  const unpinned = Array.isArray(tool.unpinned) ? tool.unpinned : null
  const pinned = mode !== 'handoff' || (tool.fullyVerified === true && unpinned?.length === 0)
  const ok = exit === 0 && status === '工具核对一致' && reader && device && digestMatches &&
    pinned && issues?.length === 0 && unmet.length === 0
  const summary = JSON.stringify({
    mode, exit, status, reason, reader: reader ? '未测' : '异常', device: device ? '未测' : '异常',
    issues: issues?.length ?? null, codes,
    ...(mode !== 'method' && { passed: checks[mode].length - unmet.length, unmet }),
    ...(mode !== 'plan' && { digestMatches }),
    ...(mode === 'handoff' && { pinned, unpinned: unpinned &&
      ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'].filter(name => unpinned.includes(name)) }),
  })
  return { ok, summary }
}

export async function checkBlind(mode: Mode, payload: Buffer | object, expected: object, mapping?: object): Promise<void> {
  if (mode !== 'handoff' && mode !== 'method' && mode !== 'plan') fail('invalid mode')
  const created: string[] = []
  let directory: string | undefined
  let stage = 'input'
  let report: ReturnType<typeof assess>
  try {
    if (mode !== 'handoff' && mapping !== undefined) throw new Error()
    const data = mode === 'plan' ? json(payload) : archive(payload)
    const contents = [data, json(expected), ...(mode === 'handoff' ? [json(mapping)] : [])]
    stage = 'temporary files'
    directory = await mkdtemp(join(tmpdir(), 'eln-blind-'))
    for (const [i, name] of inputs[mode].entries()) {
      const path = join(directory, name)
      const file = await open(path, 'wx', 0o600)
      created.push(path)
      try { await file.writeFile(contents[i]!) } finally { await file.close() }
    }
    stage = 'checker process'
    const { exit, stdout } = await invoke(directory, mode)
    stage = 'checker output, exit=' + exit
    report = assess(mode, exit, stdout, data)
  } catch {
    fail(mode + ' ' + stage)
  } finally {
    if (directory) {
      const removed = await Promise.allSettled(created.map(path => unlink(path)))
      try { await rmdir(directory) } catch { fail(mode + ' cleanup') }
      if (removed.some(item => item.status === 'rejected')) fail(mode + ' cleanup')
    }
  }
  if (!report.ok) fail(report.summary)
  console.log('Blind check ' + report.summary)
}
