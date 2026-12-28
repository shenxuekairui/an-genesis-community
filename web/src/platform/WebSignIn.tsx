import { useId, useRef, useState, type FormEvent } from 'react'
import { BrandMarkIcon } from '../ui/index.ts'
import { mapAccountError, validateLogin, validatePassword, validateToken } from '../views/account/account-validation.ts'
import styles from './web-sign-in.module.css'

type WebSignInProps = {
  onLogin: (login: string, password: string, token?: string) => Promise<void>
  onReset?: (token: string, password: string) => Promise<void>
  busy: boolean
  notice?: string | undefined
}

type Problem = { field?: 'login' | 'password' | 'token', message: string }

export function WebSignIn({ onLogin, onReset, busy, notice }: WebSignInProps) {
  const id = useId()
  const invitation = useRef<HTMLInputElement>(null)
  const account = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)
  const [mode, setMode] = useState<'login' | 'claim' | 'reset'>('login')
  const [resetDone, setResetDone] = useState(false)
  const claiming = mode === 'claim'
  const resetting = mode === 'reset'
  const [problem, setProblem] = useState<Problem>()
  const disabled = busy || pending

  function switchMode(next: typeof mode) {
    if (busy || inFlight.current) return
    if (secret.current) secret.current.value = ''
    if (invitation.current) invitation.current.value = ''
    setProblem(undefined)
    setResetDone(false)
    setMode(next)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || inFlight.current || (!account.current && !resetting) || !secret.current) return

    // Neither secret belongs in state, storage or a URL.
    const token = invitation.current?.value ?? ''
    const login = account.current?.value ?? ''
    const password = secret.current.value
    secret.current.value = ''
    if (invitation.current) invitation.current.value = ''
    if (claiming || resetting) {
      const tokenCheck = validateToken(token, resetting ? '重置码' : '邀请码')
      if (!tokenCheck.valid) {
        setProblem({ field: 'token', message: tokenCheck.message })
        invitation.current?.focus()
        return
      }
    }
    const nameCheck = validateLogin(login)
    if (!resetting && !nameCheck.valid) {
      setProblem({ field: 'login', message: nameCheck.message })
      account.current?.focus()
      return
    }
    const passwordCheck = validatePassword(password, '密码')
    if (!passwordCheck.valid) {
      setProblem({ field: 'password', message: passwordCheck.message })
      secret.current.focus()
      return
    }

    inFlight.current = true
    setPending(true)
    setProblem(undefined)
    try {
      if (resetting && onReset) {
        await onReset(token, password)
        setMode('login')
        setResetDone(true)
      } else if (claiming) await onLogin(login, password, token)
      else await onLogin(login, password)
    } catch (error) {
      setProblem({ message: mapAccountError(error, resetting ? 'reset' : claiming ? 'claim' : 'login') })
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  return <main className={styles.page}>
    <header className={styles.brand}>
      <BrandMarkIcon size={56} />
      <h1>溯光·格物</h1>
      <span lang="en">AN GENESIS</span>
    </header>
    <form className={styles.panel} aria-labelledby={id + '-title'} method="post" noValidate
      onSubmit={submit} onInput={() => setProblem(undefined)}>
      <h2 id={id + '-title'}>{resetting ? '重置登录口令' : claiming ? '创建个人账号' : '登录实验手记'}</h2>
      {notice && <p className={styles.notice} role="status">{notice}</p>}
      {resetDone && <p className={styles.notice} role="status">口令已重置，原会话已失效。请使用新口令登录。</p>}
      {(claiming || resetting) && <>
        <p className={styles.hint}>{resetting ? '请输入部署者提供的一次性重置码和至少 12 个字符的新口令。' : '请粘贴一次性邀请码，设置账号和至少 12 个字符的密码。'}</p>
        <label htmlFor={id + '-token'}>{resetting ? '重置码' : '邀请码'}</label>
        <input ref={invitation} id={id + '-token'} type="password" required autoFocus
          autoComplete="off" enterKeyHint="next" disabled={disabled}
          aria-invalid={problem?.field === 'token'}
          aria-describedby={problem?.field === 'token' ? id + '-error' : undefined} />
      </>}
      {!resetting && <><label htmlFor={id + '-account'}>账号</label>
      <input ref={account} id={id + '-account'} name="username" type="text" required
        autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        enterKeyHint="next" disabled={disabled}
        aria-invalid={problem?.field === 'login'}
        aria-describedby={problem?.field === 'login' ? id + '-error' : undefined} />
      </>}
      <label htmlFor={id + '-password'}>{resetting ? '新口令' : '密码'}</label>
      <input ref={secret} id={id + '-password'} name="password" type="password" required
        autoComplete={claiming || resetting ? 'new-password' : 'current-password'} enterKeyHint="go" disabled={disabled}
        aria-invalid={problem?.field === 'password'}
        aria-describedby={problem?.field === 'password' ? id + '-error' : undefined} />
      {problem && <p className={styles.error} id={id + '-error'} role="alert">{problem.message}</p>}
      <button type="submit" disabled={disabled} aria-busy={disabled}>
        {resetting ? '确认重置口令' : claiming ? '领取邀请并登录' : '登录'}
      </button>
      <button className={styles.switchMode} type="button" disabled={disabled} onClick={() => switchMode(mode === 'login' ? 'claim' : 'login')}>
        {mode !== 'login' ? '返回登录' : '领取邀请'}
      </button>
      {onReset && mode === 'login' && <button className={styles.switchMode} type="button"
        disabled={disabled} onClick={() => switchMode('reset')}>使用重置码</button>}
      <p className={styles.hint} role="status">
        {pending ? '正在确认身份…' : claiming
          ? '若领取后连接中断，请先尝试用新账号登录。'
          : '如有未上传的本机草稿，请使用原账号登录。'}
      </p>
    </form>
  </main>
}
