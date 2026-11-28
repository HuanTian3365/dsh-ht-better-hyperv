/**
 * Builds the PowerShell that runs *inside the elevated host session* and reaches the guest.
 *
 * Three things have to hold at once here:
 *
 *   1. The blank-password branch must use `[PSCredential]::new()` with a fresh
 *      `[SecureString]`. `ConvertTo-SecureString ''` rejects an empty string outright, and
 *      `New-Object PSCredential` rejects an empty password — either mistake leaves `$cred`
 *      null, and `-Credential $null` makes PowerShell open a GUI prompt that never returns.
 *   2. The user's command travels as UTF-8 base64, so quotes, newlines and non-ASCII text
 *      survive the trip. It is decoded inside the guest from a scriptblock, not re-parsed.
 *   3. Every outcome is written to the result file. The elevated process's stdout is not a
 *      reliable channel, so the file is the only trustworthy one.
 */

/** Escape a value for a single-quoted PowerShell literal. */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * @param {{ username: string, secret: string }} credential
 * @returns {string} PowerShell that leaves the credential in `$cred`
 */
export function credentialBlock({ username, secret }) {
  if (typeof secret === 'string' && secret.length > 0) {
    return `$sec = ConvertTo-SecureString ${psQuote(secret)} -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential(${psQuote(username)}, $sec)`
  }
  return `$ss = New-Object System.Security.SecureString
$cred = [System.Management.Automation.PSCredential]::new(${psQuote(username)}, $ss)`
}

/** Shared preamble: VM lookup, auto-start, and a structured "reason" for the Node side. */
function vmGate(vm) {
  return String.raw`
$vmName = ${psQuote(vm)}
$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) {
  [ordered]@{ ok = $false; reason = 'VM_NOT_FOUND' } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}
if ($vm.State -ne 'Running') {
  try {
    if ($vm.State -ne 'Off') { Stop-VM -Name $vmName -TurnOff -Force -ErrorAction SilentlyContinue }
    Start-VM -Name $vmName -ErrorAction Stop
  } catch {
    [ordered]@{ ok = $false; reason = 'VM_NOT_RUNNING'; errorType = $_.Exception.GetType().FullName; errorMessage = $_.Exception.Message } |
      ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
    exit 0
  }
  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Milliseconds 500
    $vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
  } while ($vm -and $vm.State -ne 'Running' -and (Get-Date) -lt $deadline)
  if (-not $vm -or $vm.State -ne 'Running') {
    [ordered]@{ ok = $false; reason = 'VM_NOT_RUNNING' } |
      ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
    exit 0
  }
}

# A running VM is not a running operating system. A VM with no guest OS installed, one that is
# still booting, one whose OS crashed, or one missing Hyper-V integration services can never
# accept a PowerShell Direct connection — and the error it raises is indistinguishable from a
# wrong password. The heartbeat is the only signal Hyper-V exposes for "an OS is alive in
# there", so wait for it before connecting, and report an absent guest as an absent guest.
#
# Only the states that positively mean "nothing is running" are treated as fatal: a disabled or
# unknown heartbeat says nothing about PowerShell Direct, so those still attempt the connection.
$guestLost = @('NoContact', 'Lost', 'Error')
$beat = [string]$vm.Heartbeat
if ($guestLost -contains $beat) {
  $beatDeadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
    if ($vm) { $beat = [string]$vm.Heartbeat }
  } while ($vm -and ($guestLost -contains $beat) -and (Get-Date) -lt $beatDeadline)
}
if (-not $vm -or ($guestLost -contains $beat)) {
  [ordered]@{
    ok        = $false
    reason    = 'GUEST_UNAVAILABLE'
    heartbeat = $beat
    state     = $(if ($vm) { [string]$vm.State } else { 'Unknown' })
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}
`
}

