/**
 * `hyperv_credential_set` / `hyperv_credential_clear`.
 *
 * Credentials are written to this plugin's own local configuration file, which the
 * caller is told about so a hand edit and a tool write refer to the same thing.
 *
 * The setter never echoes the password back. An omitted or empty `password` is a
 * deliberate value here — it means the guest account genuinely has no password — so it
 * is stored as an empty string rather than treated as "missing".
 */
import { clearCredential, credentialsFile, saveCredential } from '../credentials.js'
import { Code, HyperVError } from '../errors.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

export function registerCredentialTools(ctx, runtime) {
  ctx.tools.register({
    name: 'hyperv_credential_set',
    description:
      'Store the guest administrator username and password for a Hyper-V virtual machine. '
      + 'Omit password (or pass an empty string) when the guest account has no password. '
      + 'The password is never returned or logged by this tool; it is written to this plugin\'s '
      + 'local configuration file under the harness home, so it survives restarts without '
      + 'touching the shared credential store. Ask the user once, store it, and reuse it — '
      + 'do not re-ask on every run.',
    parameters: {
      type: 'object',
      properties: {
        vm: {
          type: 'string',
          description: 'Name of the Hyper-V virtual machine.',
        },
        username: {
          type: 'string',
          description: 'Guest account name. Must be a local administrator inside the guest.',
        },
        password: {
          type: 'string',
          description:
            'Guest account password. Omit or pass an empty string when the account has no password.',
        },
      },
      required: ['vm', 'username'],
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      const username = typeof input.username === 'string' ? input.username.trim() : ''
      if (!vm) throw new HyperVError(Code.GUEST_ERROR, '参数 vm 不能为空。')
      if (!username) throw new HyperVError(Code.GUEST_ERROR, '参数 username 不能为空。')

      const secret = typeof input.password === 'string' ? input.password : ''
      const file = await saveCredential(ctx, vm, username, secret)

      // Logged: which VM, which account, and whether a password exists at all — never the
      // password itself.
      runtime?.logger?.info?.('credential.set', { vm, username, hasPassword: secret.length > 0, file })

      const shape = secret.length > 0 ? '已保存密码' : '空密码'
      return `已为 ${vm} 保存凭证：用户 ${username}（${shape}）。\n写入位置：${file}`
    },
  })

  ctx.tools.register({
    name: 'hyperv_credential_clear',
    description:
      'Delete the stored guest credential for a Hyper-V virtual machine. '
      + 'Use it when rotating credentials or when a stored credential is known to be wrong.',
    parameters: {
      type: 'object',
      properties: {
        vm: {
          type: 'string',
          description: 'Name of the Hyper-V virtual machine.',
        },
      },
      required: ['vm'],
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const vm = typeof input.vm === 'string' ? input.vm.trim() : ''
      if (!vm) throw new HyperVError(Code.GUEST_ERROR, '参数 vm 不能为空。')

      const existed = await clearCredential(ctx, vm)
      runtime?.logger?.info?.('credential.clear', { vm, existed })
      return existed
        ? `已清除 ${vm} 的凭证（${credentialsFile()}）。`
        : `${vm} 本来就没有保存凭证。`
    },
  })
}
