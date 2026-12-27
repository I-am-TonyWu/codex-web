# Codex Web 2.4.0

Windows x64 用户请下载 `CodexWebTray.exe`，核对 `SHA256SUMS.txt`。等当前任务完成，退出旧托盘，再运行新版。此前自行安装过 `CodexWeb-VersionWatch` 的用户请停用或删除该计划任务，避免重复检查。

## 更新内容

- 托盘每两分钟检查同一登录会话中的 Microsoft Store 版 Codex。检测直接在后台执行，无需 PowerShell 或 Windows 计划任务。
- 确认新版桌面已运行、已注册且工具文件齐全后，两次核对 Web 后台和会话状态。正在执行、排队、等待审批、状态未知或存在其他子进程时推迟重启。
- 仅重启当前托盘管理的 Codex Web 服务。启动后核对健康接口、RPC 和实际进程路径，两次自动重启至少间隔十分钟。手动停用服务后不自动拉起。
- 可通过托盘的 `--command status` 查看 `versionWatch` 和 `versionCheckedUtc`。异常和重启记录在 `%LOCALAPPDATA%\CodexWebTray\logs\tray.log`。
- 本项目原创修改采用 [MIT + No Claude 1.0](../LICENSE)，排除 Anthropic 等许可中定义的主体。上游 MIT 代码和第三方组件保留各自许可。

## English

Download the unsigned Windows x64 executable and verify the checksum. Exit the previous tray when idle. Remove any separately installed CodexWeb-VersionWatch task. The tray checks the registered Store desktop every two minutes without a shell. Two idle checks precede a restart of the owned Web backend. Health, RPC and executable path are checked afterwards, with a ten-minute cooldown. Original project changes are under MITNC-1.0, excluding Anthropic. Upstream and third-party terms remain intact.
