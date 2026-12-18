// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { TranslateQueue } from 'main_renderer/ipc/translate/queue'

interface Gate {
  task: (signal: AbortSignal) => Promise<string>
  release: () => void
  signal: () => AbortSignal | undefined
}

/** A task that starts when the queue runs it and finishes when released (or rejects when aborted). */
const gate = (name: string, started: string[]): Gate => {
  let release = (): void => {}
  let seen: AbortSignal | undefined
  return {
    task: (signal) => new Promise<string>((resolve, reject) => {
      seen = signal
      started.push(name)
      release = () => resolve(name)
      signal.addEventListener('abort', () => reject(new Error('aborted')))
    }),
    release: () => release(),
    signal: () => seen
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('translate queue', () => {
  it('starts the highest priority first, then FIFO, within the concurrency limit', async() => {
    const started: string[] = []
    const queue = new TranslateQueue(() => 1)
    const first = gate('first', started)
    const prefetch = gate('prefetch', started)
    const visible1 = gate('visible-1', started)
    const visible2 = gate('visible-2', started)
    const selection = gate('selection', started)
    const results = [
      queue.run('a', 'background', first.task),
      queue.run('b', 'prefetch', prefetch.task),
      queue.run('c', 'visible', visible1.task),
      queue.run('d', 'visible', visible2.task),
      queue.run('e', 'selection', selection.task)
    ]
    await flush()
    expect(started).toEqual(['first'])
    expect(queue.pendingCount).toBe(4)

    for (const running of [first, selection, visible1, visible2, prefetch]) {
      running.release()
      await flush()
    }
    expect(started).toEqual(['first', 'selection', 'visible-1', 'visible-2', 'prefetch'])
    expect(await Promise.all(results)).toEqual(['first', 'prefetch', 'visible-1', 'visible-2', 'selection'])
  })

  it('runs up to the concurrency limit and reads it before each start', async() => {
    const started: string[] = []
    let limit = 2
    const queue = new TranslateQueue(() => limit)
    const gates = ['1', '2', '3', '4', '5'].map((name) => gate(name, started))
    const results = gates.map((g) => queue.run('r', 'visible', g.task))
    await flush()
    expect(started).toEqual(['1', '2'])
    expect(queue.runningCount).toBe(2)

    limit = 3
    gates[0].release()
    await flush()
    expect(started).toEqual(['1', '2', '3', '4'])
    expect(queue.runningCount).toBe(3)
    queue.cancel('r')
    await Promise.allSettled(results)
  })

  it('treats a nonsensical limit as 1', async() => {
    const started: string[] = []
    const queue = new TranslateQueue(() => Number.NaN)
    const results = [queue.run('r', 'visible', gate('1', started).task), queue.run('r', 'visible', gate('2', started).task)]
    await flush()
    expect(started).toEqual(['1'])
    queue.cancel('r')
    await Promise.allSettled(results)
  })

  it('drops queued tasks of a cancelled request without starting them', async() => {
    const started: string[] = []
    const queue = new TranslateQueue(() => 1)
    const blocker = gate('blocker', started)
    const blocked = queue.run('other', 'selection', blocker.task)
    const dropped = queue.run('target', 'visible', gate('dropped', started).task)
    const kept = gate('kept', started)
    const keptResult = queue.run('other', 'visible', kept.task)

    queue.cancel('target')
    await expect(dropped).rejects.toMatchObject({ code: 'cancelled' })
    blocker.release()
    await flush()
    kept.release()
    await expect(blocked).resolves.toBe('blocker')
    await expect(keptResult).resolves.toBe('kept')
    expect(started).toEqual(['blocker', 'kept'])
  })

  it('aborts in-flight tasks and frees their slot once they settle', async() => {
    const started: string[] = []
    const queue = new TranslateQueue(() => 1)
    const inFlight = gate('in-flight', started)
    const running = queue.run('target', 'selection', inFlight.task)
    const next = gate('next', started)
    const waiting = queue.run('other', 'background', next.task)
    await flush()

    queue.cancel('target')
    expect(inFlight.signal()?.aborted).toBe(true)
    await expect(running).rejects.toMatchObject({ code: 'cancelled' })
    await flush()
    expect(started).toEqual(['in-flight', 'next'])
    next.release()
    await expect(waiting).resolves.toBe('next')
  })

  it('passes task failures through', async() => {
    const queue = new TranslateQueue(() => 2)
    await expect(queue.run('r', 'visible', async() => { throw new Error('boom') })).rejects.toThrow('boom')
    await expect(queue.run('r', 'visible', () => { throw new Error('sync boom') })).rejects.toThrow('sync boom')
    expect(queue.runningCount).toBe(0)
  })
})
