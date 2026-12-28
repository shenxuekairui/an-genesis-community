import { useId, type CSSProperties } from 'react'
import { detectForbiddenTextReason, normalizeHeaderKey, type RowKind } from '../../../modules/ingest/index.ts'
import type { BatchMapping } from './batch-mapping.ts'

type Field = 'body' | 'label' | 'state' | 'status' | 'raw' | 'unit' | 'timepoint'
type Choices = Partial<Record<Field, string>>
type Scope = {
  /** The owner advances this generation on every session or draft replacement, including switches back. */
  readonly contextKey: string | number
  readonly rowKind: RowKind
  /** Ordered G11 keys, before any presentation formatting. */
  readonly headers: readonly string[]
}
export type BatchMappingDraft = Scope & { readonly fields: Readonly<Choices> }
type Input = Scope & { readonly value: BatchMappingDraft | null, readonly disabled?: boolean }

const groups: Record<RowKind, { name: string, fields: readonly [Field, string, boolean][] }> = {
  run: { name: '运行', fields: [['body', '运行正文', true]] },
  sample: { name: '样品', fields: [['label', '样品名称', true], ['state', '样品状态', true]] },
  reading: {
    name: '读数',
    fields: [
      ['label', '读数名称', true], ['status', '读数状态', true],
      ['raw', '原始数值', false], ['unit', '单位', false], ['timepoint', '读数时点', false],
    ],
  },
}

function data(value: object, key: PropertyKey): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key)
  return field?.enumerable ? field.value : undefined
}

function columnError({ contextKey, rowKind, headers }: Scope) {
  const validKey = typeof contextKey === 'string' ? !!contextKey.trim() : Number.isSafeInteger(contextKey)
  if (!validKey || typeof rowKind !== 'string' || !Object.hasOwn(groups, rowKind)) {
    return '当前草稿或行种类无效，请重新打开表格。'
  }
  if (!Array.isArray(headers) || !headers.length) return '没有表头，请先填写表格第一行。'
  const { name, fields } = groups[rowKind]
  const min = fields.filter(([, , required]) => required).length
  const max = fields.length
  if (headers.length < min || headers.length > max) {
    const range = min === max ? String(min) : min + ' 至 ' + max
    return name + '需要 ' + range + ' 列，当前有 ' + headers.length + ' 列。请调整表格，每列都要分配。'
  }
  if (Object.getPrototypeOf(headers) !== Array.prototype || Reflect.ownKeys(headers).length !== headers.length + 1) {
    return '表头格式无效，请重新解析表格。'
  }
  const seen = new Set<string>()
  for (let index = 0; index < headers.length; index++) {
    // G11 limits the original cell. Its normalized key can contain more code points.
    const key = data(headers, index)
    if (typeof key !== 'string' || !key || detectForbiddenTextReason(key) || normalizeHeaderKey(key) !== key) {
      return '第 ' + (index + 1) + ' 列表头为空或无效，请修改后重新解析。'
    }
    if (seen.has(key)) return '第 ' + (index + 1) + ' 列表头重复，请改用不同的列名。'
    seen.add(key)
  }
  return null
}

function readChoices({ value, contextKey, rowKind, headers }: Input): Choices | null {
  if (value === null) return {}
  if (!value || data(value, 'contextKey') !== contextKey || data(value, 'rowKind') !== rowKind) return null
  const previous = data(value, 'headers')
  if (!Array.isArray(previous) || previous.length !== headers.length ||
    headers.some((key, i) => key !== data(previous, i))) return null
  const fields = data(value, 'fields')
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null
  const choices: Choices = {}
  const used = new Set<string>()
  for (const key of Reflect.ownKeys(fields)) {
    const field = groups[rowKind].fields.find(([name]) => name === key)
    const selected = data(fields, key)
    if (!field || typeof selected !== 'string' || !headers.includes(selected) || used.has(selected)) return null
    choices[field[0]] = selected
    used.add(selected)
  }
  return choices
}

function complete(rowKind: RowKind, fields: Choices): BatchMapping | null {
  const { body, label, state, status, raw, unit, timepoint } = fields
  if (rowKind === 'run') return body ? { rowKind, body } : null
  if (rowKind === 'sample') return label && state ? { rowKind, label, state } : null
  if (!label || !status) return null
  return {
    rowKind, label, status, ...(raw && { raw }), ...(unit && { unit }), ...(timepoint && { timepoint }),
  }
}

