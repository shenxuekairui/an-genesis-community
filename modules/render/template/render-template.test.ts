import { describe, expect, test } from 'vitest'
import {
  isTemplateSnapshot as contractIsTemplateSnapshot,
  templateSnapshot as contractTemplateSnapshot,
  type TemplateSnapshot,
} from '../../../contracts/template.ts'
import {
  INVALID_TEMPLATE_SNAPSHOT_ERROR as indexErrorCode,
  hasForbiddenTemplateText as indexHasForbiddenTemplateText,
  isTemplateSnapshot as indexIsTemplateSnapshot,
  renderTemplate as indexRenderTemplate,
  templateSnapshot as indexTemplateSnapshot,
} from './index.ts'
import {
  INVALID_TEMPLATE_SNAPSHOT_ERROR,
  hasForbiddenTemplateText,
  renderTemplate,
} from './render-template.ts'

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

const prepare = {
  action: '准备对照',
  optional: false,
  dependsOn: [],
  inputs: ['待测材料'],
  outputs: ['对照组'],
  fields: [],
} as const

const prepareTreatment = {
  ...prepare,
  action: '准备处理组',
  outputs: ['处理组'],
} as const

const compare = {
  action: '比较',
  optional: false,
  dependsOn: [1, 2],
  inputs: ['对照组', '处理组'],
  outputs: ['差异'],
  experiment: { title: '通用比较', version: 2 },
  rule: '条件不同则分列',
  fields: [
    { label: '偏移', unit: 'mV', proposed: { role: 'planned', value: 0 } },
    { label: '启用补偿', proposed: { role: 'planned', value: false } },
    { label: '重复次数' },
  ],
} as const

const goldenMethod = {
  scope: 'method',
  title: '对照方案',
  version: 3,
  execution: 'planned',
  steps: [prepare, prepareTreatment, compare],
} as const satisfies TemplateSnapshot

describe('module exports', () => {
  test('index.ts re-exports renderer helpers and contract primitives identically', () => {
    expect(indexRenderTemplate).toBe(renderTemplate)
    expect(indexErrorCode).toBe(INVALID_TEMPLATE_SNAPSHOT_ERROR)
    expect(indexErrorCode).toBe('INVALID_TEMPLATE_SNAPSHOT')
    expect(indexHasForbiddenTemplateText).toBe(hasForbiddenTemplateText)
    expect(indexIsTemplateSnapshot).toBe(contractIsTemplateSnapshot)
    expect(indexTemplateSnapshot).toBe(contractTemplateSnapshot)
  })
})

describe('golden converging parallel branches, display order, and immutability', () => {
  test('renders forward converging branches with explicit unexecuted markers and faithful planned values', () => {
    const before = structuredClone(goldenMethod)
    const frozen = deepFreeze(structuredClone(goldenMethod))

    const md = renderTemplate(frozen)
    expect(renderTemplate(frozen)).toBe(md)
    expect(frozen).toEqual(before)

    expect(md).toContain('# 对照方案')
    expect(md).toContain('状态：未执行（仅方法模板）')
    expect(md).toContain('历史记录')
    expect(md).toContain('样品')
    expect(md).toContain('实测结果')
    expect(md).toContain('个人标识')
    expect(md).toContain('附件原件')
    expect(md).toContain('版本：v3')
    expect(md).toContain('范围：仅方法模板（scope: method）')
    expect(md).toContain('执行状态：未执行（planned）')
    expect(md).toContain('步骤数：3')

    expect(md).toContain('### 步骤 1：准备对照（必选步骤）')
    expect(md).toContain('### 步骤 2：准备处理组（必选步骤）')
    expect(md).toContain('### 步骤 3：比较（必选步骤）')
    expect(md.indexOf('### 步骤 1：准备对照（必选步骤）')).toBeLessThan(
      md.indexOf('### 步骤 2：准备处理组（必选步骤）'),
    )
    expect(md.indexOf('### 步骤 2：准备处理组（必选步骤）')).toBeLessThan(
      md.indexOf('### 步骤 3：比较（必选步骤）'),
    )

    expect(md).toContain('- 前置依赖：无')
    expect(md).toContain('- 前置依赖：步骤 1、步骤 2')
    expect(md).toContain('- 输入角色：对照组、处理组')
    expect(md).toContain('- 产出角色：差异')
    expect(md).toContain('- 关联实验模板：通用比较（v2）')
    expect(md).toContain('- 通用判断规则：条件不同则分列')
    expect(md).toContain('偏移（单位：mV）：拟定条件（planned）：0 mV')
    expect(md).toContain('启用补偿：拟定条件（planned）：否（false）')
    expect(md).toContain('重复次数：未设拟定值（执行时填写）')
    expect(md.endsWith('\n')).toBe(true)
  })

  test('renders reversed display order strictly by array position independent of dependency order', () => {
    const reversed: TemplateSnapshot = {
      ...goldenMethod,
      steps: [{ ...compare, dependsOn: [2, 3] }, prepare, prepareTreatment],
    }
    const before = structuredClone(reversed)
    const frozen = deepFreeze(structuredClone(reversed))

    const md = renderTemplate(frozen)
    expect(frozen).toEqual(before)

    const idxCompare = md.indexOf('### 步骤 1：比较（必选步骤）')
    const idxControl = md.indexOf('### 步骤 2：准备对照（必选步骤）')
    const idxTreatment = md.indexOf('### 步骤 3：准备处理组（必选步骤）')

    expect(idxCompare).toBeGreaterThan(-1)
    expect(idxControl).toBeGreaterThan(idxCompare)
    expect(idxTreatment).toBeGreaterThan(idxControl)
    expect(md).toContain('- 前置依赖：步骤 2、步骤 3')
  })
})

