<div align="center">

# dsh-ht-better-hyperv

[![npm](https://img.shields.io/npm/v/@huantian%2Fdsh-ht-better-hyperv?logo=npm&label=npm)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)
[![downloads](https://img.shields.io/npm/dm/@huantian%2Fdsh-ht-better-hyperv?label=downloads)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)
[![license](https://img.shields.io/npm/l/@huantian%2Fdsh-ht-better-hyperv)](LICENSE)
[![release](https://img.shields.io/github/v/release/HuanTian3365/dsh-ht-better-hyperv?label=release)](https://github.com/HuanTian3365/dsh-ht-better-hyperv/releases)
[![platform](https://img.shields.io/badge/platform-Windows-0078D4?logo=windows&logoColor=white)](https://learn.microsoft.com/virtualization/hyper-v-on-windows/)
[![node](https://img.shields.io/node/v/@huantian%2Fdsh-ht-better-hyperv)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)

Drive Hyper-V virtual machines straight from a DSH agent: list state, control power, run elevated PowerShell on the host, and run administrator PowerShell inside a guest.

[中文](README.md) · [Changelog](CHANGELOG.md) · [Architecture](docs/architecture.en.md)

</div>

## About

On Windows, driving Hyper-V normally means opening an administrator PowerShell, assembling `Get-VM` calls by hand, and finding a way to push commands into the guest. This plugin collapses those steps into eight `hyperv_*` tools the agent calls directly from a conversation.

There is no MCP server to install, no skill to write, and no credential to re-enter for every session.

## Getting started

### From npm (recommended)

```sh
dsh plugin --profile <profile> add @huantian/dsh-ht-better-hyperv
```

Replace `<profile>` with your profile name (`desktop` for the Desktop app, usually `web` for the `dsh web` CLI).

Prebuilt, so it installs without a build-approval step.

### From GitHub

```sh
dsh plugin --profile <profile> add github:HuanTian3365/dsh-ht-better-hyperv
```

Use this to track the latest commit; it installs from source.

### From a local checkout (link install, edits take effect immediately)

```sh
dsh plugin --profile <profile> add link:<absolute-path-to-this-repo>
```

For development: source and runtime share one directory, so a code change only needs a plugin reload.

> ⚠️ A link install keeps the directory under a file watcher, so the directory **cannot be renamed** afterwards. To move it, uninstall, move, then reinstall.

### After installing

Confirm the plugin is enabled under **Settings → Plugins**. The tools appear in the agent's tool list immediately, no restart needed.

## Usage

### Configuration

In the profile's `cordis.patch.yml`:

```yaml
- id: dsh-ht-better-hyperv
  config:
    elevateTimeoutMs: 120000   # elevated-process wait ceiling in ms; default 90000, minimum 5000
    keepScripts: false         # keep temporary elevated scripts for debugging; default false
```

Invalid values fall back to the default and are logged; unknown keys are reported too.

The plugin deliberately ships **no `Config` schema**: installed as a `link:` package outside the profile, `@deepseek-ai/schemastery` does not resolve from its directory. Rather than add a dependency for two fields, the same validation runs at activation — with the side effect that these two settings do not appear in the DSH settings UI.

### A typical task

```text
1. hyperv_vm_list()
2. hyperv_credential_set(vm="MyVM", username="Administrator")   # once; password may be blank
3. hyperv_exec(vm="MyVM", command="Get-Date")
4. hyperv_vm_stop(vm="MyVM", mode="shutdown")
```

Host-side work uses the other tool:

```text
hyperv_host_exec(command="Get-VMHostPartitionableGpu")
hyperv_host_exec(command="Get-VM | Select Name, State, Heartbeat")
```

`hyperv_exec` starts a powered-off VM by itself and waits for the guest heartbeat — no manual `vm_start` step.

## Features

| Tool | What it does | Needs a guest OS |
|---|---|---|
| `hyperv_vm_list` | List VMs with power state, generation, CPU/memory, **guest heartbeat**, and whether a credential is stored | ❌ |
| `hyperv_vm_start` / `hyperv_vm_stop` / `hyperv_vm_restart` | Power control; `stop` takes `shutdown` (default) or `turnoff` | ❌ |
| `hyperv_host_exec` | Run PowerShell **on the host** with Hyper-V administrator rights | ❌ |
| `hyperv_exec` | Run PowerShell **inside the guest** as its administrator | ✅ |
| `hyperv_credential_set` / `hyperv_credential_clear` | Store / delete a VM's guest credential (blank passwords supported) | ❌ |

### Three capability tiers

A `Running` VM is not a running operating system. A VM that was just created, has no OS installed, is still booting, or has crashed can still be **listed, powered on/off, and inspected on the host** — only `hyperv_exec` needs a live guest.

### The two execution tools

| | `hyperv_host_exec` | `hyperv_exec` |
|---|---|---|
| Runs on | Host | Guest |
| Rights | Elevated host administrator | Full guest administrator (no UAC) |
| Needs a guest OS | No | **Yes** |
| `workingDirectory` | Supported; defaults to the user profile, **reported back in the output** | Supported; inherits the remote session directory and is reported back |
| Timeout | Timed **inside** the elevated process — the script really stops | Bounds the host-side wait only — **a running guest command keeps running** |
| Output limit | 200 000 chars, head and tail kept with an omission notice | Not truncated |

The timeout difference is mechanical, not a defect: a host script is started by this plugin and can be stopped by it; a guest command runs on another machine, and abandoning the wait does not cancel it.

## How it works

DSH reaches the guest through **two elevation steps and one VMBus channel**:

```
DSH session (filtered token)
  └─① silent elevation → host administrator powershell.exe
       └─② Hyper-V API → PowerShell Direct (VMBus)
            └─③ Guest Session 0 (full administrator token, no UAC)
```

Guest availability is decided by the **Heartbeat**, not by power state:

| Heartbeat | Meaning | `hyperv_exec` |
|---|---|---|
| `Ok` | Guest OS running | Can connect |
| `NoContact` | No responsive guest: no OS installed, booting, crashed, failed to boot | Cannot connect |
| `Lost` / `Error` | Guest OS stopped responding | Cannot connect |
| `Disabled` / `Unknown` | Heartbeat inconclusive (e.g. integration service disabled) | Still attempts a connection |

Failures are classified by language-independent signals, so "no guest" is never mistaken for "wrong password":

| Situation | Code | Credential |
|---|---|---|
| VM does not exist | `VM_NOT_FOUND` | Cleared |
| VM will not power on | `VM_NOT_RUNNING` | Kept |
| Powered on but no responsive guest | `GUEST_UNAVAILABLE` | **Kept** — not a password problem |
| Heartbeat fine, login refused | `AUTH_FAILED` | Cleared |

Module layout, the pitfalls worth knowing, and the classification design live in [`docs/architecture.en.md`](docs/architecture.en.md).

## Permissions, privacy and safety

This plugin does sensitive things; here are the boundaries in plain terms.

### Elevation

- It elevates with `Start-Process -Verb RunAs`; **Hyper-V is unreachable without elevation**
- With `ConsentPromptBehaviorAdmin = 0` elevation is silent; other values show a UAC prompt that a human must accept
- Without an interactive desktop (Session 0, disconnected or locked session) UAC cannot be shown, so the plugin **fails immediately** instead of waiting out a timeout

### Scope of `hyperv_host_exec`

This tool can run **arbitrary** PowerShell on the host as administrator. That is the feature, not a side effect.

The limit is **an agreement, not an enforced control**: the tool description restricts it to Hyper-V and VM work, but there is no cmdlet allow-list — such a filter is trivially bypassed (aliases, string concatenation, .NET types) and would still reject legitimate cases.

### Credentials

- Stored in plain text at `%DSH_HOME%\local-plugins-data\dsh-ht-better-hyperv\config.json`, editable by hand
- **Not** placed in the harness-wide credential store — see [architecture.en.md §5](docs/architecture.en.md) for why
- If a user dictates a password in chat, that password is **already in the session log**; the plugin can only guarantee it does not reappear in later tool results

### Logging

- Location: `logs\hyperv-YYYY-MM-DD.log` beside the config, one file per day
- Records: VM name, username, `hasPassword` boolean, exit code, elapsed time, output length, working directory, error code
- **Never records**: the password itself, or command bodies (which may contain one)

### Network

**The plugin makes no network requests.** Everything happens locally.

## Known limitations

- **`hyperv_exec` supports Windows guests only.** PowerShell Direct also handles Linux; this plugin does not.
- **A guest OS must already be installed.** Without one, only listing, power control and `hyperv_host_exec` are available.
- **`hyperv_exec` timeouts do not interrupt guest commands** (see the comparison table above).
- **Guest commands run in Session 0**, so GUI windows they open are invisible to the user.
- **Each call costs 2–6 seconds**, because each starts an elevated process; a persistent channel is not implemented yet.
- **Credentials are cleared automatically only on `AUTH_FAILED`**; `GUEST_UNAVAILABLE` and `VM_NOT_RUNNING` keep them.
- **`keepScripts: true` leaves temporary scripts containing plain-text credentials** in the system temp directory. Use it only while debugging.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Get-VM` in a normal shell says "You do not have the required permission" | Expected. Use `hyperv_host_exec` for host-side work |
| `GUEST_UNAVAILABLE` | The guest is not up (no OS, booting, crashed). Confirm it can be logged into via vmconnect or RDP; the credential was kept |
| `AUTH_FAILED` | Three possibilities: wrong password, account not in the guest's Administrators group, or blank password while `LimitBlankPasswordUse` is still enforced. The credential was cleared; supply it again |
| Blank password rejected | Inside the guest:<br>`Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa' -Name LimitBlankPasswordUse -Value 0`<br>`Restart-Service WinRM`<br>⚠️ Relax the policy *before* clearing the password, or the remote channel is lost |
| UAC prompt declined | Check `ConsentPromptBehaviorAdmin`, or start DSH elevated |
| "No usable PowerShell executable" | The plugin prefers Windows PowerShell 5.1 (the Hyper-V module lives there); the error means neither it nor `pwsh` was found |
| Tools never appear | Confirm the plugin is enabled under **Settings → Plugins** and check `%DSH_HOME%\logs\desktop-next.log` |

Every call leaves a line in `logs\hyperv-*.log` with timing, exit code and error code — start there.

## Contributing

- Issues and suggestions: [GitHub Issues](https://github.com/HuanTian3365/dsh-ht-better-hyperv/issues)
- Documentation is split: this README for users, [`docs/architecture.en.md`](docs/architecture.en.md) for maintainers (also available [in Chinese](docs/architecture.md))

## License

MIT, see [LICENSE](LICENSE).

## Sponsor

If this plugin saved you some time, you can buy the author a coffee.

WeChat: scan the QR code to send a tip.

![WeChat payment QR code](assets/wechat.png)

Alipay: scan the QR code to send a tip.

![Alipay payment QR code](assets/alipay.jpg)
