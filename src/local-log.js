/**
 * Operation log for this plugin.
 *
 * One file per day, beside the configuration under the same per-plugin data directory:
 *
 *   <harness home>/local-data/dsh-ht-better-hyperv/logs/hyperv-YYYY-MM-DD.log
 *
 * The log exists for the cases a tool result cannot explain after the fact: an elevation
 * attempt that took four seconds and failed, a credential that was replaced, a guest that
 * answered the heartbeat but refused the connection. Tool results are transient; this file
 * is not.
 *
 * Two rules hold throughout:
 *
 *   - No secrets. Callers pass VM names and usernames, never passwords, never command
 *     bodies (which could contain either). The credential tools log that a credential
 *     changed and for whom, not what it is.
 *   - Logging never breaks a call. Every failure here is swallowed: a full disk must not
 *     turn a successful VM operation into a failed one.
 *
 * Writes are appended through a single chain so two concurrent tool calls cannot interleave
 * half-lines, and each line is stamped in local time with its UTC offset, so a log read
 * months later still lines up with what the user saw.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PLUGIN_ID, pluginDataDirectory } from './local-config.js'

/** Directory name under the plugin's data directory. */
const LOG_DIRECTORY = 'logs'

/** File name prefix; the date suffix makes rotation free. */
const LOG_PREFIX = 'hyperv'

/** @param {number} value */
function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * Absolute path of the log directory, whether or not it exists yet.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function logDirectory(env = process.env) {
  return join(pluginDataDirectory(env), LOG_DIRECTORY)
}

/**
 * Absolute path of the log file for one day.
 * @param {Date} [now]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function logFilePath(now = new Date(), env = process.env) {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return join(logDirectory(env), `${LOG_PREFIX}-${day}.log`)
}

/**
 * Local timestamp with its offset, e.g. `2026-11-28T18:30:05.123+08:00`.
 * @param {Date} now
 */
function localStamp(now) {
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const hours = pad(Math.floor(Math.abs(offsetMinutes) / 60))
  const minutes = pad(Math.abs(offsetMinutes) % 60)
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    + `.${String(now.getMilliseconds()).padStart(3, '0')}${sign}${hours}:${minutes}`
  )
}

/**
 * Render a detail value for one line: strings verbatim, everything else as compact JSON.
 * @param {unknown} detail
 */
function render(detail) {
  if (detail === undefined || detail === null) return ''
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    return String(detail)
  }
}

/** Serializes appends so concurrent calls cannot interleave. */
let writeChain = Promise.resolve()

/**
 * Build the logger handed to every tool through `runtime`.
 *
 * The returned functions are synchronous and never throw; the write itself settles later.
 *
 * @param {any} ctx plugin context, used to mirror entries into the harness log
 * @param {NodeJS.ProcessEnv} [env]
 */
export function createOperationLogger(ctx, env = process.env) {
  /**
   * @param {'INFO'|'WARN'|'ERROR'} level
   * @param {string} event short, stable event name
   * @param {unknown} [detail]
   */
  function write(level, event, detail) {
    const now = new Date()
    const text = render(detail)
    const line = `${localStamp(now)} [${level}] ${event}${text ? ` ${text}` : ''}\n`

    writeChain = writeChain
      .then(async () => {
        await mkdir(logDirectory(env), { recursive: true })
        await appendFile(logFilePath(now, env), line, 'utf8')
      })
      .catch(() => {
        /* the log must never break the operation */
      })

    // Mirror into the harness log as well: a failure that never reached a tool result is
    // still findable where every other plugin reports its trouble.
    try {
      const sink =
        level === 'ERROR' ? ctx?.logger?.error : level === 'WARN' ? ctx?.logger?.warn : ctx?.logger?.info
      if (typeof sink === 'function') sink.call(ctx.logger, `[${PLUGIN_ID}] ${event}${text ? ` ${text}` : ''}`)
    } catch {
      /* same reason */
    }

    return writeChain
  }

  return {
    /** @param {string} event @param {unknown} [detail] */
    info: (event, detail) => write('INFO', event, detail),
    /** @param {string} event @param {unknown} [detail] */
    warn: (event, detail) => write('WARN', event, detail),
    /** @param {string} event @param {unknown} [detail] */
    error: (event, detail) => write('ERROR', event, detail),
    /** Path the next line would be written to; useful in output and documentation. */
    file: () => logFilePath(new Date(), env),
  }
}
