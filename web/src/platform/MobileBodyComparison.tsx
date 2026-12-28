import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RecordDetail } from '../../../contracts/records.ts'
import { bodyComparison, hasHiddenText, visibleWhitespace } from './mobile-body-comparison.ts'
import type { RecordHit } from './mobile-revisions.ts'
import history from './confirmed-history.module.css'
import styles from './mobile-catalog.module.css'

// Bind both modes to the same checked response, never to the editable local body.
export function checkedBodies(hit: RecordHit, rows: RecordDetail[]) {
  const versions = structuredClone(rows)
  const compare = bodyComparison(hit, versions)
  if (!compare) throw new Error('INVALID_RESPONSE')
  return { versions, compare }
}

type Props = ReturnType<typeof checkedBodies> & {
  initialVersion?: number, comparing: boolean, onChange: (next: boolean) => void, disabled?: boolean,
}

export function MobileBodyComparison({
  versions, compare, initialVersion = versions.length, comparing, onChange, disabled,
}: Props) {
  const [earlier, setEarlier] = useState(Math.min(initialVersion, versions.length - 1))
  const [later, setLater] = useState(versions.length)
  const [visible, setVisible] = useState(false)
  const result = useMemo(() => comparing ? compare(earlier, later) : undefined, [comparing, compare, earlier, later])
  const toggle = useRef<HTMLButtonElement>(null)
  const previous = useRef(comparing)
  useLayoutEffect(() => {
    if (previous.current !== comparing && !disabled) toggle.current?.focus()
    previous.current = comparing
  }, [comparing, disabled])
  const original = useRef<HTMLDivElement>(null)
  const revised = useRef<HTMLDivElement>(null)

  function locate(version: number, side: 'removed' | 'added') {
    if (!result?.hunks.some(part => part.kind === side)) return null
    return <button type="button" className={history.retry} onClick={() => {
      const panel = side === 'removed' ? original.current : revised.current
      const mark = panel?.querySelector('mark')
      mark?.focus({ preventScroll: true })
      mark?.scrollIntoView?.({ block: 'center' })
    }}>定位第 {version} 版首处差异</button>
  }

  function picker(label: string, version: number, select: (n: number) => void) {
    return <label>{label}
      <select value={version} onChange={event => select(Number(event.currentTarget.value))}>
        {versions.map(row => <option key={row.revisionId} value={row.version}>第 {row.version} 版</option>)}
      </select>
    </label>
  }
  function body(version: number, side: 'removed' | 'added') {
    if (!result) return null
    const label = '第 ' + version + ' 版正文'
    const parts = result.hunks.filter(part => part.kind === 'equal' || part.kind === side)
    const tone = side === 'removed' ? 'danger' : 'success'
    return <>
      <h3>{label}{parts.length === 0 && '（空）'}</h3>
      <div ref={side === 'removed' ? original : revised} role="region" aria-label={label}
        dir="auto" className={history.text} style={{ whiteSpace: 'break-spaces' }}>
        {parts.length === 0 ? '无正文' : parts.map(({ kind, text }, index) => {
          const value = visible ? visibleWhitespace(text) : text
          return kind === 'equal' ? value : <mark key={index} tabIndex={-1} style={{
            background: 'var(--eln-' + tone + '-bg)', color: 'var(--eln-' + tone + ')',
            borderBottom: '2px solid currentColor',
          }}>{value}</mark>
        })}
      </div>
    </>
  }
  if (versions.length < 2) return null
  return <>
    <button type="button" className={history.retry} ref={toggle} aria-expanded={comparing} disabled={disabled}
      onClick={() => onChange(!comparing)}>{comparing ? '返回单版' : '对比两版正文'}</button>
    {comparing && <div className={history.snapshot}>
      <p>仅对比本次读取的两版正文。手机和电脑共享历史，无法判断修改设备。本机草稿、原件和其他字段未对比。</p>
      {picker('较早版本', earlier, setEarlier)}
      {picker('较新版本', later, setLater)}
      {!result ? <p role="status">请选择两个不同版本，较早版本的版号要小于较新版本。</p> : <>
        <p role="status">{result.same ? '正文相同' : '正文不同'} · 第 {earlier} 版与第 {later} 版
          {!result.same && '，下划线标出差异范围'}</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44 }}>
          <input type="checkbox" checked={visible} onChange={event => setVisible(event.currentTarget.checked)} />
          显示空白符
        </label>
        {!visible && result.hunks.some(part => part.kind !== 'equal' && hasHiddenText(part.text)) &&
          <p>差异含空白或隐藏字符，勾选后可查看具体位置。</p>}
        {visible && <p>\s 空格 · \t 制表符 · \r 回车 · \n 换行 · \\ 反斜杠 · \u 其他隐藏字符的码点</p>}
        {!result.same && <div className={styles.jump}>
          {locate(earlier, 'removed')}
          {locate(later, 'added')}
        </div>}
        {body(earlier, 'removed')}
        {body(later, 'added')}
      </>}
    </div>}
  </>
}
