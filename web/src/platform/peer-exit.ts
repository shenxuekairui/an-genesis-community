// Same-origin tabs advertise only an opaque ID. No draft data is broadcast.
// A suspended or unresponsive tab must not be treated as an empty editor.
export function guardPeerExit(generation: string, safe: () => boolean, signal: AbortSignal) {
  if (signal.aborted) return async (_exclusive = false) => false
  const prefix = 'an-genesis:editor:' + generation + ':'
  const id = prefix + crypto.randomUUID()
  const channel = new BroadcastChannel(prefix)
  let release!: () => void
  const closed = new Promise<void>(resolve => { release = resolve })
  const held = navigator.locks.request(id, () => closed)
  void held.catch(() => {})
  signal.addEventListener('abort', () => { release(); channel.close() }, { once: true })
  channel.onmessage = ({ data }) => {
    if (typeof data?.check === 'string') {
      channel.postMessage({ answer: data.check, id, ready: safe() })
    }
  }
  return async (exclusive = false) => {
    if (signal.aborted) return false
    const check = crypto.randomUUID()
    return new Promise<boolean>(resolve => {
      const peers = new Set<string>()
      let timer: number | undefined
      const cancel = () => done(false)
      function done(ok: boolean) {
        window.clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        channel.removeEventListener('message', answer)
        resolve(ok && !signal.aborted)
      }
      function answer({ data }: MessageEvent) {
        if (data?.answer !== check || !peers.delete(data.id)) return
        if (data.ready !== true) done(false)
        else if (!peers.size) done(true)
      }
      signal.addEventListener('abort', cancel, { once: true })
      void navigator.locks.query().then(locks => {
        if (signal.aborted) return
        for (const { name } of locks.held ?? []) {
          if (name?.startsWith(prefix) && name !== id) peers.add(name)
        }
        if (!peers.size) return done(true)
        if (exclusive) return done(false)
        timer = window.setTimeout(cancel, 2000)
        channel.addEventListener('message', answer)
        channel.postMessage({ check })
      }).catch(cancel)
    })
  }
}
