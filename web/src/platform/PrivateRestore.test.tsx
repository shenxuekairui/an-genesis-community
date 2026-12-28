// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ComponentProps } from 'react'
import type { RestoreCompleted, RestoreValidated } from '../../../contracts/recovery.ts'
import { PrivateRestore } from './PrivateRestore.tsx'

afterEach(cleanup)
type Port = ComponentProps<typeof PrivateRestore>['port']

const magic = 'eln-backup/1\n'

function fixture() {
  const life = new AbortController()
  const counts = { objects: 4, files: 2, links: 5, versions: 6, external: 1 }
  const ticket: RestoreValidated = {
    validationId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    packageBytes: magic.length + 4 + 3 + 32, formatVersion: 'eln-backup/1', valid: true, supportedFormat: true,
    isHandoffPackage: false, targetSpaceEmpty: true, targetExistingCount: 0, counts, externalCount: 1,
    warnings: ['EXTERNAL_FILES_NEED_REVIEW'], errors: [],
  }
  const result: RestoreCompleted = {
    jobId: crypto.randomUUID(), kind: 'restore', state: 'succeeded', stage: 'verified',
    counts: { ...counts }, remapped: 6, verifiedFiles: 2, externalToCheck: 1,
  }
  const validate = vi.fn<Port['validate']>().mockResolvedValue(ticket)
  const confirm = vi.fn<Port['confirm']>().mockResolvedValue(result)
  const props = { port: { validate, confirm }, signal: life.signal, offline: false }
  return { life, ticket, result, validate, confirm, props }
}

function delayed<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const fileInput = () => screen.getByLabelText('选择私有备份包') as HTMLInputElement
function select(body = 'one') {
  const file = new File([magic, new Uint8Array([0, 0, 0, body.length]), body, new Uint8Array(32)], 'same.elnbackup')
  fireEvent.change(fileInput(), { target: { files: [file] } })
  return file
}
async function ready() {
  const file = select()
  click('预检备份')
  const consent = await screen.findByRole('checkbox')
  click('确认恢复')
  fireEvent.click(consent)
  return file
}

test.each([
  ['eln-handoff/1\n', '交接包'],
  ['eln-method/1\n', '方法模板包'],
  ['PK\x03\x04', 'ZIP'],
  ['unknown', '校验失败'],
])('a non-backup file gets local guidance based on its bytes (%#)', async (prefix, label) => {
  const { props, validate, confirm } = fixture()
  render(<PrivateRestore {...props} />)
  const file = new File([prefix, 'PRIVATE_DATA'], 'same.elnbackup')
  fireEvent.change(fileInput(), { target: { files: [file] } })
  click('预检备份')
  const alert = await screen.findByRole('alert')
  expect(validate).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(alert.textContent).not.toContain('PRIVATE_DATA')
  expect(alert.textContent).toContain(label)
})

test('an unsupported version is rejected locally before any upload or confirmation', async () => {
  const { props, validate, confirm } = fixture()
  render(<PrivateRestore {...props} />)
  const future = new File(['eln-backup/2\nPRIVATE_MANIFEST'], 'future.elnbackup')
  fireEvent.change(fileInput(), { target: { files: [future] } })
  click('预检备份')
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('格式版本不受支持')
  expect(alert.textContent).not.toContain('PRIVATE_MANIFEST')
  expect(validate).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

test.each([
  [magic], [magic + '\0\0\0\0' + 'a'.repeat(48)], [magic + '\0\0\0Z' + 'b'.repeat(32)],
])('an impossible manifest length is rejected without transferring the file (%#)', async contents => {
  const { props, validate, confirm } = fixture()
  render(<PrivateRestore {...props} />)
  const file = new File([contents], 'partial.elnbackup')
  fireEvent.change(fileInput(), { target: { files: [file] } })
  click('预检备份')
  await waitFor(() => expect(screen.queryByRole('alert') || validate.mock.calls.length).toBeTruthy())
  expect(validate).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('校验失败')
})

test('an unrecognized package on this account does not grant a restore ticket', async () => {
  const { props, validate } = fixture()
  validate.mockRejectedValueOnce({ code: 'NOT_FOUND' })
  render(<PrivateRestore {...props} />)
  select()
  click('预检备份')
  expect((await screen.findByRole('alert')).textContent).toContain('备份包的归属或完整性')
  expect(screen.queryByRole('checkbox')).toBeNull()
})

test('only a reviewed empty target can be restored, using the exact preflight receipt and a new key', async () => {
  const { props, validate, confirm, ticket } = fixture()
  render(<PrivateRestore {...props} />)
  click('预检备份')
  expect(validate).not.toHaveBeenCalled()
  const file = await ready()
  expect(validate.mock.calls[0]![0]).toBe(file)
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.getByText(/1 个外链待复核/)).toBeTruthy()
  click('确认恢复')
  await screen.findByText(/恢复完成，已核验/)
  expect(confirm.mock.calls[0]![0]).toBe(ticket)
  expect(confirm.mock.calls[0]![1]).not.toBe(validate.mock.calls[0]![1])
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: '预检备份' })).toBeNull()
})

