# 架构与实现要点

> 面向维护者。用户文档见 [README](../README.md)。English: [architecture.en.md](architecture.en.md)
> 本文只记录**为什么这样做**和**哪些地方会咬人**，不重复 README 里的工具说明。

---

## 1. 整条链路

DSH 通过 **两级提权 + 一条 VMBus 通道** 在 Hyper-V 虚拟机内执行管理员命令：

```
DSH 会话（受限令牌，非管理员）
  └─① 静默提权 → 宿主管理员 powershell.exe
       └─② Hyper-V API → PowerShell Direct（VMBus）
            └─③ Guest Session 0（完整管理员令牌，无 UAC）
```

两个容易忽略的事实：

- **DSH 的 Host plugin 本身不是管理员**。未提权时 `Get-VM` 直接报"你没有完成此任务所需的权限"，所以提权不是可选项，是链路的第一跳。
- **进入 Guest 后权限反而更强**。PowerShell Direct 拿到的是完整管理员令牌，没有 UAC 门槛——比在本机手动操作更宽松。这也是为什么插件只需要 Guest 的账户凭据，不需要 Guest 侧的 UAC 配合。

---

## 2. 模块职责

| 文件 | 职责 |
|---|---|
| `index.js` | 插件入口：读取并校验配置、探测环境、创建 logger 与执行器、注册 8 个工具 |
| `src/preflight.js` | 环境自检：PowerShell 路径与版本、UAC 策略、管理员组、Hyper-V 可用性、会话交互性 |
| `src/executor.js` | `OneShotExecutor`：提权执行任意脚本，结果经临时文件回传 |
| `src/guest-script.js` | 生成三类脚本：客机执行、生命周期、以及 `vmGate` 前置闸门 |
| `src/credentials.js` | 凭据读写，封装本地配置文件 |
| `src/local-config.js` | 路径解析（`$DSH_HOME` → `local-plugins-data/<plugin>/`）与原子写入 |
| `src/local-log.js` | 按天追加的操作日志，同时镜像进 DSH host 日志 |
| `src/tools/*.js` | 8 个工具的定义与参数校验 |
| `src/errors.js` | 错误码与分层判定（见 §4） |

---

## 3. 提权执行器：两个必须知道的约束

### 3.1 超时只能在提权进程内部计时

外层 launcher 运行在**过滤令牌**下（中等完整性），而 `Start-Process -Verb RunAs` 启动的是**高完整性**进程。两者之间：

- `$p.Kill()` → Access denied
- `taskkill /PID <pid> /T /F` → Access denied

**中等完整性进程无法终止高完整性进程**，这是 Windows 的强制约束，不是权限配置问题。

所以 `hyperv_host_exec` 的做法是：提权脚本内部用 `[PowerShell]::Create()` 起一个嵌套 runspace，`WaitOne(timeout)` 到点就 `Stop()`——自己停自己。外层 launcher 的等待预算放宽到 `timeout + 30s`，保证它还在等的时候内层已经收尾。

如果反过来做（外层掐内层），结果是：命令超时了但进程还活着，继续在后台跑，直到自己结束。

### 3.2 脚本内容走 Base64，不走拼接

用户脚本文本以 UTF-8 Base64 传入，在提权进程内解码后 `[ScriptBlock]::Create`。

不用 here-string 拼接的原因：一行以 `'@` 结尾的用户代码会提前终止 here-string；不用插值字符串的原因：中文、引号、`$` 都会被 PowerShell 的解析规则改写。Base64 里没有任何元字符。

客机侧同理：命令与工作目录都以 Base64 传给 `Invoke-Command`。

---

## 4. 错误分层判定（本插件的核心设计）

**不使用错误消息文本做判定。** Windows 的错误消息是本地化字符串，换一种系统语言就完全不同，匹配必然失效。

按下列顺序逐层排除，每层只用语言无关信号：

| 层 | 判定手段 | 产物 |
|---|---|---|
| L1 | 本地 `config.json` 是否有该 VM 的凭据 | `NEED_CREDENTIAL` |
| L2 | preflight：Hyper-V / 提权能力 / 交互桌面 | `HYPERV_UNAVAILABLE` / `ELEVATION_UNAVAILABLE` |
| L3 | `Get-VM` 是否返回对象 | `VM_NOT_FOUND` |
| L4 | `VM.State` 枚举值 | `VM_NOT_RUNNING`（可自愈：自动 Start-VM） |
| L5 | **`VM.Heartbeat` 枚举值** | **`GUEST_UNAVAILABLE`** |
| L6 | 提权进程退出码 / 是否被取消 | `ELEVATION_DENIED` |
| L7 | `Invoke-Command` 的异常**类型名** | `AUTH_FAILED` / `GUEST_ERROR` |

