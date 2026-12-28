import {
  isTemplateSnapshot,
  type RenderTemplate,
  type TemplateSnapshot,
} from '../../../contracts/template.ts'
import { escapeMarkdownBlock, escapeMarkdownInline } from '../markdown/escape.ts'

export const INVALID_TEMPLATE_SNAPSHOT_ERROR = 'INVALID_TEMPLATE_SNAPSHOT'

type TemplateStep = TemplateSnapshot['steps'][number]
type TemplateField = TemplateStep['fields'][number]
type TemplateProposed = NonNullable<TemplateField['proposed']>

const UNEXECUTED_NOTICE =
  '状态：未执行（仅方法模板）。本模板仅包含已审核的方法结构、通用规则与明确选择的拟定条件，不包含任何历史记录、样品、实测结果、个人标识或附件原件，脱离应用离线可读。'

const NON_WHITESPACE = /\S/

function invalidSnapshot(): never {
  throw new Error(INVALID_TEMPLATE_SNAPSHOT_ERROR)
}

export function hasForbiddenTemplateText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (
      (code <= 0x001f && code !== 0x0009 && code !== 0x000a && code !== 0x000d) ||
      (code >= 0x007f && code <= 0x009f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function assertValidInlineText(value: string): void {
  if (hasForbiddenTemplateText(value)) invalidSnapshot()
  if (escapeMarkdownInline(value).length === 0) invalidSnapshot()
}

function assertOptionalInlineText(value: string | undefined): void {
  if (value !== undefined) assertValidInlineText(value)
}

function assertOptionalBlockText(value: string | undefined): void {
  if (value === undefined) return
  if (hasForbiddenTemplateText(value)) invalidSnapshot()
  if (!NON_WHITESPACE.test(escapeMarkdownBlock(value))) invalidSnapshot()
}

function assertValidProposed(proposed: TemplateProposed): void {
  const { value } = proposed
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidSnapshot()
    return
  }
  if (typeof value === 'string') {
    assertValidInlineText(value)
  }
}

function assertValidSnapshot(snapshot: unknown): asserts snapshot is TemplateSnapshot {
  if (!isTemplateSnapshot(snapshot)) invalidSnapshot()
  assertValidInlineText(snapshot.title)

  for (let i = 0; i < snapshot.steps.length; i++) {
    const step = snapshot.steps[i]
    if (!step) invalidSnapshot()
    assertValidInlineText(step.action)

    for (let j = 0; j < step.inputs.length; j++) {
      const input = step.inputs[j]
      if (input === undefined) invalidSnapshot()
      assertValidInlineText(input)
    }

    for (let j = 0; j < step.outputs.length; j++) {
      const output = step.outputs[j]
      if (output === undefined) invalidSnapshot()
      assertValidInlineText(output)
    }

    if (step.experiment !== undefined) {
      assertValidInlineText(step.experiment.title)
    }

    assertOptionalBlockText(step.rule)

    for (let j = 0; j < step.fields.length; j++) {
      const field = step.fields[j]
      if (!field) invalidSnapshot()
      assertValidInlineText(field.label)
      assertOptionalInlineText(field.unit)
      if (field.proposed !== undefined) {
        assertValidProposed(field.proposed)
      }
    }
  }
}

function formatProposedValue(proposed: TemplateProposed, unit: string | undefined): string {
  const { value } = proposed
  if (typeof value === 'number') {
    const formatted = Object.is(value, -0) ? '0' : String(value)
    return unit !== undefined ? `${formatted} ${escapeMarkdownInline(unit)}` : formatted
  }
  if (typeof value === 'boolean') {
    return value ? '是（true）' : '否（false）'
  }
  return escapeMarkdownInline(value)
}

function renderField(field: TemplateField): string {
  const labelText = escapeMarkdownInline(field.label)
  const fieldHeader =
    field.unit !== undefined ? `${labelText}（单位：${escapeMarkdownInline(field.unit)}）` : labelText
  if (field.proposed !== undefined) {
    return `  - ${fieldHeader}：拟定条件（planned）：${formatProposedValue(field.proposed, field.unit)}`
  }
  return `  - ${fieldHeader}：未设拟定值（执行时填写）`
}

function renderStep(step: TemplateStep, index: number): string {
  const optionalLabel = step.optional ? '可选步骤' : '必选步骤'
  const heading = `### 步骤 ${index + 1}：${escapeMarkdownInline(step.action)}（${optionalLabel}）`

  const depsText =
    step.dependsOn.length > 0 ? step.dependsOn.map(dep => `步骤 ${dep}`).join('、') : '无'
  const inputsText = step.inputs.length > 0 ? step.inputs.map(escapeMarkdownInline).join('、') : '无'
  const outputsText = step.outputs.length > 0 ? step.outputs.map(escapeMarkdownInline).join('、') : '无'

  const metaLines: string[] = [
    `- 前置依赖：${depsText}`,
    `- 输入角色：${inputsText}`,
    `- 产出角色：${outputsText}`,
  ]

  if (step.experiment !== undefined) {
    metaLines.push(
      `- 关联实验模板：${escapeMarkdownInline(step.experiment.title)}（v${step.experiment.version}）`,
    )
  }

  let multilineRuleBlock: string | undefined
  if (step.rule !== undefined) {
    const escapedBlock = escapeMarkdownBlock(step.rule).replace(/^\n+|\n+$/g, '')
    if (escapedBlock.includes('\n')) {
      multilineRuleBlock = escapedBlock
    } else {
      metaLines.push(`- 通用判断规则：${escapeMarkdownInline(step.rule)}`)
    }
  }

  const fieldLines: string[] =
    step.fields.length > 0
      ? ['- 参数与拟定条件：', ...step.fields.map(renderField)]
      : ['- 参数与拟定条件：无']

  if (multilineRuleBlock !== undefined) {
    return [
      heading,
      metaLines.join('\n'),
      '#### 通用判断规则',
      multilineRuleBlock,
      fieldLines.join('\n'),
    ].join('\n\n')
  }

  return [heading, [...metaLines, ...fieldLines].join('\n')].join('\n\n')
}

export const renderTemplate: RenderTemplate = (snapshot: TemplateSnapshot): string => {
  assertValidSnapshot(snapshot)

  const blocks: string[] = [
    `# ${escapeMarkdownInline(snapshot.title)}`,
    `> ${UNEXECUTED_NOTICE}`,
    [
      `- 版本：v${snapshot.version}`,
      '- 范围：仅方法模板（scope: method）',
      '- 执行状态：未执行（planned）',
      `- 步骤数：${snapshot.steps.length}`,
    ].join('\n'),
    '## 方法步骤（按快照展示顺序）',
  ]

  for (let i = 0; i < snapshot.steps.length; i++) {
    const step = snapshot.steps[i]
    if (step) blocks.push(renderStep(step, i))
  }

  return blocks.join('\n\n') + '\n'
}
