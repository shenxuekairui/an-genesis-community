/// <reference lib="webworker" />
import { openDB, type DBSchema } from 'idb'
import { stageShell, readShell } from './shell-cache.ts'
import { shellPolicy } from './shell-policy.ts'

declare const SHELL_PINS: Parameters<typeof shellPolicy>[2]
declare const SHELL_BUILD: string

const worker = globalThis as unknown as ServiceWorkerGlobalScope
const policy = shellPolicy('web', worker.location.origin, SHELL_PINS)
type Candidate = Awaited<ReturnType<typeof stageShell>>
interface Catalog extends DBSchema {
  builds: { key: string, value: Candidate }
}

// Only a complete, verified candidate can publish its pointer. A waiting
// worker cannot switch the shell underneath an older controlled page.
async function catalog() {
  const db = await openDB<Catalog>('an-genesis-shell', 1, {
    upgrade(store) { store.createObjectStore('builds') },
    blocking() { db.close() },
  })
  return db
}

async function install() {
  const db = await catalog()
  try {
    const candidate = await stageShell(policy, caches, request => fetch(request))
    try {
      // Reinstalling identical bytes (e.g. after unregister) also needs
      // to retire its former cache, but only after the commit succeeds.
      const tx = db.transaction('builds', 'readwrite')
      try {
        const old = await tx.store.get(SHELL_BUILD)
        if (old) await tx.store.put(old, 'retired-' + candidate.name)
        await tx.store.put(candidate, SHELL_BUILD)
        await tx.done
      } catch (error) {
        try { tx.abort() } catch { /* already rolled back */ }
        await tx.done.catch(() => {})
        throw error
      }
    } catch (error) {
      await caches.delete(candidate.name)
      throw error
    }
  } finally { db.close() }
}

async function current() {
  const db = await catalog()
  try { return await db.get('builds', SHELL_BUILD) }
  finally { db.close() }
}

async function activate() {
  const db = await catalog()
  try {
    const tx = db.transaction('builds', 'readwrite')
    const selected = await tx.store.get(SHELL_BUILD)
    if (!selected || selected.manifest !== policy.manifest) throw new Error('INCOMPLETE_SHELL')
    const retired: string[] = []
    for (const key of await tx.store.getAllKeys()) {
      if (key === SHELL_BUILD) continue
      const candidate = await tx.store.get(key)
      if (candidate && candidate.name !== selected.name && /^eln-web-shell-[a-f0-9-]{36}$/.test(candidate.name)) {
        retired.push(candidate.name)
      }
      await tx.store.delete(key)
    }
    await tx.done
    await Promise.allSettled(retired.map(name => caches.delete(name)))
  } finally { db.close() }
}

async function serve(request: Request, url: string): Promise<Response> {
  try {
    const selected = await current()
    if (selected) {
      const cached = await readShell(policy, caches, selected, request)
      if (cached) return cached
    }
  } catch { /* A missing or damaged cache can only fall back to pinned network bytes. */ }
  const fresh = policy.installationRequests().find(item => item.url === url)!
  return policy.verify(url, await fetch(fresh))
}

worker.addEventListener('install', event => event.waitUntil(install()))
worker.addEventListener('activate', event => event.waitUntil(activate()))
worker.addEventListener('fetch', event => {
  const url = policy.key(event.request)
  if (url) event.respondWith(serve(event.request, url))
})
