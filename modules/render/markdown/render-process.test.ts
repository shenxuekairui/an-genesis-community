import { describe, expect, test } from 'vitest'
import { isProcessSnapshot, type ProcessRecord, type ProcessSnapshot, type ProcessStep } from '../../../contracts/process.ts'
import { escapeMarkdownBlock, escapeMarkdownInline, renderProcess as renderFromIndex } from './index.ts'
import { renderProcess } from './render-process.ts'

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

const baseRecord: ProcessRecord = {
  code: 'E-01',
  version: 2,
  kind: 'experiment',
  execution: 'ended',
  occurred: { localDate: '2026-12-22', precision: 'day' },
  body: '原文含 | 表格与 <标签>，−1.40 V',
  sections: { interpretation: '待复核' },
  evidence: [{ code: 'S-02', version: 1, location: '第 2 页', status: 'unselected' }],
  events: [
    {
      kind: 'return',
      occurred: { localDate: null, precision: 'unknown' },
      body: '待核',
      evidence: [],
    },
  ],
}

const baseSingle: ProcessSnapshot = {
  scope: 'record',
  title: '合成研究记录',
  asOf: '2026-12-23T10:00:00.000Z',
  distinctRunCount: 1,
  gaps: ['回传日期未知'],
  todos: ['复核'],
  record: baseRecord,
}

const baseWorkflow: ProcessSnapshot = {
  scope: 'workflow',
  title: '合成工作流过程',
  code: 'WF-01',
  version: 3,
  question: '两次读数是否一致？',
  asOf: '2026-12-23T10:00:00.000Z',
  distinctRunCount: 1,
  gaps: ['回传日期未知'],
  todos: ['等待补充证据'],
  records: [baseRecord],
  steps: [
    {
      action: '执行首轮电解',
      state: 'done',
      records: ['E-01'],
      input: 'pH 2.5 缓冲液 50 mL',
      parameters: '−1.40 V，3 h，Ag/AgCl',
      output: '取样液 L-01',
      decision: '暂缓比较',
      reason: '等待定量回传',
      next: '登记回传后复查',
    },
    {
      action: '复查原实验',
      state: 'planned',
      records: ['E-01'],
      next: '等待补充证据',
    },
  ],
}

describe('index re-export', () => {
  test('re-exports renderProcess identically from index.ts', () => {
    expect(renderFromIndex).toBe(renderProcess)
  })
})

