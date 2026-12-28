import { expect, test } from 'vitest'
import { exportableMethod, pureMethod } from '../../contracts/workflow-method.ts'
import type { TemplateSnapshot } from '../../contracts/template.ts'
import { methodPackage } from '../../modules/render/template/method-package.ts'
import { renderTemplate } from '../../modules/render/template/render-template.ts'
import { checkMethodPackage } from './method-package-check.ts'

const method: TemplateSnapshot = {
  scope: 'method', version: 1, execution: 'planned', title: '光谱校正 · α',
  steps: [{
    action: '准备空白溶液', rule: '参比 Ag/AgCl，剂量 mg/kg/day', optional: false, dependsOn: [], inputs: ['基质'], outputs: ['空白'],
    experiment: { title: '对照组', version: 3 },
    fields: [
      { label: '浓度', unit: 'mg/L', proposed: { role: 'planned', value: 0 } },
      { label: '稀释', proposed: { role: 'planned', value: false } },
    ],
  }],
}

test('a fixed UTF-8 method produces the same independent four entries, including zero and false', async () => {
  const preview = renderTemplate(method)
  const data = await methodPackage(method, preview)
  checkMethodPackage(Buffer.from(data), method, preview)
  expect(await methodPackage(structuredClone(method), preview)).toEqual(data)
  await expect(methodPackage({ ...method, version: 2 }, preview)).rejects.toThrow('METHOD_VERSION_MISMATCH')
  await expect(methodPackage(Object.assign({ accountId: 'private' }, method), preview))
    .rejects.toThrow('INVALID_TEMPLATE_SNAPSHOT')
})

test.each(['读取/mnt/instrument/raw/fid', '参见／Volumes／谱图／fid', '记录/采集仪/样品/原件',
  '读取 NMR_L18/1/fid', '参见 NMR_L18/1/acqus'])(
  'previous private history remains readable but export rejects %s even inside a nested rule', async rule => {
    const previous = { ...method, steps: [{ ...method.steps[0]!, rule }] }
    expect(pureMethod(previous)).toBe(true)
    expect(exportableMethod(previous)).toBe(false)
    await expect(methodPackage(previous, renderTemplate(previous))).rejects.toThrow('INVALID_TEMPLATE_SNAPSHOT')
  },
)
