import { expect, test } from 'vitest'
import { directoryPath, rememberDirectory, rememberPath } from './directory-entry.ts'

function named(path: string, name = 'fid') {
  const file = new File(['synthetic'], name)
  Object.defineProperty(file, 'webkitRelativePath', { value: path })
  return file
}

test('no directory metadata leaks into an ordinary selection or another file with identical bytes', () => {
  const first = named('NMR/1/fid')
  const second = named('NMR/2/fid')
  expect(directoryPath(first)).toBeUndefined()
  expect(rememberDirectory([first, second])).toBe(true)
  expect([directoryPath(first), directoryPath(second)]).toEqual(['NMR/1/fid', 'NMR/2/fid'])
  expect(directoryPath(named('NMR/1/fid'))).toBeUndefined()
})

test('one invalid or ambiguous entry prevents marking the entire selection', () => {
  for (const path of ['fid', '', 'other/2/fid', '/tmp/fid', 'NMR/../fid', 'NMR/2/not-fid', 'NMR/1/FID']) {
    const first = named('NMR/1/fid')
    const second = named(path, path.endsWith('FID') ? 'FID' : 'fid')
    expect(rememberDirectory([first, second])).toBe(false)
    expect(directoryPath(first)).toBeUndefined()
    expect(directoryPath(second)).toBeUndefined()
  }
})

test('restored metadata must match the original name and remain relative', () => {
  const file = named('')
  expect(() => rememberPath(file, 'NMR/acqus')).toThrow('INVALID_DIRECTORY')
  expect(() => rememberPath(file, 'D:/NMR/1/fid')).toThrow('INVALID_DIRECTORY')
  rememberPath(file, 'NMR/1/fid')
  expect(directoryPath(file)).toBe('NMR/1/fid')
})
