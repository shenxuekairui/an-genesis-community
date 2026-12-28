import { link, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { beforeEach, expect, test } from 'vitest'
import { privateFiles } from '../../server/src/platform/private-files.ts'

const alpha = '00000000-0000-4000-8000-000000000001'
const beta = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const abc = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
const empty = { bytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }

async function* chunks(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part)
}

let root: string
let files: ReturnType<typeof privateFiles>

beforeEach(async () => {
  const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'eln-private-'))
  root = sandbox
  files = privateFiles(root)
  return () => rm(sandbox, { recursive: true })
})

test('the same object ID names independent original bytes in two spaces after reopen', async () => {
  await files.put(alpha, id, chunks('a', '', 'bc'), abc)
  await expect(files.open(beta, id)).rejects.toMatchObject({ code: 'ENOENT' })
  await files.put(beta, id, chunks(), empty)
  const reopened = privateFiles(root)
  expect(await buffer(await reopened.open(alpha, id))).toEqual(Buffer.from('abc'))
  expect(await buffer(await reopened.open(beta, id))).toHaveLength(0)
})

test('truncated, oversize and same-length corrupted streams leave no published or partial bytes', async () => {
  for (const bytes of ['ab', 'abcx', 'abX']) {
    await expect(files.put(alpha, id, chunks(bytes), abc)).rejects.toThrow('FILE_MISMATCH')
    expect(await readdir(join(root, alpha))).toEqual([])
  }
})

test('an interrupted stream is never visible, can be retried and cannot replace success', async () => {
  async function* interrupted() {
    yield Buffer.from('ab')
    await expect(files.open(alpha, id)).rejects.toMatchObject({ code: 'ENOENT' })
    throw new Error('synthetic disconnect')
  }
  await expect(files.put(alpha, id, interrupted(), abc)).rejects.toThrow('synthetic disconnect')
  expect(await readdir(join(root, alpha))).toEqual([])
  await files.put(alpha, id, chunks('abc'), abc)
  await expect(files.put(alpha, id, chunks(), empty)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await buffer(await files.open(alpha, id))).toEqual(Buffer.from('abc'))
  expect(await readdir(join(root, alpha))).toEqual([id])
})

test('concurrent writes publish exactly one complete file and remove all staging links', async () => {
  const attempts = await Promise.allSettled([
    files.put(alpha, id, chunks('a', 'b', 'c'), abc),
    files.put(alpha, id, chunks(), empty),
  ])
  expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(attempts.find(item => item.status === 'rejected')).toMatchObject({ reason: { code: 'EEXIST' } })
  expect(await readdir(join(root, alpha))).toEqual([id])
  expect(await buffer(await files.open(alpha, id))).toEqual(Buffer.from(attempts[0]?.status === 'fulfilled' ? 'abc' : ''))
})

test('rejects untrusted identifiers and malformed lengths or digests before creating a directory', async () => {
  expect(() => privateFiles('.')).toThrow('UNSAFE_FILE_PATH')
  for (const unsafe of ['..', '../' + beta, id + ':stream', id.replace('4000', '1000'), id.slice(0, -1) + 'A']) {
    await expect(files.put(unsafe, id, chunks(), empty)).rejects.toThrow('INVALID_FILE_KEY')
    await expect(files.open(alpha, unsafe)).rejects.toThrow('INVALID_FILE_KEY')
  }
  for (const metadata of [{ ...abc, bytes: -1 }, { ...abc, bytes: 0.5 }, { ...abc, sha256: 'abc' }]) {
    await expect(files.put(alpha, id, chunks(), metadata)).rejects.toThrow('INVALID_FILE_METADATA')
  }
  expect(await readdir(root)).toEqual([])
})

test('a directory junction or hard-linked original cannot alias a second space', async () => {
  const target = join(root, beta)
  await mkdir(target)
  await writeFile(join(target, id), 'private')
  await symlink(target, join(root, alpha), 'junction')
  await expect(privateFiles(join(root, alpha)).put(alpha, id, chunks(), empty)).rejects.toThrow('UNSAFE_FILE_PATH')
  await expect(files.open(alpha, id)).rejects.toThrow('UNSAFE_FILE_PATH')
  await expect(files.put(alpha, beta, chunks(), empty)).rejects.toThrow('UNSAFE_FILE_PATH')
  expect(await readdir(target)).toEqual([id])
  await mkdir(join(root, id))
  await link(join(target, id), join(root, id, id))
  await expect(files.open(id, id)).rejects.toThrow('UNSAFE_FILE_PATH')
})
