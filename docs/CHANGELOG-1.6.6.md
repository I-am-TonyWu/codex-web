# 1.6.6 — 项目对话时间排序与网页任务同轮补充

2026-11-23。本地构建，未上传 GitHub。

## 中文

- 项目中的对话按最近活动更新时间降序显示，新的运行和已接受的补充会及时更新位置；浏览历史不提升排序。缺少或无效更新时间时使用创建时间，再使用稳定 ID 排序。
- 桌面保存的项目内手动顺序不再覆盖网页的时间排序；不写回或修改桌面的顺序数据。保留项目顺序、置顶分组及普通聊天原有排序选项。
- 网页自己运行的任务，选择“引导”立即发送时，使用 `turn/steer` 补充到已确认的原轮次；明确选择“排队”仍进入下一轮队列。
- 同轮补充绑定点击时的对话与轮次、当前控制权和唯一发送 ID。轮次改变、控制权过期时不改发新轮次；应答丢失或回执异常时保留待核对状态，不自动重试。
- 补充发送中禁止重复点击；失败草稿在当前页面恢复，保留原任务运行状态。文字、图片、文件引用和所选技能沿用现有输入编码；不更换活动轮次的模型或协作模式。

已完成隔离网页、HTTP 路由及本地模拟模型配真实 CLI 的验收，没有向真实模型提供方发送测试请求。原生桌面已有执行后台的认证连接仍未取得，因此此版本不宣称已支持接手桌面客户端正在运行的同一轮任务。

## English

- Project chats now display in descending activity-update order, with creation time and a stable ID as fallbacks. Opening history does not promote a chat; new runs and accepted supplements update recency.
- Saved desktop project-thread order no longer overrides web recency. Desktop ordering metadata is preserved; project order, pinned sections, and existing projectless-chat sorting options remain unchanged.
- For tasks running in the web-owned executor, immediate input now uses `turn/steer` with the captured active turn ID. Explicit queue mode continues to schedule input for the next turn.
- Supplements use the current control proof and a unique delivery receipt. A stale turn or owner cannot silently create a new turn; ambiguous delivery is retained and never automatically resent.
- Prevents concurrent supplement submissions, restores failed drafts on the current page, and preserves the running task. Existing attachment and skill encoding is reused without changing the active turn's model or collaboration mode.

Validated with isolated browsers, HTTP fixtures, and a real CLI connected to a local synthetic model provider. No test calls were sent to a real model provider. Connecting to the existing native desktop execution host remains unverified; native-desktop same-active-turn handoff is not claimed.
