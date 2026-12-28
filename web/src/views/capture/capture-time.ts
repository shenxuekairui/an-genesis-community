export type CaptureTimeDraft = {
  local: string
  offset: string
  fraction: string
  badInput?: boolean
}

// Keep the civil clock and every fractional digit. A Date would convert the
// offset to the browser zone and round an existing timestamp to milliseconds.
export function splitCaptureTime(value: string): CaptureTimeDraft {
  const offset = value.endsWith('Z') ? 'Z' : value.slice(-6)
  return { local: value.slice(0, 19), offset, fraction: value.slice(20, -offset.length) }
}

export function captureTimestamp(time: CaptureTimeDraft | undefined) {
  if (!time) return undefined
  const { local, offset, fraction, badInput } = time
  if (!badInput && !local && !offset && !fraction) return undefined
  // An incomplete edit must fail preflight, even when the date control's
  // value is empty because its native editor has only a partial date.
  if (badInput || !local || !offset || !/^\d{0,9}$/.test(fraction)) return ''
  const clock = local.length === 16 ? local + ':00' : local
  return clock + (fraction ? '.' + fraction : '') + offset
}

function offsetLabel(minutes: number) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const abs = Math.abs(minutes)
  return minutes === 0 ? 'Z' : (minutes > 0 ? '+' : '-') + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60)
}

export function offsetChoices(selected: string) {
  // The device offset is a labelled choice only. It may differ from both
  // the site and the offset in effect on the acquisition date.
  const current = offsetLabel(-new Date().getTimezoneOffset())
  const options = new Set([current, 'Z', '+08:00'])
  for (let min = -12 * 60; min <= 14 * 60; min += 60) options.add(offsetLabel(min))
  for (const extra of ['-09:30', '-03:30', '-02:30', '+03:30', '+04:30', '+05:30', '+05:45', '+06:30',
    '+08:45', '+09:30', '+10:30', '+12:45', '+13:45']) options.add(extra)
  if (selected) options.add(selected)
  return [...options].map(value => ({
    value, label: (value === 'Z' ? 'UTC (Z)' : 'UTC' + value) + (current === value ? '（当前设备）' : ''),
  }))
}
