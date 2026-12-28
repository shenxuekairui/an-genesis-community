import { useId, useState } from 'react'
import { validCaptureTime } from '../../../../contracts/directory.ts'
import { captureTimestamp, offsetChoices, type CaptureTimeDraft } from './capture-time.ts'
import styles from './capture-preview.module.css'

export function CaptureTimeField({ position, value, disabled, change }: {
  position: number, value: CaptureTimeDraft | undefined, disabled: boolean,
  change: (time: CaptureTimeDraft | undefined) => void,
}) {
  const id = useId()
  const time = value ?? { local: '', offset: '', fraction: '' }
  const stamp = captureTimestamp(value)
  const invalid = stamp !== undefined && !validCaptureTime(stamp)
  const [open, setOpen] = useState(invalid)
  const prefix = '第 ' + position + ' 项'
  const hint = invalid ? id + '-error' : undefined
  const badFraction = !/^\d{0,9}$/.test(time.fraction)
  function update(fields: Partial<CaptureTimeDraft>) {
    const next = { ...time, ...fields }
    change(captureTimestamp(next) === undefined ? undefined : next)
  }

  return <div className={styles.fieldGroup}>
    <div className={styles.inlineRow}>
      <button type="button" className={styles.ctrlBtn} disabled={disabled} aria-expanded={open}
        aria-label={prefix + '采集时间'} aria-describedby={hint} onClick={() => setOpen(!open)}>
        {open ? '收起采集时间' : value ? '编辑采集时间' : '添加采集时间'}
      </button>
      {stamp && !invalid && <time dateTime={stamp} className={styles.itemMeta}>
        {stamp.replace('T', ' ').replace(/(Z|[+-]\d\d:\d\d)$/, zone => zone === 'Z' ? ' UTC' : ' UTC' + zone)}
      </time>}
    </div>
    {open && <>
      <div className={styles.timeFields}>
        <label className={styles.fieldGroup}>采集日期和时间
          <input type="datetime-local" step="1" className={styles.textInput} disabled={disabled}
            aria-label={prefix + '采集日期和时间'} aria-describedby={hint} value={time.local}
            aria-invalid={(invalid && (!time.local || time.badInput)) || undefined}
            onInput={event => {
              if (event.currentTarget.validity.badInput) update({ local: '', badInput: true })
            }}
            onChange={event => {
              // Some controls append .000 even at step=1. Keep fractional
              // precision separate so editing the clock cannot round it.
              const { value, validity } = event.currentTarget
              const [local = '', subsecond] = value.split('.')
              update({ local, badInput: validity.badInput,
                ...(subsecond && /[1-9]/.test(subsecond) && { fraction: subsecond }) })
            }} />
        </label>
        <label className={styles.fieldGroup}>采集时区
          <select className={styles.textInput} aria-label={prefix + '采集时区'} value={time.offset}
            disabled={disabled} aria-describedby={hint} aria-invalid={(invalid && !time.offset) || undefined}
            onChange={event => update({ offset: event.currentTarget.value })}>
            <option value="">选择 UTC 偏移量</option>
            {offsetChoices(time.offset).map(option =>
              <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className={styles.fieldGroup}>小数秒（选填）
          <input type="text" inputMode="numeric" className={styles.textInput} disabled={disabled}
            placeholder="小数点后 1 至 9 位" aria-label={prefix + '小数秒'} aria-describedby={hint}
            aria-invalid={badFraction || undefined} value={time.fraction}
            onChange={event => update({ fraction: event.currentTarget.value })} />
        </label>
      </div>
      <div className={styles.inlineRow}>
        <span className={styles.itemMeta}>按采集地点当时的时间和时区填写。时间未知可留空。</span>
        <button type="button" className={styles.ctrlBtn} disabled={disabled} aria-label={prefix + '清除采集时间'}
          onClick={() => change(undefined)}>清除时间</button>
      </div>
    </>}
    {invalid && <p id={hint} className={styles.fieldError} role="status">
      {badFraction ? '小数秒请填写 1 至 9 位数字，或留空。' :
        !time.local || time.badInput ? '请补全采集日期和时间，或清除时间。' :
          !time.offset ? '请选择采集时区。' : '请检查采集时间和时区。'}
    </p>}
  </div>
}
