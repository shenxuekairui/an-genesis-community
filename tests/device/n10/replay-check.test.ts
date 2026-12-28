import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { checkReplay } from './check-replay.ts'

const a = readFileSync(new URL('../slots/a/sample.txt', import.meta.url))
const b = readFileSync(new URL('../slots/b/sample.txt', import.meta.url))

function fingerprint(bytes: Buffer) {
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function slot(file: number, initial: 'pending' | 'verified', bytes: Buffer) {
  return { file, initial, final: 'verified', device: fingerprint(bytes),
    receipt: fingerprint(bytes), windows: fingerprint(bytes) }
}

function interval(start: number, end: number): [number, number] {
  return [start, end]
}

// Only exercise the input branches in memory. Never write an observation file.
function sample(mode: 'device' | 'simulation' = 'device') {
  const faults = ['createSource', 'midPut', 'uploadOriginal'] as const
  const rounds = faults.flatMap((fault, group) => [1, 2, 3].map(round => {
    const i = group * 3 + round
    const operation = 28170 + i, source = 38170 + i
    return {
      fault, round, draft: 18170 + i, operation, retryOperation: operation, sourceKey: 68170 + i, source,
      finalSource: source, record: 48170 + i, linkSource: source,
      sources: 1, records: 1, links: 1, sourceVersion: 1, recordVersion: 1,
      responseLost: fault !== 'midPut', partialReportedSynced: false,
      background: true, manual: true, reconnect: true,
      timing: {
        notBeforeMs: 1000, claimedMs: 1010,
        manual: interval(1000, 1020), background: interval(1011, 1030), reconnect: interval(1012, 1040),
      },
      received: fault === 'midPut' ? [1, 28, 56][round - 1]! : null,
      slots: [
        slot(58170 + 2 * i - 1, fault === 'createSource' ? 'pending' : 'verified', a),
        slot(58170 + 2 * i, fault === 'uploadOriginal' ? 'verified' : 'pending', b),
      ],
    }
  }))
  const { draft, sourceKey } = rounds[1]!
  return {
    mode, rounds,
    reusedKey: { status: 409, code: 'OPERATION_REUSED', draft, sourceKey, bodyChanged: true },
    rateLimit: { status: 429, code: 'RATE_LIMITED', sourceKey: 78171, retryKey: 78171,
      retryAfterSeconds: 3, waitedMs: 3000, visible: true },
  }
}

const marker = 'SYNTHETIC_PRIVATE_MARKER'

function inspect(value: unknown) {
  const result = checkReplay(value)
  // Assert on scalars so even a failing privacy check won't print the input.
  const output = JSON.stringify(result)
  expect(typeof result.reason === 'string' && result.reason.trim().length > 0).toBe(true)
  expect(/SYNTHETIC_PRIVATE_MARKER|[a-f0-9]{64}|[1-7]81[78]\d/i.test(output)).toBe(false)
  return result.exitCode
}

type Sample = ReturnType<typeof sample>

function mismatch(name: string, change: (value: Sample) => void) {
  test(name, () => {
    const value = sample()
    change(value)
    expect(inspect(value)).toBe(1)
  })
}

test('nine independent pairs include both partial PUT boundaries and the exact backoff', () => {
  expect([a.length, b.length]).toEqual([54, 57])
  expect(inspect(sample())).toBe(0)
  const reordered = sample()
  reordered.rounds.reverse()
  // Independent alias namespaces may use the same positive numbers.
  for (const row of reordered.rounds) row.record = row.draft
  reordered.rateLimit.waitedMs++
  expect(inspect(reordered)).toBe(0)
})

test('a simulation cannot pass or hide a delivery violation', () => {
  const value = sample('simulation')
  expect(inspect(value)).toBe(2)
  value.rounds[8]!.records++
  expect(inspect(value)).toBe(1)
  const early = sample('simulation')
  early.rounds[6]!.timing.claimedMs = 1041
  expect(inspect(early)).toBe(1)
})

test('missing observations and the three-page scenario aggregate cannot stand in for rounds', () => {
  const aggregate = { sourceCountAfter3Retries: 1, slotCountAfter3Retries: 3, targetLinkCountAfter3Retries: 1 }
  for (const input of [null, {}, aggregate, { ...sample(), rounds: aggregate }, { ...sample(), mode: 'unknown' }]) {
    expect(inspect(input)).toBe(2)
  }
})

test('required observations cannot be inferred from totals or coerced from strings', () => {
  for (const change of [
    (v: Sample) => Reflect.deleteProperty(v.rounds[2]!, 'manual'),
    (v: Sample) => Reflect.deleteProperty(v.rounds[2]!, 'sourceKey'),
    (v: Sample) => Reflect.deleteProperty(v.rounds[2]!, 'timing'),
    (v: Sample) => Reflect.deleteProperty(v.rounds[5]!.timing, 'reconnect'),
    (v: Sample) => Reflect.deleteProperty(v.reusedKey, 'bodyChanged'),
    (v: Sample) => Reflect.deleteProperty(v.rateLimit, 'retryKey'),
    (v: Sample) => Reflect.deleteProperty(v.rounds[3]!, 'received'),
    (v: Sample) => Reflect.deleteProperty(v.rounds[7]!.slots[0]!, 'receipt'),
    (v: Sample) => Object.assign(v.rounds[4]!, { partialReportedSynced: 'false' }),
    (v: Sample) => Object.assign(v.rateLimit, { waitedMs: '3000' }),
  ]) {
    const value = sample()
    change(value)
    expect(inspect(value)).toBe(2)
  }
})

test('no incomplete run or extra slot qualifies as a nine-round two-slot observation', () => {
  for (const change of [
    (v: Sample) => v.rounds.pop(),
    (v: Sample) => v.rounds[4]!.slots.pop(),
    (v: Sample) => v.rounds[7]!.slots.push(slot(58199, 'verified', a)),
  ]) {
    const value = sample()
    change(value)
    expect([1, 2]).toContain(inspect(value))
  }
})

mismatch('a repeated fault/round pair cannot cover an absent one', v => { v.rounds[5]!.round = 2 })
mismatch('three rounds of each fault are required even when there are nine total', v => {
  v.rounds[8]!.fault = 'midPut'
  v.rounds[8]!.responseLost = false
  v.rounds[8]!.received = 30
  v.rounds[8]!.slots[1]!.initial = 'pending'
})

for (const key of ['draft', 'record', 'operation', 'source', 'sourceKey'] as const) {
  mismatch('reused ' + key + ' across fault modes even when each round is internally consistent', v => {
    const row = v.rounds[8]!
    row[key] = v.rounds[0]![key]
    row.retryOperation = row.operation
    row.linkSource = row.finalSource = row.source
  })
}
mismatch('file aliases cannot repeat within one pair', v => {
  const slots = v.rounds[0]!.slots
  slots[1]!.file = slots[0]!.file
})
mismatch('file aliases cannot repeat across rounds or positions', v => {
  v.rounds[8]!.slots[1]!.file = v.rounds[0]!.slots[0]!.file
})
for (const key of ['retryOperation', 'finalSource', 'linkSource'] as const) {
  mismatch('wrong ' + key + ' despite correct totals and unique aliases', v => { v.rounds[2]![key] = 38184 })
}
mismatch('two records linked to each other’s source preserve the complete set of aliases', v => {
  const first = v.rounds[1]!, last = v.rounds[8]!
  first.linkSource = last.source
  last.linkSource = first.source
})
for (const key of ['sources', 'records', 'links', 'sourceVersion', 'recordVersion'] as const) {
  mismatch('unexpected duplicate or revision for ' + key, v => { v.rounds[7]![key]++ })
}
for (const key of ['background', 'manual', 'reconnect'] as const) {
  mismatch('missing concurrent trigger ' + key, v => { v.rounds[3]![key] = false })
  test(key + ' may claim exactly at the deadline with one millisecond of common overlap', () => {
    const value = sample()
    const t = value.rounds[7]!.timing
    t.claimedMs = t.notBeforeMs
    t.manual = interval(1001, 1010)
    t.background = interval(1001, 1011)
    t.reconnect = interval(1001, 1012)
    t[key] = interval(1000, 1002)
    expect(inspect(value)).toBe(0)
  })
}
mismatch('three sequential attempts with all three flags set do not establish contention', v => {
  const t = v.rounds[8]!.timing
  t.background = interval(1021, 1030)
  t.reconnect = interval(1031, 1040)
})
mismatch('two retries touching the same sender at separate times are not a three-way race', v => {
  const t = v.rounds[0]!.timing
  t.manual = interval(1000, 1100)
  t.background = interval(1011, 1020)
  t.reconnect = interval(1030, 1040)
})
mismatch('touching endpoints do not give the three attempts any common duration', v => {
  v.rounds[4]!.timing.reconnect[0] = 1020
})
mismatch('the three attempts overlap only before the lease takes effect', v => {
  v.rounds[0]!.timing.claimedMs = 1020
})
mismatch('all attempts started after the claimed lease so none could have acquired it', v => {
  v.rounds[2]!.timing.manual[0] = 1011
})
mismatch('the lease was acquired one millisecond before backoff expired', v => {
  v.rounds[5]!.timing.notBeforeMs = 1011
})
mismatch('a zero duration attempt cannot establish a race', v => {
  v.rounds[6]!.timing.background = interval(1013, 1013)
})
mismatch('a partial delivery was shown as synced', v => { v.rounds[4]!.partialReportedSynced = true })

for (const [index, fault] of [[0, 'createSource'], [3, 'midPut'], [6, 'uploadOriginal']] as const) {
  mismatch(fault + ' with the wrong response state', v => {
    const row = v.rounds[index]!
    row.responseLost = !row.responseLost
  })
  for (const position of [0, 1]) {
    mismatch(fault + ' with the wrong initial state of slot ' + (position + 1), v => {
      const file = v.rounds[index]!.slots[position]!
      file.initial = file.initial === 'verified' ? 'pending' : 'verified'
    })
  }
}
for (const received of [0, 57, 8192]) {
  mismatch('not a partial 57-byte PUT at ' + received + ' bytes', v => { v.rounds[4]!.received = received })
}
for (const index of [0, 6]) {
  mismatch('lost response cannot claim a partial PUT in round index ' + index, v => { v.rounds[index]!.received = 28 })
}
mismatch('one final slot still pending', v => { v.rounds[8]!.slots[0]!.final = 'pending' })
mismatch('same-name files reversed despite matching initial states', v => { v.rounds[1]!.slots.reverse() })
mismatch('the enlarged JVM original cannot substitute for slot B even if all three copies match', v => {
  const slots = v.rounds[4]!.slots
  slots[1] = slot(slots[1]!.file, 'pending', Buffer.concat(Array<Buffer>(288).fill(b)))
})
mismatch('agreement on different bytes of the correct size is insufficient', v => {
  const slots = v.rounds[6]!.slots
  slots[0] = slot(slots[0]!.file, 'verified', Buffer.alloc(a.length))
})
for (const side of ['device', 'receipt', 'windows'] as const) {
  mismatch(side + ' byte count differs', v => { v.rounds[2]!.slots[0]![side].bytes++ })
  mismatch(side + ' digest differs', v => { v.rounds[5]!.slots[1]![side].sha256 = fingerprint(a).sha256 })
}

mismatch('wrong reused-key status', v => { v.reusedKey.status = 400 })
mismatch('unrelated conflict code', v => { v.reusedKey.code = marker })
mismatch('the conflict must concern a different body', v => { v.reusedKey.bodyChanged = false })
mismatch('a known draft paired with a different round’s source key is not proof of reuse', v => {
  v.reusedKey.sourceKey = v.rounds[2]!.sourceKey
})
mismatch('a known source key paired with a different draft cannot prove reuse', v => {
  v.reusedKey.draft = v.rounds[4]!.draft
})
mismatch('the draft operation cannot substitute for its K2 source creation key', v => {
  v.reusedKey.sourceKey = v.rounds[1]!.operation
})
mismatch('wrong rate limit status', v => { v.rateLimit.status = 503 })
mismatch('wrong rate limit code', v => { v.rateLimit.code = marker })
mismatch('the retry after rate limiting must retain the probe key', v => { v.rateLimit.retryKey++ })
mismatch('an otherwise consistent probe cannot reuse any of the nine K2 source keys', v => {
  v.rateLimit.retryKey = v.rateLimit.sourceKey = v.rounds[8]!.sourceKey
})
mismatch('invisible backoff', v => { v.rateLimit.visible = false })
mismatch('one millisecond short of Retry-After', v => { v.rateLimit.waitedMs-- })

test('observations cannot substitute an unmeasured byte count, invalid aliases or fractional time', () => {
  for (const change of [
    (v: Sample) => { v.rounds[3]!.received = null },
    (v: Sample) => { v.rounds[3]!.received = 10.5 },
    (v: Sample) => { v.rounds[8]!.round = 4 },
    (v: Sample) => { v.rounds[4]!.draft = 0 },
    (v: Sample) => { v.rounds[5]!.sourceKey = 0 },
    (v: Sample) => { v.rateLimit.sourceKey = v.rateLimit.retryKey = 0 },
    (v: Sample) => { v.rounds[0]!.timing.notBeforeMs = 0 },
    (v: Sample) => { v.rounds[1]!.timing.claimedMs = 1010.5 },
    (v: Sample) => { v.rounds[2]!.timing.manual[0] = -1 },
    (v: Sample) => { v.rounds[3]!.timing.background[1] = Number.MAX_SAFE_INTEGER + 1 },
    (v: Sample) => { v.rounds[4]!.timing.reconnect.push(1041) },
    (v: Sample) => { v.rounds[5]!.record = -1 },
    (v: Sample) => { v.rounds[7]!.slots[0]!.file = 0.5 },
    (v: Sample) => { v.rateLimit.retryAfterSeconds = 2.5 },
    (v: Sample) => { v.rateLimit.waitedMs = 3000.5 },
  ]) {
    const value = sample()
    change(value)
    expect([1, 2]).toContain(inspect(value))
  }
})

test('unexpected sensitive properties are rejected at every level without echoing them', () => {
  for (const at of [
    (v: Sample) => v, (v: Sample) => v.reusedKey, (v: Sample) => v.rateLimit,
    (v: Sample) => v.rounds[4]!, (v: Sample) => v.rounds[4]!.timing, (v: Sample) => v.rounds[4]!.slots[1]!,
    (v: Sample) => v.rounds[4]!.slots[1]!.windows,
  ]) {
    const value = sample()
    Object.assign(at(value), { operationKey: marker })
    expect(inspect(value)).toBe(2)
  }
})
