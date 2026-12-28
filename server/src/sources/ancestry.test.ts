import { expect, test } from 'vitest'
import type { CreateSource, TextParent } from '../../../contracts/core.ts'
import { Failure } from '../identity/service.ts'
import { checkAncestry, preserveParent } from './ancestry.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const invalid = { status: 400, message: 'INVALID_INPUT' }
const original: CreateSource = { kind: 'text', text: '🧪 甲' }
const external: CreateSource = { kind: 'external', locator: '合成位置' }

function pin(n: number, version = 1, start = 0, end = 1): TextParent {
  return { sourceId: id(n), version, locator: { kind: 'text', start, end } }
}

function retelling(derivedFrom: TextParent): CreateSource {
  return { kind: 'text', text: '转述内容', derivedFrom }
}

test('a new direct parent must be current, but its own parent and replays use their original pins', async () => {
  const reads: [string, number | undefined][] = []
  let head = 2
  const read = async (key: string, version?: number) => {
    reads.push([key, version])
    if (key === id(1)) return { version: version ?? head, source: retelling(pin(2, 4)) }
    return { version: version ?? 5, source: original }
  }
  const source = retelling(pin(1, 2))
  await checkAncestry(id(0), source, 'create', read)
  expect(reads).toEqual([[id(1), undefined], [id(2), 4]])
  head++
  await expect(checkAncestry(id(0), source, 'create', read))
    .rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  reads.length = 0
  await checkAncestry(id(0), source, 'pinned', read)
  expect(reads).toEqual([[id(1), 2], [id(2), 4]])
})

test('a hidden ancestor is never treated as a root, including on replay', async () => {
  const read = async (key: string) => {
    if (key === id(2)) throw new Failure(404, 'NOT_FOUND')
    return { version: 1, source: retelling(pin(2)) }
  }
  for (const mode of ['create', 'pinned'] as const) {
    await expect(checkAncestry(id(0), retelling(pin(1)), mode, read))
      .rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })
  }
})

test('the entire selected range must exist and contain nonblank Unicode code points', async () => {
  function check(start: number, end: number, source: CreateSource = original) {
    return checkAncestry(id(0), retelling(pin(1, 1, start, end)), 'create', async () => ({ version: 1, source }))
  }
  await check(0, 1)
  await check(2, 3)
  await check(1, 3)
  for (const [start, end] of [[1, 2], [2, 2], [2, 1], [2, 4], [-1, 1], [0, 1.5]] as const) {
    await expect(check(start, end)).rejects.toMatchObject(invalid)
  }
  await expect(check(0, 1, external)).rejects.toMatchObject(invalid)
  await expect(check(0, 1, { kind: 'text', text: '\ud800' })).rejects.toMatchObject(invalid)
  await expect(check(0, 1, { kind: 'text', text: '\u3000' })).rejects.toMatchObject(invalid)
})

test('each historical excerpt is checked and revisiting a source across versions is a cycle', async () => {
  const source = retelling(pin(1, 2))
  for (const next of [pin(0), pin(1), pin(2, 1, 1, 2)]) {
    await expect(checkAncestry(id(0), source, 'pinned', async key => key === id(1)
      ? { version: 2, source: retelling(next) }
      : { version: 1, source: original })).rejects.toMatchObject(invalid)
  }
})

test('exactly 32 edges are allowed and the 33rd is never followed', async () => {
  for (const length of [32, 33]) {
    let reads = 0
    const result = checkAncestry(id(0), retelling(pin(1)), 'create', async key => {
      expect(key).toBe(id(++reads))
      return { version: 1, source: reads === length ? original : retelling(pin(reads + 1)) }
    })
    if (length === 32) await result
    else await expect(result).rejects.toMatchObject(invalid)
    expect(reads).toBe(32)
  }
})

test('revisions can change the text, never the source, version or locator of its parent', () => {
  const child = retelling(pin(1))
  preserveParent(child, { kind: 'text', text: '纠正措辞', derivedFrom: pin(1) })
  preserveParent(external, original)
  preserveParent(original, external)
  expect(() => preserveParent(original, child)).toThrow('INVALID_INPUT')
  for (const replacement of [original, external, retelling(pin(2)), retelling(pin(1, 2)), retelling(pin(1, 1, 0, 2))]) {
    expect(() => preserveParent(child, replacement)).toThrow('INVALID_INPUT')
  }
})
