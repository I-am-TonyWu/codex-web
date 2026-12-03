# 1.6.3 — 写入释放确认与队列暂停

2026-11-21，本地修复，未上传 GitHub。

按《Codex 原生桌面与自建网页接手同一运行对话的修改手册》先调查原生桌面的接入方式。当前桌面 26.1117.4957.0、CLI 0.171.0-alpha.13 未找到本项目可用且已验证的现有宿主连接入口：旧 `codex-ipc` 不存在，默认 daemon 控制 socket 不可连接。公开 `--remote` 入口连接 CLI TUI，新建 WebSocket 服务也不能证明真实桌面在使用它。

**本版不宣称已经支持桌面与网页接手同一次正在运行的任务。** 没有启用未经验证的共享宿主、引导或审批转发，没有结束桌面进程、删除锁、归档聊天、创建接续分支或自动重发。

本版单独修复手册指出的两个独立模式缺口：

- 显式检查区分“任务空闲”和“写入权释放已确认”。只有原生释放流程确认对应 `thread/closed` 后，才报告释放成功。释放返回 false、缺少确认或状态未知时返回具体错误，保留草稿。
- 队列遇到外部写入者、失效控制权、未知状态或执行错误时暂停，保留消息 ID 与原顺序。后台定时器、完成事件和恢复连接不会自动重新激活。用户明确重新提交队列操作后再检查；未知发送回执仍禁止重复派发。已确认正在运行的任务继续运行，其他对话不受影响。

现有“在网页接续”仍创建独立分支，不能用于宣称接手原任务。运行中引导、双向审批、共享宿主断线恢复和对旧桌面的强制只读，均尚未通过真实桌面验收。

验证：442 项网页测试通过、1 项原有跳过，包含释放未确认的真实 HTTP 路由回归、占用/未知状态队列暂停、显式恢复、丢失响应不重发和不同聊天隔离。托盘与安装验收另见本机记录。没有真实模型请求。

## English

Local repair only, 2026-11-21; no GitHub upload. **Native desktop and web takeover of the same active turn remains unverified.** The tested Windows desktop does not expose the former coordination pipe or a usable default daemon endpoint. Connecting a CLI or two test clients to a newly created server does not establish native desktop compatibility.

Fix two independent-mode defects: idle status no longer implies confirmed writer release, and queues pause on writer conflicts, uncertain state, expired authority or execution failures. Preserve queue IDs/order and ambiguous receipts. A paused queue requires explicit authorization; background events cannot reactivate it. Other chats and active tasks remain intact. No process termination, lock deletion, silent branching or automatic message replay.

Validation: 442 passing web tests, 1 pre-existing skip, including real HTTP release checks and queue isolation/idempotency tests. No real model requests. Shared-host steering, bidirectional approvals and native desktop exclusion remain unverified.

References: [App Server](https://learn.chatgpt.com/docs/app-server), [Remote connections](https://learn.chatgpt.com/docs/remote-connections).