describe('field values, optional steps, empty roles, and multiline rules', () => {
  test('renders 0, -0, negative numbers, false, true, strings, and unset fields faithfully', () => {
    const snapshot: TemplateSnapshot = {
      scope: 'method',
      execution: 'planned',
      title: '边界参数模板',
      version: 1,
      steps: [
        {
          action: '空白预备',
          optional: true,
          dependsOn: [],
          inputs: [],
          outputs: [],
          fields: [],
        },
        {
          action: '拟定条件核对',
          optional: false,
          dependsOn: [1],
          inputs: ['原始液'],
          outputs: ['待检液'],
          rule: '第一条：保持恒温\n第二条：若漂移则重校',
          fields: [
            { label: '零偏置', unit: 'mV', proposed: { role: 'planned', value: 0 } },
            { label: '无单位零值', proposed: { role: 'planned', value: 0 } },
            { label: '负零归一化', unit: 'mA', proposed: { role: 'planned', value: -0 } },
            { label: '负电位', unit: 'V', proposed: { role: 'planned', value: -1.4 } },
            { label: '启用补偿', proposed: { role: 'planned', value: false } },
            { label: '避光保存', proposed: { role: 'planned', value: true } },
            { label: '参比电极', proposed: { role: 'planned', value: 'Ag/AgCl（饱和 KCl）' } },
            { label: '温度', unit: '℃' },
            { label: '备注' },
          ],
        },
      ],
    }

    const md = renderTemplate(snapshot)

    expect(md).toContain('### 步骤 1：空白预备（可选步骤）')
    expect(md).toContain('- 输入角色：无')
    expect(md).toContain('- 产出角色：无')
    expect(md).toContain('- 参数与拟定条件：无')
    expect(md).not.toContain('关联实验模板')

    expect(md).toContain('### 步骤 2：拟定条件核对（必选步骤）')
    expect(md).toContain('#### 通用判断规则\n\n第一条：保持恒温\n第二条：若漂移则重校')
    expect(md).toContain('  - 零偏置（单位：mV）：拟定条件（planned）：0 mV')
    expect(md).toContain('  - 无单位零值：拟定条件（planned）：0')
    expect(md).toContain('  - 负零归一化（单位：mA）：拟定条件（planned）：0 mA')
    expect(md).toContain('  - 负电位（单位：V）：拟定条件（planned）：-1.4 V')
    expect(md).toContain('  - 启用补偿：拟定条件（planned）：否（false）')
    expect(md).toContain('  - 避光保存：拟定条件（planned）：是（true）')
    expect(md).toContain('  - 参比电极：拟定条件（planned）：Ag/AgCl（饱和 KCl）')
    expect(md).toContain('  - 温度（单位：℃）：未设拟定值（执行时填写）')
    expect(md).toContain('  - 备注：未设拟定值（执行时填写）')
  })
})

