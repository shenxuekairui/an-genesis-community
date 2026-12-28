import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import { exampleBlankStarterTemplate } from '../../contracts/record-template-fixture.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import { isTemplatePage, type TemplatePage } from '../../contracts/template-catalog.ts'
import { isTemplateVersion, type TemplateVersion } from '../../contracts/template-version.ts'
import { getBuiltInStarterTemplate } from '../../modules/templates/index.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { sourceFixture } from './source-fixture.ts'

const templates = '/record-templates'
const all = templates + '?includeRemoved=true'
const fields = '/field-definitions'
const validate = '/restores/validate'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type Fixture = Awaited<ReturnType<typeof sourceFixture>>

function transport({ app, origin, alpha }: Fixture) {
  return async (url: string, status: number, payload?: object, key = randomUUID(), actor = alpha) => {
    const reply = await app.inject({
      method: payload ? 'POST' : 'GET', url: '/api/v1' + url,
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
        ...(Buffer.isBuffer(payload) && {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          'x-backup-sha256': digest(payload),
        }),
      }, ...(payload && { payload }),
    })
    expect(reply.statusCode, url).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
}

function layout(title: string, bath: FieldVersion, core: FieldVersion) {
  // Same label, different subjects. The hidden field remains pinned while the visible one changes units.
  const slots = [{ key: 'bath', field: bath, hidden: false }, { key: 'core', field: core, hidden: true }]
  if (bath.version === 2) slots.reverse()
  return {
    content: { key: 'temperature', title, modules: [{
      key: 'setup', label: '合成条件', hidden: false,
      fields: slots.map(({ key, field, hidden }) => ({
        key, definition: field.definition, hidden, compare: true, archivePrompt: false,
      })),
    }] },
    pins: slots.map(({ key, field: { fieldId, fieldVersionId, version } }) => ({ key, fieldId, fieldVersionId, version })),
  }
}

async function seed(send: ReturnType<typeof transport>, blank: boolean) {
  const keys: string[] = []
  async function write(url: string, body: object) {
    const key = randomUUID()
    keys.push(key)
    return send(url, 201, body, key)
  }
  if (blank) {
    const content = exampleBlankStarterTemplate()
    const first = (await write(templates, { action: 'create', content, pins: [] })).json<TemplateVersion>()
    expect(first).toMatchObject({ version: 1, removed: false, content, pins: [] })
    return { keys, versions: [first] }
  }
  const definition = { label: '温度', meaning: '温度', subject: '合成浴槽', method: '探头',
    role: 'planned', timepoint: '开始前', input: { kind: 'quantity', unit: '°C' } }
  const bath = (await write(fields, { definition })).json<FieldVersion>()
  const core = (await write(fields, { definition: { ...definition, subject: '合成芯部' } })).json<FieldVersion>()
  const initial = layout('旧版条件', bath, core)
  const first = (await write(templates, { action: 'create', ...initial })).json<TemplateVersion>()
  const { templateId } = first
  const kelvin = (await write(fields, { fieldId: bath.fieldId, baseVersion: 1,
    definition: { ...definition, input: { kind: 'quantity', unit: 'K' } } })).json<FieldVersion>()
  const updated = layout('新版条件', kelvin, core)
  const second = (await write(templates, { action: 'revise', templateId, baseVersion: 1, ...updated })).json<TemplateVersion>()
  const removed = (await write(templates, { action: 'remove', templateId, baseVersion: 2 })).json<TemplateVersion>()
  expect(first).toEqual({ templateId, version: 1, removed: false, ...initial })
  expect(second).toEqual({ templateId, version: 2, removed: false, ...updated })
  expect(removed).toEqual({ ...second, version: 3, removed: true })
  return { keys, versions: [first, second, removed] }
}

async function seedInstalled(send: ReturnType<typeof transport>, { owner, alpha }: Fixture) {
  const operation = randomUUID()
  const key = 'general_experiment_run'
  const first = (await send(templates + '/starters', 201, { key }, operation)).json<TemplateVersion>()
  expect(first.content).toEqual(getBuiltInStarterTemplate(key))
  expect(first.pins).toHaveLength(8)
  const remove = { action: 'remove', templateId: first.templateId, baseVersion: 1 }
  const removed = (await send(templates, 201, remove)).json<TemplateVersion>()
  expect(removed).toEqual({ ...first, version: 2, removed: true })
  const { rows } = await owner.query<{ id: string }>(`SELECT operation_id AS id FROM field_versions WHERE space_id=$1
    UNION ALL SELECT operation_id AS id FROM template_versions WHERE space_id=$1`, [alpha.spaceId])
  const keys = rows.map(row => row.id)
  expect(keys).toHaveLength(10)
  expect(new Set([...keys, operation]).size).toBe(11)
  // Only the ten child and removal operations identify immutable history entries.
  return { keys, versions: [first, removed], outer: operation }
}

