// AC35 field observations only. The three-page scenario fixture is a separate
// protocol example. This command never contacts a phone or an account.
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { readSnapshotFile } from '../n13/cli.ts'

const closed = { additionalProperties: false }
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const alias = T.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const fingerprint = T.Object({
  bytes: count, sha256: T.String({ minLength: 64, maxLength: 64, pattern: '^[0-9a-fA-F]{64}$' }),
}, closed)
const state = T.Union([T.Literal('pending'), T.Literal('verified')])
const slot = T.Object({
  file: alias, initial: state, final: state, device: fingerprint, receipt: fingerprint, windows: fingerprint,
}, closed)
const faults = ['createSource', 'midPut', 'uploadOriginal'] as const
const interval = T.Tuple([count, count])
const timing = T.Object({
  notBeforeMs: count, claimedMs: count, manual: interval, background: interval, reconnect: interval,
}, closed)
const round = T.Object({
  fault: T.Union(faults.map(f => T.Literal(f))), round: count,
  draft: alias, operation: alias, retryOperation: alias, sourceKey: alias, source: alias, finalSource: alias,
  record: alias, linkSource: alias, sources: count, records: count, links: count,
  sourceVersion: count, recordVersion: count, responseLost: T.Boolean(), partialReportedSynced: T.Boolean(),
  background: T.Boolean(), manual: T.Boolean(), reconnect: T.Boolean(),
  timing, received: T.Union([count, T.Null()]), slots: T.Array(slot, { maxItems: 32 }),
}, closed)
const response = { status: count, code: T.String({ pattern: '^[A-Z_]{1,64}$' }) }
const evidence = T.Object({
  mode: T.Union([T.Literal('device'), T.Literal('simulation')]),
  rounds: T.Array(round, { maxItems: 32 }),
  reusedKey: T.Object({ ...response, draft: alias, sourceKey: alias, bodyChanged: T.Boolean() }, closed),
  rateLimit: T.Object({ ...response, sourceKey: alias, retryKey: alias,
    retryAfterSeconds: count, waitedMs: count, visible: T.Boolean() }, closed),
}, closed)

// Pins for the LF bytes of slots/a/sample.txt and slots/b/sample.txt. Never
// choose the expected order or digest from one of the three reported sides.
const originals = [
  { bytes: 54, sha256: 'c807ee3b16836b17fbd10d8ba47165c6f1a09c0569eee9d75269e4d4395ff7eb' },
  { bytes: 57, sha256: 'b3312eeee95326655577ee01ff470c9f0c2b51a68306b9073bf648cdb83871a3' },
] as const

const invalid = { exitCode: 2, reason: 'INVALID_REPLAY_INPUT' } as const

