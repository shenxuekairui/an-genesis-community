import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { privateFiles } from '../../server/src/platform/private-files.ts'
import { publishFiles, settleFiles, settlePending } from '../../server/src/recovery/restore-journal.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
let root: string
beforeAll(async () => {
  fixture = await sourceFixture()
  root = await realpath(await mkdtemp(join(tmpdir(), 'eln-synthetic-journal-')))
})
afterAll(async () => {
  try { await fixture?.close() } finally {
    if (root) await rm(root, { recursive: true, force: true })
  }
})

const pin = (data: Buffer) => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })
async function* chunks(data: Buffer) {
  yield data.subarray(0, 1)
  yield data.subarray(1)
}
async function identity(path: string) {
  const { dev, ino, nlink } = await lstat(path, { bigint: true })
  return { dev, ino, nlink }
}

async function scenario() {
  const { pool, alpha } = fixture
  const dir = await mkdtemp(join(root, 'case-'))
  const storage = join(dir, 'storage'), journal = join(dir, 'journal'), staged = join(dir, 'staged')
  for (const path of [storage, journal, staged]) await mkdir(path)
  const spaceId = alpha.spaceId
  const ctx = { storage, journal, staged, spaceId, operation: randomUUID() }
  const data = [Buffer.from([0, 23, 255, 1]), Buffer.from([0, 23, 255, 2])]
  const files = data.map(bytes => ({ fileId: randomUUID(), ...pin(bytes) }))
  const target = (i: number) => join(storage, spaceId, files[i]!.fileId)
  const origin = (i: number) => join(staged, spaceId, files[i]!.fileId)
  for (const [i, file] of files.entries()) {
    await privateFiles(staged).put(spaceId, file.fileId, chunks(data[i]!), file)
  }
  const publish = () => publishFiles(ctx, files, new AbortController().signal)
  const settle = (who = alpha) => authorized(pool, who.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return settleFiles(db, ctx)
  })
  async function logs() {
    const entries = await readdir(journal, { recursive: true, withFileTypes: true })
    return entries.filter(entry => entry.isFile()).map(entry => entry.name).sort()
  }
  return { ctx, dir, data, files, origin, target, publish, settle, logs }
}

