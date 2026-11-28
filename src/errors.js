/**
 * Failure classification.
 *
 * Layered elimination, never message matching. Windows error text is localized — the same
 * failure reads "凭据无效" on one machine and "Invalid credentials" on another — so only
 * stable signals are used: .NET type names, enum values, SIDs, exit codes, and our own
 * result-file flags.
 */

export const Code = {
  NEED_CREDENTIAL: 'NEED_CREDENTIAL',
  CREDENTIAL_UNAVAILABLE: 'CREDENTIAL_UNAVAILABLE',
  HYPERV_UNAVAILABLE: 'HYPERV_UNAVAILABLE',
  ELEVATION_UNAVAILABLE: 'ELEVATION_UNAVAILABLE',
  ELEVATION_DENIED: 'ELEVATION_DENIED',
  VM_NOT_FOUND: 'VM_NOT_FOUND',
  VM_NOT_RUNNING: 'VM_NOT_RUNNING',
  GUEST_UNAVAILABLE: 'GUEST_UNAVAILABLE',
  AUTH_FAILED: 'AUTH_FAILED',
  TIMEOUT: 'TIMEOUT',
  GUEST_ERROR: 'GUEST_ERROR',
}

export class HyperVError extends Error {
  /**
   * @param {string} code one of {@link Code}
   * @param {string} message model-facing explanation
   * @param {{ detail?: string, credentialCleared?: boolean }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'HyperVError'
    this.code = code
    this.detail = extra.detail
    this.credentialCleared = extra.credentialCleared === true
  }
}

/**
 * Authentication-shaped failures all collapse into one code.
 *
 * `PSDirectException` tells us the guest was unreachable through PowerShell Direct, but it
 * cannot say whether the password was wrong, the account is not a guest administrator, or
 * the guest still blocks blank passwords. All three have the same remedy path for us —
 * drop the stored credential and ask again — so splitting them by message text would add
 * fragility without adding information.
 */
const AUTH_ERROR_TYPES = new Set([
  'System.Management.Automation.Remoting.PSDirectException',
])

/**
 * @param {Awaited<ReturnType<import('./executor.js').OneShotExecutor['run']>>} outcome
 * @param {{ vm: string }} context
 * @returns {HyperVError|null} null when the outcome is a success
 */
export function classifyExecutionFailure(outcome, context) {
  if (outcome.ok) return null

  if (outcome.timedOut) {
    return new HyperVError(Code.TIMEOUT, `在 ${context.vm} 上执行超时，输出可能不完整。`)
  }
  if (outcome.elevateDenied) {
    return new HyperVError(
      Code.ELEVATION_DENIED,
      '提权被拒绝或取消，无法访问 Hyper-V。请在弹出的 UAC 提示中点击“是”。',
      { detail: outcome.launcherOutput },
    )
  }

  const errorType = outcome.data?.errorType
  const errorMessage = outcome.data?.errorMessage

  if (typeof errorType === 'string' && AUTH_ERROR_TYPES.has(errorType)) {
    return new HyperVError(
      Code.AUTH_FAILED,
      `无法登录虚拟机 ${context.vm}。可能是：密码错误、该账户不在 Guest 的 Administrators 组内、或 Guest 为空密码但未放开 LimitBlankPasswordUse。凭证已清除，请重新提供。`,
      { detail: errorMessage },
    )
  }

  if (!outcome.data) {
    return new HyperVError(
      Code.GUEST_ERROR,
      `提权进程未返回结果（退出码 ${outcome.exitCode ?? '未知'}）。${outcome.launcherOutput || ''}`.trim(),
      { detail: outcome.launcherOutput },
    )
  }

  return new HyperVError(
    Code.GUEST_ERROR,
    errorMessage ? `${errorType ?? 'Error'}: ${errorMessage}` : '执行失败，未获得错误详情。',
    { detail: errorType },
  )
}

/**
 * Names of error types that indicate the guest rejected our credential.
 * @param {string|undefined} errorType
 */
export function isAuthErrorType(errorType) {
  return typeof errorType === 'string' && AUTH_ERROR_TYPES.has(errorType)
}
