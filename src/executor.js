/**
 * Elevation-aware PowerShell execution.
 *
 * Two paths share one interface:
 *
 *   - Already elevated: run the script directly, no shell hand-off.
 *   - Not elevated:     spawn a launcher that calls Start-Process -Verb RunAs and waits.
 *
 * Only `OneShotExecutor` exists today. `PersistentExecutor` (a long-lived elevated
 * helper over a named pipe) is the intended v3 replacement — the `Executor` shape is
 * therefore deliberately small so the upper layers never learn which one is in use.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Kill a process and everything it spawned.
 *
 * `child.kill()` only signals the direct child. A PowerShell midway through `Mount-VHD` or
 * `Optimize-VHD` has worker processes underneath it, and on Windows those survive their
 * parent — which is exactly the case a timeout exists to clean up. `taskkill /T` walks the
 * tree; the plain kill stays as the fallback for when the spawn itself already failed.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function killTree(child) {
  const pid = child?.pid
  if (process.platform === 'win32' && typeof pid === 'number') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {
        try {
          child.kill()
        } catch {
          /* already gone */
        }
      })
    } catch {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
    }
    return
  }
  try {
    child.kill()
  } catch {
    /* already gone */
  }
}

/** Run a process and collect its output without blocking the event loop. */
function runProcess(exe, args, { timeoutMs, windowsHide = true }) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    let child
    try {
      child = spawn(exe, args, { windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve({ stdout: '', stderr: '', code: null, timedOut: false, spawnError: String(err?.message ?? err) })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)

    const settle = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(payload)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      settle({ stdout, stderr, code: null, timedOut, spawnError: String(err?.message ?? err) })
    })
    child.on('close', (code) => {
      settle({ stdout, stderr, code, timedOut })
    })
  })
}

/** Strip a UTF-8 BOM that Windows PowerShell writes with -Encoding utf8. */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Wrap the caller's script so its outcome always lands in a result file.
 *
 * Scripts must never throw their way out to the caller: the elevated process's stdout is
 * not reliably visible from here, so the result file is the only trustworthy channel.
 */
function wrapScript(body, resultPath) {
  const escaped = resultPath.replace(/'/g, "''")
  return `$ErrorActionPreference = 'Stop'
$ResultPath = '${escaped}'
try {
${body}
} catch {
  $e = $_.Exception
  [ordered]@{ ok = $false; errorType = $e.GetType().FullName; errorMessage = $e.Message } |
    ConvertTo-Json -Compress -Depth 8 |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
`
}

/** @typedef {{
 *   ok: boolean,
 *   data: any,
 *   exitCode: number|null,
 *   timedOut: boolean,
 *   elevateDenied: boolean,
 *   launcherOutput: string,
 * }} ExecutionOutcome */

export class OneShotExecutor {
  /**
   * @param {import('./preflight.js').EnvironmentReport} env
   * @param {{ elevateTimeoutMs?: number, keepScripts?: boolean }} [options]
   */
  constructor(env, options = {}) {
    this.env = env
    this.elevateTimeoutMs = options.elevateTimeoutMs ?? 90000
    this.keepScripts = options.keepScripts ?? false
  }

  /**
   * Execute `body` in an elevated Windows PowerShell, returning whatever the script
   * stored in its result file.
   *
   * @param {string} body PowerShell source. It must write `$ResultPath`.
   * @param {{ timeoutMs?: number, elevateTimeoutMs?: number }} [options] `elevateTimeoutMs`
   *   raises the launch ceiling for this call only, for scripts that legitimately outlast
   *   the instance default (a VM import, an image optimization) without changing the
   *   budget every other caller gets.
   * @returns {Promise<ExecutionOutcome>}
   */
  async run(body, options = {}) {
    const timeoutMs = options.timeoutMs ?? 60000
    const ceiling = Math.max(
      timeoutMs,
      options.elevateTimeoutMs ?? this.elevateTimeoutMs,
    )
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-hyperv-'))
    const scriptPath = path.join(dir, 'inner.ps1')
    const resultPath = path.join(dir, 'result.json')

    try {
      // Windows PowerShell 5.1 parses a BOM-less .ps1 using the system ANSI code page,
      // which mangles non-ASCII text. The BOM is required, not cosmetic.
      await writeFile(scriptPath, '\uFEFF' + wrapScript(body, resultPath), 'utf8')

      const ps = this.env.powershellPath
      let launch

      if (this.env.elevated) {
        launch = await runProcess(
          ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          { timeoutMs },
        )
      } else {
        const innerTimeout = Math.max(5000, Math.min(timeoutMs, ceiling - 5000))
        const launcher = `$ErrorActionPreference = 'Stop'
try {
  $p = Start-Process -FilePath '${ps.replace(/'/g, "''")}' \`
       -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}') \`
       -Verb RunAs -PassThru -WindowStyle Hidden
} catch {
  Write-Output 'ELEVATE_FAILED'
  exit 3
}
$null = $p.WaitForExit(${innerTimeout})
if (-not $p.HasExited) {
  # /T, because the elevated PowerShell may be waiting on workers of its own.
  try { & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null } catch {}
  try { if (-not $p.HasExited) { $p.Kill() } } catch {}
  exit 99
}
exit $p.ExitCode
`
        launch = await runProcess(
          ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(launcher, 'utf16le').toString('base64')],
          { timeoutMs: ceiling },
        )
      }

      const elevateDenied =
        !this.env.elevated && (launch.code === 3 || (launch.stdout ?? '').includes('ELEVATE_FAILED'))

      let data = null
      try {
        const text = stripBom(await readFile(resultPath, 'utf8'))
        data = text.trim() ? JSON.parse(text) : null
      } catch {
        data = null
      }

      return {
        ok: data?.ok === true,
        data,
        exitCode: launch.code ?? null,
        // Exit code 99 is this module's own launcher convention for "the elevated child was
        // killed after exceeding its budget". It is a timeout even though the launcher itself
        // exited promptly, so it must not be classified as a generic failure.
        timedOut: launch.timedOut === true || launch.code === 99,
        elevateDenied,
        launcherOutput: `${launch.stdout ?? ''}${launch.stderr ?? ''}`.trim(),
      }
    } finally {
      if (!this.keepScripts) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }
}

/**
 * @typedef {{
 *   run(body: string, options?: { timeoutMs?: number }): Promise<ExecutionOutcome>,
 *   dispose(): Promise<void>,
 * }} Executor
 */
