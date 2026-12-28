import { useEffect, useRef, useState } from 'react'
import { Dialog, type DialogCloseReason } from '../../ui/index.ts'
import type { LogoutChoice } from './account-validation.ts'
import styles from './account.module.css'

export type LogoutSplitDialogProps = {
  open: boolean
  unsyncedCount?: number | undefined
  sessionKey?: string | undefined
  offline?: boolean | undefined
  busy?: boolean | undefined
  errorMessage?: string | undefined
  returnFocusTo?: HTMLElement | null | undefined
  onClose: (reason: DialogCloseReason) => void
  onGoToSync?: (() => void) | undefined
  onLogout: (choice: LogoutChoice) => void | Promise<void>
}

type UnsyncedStatus =
  | { kind: 'zero', count: 0 }
  | { kind: 'positive', count: number }
  | { kind: 'unknown', count: null }

function normalizeUnsyncedStatus(unsyncedCount: number | undefined): UnsyncedStatus {
  if (typeof unsyncedCount === 'number' && Number.isSafeInteger(unsyncedCount)) {
    if (unsyncedCount === 0) return { kind: 'zero', count: 0 }
    if (unsyncedCount > 0) return { kind: 'positive', count: unsyncedCount }
  }
  return { kind: 'unknown', count: null }
}

