// A native rejection can arrive after its dialog, query or pane is gone.
// Bind each call to the notebook lifetime that actually dispatched it.
type Owner = { signal: AbortSignal, revoke: () => void }
const owners = new Map<string, Set<Owner>>()

export function watchDeliveryGrant(generation: string, signal: AbortSignal, revoke: () => void) {
  if (signal.aborted) return
  const active = owners.get(generation) ?? new Set<Owner>()
  const owner = { signal, revoke }
  active.add(owner)
  owners.set(generation, active)
  signal.addEventListener('abort', () => {
    active.delete(owner)
    if (!active.size) owners.delete(generation)
  }, { once: true })
}

export function grantDenied(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const message = error instanceof Error ? error.message : error
  return [code, message].some(value => value === 'SESSION_EXPIRED' || value === 'STALE_SESSION' ||
    value === 'POLICY_CHANGED')
}

export async function deliveryCall<T>(generation: string, invoke: () => Promise<T>): Promise<T> {
  const bound = Array.from(owners.get(generation) ?? [])
  try {
    return await invoke()
  } catch (error) {
    if (grantDenied(error)) {
      for (const owner of bound) if (!owner.signal.aborted) owner.revoke()
    }
    throw error
  }
}
