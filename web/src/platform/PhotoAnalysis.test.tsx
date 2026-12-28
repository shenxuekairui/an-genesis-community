// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { PhotoAnalysis } from './PhotoAnalysis.tsx'
import type { AiPreparation, AiReport, PhotoAiPort, PhotoAiProps } from './photo-ai-types.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function fixture() {
  const controller = new AbortController()
  const photos = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), file: new File(['合成'], 'test.png', { type: 'image/png' }), url: 'blob:synthetic-' + i,
  }))
  const prepared: AiPreparation = {
    preview: {
      previewId: crypto.randomUUID(), scopeDigest: 'a'.repeat(64), modelId: 'deepseek',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      renderedInputs: { items: [{ kind: 'image', pngBase64: 'YWJjZGVmZ2hp' }], context: '' },
    },
    request: { modelId: 'deepseek', context: '', targetVersions: [],
      sourceRefs: [{ sourceId: crypto.randomUUID(), version: 1, locator: { kind: 'page', page: 1 } }] },
  }
  const report: AiReport = {
    transcript: '合成转写', body: '合成建议', sections: { observation: '待核对观察' }, warnings: ['时间不明'],
  }
  const receipt = { recordId: crypto.randomUUID(), version: 1, revisionId: crypto.randomUUID() }
  const port = {
    settings: vi.fn<PhotoAiPort['settings']>().mockResolvedValue({ enabled: true }),
    configure: vi.fn<PhotoAiPort['configure']>().mockResolvedValue(undefined),
    prepare: vi.fn<PhotoAiPort['prepare']>().mockResolvedValue(prepared),
    analyze: vi.fn<PhotoAiPort['analyze']>().mockResolvedValue(report),
    save: vi.fn<PhotoAiPort['save']>().mockResolvedValue(receipt),
  }
  const props: PhotoAiProps = { port, photos, offline: false, signal: controller.signal, onClose: vi.fn() }
  return { controller, props, port, prepared, receipt }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => fireEvent.click(button(name))
const back = () => fireEvent(window, new Event('eln-device-back', { cancelable: true }))
const confirm = '确认发送给 DeepSeek'
const check = '我已对照原图核对正文和各节内容'
const save = '确认保存实验记录'

async function preview() {
  await screen.findByText('关闭 AI')
  click('选择图片 2')
  click('生成预览')
  const image = await screen.findByAltText('发送预览 1')
  expect(image.getAttribute('src')).toBe('data:image/png;base64,YWJjZGVmZ2hp')
  expect(button(confirm).disabled).toBe(true)
  Object.defineProperties(image, { naturalWidth: { value: 2 }, naturalHeight: { value: 1 } })
  fireEvent.load(image)
}

test('explicit consent, ordered selection of up to four photos and cancellation before dispatch', async () => {
  const { props, port } = fixture()
  port.settings.mockResolvedValue({ enabled: false })
  render(<PhotoAnalysis {...props} />)
  await screen.findByText('启用 AI')
  expect(button('选择图片 1').getAttribute('aria-pressed')).toBe('false')
  for (const i of [2, 4, 1, 3]) click('选择图片 ' + i)
  expect(button('选择图片 5').disabled).toBe(true)
  expect(button('生成预览').disabled).toBe(true)
  click('启用 AI')
  await screen.findByText('关闭 AI')
  expect(port.configure.mock.calls[0]?.[0]).toBe(true)
  for (const i of [1, 4, 3]) click('选择图片 ' + i)
  expect(port.prepare).not.toHaveBeenCalled()
  click('生成预览')
  await screen.findByAltText('发送预览 1')
  expect(port.prepare.mock.calls[0]?.[0]).toEqual([props.photos[1]])
  back()
  expect(screen.queryByAltText('发送预览 1')).toBeNull()
  expect(props.onClose).not.toHaveBeenCalled()
  click('关闭 AI')
  await screen.findByText('启用 AI')
  expect(port.configure.mock.calls[1]?.[0]).toBe(false)
  expect(port.analyze).not.toHaveBeenCalled()
  expect(port.save).not.toHaveBeenCalled()
})

