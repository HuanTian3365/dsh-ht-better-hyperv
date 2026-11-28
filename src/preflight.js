/**
 * Environment self-check.
 *
 * The agent operates on the machine it happens to be running on, so nothing here may be
 * assumed: PowerShell location and edition, UAC behaviour, group membership, and whether
 * Hyper-V exists at all are all discovered at runtime.
 *
 * Everything language-independent: SIDs, enum values, registry numbers, .NET type names.
 * No localized message text is ever used to make a decision.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { runPowerShell } from './ps.js'

/**
 * Locate a PowerShell executable, preferring Windows PowerShell.
 *
 * The preference is deliberate, not incidental: the `Hyper-V` module is a Windows
 * PowerShell module. Under PowerShell 7 it loads through WinPSCompatSession, and
 * `Invoke-Command -VMName` (PowerShell Direct) carries extra uncertainty on that path.
 * So pwsh is only a fallback, and its use is reported to the caller.
 *
 * @returns {{ path: string, kind: 'windows-powershell'|'pwsh' }|null}
 */
export function findPowerShell() {
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const candidates = [
    { p: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), kind: 'windows-powershell' },
    { p: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', kind: 'pwsh' },
    { p: 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe', kind: 'pwsh' },
  ]
  for (const c of candidates) {
    if (existsSync(c.p)) return { path: c.p, kind: c.kind }
  }

  // Last resort: whatever `pwsh` resolves to on PATH.
  const probe = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const firstLine = (probe.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  if (firstLine && existsSync(firstLine)) return { path: firstLine, kind: 'pwsh' }

  return null
}

const DETECT_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$o = [ordered]@{}
$o.pwshEdition  = $PSVersionTable.PSEdition
$o.pwshVersion  = $PSVersionTable.PSVersion.ToString()
$o.uiCulture    = (Get-UICulture).Name

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($id)
$o.elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# S-1-5-32-544 is BUILTIN\Administrators. The SID is stable across languages; the group
# NAME is localized, so it must never be matched against.
$groups = (whoami /groups) -join [Environment]::NewLine
$o.inAdminGroup = [bool]($groups -match 'S-1-5-32-544')

$o.hypervService = [bool](Get-Service vmms -ErrorAction SilentlyContinue)
$o.hasGetVM      = [bool](Get-Command Get-VM -ErrorAction SilentlyContinue)

# Which session this process runs in decides whether a UAC surface can ever be shown.
# Session 0 is the non-interactive service session; an interactive user sits in >= 1.
$o.sessionId       = (Get-Process -Id $PID).SessionId
$o.userInteractive = [Environment]::UserInteractive

$lsa = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$o.enableLUA    = (Get-ItemProperty $lsa -Name EnableLUA              -ErrorAction SilentlyContinue).EnableLUA
$o.uacConsent   = (Get-ItemProperty $lsa -Name ConsentPromptBehaviorAdmin -ErrorAction SilentlyContinue).ConsentPromptBehaviorAdmin

$o | ConvertTo-Json -Compress
`

/**
 * @typedef {Object} EnvironmentReport
 * @property {string}  powershellPath
 * @property {'windows-powershell'|'pwsh'} powershellKind
 * @property {string}  powershellEdition
 * @property {string}  powershellVersion
 * @property {string}  uiCulture
 * @property {boolean} elevated            true when the current token is already elevated
 * @property {boolean} inAdminGroup        true when the user is a local administrator (even if filtered)
 * @property {boolean} hypervAvailable     vmms service present AND Get-VM available
 * @property {boolean} hypervServicePresent
 * @property {boolean} hasGetVm
 * @property {number|null} uacConsent       ConsentPromptBehaviorAdmin, null when unset
 * @property {boolean} uacEnabled
 * @property {boolean} silentElevationPossible
 * @property {number|null} sessionId       Windows session id of this process; 0 has no desktop
 * @property {boolean} userInteractive     whether an interactive desktop exists for this process
 * @property {string[]} notes              human-readable diagnostics, already localized to the user
 */

/**
 * Probe the current machine.
 * @returns {EnvironmentReport}
 */
export function detectEnvironment() {
  const ps = findPowerShell()
  if (!ps) {
    return {
      powershellPath: '',
      powershellKind: 'windows-powershell',
      powershellEdition: '',
      powershellVersion: '',
      uiCulture: '',
      elevated: false,
      inAdminGroup: false,
      hypervAvailable: false,
      hypervServicePresent: false,
      hasGetVm: false,
      uacConsent: null,
      uacEnabled: false,
      silentElevationPossible: false,
      sessionId: null,
      userInteractive: false,
      notes: [
        '找不到可用的 PowerShell 可执行文件（powershell.exe 与 pwsh 均未发现）。',
        'No usable PowerShell executable was found.',
      ],
    }
  }

  const r = runPowerShell(ps.path, DETECT_SCRIPT, { timeoutMs: 20000 })
  let raw = {}
  try {
    const text = (r.stdout ?? '').trim()
    raw = text ? JSON.parse(text) : {}
  } catch {
    raw = {}
  }

  const notes = []
  const elevated = raw.elevated === true
  const inAdminGroup = raw.inAdminGroup === true
  const hypervServicePresent = raw.hypervService === true
  const hasGetVm = raw.hasGetVM === true
  const uacEnabled = raw.enableLUA !== 0
  const uacConsent = typeof raw.uacConsent === 'number' ? raw.uacConsent : null
  const sessionId = typeof raw.sessionId === 'number' ? raw.sessionId : null
  const userInteractive = raw.userInteractive === true

  // ConsentPromptBehaviorAdmin: 0 = elevate without prompting. Anything else shows a
  // UAC surface, which is still usable but is no longer silent.
  const silentElevationPossible = !uacEnabled || uacConsent === 0 || elevated

  if (ps.kind === 'pwsh') {
    notes.push(
      '当前只找到 PowerShell 7（pwsh）。Hyper-V 是 Windows PowerShell 模块，在 pwsh 下经兼容层加载，PowerShell Direct 行为可能不稳。建议安装 Windows PowerShell 5.1。',
    )
  }
  if (!inAdminGroup && !elevated) {
    notes.push('当前用户不在本地 Administrators 组内，无法取得 Hyper-V 管理权限。')
  }
  if (!hypervServicePresent) {
    notes.push('未检测到 Hyper-V 管理服务 vmms，本机可能未启用 Hyper-V（Windows 家庭版不支持）。')
  }
  if (!hasGetVm) {
    notes.push('未找到 Get-VM 命令，Hyper-V PowerShell 模块不可用。')
  }
  if (!silentElevationPossible) {
    notes.push('UAC 会提示确认（ConsentPromptBehaviorAdmin 非 0），首次提权将弹出 UAC 对话框，需要人工点击“是”。')
  }
  if (!userInteractive) {
    notes.push(
      '当前进程没有可用的交互桌面（Session 0，或会话已断开/锁屏）。UAC 提权界面无法显示，任何需要提权的操作都会失败；请在已登录的桌面会话中运行 DSH。',
    )
  }

  return {
    powershellPath: ps.path,
    powershellKind: ps.kind,
    powershellEdition: raw.pwshEdition ?? '',
    powershellVersion: raw.pwshVersion ?? '',
    uiCulture: raw.uiCulture ?? '',
    elevated,
    inAdminGroup,
    hypervAvailable: hypervServicePresent && hasGetVm,
    hypervServicePresent,
    hasGetVm,
    uacConsent,
    uacEnabled,
    silentElevationPossible,
    sessionId,
    userInteractive,
    notes,
  }
}
