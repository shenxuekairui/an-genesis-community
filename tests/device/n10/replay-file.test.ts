import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { blankReplay, checkReplay, checkReplayFile } from './check-replay.ts'

function unobserved(value: unknown): boolean {
  return value === null || (typeof value === 'object' && Object.values(value).every(unobserved))
}

test('a new worksheet supplies no observation or implied device result', () => {
  const blank = blankReplay()
  expect(blank.mode).toBeNull()
  expect(blank.rounds.map(r => [r.fault, r.round])).toEqual(
    ['createSource', 'midPut', 'uploadOriginal'].flatMap(f => [1, 2, 3].map(n => [f, n])))
  for (const row of blank.rounds) {
    expect(row.slots).toHaveLength(2)
    expect(row.slots[0]).not.toBe(row.slots[1])
    const { fault: _, round: __, ...observed } = row
    expect(unobserved(observed)).toBe(true)
  }
  expect(Object.values(blank.reusedKey).every(v => v === null)).toBe(true)
  expect(Object.values(blank.rateLimit).every(v => v === null)).toBe(true)
  expect(checkReplay(blank).exitCode).toBe(2)
})

test('the local reader rejects ambiguous or incomplete evidence and never prints the input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eln-replay-observation-'))
  const file = join(dir, 'private-marker.json')
  try {
    const empty = JSON.stringify({ mode: 'simulation', rounds: [],
      rateLimit: { code: 'NOT_OBSERVED', status: 0, sourceKey: 2, retryKey: 2,
        waitedMs: 0, retryAfterSeconds: 0, visible: false },
      reusedKey: { code: 'NOT_OBSERVED', status: 0, draft: 1, sourceKey: 1, bodyChanged: false } })
    writeFileSync(file, empty, { flag: 'wx' })
    expect(checkReplayFile(file)).toEqual(checkReplay(JSON.parse(empty)))
    expect(checkReplayFile(file).exitCode).toBe(1)
    const invalid = { exitCode: 2, reason: 'INVALID_REPLAY_INPUT' }
    for (const value of [Buffer.from([0xc3, 0x28]), '\uFEFF' + empty, '{"mo\\u0064e":"private-marker",' + empty.slice(1),
      JSON.stringify(blankReplay()), '{"private-marker":true}']) {
      writeFileSync(file, value)
      expect(checkReplayFile(file)).toEqual(invalid)
    }
    expect(checkReplayFile(join(dir, 'absent'))).toEqual(invalid)
  } finally {
    try { unlinkSync(file) } finally { rmdirSync(dir) }
  }
})