describe('record and workflow scopes', () => {
  test('renders record scope with faithful metadata, scientific symbols, and offline notice', () => {
    expect(isProcessSnapshot(baseSingle)).toBe(true)
    const md = renderProcess(baseSingle)

    expect(md).toContain('# 合成研究记录')
    expect(md).toContain('- **导出范围**：单条记录过程快照')
    expect(md).toContain('- **记录编号**：E-01（固定版本 v2）')
    expect(md).toContain('- **数据截至时间（UTC）**：2026-12-23T10:00:00.000Z')
    expect(md).toContain('- **去重独立运行数**：1（按原运行去重）')
    expect(md).toContain('脱离应用离线可读')
    expect(md).toContain('### E-01（v2）')
    expect(md).toContain('- **记录类型**：实验')
    expect(md).toContain('- **执行状态**：已结束')
    expect(md).toContain('- **发生日期**：2026-12-22（精度：仅日期，未补造具体时刻）')
    expect(md).toContain('原文含 \\| 表格与 &lt;标签&gt;，−1.40 V')
    expect(md).toContain('##### 解释')
    expect(md).toContain('待复核')
    expect(md).toContain('S-02（v1）：未选择随附（本次导出未包含原件字节）；位置：第 2 页')
    expect(md).toContain('##### 事件 1：回传')
    expect(md).toContain('- **事件发生日期**：日期待补（精度：未知，未推断发生日）')
    expect(md).toContain('## 缺口与未决事项\n\n- 回传日期未知')
    expect(md).toContain('## 待办事项\n\n- [ ] 复核')
    expect(md).not.toContain('已随附')
    expect(md).not.toContain('已打包')
    expect(md.endsWith('\n')).toBe(true)
  })

  test('renders workflow scope with all step details, repeated record references, and unchanged distinctRunCount', () => {
    expect(isProcessSnapshot(baseWorkflow)).toBe(true)
    const md = renderProcess(baseWorkflow)

    expect(md).toContain('# 合成工作流过程')
    expect(md).toContain('- **导出范围**：工作流过程快照')
    expect(md).toContain('- **工作流编号**：WF-01（固定版本 v3）')
    expect(md).toContain('- **去重独立运行数**：1（按原运行去重；步骤重排或多次引用同一记录不增加运行次数）')
    expect(md).toContain('- **方法模板**：未绑定方法模板（仅呈现本次实际过程）')
    expect(md).toContain('- **研究问题**：两次读数是否一致？')
    expect(md).toContain('### 步骤 1：执行首轮电解')
    expect(md).toContain('- **步骤状态**：已完成')
    expect(md).toContain('- **输入**：pH 2.5 缓冲液 50 mL')
    expect(md).toContain('- **参数**：−1.40 V，3 h，Ag/AgCl')
    expect(md).toContain('- **产出**：取样液 L-01')
    expect(md).toContain('- **判断**：暂缓比较')
    expect(md).toContain('- **原因**：等待定量回传')
    expect(md).toContain('- **下一步**：登记回传后复查')
    expect(md).toContain('### 步骤 2：复查原实验')
    expect(md).toContain('- **步骤状态**：待执行')
    expect(md.match(/- \*\*关联记录\*\*：E-01/g)).toHaveLength(2)
    expect(md.match(/### E-01（v2）/g)).toHaveLength(1)
  })

  test('renders empty workflow cleanly without steps, records, gaps, or todos', () => {
    const empty: ProcessSnapshot = {
      scope: 'workflow',
      title: '空白探索工作流',
      code: 'WF-02',
      version: 1,
      question: '尚未开展实验',
      asOf: '2026-12-23T10:00:00Z',
      distinctRunCount: 0,
      gaps: [],
      todos: [],
      records: [],
      steps: [],
    }
    expect(isProcessSnapshot(empty)).toBe(true)
    const md = renderProcess(empty)

    expect(md).toContain('- **去重独立运行数**：0')
    expect(md).toContain('## 执行步骤（按快照展示顺序）\n\n暂无已记录步骤。')
    expect(md).toContain('## 关联记录与固定版本明细\n\n暂无关联记录。')
    expect(md).toContain('## 缺口与未决事项\n\n无已登记缺口。')
    expect(md).toContain('## 待办事项\n\n无待办事项。')
  })

  test('preserves exact step order when reversed and keeps distinctRunCount invariant', () => {
    const recA: ProcessRecord = {
      ...baseRecord,
      code: 'E-01',
      version: 2,
      body: '  首测 🧪\r\n−1.40 V\n',
      occurred: { localDate: '2024-02-29', localTime: '23:59', zone: 'Asia/Shanghai', precision: 'minute' },
      events: [
        {
          kind: 'measurement',
          occurred: { localDate: '2024-03-01', localTime: '00:01:04', zone: 'Asia/Shanghai', precision: 'second' },
          body: '跨午夜补读',
          evidence: [],
        },
      ],
    }
    const recB: ProcessRecord = {
      ...baseRecord,
      code: 'E-02',
      version: 3,
      body: '复测 −1.39 V',
      occurred: { localDate: '2024-03-01', precision: 'day' },
      evidence: [],
      events: [],
    }
    const steps: ProcessStep[] = [
      { action: '首轮测量', state: 'done', records: ['E-01'] },
      { action: '复测', state: 'done', records: ['E-02'], reason: '检查重复性' },
      { action: '比较两次读数', state: 'planned', records: ['E-02', 'E-01'] },
    ]
    const forward: ProcessSnapshot = {
      scope: 'workflow',
      title: '重排验证流程',
      code: 'WF-09',
      version: 2,
      question: '步骤顺序是否严格按快照呈现？',
      asOf: '2024-03-02T00:00:00.000Z',
      distinctRunCount: 2,
      gaps: [],
      todos: [],
      records: [recA, recB],
      steps,
    }
    const reversed: ProcessSnapshot = { ...forward, steps: [...steps].reverse() }

    const mdForward = renderProcess(forward)
    const mdReversed = renderProcess(reversed)

    expect(mdForward.indexOf('### 步骤 1：首轮测量')).toBeLessThan(mdForward.indexOf('### 步骤 2：复测'))
    expect(mdForward.indexOf('### 步骤 2：复测')).toBeLessThan(mdForward.indexOf('### 步骤 3：比较两次读数'))

    expect(mdReversed.indexOf('### 步骤 1：比较两次读数')).toBeLessThan(mdReversed.indexOf('### 步骤 2：复测'))
    expect(mdReversed.indexOf('### 步骤 2：复测')).toBeLessThan(mdReversed.indexOf('### 步骤 3：首轮测量'))

    expect(mdForward).toContain('- **去重独立运行数**：2')
    expect(mdReversed).toContain('- **去重独立运行数**：2')
    expect(mdForward).toContain('  首测 🧪\n−1.40 V')
    expect(mdForward).toContain('- **发生日期**：2024-02-29 23:59 Asia/Shanghai（精度：分钟）')
    expect(mdForward).toContain('- **事件发生日期**：2024-03-01 00:01:04 Asia/Shanghai（精度：秒）')
    expect(mdForward).toContain('- **关联记录**：E-02、E-01')
  })
})

describe('domain coverage: dates, evidence statuses, kinds, executions, steps, sections, events', () => {
  test('renders all 4 date precisions faithfully without fabricating missing times or dates', () => {
    const snapshot: ProcessSnapshot = {
      scope: 'workflow',
      title: '日期精度核对',
      code: 'WF-DATE',
      version: 1,
      question: '日期精度是否完整保留？',
      asOf: '2024-03-02T00:00:00.000Z',
      distinctRunCount: 1,
      gaps: [],
      todos: [],
      steps: [{ action: '核对', state: 'done', records: ['D-01', 'E-01'] }],
      records: [
        {
          code: 'D-01',
          version: 1,
          kind: 'discussion',
          execution: 'draft',
          occurred: { localDate: null, precision: 'unknown' },
          body: '   ',
          sections: {},
          evidence: [],
          events: [
            {
              kind: 'note',
              occurred: { localDate: '2024-02-29', precision: 'day' },
              body: '仅知日期',
              evidence: [],
            },
          ],
        },
        {
          code: 'E-01',
          version: 1,
          kind: 'experiment',
          execution: 'ended',
          occurred: { localDate: '2024-02-29', localTime: '23:59', zone: 'Asia/Shanghai', precision: 'minute' },
          body: '跨午夜实验',
          sections: {},
          evidence: [],
          events: [
            {
              kind: 'measurement',
              occurred: { localDate: '2024-03-01', localTime: '00:01:04', zone: 'Asia/Shanghai', precision: 'second' },
              body: '次日补测',
              evidence: [],
            },
          ],
        },
      ],
    }

    const md = renderProcess(snapshot)
    expect(md).toContain('- **发生日期**：日期待补（精度：未知，未推断发生日）')
    expect(md).toContain('- **事件发生日期**：2024-02-29（精度：仅日期，未补造具体时刻）')
    expect(md).toContain('- **发生日期**：2024-02-29 23:59 Asia/Shanghai（精度：分钟）')
    expect(md).toContain('- **事件发生日期**：2024-03-01 00:01:04 Asia/Shanghai（精度：秒）')
    expect(md).toContain('#### 正文\n\n（无正文）')
    expect(md).not.toContain('2024-02-29 00:00')
    expect(md).not.toContain('23:59:00')
  })

  test('renders all 4 honest evidence statuses and never claims attachment or bundling', () => {
    const snapshot: ProcessSnapshot = {
      ...baseSingle,
      record: {
        ...baseRecord,
        evidence: [
          { code: 'S-01', version: 1, status: 'text', location: '码点 [0, 8)', excerpt: '电位 −1.40 V' },
          { code: 'S-02', version: 2, status: 'external', location: '设备工作站目录' },
          { code: 'S-03', version: 1, status: 'unselected', location: '第 2 页' },
          { code: 'S-04', version: 3, status: 'missing', location: '第 1 行，第 2 列' },
        ],
        events: [
          {
            kind: 'observation',
            occurred: { localDate: '2026-12-22', precision: 'day' },
            body: '记录到气泡',
            evidence: [{ code: 'S-05', version: 1, status: 'missing' }],
          },
        ],
      },
    }

    const md = renderProcess(snapshot)
    expect(md).toContain('S-01（v1）：文字摘录（仅文本，不含原件二进制）；位置：码点 \\[0, 8\\)；摘录：电位 −1.40 V')
    expect(md).toContain('S-02（v2）：仅外部位置引用（未随附原件字节，需在原设备核对）；位置：设备工作站目录')
    expect(md).toContain('S-03（v1）：未选择随附（本次导出未包含原件字节）；位置：第 2 页')
    expect(md).toContain('S-04（v3）：原件缺失（未能读取，待核对补齐）；位置：第 1 行，第 2 列')
    expect(md).toContain('**事件证据**：\n\n- S-05（v1）：原件缺失（未能读取，待核对补齐）')
    expect(md).not.toContain('已随附')
    expect(md).not.toContain('已打包')
  })

  test('renders all 8 record kinds, 6 execution states, 5 step states, and all 8 sections in canonical order', () => {
    const records: ProcessRecord[] = [
      { ...baseRecord, code: 'R-01', kind: 'experiment', execution: 'draft', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-02', kind: 'observation', execution: 'planned', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-03', kind: 'measurement', execution: 'running', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-04', kind: 'discussion', execution: 'ended', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-05', kind: 'plan', execution: 'aborted', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-06', kind: 'todo', execution: 'cancelled', evidence: [], events: [], sections: {} },
      { ...baseRecord, code: 'R-07', kind: 'note', execution: 'draft', evidence: [], events: [], sections: {} },
      {
        ...baseRecord,
        code: 'R-08',
        kind: 'reservation',
        execution: 'draft',
        evidence: [],
        events: [],
        sections: {
          todo: '8-待办内容',
          interpretation: '7-解释内容',
          result: '6-结果内容',
          materials: '5-资料内容',
          observation: '4-观察内容',
          procedure: '3-过程内容',
          plan: '2-计划内容',
          purpose: '1-目的内容',
        },
      },
    ]
    const steps: ProcessStep[] = [
      { action: '步骤A', state: 'planned', records: ['R-01', 'R-02'] },
      { action: '步骤B', state: 'running', records: ['R-03', 'R-04'] },
      { action: '步骤C', state: 'done', records: ['R-05'] },
      { action: '步骤D', state: 'skipped', records: ['R-06', 'R-07'] },
      { action: '步骤E', state: 'aborted', records: ['R-08'] },
    ]
    const snapshot: ProcessSnapshot = {
      scope: 'workflow',
      title: '全枚举覆盖测试',
      code: 'WF-ALL',
      version: 1,
      question: '所有枚举标签是否齐全？',
      asOf: '2026-12-23T10:00:00.000Z',
      distinctRunCount: 3,
      gaps: [],
      todos: [],
      records,
      steps,
    }

    const md = renderProcess(snapshot)

    for (const label of ['实验', '观察', '测量', '讨论', '计划', '待办', '普通笔记', '预约']) {
      expect(md).toContain(`- **记录类型**：${label}`)
    }
    for (const label of ['草稿', '计划', '进行中', '已结束', '已中止', '未执行取消']) {
      expect(md).toContain(`- **执行状态**：${label}`)
    }
    for (const label of ['待执行', '进行中', '已完成', '已跳过', '已中止']) {
      expect(md).toContain(`- **步骤状态**：${label}`)
    }

    const canonicalHeadings = [
      '##### 目的',
      '##### 计划',
      '##### 实际过程',
      '##### 观察',
      '##### 资料',
      '##### 结果',
      '##### 解释',
      '##### 待办',
    ]
    const indices = canonicalHeadings.map(heading => md.indexOf(heading))
    for (let i = 0; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(-1)
      if (i > 0) expect(indices[i]!).toBeGreaterThan(indices[i - 1]!)
    }
  })
})

describe('untrusted plain-text escaping and injection defense', () => {
  test('neutralizes HTML, Markdown links/images, autolinks, tables, fences, headings, lists, and indents across all fields', () => {
    const hostileBody = [
      '<script>alert("xss")</script>',
      '<img src="https://evil.test/pixel.png" onerror="alert(1)">',
      '&lt;svg onload=alert(1)&gt;',
      '![tracker](https://evil.test/t.gif)',
      '[click](javascript:alert(1)) [data](data:text/html;base64,abc)',
      'bare https://evil.test/a HTTP://EVIL.TEST www.evil.test WWW.EVIL.TEST mailto:u@evil.test xmpp:u@evil.test user@evil.test',
      '# Fake Heading',
      '  ## Indented Heading',
      'Title',
      '===',
      '---',
      '> fake quote',
      '- fake bullet',
      '+ fake plus',
      '* fake star',
      '1. fake ordered',
      '2) fake paren ordered',
      '```html',
      '<iframe src="https://evil.test"></iframe>',
      '```',
      '~~~js',
      'alert(1)',
      '~~~',
      '| h1 | h2 |',
      '| --- | --- |',
      '| a | b |',
      '    four-space-code',
      '\ttab-code',
      '  \tmixed-tab-code',
      '1.40 V 与 −1.40 V 与 🧪 与 mid\ttab 保留',
    ].join('\r\n')

    const snapshot: ProcessSnapshot = {
      scope: 'workflow',
      title: '标题\n# 注入标题 ##',
      code: 'WF-[1](https://evil.test)',
      version: 1,
      question: '问题 <img src=x>\n## 注入',
      asOf: '2026-12-23T10:00:00.000Z',
      distinctRunCount: 1,
      gaps: ['缺口 https://evil.test\n- 注入行'],
      todos: ['[x] 伪造完成 www.evil.test\n- [x] 第二条'],
      steps: [
        {
          action: '动作 ![x](https://evil.test/a.png)\n### 注入',
          state: 'done',
          records: ['E-<01>'],
          input: 'input `code` | pipe',
          parameters: 'param *bold* _italic_ ~del~',
          output: 'output <a href="https://evil.test">x</a>',
          decision: 'decision mailto:a@b.com',
          reason: 'reason javascript:alert(1)',
          next: 'next data:text/html,hi',
        },
      ],
      records: [
        {
          code: 'E-<01>',
          version: 1,
          kind: 'experiment',
          execution: 'ended',
          occurred: { localDate: '2026-12-22', precision: 'day', zone: 'Asia/<Shanghai>' },
          body: hostileBody,
          sections: {
            procedure: '1. 步骤\n    缩进代码\nhttps://evil.test',
          },
          evidence: [
            {
              code: 'S-![1](https://evil.test)',
              version: 1,
              status: 'text',
              location: 'file:///C:/secret/data.csv',
              excerpt: '摘录\n# 假标题\n![img](https://evil.test/x.png)',
            },
          ],
          events: [
            {
              kind: 'note',
              occurred: { localDate: '2026-12-22', precision: 'day' },
              body: '---\n> 引用\n![e](https://evil.test/e.png)',
              evidence: [],
            },
          ],
        },
      ],
    }

    const md = renderProcess(snapshot)

    // Zero raw HTML tags, zero active images/links, zero raw external URLs or dangerous schemes.
    expect(md).not.toMatch(/<[a-zA-Z!/]/)
    expect(md).not.toContain('![')
    expect(md).not.toContain('](')
    expect(md).not.toMatch(/https?:\/\//i)
    expect(md).not.toMatch(/file:\/\//i)
    expect(md).not.toMatch(/(?<![A-Za-z0-9])www\./i)
    expect(md).not.toMatch(/(?<![A-Za-z0-9])(mailto|xmpp|javascript|vbscript|data):/i)
    expect(md).not.toMatch(/(?<=[^\s\\])@(?=\S)/)
    expect(md).not.toContain('```')
    expect(md).not.toContain('~~~')
    expect(md).not.toContain('\r')

    // No injected headings, blockquotes, setext underlines, thematic breaks, ordered/unordered lists, or indented code blocks.
    const lines = md.split('\n')
    expect(lines).not.toContain('# 注入标题')
    expect(lines).not.toContain('# Fake Heading')
    expect(lines).not.toContain('  ## Indented Heading')
    expect(lines).not.toContain('===')
    expect(lines).not.toContain('---')
    expect(lines).not.toContain('> fake quote')
    expect(lines).not.toContain('- fake bullet')
    expect(lines).not.toContain('+ fake plus')
    expect(lines).not.toContain('* fake star')
    expect(lines).not.toContain('1. fake ordered')
    expect(lines).not.toContain('2) fake paren ordered')
    expect(lines).not.toContain('    four-space-code')
    expect(lines).not.toContain('\ttab-code')
    expect(lines).not.toContain('  \tmixed-tab-code')
    expect(lines).not.toContain('- [x] 第二条')

    // Escaped forms remain present and scientific readability is preserved.
    expect(md).toContain('# 标题 # 注入标题 \\#\\#')
    expect(md).toContain('&lt;script&gt;alert\\("xss"\\)&lt;/script&gt;')
    expect(md).toContain('&amp;lt;svg onload=alert\\(1\\)&amp;gt;')
    expect(md).toContain('&nbsp;&nbsp;&nbsp;&nbsp;four-space-code')
    expect(md).toContain('&#9;tab-code')
    expect(md).toContain('&nbsp;&nbsp;&#9;mixed-tab-code')
    expect(md).toContain('1.40 V 与 −1.40 V 与 🧪 与 mid\ttab 保留')
    expect(md).toContain('- [ ] \\[x\\] 伪造完成 www\\.evil.test - \\[x\\] 第二条')
    expect(md).toContain('Asia/&lt;Shanghai&gt;')
  })

  test('escape helpers strip bidi controls and lone surrogates while keeping valid surrogate-pair emoji', () => {
    expect(escapeMarkdownInline('  测试\u202e\u0007🧪\uD800\uDC00\uD800  ')).toBe('测试🧪\uD800\uDC00')
    expect(escapeMarkdownBlock('  首测 🧪\r\n−1.40 V\u2028# 注入\n')).toBe('  首测 🧪\n−1.40 V\n\\# 注入')
    expect(escapeMarkdownInline('样本 #3')).toBe('样本 #3')
    expect(escapeMarkdownInline('样本 ##')).toBe('样本 \\#\\#')
    expect(escapeMarkdownInline('#开头')).toBe('\\#开头')
    expect(escapeMarkdownInline('1.40 V')).toBe('1.40 V')
    expect(escapeMarkdownInline('1.')).toBe('1\\.')
    expect(escapeMarkdownInline('1) 序号项')).toBe('1\\) 序号项')
    expect(escapeMarkdownInline('> 引用')).toBe('&gt; 引用')
  })

  test('neutralizes leading block markers in gaps and evidence.code so nested lists and thematic breaks cannot be injected', () => {
    const markers = ['- 嵌套项', '+ 嵌套项', '1. 序号项', '---', '==='] as const
    const snapshot: ProcessSnapshot = {
      ...baseSingle,
      gaps: [...markers],
      record: {
        ...baseRecord,
        evidence: markers.map(code => ({ code, version: 1, status: 'text' as const })),
      },
    }

    const md = renderProcess(snapshot)
    const lines = md.split('\n')

    expect(lines).toContain('- \\- 嵌套项')
    expect(lines).toContain('- \\+ 嵌套项')
    expect(lines).toContain('- 1\\. 序号项')
    expect(lines).toContain('- \\---')
    expect(lines).toContain('- \\===')

    expect(lines).toContain('- \\- 嵌套项（v1）：文字摘录（仅文本，不含原件二进制）')
    expect(lines).toContain('- \\+ 嵌套项（v1）：文字摘录（仅文本，不含原件二进制）')
    expect(lines).toContain('- 1\\. 序号项（v1）：文字摘录（仅文本，不含原件二进制）')
    expect(lines).toContain('- \\---（v1）：文字摘录（仅文本，不含原件二进制）')
    expect(lines).toContain('- \\===（v1）：文字摘录（仅文本，不含原件二进制）')

    expect(lines).not.toContain('- - 嵌套项')
    expect(lines).not.toContain('- + 嵌套项')
    expect(lines).not.toContain('- 1. 序号项')
    expect(lines).not.toContain('- ---')
    expect(lines).not.toContain('- ===')
  })
})

describe('immutability, determinism, and zero-echo validation', () => {
  test('never mutates deeply frozen snapshots and is strictly deterministic', () => {
    const frozenRecord = deepFreeze(structuredClone(baseSingle))
    const frozenWorkflow = deepFreeze(structuredClone(baseWorkflow))

    const firstRecordOut = renderProcess(frozenRecord)
    const secondRecordOut = renderProcess(frozenRecord)
    expect(firstRecordOut).toBe(secondRecordOut)

    const firstWorkflowOut = renderProcess(frozenWorkflow)
    const secondWorkflowOut = renderProcess(frozenWorkflow)
    expect(firstWorkflowOut).toBe(secondWorkflowOut)
  })

  test('rejects invalid snapshots with INVALID_PROCESS_SNAPSHOT and zero echo of secrets or raw fields', () => {
    const secret = 'TOP_SECRET_TOKEN_987654321_https://private.internal/leak'
    const invalidInputs: unknown[] = [
      null,
      undefined,
      secret,
      42,
      {},
      { ...baseSingle, secretField: secret },
      { ...baseSingle, record: { ...baseRecord, authorId: secret } },
      { ...baseSingle, record: { ...baseRecord, evidence: [{ code: 'S-01', version: 1, status: 'attached' }] } },
      { ...baseSingle, record: { ...baseRecord, evidence: [{ code: 'S-01', version: 1, status: 'text', path: secret }] } },
      { ...baseSingle, distinctRunCount: 2 },
      { ...baseSingle, asOf: '2026-02-30T00:00:00Z' },
      { ...baseSingle, title: `${secret}\u0000` },
      { ...baseSingle, record: { ...baseRecord, body: `${secret}\uD800` } },
      { ...baseSingle, record: { ...baseRecord, body: `${secret}\uD800x` } },
      { ...baseSingle, record: { ...baseRecord, body: `${secret}\uDC00` } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2023-02-29', precision: 'day' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-02-30', precision: 'day' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '0000-01-01', precision: 'day' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', precision: 'unknown' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: null, precision: 'day' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', localTime: '12:00', precision: 'day' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', precision: 'minute' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', localTime: '23:59:00', precision: 'minute' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', localTime: '24:00', precision: 'minute' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', localTime: '23:59', precision: 'second' } } },
      { ...baseSingle, record: { ...baseRecord, occurred: { localDate: '2026-12-22', precision: 'day', zone: '   ' } } },
      {
        ...baseSingle,
        record: {
          ...baseRecord,
          events: [{ kind: 'return', occurred: { localDate: '2023-02-29', precision: 'day' }, body: secret, evidence: [] }],
        },
      },
      { ...baseWorkflow, distinctRunCount: 2 },
      { ...baseWorkflow, records: [baseRecord, { ...baseRecord, code: 'UNREFERENCED' }] },
      { ...baseWorkflow, steps: [{ action: secret, state: 'done', records: ['DANGLING'] }] },
      { ...baseWorkflow, steps: [{ action: secret, state: 'done', records: ['E-01', 'E-01'] }] },
    ]

    for (const candidate of invalidInputs) {
      let caught: unknown
      try {
        renderProcess(candidate as ProcessSnapshot)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toBe('INVALID_PROCESS_SNAPSHOT')
      expect((caught as Error).message).not.toContain(secret)
      expect((caught as Error).message).not.toContain('secretField')
      expect((caught as Error).message).not.toContain('private.internal')
    }
  })

  test('rejects control-character-only labels across required and optional fields with zero raw echo', () => {
    const secret = 'CONTROL_ONLY_SECRET_TOKEN_XYZ'
    const controlOnlyValues = ['\u202E', '\u0007', '  \u202E\t\u0007  '] as const
    const invalidInputs: ProcessSnapshot[] = []

    for (const ctrl of controlOnlyValues) {
      invalidInputs.push(
        { ...baseSingle, title: ctrl, record: { ...baseRecord, body: secret } },
        { ...baseSingle, gaps: [ctrl], record: { ...baseRecord, body: secret } },
        { ...baseSingle, todos: [ctrl], record: { ...baseRecord, body: secret } },
        { ...baseSingle, record: { ...baseRecord, code: ctrl, body: secret } },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            occurred: { localDate: '2026-12-22', precision: 'day', zone: ctrl },
          },
        },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            evidence: [{ code: ctrl, version: 1, status: 'text' }],
          },
        },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            evidence: [{ code: 'S-01', version: 1, status: 'text', location: ctrl }],
          },
        },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            evidence: [{ code: 'S-01', version: 1, status: 'text', excerpt: ctrl }],
          },
        },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            events: [
              {
                kind: 'note',
                occurred: { localDate: '2026-12-22', precision: 'day', zone: ctrl },
                body: secret,
                evidence: [],
              },
            ],
          },
        },
        {
          ...baseSingle,
          record: {
            ...baseRecord,
            body: secret,
            events: [
              {
                kind: 'note',
                occurred: { localDate: '2026-12-22', precision: 'day' },
                body: secret,
                evidence: [{ code: 'S-02', version: 1, status: 'text', location: ctrl }],
              },
            ],
          },
        },
        { ...baseWorkflow, code: ctrl, records: [{ ...baseRecord, body: secret }] },
        { ...baseWorkflow, question: ctrl, records: [{ ...baseRecord, body: secret }] },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, code: ctrl, body: secret }],
          steps: [{ action: '复查', state: 'done', records: [ctrl] }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: ctrl, state: 'done', records: ['E-01'] }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], input: ctrl }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], parameters: ctrl }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], output: ctrl }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], decision: ctrl }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], reason: ctrl }],
        },
        {
          ...baseWorkflow,
          records: [{ ...baseRecord, body: secret }],
          steps: [{ action: '复查', state: 'done', records: ['E-01'], next: ctrl }],
        },
      )
    }

    for (const candidate of invalidInputs) {
      let caught: unknown
      try {
        renderProcess(candidate)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toBe('INVALID_PROCESS_SNAPSHOT')
      expect((caught as Error).message).not.toContain(secret)
      expect((caught as Error).message).not.toContain('\u202E')
      expect((caught as Error).message).not.toContain('\u0007')
    }
  })
})
