import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { describeSelection, type ReportSourceKind } from '../../../contracts/report.ts'
import { createSessionClient } from './session-client.ts'

const reportId = crypto.randomUUID()
const records = [crypto.randomUUID(), crypto.randomUUID()]
const operation = crypto.randomUUID()
const signal = new AbortController().signal
const base = '/api/v1/reports'
const path = base + '/' + reportId
const snapshot = {
  title: '手动简报', asOf: '2026-12-28T00:00:00.123Z', version: 1, selection: '手选两条',
  citations: [
    { code: 'R-1', version: 7, label: '第一条' }, { code: 'R-2', version: 2, label: '第二条' },
    { code: 'M-1', version: 1, label: '测量' }, { code: 'A-1', version: 4, analysisVersion: 2, label: '分析' },
  ],
  statements: [{ kind: 'executed', text: '已完成', refs: ['R-1', 'R-2', 'M-1', 'A-1'] }], comparisons: [],
}
const auth = () => Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
const preview = (value: unknown = snapshot, key: string = operation) =>
  Response.json(value, { headers: { 'X-Report-Operation': key } })
const created = (version: number, target = reportId) => Response.json({ reportId: target, version }, { status: 201 })
const saved = (version: number, body = '', restores: number | null = null) =>
  ({ reportId, version, body, restores, snapshot: { ...snapshot, version } })
const failure = { code: 'INVALID_RESPONSE' }
const stale = { code: 'STALE_SESSION' }
const input = { code: 'INVALID_INPUT' }

async function setup(...responses: (Response | Promise<Response> | Error)[]) {
  const pending = [auth(), ...responses]
  const send = vi.fn<typeof fetch>(async () => {
    const response = pending.shift()
    if (response instanceof Error) throw response
    if (!response) throw new Error('UNEXPECTED_REQUEST')
    return response
  })
  const host = createSessionClient(send)
  const account = await host.current()
  send.mockClear()
  const expired = vi.fn()
  const client = host.bindReportHistory(account, expired)
  const paths = () => send.mock.calls.map(([url]) => url)
  const headers = (index: number) => new Headers(send.mock.calls[index]?.[1]?.headers)
  const body = (index: number): unknown => JSON.parse(String(send.mock.calls[index]?.[1]?.body))
  return { client, host, account, expired, paths, headers, body }
}

test('PDF 下载绑定会话与固定版本，拒收串版、截断、过大及非 PDF 内容', async () => {
  const edition = saved(2, '已存正文')
  const bytes = '%PDF-1.7\n%%EOF\n'
  const pdf = (extra: Record<string, string> = {}, raw = bytes) => new Response(raw, { headers: {
    'Content-Type': 'application/pdf', 'Content-Length': String(bytes.length),
    'Content-Disposition': 'attachment; filename="an-genesis-report-v2.pdf"',
    'X-Report-Id': reportId, 'X-Report-Version': '2', ...extra,
  } })
  const bad = [pdf({ 'X-Report-Id': crypto.randomUUID() }), pdf({ 'X-Report-Version': '1' }),
    pdf({ 'Content-Length': '16777217' }), pdf({ 'Content-Type': 'text/plain' }),
    pdf({}, bytes.slice(0, -1)), pdf({}, bytes.replace('EOF', 'END')), pdf({}, bytes + 'x')]
  const { client, headers, paths } = await setup(Response.json(edition), pdf(), ...bad)
  const source = await client.read(reportId, 2, signal)
  expect(await (await client.downloadPdf(source, signal)).text()).toBe(bytes)
  expect(paths()).toEqual([path + '?version=2', path + '/versions/2/pdf'])
  expect(headers(1).get('Accept')).toBe('application/pdf')
  await expect(client.downloadPdf({ ...source, body: '未保存' }, signal)).rejects.toMatchObject(input)
  for (const _ of bad) await expect(client.downloadPdf(source, signal)).rejects.toMatchObject(failure)
})

