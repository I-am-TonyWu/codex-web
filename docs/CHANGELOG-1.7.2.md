# 1.7.2 — 会话任务状态与网页控制 100% 原版一致性及性能修复

2026-11-28。基于 `1.7.1` 独立源码工作区 `codex-web-1.7.2` 构建，按用户要求暂不替换本机已运行的现网服务，每次变更均同步提供可运行 exe 与纯净源码包。

## 中文

- **版本变更**：
  - `tray/TrayApp.cs`：`Program.Version` 更新为 `"1.7.2"`，同步更新界面版本标识与 `NOTICE.txt`。
- **会话中任务状态与网页控制 100% 对标修复**：
  - 更新 `web/src/server/codexAppServerBridge.ts`：`SessionSyncWatcher` 增量镜像的外部 `rollout` 事件携带 `desktopSyncOnly: true`，在 `emitNotification` 中置 `webConnectionId: null`，并在 `getSharedBridgeState` 状态机监听中隔离 `desktopSyncOnly` 事件；彻底解决 `desktop-watcher` 伪连接覆盖 `control.connectionId`、误置 `control.executionSource = 'desktop'`，导致 `/codex-api/control/state` 轮询后重置 `activity = 'unknown'` 并把 `.task-status-bar` 锁死在“状态待确认 · 正在连接后台，暂时无法确认任务状态”以及误现“· 桌面协同”和不可用的“停止任务并接管”按钮的问题。
  - 更新 `web/src/api/conversationControl.ts`：`stopThreadControl` 在本地 `conversationStates` 尚未缓存最新 `turnId` 或 `connectionId` 时自动调用一次 `refreshControl(threadId)` 再提交 `/codex-api/control/stop`，消除刚发起回合 0–5 秒内点击 Composer 停止按钮时的“任务轮次或宿主尚未确认”竞态失败。
  - 更新 `web/src/composables/useDesktopState.ts`：`turn/started`、`turn/completed` 及真实桌面协同 `web/thread/desktopUpdated` 到达后即时同步 `refreshControl`，消除任务完成或被另一标签停止接管后任务状态栏与控制栏长达 5 秒的过期显示；同时保持与原版一致的 `5000 ms` 周期同步间隔。
  - 继承 `1.7.1` 最终收敛的 `createImmutableAssetsMiddleware` 静态资源预压缩内存缓存、`reviewDiffParser.ts` 首段 `a/`/`b/` 与引号解包修复、`composerFileSearch.ts` 原始空白评分一致及 `sessionLogParsers.ts` 有界原文缓存优化。

## English

- **Version Bump**:
  - Updated `Program.Version` to `"1.7.2"` in `tray/TrayApp.cs`.
- **Task Status & Web Control Parity Fixes**:
  - Updated `web/src/server/codexAppServerBridge.ts` to mark `SessionSyncWatcher` rollout-mirror notifications with `desktopSyncOnly: true` (`webConnectionId: null`) and bypass mutating `ConversationControl` ownership/connection/executionSource from filesystem rollout mirroring, keeping IPC `DesktopThreadBridge` behavior 100% intact while eliminating false `状态待确认` / `桌面协同` regressions.
  - Updated `stopThreadControl` in `web/src/api/conversationControl.ts` to refresh missing/stale `conversationStates` once before posting `/codex-api/control/stop`.
  - Updated `useDesktopState.ts` to refresh control state immediately on `turn/started`, `turn/completed`, and IPC `web/thread/desktopUpdated` transitions.
