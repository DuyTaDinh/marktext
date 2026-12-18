import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** Only a server on this computer can be started for the user. */
export const isLocalServer = (root: string): boolean => {
  try {
    return LOCAL_HOSTS.has(new URL(root).hostname)
  } catch {
    return false
  }
}

const installCandidates = (): string[] => {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    return [
      path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
      path.join(programFiles, 'Ollama', 'ollama.exe')
    ]
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Ollama.app/Contents/Resources/ollama',
      '/opt/homebrew/bin/ollama',
      '/usr/local/bin/ollama'
    ]
  }
  return ['/usr/local/bin/ollama', '/usr/bin/ollama']
}

/** Path of the installed `ollama` binary, or null when Ollama is not installed. */
export const findOllamaExecutable = (): string | null => {
  const binary = process.platform === 'win32' ? 'ollama.exe' : 'ollama'
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const candidates = [...installCandidates(), ...pathDirs.map((dir) => path.join(dir, binary))]
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  }) ?? null
}

const WINDOWS_ENV_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment'
]
const REG_VALUE_LINE = /^\s+(OLLAMA_\w+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i

const queryRegistry = (key: string): Promise<string> => new Promise((resolve) => {
  execFile('reg', ['query', key], { windowsHide: true, timeout: 3000 }, (_error, stdout) => resolve(stdout ?? ''))
})

/**
 * `OLLAMA_*` variables as Windows stores them now. MarkText's own environment
 * is a snapshot from when its parent started, so settings such as
 * OLLAMA_MODELS changed later would otherwise point the server at an empty
 * model folder. User values override machine values, as Windows does.
 */
export const parseOllamaRegistryEnv = (outputs: string[]): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const output of outputs) {
    for (const line of output.split(/\r?\n/)) {
      const match = REG_VALUE_LINE.exec(line)
      if (match) env[match[1].toUpperCase()] = match[2].trim()
    }
  }
  return env
}

const currentOllamaEnv = async(): Promise<Record<string, string>> => {
  if (process.platform !== 'win32') return {}
  const outputs = await Promise.all(WINDOWS_ENV_KEYS.map(queryRegistry))
  return parseOllamaRegistryEnv(outputs)
}

/**
 * `cmd.exe` arguments that start `ollama serve` inside cmd's hidden console.
 *
 * Windows only. A detached Node child gets no console, so Ollama's runner
 * processes (GPU probing, every model load) would each open a visible console
 * window. cmd started with windowsHide owns a hidden console; `start /b` runs
 * the server in it and returns, and the runners inherit it. The server still
 * outlives MarkText: libuv's job object lets grandchildren break away silently.
 */
export const hiddenServeArgs = (executable: string): string[] => ['/d', '/s', '/c', `"start "" /b "${executable}" serve"`]

/**
 * Starts `ollama serve` so it keeps serving other apps after MarkText quits.
 * Resolves false when Ollama is not installed or could not be started.
 */
export const spawnOllamaServe = async(): Promise<boolean> => {
  const executable = findOllamaExecutable()
  if (!executable) return false
  const env = { ...process.env, ...(await currentOllamaEnv()) }
  return new Promise<boolean>((resolve) => {
    const child = process.platform === 'win32'
      ? spawn('cmd.exe', hiddenServeArgs(executable), {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        env
      })
      : spawn(executable, ['serve'], { detached: true, stdio: 'ignore', env })
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}