function inspect(input: Input) {
  const error = columnError(input)
  const choices = error ? null : readChoices(input)
  const used = new Set(Object.values(choices ?? {}))
  const mapping = !input.disabled && choices && used.size === input.headers.length
    ? complete(input.rowKind, choices) : null
  return { error, choices, used, mapping }
}

/** Derive on each render and before preview. Never reuse a previous successful mapping. */
export function currentBatchMapping(input: Input): BatchMapping | null {
  return inspect(input).mapping
}

const control: CSSProperties = {
  minBlockSize: 44, minInlineSize: 0, maxInlineSize: '100%', padding: '8px 12px',
  font: 'inherit', color: 'inherit', background: 'var(--eln-surface-card)',
  border: '1px solid var(--eln-border-strong)', borderRadius: 'var(--eln-radius-sm)',
}

export function BatchMappingFields(props: Input & { onChange: (next: BatchMappingDraft | null) => void }) {
  const id = useId()
  const { contextKey, rowKind, disabled, value, onChange } = props
  const { error, choices, used, mapping } = inspect(props)
  const headers = error ? [] : [...props.headers]
  const group = error ? null : groups[rowKind]

  function feedback() {
    if (error) return error
    if (!choices) return '表格已变化或选择无效，请重新分配各列。'
    if (disabled) return '当前无法修改或预检列映射。'
    if (mapping) return '每列均已分配。数据仍需预检。'
    const missing = group?.fields.flatMap(([key, label, required]) => required && !choices[key] ? [label] : [])
    if (missing?.length) return '请为' + missing.join('、') + '选择列。'
    const remaining = headers.flatMap((key, i) => used.has(key) ? [] : [i + 1])
    return '第 ' + remaining.join('、') + ' 列还未分配，请选择对应的可选字段。'
  }

  function select(field: Field, key: string) {
    if (disabled || error) return
    const fields = { ...choices }
    delete fields[field]
    if (headers.includes(key) && !Object.values(fields).includes(key)) fields[field] = key
    onChange(Object.keys(fields).length ? { contextKey, rowKind, headers: [...headers], fields } : null)
  }

  return (
    <fieldset
      key={group ? JSON.stringify([contextKey, rowKind, headers]) : 'invalid'}
      disabled={disabled} aria-describedby={id + '-status'}
      style={{
        margin: 0, minInlineSize: 0, inlineSize: '100%', boxSizing: 'border-box', padding: 16, overflowWrap: 'anywhere',
        border: '1px solid var(--eln-border)', borderRadius: 'var(--eln-radius-md)', color: 'var(--eln-text)',
      }}
    >
      <legend style={{ fontWeight: 600 }}>{group?.name}列映射</legend>
      {group && <>
        <p id={id + '-hint'} style={{ margin: '0 0 12px' }}>
          每列只能用一次，也不能跳过。要换列，请先选“不选择”释放已用列。
        </p>
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))' }}>
          {group.fields.map(([key, label, required]) => (
            <div key={key} style={{ minInlineSize: 0 }}>
              <label htmlFor={id + key}>{label}（{required ? '必选' : '可选'}）</label>
              <select
                id={id + key} aria-required={required} aria-describedby={id + '-hint ' + id + '-status'}
                disabled={disabled} value={choices?.[key] ?? ''} onChange={event => select(key, event.currentTarget.value)}
                style={{ ...control, display: 'block', inlineSize: '100%', marginBlockStart: 4 }}
              >
                <option value="">不选择</option>
                {headers.map((header, i) => (
                  <option key={i} value={header} disabled={used.has(header) && choices?.[key] !== header}>
                    第 {i + 1} 列 · {header}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
        <details style={{ marginBlockStart: 8 }}>
          <summary style={{ minBlockSize: 44, paddingBlock: 10, color: 'var(--eln-primary)' }}>核对完整表头</summary>
          <ol style={{ marginBlock: 0, paddingInlineStart: 24 }}>
            {headers.map((header, i) => <li key={i}><bdi style={{ whiteSpace: 'pre-wrap' }}>{header}</bdi></li>)}
          </ol>
        </details>
      </>}
      <p id={id + '-status'} role={error || !choices ? 'alert' : 'status'} style={{
        margin: '8px 0 12px', color: error || !choices ? 'var(--eln-danger)' : 'var(--eln-text-muted)',
      }}>{feedback()}</p>
      <button type="button" disabled={disabled || value === null} style={control}
        onClick={() => { if (!disabled) onChange(null) }}>
        取消映射
      </button>
    </fieldset>
  )
}
