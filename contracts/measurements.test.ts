import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { isMeasurementCommand, validReading } from './measurements.ts'

test('readings preserve literal signed decimals including zero and never imply zero for missing data', () => {
  const label = '读数'
  for (const raw of ['0.00', '−0.0', '+1.00e-400', '9007199254740993']) {
    expect(validReading({ status: 'quantified', raw, label, unit: 'μA' })).toBe(true)
  }
  for (const raw of [0, '', '0x2', 'NaN', '1\n', ' 0', '1/2', '2 μA', 'Infinity']) {
    expect(validReading({ status: 'quantified', raw, label, unit: 'μA' })).toBe(false)
  }
  for (const status of ['unrecorded', 'pending', 'received', 'failed', 'not_detected', 'below_loq']) {
    expect(validReading({ label, status })).toBe(true)
    expect(validReading({ label, status, raw: '0', unit: 'mA' })).toBe(false)
  }
  expect(validReading({ status: 'quantified', raw: '0', label })).toBe(false)
})

test('a measurement needs a reading or an explicitly typed asset and accepts a sampleless station', () => {
  const asset = { role: 'station', sourceId: randomUUID(), version: 1 }
  const record = { recordId: randomUUID(), revisionId: randomUUID(), version: 1 }
  const cmd = { label: '站点', record, readings: [], assets: [asset] }
  expect(isMeasurementCommand(cmd)).toBe(true)
  for (const change of [{ label: '\u200B' }, { assets: [] }, { assets: [asset, asset] },
    { assets: [{ ...asset, path: 'raw' }] }, { spaceId: randomUUID() },
    { sample: { sampleId: randomUUID(), version: 1, useEventId: randomUUID() } }]) {
    expect(isMeasurementCommand({ ...cmd, ...change })).toBe(false)
  }
})
