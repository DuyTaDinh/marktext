import { TRANSLATE_PRIORITY_ORDER, type TranslatePriority } from '@shared/types/translate'
import { cancelledError } from './engine'

interface QueuedTask {
  requestId: string
  controller: AbortController
  /** Runs the task and settles the caller's promise; never rejects. */
  execute: (signal: AbortSignal) => Promise<void>
  /** Rejects the caller's promise with `cancelled`; a no-op once settled. */
  reject: () => void
}

/**
 * Runs engine calls with bounded concurrency. The next task to start is the
 * oldest one of the highest pending priority (`TRANSLATE_PRIORITY_ORDER`), so
 * new selection work overtakes queued follow-mode work but never interrupts a
 * call already running.
 */
export class TranslateQueue {
  private readonly pending = new Map<TranslatePriority, QueuedTask[]>(
    TRANSLATE_PRIORITY_ORDER.map((priority) => [priority, []])
  )

  private readonly running = new Set<QueuedTask>()

  /**
   * @param concurrency Read before every start, so a changed preference applies
   *   to the next task; values below 1 (or NaN) count as 1.
   */
  constructor(private readonly concurrency: () => number) {}

  /**
   * Queues `task` and resolves or rejects with its outcome. `task` receives a
   * signal that aborts when `cancel(requestId)` runs while it is in flight.
   */
  run<T>(requestId: string, priority: TranslatePriority, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queueFor(priority).push({
        requestId,
        controller: new AbortController(),
        execute: async(signal) => {
          try {
            resolve(await task(signal))
          } catch (error) {
            reject(error)
          }
        },
        reject: () => reject(cancelledError())
      })
      this.startAvailable()
    })
  }

  /**
   * Drops the request's queued tasks and aborts its running ones; all their
   * promises reject with `cancelled` at once. An aborted task keeps its slot
   * until it actually settles, so the server never sees more than the limit.
   */
  cancel(requestId: string): void {
    for (const [priority, tasks] of this.pending) {
      const dropped = tasks.filter((task) => task.requestId === requestId)
      this.pending.set(priority, tasks.filter((task) => task.requestId !== requestId))
      for (const task of dropped) task.reject()
    }
    for (const task of this.running) {
      if (task.requestId !== requestId) continue
      task.controller.abort()
      task.reject()
    }
  }

  get pendingCount(): number {
    let count = 0
    for (const tasks of this.pending.values()) count += tasks.length
    return count
  }

  get runningCount(): number {
    return this.running.size
  }

  private queueFor(priority: TranslatePriority): QueuedTask[] {
    const tasks = this.pending.get(priority)
    if (!tasks) throw new Error(`Unknown translate priority: ${priority}`)
    return tasks
  }

  private takeNext(): QueuedTask | undefined {
    for (const priority of TRANSLATE_PRIORITY_ORDER) {
      const tasks = this.queueFor(priority)
      if (tasks.length > 0) return tasks.shift()
    }
    return undefined
  }

  private startAvailable(): void {
    const requested = Math.floor(this.concurrency())
    const limit = requested > 1 ? requested : 1
    while (this.running.size < limit) {
      const task = this.takeNext()
      if (!task) return
      this.running.add(task)
      void task.execute(task.controller.signal).finally(() => {
        this.running.delete(task)
        this.startAvailable()
      })
    }
  }
}