test.each([
  { scenario: 'a blank template alone', blank: true, installed: false, objects: 2, versions: 2, links: 1 },
  { scenario: 'a removed template with reordered and hidden pins', blank: false, installed: false, objects: 4, versions: 7, links: 12 },
  { scenario: 'a removed built-in with eight pinned fields', blank: false, installed: true, objects: 10, versions: 11, links: 26 },
])('private recovery preserves $scenario', async ({ blank, installed, objects, versions, links }) => {
  const local = cluster('test')
  const root = await realpath(await mkdtemp(join(dirname(local.blobs), 'template-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { alpha, beta, owner } = fixture
    const send = transport(fixture)
    const data = installed ? await seedInstalled(send, fixture) : await seed(send, blank)
    const { keys, versions: originals } = data
    const receipts = 'outer' in data ? [...keys, data.outer] : keys
    const head = originals.at(-1)!
    const space = [alpha.spaceId]
    const history = async () => (await owner.query(`SELECT template_id, version, author_id, operation_id,
      committed_at::text AS stamp, account_id IS NULL AS historical FROM template_versions v
      JOIN space_authors a ON (v.space_id,v.author_id)=(a.space_id,a.id) WHERE v.space_id=$1 ORDER BY version`, space)).rows
    const old = await history()
    expect(old).toHaveLength(originals.length)
    await expect(migrate(local, 14)).rejects.toThrow('Cannot roll back nonempty record templates')
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(bytes)).toBe(job.sha256)
    await send(validate, 404, bytes, randomUUID(), beta)

    // Remove only this fixture's write receipts first. The blank-template case
    // must reject a nonempty target even with no field rows or write receipts.
    await owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', [alpha.spaceId, receipts])
    expect((await send(validate, 409, bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
    expect(await history()).toEqual(old)
    await owner.query('DELETE FROM template_versions WHERE space_id=$1', space)
    await owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
    const probe = (await send(validate, 201, bytes)).json<RestoreValidated>()
    expect(probe.counts).toEqual({ objects, versions, links, files: 0, external: 0 })
    expect(await history()).toEqual([])
    expect((await send(all, 200)).json()).toEqual({ items: [], next: null })
    const command = { validationId: probe.validationId, confirmEmpty: true }
    await send('/restores', 404, command, randomUUID(), beta)
    const operation = randomUUID()
    const receipt = (await send('/restores', 201, command, operation)).json<RestoreCompleted>()
    expect(receipt).toMatchObject({ counts: probe.counts, remapped: objects, stage: 'verified' })
    expect((await send('/restores', 201, command, operation)).json()).toEqual(receipt)

    // Learn all replacement IDs through authenticated reads, including the removed head.
    await send(templates + '/' + head.templateId, 404)
    const page = (await send(all, 200)).json<TemplatePage>()
    expect(isTemplatePage(page)).toBe(true)
    expect(page.items).toHaveLength(1)
    const { templateId } = page.items[0]!
    expect(templateId).not.toBe(head.templateId)
    expect(page).toEqual({ items: [{ templateId, version: head.version, removed: head.removed,
      title: head.content.title }], next: null })
    expect((await send(templates, 200)).json()).toEqual(blank ? page : { items: [], next: null })
    expect((await send(all, 200, undefined, randomUUID(), beta)).json()).toEqual({ items: [], next: null })
    const path = templates + '/' + templateId
    await send(path, 404, undefined, randomUUID(), beta)
    const restored = await history()
    expect(restored).toHaveLength(old.length)
    const author = restored[0].author_id
    expect(author).not.toBe(old[0].author_id)
    const mapping = new Map<string, string>()
    for (const [i, original] of originals.entries()) {
      const actual = (await send(path + '?version=' + original.version, 200)).json<TemplateVersion>()
      expect(isTemplateVersion(actual)).toBe(true)
      expect(actual).toMatchObject({ templateId, version: original.version, removed: original.removed })
      expect(actual.content).toEqual(original.content)
      expect(actual.pins).toHaveLength(original.pins.length)
      if (original === head) expect((await send(path, 200)).json()).toEqual(actual)
      expect(restored[i]).toMatchObject({ template_id: templateId, author_id: author, version: original.version,
        stamp: old[i].stamp, historical: true })
      expect(receipts).not.toContain(restored[i].operation_id)
      for (const [index, pin] of actual.pins.entries()) {
        const prev = original.pins[index]!
        expect(pin).toMatchObject({ key: prev.key, version: prev.version })
        for (const name of ['fieldId', 'fieldVersionId'] as const) {
          if (!mapping.has(prev[name])) mapping.set(prev[name], pin[name])
          expect(pin[name]).toBe(mapping.get(prev[name]))
        }
        const read = await send(fields + '/' + pin.fieldId + '?version=' + pin.version, 200)
        expect(read.json()).toEqual({ fieldId: pin.fieldId, fieldVersionId: pin.fieldVersionId, version: pin.version,
          definition: original.content.modules.flatMap(section => section.fields)[index]!.definition })
      }
    }
    expect(mapping.size).toBe(installed ? 16 : blank ? 0 : 5)
    expect(new Set(mapping.values()).size).toBe(mapping.size)
    for (const id of mapping.values()) expect(mapping.has(id)).toBe(false)
    const fieldRows = (await owner.query('SELECT author_id,operation_id FROM field_versions WHERE space_id=$1', space)).rows
    expect(fieldRows).toHaveLength(installed ? 8 : blank ? 0 : 3)
    for (const row of fieldRows) {
      expect(row.author_id).toBe(author)
      expect(receipts).not.toContain(row.operation_id)
    }
    expect(new Set([...fieldRows, ...restored].map(row => row.operation_id)).size).toBe(keys.length)
  } finally {
    if (fixture) {
      const { alpha, owner } = fixture
      try {
        await owner.query('DELETE FROM template_versions WHERE space_id=$1', [alpha.spaceId])
        await owner.query('DELETE FROM field_versions WHERE space_id=$1', [alpha.spaceId])
        await owner.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [alpha.spaceId])
      } finally { await fixture.close() }
    }
    await rm(root, { recursive: true })
  }
})
