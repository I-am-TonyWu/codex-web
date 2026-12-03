# 1.6.4 — 停止确认、队列恢复与释放状态

本地构建，尚未发布 GitHub。Windows 本机验收完成；当前安装仍为 1.6.3，自动替换操作被执行策略拒绝。

## 中文

- 普通停止与停止接管共用确认流程，绑定用户确认的对话、轮次和宿主连接。旧轮次完成通知不会清除当前轮次。过期确认不发中断；只收到中断应答时继续等待终态，超时保留控制归属。自动卸载等待停止核对完成；迟到的停止响应也不会清除新轮次的前端状态。
- 队首保留至宿主接受请求后才按消息 ID 移除。崩溃后，未发送消息仍可见；结果待确认的消息保持队首，不能重发、删除、改写或让后续消息越过。已接受回执会去重，不再次派发。
- 编辑、排序、删除和手动运行自动化不再恢复暂停的旧队列。会话控制菜单新增“继续队列”；服务重启或控制变更后，需要明确继续。正常已授权队列仍可自动消费。
- 原生写入权释放结果与网页控制归属、任务状态分开显示。刷新和另一观察端可以看到“待确认/已确认/已失效”；同一次加载、同一连接的迟到关闭事件可以完成确认。重载或连接变化使旧结果失效。无法归属的旧关闭事件不会被计作新释放成功。

验证：457 项网页测试通过、1 项原有跳过；17 个隔离 HTTP 场景；3 个真实子进程终止检查点；4 组明暗主题/手机宽度/双网页界面场景；真实 Windows Codex CLI 配本地假模型的协议测试；47 项托盘检查及前后端/EXE 构建通过。

这不代表已经接入当前桌面客户端的活动宿主，也不代表已验证同一运行轮次的双向输入和审批。此前 `codex queue` 的真机证据仍仅支持同一对话的下一轮排队。历史中重建的 interrupted/notLoaded 状态不能作为停止或强制接管依据。

## English

- Stops are bound to the confirmed thread, turn and host connection. Late completion events cannot clear a newer turn. Stale confirmations issue no interrupt. An interrupt acknowledgement alone does not finish handoff. Idle teardown waits for stop verification, and late HTTP responses cannot clear newer frontend activity.
- Queued messages remain persistent until acceptance, then are removed by stable ID. Uncertain deliveries remain visible and block later messages. Accepted receipts prevent duplicate dispatch after a crash.
- Saving, reordering, deleting or manually running an automation no longer resumes paused backlog. The control menu has an explicit Resume queue action. Valid, unpaused queues retain automatic consumption.
- Native writer-release results survive browser refresh and are visible to observers independently of web ownership and task activity. Reloading or changing host invalidates previous confirmation. Ambiguous close events never confirm a newer release attempt.

Validation: 457 web tests passed, one existing skip; 17 isolated HTTP scenarios; three real subprocess termination checkpoints; four responsive/two-tab UI scenarios; native Windows CLI with a local synthetic provider; 47 tray checks and complete builds. Tests did not dispatch requests to a real model provider.

Same-active-turn desktop/web handoff and cross-client approvals remain unverified. This build is local only; GitHub has not been updated. The running installation remains 1.6.3 because automatic replacement was rejected by execution policy.