export function checkReplay(value: unknown) {
  if (!Check(evidence, value)) return invalid
  const { rounds, reusedKey, rateLimit } = value
  const issues = new Set<string>()
  const seen = new Set<string>()
  const drafts = new Set<number>(), operations = new Set<number>(), sources = new Set<number>()
  const records = new Set<number>(), files = new Set<number>(), sourceKeys = new Set<number>()
  for (const item of rounds) {
    const { fault, round, slots } = item
    // Only the normalized fault and ordinal can reach the diagnostic. Do
    // not include aliases, digests, input text or the name of the local file.
    const label = fault + '/' + round
    if (round < 1 || round > 3 || seen.has(label)) issues.add('ROUND_ID')
    if (round < 1 || round > 3) continue
    seen.add(label)
    const fail = (code: string) => issues.add(label + '/' + code)
    for (const [group, id] of [[drafts, item.draft], [operations, item.operation],
      [sourceKeys, item.sourceKey], [sources, item.source], [records, item.record]] as const) {
      if (group.has(id)) fail('REPEATED_OBJECT')
      group.add(id)
    }
    if (item.retryOperation !== item.operation) fail('OPERATION_CHANGED')
    if (item.source !== item.finalSource || item.source !== item.linkSource) fail('SOURCE_CHANGED')
    if (![item.sources, item.records, item.links, item.sourceVersion, item.recordVersion].every(n => n === 1)) {
      fail('OBJECT_COUNT_OR_VERSION')
    }
    if (!item.background || !item.manual || !item.reconnect) fail('RETRY_COVERAGE')
    const { notBeforeMs, claimedMs, manual, background, reconnect } = item.timing
    const attempts = [manual, background, reconnect]
    if (!notBeforeMs || claimedMs < notBeforeMs) fail('RETRY_BEFORE_DEADLINE')
    // One retry must already be underway at the claim. Pairwise overlap
    // with that retry alone can conceal a serial pair of contenders.
    const starts = attempts.map(([start]) => start)
    const commonEnd = Math.min(...attempts.map(([, end]) => end))
    if (Math.min(...starts) > claimedMs || Math.max(claimedMs, ...starts) >= commonEnd) fail('NO_OVERLAP')
    if (item.partialReportedSynced) fail('PREMATURE_DELIVERY')
    if (fault === 'midPut') {
      if (item.responseLost || item.received === null || item.received < 1 ||
          item.received >= originals[1].bytes) fail('PARTIAL_BODY')
    } else if (!item.responseLost || item.received !== null) fail('LOST_RECEIPT')
    if (slots.length !== 2) fail('SLOT_COUNT')
    for (const [index, current] of slots.entries()) {
      if (files.has(current.file)) fail('REPEATED_FILE')
      files.add(current.file)
      const expected = originals[index]
      if (!expected) continue
      const committed = fault === 'uploadOriginal' || (fault === 'midPut' && index === 0)
      if (current.initial !== (committed ? 'verified' : 'pending') || current.final !== 'verified') {
        fail('SLOT_STATE')
      }
      for (const side of ['device', 'receipt', 'windows'] as const) {
        const observed = current[side]
        if (observed.bytes !== expected.bytes || observed.sha256.toLowerCase() !== expected.sha256) {
          fail('SLOT_' + (index + 1) + '_' + side.toUpperCase())
        }
      }
    }
  }
  if (rounds.length !== 9 || seen.size !== 9) issues.add('ROUND_COVERAGE')
  if (reusedKey.status !== 409 || reusedKey.code !== 'OPERATION_REUSED' || !reusedKey.bodyChanged ||
      !rounds.some(item => item.draft === reusedKey.draft && item.sourceKey === reusedKey.sourceKey)) {
    issues.add('REUSED_KEY')
  }
  if (rateLimit.sourceKey !== rateLimit.retryKey || sourceKeys.has(rateLimit.sourceKey)) issues.add('RATE_LIMIT_KEY')
  if (rateLimit.status !== 429 || rateLimit.code !== 'RATE_LIMITED' || !rateLimit.visible ||
      rateLimit.waitedMs < 1000 * Math.max(1, rateLimit.retryAfterSeconds)) issues.add('BACKOFF')
  if (issues.size) return { exitCode: 1, reason: 'REPLAY_MISMATCH', issues: [...issues] }
  if (value.mode === 'simulation') return { exitCode: 2, reason: 'SIMULATION_ONLY' }
  return { exitCode: 0, reason: 'OFFLINE_REPLAY_CONSISTENT', rounds: seen.size, slots: files.size }
}

export function checkReplayFile(path: string) {
  const file = readSnapshotFile(path, 'after')
  return file.ok ? checkReplay(file.value) : invalid
}

// Only the scheduled fault and ordinal are known beforehand. In particular,
// never prefill a mode, alias, outcome, digest or expected server response.
export function blankReplay() {
  const empty = (properties: object) => Object.fromEntries(Object.keys(properties).map(key => [key, null]))
  const blankSlot = () => ({ ...empty(slot.properties), device: empty(fingerprint.properties),
    receipt: empty(fingerprint.properties), windows: empty(fingerprint.properties) })
  return {
    mode: null,
    rounds: faults.flatMap(fault => [1, 2, 3].map(n => ({
      ...empty(round.properties), fault, round: n, slots: [blankSlot(), blankSlot()],
      timing: { notBeforeMs: null, claimedMs: null, manual: [null, null], background: [null, null], reconnect: [null, null] },
    }))),
    reusedKey: empty(evidence.properties.reusedKey.properties),
    rateLimit: empty(evidence.properties.rateLimit.properties),
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--blank') {
    console.log(JSON.stringify(blankReplay(), null, 2))
  } else {
    const result = args.length === 1 && args[0] ? checkReplayFile(args[0]) : invalid
    console.log(JSON.stringify(result))
    process.exitCode = result.exitCode
  }
}
