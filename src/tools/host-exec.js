/**
 * `hyperv_host_exec` — run PowerShell on the HOST with Hyper-V administrator rights.
 *
 * Why this tool exists: DSH runs with a filtered token, so a plain shell call hits
 * "Access denied" (exit code 1) on every Hyper-V management surface that needs elevation —
 * `Get-VMHost*`, GPU partitioning (`Get-VMHostPartitionableGpu`, `Get-VMGpuPartitionAdapter`),
 * `Mount-VHD`/`Optimize-VHD`/`Compare-VHD`, `Import-VM`/`Export-VM`, adapter and processor
 * settings, and anything reading the Hyper-V configuration store. Routing those through the
 * same elevation path the VM tools already use turns that wall into one tool call.
 *
 * Four decisions here exist to stop a specific edge case from surfacing as a confusing
 * failure, rather than to add features:
 *
 *   - The caller's source travels as base64 UTF-8, not as a literal inside the wrapper. A
 *     here-string would end early on a line beginning with `'@`, and any quoting scheme would
 *     mangle CJK text or embedded quotes. Base64 has no metacharacters at all.
 *   - The working directory is set explicitly. `Start-Process -Verb RunAs` leaves an elevated
 *     process in `C:\Windows\System32`, so a relative path that works in a normal shell would
 *     silently miss here. The resolved directory is reported back with the output.
 *   - Elevation is refused up front when this process has no interactive desktop (Session 0,
 *     disconnected or locked session): UAC cannot be displayed there, and waiting out the
 *     timeout would report nothing useful.
 *   - An elevation failure is explained against this machine's actual
 *     `ConsentPromptBehaviorAdmin` value, because "denied" means five different things
 *     depending on it.
 *
 * Scope is limited to Hyper-V and its virtual machines by agreement, not by code. The tool
 * description states that boundary and forbids using this as a general administrator shell.
 * There is deliberately no cmdlet allow-list behind it: such a filter is trivially bypassed
 * (aliases, functions, splatting, .NET types) and would still reject legitimate edge cases,
 * so the constraint lives where the caller reads it and is honoured as a disposition.
 */
import { Code, HyperVError, classifyExecutionFailure } from '../errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/**
 * Output kept per call. A CIM query over a large VM can produce megabytes of formatted text,
 * and pushing that through a tool result costs far more than it informs; the head and tail
 * stay, the middle is marked as omitted.
 */
const MAX_OUTPUT_CHARS = 200000

const DESCRIPTION =
  'Run a PowerShell script on the HOST machine with Hyper-V administrator rights (elevated). '
  + 'Use this instead of a plain shell tool for any Hyper-V work that needs host administrator '
  + 'access, which a non-elevated shell answers with "Access denied": Get-VMHost*, '
  + 'Get-VMHostPartitionableGpu / Get-VMGpuPartitionAdapter / Add-VMGpuPartitionAdapter, '
  + 'Get-VMProcessor / Set-VMProcessor, Get-VMNetworkAdapter*, Mount-VHD / Dismount-VHD / '
  + 'Optimize-VHD / Resize-VHD / Compare-VHD, Import-VM / Export-VM / Move-VM, '
  + 'Get-VMSnapshot / Checkpoint-VM, Get-VMFirmware / Set-VMFirmware, Get-VMHost*, '
  + 'and reading C:\\ProgramData\\Microsoft\\Windows\\Hyper-V (including .vmcx/.vmrs files). '
  + 'Runs on the host, not inside a guest — use hyperv_exec for commands inside a VM. '
  + 'stdout and stderr are merged and returned verbatim, with the elevated process exit code. '
  + 'Elevation is silent when UAC allows it; otherwise the user sees a UAC prompt, and '
  + 'declining it is reported as an error instead of being retried. '
  + 'SCOPE — this tool is for Hyper-V and its virtual machines only. It is not a general '
  + 'administrator shell: do not use it for unrelated system changes, software installation, '
  + 'service or registry edits, reading or writing files the caller could reach by itself, '
  + 'or any script that has nothing to do with Hyper-V or its VMs. If a command needs no host '
  + 'administrator rights, or is not about Hyper-V and its virtual machines, use the ordinary '
  + 'shell tool instead. This boundary is an agreement with the user, not a technical control: '
  + 'nothing in the code rejects a command outside Hyper-V, so keeping to it is the caller\'s '
  + 'responsibility.'

const PARAMETERS = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description:
        'PowerShell source to run elevated on the host. May be multi-line and may contain '
        + 'pipeline syntax; it behaves as one script block.',
    },
    workingDirectory: {
      type: 'string',
      description:
        'Directory the elevated script starts in. Defaults to the current user\'s profile '
        + 'directory. Set it explicitly when the script uses relative paths.',
    },
    timeoutMs: {
      type: 'integer',
      description: 'Overall timeout in milliseconds. Default 120000.',
    },
  },
  required: ['command'],
}

