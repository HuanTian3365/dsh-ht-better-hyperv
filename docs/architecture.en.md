# Architecture and implementation notes

> For maintainers. User documentation lives in [README](../README.en.md). 中文版：[architecture.md](architecture.md)
> This document records **why it is built this way** and **where it will bite**; it does not repeat the tool descriptions from the README.

---

## 1. The whole chain

DSH runs administrator commands inside a Hyper-V virtual machine through **two levels of elevation plus a single VMBus channel**:

```
DSH session (restricted token, not an administrator)
  └─① silent elevation → host administrator powershell.exe
       └─② Hyper-V API → PowerShell Direct (VMBus)
            └─③ Guest Session 0 (full administrator token, no UAC)
```

Two facts that are easy to miss:

- **The DSH Host plugin is not an administrator itself.** Unelevated, `Get-VM` fails outright with "You do not have the permission required to complete this task", so elevation is not an option — it is the first hop of the chain.
- **Privileges are actually stronger once inside the guest.** PowerShell Direct hands back a full administrator token with no UAC gate in the way — looser than operating manually on the host. That is also why the plugin needs only the guest's account credentials and no UAC cooperation on the guest side.

---

## 2. Module responsibilities

| File | Responsibility |
|---|---|
| `index.js` | Plugin entry: read and validate configuration, probe the environment, create the logger and executor, register the eight tools |
| `src/preflight.js` | Environment self-check: PowerShell path and version, UAC policy, administrator group, Hyper-V availability, session interactivity |
| `src/executor.js` | `OneShotExecutor`: runs an arbitrary script elevated, returning the result through a temporary file |
| `src/guest-script.js` | Generates the three script kinds: guest execution, lifecycle, and the `vmGate` pre-flight gate |
| `src/credentials.js` | Credential read/write, wrapping the local configuration file |
| `src/local-config.js` | Path resolution (`$DSH_HOME` → `local-plugins-data/<plugin>/`) and atomic writes |
| `src/local-log.js` | Operations log appended per day, mirrored into the DSH host log |
| `src/tools/*.js` | Definitions and argument validation for the eight tools |
| `src/errors.js` | Error codes and layered classification (see §4) |

---

## 3. The elevation executor: two constraints you must know

### 3.1 A timeout can only be measured inside the elevated process

The outer launcher runs under a **filtered token** (medium integrity), while `Start-Process -Verb RunAs` spawns a **high-integrity** process. Between the two:

- `$p.Kill()` → Access denied
- `taskkill /PID <pid> /T /F` → Access denied

**A medium-integrity process cannot terminate a high-integrity process.** That is a Windows hard constraint, not a permissions misconfiguration.

So `hyperv_host_exec` does the opposite of the obvious thing: inside the elevated script, `[PowerShell]::Create()` spins up a nested runspace and `WaitOne(timeout)` calls `Stop()` when the budget expires — it stops itself. The outer launcher's wait budget is relaxed to `timeout + 30s`, which guarantees the inner process has already finished while the outer one is still waiting.

Doing it the other way round (the outer process killing the inner one) gives you exactly the failure it looks like it prevents: the command has timed out but the process is still alive, running in the background until it finishes on its own.

### 3.2 Script bodies travel as Base64, never as string concatenation

User script text is passed in as UTF-8 Base64 and decoded inside the elevated process with `[ScriptBlock]::Create`.

Here-strings are avoided because a single line of user code ending in `'@` terminates the here-string early. Interpolated strings are avoided because Chinese characters, quotes and `$` are all rewritten by PowerShell's own parsing rules. Base64 contains no metacharacters at all.

The guest side is the same: both the command and the working directory are handed to `Invoke-Command` as Base64.

---

## 4. Layered error classification (the core design of this plugin)

**Error message text is never used for classification.** Windows error messages are localised strings; change the system language and they read completely differently, so matching them is bound to break.

The layers below are excluded in order, and each one uses language-independent signals only:

| Layer | Signal | Outcome |
|---|---|---|
| L1 | Does the local `config.json` hold credentials for this VM | `NEED_CREDENTIAL` |
| L2 | preflight: Hyper-V / elevation capability / interactive desktop | `HYPERV_UNAVAILABLE` / `ELEVATION_UNAVAILABLE` |
| L3 | Does `Get-VM` return an object | `VM_NOT_FOUND` |
| L4 | The `VM.State` enum value | `VM_NOT_RUNNING` (self-healing: starts the VM automatically) |
| L5 | **The `VM.Heartbeat` enum value** | **`GUEST_UNAVAILABLE`** |
| L6 | Elevated process exit code / whether it was cancelled | `ELEVATION_DENIED` |
| L7 | The **type name** of the `Invoke-Command` exception | `AUTH_FAILED` / `GUEST_ERROR` |

