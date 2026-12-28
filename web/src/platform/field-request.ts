import { useLayoutEffect, useRef, useState } from 'react'

// Suspense disconnects layout effects without discarding local state. Release only the transport,
// never the immutable pending operation. A retry uses a fresh controller and the same command.
export function useFieldRequest(enabled = true) {
  const active = useRef<AbortController | null>(null)
  const [sending, setSending] = useState(false)
  useLayoutEffect(() => {
    setSending(false)
    return () => {
      const previous = active.current
      active.current = null
      previous?.abort()
    }
  }, [enabled])
  return { active, sending, setSending }
}
