import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const modulePath = '/src/local/tab-fence.ts'
const draft = '合成草稿-' + randomUUID()
const owner = { instanceId: 'local', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }

async function openTab(page: Page, name: string, generation: string) {
  await page.goto('/')
  return page.evaluateHandle(async ({ modulePath, name, owner, draft }) => {
    const { createTabFence } = await import(modulePath) as typeof import('../../../web/src/local/tab-fence.ts')
    const channel = new BroadcastChannel(name)
    const view = document.createElement('output')
    view.textContent = draft
    document.body.append(view)
    let locks = 0
    const fence = createTabFence(owner, channel, () => {
      locks++
      view.textContent = ''
    })
    const snapshot = () => ({
      owns: fence.owns(owner), aborted: fence.signal.aborted, text: view.textContent, locks,
    })

    // The sender posts a marker on the same channel after lock(), so even the
    // negative case waits for delivery without relying on a timer.
    const messages: unknown[] = []
    const delivered = new Promise<void>(resolve => {
      channel.addEventListener('message', event => {
        if (event.data === 'test-end') resolve()
        else messages.push(event.data)
      })
    })
    let release!: (text: string) => void
    const pending = new Promise<string>(resolve => { release = resolve }).then(text => {
      if (fence.owns(owner)) view.textContent = text
    })
    return {
      snapshot,
      lock() {
        fence.lock()
        channel.postMessage('test-end')
        return snapshot()
      },
      async receive() {
        await delivered
        return { messages, state: snapshot() }
      },
      async finish() {
        release('迟到回执')
        await pending
        return snapshot()
      },
      close() {
        fence.close()
        channel.close()
        view.remove()
      },
    }
  }, { modulePath, name, owner: { ...owner, generation }, draft })
}

for (const sameGeneration of [true, false]) {
  const title = sameGeneration ? 'locks its peer and discards late replies' : 'cannot lock a newer login of the same account'
  test('a tab broadcasting a lock ' + title, async ({ page, context }) => {
    const name = 'synthetic-' + randomUUID()
    const sender = await openTab(page, name, owner.generation)
    const peer = await openTab(await context.newPage(), name, sameGeneration ? owner.generation : randomUUID())
    const active = { owns: true, aborted: false, text: draft, locks: 0 }
    const locked = { owns: false, aborted: true, text: '', locks: 1 }
    try {
      expect(await sender.evaluate(tab => tab.snapshot())).toEqual(active)
      expect(await peer.evaluate(tab => tab.snapshot())).toEqual(active)
      expect(await sender.evaluate(tab => tab.lock())).toEqual(locked)
      const { messages, state } = await peer.evaluate(tab => tab.receive())
      expect(messages.length).toBeGreaterThan(0)
      for (const value of [owner.userId, owner.spaceId, draft]) {
        expect(JSON.stringify(messages)).not.toContain(value)
      }
      expect(state).toEqual(sameGeneration ? locked : active)
      expect(await sender.evaluate(tab => tab.finish())).toEqual(locked)
      expect(await peer.evaluate(tab => tab.finish())).toEqual(
        sameGeneration ? locked : { ...active, text: '迟到回执' },
      )
    } finally {
      await Promise.all([sender.evaluate(tab => tab.close()), peer.evaluate(tab => tab.close())])
    }
  })
}
