<div align="center">

# dsh-ht-better-hyperv

[![npm](https://img.shields.io/npm/v/@huantian%2Fdsh-ht-better-hyperv?logo=npm&label=npm)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)
[![downloads](https://img.shields.io/npm/dm/@huantian%2Fdsh-ht-better-hyperv?label=downloads)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)
[![license](https://img.shields.io/npm/l/@huantian%2Fdsh-ht-better-hyperv)](LICENSE)
[![release](https://img.shields.io/github/v/release/HuanTian3365/dsh-ht-better-hyperv?label=release)](https://github.com/HuanTian3365/dsh-ht-better-hyperv/releases)
[![platform](https://img.shields.io/badge/platform-Windows-0078D4?logo=windows&logoColor=white)](https://learn.microsoft.com/virtualization/hyper-v-on-windows/)
[![node](https://img.shields.io/node/v/@huantian%2Fdsh-ht-better-hyperv)](https://www.npmjs.com/package/@huantian/dsh-ht-better-hyperv)

让 DSH 的 agent 直接操作 Hyper-V 虚拟机：查看状态、控制开关机、在宿主机上提权执行、在客机内执行命令。

[English](README.en.md) · [更新日志](CHANGELOG.md) · [架构文档](docs/architecture.md)

</div>

## 关于项目

DSH 跑在 Windows 上时，想动 Hyper-V 一般得自己开管理员 PowerShell、拼 `Get-VM`，再想办法把命令送进客机。这个插件把这几步收成 8 个 `hyperv_*` 工具，agent 在对话里直接调用。

不需要额外装 MCP server，不需要写 skill，也不需要每次对话重新提供凭据。

## 如何开始

### 方式一：从 npm 安装（推荐）

```sh
dsh plugin --profile <profile> add @huantian/dsh-ht-better-hyperv
```

`<profile>` 换成你的 profile 名（Desktop 版是 `desktop`，命令行 `dsh web` 通常是 `web`）。

预构建包，装完即用，不触发构建授权。

### 方式二：从 GitHub 安装

```sh
dsh plugin --profile <profile> add github:HuanTian3365/dsh-ht-better-hyperv
```

适合想跟进最新提交的情况，装的是源码。

### 方式三：本地源码（link 安装，改代码即时生效）

```sh
dsh plugin --profile <profile> add link:<本仓库绝对路径>
```

适合开发调试：源码与运行环境共用一份，改动后重载插件即可。

> ⚠️ link 安装后插件会被目录监视占用，**无法直接重命名该目录**。要改路径，先卸载再移动再安装。

### 安装后

在 **设置 → 插件** 里确认 `dsh-ht-better-hyperv` 已启用。工具会立刻出现在 agent 的工具列表里，无需重启。

## 如何使用

### 配置

写在 profile 的 `cordis.patch.yml`：

```yaml
- id: dsh-ht-better-hyperv
  config:
    elevateTimeoutMs: 120000   # 提权进程等待上限（毫秒），默认 90000，不得小于 5000
    keepScripts: false         # 保留临时提权脚本以便排查，默认 false
```

非法值会在激活时回落默认并写入日志；未知配置键也会被报告。

本插件**不声明 `Config` schema**：它以 `link:` 方式安装在 profile 之外，`@deepseek-ai/schemastery` 无法从其目录解析，没有构造 schema 的工具。为两个字段往依赖树加包不值得，因此改为激活时自行校验。代价是 DSH 设置界面里看不到这两项。

### 典型任务

典型的一次任务：

```text
1. hyperv_vm_list()                          → 看有哪些 VM、心跳状态、有没有凭据
2. hyperv_credential_set(vm="MyVM", username="Administrator")   → 首次配置（密码可为空）
3. hyperv_exec(vm="MyVM", command="Get-Date")            → 在客机里执行
4. hyperv_vm_stop(vm="MyVM", mode="shutdown")            → 用完关机
```

宿主机侧的操作走另一个工具：

```text
hyperv_host_exec(command="Get-VMHostPartitionableGpu")
hyperv_host_exec(command="Get-VM | Select Name, State, Heartbeat")
```

`hyperv_exec` 会自动启动关机的虚拟机，并等待客机心跳就绪——不需要手动先 `vm_start`。

## 功能概览

| 工具 | 作用 | 需要客机 OS |
|---|---|---|
| `hyperv_vm_list` | 列出虚拟机：名称、电源状态、代次、CPU/内存、**客机心跳**、是否已存凭证 | ❌ |
| `hyperv_vm_start` / `hyperv_vm_stop` / `hyperv_vm_restart` | 电源控制；`stop` 支持 `shutdown`（默认）与 `turnoff`（断电） | ❌ |
| `hyperv_host_exec` | 在**宿主机**上以管理员身份执行 PowerShell | ❌ |
| `hyperv_exec` | 在**客机**内以管理员身份执行 PowerShell | ✅ |
| `hyperv_credential_set` / `hyperv_credential_clear` | 保存 / 删除某台 VM 的登录凭证（支持空密码） | ❌ |

### 能力分三层：取决于「是否需要客机操作系统」

电源状态 `Running` 不等于系统在运行。**新建但还没装系统的虚拟机、正在开机的虚拟机、系统崩溃的虚拟机**，都仍然可以列出状态、开关机、修改配置；只有 `hyperv_exec` 需要客机里真的有一个活着的系统。

### 两个执行工具的区别

| | `hyperv_host_exec` | `hyperv_exec` |
|---|---|---|
| 在哪跑 | 宿主机 | 客机 |
| 权限 | 提权到宿主管理员 | 客机内完整管理员（无 UAC） |
| 需要客机系统 | 否 | **是** |
| `workingDirectory` | 支持，默认用户主目录，**输出中回报实际目录** | 支持，未指定时继承远程会话目录，并回报实际目录 |
| 超时行为 | 在提权进程**内部**计时，到点真正停止脚本 | 只限制宿主等待，**客机里的命令会继续跑完** |
| 输出上限 | 200 000 字符，超出保留头尾并标注省略量 | 不截断 |

超时差异不是缺陷：宿主机脚本由本插件启动，可以自己掐；客机命令跑在另一台机器里，宿主放弃等待不能撤销它。

## 工作方式

DSH 通过 **两级提权 + 一条 VMBus 通道** 在虚拟机内执行命令：

```
DSH 会话（受限令牌）
  └─① 静默提权 → 宿主管理员 powershell.exe
       └─② Hyper-V API → PowerShell Direct（VMBus）
            └─③ Guest Session 0（完整管理员令牌，无 UAC）
```

客机是否可用由 **Heartbeat** 判断，而不是电源状态：

| Heartbeat | 含义 | `hyperv_exec` |
|---|---|---|
| `Ok` | 客机系统运行中 | 可以连接 |
| `NoContact` | 无响应客机：未装系统、开机中、崩溃、引导失败 | 无法连接 |
| `Lost` / `Error` | 客机系统失去响应 | 无法连接 |
| `Disabled` / `Unknown` | 心跳不可判定（如集成服务被关闭） | 仍尝试连接 |

错误按语言无关的信号分层判定，避免把「客机没起来」误诊成「密码错了」：

| 情况 | 错误码 | 凭据 |
|---|---|---|
| 虚拟机不存在 | `VM_NOT_FOUND` | 清除 |
| 虚拟机电不亮 | `VM_NOT_RUNNING` | 保留 |
| 已通电但客机无响应 | `GUEST_UNAVAILABLE` | **保留**（不是密码问题） |
| 心跳正常但登录被拒 | `AUTH_FAILED` | 清除 |

实现细节、踩过的坑、模块职责见 [`docs/architecture.md`](docs/architecture.md)。

## 权限、隐私与安全边界

这个插件做的事情比较敏感，这里把边界写清楚。

### 提权

- 插件通过 `Start-Process -Verb RunAs` 提权到宿主管理员，**不提权就无法访问 Hyper-V**
- 本机 `ConsentPromptBehaviorAdmin = 0` 时静默提权、无弹窗；其他值会弹 UAC，需要人工点「是」
- 无交互桌面（Session 0、会话断开、锁屏）时无法显示 UAC，插件会**直接报错**而不是干等超时

### `hyperv_host_exec` 的能力边界

该工具能在宿主机上以管理员身份执行**任意** PowerShell。这是功能本身，不是副作用。

约束是**约定而非代码强制**：工具描述里限定它只用于 Hyper-V 与虚拟机相关操作，但代码不做 cmdlet 白名单——白名单既容易绕过（别名、拼接、.NET 类型），又会挡住正当用法。

### 凭据

- 存在本地明文文件 `%DSH_HOME%\local-plugins-data\dsh-ht-better-hyperv\config.json`，可直接手工编辑
- **不进 DSH 的全局凭据库**，原因见 [architecture.md §5](docs/architecture.md)
- 用户在对话里直接说出密码时，该密码**已经在 session log 里**——插件只能保证存入之后不再出现在对话与工具返回值中

### 日志

- 位置：同目录 `logs\hyperv-YYYY-MM-DD.log`，按天一个文件
- 记录：VM 名、用户名、`hasPassword` 布尔、退出码、耗时、输出长度、工作目录、错误码
- **不记录**：密码本身、命令正文（可能含密码）

### 网络

**插件完全不联网**。所有操作都在本机完成。

## 重要限制

- **`hyperv_exec` 只支持 Windows 客机**。PowerShell Direct 也支持 Linux，本插件未实现。
- **客机必须先装好系统**。没装系统的 VM 只能用列表、开关机和 `hyperv_host_exec`。
- **`hyperv_exec` 超时不中断客机命令**（见上文差异表）。
- **客机内是 Session 0 后台会话**：命令能跑，但弹出的 GUI 窗口用户看不见。
- **每次调用约 2–6 秒**，因为每次都要启动一个提权进程；常驻通道尚未实现。
- **凭证失效会自动清除**：仅在判定为 `AUTH_FAILED` 时删除；`GUEST_UNAVAILABLE` 与 `VM_NOT_RUNNING` 不会清除。
- **`keepScripts: true` 会把含明文凭据的临时脚本留在系统临时目录**，仅排查时临时开启。

## 排查

| 现象 | 原因与处理 |
|---|---|
| 普通 shell 里 `Get-VM` 报"你没有完成此任务所需的权限" | 正常。宿主侧操作改用 `hyperv_host_exec` |
| `hyperv_exec` 报 `GUEST_UNAVAILABLE` | 客机没起来（未装系统 / 开机中 / 崩溃）。用 vmconnect 或远程桌面确认能登录，凭据未被删除 |
| `hyperv_exec` 报 `AUTH_FAILED` | 三种可能：密码错、账户不在 Guest 的 Administrators 组、或空密码但 Guest 未放开 `LimitBlankPasswordUse`。凭据已被清除，需重新提供 |
| 空密码连不上 | 在客机内执行：<br>`Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa' -Name LimitBlankPasswordUse -Value 0`<br>`Restart-Service WinRM`<br>⚠️ 先放开策略、再清空密码，顺序反了会立刻失去远程通道 |
| 提权弹 UAC 被拒 | 检查 `ConsentPromptBehaviorAdmin`；或在 DSH 启动时就用管理员身份 |
| 报"找不到可用的 PowerShell" | 插件优先用 Windows PowerShell 5.1（Hyper-V 是它的模块）；两者都没有则报此错 |
| 工具完全没出现 | 在 **设置 → 插件** 里确认已启用；查看 `%DSH_HOME%\logs\desktop-next.log` |

日志里能查到每次调用的耗时、退出码与错误码，排查时先看 `logs\hyperv-*.log`。

## 反馈与贡献

- 问题与建议：[GitHub Issues](https://github.com/HuanTian3365/dsh-ht-better-hyperv/issues)
- 本插件的文档分两份：README（用户向）与 [docs/architecture.md](docs/architecture.md)（维护者向，另有 [English 版](docs/architecture.en.md)）

## 项目授权

MIT，见 [LICENSE](LICENSE)。

## 赞助作者

如果这个插件省了你的时间，欢迎请作者喝杯咖啡。

微信：扫码即可转账。

![微信收款码](assets/wechat.png)

支付宝：扫码即可转账。

![支付宝收款码](assets/alipay.jpg)