export function LogoutSplitDialog({
  open,
  unsyncedCount,
  sessionKey,
  offline = false,
  busy = false,
  errorMessage,
  returnFocusTo,
  onClose,
  onGoToSync,
  onLogout,
}: LogoutSplitDialogProps) {
  const unsyncedStatus = normalizeUnsyncedStatus(unsyncedCount)
  const isSplitFlow = unsyncedStatus.kind !== 'zero'
  const unsyncedSignature =
    unsyncedStatus.kind === 'positive'
      ? `positive:${unsyncedStatus.count}`
      : unsyncedStatus.kind

  const [step, setStep] = useState<'choose' | 'confirm-clear'>('choose')
  const [prevOpen, setPrevOpen] = useState(open)
  const [prevUnsyncedSignature, setPrevUnsyncedSignature] = useState(unsyncedSignature)
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)

  if (
    prevOpen !== open ||
    prevUnsyncedSignature !== unsyncedSignature ||
    prevSessionKey !== sessionKey
  ) {
    const unsyncedChanged = prevUnsyncedSignature !== unsyncedSignature
    const sessionChanged = prevSessionKey !== sessionKey
    setPrevOpen(open)
    setPrevUnsyncedSignature(unsyncedSignature)
    setPrevSessionKey(sessionKey)
    if (!open || !isSplitFlow || unsyncedChanged || sessionChanged) {
      setStep('choose')
    }
  }

  const backBtnRef = useRef<HTMLButtonElement>(null)
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const prevStepRef = useRef(step)

  useEffect(() => {
    if (open && isSplitFlow) {
      if (step === 'confirm-clear') {
        backBtnRef.current?.focus()
      } else if (prevStepRef.current === 'confirm-clear' && step === 'choose') {
        cancelBtnRef.current?.focus()
      }
    }
    prevStepRef.current = step
  }, [open, isSplitFlow, step])

  const handleClose = (reason: DialogCloseReason) => {
    if (busy) return
    setStep('choose')
    onClose(reason)
  }

  if (unsyncedStatus.kind === 'zero') {
    return (
      <Dialog
        open={open}
        title={offline ? '离线锁定本机并退出当前账号' : '确认退出当前账号'}
        description={
          offline
            ? '当前处于离线状态：退出后将立即锁定并清理本机登录态，暂无法通知服务器撤销远端会话；恢复联网后可在其他已登录设备撤销旧会话或重新登录。'
            : '当前设备没有未同步草稿或待传原件，退出后将撤销当前会话并返回登录入口。'
        }
        dismissible={!busy}
        returnFocusTo={returnFocusTo}
        initialFocusRef={cancelBtnRef}
        onClose={handleClose}
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={cancelBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={busy}
              onClick={() => handleClose('cancel')}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={busy}
              onClick={() => {
                void onLogout('keep-local')
              }}
            >
              {busy
                ? offline
                  ? '正在锁定并退出…'
                  : '正在退出…'
                : offline
                  ? '锁定本机并退出'
                  : '确认退出登录'}
            </button>
          </div>
        }
      >
        <div className={styles.dialogContent}>
          {offline ? (
            <div className={styles.warningBox}>
              当前处于离线状态：退出后将立即锁定并清理本机登录态，暂无法通知服务器撤销远端会话；恢复联网后可在其他已登录设备撤销旧会话或重新登录。
            </div>
          ) : null}
          <p className={styles.dialogMeta}>
            退出后，您需要重新输入账号名与口令才能再次进入私人空间。
          </p>
          {errorMessage ? (
            <div role="alert" className={styles.alertError}>
              {errorMessage}
            </div>
          ) : null}
        </div>
      </Dialog>
    )
  }

  const isUnknown = unsyncedStatus.kind === 'unknown'
  const confirmedCount = unsyncedStatus.kind === 'positive' ? unsyncedStatus.count : 0

  if (step === 'confirm-clear') {
    return (
      <Dialog
        open={open}
        title={
          isUnknown
            ? '二次确认：清空本机数据并退出'
            : '二次确认：清空本机未传项并退出'
        }
        description={
          isUnknown
            ? offline
              ? '将永久删除本机可能存在的未核实本地草稿与待传原件且无法恢复；当前处于离线状态，退出仅锁定本机登录态，暂无法确认远端服务器会话已撤销。'
              : '将永久删除本机可能存在的未核实本地草稿与待传原件且无法恢复。'
            : offline
              ? `将永久删除本机尚未同步的 ${confirmedCount} 项数据且无法恢复；当前处于离线状态，退出仅锁定本机登录态，暂无法确认远端服务器会话已撤销。`
              : `将永久删除本机尚未同步的 ${confirmedCount} 项数据且无法恢复。`
        }
        dismissible={!busy}
        returnFocusTo={returnFocusTo}
        initialFocusRef={backBtnRef}
        onClose={handleClose}
        footer={
          <div className={styles.dialogFooter}>
            <button
              ref={backBtnRef}
              type="button"
              className={styles.secondaryBtn}
              disabled={busy}
              onClick={() => setStep('choose')}
            >
              返回上一步
            </button>
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={busy}
              onClick={() => {
                void onLogout('clear-local')
              }}
            >
              {busy ? '正在清空并退出…' : '确认清空并退出'}
            </button>
          </div>
        }
      >
        <div className={styles.dialogContent}>
          <div className={styles.dangerBox}>
            <p>清除范围包括所涉草稿的本机未同步历史和对应原件。已确认同步的版本、服务器资料和其他账号不受影响。</p>
            {isUnknown ? (
              <>
                <p>
                  <strong>永久丢失提醒：</strong>
                  当前尚未核实本机未同步数量，继续操作将永久清空本机可能存在的未核实草稿或待传原件，并退出当前账号。
                </p>
                <p>
                  这些未核实的本机数据可能尚未完成服务器同步，清空后无法恢复。若仍需保留，请点击“返回上一步”并选择“先去同步”或“保留本机数据并退出”。
                </p>
              </>
            ) : (
              <>
                <p>
                  <strong>永久丢失提醒：</strong>
                  即将永久清空本机 {confirmedCount} 项未同步草稿或待传原件，并退出当前账号。
                </p>
                <p>
                  这些数据尚未完成服务器同步，清空后无法恢复。若仍需保留，请点击“返回上一步”并选择“先去同步”或“保留本机未传项并退出”。
                </p>
              </>
            )}
            {offline ? (
              <p>
                当前处于离线状态：本次退出仅锁定并清理本机登录态，无法通知服务器确认撤销远端会话；恢复联网后可在其他已登录设备撤销旧会话或重新登录。
              </p>
            ) : null}
          </div>
          {errorMessage ? (
            <div role="alert" className={styles.alertError}>
              {errorMessage}
            </div>
          ) : null}
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      open={open}
      title={isUnknown ? '退出前请核对本机未同步状态' : '退出前请处理本机未同步项'}
      description={
        isUnknown
          ? offline
            ? '暂无法确认本机是否存在未同步草稿或待传原件，默认建议保留本机数据或先检查同步状态。当前处于离线状态，退出仅锁定并清理本机登录态，暂无法通知服务器确认撤销远端会话。'
            : '暂无法确认本机是否存在未同步草稿或待传原件，默认建议保留本机数据或先检查同步状态。'
          : offline
            ? `当前设备有 ${confirmedCount} 项未同步草稿或待传原件。当前处于离线状态，退出仅锁定并清理本机登录态，暂无法向服务器确认撤销远端会话。`
            : `当前设备有 ${confirmedCount} 项未同步草稿或待传原件，请选择本机数据的处理方式。`
      }
      dismissible={!busy}
      returnFocusTo={returnFocusTo}
      initialFocusRef={cancelBtnRef}
      onClose={handleClose}
      footer={
        <div className={styles.dialogFooter}>
          <button
            ref={cancelBtnRef}
            type="button"
            className={styles.secondaryBtn}
            disabled={busy}
            onClick={() => handleClose('cancel')}
          >
            取消
          </button>
        </div>
      }
    >
      <div className={styles.dialogContent}>
        <div className={styles.warningBox}>
          {isUnknown ? (
            <>
              暂无法确认本机是否存在未同步草稿或待传原件，默认建议保留本机数据或先检查同步状态。
              {offline
                ? ' 当前处于离线状态，如需先同步请待恢复网络连接后再执行；离线退出仅锁定本机登录态，无法通知服务器确认撤销远端会话（恢复联网后可在其他已登录设备撤销旧会话或重新登录）。'
                : ''}
            </>
          ) : (
            <>
              当前设备有 <strong>{confirmedCount}</strong> 项未同步草稿或待传原件。
              {offline
                ? ' 当前处于离线状态，如需先同步请待恢复网络连接后再执行同步；离线退出仅锁定本机登录态，无法通知服务器确认撤销远端会话（恢复联网后可在其他已登录设备撤销旧会话或重新登录）。您也可以立即保留本机未传项并退出，或确认清空后退出。'
                : ''}
            </>
          )}
        </div>

        {errorMessage ? (
          <div role="alert" className={styles.alertError}>
            {errorMessage}
          </div>
        ) : null}

        <div className={styles.splitList}>
          <div className={styles.splitOption}>
            <div className={styles.splitOptionText}>
              <p className={styles.splitOptionTitle}>方式一：先去同步</p>
              <p className={styles.splitOptionDesc}>
                {isUnknown
                  ? onGoToSync
                    ? '暂不退出当前账号，先前往同步入口核对本机是否存在未上传草稿或待传原件。'
                    : '当前视图未提供直达同步跳转；如需先核对本机同步状态，请先点击“取消”关闭本对话框，再手动前往同步入口检查。'
                  : onGoToSync
                    ? `暂不退出当前账号，先前往同步入口处理这 ${confirmedCount} 项未上传内容。`
                    : `当前视图未提供直达同步跳转；如需先同步这 ${confirmedCount} 项未上传内容，请先点击“取消”关闭本对话框，再手动前往同步入口处理。`}
              </p>
            </div>
            {onGoToSync ? (
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={busy}
                onClick={() => {
                  if (busy) return
                  setStep('choose')
                  onGoToSync()
                  onClose('action')
                }}
              >
                先去同步
              </button>
            ) : null}
          </div>

          <div className={styles.splitOption}>
            <div className={styles.splitOptionText}>
              <p className={styles.splitOptionTitle}>
                {isUnknown ? '方式二：保留本机数据并退出' : '方式二：保留本机未传项并退出'}
              </p>
              <p className={styles.splitOptionDesc}>
                {isUnknown
                  ? offline
                    ? '仅锁定本机登录态并退出当前账号（离线状态下暂无法确认远端服务器会话已撤销，恢复联网后可在其他已登录设备撤销旧会话）；本机任何尚未核实的草稿与待传原件将继续隔离在原账号下，对其他登录账号完全不可见。'
                    : '安全退出当前账号；本机任何尚未核实的草稿与待传原件将继续隔离在原账号下，对其他登录账号完全不可见，再次登录原账号后可继续核对与同步。'
                  : offline
                    ? `仅锁定本机登录态并安全退出当前账号（离线状态下暂无法确认远端服务器会话已撤销，恢复联网后可在其他已登录设备撤销旧会话）；这 ${confirmedCount} 项本机未同步数据将继续隔离在原账号下，对其他登录账号完全不可见，再次登录原账号后可继续同步。`
                    : `安全退出当前账号；这 ${confirmedCount} 项本机未同步数据将继续隔离在原账号下，对其他登录账号完全不可见，再次登录原账号后可继续同步。`}
              </p>
            </div>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={busy}
              onClick={() => {
                void onLogout('keep-local')
              }}
            >
              {busy
                ? offline
                  ? '正在锁定并退出…'
                  : '正在退出…'
                : isUnknown
                  ? '保留本机数据并退出'
                  : '保留本机未传项并退出'}
            </button>
          </div>

          <div className={`${styles.splitOption} ${styles.splitOptionDanger}`}>
            <div className={styles.splitOptionText}>
              <p className={styles.splitOptionTitle}>
                {isUnknown ? '方式三：清空本机数据并退出' : '方式三：清空本机未传项并退出'}
              </p>
              <p className={styles.splitOptionDesc}>
                {isUnknown
                  ? offline
                    ? '将永久删除本机可能存在的未核实本地草稿与待传原件并锁定本机登录态退出当前账号（离线状态下暂无法确认远端服务器会话已撤销），下一步需要您再次确认。'
                    : '将永久删除本机可能存在的未核实本地草稿与待传原件并退出当前账号，下一步需要您再次确认。'
                  : offline
                    ? `将永久删除这 ${confirmedCount} 项本机未同步内容并锁定本机登录态退出当前账号（离线状态下暂无法确认远端服务器会话已撤销），下一步需要您再次确认。`
                    : `将永久删除这 ${confirmedCount} 项本机未同步内容并退出当前账号，下一步需要您再次确认。`}
              </p>
            </div>
            <button
              type="button"
              className={styles.dangerOutlineBtn}
              disabled={busy}
              onClick={() => setStep('confirm-clear')}
            >
              {isUnknown ? '清空本机数据并退出' : '清空本机未传项并退出'}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
