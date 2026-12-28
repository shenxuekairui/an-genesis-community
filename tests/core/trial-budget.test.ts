import { mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { photoTrial, trialBudget } from '../../infra/local/trial-budget.ts'
import { trialDeployments } from '../../server/src/ai/trial-deployments.ts'
import { modelQuota } from '../../server/src/ai/attempt.ts'

test('repeat DeepSeek trials are confined to approved images and never spend or reset the initial budget', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eln-photo-trial-'))
  try {
    const env = { ELN_DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: 'synthetic' }
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('test'))
    const first = trialBudget(root)
    for (let i = 0; i < 3; i++) expect(first()).toBe(true)
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'white' } }).png().toBuffer()
    const image = { kind: 'image' as const, pngBase64: png.toString('base64') }
    const opts = { photoTrial: photoTrial(root, createHash('sha256').update(png).digest('hex')) }
    expect(() => photoTrial(root, '')).toThrow('INVALID_PHOTO_TRIAL')
    expect(() => trialDeployments({ ...env, ELN_OPENAI_MODEL: 'gpt-5.4-mini' }, send, first, opts))
      .toThrow('INVALID_PHOTO_TRIAL')
    const binding = trialDeployments(env, send, first, opts).resolve('deepseek-flash')!
    expect(binding.model.text).toBe(false)
    const signal = new AbortController().signal
    const other = { ...image, pngBase64: Buffer.concat([png, Buffer.from('x')]).toString('base64') }
    for (const input of [
      { context: 'other', items: [image] }, { context: '', items: [image, other] },
      { context: '', items: [{ kind: 'text' as const, text: 'extra' }] },
    ]) await expect(binding.adapter(input, signal)).rejects.toBe(modelQuota)
    expect(send).not.toHaveBeenCalled()
    for (let i = 0; i < 4; i++) {
      await expect(binding.adapter({ context: '', items: [image] }, signal)).rejects.toThrow('MODEL_UNAVAILABLE')
    }
    expect(send).toHaveBeenCalledTimes(4)
    expect(first()).toBe(false)
    expect(readdirSync(root).filter(name => name.startsWith('c03-photo-'))).toHaveLength(4)
  } finally {
    for (const file of readdirSync(root)) if (/^c03-(photo|request)-[0-9a-f-]+\.used$/.test(file)) unlinkSync(join(root, file))
    rmdirSync(root)
  }
})

test('a restarted host and both providers share three reservations. Missing storage fails closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eln-trial-'))
  const main = 'deepseek-flash'
  const other = 'gpt-5.4-mini'
  const env = { ELN_DEEPSEEK_MODEL: main, DEEPSEEK_API_KEY: 'synthetic-D',
    ELN_OPENAI_MODEL: other, OPENAI_API_KEY: 'synthetic-G' }
  const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('synthetic failure'))
  const input = { context: '', items: [{ kind: 'text' as const, text: '合成' }] }
  const dispatch = (model: string, instance = root) =>
    trialDeployments(env, send, trialBudget(instance)).resolve(model)!.adapter(input, new AbortController().signal)
  const slots = [1, 2, 3].map(i => 'c03-request-' + i + '.used')
  try {
    await expect(dispatch(main, join(root, 'missing'))).rejects.toThrow(/^MODEL_UNAVAILABLE$/)
    expect(send).not.toHaveBeenCalled()
    for (const model of [main, other, main]) await expect(dispatch(model)).rejects.toThrow(/^MODEL_UNAVAILABLE$/)
    for (const model of [other, main]) await expect(dispatch(model)).rejects.toBe(modelQuota)
    expect(send).toHaveBeenCalledTimes(3)
    expect(readdirSync(root).sort()).toEqual(slots)
    for (const slot of slots) expect(statSync(join(root, slot)).size).toBe(0)
  } finally {
    for (const name of readdirSync(root)) if (slots.includes(name)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})
