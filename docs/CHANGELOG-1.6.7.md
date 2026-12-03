# 1.6.7 — 队列项同轮补充与明确的发送模式

2026-11-23。本地构建，按用户要求不替换安装、不上传 GitHub。

## 中文

- 修复队列行“引导”先删除、后发送造成的丢消息。新操作在后端现有会话锁内绑定登录范围、对话、原轮次、队列项 ID 和发送请求 ID；明确接受后才按 ID 删除对应项。
- 轮次过期或控制权改变时保留队列内容和顺序；执行结果未知时保留原项，显示“投递待核对”，暂停派发并禁止编辑、删除或调序。刷新、重连和重复请求不会自动重发。
- 保存队列发送回执中的队列项 ID 与目标轮次，按每个请求 ID 的最新回执核对。已接受条目可在重新读取队列时清理，迟到的旧队列保存不能把它重新加入。
- 与后台下一轮处理共用串行控制。等待锁的处理器拿到锁后重新检查暂停状态；正常接受后保留原有队列授权，后续条目按原规则执行；拒绝或结果未知时暂停。
- 等待尚未完成的队列保存后再补充；防止迟到的队列读取覆盖刚加入的本地消息或较新的保存基线。
- 明确选择“排队”只入队，“引导”只补充当前轮次。移除普通输入框隐式回答单道工具问题的捷径；回答由现有题目面板明确提交。
- 队列项发送中禁用重复操作；待核对项有文字状态提示，支持明暗主题。

已完成隔离浏览器、真实 HTTP 路由、队列持久化及真实 CLI 配本地模拟模型验收；测试不消耗真实模型调用。原生桌面既有执行宿主的双向同轮接手仍未验证。

## English

- Replaces the delete-then-send queue-row action with a server operation protected by the existing per-thread serial lock. Auth scope, thread, target turn, queue item ID, and request ID are bound; only acknowledged items are removed by ID.
- Keeps queue content and order after stale-turn or stale-owner rejection. Ambiguous delivery retains the item, shows a pending status, and fences dispatch and queue edits across refresh or reconnect.
- Persists the queue item and target turn in delivery receipts. Accepted items are reconciled on queue reads, and stale saves cannot reinsert them.
- Coordinates promotion with next-turn processing. Drains recheck pause state after acquiring the lock. Successful promotion preserves existing queue authorization; rejection or uncertainty pauses the queue.
- Waits for pending saves and prevents late queue reads from overwriting newer local items or the latest save baseline.
- Explicit Queue mode queues input; Steer mode supplements the active turn. Ordinary composer text no longer silently answers a single pending tool question; the question panel remains the explicit answer path.
- Disables concurrent row actions and provides visible pending status in light and dark themes.

Validated using isolated browsers, real HTTP routes, durable queue state, and a real CLI connected to a local synthetic provider. No test calls were sent to a real model provider. Native-desktop same-active-turn handoff remains unverified.