describe('untrusted XSS, HTML, external-load, and Markdown injection neutralization', () => {
  test('escapes every untrusted string slot and preserves scientific symbols and valid emoji', () => {
    const hostileRule = [
      '<script>alert(1)</script>',
      '<img src=x onerror=1>',
      '<iframe src="https://evil.example/frame"></iframe>',
      '![pic](https://evil.example/a.png)',
      '[click](javascript:alert(1))',
      'https://evil.example/path www.evil.example mailto:a@b.c data:text/html,abc',
      '# Fake Heading',
      '---',
      '===',
      '> fake quote',
      '- fake list',
      '+ fake plus',
      '* fake star',
      '1. fake ordered',
      '```html',
      '~~~js',
      '| col1 | col2 |',
      '| --- | --- |',
      '    indented-code',
      '\ttab-code',
      '电位 −1.40 V，读数 1.40 V 🧪',
    ].join('\r\n')

    const snapshot: TemplateSnapshot = {
      scope: 'method',
      execution: 'planned',
      title: '标题 <script>alert(1)</script>\n# 注入标题 ##',
      version: 1,
      steps: [
        {
          action: '动作 <img src=x onerror=1> ![pic](https://evil.example/a.png)\n## 注入',
          optional: false,
          dependsOn: [],
          inputs: [
            '[click](javascript:alert(1))',
            'https://evil.example',
            'www.evil.example',
            'mailto:a@b.c',
          ],
          outputs: ['<iframe src="https://evil.example"></iframe>', '| a | b |'],
          experiment: {
            title: '实验 ![x](https://evil.example/e.png) <svg onload=1>',
            version: 4,
          },
          rule: hostileRule,
          fields: [
            {
              label: '- 嵌套字段 https://evil.example',
              unit: '<script>u</script>',
              proposed: { role: 'planned', value: '![pic](https://evil.example/v.png) [x](javascript:alert(1))' },
            },
            {
              label: '1. 序号字段 www.evil.example',
              proposed: { role: 'planned', value: 'mailto:a@b.c <img src=x onerror=1>' },
            },
            {
              label: '---',
            },
          ],
        },
      ],
    }

    const md = renderTemplate(snapshot)

    expect(md).not.toMatch(/<[a-zA-Z!/]/)
    expect(md).not.toContain('![')
    expect(md).not.toContain('](')
    expect(md).not.toMatch(/https?:\/\//i)
    expect(md).not.toMatch(/(?<![A-Za-z0-9])www\./i)
    expect(md).not.toMatch(/(?<![A-Za-z0-9])(mailto|xmpp|javascript|vbscript|data):/i)
    expect(md).not.toMatch(/(?<=[^\s\\])@(?=\S)/)
    expect(md).not.toContain('```')
    expect(md).not.toContain('~~~')
    expect(md).not.toContain('\r')

    const lines = md.split('\n')
    expect(lines).not.toContain('# 注入标题')
    expect(lines).not.toContain('# Fake Heading')
    expect(lines).not.toContain('---')
    expect(lines).not.toContain('===')
    expect(lines).not.toContain('> fake quote')
    expect(lines).not.toContain('- fake list')
    expect(lines).not.toContain('+ fake plus')
    expect(lines).not.toContain('* fake star')
    expect(lines).not.toContain('1. fake ordered')
    expect(lines).not.toContain('    indented-code')
    expect(lines).not.toContain('\ttab-code')

    expect(md).toContain('&lt;script&gt;alert\\(1\\)&lt;/script&gt;')
    expect(md).toContain('&lt;img src=x onerror=1&gt;')
    expect(md).toContain('\\!\\[pic\\]\\(https\\://evil.example/a.png\\)')
    expect(md).toContain('\\[click\\]\\(javascript\\:alert\\(1\\)\\)')
    expect(md).toContain('www\\.evil.example')
    expect(md).toContain('mailto\\:a\\@b.c')
    expect(md).toContain('&nbsp;&nbsp;&nbsp;&nbsp;indented-code')
    expect(md).toContain('&#9;tab-code')
    expect(md).toContain('电位 −1.40 V，读数 1.40 V 🧪')
    expect(md).toContain('  - \\---：未设拟定值（执行时填写）')
  })
})

describe('hasForbiddenTemplateText helper', () => {
  test('allows clean text, whitespace controls (\\t, \\n, \\r), scientific symbols, and valid surrogate pairs', () => {
    expect(hasForbiddenTemplateText('')).toBe(false)
    expect(hasForbiddenTemplateText('对照方案\t第一行\n第二行\r\n−1.40 V 🧪')).toBe(false)
    expect(hasForbiddenTemplateText('\uD800\uDC00\uDBFF\uDFFF')).toBe(false)
  })

  test('detects NUL, disallowed C0/DEL/C1 controls, BiDi controls, and lone UTF-16 surrogates', () => {
    const forbiddenSamples = [
      'a\u0000b',
      'a\u0001b',
      'a\u0007b',
      'a\u0008b',
      'a\u000Bb',
      'a\u000Cb',
      'a\u000Eb',
      'a\u001Fb',
      'a\u007Fb',
      'a\u0080b',
      'a\u0085b',
      'a\u009Fb',
      'a\u202Ab',
      'a\u202Bb',
      'a\u202Cb',
      'a\u202Db',
      'a\u202Eb',
      'a\u2066b',
      'a\u2067b',
      'a\u2068b',
      'a\u2069b',
      '\uD800',
      '\uD800x',
      '\uDBFF',
      '\uDC00',
      '\uDFFF',
      '\uDC00\uD800',
    ]
    for (const sample of forbiddenSamples) {
      expect(hasForbiddenTemplateText(sample)).toBe(true)
    }
  })
})

describe('strict rejection with INVALID_TEMPLATE_SNAPSHOT and zero payload echo', () => {
  function expectRejectedWithoutEcho(candidate: unknown, secret: string): void {
    let caught: unknown
    try {
      renderTemplate(candidate as TemplateSnapshot)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe(INVALID_TEMPLATE_SNAPSHOT_ERROR)
    expect((caught as Error).message).not.toContain(secret)
  }

  test('rejects cycles, missing/duplicate refs, non-objects, ended execution, and non-planned roles', () => {
    const secret = 'DECOY_SECRET_PAYLOAD_998877'
    const badGraphs: readonly unknown[] = [
      null,
      undefined,
      secret,
      123,
      {},
      { ...goldenMethod, title: secret, execution: 'ended' },
      { ...goldenMethod, title: secret, scope: 'workflow' },
    ]
    for (const candidate of badGraphs) {
      expectRejectedWithoutEcho(candidate, secret)
    }

    for (const edges of [
      [],
      [[0]],
      [[1]],
      [[2]],
      [[], [1, 1]],
      [[2], [1]],
      [[], [3], [2]],
      [[2], [3], [1]],
    ]) {
      const steps = edges.map(dependsOn => ({ ...prepare, action: secret, dependsOn }))
      expectRejectedWithoutEcho({ ...goldenMethod, steps }, secret)
    }

    for (const role of ['actual', 'result', 'interpretation']) {
      const fields = [{ label: secret, proposed: { role, value: 1 } }]
      expectRejectedWithoutEcho({ ...goldenMethod, steps: [{ ...prepare, fields }] }, secret)
    }
  })

  test('rejects extra private decoy keys at every nesting level without echoing decoy values', () => {
    const secret = 'PRIVATE_DECOY_VALUE_XYZ123'
    const extras = [
      { recordId: secret },
      { sample: secret },
      { retryOf: 1 },
      { sourceRefs: [secret] },
      { files: [secret] },
      { path: secret },
      { person: secret },
      { comments: secret },
    ]

    for (const extra of extras) {
      const candidates: readonly unknown[] = [
        { ...goldenMethod, ...extra },
        { ...goldenMethod, steps: [{ ...prepare, ...extra }] },
        { ...goldenMethod, steps: [{ ...prepare, fields: [{ label: '指标', ...extra }] }] },
        {
          ...goldenMethod,
          steps: [{ ...prepare, experiment: { title: '配置', version: 1, ...extra } }],
        },
        {
          ...goldenMethod,
          steps: [
            {
              ...prepare,
              fields: [{ label: '指标', proposed: { role: 'planned', value: 1, ...extra } }],
            },
          ],
        },
      ]
      for (const candidate of candidates) {
        expectRejectedWithoutEcho(candidate, secret)
      }
    }
  })

  test('rejects NaN, Infinity, and -Infinity in field.proposed.value', () => {
    const secret = 'NON_FINITE_DECOY_TOKEN'
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const candidate = {
        ...goldenMethod,
        title: secret,
        steps: [
          {
            ...prepare,
            fields: [{ label: '数值参数', proposed: { role: 'planned', value } }],
          },
        ],
      }
      expectRejectedWithoutEcho(candidate, secret)
    }
  })

  test('rejects NUL, C0/DEL/C1 controls, lone surrogates, and BiDi controls in every string field', () => {
    const secret = 'FORBIDDEN_UNICODE_SECRET_42'
    const badTokens = [
      `${secret}\u0000`,
      `${secret}\u0007`,
      `${secret}\u007F`,
      `${secret}\u0085`,
      `${secret}\uD800`,
      `${secret}\uD800a`,
      `${secret}\uDC00`,
      `${secret}\u202E`,
      `${secret}\u2066`,
    ]

    for (const bad of badTokens) {
      const candidates: readonly unknown[] = [
        { ...goldenMethod, title: bad },
        { ...goldenMethod, steps: [{ ...prepare, action: bad }] },
        { ...goldenMethod, steps: [{ ...prepare, inputs: [bad] }] },
        { ...goldenMethod, steps: [{ ...prepare, outputs: [bad] }] },
        { ...goldenMethod, steps: [{ ...prepare, rule: bad }] },
        { ...goldenMethod, steps: [{ ...prepare, experiment: { title: bad, version: 1 } }] },
        { ...goldenMethod, steps: [{ ...prepare, fields: [{ label: bad }] }] },
        { ...goldenMethod, steps: [{ ...prepare, fields: [{ label: '指标', unit: bad }] }] },
        {
          ...goldenMethod,
          steps: [
            {
              ...prepare,
              fields: [{ label: '指标', proposed: { role: 'planned', value: bad } }],
            },
          ],
        },
      ]
      for (const candidate of candidates) {
        expectRejectedWithoutEcho(candidate, secret)
      }
    }
  })
})

describe('non-recursive linear scale on 12,000-step chains', () => {
  test('renders a 12,000-step chain in forward and reversed order without stack overflow', () => {
    const count = 12000
    const forwardSteps = Array.from({ length: count }, (_, i) => ({
      action: `链式步骤-${i + 1}`,
      optional: i % 10 === 0,
      dependsOn: i > 0 ? [i] : [],
      inputs: i > 0 ? [`中间产物-${i}`] : ['原料'],
      outputs: [`中间产物-${i + 1}`],
      fields: [],
    }))

    const forwardMd = renderTemplate({
      scope: 'method',
      execution: 'planned',
      title: '长链前向模板',
      version: 1,
      steps: forwardSteps,
    })

    expect(forwardMd).toContain('- 步骤数：12000')
    expect(forwardMd).toContain('### 步骤 1：链式步骤-1（可选步骤）')
    expect(forwardMd).toContain('### 步骤 12000：链式步骤-12000（必选步骤）')
    expect(forwardMd).toContain('- 前置依赖：步骤 11999')
    expect(forwardMd.indexOf('### 步骤 1：链式步骤-1')).toBeLessThan(
      forwardMd.indexOf('### 步骤 6000：链式步骤-6000'),
    )
    expect(forwardMd.indexOf('### 步骤 6000：链式步骤-6000')).toBeLessThan(
      forwardMd.indexOf('### 步骤 12000：链式步骤-12000'),
    )

    const reversedSteps = Array.from({ length: count }, (_, i) => ({
      action: `反序步骤-${i + 1}`,
      optional: false,
      dependsOn: i + 1 < count ? [i + 2] : [],
      inputs: [],
      outputs: [],
      fields: [],
    }))

    const reversedMd = renderTemplate({
      scope: 'method',
      execution: 'planned',
      title: '长链反序模板',
      version: 2,
      steps: reversedSteps,
    })

    expect(reversedMd).toContain('- 步骤数：12000')
    expect(reversedMd).toContain('### 步骤 1：反序步骤-1（必选步骤）\n\n- 前置依赖：步骤 2')
    expect(reversedMd).toContain('### 步骤 12000：反序步骤-12000（必选步骤）\n\n- 前置依赖：无')
  })
})