### Why L5 has to exist

`Invoke-Command -VMName` throws the **same exception type** (`PSDirectException`) both when the guest has no operating system installed and when the password is wrong. The exception type alone cannot tell the two apart.

Early versions were missing this layer, and the consequence was: create a new VM with no OS → the plugin reports "wrong password" → and **silently deletes the correct credentials the user had stored**.

Heartbeat now separates the two cases up front:

- `Heartbeat ∈ {NoContact, Lost, Error}` → `GUEST_UNAVAILABLE`, **credentials kept**, with a message saying this is not a password problem
- Heartbeat healthy but the connection refused → only then `AUTH_FAILED`, credentials cleared

### A conservative reading of heartbeats

A guest is judged unavailable only when the heartbeat falls explicitly in `{NoContact, Lost, Error}`. `Disabled`, `Unknown` and empty values are all let through to an actual connection attempt — the heartbeat service being switched off does not mean PowerShell Direct is unavailable, and trying is better than guessing wrong.

---

## 5. Why credentials and logs stay out of the DSH-wide store

### 5.1 Three reasons, the second is the fatal one

Early versions stored credentials in a `ctx.credentials` record. The reasons for moving them out:

1. **A VM name is not a valid credential key.** The global `.credentials.yaml` requires every record key segment to match `/^[a-z][a-z0-9-]*$/`, while VM names are chosen by the user (`MyVM` and `Win11-测试` are both legitimate names and neither is a legitimate key segment).
2. **One invalid key stops DSH from starting.** That document is validated entry by entry at startup, so a single invalid key makes the whole `credentials` plugin fail to activate, a dozen dependent plugins are left waiting for a service, and DSH hangs during start. This failure actually happened.
3. **An empty password has to be storable.** The "ref" half of the credential service refuses empty values.

Where they live after the move:

```
%DSH_HOME%\local-plugins-data\dsh-ht-better-hyperv\
├── config.json
└── logs\hyperv-YYYY-MM-DD.log
```

`config.json` is plain-text JSON, replaced atomically through "temporary file + rename", with writes serialised inside the process.

### 5.2 What the log records, and what it does not

**Recorded**: VM name, username, the `hasPassword` boolean, exit code, duration, output length, working directory, error code.

**Not recorded**: the password itself, or the command body (which may contain a password).

Clearing credentials is a **silent and destructive** action, which is why both the `VM_NOT_FOUND` and `AUTH_FAILED` paths write a `WARN` entry — "why did the credentials disappear" is the question that most needs an answer after the fact.

Failed log writes are swallowed: a logging problem must not turn an otherwise normal VM operation into a failure.

---

## 6. Boundaries verified on real hardware

All of the following were verified on real hardware (Windows 11 26H2 / build 26300, host plus two Hyper-V virtual machines):

| Scenario | Result |
|---|---|
| Host-side elevated `Get-VMHostPartitionableGpu` | Returns two partitionable GPUs |
| Guest execution while the guest was powered off | Starts it automatically → waits for heartbeat → executes → returns the cwd |
| Guest powered on with no operating system | `GUEST_UNAVAILABLE`, credentials kept (verified with a temporary empty VM) |
| Password deliberately wrong | `AUTH_FAILED`, credentials cleared, logged |
| VM name does not exist | `VM_NOT_FOUND`, credentials cleared, logged |
| Restart (shutdown → Off → start → Running) | Works |
| VM name containing Chinese characters and uppercase letters | Stored and retrieved correctly (`Win11-测试`) |
| Elevated script timeout | Stopped inside the elevated process, no leftover processes |
| Script containing `'@`, Chinese characters, quotes, `$` | Round-trips unchanged |
| Very large output | Truncated at 200 000 characters with the omitted amount stated |

### Unverified / known gaps

- No automated tests; the checklist above must be re-run by hand after a change
- Concurrent calls across several VMs are untested (the tools declare `isConcurrencySafe: false`, so in theory the host serialises them)
- `ELEVATION_DENIED` is untested — UAC is silent on this machine (`ConsentPromptBehaviorAdmin=0`) and it cannot be triggered here

---

## 7. Not implemented yet

| Item | Impact |
|---|---|
| `PersistentExecutor` (a long-lived elevated pipe) | Every call still pays 2–6 seconds of process startup |
| Interactive guest execution (Session 1) | All guest commands currently run in Session 0, so GUI windows are invisible to the user |
| Linux guest support | PowerShell Direct supports Linux, but this plugin handles Windows only |
