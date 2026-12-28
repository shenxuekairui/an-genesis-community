import { execFile } from 'node:child_process'
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Fixture } from './fixture.ts'

export type FragmentAttempt = {
  ms: number, actions: number, corrections: number
  outcome: 'opened' | 'timeout' | 'unavailable' | 'interrupted' | 'not-found'
  recordId: string | null, returned: boolean | null
}

const cli = fileURLToPath(new URL('../trial/blind/check.mjs', import.meta.url))
const names = ['observations.json', 'fixture.json']
const context = { surface: 'windows', mode: 'simulation' } as const
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
function row(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && !!value && !Array.isArray(value)
}

function fail(stage: string): never {
  const error = new Error('G35 windows simulation failed: ' + stage)
  error.stack = error.message
  throw error
}

// Do not serialize caller objects, file IDs, search terms or the browser
// environment. An early stop leaves the outstanding questions unmeasured.
function inputs(attempts: FragmentAttempt[], fixture: Fixture) {
  function pins(items: Fixture['targets']) {
    if (!Array.isArray(items) || items.length !== 10) throw new Error()
    return Array.from(items, ({ recordId }) => {
      if (!id(recordId)) throw new Error()
      return { recordId: recordId.toLowerCase() }
    })
  }
  const targets = pins(fixture.targets), interference = pins(fixture.interference)
  if (new Set([...targets, ...interference].map(r => r.recordId)).size !== 20 ||
      !Array.isArray(attempts) || attempts.length > 10) throw new Error()
  const observations = Array.from({ length: 10 }, (_, i) => {
    const attempt = attempts[i]
    if (attempt == null) return null
    const { ms, actions, corrections, outcome, recordId, returned } = attempt
    if (!count(ms) || !count(actions) || !count(corrections) ||
        !['opened', 'timeout', 'unavailable', 'interrupted', 'not-found'].includes(outcome) ||
        (outcome === 'opened' ? !id(recordId) : recordId !== null) ||
        (returned !== null && typeof returned !== 'boolean')) throw new Error()
    return { ms, actions, corrections, outcome, recordId, returned }
  })
  return { form: { ...context, attempts: observations }, pins: { targets, interference } }
}

function invoke(cwd: string) {
  return new Promise<{ exit: number | null, stdout: string }>(resolve => {
    execFile(process.execPath, [cli, 'fragments', ...names], {
      cwd, env: {}, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024, encoding: 'utf8',
    }, (error, stdout) => {
      const exit = !error ? 0 : typeof error.code === 'number' && !error.killed ? error.code : null
      resolve({ exit, stdout })
    })
  })
}

function assess({ form, pins }: ReturnType<typeof inputs>, exit: number | null, stdout: string) {
  const reply: unknown = JSON.parse(stdout)
  if (!row(reply) || reply.mode !== 'fragments' || !row(reply.tool) ||
      reply.reader !== '未测，须另记无账号真人结果' || reply.device !== '未测，须另记跨端现场证据') throw new Error()
  const { surface, mode, status, raw, found, within15s, foreign, restored, returnChecks } = reply.tool
  if (surface !== context.surface || mode !== context.mode || !Array.isArray(raw) ||
      typeof status !== 'string' || !['失败', '场景覆盖不足', '证据不足', '未测'].includes(status) ||
      exit !== (status === '失败' ? 1 : 2)) throw new Error()
  // Bind every CLI result to its actual question. Never copy unchecked CLI
  // fields into a diagnostic, even when the attempt opened another space.
  let seen = 0
  const tasks = form.attempts.map((attempt, i) => {
    const task = i + 1
    if (!attempt) return { task, outcome: '未测' }
    const { ms, actions, corrections, outcome, returned } = attempt
    const result: unknown = raw[seen++]
    const actual = attempt.recordId?.toLowerCase()
    const correct = actual === pins.targets[i]!.recordId
    const failure = pins.interference.some(item => item.recordId === actual) ? 'foreign' :
      outcome !== 'opened' ? outcome : !correct ? 'wrong' : ms > 15_000 ? 'slow' : null
    if (!row(result) || result.task !== task || result.actions !== actions || result.corrections !== corrections ||
        result.seconds !== ms / 1000 || result.correct !== correct || result.failure !== failure ||
        result.returned !== returned) throw new Error()
    return { task, ms, seconds: result.seconds, actions, corrections, outcome, correct, failure, returned }
  })
  if (seen !== raw.length || !count(found) || found !== tasks.filter(t => t.failure === null).length ||
      foreign !== tasks.some(t => t.failure === 'foreign') ||
      within15s !== (seen === 10 && !foreign ? found >= 8 : null) ||
      restored !== tasks.filter(t => t.returned === true).length ||
      returnChecks !== tasks.filter(t => typeof t.returned === 'boolean').length) throw new Error()
  // Exit 2 is required for simulation. It can also conceal omitted return
  // checks or wrong openings even when eight questions met the time limit.
  const simulationPassed = status === '场景覆盖不足' && within15s === true && restored === 10 && tasks.every(t => t.correct)
  return { ...context, exit, status, reader: '未测', device: '未测', tasks,
    found, within15s, foreign, restored, returnChecks, simulationPassed }
}

export async function scoreDesktopFragments(attempts: FragmentAttempt[], fixture: Fixture): Promise<void> {
  let stage = 'input'
  let directory: string | undefined
  const created: string[] = []
  let summary: ReturnType<typeof assess>
  try {
    const data = inputs(attempts, fixture)
    stage = 'temporary files'
    directory = await mkdtemp(join(tmpdir(), 'eln-fragments-'))
    for (const [i, content] of [data.form, data.pins].entries()) {
      const path = join(directory, names[i]!)
      const file = await open(path, 'wx', 0o600)
      created.push(path)
      try { await file.writeFile(JSON.stringify(content)) } finally { await file.close() }
    }
    stage = 'checker process'
    const { exit, stdout } = await invoke(directory)
    stage = 'checker response, exit=' + exit
    summary = assess(data, exit, stdout)
  } catch {
    fail(stage)
  } finally {
    if (directory) {
      const removed = await Promise.allSettled(created.map(path => unlink(path)))
      try { await rmdir(directory) } catch { fail('cleanup') }
      if (removed.some(result => result.status === 'rejected')) fail('cleanup')
    }
  }
  console.log(JSON.stringify(summary))
  if (!summary.simulationPassed) {
    const errors = summary.tasks.filter(t => !t.correct || !t.returned || t.failure)
      .map(t => t.task + '/' + (t.failure ?? (t.returned === false ? 'not-restored' : 'unchecked')))
    fail(summary.status + ', found=' + summary.found + ', tasks=' + errors.join(','))
  }
}
