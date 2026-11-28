/**
 * Local data for this plugin.
 *
 * Everything this plugin writes for itself lives under one per-plugin directory:
 *
 *   `<harness home>/local-plugins-data/<plugin>/`
 *
 *     local-plugins-data/     runtime data owned by locally installed plugins
 *     dsh-ht-better-hyperv/   which plugin owns it
 *       config.json           guest credentials (this module)
 *       logs/                 operation log, one file per day (see local-log.js)
 *
 * The naming mirrors `local-plugins/`, where local plugin sources live: code in one tree,
 * data in the other, both keyed by the same plugin id. Adding, removing, or comparing a
 * plugin is then a matter of looking at one name in two places.
 *
 * The harness home is `$DSH_HOME`, falling back to `<os home>/.dsh` — the rule
 * `@deepseek-ai/dsh-home-paths` applies — so the path follows the machine and the user
 * instead of naming one. The same source tree therefore runs unchanged on any host.
 *
 * Guest credentials live here rather than in the harness-wide `.credentials.yaml` on
 * purpose. That document's record keys must match `/^[a-z][a-z0-9-]*$/` per segment, and
 * a violation fails the whole `credentials` plugin at boot, taking every plugin that
 * injects it down with it. Hyper-V VM names are user-chosen and routinely contain
 * capitals or CJK characters (`HuanYu`, `Windows11-个人`), so a VM name is not a legal
 * key segment and never will be. A file this plugin owns imposes no such rule.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Plugin namespace; matches the package name and the directory under `local-plugins-data/`. */
export const PLUGIN_ID = 'dsh-ht-better-hyperv'

/** Root of the local-plugin data area under the harness home. */
export const LOCAL_ROOT = 'local-plugins-data'

/** File name inside the plugin's namespace. */
const CONFIG_FILENAME = 'config.json'

/** Layout version of the document; bumped only when the shape changes incompatibly. */
const DOCUMENT_VERSION = 1

/**
 * Expand the `~`, `~/` and `~\` prefixes the harness home resolver also accepts.
 * @param {string} path
 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve the harness home the way the rest of DSH does: an explicit `$DSH_HOME` wins,
 * a blank one counts as unset, and the default is `<os home>/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute harness home
 */
export function resolveHarnessHome(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return resolve(expandHome(configured.length > 0 ? configured : join(homedir(), '.dsh')))
}

/**
 * Absolute path of this plugin's data directory, whether or not it exists yet.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function pluginDataDirectory(env = process.env) {
  return join(resolveHarnessHome(env), LOCAL_ROOT, PLUGIN_ID)
}

/**
 * Absolute path of this plugin's local configuration file.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function configFilePath(env = process.env) {
  return join(pluginDataDirectory(env), CONFIG_FILENAME)
}

/** @returns {{ version: number, vms: Record<string, { username: string, secret: string }> }} */
function emptyDocument() {
  return { version: DOCUMENT_VERSION, vms: {} }
}

/**
 * Accept the document as written, dropping entries that cannot be used.
 *
 * A VM entry is kept only when `username` is a non-empty string; `secret` defaults to
 * `""`, which is the meaningful value for an account with no password. Unknown
 * top-level fields are preserved as they are, so a field a later version adds, or one
 * the user typed by hand, survives a rewrite. A document that is not an object, or
 * whose `vms` is not an object, is rejected rather than silently emptied: a credential
 * file that exists but cannot be understood must never read as "nothing stored".
 *
 * @param {unknown} raw parsed JSON
 * @param {string} file path quoted in errors
 */
function normalizeDocument(raw, file) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`配置文件 ${file} 的顶层必须是一个对象。`)
  }
  const source = /** @type {Record<string, unknown>} */ (raw)
  const rawVms = source.vms === undefined ? {} : source.vms
  if (rawVms === null || typeof rawVms !== 'object' || Array.isArray(rawVms)) {
    throw new Error(`配置文件 ${file} 的 vms 字段必须是一个对象。`)
  }

  /** @type {Record<string, { username: string, secret: string }>} */
  const vms = {}
  for (const [name, value] of Object.entries(/** @type {Record<string, unknown>} */ (rawVms))) {
    if (name.trim().length === 0) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = /** @type {Record<string, unknown>} */ (value)
    const username = typeof entry.username === 'string' ? entry.username : ''
    if (username.length === 0) continue
    vms[name] = {
      username,
      secret: typeof entry.secret === 'string' ? entry.secret : '',
    }
  }

  return { ...source, version: DOCUMENT_VERSION, vms }
}

/**
 * Serialize with sorted VM names so the file reads the same way twice: a hand edit and a
 * tool write produce minimal, reviewable diffs.
 * @param {{ version: number, vms: Record<string, { username: string, secret: string }> }} document
 */
function serialize(document) {
  const sorted = {}
  for (const name of Object.keys(document.vms).sort((a, b) => a.localeCompare(b))) {
    sorted[name] = document.vms[name]
  }
  return `${JSON.stringify({ ...document, vms: sorted }, null, 2)}\n`
}

/**
 * Read the document. An absent file is an empty configuration, not an error: the plugin
 * works with no credential until one is stored.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ file: string, document: ReturnType<typeof emptyDocument> }>}
 */
export async function readConfig(env = process.env) {
  const file = configFilePath(env)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { file, document: emptyDocument() }
    }
    throw error
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `配置文件 ${file} 不是合法 JSON：${/** @type {Error} */ (error).message}`,
    )
  }
  return { file, document: /** @type {any} */ (normalizeDocument(parsed, file)) }
}

/**
 * Replace the document atomically: write a sibling temp file, then rename over the
 * target, so a crash mid-write cannot leave a half-written credential file behind.
 *
 * @param {{ version: number, vms: Record<string, { username: string, secret: string }> }} document
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>} the file written
 */
export async function writeConfig(document, env = process.env) {
  const file = configFilePath(env)
  await mkdir(dirname(file), { recursive: true })
  const text = serialize(normalizeDocument(document, file))
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, file)
  return file
}

/**
 * Single write chain for this process. Tool calls are concurrency-safe from the caller's
 * point of view, so two of them must not read the same document and then overwrite each
 * other's entry.
 */
let writeChain = Promise.resolve()

/**
 * Read, mutate, and write the document as one serialized step.
 * @param {(document: ReturnType<typeof emptyDocument>) => any} mutate
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>} the file written
 */
export async function modifyConfig(mutate, env = process.env) {
  const run = writeChain.then(async () => {
    const { document } = await readConfig(env)
    const next = await mutate(document)
    return writeConfig(next ?? document, env)
  })
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