/** @param {string} text */
function toBase64Utf8(text) {
  return Buffer.from(text, 'utf8').toString('base64')
}

/**
 * Wrap the caller's source so both streams come back as one text value.
 *
 * The body runs inside a nested runspace rather than inline. The reason is the timeout: the
 * launcher that spawns this elevated process runs with a filtered token, and a medium-integrity
 * process cannot terminate a high-integrity one — `taskkill` there fails with Access denied, so
 * an overrunning script would survive every attempt to stop it from outside. Owning the timer
 * inside the elevated process is the only place the stop can actually succeed, and it also lets
 * the timeout be reported as a timeout instead of as an unexplained exit code.
 *
 * @param {string} command PowerShell source supplied by the caller.
 * @param {string} workingDirectory resolved start directory, possibly empty.
 * @param {number} timeoutMs budget for the script itself.
 */
function buildScript(command, workingDirectory, timeoutMs) {
  return `$__dshSource = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toBase64Utf8(command)}'))
$__dshTarget = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${toBase64Utf8(workingDirectory)}'))
if ([string]::IsNullOrWhiteSpace($__dshTarget)) { $__dshTarget = $env:USERPROFILE }
try {
  $null = [ScriptBlock]::Create($__dshSource)
} catch {
  [ordered]@{ ok = $false; errorType = 'ParseError'; errorMessage = $_.Exception.Message } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
try {
  Set-Location -LiteralPath $__dshTarget -ErrorAction Stop
} catch {
  [ordered]@{
    ok = $false
    errorType = 'WorkingDirectoryError'
    errorMessage = "无法切换到工作目录 '$__dshTarget'：$($_.Exception.Message)"
  } | ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
$__dshRunner = [PowerShell]::Create()
$null = $__dshRunner.AddScript('param($source)
$block = [ScriptBlock]::Create($source)
& $block 2>&1 | Out-String')
$null = $__dshRunner.AddArgument($__dshSource)
$__dshAsync = $__dshRunner.BeginInvoke()
if (-not $__dshAsync.AsyncWaitHandle.WaitOne(${timeoutMs})) {
  try { $__dshRunner.Stop() } catch {}
  try { $__dshRunner.Dispose() } catch {}
  [ordered]@{ ok = $false; errorType = 'Timeout'; errorMessage = '脚本在 ${timeoutMs} ms 内未完成，已终止执行。' } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
$__dshOutput = ''
try {
  $__dshOutput = ($__dshRunner.EndInvoke($__dshAsync) | Out-String)
} catch {
  $__dshError = $_.Exception
  while ($null -ne $__dshError.InnerException) { $__dshError = $__dshError.InnerException }
  try { $__dshRunner.Dispose() } catch {}
  [ordered]@{ ok = $false; errorType = $__dshError.GetType().FullName; errorMessage = $__dshError.Message } |
    ConvertTo-Json -Compress |
    Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 1
}
try { $__dshRunner.Dispose() } catch {}
[ordered]@{ ok = $true; output = $__dshOutput; cwd = (Get-Location).Path } |
  ConvertTo-Json -Compress -Depth 6 |
  Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * Explain an elevation refusal against the consent policy actually in force. The generic
 * "the prompt was declined" is wrong for half of these values.
 *
 * @param {import('../preflight.js').EnvironmentReport} env
 */
function explainElevationFailure(env) {
  const consent = env.uacConsent
  /** @type {Record<number, string>} */
  const byPolicy = {
    0: '本机 UAC 配置为静默提权（ConsentPromptBehaviorAdmin=0），理论上不应出现拒绝；可能是组策略或安全软件拦截了 RunAs。',
    1: '本机 UAC 要求输入管理员凭据（ConsentPromptBehaviorAdmin=1），但没有人能输入。',
    2: '本机 UAC 要求在安全桌面上点击“是”（ConsentPromptBehaviorAdmin=2），提示被拒绝或无人响应。',
    3: '本机 UAC 要求输入管理员凭据（ConsentPromptBehaviorAdmin=3），但没有人能输入。',
    4: '本机 UAC 要求点击“是”（ConsentPromptBehaviorAdmin=4），提示被拒绝或无人响应。',
    5: '本机 UAC 对非 Windows 程序要求点击“是”（ConsentPromptBehaviorAdmin=5，Windows 默认），提示被拒绝或无人响应。',
  }

  const reason =
    typeof consent === 'number' && byPolicy[consent] !== undefined
      ? byPolicy[consent]
      : '提权请求被拒绝或取消，未能取得管理员权限。'

  const hints = []
  if (env.userInteractive === false) {
    hints.push('当前 DSH 进程没有交互桌面（Session 0 或会话已断开），UAC 界面无法显示。')
  }
  if (!env.inAdminGroup) {
    hints.push('当前用户不在本地 Administrators 组内，提权需要另一个管理员账户的凭据。')
  }
  if (typeof consent === 'number' && consent !== 0) {
    hints.push('保持 DSH 在前台并留意屏幕上的 UAC 提示，或让 DSH 本身以管理员身份启动，即可免去每次提权。')
  }

  return hints.length > 0 ? `${reason}\n${hints.map((h) => `- ${h}`).join('\n')}` : reason
}

/**
 * Keep the head and tail of an oversized result and state how much was dropped.
 * @param {string} text
 */
function clampOutput(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, omitted: 0 }
  const headSize = Math.floor(MAX_OUTPUT_CHARS * 0.75)
  const tailSize = MAX_OUTPUT_CHARS - headSize
  const head = text.slice(0, headSize)
  const tail = text.slice(text.length - tailSize)
  const omitted = text.length - MAX_OUTPUT_CHARS
  return {
    text: `${head}\n\n... [输出过长，已省略中间 ${omitted} 个字符，共 ${text.length} 字符] ...\n\n${tail}`,
    omitted,
  }
}

/**
 * @param {string} value
 * @param {string} field
 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HyperVError(Code.GUEST_ERROR, `参数 ${field} 不能为空。`)
  }
  return value
}

export function registerHostExecTool(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_host_exec',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    // Host scripts may change the machine's state, so two calls must not interleave.
    isConcurrencySafe: () => false,
    async execute(args) {
      const { env, executor, logger } = runtime
      const input = args && typeof args === 'object' ? args : {}

      const command = requireText(input.command, 'command')
      const workingDirectory =
        typeof input.workingDirectory === 'string' ? input.workingDirectory.trim() : ''
      const timeoutMs =
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? Math.trunc(input.timeoutMs)
          : 120000

      if (!env.powershellPath) {
        throw new HyperVError(
          Code.HYPERV_UNAVAILABLE,
          '找不到可用的 PowerShell 可执行文件，无法在宿主机上执行命令。',
        )
      }

      // A UAC surface needs a desktop. Without one the call can only end in a timeout, so
      // say why immediately instead of spending the whole budget to learn it.
      if (!env.elevated && env.userInteractive === false) {
        throw new HyperVError(
          Code.ELEVATION_UNAVAILABLE,
          '当前 DSH 进程没有可用的交互桌面（Session 0，或会话已断开/锁屏），UAC 提权界面无法显示，'
          + '因此无法取得宿主机管理员权限。请在已登录的桌面会话中运行 DSH，或直接以管理员身份启动 DSH。',
        )
      }

      const startedAt = Date.now()
      // The script stops itself at `timeoutMs`; the launcher gets a larger budget so it is
      // still waiting when that happens (`innerTimeout` must exceed the inner timer, or the
      // launcher would fire first and could not kill a higher-integrity process anyway).
      const outcome = await executor.run(buildScript(command, workingDirectory, timeoutMs), {
        timeoutMs: timeoutMs + 30000,
        elevateTimeoutMs: timeoutMs + 120000,
      })
      const elapsedMs = Date.now() - startedAt

      // Reported before the generic classification, which cannot tell these apart.
      if (outcome.elevateDenied) {
        logger?.warn?.('host.elevation-denied', { elapsedMs, uacConsent: env.uacConsent })
        throw new HyperVError(
          Code.ELEVATION_DENIED,
          `提权失败：${explainElevationFailure(env)}`,
          { detail: outcome.launcherOutput },
        )
      }
      if (outcome.timedOut || outcome.data?.errorType === 'Timeout') {
        logger?.warn?.('host.exec.timeout', { elapsedMs, timeoutMs })
        throw new HyperVError(
          Code.TIMEOUT,
          `在宿主机上执行超时（${timeoutMs} ms），脚本已被终止。注意：脚本内部通过 Start-Process 等启动的外部进程不会被自动结束，可能需要手工清理。`,
        )
      }

      const failure = classifyExecutionFailure(outcome, { vm: '(宿主机)' })
      if (failure) {
        logger?.error?.('host.exec.failed', { code: failure.code, elapsedMs })
        throw failure
      }

      const output = typeof outcome.data?.output === 'string' ? outcome.data.output : ''
      const cwd = typeof outcome.data?.cwd === 'string' ? outcome.data.cwd : ''
      const mode = env.elevated ? 'already-elevated' : 'elevated'
      const header = [
        `[host ${mode}]`,
        `exitCode=${outcome.exitCode}`,
        `${elapsedMs}ms`,
        cwd ? `cwd=${cwd}` : '',
      ]
        .filter(Boolean)
        .join('  ')

      const { text, omitted } = clampOutput(output.replace(/\r?\n\s*$/, ''))
      logger?.info?.('host.exec', {
        exitCode: outcome.exitCode,
        elapsedMs,
        elevated: !env.elevated,
        commandChars: command.length,
        outputChars: output.length,
        omittedChars: omitted,
        workingDirectory: cwd || undefined,
      })
      return text.length > 0 ? `${header}\n\n${text}` : `${header}\n\n(无输出)`
    },
  })
}
