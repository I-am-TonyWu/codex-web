# 1.7.3 — 独立审查问题修复、隐私标题锁定、旧附件兼容与同步/协商加固

2026-11-28。基于 `1.7.2` 独立源码工作区 `codex-web-1.7.3` 构建，暂不替换本机已运行的现网服务，每次变更均同步提供可运行 exe 与纯净源码包。

## 中文

- **版本变更**：
  - `tray/TrayApp.cs`：`Program.Version` 更新为 `"1.7.3"`，同步更新界面版本标识与 `NOTICE.txt`。
- **修复浏览器标签标题泄露隐私对话名称（P1）**：
  - `web/index.html` 与 `web/public/manifest.webmanifest`：统一使用固定名称 `codex-web`。
  - `web/src/App.vue`：移除将 `selectedThread.value?.title` 与 `browserHostName` 写入 `document.title` 的 `pageTitle` 逻辑，在初始化、打开、切换与重命名对话期间始终保持浏览器标签标题固定为 `codex-web`。
- **恢复旧版 Antigravity 附件信封读取兼容（P2）**：
  - `web/src/api/normalizers/v2.ts`：`parseAttachmentEnvelope` 恢复支持 `## My request for Antigravity:`、`## My request for Codex:` 与 `## My request:` 三类历史附件信封格式，只调整读取器而不改写磁盘历史。
- **修复 `SessionSyncWatcher` UTF-8 跨读取边界乱码并优化大规模目录轮询（P2 + 性能）**：
  - `web/src/server/sessionSyncWatcher.ts`：将文本 `remainder: string` 改为原始字节缓冲区 `pendingBytes: Buffer`，仅在确认完整 `\n`（`0x0a`）行边界后再执行 UTF-8 解码，彻底避免中文或 emoji 被写入边界拆分后出现 `` 乱码；同时支持文件截断与重建重置。
  - 优化目录与文件轮询开销：在 `start()` 订阅模式启用 `fs.watch` 脏路径追踪与近期活跃文件热集合快速检查（空转 tick `< 1 ms`），并保留并发受控的周期性全量对账，显著降低海量历史文件场景下的轮询耗时。
- **修复 HTTP `Accept-Encoding` gzip 禁用权重协商（P3）**：
  - `web/src/server/httpServer.ts`：新增符合 HTTP 语义的质量权重解析函数 `acceptsGzip`，正确识别 `gzip;q=0, identity;q=1`、`*;q=0` 等禁用规则（动态响应与 `/assets/*` 预压缩内存缓存统一适用），修正压缩表示与未压缩表示的 `ETag` / `Vary: Accept-Encoding` / `304` 校验，并为 `Range` 请求跳过流式 gzip 包装。
- **桌面桥接零变更轮询零拷贝优化**：
  - `web/src/server/desktopThreadBridge.ts`：仅当 `changed || attached.previousTurns.length !== current.length` 时才执行 `structuredClone(current)`。

## English

- **Version Bump**:
  - Updated `Program.Version` to `"1.7.3"` in `tray/TrayApp.cs`.
- **Browser Tab Title Privacy (P1)**:
  - Fixed `<title>` and `apple-mobile-web-app-title` in `web/index.html`, `manifest.webmanifest`, and runtime `document.title` enforcement in `web/src/App.vue` to stay strictly `codex-web` across open, switch, rename, and refresh actions.
- **Legacy Attachment Envelope Compatibility (P2)**:
  - Restored `My request for Antigravity` header matching in `parseAttachmentEnvelope` (`web/src/api/normalizers/v2.ts`) alongside `My request` and `My request for Codex`, with regression coverage across all three formats.
- **UTF-8 Incremental Framing & Watcher Scaling (P2 + Perf)**:
  - Replaced string remainder buffering in `web/src/server/sessionSyncWatcher.ts` with raw byte `pendingBytes: Buffer` split strictly on `0x0a` before UTF-8 decoding, plus truncation/rebuild reset handling.
  - Added bounded-concurrency `stat` traversal plus `fs.watch` dirty-path + hot-set fast ticks during active subscriptions with periodic full reconciliation.
- **HTTP Content Negotiation (P3)**:
  - Replaced substring regex gzip matching with RFC-compliant `q`-value parsing (`acceptsGzip`) across both `gzipCompressionMiddleware` and `createImmutableAssetsMiddleware`, aligned representation `ETag`/`304`/`Vary` checks, and bypassed gzip on `Range` requests.