### L5 为什么必须存在

`Invoke-Command -VMName` 在「客机根本没装系统」和「密码错了」两种情况下抛出的是**同一类异常**（`PSDirectException`），仅凭异常类型无法区分。

早期版本缺这一层，后果是：新建一台没装系统的 VM → 报「密码错误」→ 并且**自动删掉了用户存好的正确凭据**。

现在先用心跳把两种情况分开：

- `Heartbeat ∈ {NoContact, Lost, Error}` → `GUEST_UNAVAILABLE`，**保留凭据**，提示"这不是密码问题"
- 心跳正常但连接被拒 → 才是 `AUTH_FAILED`，清除凭据

### 心跳的保守解释

只有明确落在 `{NoContact, Lost, Error}` 才判定客机不可用。`Disabled` / `Unknown` / 空值一律放行去尝试连接——心跳服务被关闭不代表 PowerShell Direct 不可用，宁可尝试也不要误判。

---

## 5. 凭据与日志为什么不进 DSH 全局库

### 5.1 三个理由，第二个是硬伤

早期实现把凭据存进 `ctx.credentials` 的 record。迁走的直接原因：

1. **VM 名不是合法凭据键**。全局 `.credentials.yaml` 要求 record key 每一段匹配 `/^[a-z][a-z0-9-]*$/`，而 VM 名由用户决定（`MyVM`、`Win11-测试` 都合法却不是合法键段）。
2. **一条非法键会让 DSH 起不来**。该文档在启动时逐条校验，一条非法键就让整个 `credentials` 插件激活失败，连带十余个依赖插件等待服务，DSH 卡在启动。这是实际发生过的故障。
3. **空密码必须能存**。凭据服务的「引用（ref）」半边拒绝空值。

迁移后的位置：

```
%DSH_HOME%\local-plugins-data\dsh-ht-better-hyperv\
├── config.json
└── logs\hyperv-YYYY-MM-DD.log
```

`config.json` 是明文 JSON，用「临时文件 + rename」原子替换，进程内写入串行化。

### 5.2 日志记录什么、不记录什么

**记录**：虚拟机名、用户名、`hasPassword` 布尔、退出码、耗时、输出长度、工作目录、错误码。

**不记录**：密码本身、命令正文（可能含密码）。

清除凭据是**静默且破坏性**的动作，因此 `VM_NOT_FOUND` 与 `AUTH_FAILED` 两条路径都会写 `WARN` 日志——「凭据为什么没了」是事后最需要回答的问题。

日志写入失败会被吞掉：日志问题不该让一次正常的虚拟机操作变成失败。

---

## 6. 已实测的边界

以下都在真机（Windows 11 26H2 / build 26300，宿主机 + 两台 Hyper-V 虚拟机）上验证过：

| 场景 | 结果 |
|---|---|
| 宿主机提权执行 `Get-VMHostPartitionableGpu` | 返回两块可分区 GPU |
| 客机执行，客机原本关机 | 自动开机 → 等心跳 → 执行 → 返回 cwd |
| 客机已通电但无操作系统 | `GUEST_UNAVAILABLE`，凭据保留（用临时空 VM 验证） |
| 密码故意写错 | `AUTH_FAILED`，凭据清除，日志留痕 |
| VM 名不存在 | `VM_NOT_FOUND`，凭据清除，日志留痕 |
| 重启（shutdown → Off → start → Running） | 正常 |
| VM 名含中文与大写字母 | 正常存取（`Win11-测试`） |
| 提权脚本超时 | 提权进程内部停止，无残留进程 |
| 脚本含 `'@`、中文、引号、`$` | 原样往返 |
| 超大输出 | 200 000 字符截断并标注省略量 |

### 未验证 / 已知缺口

- 无自动化测试，改动后需人工重跑上述清单
- 多 VM 并发调用未测（工具声明 `isConcurrencySafe: false`，理论上会被宿主串行化）
- `ELEVATION_DENIED` 未实测——本机 UAC 静默（`ConsentPromptBehaviorAdmin=0`），触发不了

---

## 7. 尚未实现

| 项 | 影响 |
|---|---|
| `PersistentExecutor`（常驻提权管道） | 每次调用仍有 2–6 秒的进程启动开销 |
| 客机交互式执行（Session 1） | 目前所有客机命令跑在 Session 0，GUI 窗口用户看不见 |
| Linux 客机支持 | PowerShell Direct 支持 Linux，但本插件只处理 Windows |