test('预览授权只属于该绑定的原对象，保存使用原选择和原键，确认后重试只读固定版', async () => {
  const { client, host, account, paths, headers, body } = await setup(preview(), new Error('offline'), created(1),
    Response.json({ ...saved(1), snapshot: { ...snapshot, asOf: '2026-12-29T00:00:00.123Z' } }),
    Response.json(saved(1)))
  const ids = [...records, records[0]!]
  const shown = await client.preview(ids, signal)
  ids.length = 0
  expect(shown).toStrictEqual(snapshot)
  expect(Object.isFrozen(shown.citations[0])).toBe(true)
  expect(body(0)).toEqual({ recordIds: records })
  expect(headers(0).has('Idempotency-Key')).toBe(false)
  expect(() => client.prepareCreate(structuredClone(shown))).toThrow('INVALID_INPUT')
  expect(() => host.bindReportHistory(account).prepareCreate(shown)).toThrow('INVALID_INPUT')
  const attempt = client.prepareCreate(shown)
  expect(paths()).toEqual([base + '/preview'])
  await expect(attempt.save(signal)).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED' })
  expect(attempt.confirmed).toBe(false)
  await expect(attempt.save(signal)).rejects.toMatchObject(failure)
  expect(attempt.confirmed).toBe(true)
  expect(await client.prepareCreate(shown).save(signal)).toStrictEqual(saved(1))
  expect(paths()).toEqual([base + '/preview', base, base, path + '?version=1', path + '?version=1'])
  for (const index of [1, 2]) {
    expect(body(index)).toStrictEqual({ recordIds: records })
    expect(headers(index).get('Idempotency-Key') === operation).toBe(true)
    expect(headers(index).has('X-CSRF-Token')).toBe(true)
  }
  expect(headers(4).has('Idempotency-Key')).toBe(false)
})

test('未签发、错误版次、顺序错位或不完整的预览不可用于保存', async () => {
  const { client, paths } = await setup(Response.json(snapshot), preview(snapshot, 'bad'), preview({ ...snapshot, version: 2 }),
    preview({ ...snapshot, citations: snapshot.citations.toReversed() }), preview({ ...snapshot, statements: [] }), preview())
  for (const ids of [[], ['bad'], Array<string>(101).fill(records[0]!)]) {
    await expect(client.preview(ids, signal)).rejects.toMatchObject(input)
  }
  expect(paths()).toHaveLength(0)
  for (const ids of [records, records, records, records, records, [records[0]!]]) {
    await expect(client.preview(ids, signal)).rejects.toMatchObject(failure)
  }
})

test.each(['date', 'project', 'date-project', 'view'] as const)('来源 %s 随同一选择预览、核对引文、保存及回读', async sourceKind => {
  const exact = { ...snapshot, sourceKind, selection: describeSelection(2, sourceKind) }
  const edition = { ...saved(1), snapshot: exact }
  const citation = { kind: 'measurement', code: 'M-1', version: 1, recordVersion: 6, label: '读数', readings: [] }
  const { client, paths, body, headers } = await setup(preview(exact), Response.json(citation),
    new Error('offline'), created(1), Response.json(edition))
  const shown = await client.preview([...records, records[0]!], signal, sourceKind)
  expect(shown).toStrictEqual(exact)
  expect(await client.previewCitation(shown, 'M-1', signal)).toStrictEqual(citation)
  const pending = client.prepareCreate(shown)
  await expect(pending.save(signal)).rejects.toMatchObject({ code: 'NETWORK_INTERRUPTED' })
  expect(await pending.save(signal)).toStrictEqual(edition)
  expect(paths()).toEqual([base + '/preview', base + '/preview/citations/M-1', base, base, path + '?version=1'])
  const selection = { recordIds: records, sourceKind }
  expect(body(0)).toStrictEqual(selection)
  expect(body(1)).toStrictEqual({ ...selection, operationId: operation })
  expect(headers(1).has('Idempotency-Key')).toBe(false)
  for (const index of [2, 3]) {
    expect(body(index)).toStrictEqual(selection)
    expect(headers(index).get('Idempotency-Key')).toBe(operation)
  }
})

