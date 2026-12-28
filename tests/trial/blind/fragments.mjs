// Reconcile manual observations with G34's already-issued synthetic
// receipts. An identical title or snippet in the other space is not a hit.
const id = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)
const count = n => Number.isSafeInteger(n) && n >= 0
function pins(rows) {
  if (!Array.isArray(rows) || rows.length !== 10 || rows.some(r => !id(r?.recordId))) throw Error('INVALID_PINS')
  return rows.map(r => r.recordId.toLowerCase())
}

export function scoreFragments(observations, fixture) {
  const { surface, mode, attempts } = observations
  if (!['android', 'windows'].includes(surface) || !['simulation', 'device'].includes(mode) ||
      !Array.isArray(attempts) || attempts.length !== 10) throw Error('INVALID_FORM')
  const expected = pins(fixture.targets)
  const other = pins(fixture.interference)
  if (new Set([...expected, ...other]).size !== 20) throw Error('OVERLAPPING_PINS')
  const raw = []
  for (const [index, row] of attempts.entries()) {
    if (row === null) continue
    if (!row || !count(row.ms) || !count(row.actions) || !count(row.corrections) ||
        !['opened', 'timeout', 'unavailable', 'interrupted', 'not-found'].includes(row.outcome) ||
        (row.outcome === 'opened' ? !id(row.recordId) : row.recordId !== null) ||
        ![true, false, null].includes(row.returned)) throw Error('INVALID_ATTEMPT')
    const actual = row.recordId?.toLowerCase()
    const correct = actual === expected[index]
    const failure = other.includes(actual) ? 'foreign' :
      row.outcome !== 'opened' ? row.outcome : !correct ? 'wrong' : row.ms > 15000 ? 'slow' : null
    raw.push({ task: index + 1, actions: row.actions, corrections: row.corrections,
      seconds: row.ms / 1000, correct, failure, returned: row.returned })
  }
  const complete = raw.length === 10
  const found = raw.filter(row => !row.failure).length
  const foreign = raw.some(row => row.failure === 'foreign')
  const returns = raw.filter(row => row.returned !== null)
  // Never manufacture a G34 Week from this single, per-surface exercise.
  return {
    status: foreign || returns.some(row => !row.returned) ? '失败' :
      !raw.length ? '未测' : !complete ? '证据不足' : found < 8 ? '失败' :
      mode === 'simulation' || returns.length < 10 ? '场景覆盖不足' : '工具核对一致',
    source: '人工记录复算', surface, mode, raw, found,
    within15s: complete && !foreign ? found >= 8 : null, foreign,
    restored: returns.filter(row => row.returned).length, returnChecks: returns.length,
  }
}
