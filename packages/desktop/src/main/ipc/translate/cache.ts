import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import writeFileAtomic from 'write-file-atomic'
import type { TranslateEngine } from '@shared/types/translate'

export interface TranslationCacheKeyParts {
  engine: TranslateEngine
  /** Ignored for engines other than `local`, whose output depends on it. */
  model: string
  source: string
  target: string
  text: string
}

export const translationCacheKey = ({ engine, model, source, target, text }: TranslationCacheKeyParts): string =>
  createHash('sha256')
    .update([engine, engine === 'local' ? model : '', source, target, text].join('\u0000'))
    .digest('hex')

export interface TranslationCacheOptions {
  /** Read on first load and on every write, so it may depend on paths set after construction. */
  filePath: () => string
  /** Entries kept in the recently used tier. */
  memoryLimit?: number
  /** Entries kept in total, and so in the file; never below `memoryLimit`. */
  fileLimit?: number
  writeDelayMs?: number
  warn?: (message: string, error?: unknown) => void
}

const FILE_VERSION = 1

const isEntry = (value: unknown): value is [string, string] =>
  Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string'

/** Entries from least to most recently used; throws when the file is not a cache file. */
const parseCacheFile = (raw: string): Array<[string, string]> => {
  const json: unknown = JSON.parse(raw)
  const entries = (json as { entries?: unknown } | null)?.entries
  if ((json as { version?: unknown } | null)?.version !== FILE_VERSION || !Array.isArray(entries)) {
    throw new Error('Not a translation cache file')
  }
  return entries.filter(isEntry)
}

/**
 * Translations keyed by `translationCacheKey`, kept across restarts in one
 * JSON file. The most recently used `memoryLimit` entries form the LRU tier;
 * entries it pushes out stay available (and in the file) until the total
 * passes `fileLimit`, when the least recently used are dropped. Writes are
 * debounced; call `flushSync()` before the process exits.
 *
 * Call `ready()` (once is enough) before the first `get`.
 */
export class TranslationCache {
  /** Least recently used first. */
  private readonly recent = new Map<string, string>()
  /** Entries pushed out of `recent`, least recently used first. */
  private readonly older = new Map<string, string>()
  private loading: Promise<void> | null = null
  private writeTimer: ReturnType<typeof setTimeout> | null = null
  private dirty = false
  private readonly memoryLimit: number
  private readonly fileLimit: number
  private readonly writeDelayMs: number
  private readonly warn: (message: string, error?: unknown) => void

  constructor(private readonly options: TranslationCacheOptions) {
    this.memoryLimit = options.memoryLimit ?? 5000
    this.fileLimit = Math.max(options.fileLimit ?? 20_000, this.memoryLimit)
    this.writeDelayMs = options.writeDelayMs ?? 2000
    this.warn = options.warn ?? ((message, error) => console.warn(message, error))
  }

  /** Loads the file on the first call; a missing or corrupt file leaves the cache empty. */
  ready(): Promise<void> {
    if (!this.loading) this.loading = this.load()
    return this.loading
  }

  get(key: string): string | undefined {
    const value = this.recent.get(key) ?? this.older.get(key)
    if (value !== undefined) this.use(key, value)
    return value
  }

  /** Empty translations are not stored: an empty answer is never a valid cached result. */
  set(key: string, value: string): void {
    if (!value) return
    this.use(key, value)
    this.scheduleWrite()
  }

  /** Writes pending changes synchronously; for app quit. */
  flushSync(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer)
    this.writeTimer = null
    if (!this.dirty) return
    this.dirty = false
    try {
      writeFileAtomic.sync(this.options.filePath(), this.serialize())
    } catch (error) {
      this.warn('Cannot write the translation cache', error)
    }
  }

  get size(): number {
    return this.recent.size + this.older.size
  }

  private async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.options.filePath(), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warn('Cannot read the translation cache', error)
      return
    }
    let stored: Array<[string, string]>
    try {
      stored = parseCacheFile(raw)
    } catch (error) {
      this.warn('Translation cache file is corrupt; starting empty', error)
      return
    }
    // Entries added while the file was loading are newer than anything in it.
    const added = [...this.older, ...this.recent]
    this.older.clear()
    this.recent.clear()
    for (const [key, value] of [...stored, ...added]) this.use(key, value)
  }

  /** Makes the entry the most recently used and applies both limits. */
  private use(key: string, value: string): void {
    this.older.delete(key)
    this.recent.delete(key)
    this.recent.set(key, value)
    for (const [oldKey, oldValue] of this.recent) {
      if (this.recent.size <= this.memoryLimit) break
      this.recent.delete(oldKey)
      this.older.set(oldKey, oldValue)
    }
    for (const oldKey of this.older.keys()) {
      if (this.size <= this.fileLimit) break
      this.older.delete(oldKey)
    }
  }

  private scheduleWrite(): void {
    this.dirty = true
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      void this.write()
    }, this.writeDelayMs)
  }

  private async write(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    try {
      await writeFileAtomic(this.options.filePath(), this.serialize())
    } catch (error) {
      this.warn('Cannot write the translation cache', error)
    }
  }

  private serialize(): string {
    return JSON.stringify({ version: FILE_VERSION, entries: [...this.older, ...this.recent] })
  }
}