test('manual check resets after edits and a lost receipt can only replay the same preparation and report', async () => {
  const { props, port, prepared, receipt } = fixture()
  port.save.mockRejectedValueOnce(new Error('SAVE_UNCONFIRMED'))
  render(<PhotoAnalysis {...props} />)
  await preview()
  expect(port.analyze).not.toHaveBeenCalled()
  click(confirm)
  await screen.findByText('时间不明')
  expect(screen.getByText('合成转写')).toBeTruthy()
  expect(screen.getByAltText('原图 1').getAttribute('src')).toBe(props.photos[1]!.url)
  expect(port.save).not.toHaveBeenCalled()
  expect(button(save).disabled).toBe(true)
  fireEvent.click(screen.getByLabelText(check))
  fireEvent.change(screen.getByLabelText('正文'), { target: { value: '人工正文' } })
  expect(button(save).disabled).toBe(true)
  fireEvent.click(screen.getByLabelText(check))
  fireEvent.change(screen.getByLabelText('观察'), { target: { value: '人工观察' } })
  expect(button(save).disabled).toBe(true)
  fireEvent.click(screen.getByLabelText(check))
  click(save)
  await screen.findByText('用原请求核对保存')
  expect((screen.getByLabelText('正文') as HTMLTextAreaElement).readOnly).toBe(true)
  back()
  click('继续核对')
  click('用原请求核对保存')
  await screen.findByText(receipt.recordId)
  expect(port.save).toHaveBeenCalledTimes(2)
  expect(port.save.mock.calls[0]![1]).toMatchObject({ body: '人工正文', sections: { observation: '人工观察' } })
  for (const [p, report] of port.save.mock.calls) {
    expect(p).toBe(prepared)
    expect(report).toBe(port.save.mock.calls[0]![1])
  }
  expect(port.analyze).toHaveBeenCalledTimes(1)
  click('返回快记')
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('expired preview fails at the final click even if the device timer was suspended', async () => {
  const { props, port, prepared } = fixture()
  render(<PhotoAnalysis {...props} />)
  await preview()
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(prepared.preview.expiresAt) + 1)
  click(confirm)
  expect(screen.getByText(/预览已过期/)).toBeTruthy()
  expect(port.analyze).not.toHaveBeenCalled()
})

test('an offline mount makes no requests, a back action aborts analysis, and late success is ignored', async () => {
  const { props, port } = fixture()
  let resolve!: (value: AiReport) => void
  port.analyze.mockReturnValue(new Promise<AiReport>(done => { resolve = done }))
  const view = render(<PhotoAnalysis {...props} offline />)
  expect(port.settings).not.toHaveBeenCalled()
  expect(button('生成预览').disabled).toBe(true)
  view.rerender(<PhotoAnalysis {...props} />)
  await preview()
  click(confirm)
  click(confirm)
  expect(port.analyze).toHaveBeenCalledOnce()
  back()
  expect(port.analyze.mock.calls[0]![1].aborted).toBe(true)
  expect(button('生成预览').disabled).toBe(true)
  expect(screen.getByText(/正在结束上次请求/)).toBeTruthy()
  await act(async () => { resolve({ transcript: '', body: '迟到', warnings: [], sections: {} }) })
  expect(button('生成预览').disabled).toBe(false)
  expect(screen.queryByText('迟到')).toBeNull()
  expect(port.save).not.toHaveBeenCalled()
})

test('while the notebook rechecks access the portal disappears, keeps edits and clears consent', async () => {
  const { props, port } = fixture()
  const view = render(<PhotoAnalysis {...props} />)
  await preview()
  view.rerender(<PhotoAnalysis {...props} paused />)
  expect(screen.queryByAltText('发送预览 1')).toBeNull()
  expect(back()).toBe(true)
  expect(port.analyze).not.toHaveBeenCalled()
  view.rerender(<PhotoAnalysis {...props} />)
  expect(button(confirm).disabled).toBe(true)
  const image = screen.getByAltText('发送预览 1')
  Object.defineProperties(image, { naturalWidth: { value: 2 }, naturalHeight: { value: 1 } })
  fireEvent.load(image)
  click(confirm)
  await screen.findByText('时间不明')
  fireEvent.change(screen.getByLabelText('正文'), { target: { value: '人工复核' } })
  fireEvent.click(screen.getByLabelText(check))
  view.rerender(<PhotoAnalysis {...props} paused />)
  expect(document.querySelector('dialog')).toBeNull()
  expect(back()).toBe(true)
  view.rerender(<PhotoAnalysis {...props} />)
  expect(screen.getByDisplayValue('人工复核')).toBeTruthy()
  expect(button(save).disabled).toBe(true)
  expect(port.save).not.toHaveBeenCalled()
})

test('a retired text model is cleared only through an explicit labelled action', async () => {
  const { props, port } = fixture()
  port.settings.mockResolvedValue({ enabled: false, clearTextModel: true })
  render(<PhotoAnalysis {...props} />)
  await screen.findByText(/原文字模型已不可用/)
  expect(port.configure).not.toHaveBeenCalled()
  click('清除旧选择并启用 AI')
  await screen.findByText('关闭 AI')
  expect(port.configure.mock.calls[0]?.[2]).toBe(true)
})

test('unmount and session retirement cancel preparation without exposing stale images', async () => {
  const { props, port, controller } = fixture()
  port.prepare.mockImplementation(() => new Promise(() => {}))
  const view = render(<PhotoAnalysis {...props} />)
  await screen.findByText('关闭 AI')
  click('选择图片 1')
  click('生成预览')
  await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())
  act(() => controller.abort())
  expect(port.prepare.mock.calls[0]![1].aborted).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  view.rerender(<PhotoAnalysis {...props} signal={new AbortController().signal} />)
  await screen.findByText('关闭 AI')
  click('选择图片 2')
  click('生成预览')
  view.unmount()
  expect(port.prepare.mock.calls[1]![1].aborted).toBe(true)
})

test('two images stay in chosen order and a failed second preview blocks dispatch', async () => {
  const { props, port, prepared } = fixture()
  prepared.request.sourceRefs.push({ sourceId: crypto.randomUUID(), version: 1, locator: { kind: 'page', page: 1 } })
  prepared.preview.renderedInputs.items.push({ kind: 'image', pngBase64: 'c2Vjb25kMTIz' })
  render(<PhotoAnalysis {...props} />)
  await screen.findByText('关闭 AI')
  click('选择图片 3')
  click('选择图片 2')
  click('生成预览')
  const first = await screen.findByAltText('发送预览 1')
  expect(port.prepare.mock.calls[0]![0]).toEqual([props.photos[2], props.photos[1]])
  Object.defineProperties(first, { naturalWidth: { value: 1 }, naturalHeight: { value: 1 } })
  fireEvent.load(first)
  expect(button(confirm).disabled).toBe(true)
  fireEvent.error(screen.getByAltText('发送预览 2'))
  expect(screen.getByRole('alert').textContent).toContain('图片显示失败')
  expect(button(confirm).disabled).toBe(true)
  expect(port.analyze).not.toHaveBeenCalled()
})
