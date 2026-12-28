import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { publishInventory } from '../../server/src/recovery/restore-publish.ts'
import { originals } from '../../server/src/storage/originals.ts'
import { sourceFixture } from './source-fixture.ts'

let f: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { f = await sourceFixture() })
afterAll(async () => { await f?.close() })

const token = () => f.beta.cookie.split('=')[1]!
const rollback = new Error('end synthetic restore')
const live = new AbortController().signal
const bytes = [Buffer.from([0, 255, 7]), Buffer.from([7, 255, 0])]
const digest = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex')

function build() {
  const sourceId = randomUUID(), authorId = randomUUID(), time = '2026-12-24T10:09:08.007006Z'
  const files = bytes.map(data => ({
    fileId: randomUUID(), bytes: data.length, sha256: digest(data), verifiedAt: time,
  }))
  const slots = files.map(({ fileId }) => ({ localFileId: randomUUID(), fileId, state: 'verified' as const }))
  const manifest = files.map(({ bytes, sha256 }, i) => ({
    bytes, sha256, localFileId: slots[i]!.localFileId, name: '同名.bin', mediaType: 'application/octet-stream',
  }))
  const input: Inventory = {
    records: { heads: [], revisions: [] }, folders: [], workflows: [],
    sources: {
      heads: [{ sourceId, version: 2, createdAt: time }], files,
      versions: [1, 2].map(version => ({
        authorId, detail: {
          sourceId, createdAt: time, version, parentVersion: version === 1 ? null : 1, note: null,
          files: version === 1 ? slots : slots.toReversed(),
          source: { kind: 'managed', files: version === 1 ? manifest : manifest.toReversed() },
        },
      })),
    },
  }
  return prepareInventory(input, new Map(files.map(file => [file.fileId, file])))
}

async function observe() {
  return authorized(f.pool, token(), 'web', async db => {
    await enterBusiness(db)
    return {
      inventory: await readInventory(db, f.root, live),
      authors: (await db.query('SELECT * FROM space_authors')).rows,
    }
  })
}

async function* stream(data: Buffer) { yield data }

test('only intact staged originals at the new private keys can become visible', async () => {
  const original = await observe()
  const folder = await mkdtemp(join(tmpdir(), 'eln-synthetic-publish-'))
  try {
    const root = await realpath(folder)
    const store = originals(root)
    const prepared = build()
    const [one, two] = prepared.mapped.sources.files
    const attempt = (candidate = prepared, signal = live) => authorized(f.pool, token(), 'web', async db => {
      await publishInventory(db, root, candidate, signal)
      throw rollback
    })
    await expect(attempt({ ...prepared })).rejects.toThrow('INVALID_RECOVERY_INVENTORY')
    expect(() => { prepared.mapped.sources.files[0]!.bytes++ }).toThrow()
    await expect(attempt(prepared, AbortSignal.abort())).rejects.toThrow()
    await store.put(f.beta.spaceId, one!.fileId, stream(bytes[0]!), one!)
    await expect(attempt()).rejects.toThrow('ATTACHMENT_MISSING')
    await store.put(f.beta.spaceId, two!.fileId, stream(bytes[0]!), one!)
    await expect(attempt()).rejects.toThrow('ATTACHMENT_MISSING')
    expect(await observe()).toEqual(original)

    const intact = build()
    for (const [i, file] of intact.mapped.sources.files.entries()) {
      await store.put(f.beta.spaceId, file.fileId, stream(bytes[i]!), file)
    }
    // Cancel only after a real file row exists. Check savepoint rollback
    // from inside the still-running transaction before checking from outside.
    await authorized(f.pool, token(), 'web', async db => {
      const stop = new AbortController()
      let inserted = false
      const interrupted = new Proxy(db, {
        get(target, key) {
          if (key !== 'query') return Reflect.get(target, key)
          return async (sql: string, args?: unknown[]) => {
            const result = await target.query(sql, args)
            if (sql.startsWith('INSERT INTO files')) {
              inserted = result.rowCount === 1
              stop.abort(new Error('SYNTHETIC_INTERRUPTION'))
            }
            return result
          }
        },
      })
      await expect(publishInventory(interrupted, root, intact, stop.signal)).rejects.toThrow('SYNTHETIC_INTERRUPTION')
      expect(inserted).toBe(true)
      expect((await db.query('SELECT current_user AS role')).rows).toEqual([{ role: 'eln_identity' }])
      await enterBusiness(db)
      for (const table of ['files', 'sources', 'source_versions', 'source_files']) {
        expect((await db.query('SELECT 1 FROM ' + table)).rows).toEqual([])
      }
      expect((await db.query('SELECT 1 FROM space_authors WHERE account_id IS NULL')).rows).toEqual([])
    })
    expect(await observe()).toEqual(original)
    await expect(authorized(f.pool, token(), 'web', async db => {
      await publishInventory(db, root, intact, live)
      const { sources } = await readInventory(db, root, live)
      expect(sources.versions).toEqual(intact.mapped.sources.versions)
      expect(sources.files).toHaveLength(2)
      for (const [i, slot] of sources.versions[1]!.detail.files.entries()) {
        const pin = sources.files.find(file => file.fileId === slot.fileId)!
        expect(await store.read(f.beta.spaceId, pin.fileId, pin)).toEqual(bytes[1 - i])
      }
      throw rollback
    })).rejects.toBe(rollback)
    expect(await observe()).toEqual(original)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('an earlier concurrent writer wins the account lock and the restore refuses the newly occupied target', async () => {
  const candidate = build()
  let blocked: Promise<unknown> | undefined
  const folderId = randomUUID()
  await authorized(f.pool, token(), 'web', async db => {
    await enterBusiness(db)
    await db.query("INSERT INTO folders(space_id,id,kind,label) VALUES(current_space(),$1,'folder','先写入')", [folderId])
    blocked = authorized(f.pool, token(), 'web', async waiting => {
      await publishInventory(waiting, f.root, candidate, live)
      throw rollback
    }).catch((error: unknown) => error)
    for (let i = 0; i < 100; i++) {
      // Use live lock-manager state. The cumulative activity view may
      // still have the transaction's pre-connection statistics snapshot.
      const waiting = await db.query(`SELECT 1 FROM pg_locks WHERE NOT granted
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
      if (waiting.rowCount) return
      await delay(10)
    }
    throw new Error('Expected a competing transaction waiting for the account lock')
  })
  expect(await blocked).toMatchObject({ message: 'RESTORE_TARGET_NOT_EMPTY' })
  const after = await observe()
  expect(after.authors).toHaveLength(1)
  expect(after.inventory.folders).toMatchObject([{ id: folderId, label: '先写入' }])
  expect(after.inventory.sources.heads).toEqual([])
})