test('cancel, same-size replacement, a failed retry and offline each invalidate any earlier consent', async () => {
  const { props, validate, confirm, ticket } = fixture()
  const late = delayed<RestoreValidated>()
  validate.mockReturnValueOnce(late.promise)
  const view = render(<PrivateRestore {...props} />)
  select()
  click('预检备份')
  await waitFor(() => expect(validate).toHaveBeenCalledTimes(1))
  click('取消预检')
  expect(validate.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => late.resolve(ticket))
  expect(screen.queryByRole('checkbox')).toBeNull()
  await ready()
  select('two')
  expect(screen.queryByRole('checkbox')).toBeNull()
  await ready()
  validate.mockRejectedValueOnce(new Error('PRIVATE_DIAGNOSTIC'))
  click('预检备份')
  expect((await screen.findByRole('alert')).textContent).not.toContain('PRIVATE_DIAGNOSTIC')
  expect(screen.queryByRole('checkbox')).toBeNull()
  await ready()
  view.rerender(<PrivateRestore {...props} offline />)
  view.rerender(<PrivateRestore {...props} />)
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(confirm).not.toHaveBeenCalled()
})

test('a mismatched package, expired ticket or modified preflight cannot authorize restoration', async () => {
  const { props, validate, ticket, confirm } = fixture()
  render(<PrivateRestore {...props} />)
  select('wrong size')
  click('预检备份')
  await screen.findByRole('alert')
  expect(screen.queryByRole('checkbox')).toBeNull()
  select()
  validate.mockResolvedValueOnce({ ...ticket, expiresAt: new Date(0).toISOString() })
  click('预检备份')
  await screen.findByText(/预检已过期/)
  await ready()
  ticket.counts.links++
  click('确认恢复')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(confirm).not.toHaveBeenCalled()
})

test('lost response and inconsistent counts permit only the original operation until verified', async () => {
  const { props, confirm, result } = fixture()
  confirm.mockRejectedValueOnce(new Error('PRIVATE_RESPONSE')).mockResolvedValueOnce({ ...result, verifiedFiles: 1 })
  render(<PrivateRestore {...props} />)
  await ready()
  click('确认恢复')
  expect((await screen.findByRole('alert')).textContent).not.toContain('PRIVATE_RESPONSE')
  expect(fileInput().disabled).toBe(true)
  expect(screen.queryByRole('button', { name: '预检备份' })).toBeNull()
  click('核实恢复结果')
  fireEvent.click(await screen.findByRole('button', { name: '核实恢复结果' }))
  await screen.findByText(/恢复完成，已核验/)
  expect(confirm).toHaveBeenCalledTimes(3)
  for (const [value, key] of confirm.mock.calls) {
    expect(value).toBe(confirm.mock.calls[0]![0])
    expect(key).toBe(confirm.mock.calls[0]![1])
  }
})

test('offline during commit blocks late success and new packages until the same key is reconciled', async () => {
  const { props, confirm, result } = fixture()
  const late = delayed<RestoreCompleted>()
  confirm.mockReturnValueOnce(late.promise)
  const view = render(<PrivateRestore {...props} />)
  await ready()
  click('确认恢复')
  view.rerender(<PrivateRestore {...props} offline />)
  expect(confirm.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => late.resolve(result))
  click('核实恢复结果')
  expect(confirm).toHaveBeenCalledTimes(1)
  view.rerender(<PrivateRestore {...props} />)
  click('核实恢复结果')
  await screen.findByText(/恢复完成，已核验/)
  expect(confirm.mock.calls[1]![1]).toBe(confirm.mock.calls[0]![1])
})

test('a now populated target requires a new preflight, while a 401 locks the panel', async () => {
  const { props, confirm, validate } = fixture()
  confirm.mockRejectedValueOnce({ code: 'TARGET_NOT_EMPTY', message: 'PRIVATE_RECORD' })
  render(<PrivateRestore {...props} />)
  await ready()
  click('确认恢复')
  await screen.findByText(/并非空空间/)
  expect(screen.queryByText(/PRIVATE_RECORD/)).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  validate.mockRejectedValueOnce({ status: 401 })
  click('预检备份')
  await screen.findByText(/登录已失效/)
  expect(screen.queryByLabelText('选择私有备份包')).toBeNull()
})

test('a switched binding and an aborted session cannot expose late replies', async () => {
  const first = fixture()
  const second = fixture()
  const late = delayed<RestoreCompleted>()
  first.confirm.mockReturnValueOnce(late.promise)
  const view = render(<PrivateRestore {...first.props} />)
  await ready()
  click('确认恢复')
  view.rerender(<PrivateRestore {...second.props} />)
  expect(first.confirm.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => late.resolve(first.result))
  expect(screen.queryByText(/恢复完成，已核验/)).toBeNull()
  expect(fileInput().files?.length).toBe(0)
  const pending = delayed<RestoreValidated>()
  second.validate.mockReturnValueOnce(pending.promise)
  select()
  click('预检备份')
  await waitFor(() => expect(second.validate).toHaveBeenCalledTimes(1))
  act(() => second.life.abort())
  expect(second.validate.mock.calls[0]![2].aborted).toBe(true)
  await act(async () => pending.resolve(second.ticket))
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('登录已失效')
})
