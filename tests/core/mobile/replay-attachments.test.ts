import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { expect, test } from 'vitest'
import { replayProbe } from './replay-attachments.ts'

// Standalone messages on unconnected sockets. Reuse the same synthetic key per path.
function message(path: string, length?: number) {
  const req = new IncomingMessage(new Socket())
  req.method = length === undefined ? 'POST' : 'PUT'
  req.url = '/api/v1' + path
  req.headers['idempotency-key'] = 'write' + path
  if (length !== undefined) req.headers['content-length'] = String(length)
  return req
}

function interruptedRound() {
  const probe = replayProbe()
  const second = () => message('/sources/sample/files/b', 57)
  probe.observe(message('/sources'))
  probe.observe(message('/sources/sample/files/a', 54))
  const firstAttempt = second()
  const retry = second()
  const finish = () => {
    probe.observe(message('/records'))
    return probe.finish('sample', [{ fileId: 'a' }, { fileId: 'b' }], 'midPut', 57)
  }
  return { ...probe, firstAttempt, retry, finish }
}

test('the interrupted PUT counts buffered and subsequent bytes once, independently of the full retry', () => {
  const { observe, firstAttempt, retry, finish } = interruptedRound()
  firstAttempt.push(Buffer.from('甲'))
  observe(firstAttempt)
  expect(firstAttempt.push(Buffer.alloc(5))).toBe(true)
  expect(firstAttempt.read(8)).toEqual(Buffer.concat([Buffer.from('甲'), Buffer.alloc(5)]))
  firstAttempt.emit('aborted')
  observe(retry)
  retry.push(Buffer.alloc(57))
  retry.push(null)
  expect(finish()).toBe(8)
})

test.each([0, 57])('an aborted request with %i of 57 bytes is not a partial PUT', received => {
  const { observe, firstAttempt, retry, finish } = interruptedRound()
  observe(firstAttempt)
  if (received) firstAttempt.push(Buffer.alloc(received))
  firstAttempt.emit('aborted')
  observe(retry)
  retry.push(Buffer.alloc(57))
  expect(finish).toThrow('server did not observe a partial PUT body')
})

test('an interruption of the retry cannot stand in for the initial attempt', () => {
  const { observe, firstAttempt, retry, finish } = interruptedRound()
  observe(firstAttempt)
  observe(retry)
  retry.push(Buffer.alloc(3))
  retry.emit('aborted')
  expect(finish).toThrow('only the initial PUT may be interrupted')
})

test('two interrupted attempts cannot be combined into one partial PUT', () => {
  const { observe, firstAttempt, retry, finish } = interruptedRound()
  for (const req of [firstAttempt, retry]) {
    observe(req)
    req.push(Buffer.alloc(4))
    req.emit('aborted')
  }
  expect(finish).toThrow()
})

test('a late probe cannot attest a body already partially consumed by the application', () => {
  const { observe, firstAttempt, retry, finish } = interruptedRound()
  firstAttempt.push(Buffer.alloc(57))
  firstAttempt.read(5)
  observe(firstAttempt)
  firstAttempt.emit('aborted')
  observe(retry)
  expect(finish).toThrow('server did not observe a partial PUT body')
})

test('the probe leaves the stream paused and preserves the parser backpressure signal', () => {
  const req = message('/sources/sample/files/b', 57)
  const before = req.readableFlowing
  replayProbe().observe(req)
  const chunk = Buffer.alloc(req.readableHighWaterMark + 1)
  expect(req.push(chunk)).toBe(false)
  expect(req.readableFlowing).toBe(before)
  expect(req.listenerCount('data')).toBe(0)
  expect(req.listenerCount('readable')).toBe(0)
  expect(req.readableLength).toBe(chunk.length)
  expect(req.read().equals(chunk)).toBe(true)
})
