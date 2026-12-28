import { useLayoutEffect, useRef, useState } from 'react'
import { selectionKey, type SelectedSource } from '../../../../contracts/model-preview.ts'
import { pixelRange } from '../../../../contracts/selected-region.ts'
import type { SourcePage } from '../../../../contracts/source-catalog.ts'
import { countCodePoints, mapDomOffsetToRawOffset } from '../quick-note/quick-note-state.ts'
import styles from './source-selection.module.css'

type Props = {
  page: SourcePage
  selected: readonly SelectedSource[]
  onChange: (refs: SelectedSource[]) => void
  disabled: boolean
}
type Row = SourcePage['items'][number]
type Locator = SelectedSource['locator']
type TextRange = Extract<Locator, { kind: 'text' }>
type Region = Extract<Locator, { kind: 'region' }>
type Choice = {
  available: (locator: Locator) => boolean
  add: (locator: Locator) => void
}
const maxItems = 16
const maxText = 65536

function imageAt(row: Row, index: number) {
  const file = row.source.kind === 'managed' ? row.source.files[index] : undefined
  const receipt = row.files[index]
  return file && receipt?.state === 'verified' && receipt.localFileId === file.localFileId &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.mediaType.toLowerCase()) &&
    file.bytes > 0 && file.bytes <= 100 * 1024 * 1024 ? file : undefined
}

function label({ source }: Row) {
  return source.title?.trim() || (source.kind === 'text'
    ? Array.from(source.text.slice(0, 72)).slice(0, 36).join('').trim() || '文字'
    : source.kind === 'managed' ? source.files[0]?.name : '外部位置')
}

// The textarea normalizes CRLF and counts UTF-16 units. The server indexes
// code points in the original, including both characters of each CRLF.
function readRange(text: string, field: HTMLTextAreaElement): TextRange | null {
  if (field.selectionStart === field.selectionEnd) return null
  const left = mapDomOffsetToRawOffset(text, field.selectionStart)
  const right = mapDomOffsetToRawOffset(text, field.selectionEnd)
  const fragment = text.slice(left, right)
  if (!fragment || /\p{Cs}/u.test(fragment)) return null
  const start = countCodePoints(text.slice(0, left))
  return { kind: 'text', start, end: start + countCodePoints(fragment) }
}

function excerpt(text: string, { start, end }: TextRange) {
  let offset = 0, index = 0, left = 0
  for (const point of text) {
    if (index === start) left = offset
    offset += point.length
    if (++index === end) return text.slice(left, offset)
  }
  return null
}

function TextPicker({ text, available, add }: Choice & { text: string }) {
  const [range, setRange] = useState<TextRange | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  // A read-only textarea can emit its own selectionchange without a
  // document selection. Keep keyboard and native touch ranges in sync.
  useLayoutEffect(() => {
    const node = field.current!
    const selected = () => setRange(readRange(text, node))
    node.addEventListener('select', selected)
    node.addEventListener('selectionchange', selected)
    return () => {
      node.removeEventListener('select', selected)
      node.removeEventListener('selectionchange', selected)
    }
  }, [text])
  const whole: TextRange | null = text.length <= maxText
    ? { kind: 'text', start: 0, end: countCodePoints(text) } : null
  const fragment = range && excerpt(text, range)
  const fits = fragment && fragment.length <= maxText
  return <>
    <p className={styles.hint}>在原文中选中文字，可分多次添加。手机上可长按选取。</p>
    <textarea aria-label="来源原文" readOnly rows={5} value={text} ref={field}
      onSelect={event => setRange(readRange(text, event.currentTarget))} />
    {range && fits && <>
      <span className={styles.hint}>第 {range.start + 1} 至 {range.end} 个字符</span>
      <div className={styles.excerpt}>{fragment}</div>
    </>}
    {(range ? !fits : !whole) && <p className={styles.hint}>内容较长，请分段选取。</p>}
    <div className={styles.actions}>
      <button type="button" disabled={!range || !fits || !available(range)}
        onClick={() => range && add(range)}>添加文字片段</button>
      {!range && whole && <button type="button" disabled={!available(whole)}
        onClick={() => add(whole)}>添加全文</button>}
    </div>
  </>
}

const fields = { x: '左边距', y: '上边距', w: '宽度', h: '高度' }
const blank = { x: '', y: '', w: '', h: '' }

function region(page: number, coords: typeof blank): Region | null {
  if (!Object.values(coords).every(value => /^(?:0|1|[01]?\.\d{1,9})$/.test(value))) return null
  const x = Number(coords.x), y = Number(coords.y), w = Number(coords.w), h = Number(coords.h)
  return pixelRange(x, w, 1) && pixelRange(y, h, 1) ? { kind: 'region', page, x, y, w, h } : null
}

