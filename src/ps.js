/**
 * Run a PowerShell script without elevation.
 *
 * The script travels as -EncodedCommand (UTF-16LE base64) so quotes, newlines and
 * non-ASCII text never reach the command line. `-NonInteractive` matters: without it a
 * script that unexpectedly asks for credentials opens a GUI dialog and hangs forever.
 *
 * @param {string} powershellPath absolute path to powershell.exe or pwsh.exe
 * @param {string} script         PowerShell source
 * @param {{ timeoutMs?: number }} [options]
 * @returns {{ stdout: string, stderr: string, code: number|null, timedOut: boolean, spawnError?: string }}
 */
import { spawnSync } from 'node:child_process'

const MAX_BUFFER = 32 * 1024 * 1024

export function runPowerShell(powershellPath, script, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30000
  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  const result = spawnSync(
    powershellPath,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
    },
  )

  const timedOut = result.error?.code === 'ETIMEDOUT'
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    code: result.status ?? null,
    timedOut,
    spawnError: result.error && !timedOut ? String(result.error.message ?? result.error) : undefined,
  }
}

/**
 * Same as runPowerShell but returns the trimmed stdout, throwing on a non-zero exit.
 * @param {string} powershellPath
 * @param {string} script
 * @param {{ timeoutMs?: number }} [options]
 */
export function runPowerShellOrThrow(powershellPath, script, options = {}) {
  const r = runPowerShell(powershellPath, script, options)
  if (r.timedOut) throw new Error(`PowerShell timed out after ${options.timeoutMs ?? 30000}ms`)
  if (r.spawnError) throw new Error(`PowerShell failed to start: ${r.spawnError}`)
  if (r.code !== 0) {
    throw new Error(`PowerShell exited with ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 800)}`)
  }
  return r.stdout.trim()
}
