/**
 * dsh-ht-better-hyperv — operate Hyper-V virtual machines from DeepSeek Harness.
 *
 * The agent works on whatever machine it happens to be running on, so every environment
 * fact is discovered at activation: PowerShell location and edition, UAC behaviour, group
 * membership, whether an interactive desktop exists, and whether Hyper-V is present at all.
 * Nothing is assumed, and nothing here is hard-coded for one particular host.
 */
import { configFilePath } from './src/local-config.js'
import { createOperationLogger, logFilePath } from './src/local-log.js'
import { detectEnvironment } from './src/preflight.js'
import { OneShotExecutor } from './src/executor.js'
import { registerVmListTool } from './src/tools/vm-list.js'
import { registerLifecycleTools } from './src/tools/vm-lifecycle.js'
import { registerHostExecTool } from './src/tools/host-exec.js'
import { registerExecTool } from './src/tools/exec.js'
import { registerCredentialTools } from './src/tools/credential.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'dsh-ht-better-hyperv'

/**
 * Only `tools` is required. Guest credentials live in this plugin's own local data
 * directory, so the plugin injects no `credentials` service and cannot be taken down by a
 * state in the harness-wide credential document.
 */
export const inject = ['tools']

/** Settings this plugin actually reads. Anything else in the row's config is reported. */
const SUPPORTED_SETTINGS = ['elevateTimeoutMs', 'keepScripts']

/** Default budget for one elevated process, in milliseconds. */
const DEFAULT_ELEVATE_TIMEOUT_MS = 90000

/**
 * Validate the row's `config` by hand.
 *
 * This plugin deliberately exports no `Config` schema: it is installed as a `link:` package
 * outside the profile, so a bare import of `@deepseek-ai/schemastery` does not resolve from
 * its own directory and there is nothing to build a schema with. Rather than drop a
 * dependency into the tree for two fields, the same two jobs are done here — reject a value
 * the plugin cannot honour, and say so — with the difference that the report goes to the log
 * and the harness log instead of the settings UI, and a bad value falls back to the default
 * instead of refusing to activate.
 *
 * @param {unknown} raw the row's config object
 * @param {{ warn: (event: string, detail?: unknown) => void }} logger
 */
function normalizeSettings(raw, logger) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const unknown = Object.keys(source).filter((key) => !SUPPORTED_SETTINGS.includes(key))
  if (unknown.length > 0) {
    logger.warn('config.unknown-keys', { ignored: unknown, supported: SUPPORTED_SETTINGS })
  }

  let elevateTimeoutMs = DEFAULT_ELEVATE_TIMEOUT_MS
  const timeout = source.elevateTimeoutMs
  if (timeout !== undefined) {
    if (Number.isFinite(timeout) && timeout >= 5000) {
      elevateTimeoutMs = Math.trunc(timeout)
    } else {
      logger.warn('config.invalid-elevateTimeoutMs', {
        received: String(timeout),
        using: DEFAULT_ELEVATE_TIMEOUT_MS,
        requirement: '数值，且不小于 5000（毫秒）',
      })
    }
  }

  let keepScripts = false
  const keep = source.keepScripts
  if (keep !== undefined) {
    if (typeof keep === 'boolean') {
      keepScripts = keep
    } else {
      logger.warn('config.invalid-keepScripts', { received: String(keep), using: false, requirement: '布尔值' })
    }
  }

  if (keepScripts) {
    logger.warn(
      'config.keepScripts-enabled',
      '临时提权脚本将保留在系统临时目录中；脚本内包含明文凭据，仅应在排查问题时临时开启。',
    )
  }

  return { elevateTimeoutMs, keepScripts }
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const logger = createOperationLogger(ctx)
  const settings = normalizeSettings(config, logger)

  const env = detectEnvironment()
  const executor = new OneShotExecutor(env, {
    elevateTimeoutMs: settings.elevateTimeoutMs,
    keepScripts: settings.keepScripts,
  })

  const runtime = { env, executor, settings, logger }

  // Tools register even when Hyper-V is unavailable: the model should be able to ask why,
  // rather than find the capability silently absent.
  registerVmListTool(ctx, runtime)
  registerLifecycleTools(ctx, runtime)
  registerHostExecTool(ctx, runtime)
  registerExecTool(ctx, runtime)
  registerCredentialTools(ctx, runtime)

  logger.info('plugin.activated', {
    powershell: env.powershellKind,
    powershellVersion: env.powershellVersion,
    elevated: env.elevated,
    inAdminGroup: env.inAdminGroup,
    hypervAvailable: env.hypervAvailable,
    sessionId: env.sessionId,
    userInteractive: env.userInteractive,
    uacConsent: env.uacConsent,
    configFile: configFilePath(),
    logFile: logFilePath(),
    elevateTimeoutMs: settings.elevateTimeoutMs,
    keepScripts: settings.keepScripts,
  })

  if (!env.hypervAvailable) {
    logger.warn('hyperv.unavailable', { notes: env.notes })
  }
}