test('a fresh account lock reclaims only the interrupted publication and can settle it twice', async () => {
  const { ctx, data, origin, target, publish, settle, logs } = await scenario()
  const unrelated = randomUUID()
  const existing = Buffer.from('synthetic-neighbour')
  await privateFiles(ctx.storage).put(ctx.spaceId, unrelated, chunks(existing), pin(existing))
  const prior = await Promise.all(data.map((_, i) => identity(origin(i))))
  await publish()
  const pending = await logs()
  expect(pending.length).toBeGreaterThan(0)
  for (const [i, bytes] of data.entries()) {
    expect(await readFile(target(i))).toEqual(bytes)
    expect(await identity(target(i))).toEqual(prior[i])
    await expect(lstat(origin(i))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  // Simulate loss of staging after publication and before the database commit.
  await rm(ctx.staged, { recursive: true })
  await expect(settle(fixture.beta)).rejects.toThrow()
  expect(await logs()).toEqual(pending)
  for (const [i, bytes] of data.entries()) expect(await readFile(target(i))).toEqual(bytes)
  await expect(settle()).resolves.toBe('removed')
  expect(await logs()).toEqual([])
  await expect(settle()).resolves.toBe('absent')
  expect(await readdir(join(ctx.storage, ctx.spaceId))).toEqual([unrelated])
  expect(await readFile(join(ctx.storage, ctx.spaceId, unrelated))).toEqual(existing)
})

test.each(['same-content replacement', 'extra hard link'])(
  'settlement refuses a %s on the second file before removing either original', async fault => {
    const { ctx, dir, data, files, target, publish, settle, logs } = await scenario()
    await publish()
    const pending = await logs()
    expect(pending.length).toBeGreaterThan(0)
    const preserved = join(dir, 'preserved-original')
    const initial = await identity(target(1))
    if (fault === 'same-content replacement') {
      // Retain the old inode so the replacement cannot accidentally reuse it.
      await rename(target(1), preserved)
      const file = files[1]!
      await privateFiles(ctx.storage).put(ctx.spaceId, file.fileId, chunks(data[1]!), file)
      expect((await identity(target(1))).ino).not.toBe(initial.ino)
    } else {
      await link(target(1), preserved)
      expect((await identity(target(1))).nlink).toBe(2n)
    }
    const before = await Promise.all(data.map((_, i) => identity(target(i))))
    await expect(settle()).rejects.toThrow()
    expect(await logs()).toEqual(pending)
    expect(await readFile(preserved)).toEqual(data[1])
    for (const [i, bytes] of data.entries()) {
      expect(await identity(target(i))).toEqual(before[i])
      expect(await readFile(target(i))).toEqual(bytes)
    }
  })

test('an occupied second destination is neither overwritten nor adopted for cleanup', async () => {
  const { ctx, files, data, origin, target, publish, settle, logs } = await scenario()
  const occupied = Buffer.from('synthetic-existing')
  await privateFiles(ctx.storage).put(ctx.spaceId, files[1]!.fileId, chunks(occupied), pin(occupied))
  const original = await identity(target(1))
  await expect(publish()).rejects.toThrow()
  expect(await logs()).toEqual([])
  await expect(settle()).resolves.toBe('absent')
  expect(await readdir(join(ctx.storage, ctx.spaceId))).toEqual([files[1]!.fileId])
  expect(await identity(target(1))).toEqual(original)
  expect(await readFile(target(1))).toEqual(occupied)
  for (const [i, bytes] of data.entries()) expect(await readFile(origin(i))).toEqual(bytes)
})

test('killing a writer inside an uncommitted account transaction frees the lock and leaves no committed files', async () => {
  const { ctx, files, data, target, settle, logs } = await scenario()
  const child = fork(new URL('./restore-crash-worker.ts', import.meta.url), [], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const stopped = once(child, 'exit')
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(8000) })
    child.send({ ctx, files, token: fixture.alpha.cookie.split('=')[1] })
    expect(await Promise.race([ready.then(args => args[0]), stopped.then(() => 'unexpected-exit')])).toBe('awaiting-commit')
    expect(await logs()).toEqual([ctx.operation])
    for (const [i, bytes] of data.entries()) expect(await readFile(target(i))).toEqual(bytes)
    await expect(fixture.owner.query('SELECT id FROM users WHERE space_id=$1 FOR UPDATE NOWAIT', [ctx.spaceId]))
      .rejects.toMatchObject({ code: '55P03' })
    expect(child.kill('SIGKILL')).toBe(true)
    await stopped
    expect(await settle()).toBe('removed')
    expect(await logs()).toEqual([])
    expect(await readdir(join(ctx.storage, ctx.spaceId))).toEqual([])
    expect((await fixture.owner.query('SELECT 1 FROM operations WHERE space_id=$1 AND operation_id=$2',
      [ctx.spaceId, ctx.operation])).rowCount).toBe(0)
  } finally {
    if (!child.killed && child.exitCode === null) child.kill('SIGKILL')
    await stopped
  }
})

test('a damaged journal blocks all removal, even if the targets look valid', async () => {
  const { ctx, data, publish, target, logs, settle } = await scenario()
  await publish()
  const path = join(ctx.journal, ctx.spaceId, ctx.operation)
  const content = await readFile(path)
  content[0] = content[0] === 48 ? 49 : 48
  await writeFile(path, content)
  await expect(settle()).rejects.toThrow('RESTORE_JOURNAL_UNSAFE')
  expect(await logs()).toEqual([ctx.operation])
  for (const [i, bytes] of data.entries()) expect(await readFile(target(i))).toEqual(bytes)
})

test('recovery rescans only its locked space without the client key and never drops evidence for a missing root', async () => {
  const { ctx, data, publish, target, logs, dir } = await scenario()
  await publish()
  const lost = join(dir, 'disconnected')
  const scan = (who = fixture.alpha, signal = new AbortController().signal) =>
    authorized(fixture.pool, who.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      await settlePending(db, { storage: ctx.storage, journal: ctx.journal, spaceId: ctx.spaceId }, signal)
    })
  await expect(scan(fixture.beta)).rejects.toThrow()
  await expect(scan(fixture.alpha, AbortSignal.abort())).rejects.toThrow()
  expect(await logs()).toEqual([ctx.operation])
  await rename(ctx.storage, lost)
  await expect(scan()).rejects.toThrow()
  expect(await logs()).toEqual([ctx.operation])
  await rename(lost, ctx.storage)
  for (const [i, bytes] of data.entries()) expect(await readFile(target(i))).toEqual(bytes)
  const other = randomUUID() + '.part'
  const path = join(ctx.journal, ctx.spaceId, other)
  await writeFile(path, data[0]!, { flag: 'wx' })
  await scan()
  await scan()
  expect(await logs()).toEqual([other])
  expect(await readFile(path)).toEqual(data[0])
  expect(await readdir(join(ctx.storage, ctx.spaceId))).toEqual([])
})
