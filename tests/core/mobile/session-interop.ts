import { randomUUID } from 'node:crypto'
import { attachWeb } from '../../../infra/local/web.ts'
import { replayAttachments, replayProbe } from './replay-attachments.ts'
import { desktopCatalog } from './catalog-desktop.ts'
import { compareReopen } from './room-rehearsal.ts'
import { inspectUpgrade } from '../../../infra/mobile/apk-pair.ts'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { realpath, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { SessionList } from '../../../contracts/identity.ts'
import { matchesConfirmedHistory } from '../../../contracts/device-history.ts'
import { cluster } from '../../../infra/local/cluster.ts'
import { bootstrap } from '../../../infra/local/database.ts'
import { localTls } from '../../../infra/local/tls.ts'
import { secureApi } from '../../../server/src/platform/secure-api.ts'
import { identityFixture } from '../identity-fixture.ts'
import { pairedAccounts } from '../paired-accounts.ts'

async function verify() {
  const option = process.argv.indexOf('--rehearse')
  const pair = option < 0 ? undefined : inspectUpgrade(process.argv[option + 1]!, process.argv[option + 2]!)
  const local = cluster('test')
  if (!local.control('start')) throw new Error('Test cluster already in use')
  try {
    await bootstrap(local)
    const tls = localTls('test')
    const fixture = await identityFixture()
    const port = local.defaultPort === 55431 ? 18441 : 18442
    const origin = 'https://localhost:' + port
    const storage = { root: local.blobs, quotaBytes: 256 * 1024, freeReserveBytes: 0, maxFileBytes: 128 * 1024 }
    const backupRoot = await realpath(await mkdtemp(join(tmpdir(), 'eln-synthetic-room-backup-')))
    const backup = { backupRoot, quotaBytes: 2 * 1048576, limits: {
      maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 64, maxManifestBytes: 256 * 1024,
    } }
    const app = secureApi({ pool: fixture.pool, origin, limits: fixture.limits, storage, backup }, tls)
    try {
      const desktop = process.argv.includes('--catalog')
      const replay = process.argv.includes('--replay') ? replayProbe() : undefined
      if (replay && (desktop || pair)) throw new Error('Run replay separately')
      if (replay) app.addHook('onRequest', async request => replay.observe(request.raw))
      if (desktop) await attachWeb(app, randomUUID())
      await app.listen({ host: '127.0.0.1', port })
      const { alpha, beta, first, second, guest } = await pairedAccounts(origin, tls.cert, fixture.admin)
      if (first.spaceId === second.spaceId || first.userId === second.userId) throw new Error('Fixture overlap')
      const java = join(process.env.JAVA_HOME!, 'bin', 'java.exe')
      if (replay) {
        await replayAttachments(java, [String(port), tls.cert.toString('base64'), JSON.stringify(fixture.admin),
          first.userId, first.spaceId], alpha, beta, replay)
        return
      }
      const child = spawn(java, ['@android/app/build/interop/java.args'], {
        windowsHide: true, timeout: 60000, stdio: ['pipe', 'pipe', 'ignore'],
      })
      const exit = once(child, 'close')
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
      child.stdin.on('error', () => child.kill())
      let otherRecord: string
      try {
        // Never pass synthetic passwords through command arguments, Gradle, files or test output.
        child.stdin.write([port, tls.cert.toString('base64'), JSON.stringify(fixture.admin), first.userId,
          first.spaceId, JSON.stringify(guest), second.userId, second.spaceId, ''].join('\n'))
        const ready = String((await lines.next()).value).split(' ')
        if (ready[0] !== 'READY' || ready.length !== 4 ||
            ready.slice(1).some(id => !/^[0-9a-f-]{36}$/.test(id))) throw new Error('JVM delivery failed')
        const [, source, file, record] = ready
        assert.ok(record)
        const revisions = '/records/' + record + '/revisions'
        const content = '/files/' + file + '/content'
        const history = await alpha.send('GET', revisions)
        assert.equal(history.status, 200)
        const { items } = JSON.parse(history.body)
        assert.equal(items.length, 1)
        assert.equal(items[0].snapshot.body, '合成图文')
        assert.equal(items[0].snapshot.recordId, record)
        assert.equal(items[0].snapshot.version, 1)
        otherRecord = record
        assert.deepEqual(items[0].snapshot.sourceRefs, [{ sourceId: source, version: 1 }])
        const bytes = await alpha.send('GET', content)
        // Deterministic ASCII including NUL across the 64 KiB boundary. The Web client reads UTF-8.
        if (bytes.status !== 200 || bytes.body.length !== 65539 ||
            [...bytes.body].some((ch, i) => ch.charCodeAt(0) !== i % 128)) throw new Error('Changed original')
        for (const path of [content, revisions, '/sources/' + source + '/receipt?version=1']) {
          assert.equal((await beta.send('GET', path)).status, 404)
        }
        console.log('JVM → Web: replayed create/upload/note, single revision, original bytes, foreign denial passed.')
        const response = await alpha.send('GET', '/sessions')
        if (response.status !== 200) throw new Error('Session lookup failed')
        const devices = (JSON.parse(response.body) as SessionList).items.filter(item => item.kind === 'device')
        if (devices.length !== 1 || devices[0]!.current) throw new Error('Unexpected device count')
        const path = '/sessions/' + devices[0]!.id + '/revoke'
        if ((await beta.send('POST', path)).status !== 404) throw new Error('Cross-account revocation')
        if ((await alpha.send('POST', path)).status !== 204) throw new Error('Web revocation failed')
        child.stdin.end('CONTINUE\n')
        if ((await lines.next()).value !== 'PASSED') throw new Error('JVM revocation or switch failed')
        if ((await exit)[0] !== 0) throw new Error('JVM did not exit normally')
        for (const browser of [alpha, beta]) {
          const result = await browser.send('GET', '/sessions')
          const list = JSON.parse(result.body) as SessionList
          if (result.status !== 200 || list.items.length !== 1 || !list.items[0]?.current ||
              list.items[0]?.kind !== 'web') throw new Error('Device session remained active')
        }
        console.log('JVM HTTPS test passed: same account, foreign denial, Web revocation, switch, logout.')
      } finally {
        if (child.exitCode === null) child.kill()
        await exit
      }

      // Run real Room, the sender and DeviceChannel through TLS in a separate JVM. The
      // Windows filesystem adapter and in-memory vault are the only device substitutes.
      const peer = spawn(java, ['@build/interop/room.args'], {
        cwd: 'android/app', windowsHide: true, timeout: 90000, stdio: ['pipe', 'pipe', 'ignore'],
      })
      const done = once(peer, 'close')
      try {
        const output = createInterface({ input: peer.stdout, crlfDelay: Infinity })
        peer.stdin.on('error', () => peer.kill())
        peer.stdin.write([port, tls.cert.toString('base64'), JSON.stringify(fixture.admin), first.userId,
          first.spaceId, otherRecord, ''].join('\n'))
        const records: string[] = []
        const snapshots: unknown[] = []
        const lines = output[Symbol.asyncIterator]()
        while (records.length < 3) {
          const next = await lines.next()
          if (next.done) break
          const line = next.value
          if (line.startsWith('ROOM_')) {
            assert.equal(records.length, 2)
            assert.equal(line.split(' ', 1)[0], ['ROOM_BEFORE', 'ROOM_AFTER'][snapshots.length])
            snapshots.push(JSON.parse(Buffer.from(line.slice(line.indexOf(' ') + 1), 'base64').toString('utf8')))
          }
          if (/^DELIVERED [a-f0-9-]{36}$/.test(line)) records.push(line.slice(10))
        }
        if (records.length !== 3 || new Set(records).size !== 3) {
          throw new Error('Room delivery failed')
        }
        assert.ok(!records.includes(otherRecord))
        const query = { query: '合成', mode: 'literal', filters: { kinds: ['note'] }, limit: 2 }
        const foreign = await beta.send('POST', '/search', query)
        assert.equal(foreign.status, 200)
        const denied = JSON.parse(foreign.body)
        assert.equal(denied.totalMatched, 0)
        assert.equal(denied.items.length, 0)
        assert.equal(denied.nextCursor, null)
        compareReopen(snapshots[0], snapshots[1], pair)
        if (pair) console.log('PASS N13 synthetic Room reopen with verified APK metadata (no device installation)')
        for (const [round, record] of records.entries()) {
          const path = '/records/' + record + '/revisions'
          const response = await alpha.send('GET', path)
          assert.equal(response.status, 200)
          const history = JSON.parse(response.body)
          assert.equal(history.items.length, 1)
          const note = history.items[0].snapshot
          assert.equal(note.body, '离线合成记录🧪' + round)
          assert.equal(note.sourceRefs.length, 2)
          assert.equal((await beta.send('GET', path)).status, 404)
          const receiptPath = '/sources/' + note.sourceRefs[1].sourceId + '/receipt?version=1'
          const receipt = JSON.parse((await alpha.send('GET', receiptPath)).body)
          assert.equal(receipt.files.length, 2)
          for (const [i, row] of receipt.files.entries()) {
            assert.equal(row.state, 'verified')
            const content = '/files/' + row.fileId + '/content'
            const bytes = await alpha.send('GET', content)
            assert.equal(bytes.status, 200)
            if (bytes.body.length !== 16387 || [...bytes.body].some((ch, n) => ch.charCodeAt(0) !== (n + i + round) % 128)) {
              throw new Error('Unexpected Room original')
            }
            assert.equal((await beta.send('GET', content)).status, 404)
          }
        }
        // First JVM peer created one source and one note. No additional creations on replay.
        for (const [route, total] of [['/sources', 7], ['/records', 4]] as const) {
          const page = await alpha.send('GET', route)
          assert.equal(page.status, 200)
          assert.equal(JSON.parse(page.body).items.length, total)
        }
        if (desktop) {
          await desktopCatalog(origin, tls.cert, fixture.admin, records, backup.limits)
          const path = '/records/' + records[2] + '/revisions'
          const result = await alpha.send('GET', path)
          assert.equal(result.status, 200)
          const { items } = JSON.parse(result.body)
          assert.equal(items.length, 2)
          assert.equal(items[0].snapshot.body, '离线合成记录🧪2')
          assert.equal(items[1].snapshot.body, '离线合成记录🧪2 桌面复核')
          assert.deepEqual(items[1].snapshot.sourceRefs, items[0].snapshot.sourceRefs)
          assert.equal((await beta.send('GET', path)).status, 404)
          console.log('PASS Windows Edge located all three Room records, edited one and retained its pinned sources')
          peer.stdin.end('CHECK_EDIT\n')
          let checked = false
          let merged: string | undefined
          for await (const line of lines) {
            if (/^MERGED [a-f0-9-]{36}$/.test(line)) {
              assert.ok(checked && !merged)
              merged = line.slice(7)
            }
            if (!line.startsWith('REREAD ')) continue
            assert.equal(checked, false)
            const data = JSON.parse(Buffer.from(line.slice(7), 'base64').toString('utf8'))
            assert.ok(matchesConfirmedHistory({ draftId: data.draftId, operationId: data.operationId,
              version: 1, recordId: records[2]! }, data))
            assert.deepEqual(data.history.items, items)
            checked = true
          }
          assert.ok(checked, 'Room did not confirm the desktop edit')
          assert.ok(merged, 'Room did not confirm the merged edit after reopening')
          const after = await alpha.send('GET', path)
          assert.equal(after.status, 200)
          const history = JSON.parse(after.body).items
          assert.equal(history.length, 3)
          assert.deepEqual(history.slice(0, 2), items)
          assert.equal(history[2].revisionId, merged)
          assert.equal(history[2].snapshot.body, '离线合成记录🧪2 桌面复核 手机补充')
          assert.deepEqual(history[2].snapshot.sourceRefs, items[0].snapshot.sourceRefs)
          assert.equal((await beta.send('GET', path)).status, 404)
          await desktopCatalog(origin, tls.cert, fixture.admin, records, backup.limits, true)
          console.log('PASS mobile conflict and lost PATCH replay produced exactly one third revision visible on Windows')
          console.log('PASS Room reopened and read both desktop revisions through the native history contract')
        } else {
          peer.stdin.end('DONE\n')
        }
        assert.equal((await done)[0], 0, 'Room delivery failed')
        console.log('PASS Room detects changed upload keys, partial receipts, consent, unattached and historical original damage')
        if (desktop) {
          console.log('PASS Room preserves conflict, rejected correction, pending and settled edit evidence on reopen')
        }
        console.log('PASS native search found four exact note versions across two pages, including a non-local note. Changed query cursor rejected and foreign account had no matches.')
        console.log('Room → TLS → PostgreSQL → Web: three rounds of mid-PUT loss, lost receipts, reopen, same-name originals, idempotence and foreign denial passed.')
      } finally {
        if (peer.exitCode === null) peer.kill()
        await done
      }
    } finally {
      try {
        try { await app.close() } finally { await fixture.close() }
      } finally { await rm(backupRoot, { recursive: true, force: true }) }
    }
  } finally {
    local.control('stop')
  }
}

await verify()
