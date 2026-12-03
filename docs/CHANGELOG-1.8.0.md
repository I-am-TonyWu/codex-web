# Codex Web 1.8.0

## 中文

- 延续 1.7.4 对桌面项目数据库的支持。桌面新增项目、空项目和会话归属都会进入网页侧栏。
- 网页调整会话归属时，先确认 Codex 原生接口已保存，再更新当前桌面项目数据库。移出项目后的会话不会被旧归属拉回。旧客户端仍沿用原有兼容路径。
- 修复侧栏可能沿用旧项目、工作树信息或旧顺序的问题。聊天按最近活动排列。
- 桌面会话同步复用未变化轮次的历史快照，减少流式更新时的重复比较和复制。

- 历史消息和侧栏并行加载。保留前次已确认的会话写入或发送回执，防止断线时重复提交。
- 桌面 Codex 正常退出后，已启动的网页后台继续运行。桌面仍占用原对话时，保存草稿，释放后可用“重试原对话”核对并手动发送。
- Windows 验收使用两个实际 Codex 后台和本地模拟模型，确认同一条对话可以交回网页并再次在桌面打开。

## English

- Keep desktop SQLite project discovery, including empty projects and existing chat membership.
- Save explicit chat moves and removals through the native API before updating current desktop sidebar settings. Retain the legacy compatibility path.
- Preserve changes in project membership, worktree metadata and sidebar order even when a chat’s activity timestamp does not change.
- Reuse unchanged snapshots during the desktop conversation stream to avoid comparing and copying the entire history on each update.
- Load recent messages and the sidebar in parallel. Preserve uncertain send receipts to prevent duplicate submission.
- Keep the web service running after the desktop app exits. Retry the original chat after the other writer releases it, then send the preserved draft manually.
- Windows testing verified the same chat in two real Codex backends using a loopback model fixture.
