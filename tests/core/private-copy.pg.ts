import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { makePrivateCopy, readPrivateCopy } from '../../server/src/recovery/private-copy.ts'
import { readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { withStagedCopy } from '../../server/src/recovery/stage-copy.ts'
import { originals } from '../../server/src/storage/originals.ts'
import { privateFiles } from '../../server/src/platform/private-files.ts'
import { sourceFixture } from './source-fixture.ts'

test('an independent copy reopens in another transaction and never follows a display name', async () => {
  const fixture = await sourceFixture()
  const { pool, root, alpha, beta, origin, app } = fixture
  const temp = await mkdtemp(join(tmpdir(), 'eln-private-copy-'))
  try {
    const destination = await realpath(temp)
    const data = Buffer.from([0, 128, 0, 255, 17])
    const sha256 = createHash('sha256').update(data).digest('hex')
    const headers = { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf }
    const res = await app.inject({
      method: 'POST', url: '/api/v1/sources', headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { kind: 'managed', files: [{ name: '../合成.bin', bytes: data.length, mediaType: 'application/octet-stream',
        localFileId: randomUUID(), sha256 }] },
    })
    expect(res.statusCode).toBe(201)
    const source = res.json<SourceReceipt>()
    const uploaded = await app.inject({
      method: 'PUT', url: '/api/v1/sources/' + source.sourceId + '/files/' + source.files[0]!.fileId,
      headers: { ...headers, 'content-type': 'application/octet-stream', 'idempotency-key': randomUUID() }, payload: data,
    })
    expect(uploaded.statusCode).toBe(200)
    const limits = { maxEntries: 5, maxManifestBytes: 16384, maxPackedBytes: 32768, maxExpandedBytes: 32768 }
    const signal = new AbortController().signal
    const token = (who: typeof alpha) => who.cookie.split('=')[1]!
    const { receipt, expected } = await authorized(pool, token(alpha), 'web', async db => {
      await enterBusiness(db)
      const expected = await readInventory(db, root, signal)
      await expect(makePrivateCopy(db, root, root, limits, signal)).rejects.toThrow('INVALID_PRIVATE_COPY')
      await expect(makePrivateCopy(db, root, destination, { ...limits, maxPackedBytes: 1 }, signal))
        .rejects.toThrow('INVALID_PRIVATE_PACKAGE')
      expect(await readdir(destination)).toEqual([])
      const receipt = await makePrivateCopy(db, root, destination, limits, signal)
      return { receipt, expected }
    })
    expect(await readdir(destination)).toEqual([alpha.spaceId])
    expect(await readdir(join(destination, alpha.spaceId))).toEqual([receipt.id])
    const read = (who: typeof alpha, pin = receipt) => authorized(pool, token(who), 'web', async db => {
      await enterBusiness(db)
      return readPrivateCopy(db, destination, pin, limits, signal)
    })
    await expect(read(beta)).rejects.toThrow(/^INVALID_PRIVATE_COPY$/)
    await expect(read(alpha, { ...receipt, sha256: '0'.repeat(64) })).rejects.toThrow(/^INVALID_PRIVATE_COPY$/)
    await expect(read(alpha)).resolves.toEqual(expected)
    const staging = join(destination, 'test-staging')
    await mkdir(staging)
    const stage = (who: typeof alpha, fail = false) => authorized(pool, token(who), 'web', async db => {
      await enterBusiness(db)
      return withStagedCopy(db, destination, staging, receipt, limits, signal, async result => {
        expect(result.spaceId).toBe(alpha.spaceId)
        expect(result.original).toEqual(expected)
        const { fileId: id } = source.files[0]!
        const file = result.prepared.mapped.sources.files[0]!
        expect(file.fileId).not.toBe(id)
        expect(file.fileId).toBe(result.prepared.plan.remap('file', id))
        const content = await originals(result.directory).read(result.spaceId, file.fileId, file)
        expect(content).toEqual(data)
        if (fail) throw new Error('STAGING_TEST_INTERRUPTED')
        return content
      })
    })
    await expect(stage(beta)).rejects.toThrow('INVALID_PRIVATE_COPY')
    await expect(stage(alpha, true)).rejects.toThrow('STAGING_TEST_INTERRUPTED')
    expect(await readdir(staging)).toEqual([])
    await expect(stage(alpha)).resolves.toEqual(data)
    expect(await readdir(staging)).toEqual([])
    // Read raw bytes independently of the codec and of the original store.
    const blob = await privateFiles(destination).open(alpha.spaceId, receipt.id)
    const buffers: Buffer[] = []
    for await (const value of blob) buffers.push(value)
    const packed = Buffer.concat(buffers)
    expect(packed.length).toBe(receipt.bytes)
    expect(createHash('sha256').update(packed).digest('hex')).toBe(receipt.sha256)
    expect(packed.subarray(-32 - data.length, -32)).toEqual(data)
    for (const secret of [alpha.csrf, alpha.cookie, alpha.spaceId]) expect(packed.includes(secret)).toBe(false)
  } finally {
    await fixture.close()
    await rm(temp, { recursive: true, force: true })
  }
})
