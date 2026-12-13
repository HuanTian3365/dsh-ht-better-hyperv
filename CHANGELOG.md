# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的结构，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.1] - 2026-12-14

### 修复

- **英文 README 现在会随包发布**：`files` 补上 `README.en.md`，此前 npm 包里只有中文 README。

### 文档

- 中英两份 README 按项目 README 规范重排：开头层（标题、徽标、一句话、文档跳转）与正文分节（关于项目、如何开始、如何使用、功能概览、项目授权、赞助作者）。
- 新增 `assets/wechat.png`、`assets/alipay.jpg` 两张赞助二维码，README 用仓库内相对路径引用。

## [0.1.0] - 2026-11-28

首个公开版本。8 个工具，宿主机与客机两套执行通道，本地凭据与操作日志。

### 新增

- **虚拟机发现**：`hyperv_vm_list` 输出电源状态、代次、CPU/内存、**客机心跳**与凭据状态
- **电源控制**：`hyperv_vm_start` / `hyperv_vm_stop` / `hyperv_vm_restart`，`stop` 区分 `shutdown` 与 `turnoff`
- **客机执行**：`hyperv_exec` 通过 PowerShell Direct 在客机内以管理员身份执行，输出原样返回，支持 `workingDirectory` 并在结果中回报实际目录
- **宿主机提权执行**：`hyperv_host_exec` 在宿主机上以管理员身份执行任意 PowerShell，覆盖 `Get-VMHost*`、GPU 分区、VHD 操作、导入导出等需要宿主管理员的操作
- **凭据管理**：`hyperv_credential_set` / `hyperv_credential_clear`，支持空密码
- **环境自检**：PowerShell 位置与版本、UAC 策略、管理员组成员、Hyper-V 可用性、会话交互性，全部运行时探测
- **错误分层判定**：按语言无关信号分七层排除，包含客机心跳层
- **操作日志**：按天滚动，记录耗时、退出码、错误码，不记录密码与命令正文
- **配置校验**：非法值回落默认并写日志，未知配置键上报

### 设计要点

- 虚拟机名不再需要满足凭据键的字符集限制（`MyVM`、`Win11-测试` 均可）
- 凭据存放在插件自己的 `config.json`，与 DSH 全局凭据库隔离，杜绝「一条非法键导致 DSH 无法启动」
- 提权超时由提权进程内部计时——中等完整性进程无法终止高完整性子进程，外部掐断必然失败
- 客机脚本以 Base64 传递，避免 here-string 截断与中文/引号转义问题

### 已知限制

- `hyperv_exec` 仅支持 Windows 客机
- 客机必须已安装操作系统，否则只能使用列表、电源控制与 `hyperv_host_exec`
- `hyperv_exec` 的超时不中断客机内已启动的命令
- 客机内命令运行于 Session 0，GUI 不可见
- 每次调用仍有 2–6 秒的提权进程启动开销；常驻管道与交互式执行尚未实现
- 无自动化测试，改动后需人工重跑实测清单
