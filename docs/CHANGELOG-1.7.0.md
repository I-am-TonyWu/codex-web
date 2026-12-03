# 1.7.0 — 模块化重构与前后端性能优化

2026-11-27。独立源码工作区 `codex-web-1.7.0` 构建，按用户要求不替换本机正在运行安装、不上传 GitHub。

## 中文

- **HTTP 传输与静态资源缓存优化**：在 `httpServer.ts` 中使用 Node 内置 `node:zlib` 对可压缩 JSON/文本/前端脚本响应（>= 1 KB）自动启用 `gzip` 压缩，并跳过 `/codex-api/events`（SSE）、`HEAD`、范围请求及小响应；为 `/assets/` 静态资源增加不可变长缓存头，为 `index.html` 设置 `no-cache`。
- **服务端核心模块拆解与算法/IO 优化**（基于 `fast-anything scan` 热点定位）：
  - 拆分 `sessionLogParsers.ts`：将 `.jsonl` 会话扫描改为零数组分配索引遍历，在 `JSON.parse` 前增加关键字段预过滤，为技能输入、文件变更回退和命令恢复增加基于 `size:mtimeMs` 的有界 LRU 缓存，消除 `applyV4aDiff` 大文件行搜索临时数组分配。
  - 拆分 `inlinePayloadSanitizer.ts`：为未命中内联媒体的 Turn/Item 提供同步快路径与写时复制，避免每条消息产生额外微任务与对象克隆。
  - 拆分 `composerFileSearch.ts`：为 `@` 文件搜索增加短 TTL（8 秒）索引缓存、并发请求去重及按匹配分桶的 Top-K 局部选择排序。
  - 拆分 `threadSearch.ts` 与 `zipArchive.ts`：线程搜索索引预计算小写文本并避免冗余拼接；项目导出/导入 ZIP 二进制编解码独立成纯标准库模块。
  - 拆分 `reviewDiffParser.ts` 并优化 `reviewGit.ts`：单遍索引扫描解析 diff 块，并行统计工作区未跟踪文件行数与 diff。
  - 优化 `desktopThreadBridge.ts`：`applyDesktopPatches` 从全量 `structuredClone(state)` 改为路径写时复制克隆，保持原型污染校验与原语义不变。
  - 优化 `conversationControl.ts`：增加按 `threadId`、`queueMessageId` 哈希和 `pending` 状态维护的二级索引，将队列回执查询、待发送计数与常规持久化剪枝降为常数/线程局部开销。
- **前端模块化拆分与渲染/构建优化**：
  - 拆分 `markdownRenderer.ts` 与 `diffViewer.ts`：预编译块级/行内正则，新增 HTML 转义快路径与链接/加粗标记快判，消除无谓正则扫描；去除 `ThreadConversation.vue` 对已为不可变计算属性的 `pendingRequests` 与 `liveOverlay` 的深度侦听。
  - 拆分 `threadGrouping.ts` 并优化 `useDesktopState.ts`：使用 `Map`/`Set` 索引消除线程分组线性查找，合并 `applyThreadFlags` 单遍刷新减少中间对象分配，将 `touchThreadActivity` 局部化到目标项目分组。
  - 优化 `vite.config.ts`：启用 `es2022` 构建目标与 `vue-vendor` 分包，使入口包 `index-*.js` 从 510.91 kB 降至 ~392.5 kB（< 500 kB），并保持托盘版本校验兼容。

## English

- **HTTP Compression & Static Caching**: Added built-in `node:zlib` gzip compression in `httpServer.ts` for compressible responses (>= 1 KB) while bypassing SSE streams (`/codex-api/events`), `HEAD`, and range requests, plus immutable cache headers for `/assets/`.
- **Backend Modularization & Hotspot Optimization** (guided by `fast-anything scan`):
  - Extracted `sessionLogParsers.ts`, `inlinePayloadSanitizer.ts`, `composerFileSearch.ts`, `threadSearch.ts`, `zipArchive.ts`, and `reviewDiffParser.ts` from `codexAppServerBridge.ts` and `reviewGit.ts`.
  - Replaced full-state `structuredClone` in `applyDesktopPatches` with copy-on-write path cloning; added thread/queue/pending secondary indexes in `ConversationControl`; parallelized untracked file summaries in `reviewGit.ts`.
- **Frontend Refactoring & Bundle Optimization**:
  - Extracted `markdownRenderer.ts`, `diffViewer.ts`, and `threadGrouping.ts` from `ThreadConversation.vue` and `useDesktopState.ts`; precompiled regexes, added fast bailouts, localized activity updates, and split `vue-vendor` in `vite.config.ts`.
