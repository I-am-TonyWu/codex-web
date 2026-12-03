# 1.7.1 — 客户端/网页端双端实时同步与 AI 流式刷新修复

2026-11-28。基于 `1.7.0` 独立源码工作区 `codex-web-1.7.1` 构建，按用户要求暂不替换本机已运行的现网服务。

## 中文

- **客户端与网页端双端会话消息同步**：
  - 新增 `web/src/server/sessionSyncWatcher.ts`：针对新版桌面客户端不再暴露旧命名管道 IPC 的场景，在存在 WS/SSE 浏览器连接期间按增量偏移扫描 `CODEX_HOME/sessions/**/*.jsonl` 与 `session_index.jsonl`（带半行缓冲与本地事件去重账本 `markLocalEvent`），实时向网页端推送新会话、标题更新、桌面用户输入、AI 流式文本/推理增量及回合完成事件，并失效 `lastThreadReadSnapshotByThreadId`、`threadTurnPageReadCacheByThreadId`、`liveStateCache` 与搜索索引。
  - 更新 `web/src/server/codexAppServerBridge.ts`：接入 `SessionSyncWatcher` 订阅引用计数启停，并在 `emitNotification` 与控制状态追踪中正确放行桌面源 `turn/completed` 事件。
  - 更新 `web/src/composables/useDesktopState.ts` 与 `web/src/App.vue`：恢复并导出 `syncThreadStatus({ force })`，启用 `3500 ms` 周期兜底同步（独立 `isSyncingThreadStatus` 锁，不阻塞事件驱动刷新），并在页面可见性恢复、切回前台（`visibilitychange` / `pageshow` / `focus`）时触发强制刷新；`queueEventDrivenSync` 覆盖 `web/thread/desktopUpdated`、`thread/updated`、`thread/status/changed` 及桌面端 `item/completed`，`loadMessages` 支持 `force: true` 绕过 `2000 ms` 缓存窗口。
- **网页端 AI 生成回答实时流式刷新**：
  - 更新 `web/src/server/desktopThreadBridge.ts`：在旧 IPC 可用时为进行中的 `agentMessage`、`plan`、`commandExecution` 补发 `item/agentMessage/delta`、`item/plan/delta`、`item/commandExecution/outputDelta` 增量事件。
  - 更新 `web/src/composables/useDesktopState.ts`：新增流式输出保活窗口（`streamProtectionUntilByThreadId`），防止回合中途 `thread/read` 暂未落盘时清空已渲染的 live 输出；移除 `applyRealtimeUpdates` 仅限当前选中线程的早退并按会话缓存实时消息；支持 `item/started` 携带初始文本；修复 `setLiveReasoningText` 误裁切末尾空白字符导致的粘连问题；在 `sendMessageToSelectedThread` 发送瞬间显示乐观用户消息并在失败时回滚。
  - 更新 `web/src/components/content/ThreadConversation.vue`：恢复 `pendingRequests` 与 `liveOverlay` 的深度监听，并将 `onConversationScroll` 改为基于向上滚动增量与程序滚动保护窗口判断，防止流式增高内容时提前关闭 `autoFollowOutput`。

## English

- **Desktop/Web Bidirectional Session & Message Sync**:
  - Added `web/src/server/sessionSyncWatcher.ts` to incrementally tail `CODEX_HOME/sessions/**/*.jsonl` and `session_index.jsonl` while WS/SSE subscribers are connected (with partial-line buffering and a local event ledger to deduplicate web-originated turns), emitting realtime thread, turn, delta, and completion notifications while invalidating server read/live caches.
  - Updated `codexAppServerBridge.ts` to wire `SessionSyncWatcher` and stop dropping desktop-sourced `turn/completed` notifications.
  - Restored `syncThreadStatus({ force })` periodic fallback polling (`3500 ms`) and visibility/pageshow/focus forced refreshes in `useDesktopState.ts` and `App.vue`, along with forced message reloads on desktop/thread update notifications.
- **Realtime Streaming Display While Generating**:
  - Added incremental deltas (`item/agentMessage/delta`, `item/plan/delta`, `item/commandExecution/outputDelta`) in `desktopThreadBridge.ts` `publish()`.
  - Added a stream-protection window in `useDesktopState.ts` so transient mid-turn `thread/read` snapshots never wipe live streamed text; buffered live deltas across threads; preserved trailing whitespace during reasoning streaming; and added immediate optimistic user message insertion on send.
  - Restored deep watchers on `pendingRequests` / `liveOverlay` and guarded `autoFollowOutput` against premature unlock during streaming height growth in `ThreadConversation.vue`.
