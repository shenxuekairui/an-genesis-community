// Original-byte responses can have only an HTTP status. Never display their
// body or distinguish a hidden resource from a missing one on a 404.
export function sourceReadError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 401 || code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' ||
      error instanceof Error && error.message === 'STALE_SESSION') return 'locked'
  if (status === 404) return 'missing'
  if (status === 403 || code === 'FORBIDDEN') return 'denied'
  return 'failed'
}

export type SourceReadError = ReturnType<typeof sourceReadError>

export function originalProblem(reason: 'missing' | 'denied') {
  return reason === 'missing' ? '原件不存在或无权访问，请刷新来源库后核对。'
    : '当前账号无权读取这份原件，请核对账号和访问权限。'
}