/**
 * Script that runs a PowerShell command inside the guest as its administrator.
 *
 * The working directory is resolved inside the guest, not here: PowerShell Direct lands in
 * whatever directory the remote session inherits, which is stable but not obvious, and a
 * relative path in the caller's script would silently miss. The resolved directory comes
 * back with the output so the caller can see where it actually ran.
 *
 * @param {{ vm: string, credential: { username: string, secret: string }, command: string,
 *           workingDirectory?: string }} input
 */
export function buildExecScript({ vm, credential, command, workingDirectory = '' }) {
  const commandB64 = Buffer.from(command, 'utf8').toString('base64')
  const workingDirectoryB64 = Buffer.from(workingDirectory ?? '', 'utf8').toString('base64')
  return String.raw`
$ErrorActionPreference = 'Stop'
${vmGate(vm)}
${credentialBlock(credential)}

$userCode = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${commandB64}'))
$workDir  = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${workingDirectoryB64}'))

$runner = {
  param($code, $dir)
  $ErrorActionPreference = 'Continue'
  $lastExit = 0
  if (-not [string]::IsNullOrWhiteSpace($dir)) {
    try {
      Set-Location -LiteralPath $dir -ErrorAction Stop
    } catch {
      return [ordered]@{
        output   = "无法切换到工作目录 '$dir'：$($_.Exception.Message)"
        exitCode = 1
        cwd      = ''
      }
    }
  }
  try {
    $text = & ([ScriptBlock]::Create($code)) 2>&1 | Out-String
  } catch {
    $text = ($_ | Out-String)
    $lastExit = 1
  }
  if ($null -ne $LASTEXITCODE) { $lastExit = [int]$LASTEXITCODE }
  [ordered]@{ output = [string]$text; exitCode = [int]$lastExit; cwd = [string](Get-Location).Path }
}

$res = Invoke-Command -VMName $vmName -Credential $cred -ScriptBlock $runner -ArgumentList $userCode, $workDir -ErrorAction Stop

[ordered]@{
  ok            = $true
  output        = [string]$res.output
  guestExitCode = [int]$res.exitCode
  cwd           = [string]$res.cwd
} | ConvertTo-Json -Compress -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}

/**
 * Script for start/stop/restart.
 *
 * @param {{ vm: string, action: 'start'|'stop'|'restart', mode?: 'shutdown'|'turnoff', timeoutSec?: number }} input
 */
export function buildLifecycleScript({ vm, action, mode = 'shutdown', timeoutSec = 120 }) {
  const stopCall =
    mode === 'turnoff'
      ? `Stop-VM -Name $vmName -TurnOff -Force -ErrorAction Stop`
      : `Stop-VM -Name $vmName -Force -ErrorAction Stop`

  let verb
  if (action === 'start') verb = `Start-VM -Name $vmName -ErrorAction Stop`
  else if (action === 'stop') verb = stopCall
  else verb = `${stopCall}
$waitOff = (Get-Date).AddSeconds(${timeoutSec})
do { Start-Sleep -Milliseconds 500; $cur = Get-VM -Name $vmName -ErrorAction SilentlyContinue } while ($cur -and $cur.State -ne 'Off' -and (Get-Date) -lt $waitOff)
Start-VM -Name $vmName -ErrorAction Stop`

  const targetState = action === 'stop' ? 'Off' : 'Running'

  return String.raw`
$ErrorActionPreference = 'Stop'
$vmName = ${psQuote(vm)}
$vm = Get-VM -Name $vmName -ErrorAction SilentlyContinue
if (-not $vm) {
  [ordered]@{ ok = $false; reason = 'VM_NOT_FOUND' } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
  exit 0
}

${verb}

$deadline = (Get-Date).AddSeconds(${timeoutSec})
do {
  Start-Sleep -Milliseconds 500
  $cur = Get-VM -Name $vmName -ErrorAction SilentlyContinue
} while ($cur -and [string]$cur.State -ne '${targetState}' -and (Get-Date) -lt $deadline)

$final = Get-VM -Name $vmName -ErrorAction SilentlyContinue
[ordered]@{ ok = $true; state = [string]$final.State; name = [string]$final.Name } |
  ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
`
}
