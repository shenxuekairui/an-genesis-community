import { expect, test } from 'vitest'
import { preflightArchive } from './archive-preflight.ts'

const format = 'eln-backup/1'
const limits = { maxPackedBytes: 24, maxExpandedBytes: 100, maxEntries: 3 }
const manifest = { kind: 'file', path: 'manifest.json', bytes: 35 }
const file = { kind: 'file', path: '原件/f1', bytes: 65 }
const folder = { kind: 'directory', path: '原件', bytes: 0 }
const entries = Object.freeze([manifest, file, folder].map(entry => Object.freeze(entry)))

test('allows exact independent bounds and a directory marker after its children', () => {
  expect(preflightArchive(format, 24, entries, limits)).toEqual({ ok: true, expandedBytes: 100 })
  for (const lower of [{ maxPackedBytes: 23 }, { maxExpandedBytes: 99 }, { maxEntries: 2 }]) {
    expect(preflightArchive(format, 24, entries, { ...limits, ...lower })).toEqual({ ok: false, reason: 'BUDGET' })
  }
})

test('rejects empty or malformed metadata and non-backup formats without reflecting input', () => {
  for (const other of ['eln-backup/2', 'eln-backup/1 ', 'eln-handoff/1', 'eln-template/1', '']) {
    expect(preflightArchive(other, 24, entries, limits)).toEqual({ ok: false, reason: 'FORMAT' })
  }
  expect(preflightArchive(format, 0, entries, limits).ok).toBe(false)
  for (const bad of [[], [null], [{}], [{ ...file, path: 1 }], [{ ...file, bytes: '12' }], new Array(1)]) {
    expect(preflightArchive(format, 24, bad as typeof file[], limits).ok).toBe(false)
  }
  for (const path of ['原件/Ａ：Ｂ', '原件/保护／路径', '原件/ＳＡＭＰＬ~1', '文'.repeat(86), 'a/'.repeat(2048) + 'b']) {
    expect(preflightArchive(format, 24, [{ ...file, path }], limits)).toEqual({ ok: false, reason: 'PATH' })
  }
})

test('invalid counts and malformed budgets cannot silently disable limits', () => {
  for (const n of [-1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(preflightArchive(format, n, entries, limits).ok).toBe(false)
    expect(preflightArchive(format, 24, [{ ...file, bytes: n }], limits).ok).toBe(false)
    for (const key of Object.keys(limits)) {
      expect(preflightArchive(format, 24, entries, { ...limits, [key]: n }).ok).toBe(false)
    }
  }
})

test('detects expanded total overflow before adding individual safe sizes', () => {
  const maxExpandedBytes = Number.MAX_SAFE_INTEGER
  const part = { ...file, bytes: maxExpandedBytes - manifest.bytes }
  const budget = { ...limits, maxExpandedBytes }
  expect(preflightArchive(format, 24, [part, manifest], budget)).toEqual({ ok: true, expandedBytes: maxExpandedBytes })
  const extra = { ...manifest, bytes: manifest.bytes + 1 }
  expect(preflightArchive(format, 24, [part, extra], budget)).toEqual({ ok: false, reason: 'BUDGET' })
})