test('拒绝自由文本、丢失或错配的来源，保存已确认后只重读原版', async () => {
  const project = { ...snapshot, sourceKind: 'project', selection: describeSelection(2, 'project') }
  const { client, paths } = await setup(preview(), preview(project), preview(project), preview(project),
    created(1), Response.json(saved(1)), Response.json({ ...saved(1), snapshot: project }))
  await expect(client.preview(records, signal, '合成课题名' as ReportSourceKind)).rejects.toMatchObject(input)
  expect(paths()).toHaveLength(0)
  await expect(client.preview(records, signal, 'date')).rejects.toMatchObject(failure)
  await expect(client.preview(records, signal)).rejects.toMatchObject(failure)
  await expect(client.preview(records, signal, 'date-project')).rejects.toMatchObject(failure)
  const command = client.prepareCreate(await client.preview(records, signal, 'project'))
  await expect(command.save(signal)).rejects.toMatchObject(failure)
  expect(command.confirmed).toBe(true)
  expect((await command.save(signal)).snapshot).toStrictEqual(project)
  expect(paths().slice(4)).toEqual([base, path + '?version=1', path + '?version=1'])
})

test('预览依据使用原始预览及有序选择，不带写入键，不消费后续保存授权', async () => {
  const record = { kind: 'record', code: 'R-2', version: 2, body: '原记录', sections: {}, fields: [] }
  const measurement = { kind: 'measurement', code: 'M-1', version: 1, recordVersion: 6, label: '读数', readings: [] }
  const analysis = { kind: 'analysis', code: 'A-1', version: 4, selectedVersion: 2, label: '分析', body: '原分析', readings: [] }
  const { client, host, account, paths, headers, body } = await setup(preview(),
    Response.json(record), Response.json(measurement), Response.json(analysis), created(1), Response.json(saved(1)))
  const inputIds = [...records, records[0]!]
  const shown = await client.preview(inputIds, signal)
  inputIds.reverse()
  inputIds.length = 0
  const read = (code: string) => client.previewCitation(shown, code, signal)
  await expect(client.previewCitation(structuredClone(shown), 'M-1', signal)).rejects.toMatchObject(input)
  await expect(host.bindReportHistory(account).previewCitation(shown, 'A-1', signal)).rejects.toMatchObject(input)
  await expect(client.previewCitation(shown, 'R-1', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  for (const code of ['R-3', 'M-2', 'A-2', 'A-1/extra']) await expect(read(code)).rejects.toMatchObject(input)
  expect(paths()).toEqual([base + '/preview'])
  for (const item of [record, measurement, analysis]) expect(await read(item.code)).toStrictEqual(item)
  expect(paths()).toEqual([base + '/preview', ...['R-2', 'M-1', 'A-1'].map(code => base + '/preview/citations/' + code)])
  for (const index of [1, 2, 3]) {
    expect(body(index)).toStrictEqual({ operationId: operation, recordIds: records })
    expect(headers(index).has('Idempotency-Key')).toBe(false)
    expect(headers(index).get('X-CSRF-Token')).toBe('synthetic')
  }
  expect(await client.prepareCreate(shown).save(signal)).toStrictEqual(saved(1))
  expect(headers(4).get('Idempotency-Key')).toBe(operation)
  expect(body(4)).toStrictEqual({ recordIds: records })
})

test('预览拒收错号、错版、错误选版和未获授权的分析正文', async () => {
  const selected = { kind: 'analysis', code: 'A-1', version: 4, selectedVersion: 2, label: '分析', body: '未授权正文', readings: [] }
  const bad = [
    { ...selected, code: 'A-2' }, { ...selected, version: 5 }, { ...selected, selectedVersion: 3 },
    { kind: 'analysis', code: 'A-1', version: 4, selectedVersion: null },
    { ...selected, selectedVersion: null }, { ...selected, extra: '私有字段' },
  ]
  const { client } = await setup(preview(), ...bad.map(item => Response.json(item)),
    Response.json({ kind: 'measurement', code: 'M-1', version: 2, recordVersion: 7, label: '读数', readings: [] }))
  const shown = await client.preview(records, signal)
  for (const _ of bad) await expect(client.previewCitation(shown, 'A-1', signal)).rejects.toMatchObject(failure)
  await expect(client.previewCitation(shown, 'M-1', signal)).rejects.toMatchObject(failure)
})

test('同号重新登录后，迟到的预览依据和旧预览凭据均不可使用', async () => {
  let resolve!: (response: Response) => void
  const { client, host, paths } = await setup(preview(), new Promise<Response>(done => { resolve = done }), auth())
  const shown = await client.preview(records, signal)
  const pending = client.previewCitation(shown, 'M-1', signal)
  const renewed = host.bindReportHistory(await host.current())
  resolve(Response.json({ kind: 'measurement', code: 'M-1', version: 1, recordVersion: 7, label: '旧测量', readings: [] }))
  await expect(pending).rejects.toMatchObject(stale)
  await expect(renewed.previewCitation(shown, 'M-1', signal)).rejects.toMatchObject(input)
  expect(paths()).toEqual([base + '/preview', base + '/preview/citations/M-1', '/api/v1/session'])
})

test('编辑与恢复分别锁定原版、正文和独立操作键，拒绝被改写的回读', async () => {
  const text = 'R-1 原始记录\n保留 0.00'
  const { client, paths, headers, body } = await setup(Response.json(saved(1)),
    created(2, crypto.randomUUID()), created(2), Response.json(saved(2, '错误正文')), Response.json(saved(2, text)),
    created(3), Response.json(saved(3, text, 1)), Response.json(saved(3, '', 1)))
  expect(await client.read(reportId, undefined, signal)).toStrictEqual(saved(1))
  const edit = { baseVersion: 1, body: text }
  const write = client.prepareEdit(reportId, edit)
  edit.body = '另一个草稿'
  await expect(write.save(signal)).rejects.toMatchObject(failure)
  expect(write.confirmed).toBe(false)
  await expect(write.save(signal)).rejects.toMatchObject(failure)
  expect(write.confirmed).toBe(true)
  expect(await write.save(signal)).toEqual(saved(2, text))
  const restore = client.prepareRestore(reportId, { baseVersion: 2, fromVersion: 1 })
  await expect(restore.save(signal)).rejects.toMatchObject(failure)
  expect(restore.confirmed).toBe(true)
  expect(await restore.save(signal)).toEqual(saved(3, '', 1))
  expect(paths()).toEqual([path, path + '/edit', path + '/edit', path + '?version=2', path + '?version=2',
    path + '/restore', path + '?version=3', path + '?version=3'])
  expect(body(1)).toStrictEqual({ baseVersion: 1, body: text })
  expect(body(2)).toEqual(body(1))
  expect(body(5)).toStrictEqual({ baseVersion: 2, fromVersion: 1 })
  const keys = [1, 2, 5].map(i => headers(i).get('Idempotency-Key'))
  expect(keys.every(key => !!key && key !== operation)).toBe(true)
  expect(keys[0] === keys[1] && keys[0] !== keys[2]).toBe(true)
})

test('恢复未打开过的旧版时先读双方原文，后续核对必须匹配原版和恢复指向', async () => {
  const { client, paths } = await setup(Response.json(saved(4, '本版')), Response.json(saved(2, '旧版')),
    created(5), Response.json(saved(5, '旧版', 1)), Response.json(saved(5, '旧版', 2)))
  const write = client.prepareRestore(reportId, { baseVersion: 4, fromVersion: 2 })
  await expect(write.save(signal)).rejects.toMatchObject(failure)
  expect(await write.save(signal)).toStrictEqual(saved(5, '旧版', 2))
  expect(paths()).toEqual([path + '?version=4', path + '?version=2', path + '/restore',
    path + '?version=5', path + '?version=5'])
})

test('拒绝错误的目录游标、历史版次和跨版本引文，不泄露未选分析内容', async () => {
  const row = { reportId, version: 3, title: snapshot.title, asOf: snapshot.asOf }
  const record = { kind: 'record', code: 'R-1', version: 7, body: '原记录', sections: {}, fields: [] }
  const analysis = { kind: 'analysis', code: 'A-1', version: 4, selectedVersion: 2, label: '原分析', body: '结论', readings: [] }
  const measurement = { kind: 'measurement', code: 'M-1', version: 1, recordVersion: 7, label: '测量', readings: [] }
  const { client, paths } = await setup(Response.json({ items: [row, row], next: null }),
    Response.json({ items: [row], next: crypto.randomUUID() }), Response.json({ items: [row], next: null }),
    Response.json(saved(2)), Response.json({ ...saved(3), snapshot: saved(2).snapshot }), Response.json(saved(3)),
    Response.json({ ...record, version: 6 }), Response.json(record), Response.json(measurement),
    Response.json({ ...analysis, selectedVersion: null }), Response.json({ ...analysis, selectedVersion: 1 }),
    Response.json(analysis))
  await expect(client.list(null, signal)).rejects.toMatchObject(failure)
  await expect(client.list(null, signal)).rejects.toMatchObject(failure)
  const after = crypto.randomUUID()
  expect(await client.list(after, signal)).toEqual({ items: [row], next: null })
  expect(paths().at(-1)).toBe(base + '?after=' + after)
  await expect(client.read(reportId, 3, signal)).rejects.toMatchObject(failure)
  await expect(client.read(reportId, 3, signal)).rejects.toMatchObject(failure)
  expect(await client.read(reportId, 3, signal)).toEqual(saved(3))
  const cite = (code: string) => client.citation(reportId, 3, code, signal)
  await expect(cite('R-3')).rejects.toMatchObject(input)
  await expect(cite('R-1')).rejects.toMatchObject(failure)
  expect(await cite('R-1')).toEqual(record)
  expect(await cite('M-1')).toEqual(measurement)
  await expect(cite('A-1')).rejects.toMatchObject(failure)
  await expect(cite('A-1')).rejects.toMatchObject(failure)
  expect(await cite('A-1')).toEqual(analysis)
  expect(paths().slice(-6)).toEqual(['R-1', 'R-1', 'M-1', 'A-1', 'A-1', 'A-1']
    .map(code => path + '/versions/3/citations/' + code))
})

test('提交后取消不能使用迟到回执，下一次保存仍用原键', async () => {
  let resolve!: (response: Response) => void
  const { client, headers, paths } = await setup(preview(), new Promise<Response>(done => { resolve = done }),
    created(1), Response.json(saved(1)))
  const attempt = client.prepareCreate(await client.preview(records, signal))
  const controller = new AbortController()
  const pending = attempt.save(controller.signal)
  controller.abort()
  resolve(created(1))
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(attempt.confirmed).toBe(false)
  expect(paths()).toEqual([base + '/preview', base])
  expect(await attempt.save(signal)).toEqual(saved(1))
  expect(headers(1).get('Idempotency-Key') === operation && headers(2).get('Idempotency-Key') === operation).toBe(true)
})

test('同号重登后旧提交的迟到回执不能触发回读或换键', async () => {
  let resolve!: (response: Response) => void
  const { client, host, account, paths } = await setup(preview(), new Promise<Response>(done => { resolve = done }), auth())
  expect(() => host.bindReportHistory({ ...account, spaceId: crypto.randomUUID() })).toThrow('STALE_SESSION')
  const shown = await client.preview(records, signal)
  const attempt = client.prepareCreate(shown)
  const pending = attempt.save(signal)
  await expect(attempt.save(signal)).rejects.toMatchObject({ code: 'BUSY' })
  const renewed = host.bindReportHistory(await host.current())
  resolve(created(1))
  await expect(pending).rejects.toMatchObject(stale)
  await expect(attempt.save(signal)).rejects.toMatchObject(stale)
  expect(() => renewed.prepareCreate(shown)).toThrow('INVALID_INPUT')
  expect(paths()).toEqual([base + '/preview', base, '/api/v1/session'])
})

test('取消和无效参数不发出写入，登录过期回调仅通知原绑定', async () => {
  const { client, paths, expired } = await setup(Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 }))
  const stopped = AbortSignal.abort()
  await expect(client.preview(records, stopped)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.read(reportId, 0, signal)).rejects.toMatchObject(input)
  await expect(client.list('bad', signal)).rejects.toMatchObject(input)
  await expect(client.citation(reportId, 1, 'R-1/extra', signal)).rejects.toMatchObject(input)
  expect(() => client.prepareEdit(reportId, { baseVersion: 1, body: '坏\0值' })).toThrow('INVALID_INPUT')
  expect(() => client.prepareRestore(reportId, { baseVersion: 2, fromVersion: 2 })).toThrow('INVALID_INPUT')
  const attempt = client.prepareEdit(reportId, { baseVersion: 1, body: '新正文' })
  await expect(attempt.save(stopped)).rejects.toMatchObject({ name: 'AbortError' })
  expect(paths()).toHaveLength(0)
  await expect(client.list(null, signal)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
  await expect(attempt.save(signal)).rejects.toMatchObject(stale)
  expect(expired).toHaveBeenCalledTimes(1)
  expect(paths()).toEqual([base])
})
