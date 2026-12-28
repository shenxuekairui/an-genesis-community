import { act } from '@testing-library/react'

// A root can be visible before useEffect installs the fixture's state listener.
// Keep both the mount and the effect in the same act before dispatching updates.
export async function mountReady<T>(mount: () => T): Promise<T> {
  let handle!: T
  await act(async () => { handle = mount() })
  return handle
}
