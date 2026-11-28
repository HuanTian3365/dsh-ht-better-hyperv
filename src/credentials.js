/**
 * Credential storage.
 *
 * Guest credentials are kept in this plugin's own local configuration file —
 * `<harness home>/local-config/dsh-ht-better-hyperv/config.json` — not in the harness-wide
 * credential document. Two properties decide that, and only one of them is about
 * convenience:
 *
 *   - VM names are user-chosen. The harness-wide document addresses every record by a
 *     key whose segments must match `/^[a-z][a-z0-9-]*$/`; `HuanYu` and `Windows11-个人`
 *     are both illegal there, and an illegal key does not degrade — it fails the whole
 *     `credentials` plugin during boot loading, which in turn leaves eleven dependent
 *     plugins waiting and stops DSH from starting at all.
 *   - An empty secret must be storable: a blank guest password is a legitimate, common
 *     configuration, and the reference half of the credential service rejects an empty
 *     value by design.
 *
 * The file is plain text the owner can open and edit. That is deliberate: these are
 * credentials for virtual machines on this machine, held by the person who runs them.
 *
 * The name a VM is stored under is exactly the name `hyperv_vm_list` reports, so nothing
 * has to be normalized, and a VM the user renames simply stops matching — the same
 * outcome as any other key lookup, instead of an unreadable file.
 */
import { HyperVError, Code } from './errors.js'
import { configFilePath, modifyConfig, readConfig } from './local-config.js'

/**
 * Absolute path of the file that holds guest credentials.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function credentialsFile(env = process.env) {
  return configFilePath(env)
}

/**
 * Read the document, turning an unreadable file into a model-facing failure.
 *
 * Silence would be the wrong answer here: a corrupt credential file reported as "no
 * credential stored" would send the caller off to store a credential that is already
 * there, and hide a file the owner needs to fix.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
async function loadDocument(env = process.env) {
  try {
    const { document } = await readConfig(env)
    return document
  } catch (error) {
    throw new HyperVError(
      Code.CREDENTIAL_UNAVAILABLE,
      `无法读取本地凭据文件 ${configFilePath(env)}：${/** @type {Error} */ (error).message}`,
    )
  }
}

/**
 * @typedef {{ username: string, secret: string }} GuestCredential
 */

/**
 * @param {any} _ctx unused; kept so every tool call site passes the same shape
 * @param {string} vm
 * @returns {Promise<GuestCredential|null>}
 */
export async function readCredential(_ctx, vm) {
  const name = typeof vm === 'string' ? vm.trim() : ''
  if (name.length === 0) return null

  const document = await loadDocument()
  const entry = document.vms[name]
  if (!entry || typeof entry.username !== 'string' || entry.username.length === 0) return null

  return {
    username: entry.username,
    secret: typeof entry.secret === 'string' ? entry.secret : '',
  }
}

/**
 * Store a credential. An empty `secret` is valid and means "this account has no password".
 *
 * @param {any} _ctx unused; kept so every tool call site passes the same shape
 * @param {string} vm
 * @param {string} username
 * @param {string} secret
 * @returns {Promise<string>} the file written
 */
export async function saveCredential(_ctx, vm, username, secret) {
  const name = vm.trim()
  await modifyConfig((document) => {
    document.vms[name] = {
      username,
      secret: typeof secret === 'string' ? secret : '',
    }
    return document
  })
  return configFilePath()
}

/**
 * @param {any} _ctx unused; kept so every tool call site passes the same shape
 * @param {string} vm
 * @returns {Promise<boolean>} true when a credential was removed
 */
export async function clearCredential(_ctx, vm) {
  const name = typeof vm === 'string' ? vm.trim() : ''
  if (name.length === 0) return false

  let existed = false
  await modifyConfig((document) => {
    existed = Object.prototype.hasOwnProperty.call(document.vms, name)
    delete document.vms[name]
    return document
  })
  return existed
}

/**
 * Map of VM name -> true for every VM this plugin holds a credential for.
 * Reads usernames only, never secrets.
 *
 * A damaged file yields an empty map rather than an error: listing VMs must keep working
 * so the caller can still see the machine's state, and the error belongs to the operation
 * that actually needed the credential.
 *
 * @param {any} _ctx unused; kept so every tool call site passes the same shape
 * @returns {Promise<Map<string, boolean>>}
 */
export async function credentialStatuses(_ctx) {
  const result = new Map()
  let document
  try {
    document = (await readConfig()).document
  } catch {
    return result
  }
  for (const name of Object.keys(document.vms)) result.set(name, true)
  return result
}
