# 1.6.5 — 旧版队列回执兼容与源码对齐

2026-11-23，本地构建，未发布 GitHub。验收时运行的安装副本仍为 1.6.4。

## 中文

- 修复升级兼容缺口：旧版已移除队列消息 A、但 A 的队列发送回执仍待核对时，现在会暂停同一登录、同一对话中的后续队列 B。
- 在状态查询、恢复队列和实际派发前检查未决队列回执。只使用每个发送 ID 的最新状态；已结清的旧 pending 日志行不会永久阻塞正常队列。
- 保留原有身份与访问范围。其他对话、其他登录及普通手动发送的回执不被纳入这项兼容检查。
- 显示“历史投递待核对”，包括队列已经为空的情况。缺失正文时不重造 A、不重发、不自动清理旧账本；点击继续也不能越过未决投递。
- 从保存的索引和验收补丁恢复 1.6.4 安全逻辑，再合并现工作区的其他改动；额外恢复回退的写入状态探测器及测试，并与已安装包的源映射核对。

验证：460 项网页测试通过、1 项原有跳过；17 个 HTTP 回归场景；9 个旧状态对照场景（包含归档 1.6.4 的缺陷复现）；3 个真实子进程终止断点；4 组手机/平板宽度、明暗主题与双网页界面回归；两版原生 CLI 配本地模拟模型的协议验证；47 项托盘检查和完整构建通过。

同轮接手只完成只读入口调查。当前未找到网页网关可认证并订阅的原生桌面活动宿主入口，不能宣称已实现同一活动轮次的双向输入或跨端审批。没有通过新建后台来代替原桌面宿主。

## English

- Blocks later queued messages when an older version removed message A while its queued-send receipt remains pending. The check is limited to the same authenticated scope and thread.
- Checks unresolved queued-send receipts before queue recovery and dispatch. The latest state per receipt ID is used; completed or rejected receipts do not permanently block healthy queues.
- Preserves existing access boundaries. Receipts from other threads, other login scopes, and ordinary manual sends are excluded from this compatibility check.
- Shows a historical delivery warning even when the queue is empty. Missing message bodies are not reconstructed, resent, or silently cleared.
- Restores verified 1.6.4 safety code before merging unrelated workspace changes, with additional writer-probe recovery verified against the installed build's source map.

Validation: 460 web tests passed, one existing skip; 17 HTTP regressions; nine legacy-state comparisons including reproduction against archived 1.6.4; three real subprocess termination checkpoints; four responsive/two-tab UI scenarios; both native CLI versions against local synthetic providers; 47 tray checks and complete builds. No test requests were sent to a real model provider.

An authenticated connection to the existing desktop execution host remains unverified. Same-active-turn handoff and cross-client approvals are not claimed. This build has not been published to GitHub or installed over the running 1.6.4 instance.
