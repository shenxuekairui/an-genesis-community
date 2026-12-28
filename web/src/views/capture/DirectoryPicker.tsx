import { createContext, type ChangeEventHandler, type Ref } from 'react'
import styles from './capture-preview.module.css'

export const AllowDirectory = createContext(false)

type Props = {
  inputKey: string
  inputRef: Ref<HTMLInputElement>
  disabled: boolean
  hintId: string
  onPick: () => void
  onChange: ChangeEventHandler<HTMLInputElement>
}

export function DirectoryPicker({ inputKey, inputRef, disabled, hintId, onPick, onChange }: Props) {
  return <>
    <button type="button" className={styles.toolBtn} disabled={disabled} aria-describedby={hintId} onClick={onPick}>
      选择文件夹
    </button>
    <input key={inputKey} ref={inputRef} type="file" multiple {...{ webkitdirectory: '' }}
      disabled={disabled} className={styles.hiddenInput} tabIndex={-1} aria-hidden="true"
      data-testid="capture-directory-input" onChange={onChange} />
  </>
}