function ImagePicker({ row, available, add }: Choice & { row: Row }) {
  const [page, setPage] = useState(0)
  const [coords, setCoords] = useState(blank)
  if (row.source.kind !== 'managed') return null
  const file = imageAt(row, page - 1)
  const whole = { kind: 'page' as const, page }
  const crop = region(page, coords)
  const editing = Object.values(coords).some(Boolean)
  return <>
    <label>图片页码
      <select value={file ? page : ''} onChange={event => {
        setPage(Number(event.currentTarget.value))
        setCoords(blank)
      }}>
        <option value="">请选择图片</option>
        {row.source.files.map((item, i) => <option key={item.localFileId} value={i + 1} disabled={!imageAt(row, i)}>
          第 {i + 1} 页 · {item.relativePath || item.name}{!imageAt(row, i) && '（不可选）'}
        </option>)}
      </select>
    </label>
    {file && <>
      <div className={styles.actions}>
        <button type="button" disabled={editing || !available(whole)}
          onClick={() => add(whole)}>添加整页</button>
        {editing && <button type="button" onClick={() => setCoords(blank)}>清除坐标</button>}
      </div>
      <p className={styles.hint}>只取局部时，从左上角起按 0 到 1 的比例填写。比如左半页填 0、0、0.5、1。</p>
      <div className={styles.grid}>
        {(Object.keys(fields) as (keyof typeof fields)[]).map(key =>
          <label key={key}>{fields[key]}
            <input type="text" inputMode="decimal" autoComplete="off" value={coords[key]}
              onChange={event => setCoords({ ...coords, [key]: event.currentTarget.value })} />
          </label>)}
      </div>
      {editing && !crop && <p className={styles.hint}>请填齐四项，最多 9 位小数。宽高须大于 0，选区不能超出页面。</p>}
      {crop && <div className={styles.guide}>
        <div className={styles.diagram} aria-hidden="true">
          <span style={{ left: crop.x * 100 + '%', top: crop.y * 100 + '%',
            width: crop.w * 100 + '%', height: crop.h * 100 + '%' }} />
        </div>
        <span className={styles.hint}>比例示意图。请在发送前预览中核对实际裁切结果。</span>
      </div>}
      <div className={styles.actions}>
        <button type="button" disabled={!crop || !available(crop)}
          onClick={() => crop && add(crop)}>添加局部</button>
      </div>
    </>}
  </>
}

function SelectionDetail({ row, locator }: { row: Row | undefined, locator: Locator }) {
  if (locator.kind === 'text') {
    const text = row?.source.kind === 'text' && excerpt(row.source.text, locator)
    return <>
      <span>第 {locator.start + 1} 至 {locator.end} 个字符</span>
      {text ? <div className={styles.excerpt}>{text}</div> : <span>本页无法核对原文</span>}
    </>
  }
  const file = row && imageAt(row, locator.page - 1)
  return <>
    <span>第 {locator.page} 页 · {locator.kind === 'page' ? '整页' : '局部'} · {file?.relativePath || file?.name || '本页无法核对图片'}</span>
    {locator.kind === 'region' && <span>左 {locator.x} · 上 {locator.y} · 宽 {locator.w} · 高 {locator.h}</span>}
  </>
}

function pin(row: Pick<Row, 'sourceId' | 'version'>) {
  return row.sourceId + '/' + row.version
}

function Picker({ row, selected, onChange, disabled }: Omit<Props, 'page'> & { row: Row }) {
  const keys = new Set(selected.map(selectionKey))
  const ref = (locator: Locator): SelectedSource => ({ sourceId: row.sourceId, version: row.version, locator })
  const available = (locator: Locator) => !disabled && selected.length < maxItems && !keys.has(selectionKey(ref(locator)))
  const add = (locator: Locator) => {
    if (available(locator)) onChange([...selected, ref(locator)])
  }
  return row.source.kind === 'text'
    ? <TextPicker text={row.source.text} available={available} add={add} />
    : <ImagePicker row={row} available={available} add={add} />
}

export function SourceSelection({ page, selected, onChange, disabled }: Props) {
  const [key, setKey] = useState('')
  const rows = page.items.filter(row => row.source.kind === 'text' ||
    (row.source.kind === 'managed' && row.source.files.some((_, index) => imageAt(row, index))))
  const active = rows.find(item => pin(item) === key)
  const full = selected.length >= maxItems

  return <section className={styles.selection} aria-label="选择材料">
    <fieldset disabled={disabled || full}>
      <label>已保存的来源
        <select disabled={!rows.length} value={active ? key : ''} onChange={event => setKey(event.currentTarget.value)}>
          <option value="">{rows.length ? '请选择来源' : '本页暂无可选材料'}</option>
          {rows.map((row, i) => <option key={pin(row)} value={pin(row)}>
            {i + 1}. {label(row)} · 版本 {row.version}
          </option>)}
        </select>
      </label>
      {!active && <p className={styles.hint}>可选文字或已核验的单帧 JPEG、PNG、WebP 图片（不超过 100 MB）。</p>}
      {active && <Picker key={key} row={active} selected={selected} onChange={onChange} disabled={disabled} />}
    </fieldset>
    <div className={styles.actions}>
      <strong aria-live="polite">已选 {selected.length} / {maxItems} 项</strong>
      {!!selected.length && <button type="button" disabled={disabled} onClick={() => onChange([])}>清空选区</button>}
    </div>
    {full && <p className={styles.hint}>已达上限。移除一项后可继续添加。</p>}
    {!!selected.length && <ol>
      {selected.map((item, i) => {
        const row = rows.find(current => pin(current) === pin(item))
        return <li key={selectionKey(item)}>
          <div className={styles.details}>
            <strong>{i + 1}. {row?.source.title?.trim() || (item.locator.kind === 'text' ? '文字' : '图片')} · 版本 {item.version}</strong>
            <SelectionDetail row={row} locator={item.locator} />
          </div>
          <button type="button" disabled={disabled} aria-label={'移除第 ' + (i + 1) + ' 项'}
            onClick={() => onChange(selected.filter((_, index) => index !== i))}>移除</button>
        </li>
      })}
    </ol>}
  </section>
}
