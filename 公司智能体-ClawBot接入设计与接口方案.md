# 公司智能体 · 微信 ClawBot 接入设计与接口方案

> 版本：v1.0　|　日期：2026-12-06　|　状态：待评审
>
> 范围：本文只做设计与接口定义，不包含业务代码实现。落地时先跑 Mock 通道，真实通道按第 10 章切换。

---

## 0. 一页结论

**这套流程可以做，而且不需要用户碰终端。**

三个已经确认的技术事实，决定了方案长什么样：

1. **二维码可以完全由后端取到、渲染进网页。** 腾讯 iLink 开放了两步：`ilink/bot/get_bot_qrcode` 取码、`ilink/bot/get_qrcode_status` 轮询扫码状态（`wait → scaned → confirmed / expired`，TTL 约 5 分钟）。OpenClaw 网关另有 `web.login.start` / `web.login.wait` 两个 RPC，一样能拿到二维码和 `sessionKey`。
2. **一次扫码 = 给公司网关新增一个微信渠道账号。** 多个微信账号可以在同一台网关同时在线，凭证落在 `~/.openclaw/openclaw-weixin/accounts/{accountId}.json`。所以「一人一绑」在单网关内成立，但整台网关仍是一个信任域。
3. **权限必须由我们自己的服务来判。** OpenClaw 的 `session.dmScope = per-account-channel-peer` 只隔离会话上下文，不隔离工具、不隔离数据。角色权限只能在检索层用 SQL 强制过滤。

本方案的取舍：**单网关 + 多微信账号绑定 + 自建鉴权/检索层**；能力只开放「查资料」，不开放 shell、文件读写、命令执行。

---

## 1. 总体架构

### 1.1 分层

| 层 | 组件 | 职责 | 是否自研 |
|---|---|---|---|
| 通道层 | 微信 ClawBot 插件 + OpenClaw Gateway | 扫码登录、消息收发、多账号保活 | 否（腾讯/OpenClaw） |
| 接入层 | 公司网关适配器（Adapter） | 取二维码、发起登录、接收入站回调、HMAC 验签 | 是（薄层） |
| 业务层 | 账号/角色/权限服务 | 建账号、绑角色、算权限、审计 | 是 |
| 检索层 | 知识库 + 检索服务 | 文档上传、切块、按权限召回 | 是 |
| 展示层 | 网页（管理端 + 员工端） | 登录、建号、出码、绑定状态、资料管理 | 是 |

### 1.2 架构图

```
┌──────────┐   扫码绑定     ┌────────────────────┐
│ 员工微信  │ ────────────▶ │ 微信 ClawBot 插件    │
│ ClawBot  │ ◀──────────── │ (openclaw-weixin)   │
└──────────┘   消息/回复     └─────────┬──────────┘
                                      │ 长轮询 / 发送
                                      ▼
                            ┌────────────────────┐
                            │ OpenClaw Gateway    │
                            │ 多账号 · 会话隔离     │
                            └─────────┬──────────┘
                                      │ 入站消息（HMAC）
                                      ▼
┌─────────────────────────────────────────────────────────┐
│ 公司智能体服务（自研）                                     │
│                                                         │
│  ① 网关适配器  ── 取码 / 登录 / 回调 / 验签                 │
│  ② 身份与权限  ── binding 查询 → 角色 → 权限码              │
│  ③ 检索服务    ── 权限过滤 + FTS/向量召回                   │
│  ④ 生成与守卫  ── 拼 prompt → 模型 → 引用二次校验           │
│  ⑤ 审计        ── 全链路 trace                            │
└───────────┬──────────────────────────┬──────────────────┘
            │                          │
            ▼                          ▼
   ┌────────────────┐        ┌──────────────────┐
   │ 员工端网页       │        │ 管理端网页         │
   │ 登录/取码/绑定   │        │ 建号/角色/知识库   │
   └────────────────┘        └──────────────────┘
```

### 1.3 两条链路

**绑定链路**：员工浏览器 → 公司服务 `POST /api/bind/start` → 适配器向 Gateway（或 iLink）取码 → 返回 `qrDataUrl` → 页面展示 → 员工微信扫码 → 轮询状态 → `confirmed` → 写 `bindings`。

**问答链路**：员工微信发消息 → 插件 → Gateway → 适配器回调 `POST /internal/wx/message` → 验签 → 查 binding → 算权限 → 检索 → 生成 → 守卫 → 回文本 → 插件发出。

---

## 2. 角色与权限模型

### 2.1 四张表

- `users`：账号本体（登录名、密码哈希、状态）
- `roles`：角色（`admin` / `manager` / `staff` / `guest`）
- `permissions`：权限码（可访问的知识域 + 管理动作）
- `role_permissions`：多对多

**一条设计原则：权限只从角色来，不给单个人开特例。** 需要特例就新建角色，保证「谁为什么能看」永远可解释。

### 2.2 权限码

| 权限码 | 含义 | 作用点 |
|---|---|---|
| `kb.read.public` | 读公开资料（制度、手册） | 检索过滤 |
| `kb.read.sales` | 读销售资料（报价、案例） | 检索过滤 |
| `kb.read.hr` | 读人事资料（薪酬、考核） | 检索过滤 |
| `kb.read.finance` | 读财务资料（成本、报表） | 检索过滤 |
| `kb.manage` | 上传/删除知识文档 | 管理端接口 |
| `user.manage` | 建号、改角色、停用 | 管理端接口 |
| `audit.read` | 查看审计日志 | 管理端接口 |
| `bind.self` | 绑定/解绑自己的微信 | 绑定接口 |

### 2.3 角色矩阵（默认值，可在管理端改）

| 权限 | admin | manager | staff | guest |
|---|:--:|:--:|:--:|:--:|
| `kb.read.public` | ✓ | ✓ | ✓ | ✓ |
| `kb.read.sales` | ✓ | ✓ | ✓ | ✗ |
| `kb.read.hr` | ✓ | ✓ | ✗ | ✗ |
| `kb.read.finance` | ✓ | ✗ | ✗ | ✗ |
| `kb.manage` | ✓ | ✗ | ✗ | ✗ |
| `user.manage` | ✓ | ✗ | ✗ | ✗ |
| `audit.read` | ✓ | ✓ | ✗ | ✗ |
| `bind.self` | ✓ | ✓ | ✓ | ✓ |

### 2.4 权限判定只有一个入口

```
getUserPermissions(userId) -> Set<string>
```

任何接口都调它，不许在业务代码里写 `if (role === 'admin')`。检索层拿到的是一个权限集合，直接拼进 SQL 的 `IN (...)`。

### 2.5 变更何时生效

- 改角色：下一次请求即生效（权限每次实时算，不做长缓存，或缓存 60 秒 + 主动失效）
- 停用账号：绑定保留但消息一律拒答；管理员可显式解绑
- 解绑：立即失效，微信再发消息收到「未绑定」话术

---

## 3. 新建账号与角色绑定

### 3.1 管理端流程

1. 管理员登录 → 「用户管理」→「新建账号」
2. 填写：登录名、姓名、初始密码、角色
3. 页面实时显示「该角色可访问的资料范围」预览（由权限码反推，避免管理员凭感觉选）
4. 提交 → 后端校验 → 落库 → 写审计 `user.create`
5. 系统生成一次性初始密码（或管理员自填），标记 `must_change_password = 1`
6. 员工首次登录强制改密后才进主界面

### 3.2 字段与校验

| 字段 | 规则 |
|---|---|
| `username` | 4–32 位，字母数字下划线，全局唯一 |
| `name` | 1–32 字 |
| `password` | ≥ 10 位，含大小写字母 + 数字；不允许与用户名相同 |
| `roleCode` | 必须是已存在角色；必填，不设默认值 |
| 重复提交 | 以 `username` 唯一索引兜底，返回 `USERNAME_TAKEN` |

### 3.3 账号状态机

```
  created ──首登改密──▶ active ──停用──▶ disabled
                          ▲               │
                          └────启用───────┘
```

- `active`：可登录、可绑定、消息正常应答
- `disabled`：不能登录；已绑定微信收到「账号已停用，请联系管理员」
- 删除账号：不做物理删除，`status = deleted` 并解绑，审计保留

### 3.4 交付初始密码

管理端提供「复制初始密码」按钮，由管理员线下告知；不通过微信/短信自动发送（避免引入额外通道与合规问题）。

---

## 4. 网页登录 → 二维码 → 扫码绑定

### 4.1 为什么网页能出码

三条可行路径，按推荐度排序：

| 路径 | 依赖 | 取码方式 | 适用 |
|---|---|---|---|
| A. 网关 RPC | 公司已部署 OpenClaw Gateway | `web.login.start` → 返回二维码 + `sessionKey`；`web.login.wait` 等待完成 | **生产推荐** |
| B. 直连 iLink | 只要能访问腾讯接口 | `get_bot_qrcode?bot_type=3` → `qrcode` / `qrcode_img_content`；轮询 `get_qrcode_status?qrcode=` | 网关不可控时兜底 |
| C. Mock | 无 | 本地生成假二维码，页面带「模拟扫码/确认」按钮 | 本期演示 |

A 和 B 的差别只在**取码适配器**，对前端暴露的接口完全一致。

### 4.2 绑定时序（Mock / 通用骨架）

```
员工浏览器            公司服务                 Gateway/iLink         员工微信
    │                   │                        │                   │
    │ 登录（账密）        │                        │                   │
    │──────────────────▶│                        │                   │
    │◀── Set-Cookie ────│                        │                   │
    │                   │                        │                   │
    │ 点「生成二维码」     │                        │                   │
    │ POST /bind/start  │                        │                   │
    │──────────────────▶│ 创建 bind_session       │                   │
    │                   │──── 取码 ─────────────▶│                   │
    │                   │◀── qr + sessionKey ────│                   │
    │◀─ qrDataUrl ──────│                        │                   │
    │                   │                        │                   │
    │ 展示二维码 + 倒计时  │  轮询 /bind/status      │                   │
    │──────────────────▶│──── 查扫码状态 ────────▶│                   │
    │                   │                        │◀── 扫码 ──────────│
    │                   │◀── scanned ────────────│                   │
    │◀── scanned ───────│                        │◀── 确认授权 ──────│
    │                   │◀── confirmed + userId ─│                   │
    │                   │ 写 bindings（user↔wx）   │                   │
    │◀── confirmed ─────│ 写审计                  │                   │
    │ 显示「已绑定」       │                        │                   │
```

### 4.3 真实通道的两条实现

#### A. 网关 RPC（推荐）

1. 后端用 operator 身份连 Gateway WebSocket（`GATEWAY_WS_URL` + `GATEWAY_TOKEN`）
2. 调 `web.login.start`，参数 `{ channel: "openclaw-weixin", accountId?, timeoutMs }`
3. 返回二维码（预期含 data URL 形式）与 `sessionKey`；`sessionKey` 原样保存，后续不改写
4. 等待完成：`web.login.wait`，参数 `{ channel, accountId, sessionKey, timeoutMs: 3000 }`，循环调用直至成功或二维码过期
5. 成功后网关侧已写入账号凭证，`channels.status` 能看到该账号 `running: true`
6. 从账号列表里取到 `ilink_user_id`（即该微信的 userId），与本会话的 `user_id` 建立绑定

> ⚠️ `web.login.start` 的返回结构文档只说「provider 可能返回 opaque 的 `sessionKey` 和二维码」，具体字段名以实际版本返回为准。**这是第 10.5 节的待联调项之一**，适配器要做兼容解析（`qrDataUrl` / `qr` / `qrImage` 逐一尝试），不要写死。

#### B. 直连 iLink（兜底）

1. `GET https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3`
   → 返回 `qrcode`（二维码内容）、`qrcode_img_content`（图片地址或内容）、`sessionKey`
2. 渲染：`qrcode_img_content` 是图片就直接 `<img>`；否则用 `qrcode` 库把字符串渲染成 PNG data URL
3. 轮询 `GET .../ilink/bot/get_qrcode_status?qrcode=<qrcode>`，间隔 1.5–2 秒，状态 `wait / scaned / confirmed / expired`
4. `confirmed` 返回 `botToken` + `ilink_user_id`
5. 落盘：写 `~/.openclaw/openclaw-weixin/accounts/{accountId}.json`（`{token, baseUrl, savedAt, userId}`，权限 `0600`），更新 `accounts.json` 索引
6. 生效：`openclaw config set channels.openclaw-weixin.enabled true`；按需设 `dmPolicy=allowlist`、`allowFrom=[ilink_user_id]`；`openclaw gateway restart`

> ⚠️ 这条路径**依赖插件内部凭证格式**，插件升级可能变。使用则必须锁版本，并在启动自检里校验文件结构。

### 4.4 二维码会话状态机

```
        ┌─────────┐  扫码   ┌─────────┐  确认  ┌───────────┐
新建 ──▶│ pending │────────▶│ scanned │───────▶│ confirmed │
        └────┬────┘         └────┬────┘        └───────────┘
             │ 5 分钟              │ 5 分钟
             ▼                    ▼
        ┌─────────┐          ┌─────────┐
        │ expired │◀─────────│ expired │
        └─────────┘          └─────────┘
             │
     用户取消 ▼
        ┌───────────┐
        │ cancelled │
        └───────────┘
```

规则：

- TTL 300 秒；过期可自动刷新，最多 3 次，超过则要求用户重新发起
- **同一时刻全局只允许 1 个活跃 bind_session**（网关登录流程会互相干扰），其余用户排队或提示稍后
- `confirmed` 幂等：同一 `sessionId` 重复回调只写一次绑定
- QR 一次性：确认后立即作废，页面刷新不复用

### 4.5 绑定关系状态机

```
   (无) ──确认──▶ active ──解绑/换号──▶ revoked
                    │
                    └──账号停用──▶ 保留 active，但消息拒答
```

约束：

- 一个 `user_id` 同时只能有 1 条 `active` 绑定
- 一个 `(account_id, wx_user_id)` 同时只能属于 1 个用户
- 重复绑定：先 revoke 旧的，再建新的，历史保留可追溯

### 4.6 异常分支

| 场景 | 表现 | 处理 |
|---|---|---|
| 二维码过期 | 页面倒计时归零 | 自动刷新（≤3 次），超限提示重新生成 |
| 用户关页面 | session 悬挂 | 5 分钟后惰性清理 |
| 扫码人不是本人 | 别人的微信绑到你的账号 | 页面显示绑定的微信昵称 + 一键解绑；二维码页面明示「请勿截图分享」 |
| 该微信已绑其他账号 | 409 `WX_ALREADY_BOUND` | 提示先解绑，或联系管理员强制解绑 |
| 用户已有绑定 | 409 `BINDING_EXISTS` | 提供「重新绑定」，走 revoke + 新建 |
| 网关掉线 | 取码失败 | 返回 503 `GATEWAY_UNAVAILABLE`，页面提示稍后重试 |
| 并发扫码 | 第二个请求排队 | 全局串行锁，第二位提示「当前有其他同事正在绑定，请 30 秒后再试」 |

### 4.7 关键设计：业务身份与通道身份分开

| 身份 | 来源 | 决定什么 | 是否可信 |
|---|---|---|---|
| 业务身份 `user_id` | 网页登录态 | 这个人是谁、什么角色、能看什么 | 可信（会话签名） |
| 通道身份 `wx_user_id` | 扫码结果（`ilink_user_id`） | 消息从哪个微信来 | 半可信（只证明该微信能被网关接收） |

绑定表就是这两者的关联。**扫码只完成「这个微信可以被网关收发」，绑到谁由当时的登录态决定**，且 `bind_session` 里记录 `user_id`，回调时必须校验会话一致，防止把 A 的码给 B 扫导致串绑。

### 4.8 做不到的事（写清楚，避免误期待）

- 不能让「任意微信用户扫一个公开二维码就自动成为系统用户」——扫码只绑定通道，账号必须先由管理员建好
- 不能做群聊，ClawBot 插件只声明支持私聊
- 不能做到「一个二维码多人共用」——每次绑定是独立账号
- 微信插件是灰度功能，部分员工可能看不到入口（要求微信 8.0.70+）

---

## 5. 消息入站鉴权 → 查资料

### 5.1 入站链路

```
微信 → 插件 → Gateway → POST /internal/wx/message → 鉴权 → 检索 → 生成 → 守卫 → 回文本
```

网关侧只保留一个出口：把每条私聊消息原样转发到 `/internal/wx/message`，拿到 `reply` 字符串后原样回复。**Agent 侧不配置任何其他工具**，避免模型绕过鉴权直接执行动作。

### 5.2 鉴权管线（10 步，按顺序短路）

| # | 检查 | 失败处理 |
|---|---|---|
| 1 | HMAC 验签：`hmac_sha256(secret, timestamp + "\n" + nonce + "\n" + rawBody)` | 401 `INVALID_SIGNATURE` |
| 2 | 时间窗：`|now - ts| ≤ 300s` | 401 `STALE_REQUEST` |
| 3 | nonce 去重（5 分钟窗口） | 401 `REPLAYED_REQUEST` |
| 4 | `msgId` 幂等（10 分钟内同 ID 直接返回上次结果） | 返回缓存 reply |
| 5 | 解析 `accountId + senderId` → 查 `bindings` | 未绑定：回引导话术，审计 `wx.unbound` |
| 6 | 用户状态 `active` | 停用：回「账号已停用」，审计 `wx.disabled` |
| 7 | 限流（20 条/分钟/用户，200 条/天） | 429，回「消息太频繁，稍后再试」 |
| 8 | 算权限集合 | 空权限：回「暂无资料访问权限」 |
| 9 | 检索（权限已注入 SQL） | 无命中：回「没找到相关资料 + 建议换关键词」 |
| 10 | 生成 + 引用校验 + 审计 | 守卫命中：降级为「该部分内容无权查看」 |

### 5.3 固定话术（统一维护，不要散落）

| 场景 | 话术 |
|---|---|
| 未绑定 | 你还没有绑定公司智能体。请用公司账号登录 https://ai.example.com/bind 生成二维码，微信扫一扫完成绑定。 |
| 已停用 | 你的账号已被停用，请联系管理员。 |
| 无权限 | 你当前的角色暂无资料访问权限，请联系管理员分配。 |
| 检索为空 | 没有找到相关资料。可以换个说法，或补充具体文件名 / 制度名称。 |
| 服务异常 | 服务暂时不可用，请稍后再试。 |

### 5.4 出站答案二次校验（防越权）

模型可能把检索结果之外的内容编出来，也可能把引用写错。所以回答返回前做三件事：

1. **引用归属校验**：答案里每个 `[n]` 必须对应本次检索返回且在该用户权限内的 chunk，不合法就删掉该标记
2. **标题黑名单**：答案中若出现用户无权访问的文档标题，替换为「（该内容无权查看）」并记 `guard.hit`
3. **长度与格式**：微信纯文本，单条 ≤ 4000 字（插件上限），超出截断并提示「内容较长，已截断」

### 5.5 审计字段

`trace_id, ts, user_id, wx_user_id, account_id, action, question(≤500字), hit_doc_ids, answer(≤500字), guard_flags, latency_ms, result`

审计只追加不修改，保留 180 天；管理员可按人、按时间、按 `guard.hit` 检索。

---

## 6. 知识库：上传与权限检索

### 6.1 上传

- 管理端上传 `.md` / `.txt`（P1 只支持这两种），≤ 2 MB，UTF-8
- 必填：标题、`required_permission`（决定谁能检索）、所属部门（仅展示用）
- 同名文件以 checksum 判重，重复上传提示「内容未变化」
- 上传即入库 + 切块，状态 `active`；删除为软删（`status = archived`），检索立即不可见

### 6.2 切块

1. 按 Markdown 标题（`#` / `##`）切段
2. 单段 > 600 字，按句号/换行二次切分
3. 目标块长 400–600 字，相邻块重叠 80 字（保证跨段问题有上下文）
4. 每块记录 `doc_id`、`seq`、`content`

### 6.3 检索（MVP）

SQLite FTS5 + 中文分词：

- 写入时同时把 `content` 分词后以空格拼接存入 `content_tokens`
- 查询时对问题分词，构造 `MATCH` 表达式
- 分词库建议 `@node-rs/jieba`（预编译，无需本地编译）；若不想引原生依赖，退化方案是多关键词 `LIKE ... AND ...`，召回会差一些
- 取 top 8 块，`bm25()` 排序，低于阈值视为「没找到」

### 6.4 权限过滤必须在 SQL 里

```sql
SELECT c.id, c.doc_id, c.content, bm25(chunks_fts) AS score
FROM chunks_fts f
JOIN kb_chunks c ON c.id = f.chunk_id
JOIN kb_documents d ON d.id = c.doc_id
WHERE chunks_fts MATCH :query
  AND d.status = 'active'
  AND d.required_permission IN (:userPermissions)   -- 强制过滤，不靠模型自觉
ORDER BY score
LIMIT :topK;
```

**这条 `IN` 是整套权限体系的最后一道闸门。** 提示词里再写一百句「不要泄露」都不如这一行 SQL。

### 6.5 引用与「答不出来」

- 模型输出要求带 `[1][2]` 引用，映射到 `doc 标题 + 块序号`
- 微信回复末尾附「来源：《XX 管理办法》第 3 节」，便于人工核对
- 检索为空时**不要硬答**，直接回固定话术，避免幻觉

### 6.6 演进到向量检索

留一个接口：

```ts
interface Retriever {
  search(query: string, permissions: string[], topK: number): Promise<Chunk[]>;
}
```

P1 用 FTS 实现，P3 换 `pgvector` / Milvus，权限过滤逻辑不变（仍然在检索层做，不交给模型）。

---

## 7. 数据模型（DDL）

### 7.1 关系

```
roles 1──n users
roles 1──n role_permissions n──1 permissions
users 1──n bindings
users 1──n bind_sessions
kb_documents 1──n kb_chunks
users 1──n audit_logs
```

### 7.2 DDL（SQLite 语法，迁 PostgreSQL 时改类型即可）

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role_code     TEXT NOT NULL REFERENCES roles(code),
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','disabled','deleted')),
  must_change_password INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE roles (
  code        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT
);

CREATE TABLE permissions (
  code        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT
);

CREATE TABLE role_permissions (
  role_code       TEXT NOT NULL REFERENCES roles(code),
  permission_code TEXT NOT NULL REFERENCES permissions(code),
  PRIMARY KEY (role_code, permission_code)
);

CREATE TABLE bind_sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  channel      TEXT NOT NULL DEFAULT 'openclaw-weixin',
  provider     TEXT NOT NULL CHECK (provider IN ('mock','openclaw-rpc','ilink-direct')),
  session_key  TEXT,
  qr_payload   TEXT,
  status       TEXT NOT NULL
               CHECK (status IN ('pending','scanned','confirmed','expired','cancelled','failed')),
  refresh_count INTEGER NOT NULL DEFAULT 0,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE TABLE bindings (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  account_id  TEXT NOT NULL,
  wx_user_id  TEXT NOT NULL,
  wx_nickname TEXT,
  status      TEXT NOT NULL CHECK (status IN ('active','revoked')),
  bound_at    TEXT NOT NULL,
  revoked_at  TEXT,
  last_msg_at TEXT
);

-- 一个用户只能有一条生效绑定
CREATE UNIQUE INDEX ux_binding_user_active
  ON bindings(user_id) WHERE status = 'active';
-- 一个微信号只能绑到一个用户
CREATE UNIQUE INDEX ux_binding_wx_active
  ON bindings(account_id, wx_user_id) WHERE status = 'active';

CREATE TABLE kb_documents (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  filename            TEXT NOT NULL,
  required_permission TEXT NOT NULL REFERENCES permissions(code),
  dept                TEXT,
  checksum            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','archived')),
  uploaded_by         TEXT REFERENCES users(id),
  created_at          TEXT NOT NULL
);

CREATE TABLE kb_chunks (
  id             TEXT PRIMARY KEY,
  doc_id         TEXT NOT NULL REFERENCES kb_documents(id),
  seq            INTEGER NOT NULL,
  content        TEXT NOT NULL,
  content_tokens TEXT NOT NULL
);

CREATE VIRTUAL TABLE chunks_fts USING fts5(
  content_tokens,
  chunk_id UNINDEXED,
  doc_id UNINDEXED
);

CREATE TABLE audit_logs (
  id        TEXT PRIMARY KEY,
  ts        TEXT NOT NULL,
  user_id   TEXT,
  wx_user_id TEXT,
  account_id TEXT,
  action    TEXT NOT NULL,
  target    TEXT,
  question  TEXT,
  hit_docs  TEXT,
  answer    TEXT,
  flags     TEXT,
  result    TEXT,
  trace_id  TEXT,
  ip        TEXT
);

CREATE INDEX ix_audit_ts ON audit_logs(ts);
CREATE INDEX ix_audit_user ON audit_logs(user_id, ts);
CREATE INDEX ix_chunks_doc ON kb_chunks(doc_id, seq);
```

### 7.3 约束说明

- `bindings` 的两个局部唯一索引是防串绑的最后一道保险（SQLite / PostgreSQL 都支持 `WHERE` 局部索引）
- `audit_logs` 不建外键，避免用户删除影响历史
- 时间统一 ISO 8601 字符串（`2026-12-06T14:30:00+08:00`），跨时区无歧义

---

## 8. 接口清单

### 8.1 通用约定

- 全部 JSON，`Content-Type: application/json`
- 认证：`sid` httpOnly Cookie（员工端/管理端）
- 错误结构：

```json
{ "error": { "code": "BINDING_EXISTS", "message": "该账号已绑定微信，请先解绑", "traceId": "tr_01H..." } }
```

- 状态码：200 成功 / 400 参数错 / 401 未登录或验签失败 / 403 无权限 / 404 不存在 / 409 冲突 / 429 限流 / 503 依赖不可用

### 8.2 认证与个人

| 方法 | 路径 | 说明 | 入参 | 出参 |
|---|---|---|---|---|
| POST | `/api/auth/login` | 登录 | `{username, password}` | `{user:{id,name,role}, mustChangePassword}` + Set-Cookie |
| POST | `/api/auth/logout` | 登出 | — | `{ok:true}` |
| POST | `/api/auth/change-password` | 首登改密 | `{oldPassword, newPassword}` | `{ok:true}` |
| GET | `/api/me` | 当前用户 | — | `{id,name,role:{code,name},permissions:[...]}` |

### 8.3 绑定

| 方法 | 路径 | 说明 | 入参 | 出参 |
|---|---|---|---|---|
| POST | `/api/bind/start` | 生成二维码 | `{force?:boolean}` | `{sessionId, qrDataUrl, expiresAt, status, provider}` |
| GET | `/api/bind/status` | 轮询状态 | `?sessionId=` | `{status, qrDataUrl?, expiresAt?, binding?}` |
| POST | `/api/bind/cancel` | 取消 | `{sessionId}` | `{ok:true}` |
| GET | `/api/bind/current` | 当前绑定 | — | `{binding:{id,wxNickname,boundAt,status}|null}` |
| POST | `/api/bind/unbind` | 解绑 | `{bindingId}` | `{ok:true}` |

`POST /api/bind/start` 错误：

| 码 | 场景 |
|---|---|
| `BINDING_EXISTS` | 已有生效绑定且未传 `force` |
| `BIND_IN_PROGRESS` | 全局有其他人的登录流程在跑 |
| `GATEWAY_UNAVAILABLE` | 取码失败 |
| `RATE_LIMITED` | 1 小时内超过 5 次 |

### 8.4 Mock 调试（仅 `QR_PROVIDER=mock` 且非生产环境开放）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/mock/bind/:sessionId/scan` | 模拟扫码 |
| POST | `/api/mock/bind/:sessionId/confirm` | 模拟确认，写绑定 |
| POST | `/api/mock/bind/:sessionId/expire` | 模拟过期 |
| POST | `/api/mock/wx/message` | 微信消息模拟器：`{text}`，走真实鉴权+检索管线 |

`/api/mock/wx/message` 在 mock 模式下等价于「以本人绑定的微信身份发一条消息」，用于演示全链路。

### 8.5 管理端

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/admin/users` | 新建账号 `{username,name,password,roleCode}` |
| GET | `/api/admin/users` | 列表 `?q&role&status&page` |
| PATCH | `/api/admin/users/:id` | 改姓名/角色/状态 `{name?,roleCode?,status?}` |
| POST | `/api/admin/users/:id/reset-password` | 重置密码 |
| GET | `/api/admin/roles` | 角色列表（含权限） |
| PUT | `/api/admin/roles/:code/permissions` | 改角色权限 `{permissions:[...]}` |
| GET | `/api/admin/bindings` | 绑定总览 `?status&q` |
| DELETE | `/api/admin/bindings/:id` | 强制解绑 |
| POST | `/api/admin/kb/documents` | 上传（multipart：`file,title,requiredPermission,dept`） |
| GET | `/api/admin/kb/documents` | 文档列表 |
| DELETE | `/api/admin/kb/documents/:id` | 归档文档 |
| GET | `/api/admin/audit` | 审计查询 `?from&to&userId&action` |

权限要求：`/api/admin/users*`、`/api/admin/kb*` 需 `user.manage` / `kb.manage`；`/api/admin/audit` 需 `audit.read`。

### 8.6 内部回调

#### POST `/internal/wx/message`

Header：`X-Signature`、`X-Timestamp`、`X-Nonce`

```json
{
  "accountId": "wxacc_01",
  "senderId": "ilink_user_abc",
  "msgId": "msg_123",
  "type": "text",
  "text": "报销标准是多少",
  "ts": 1765000000000
}
```

响应：

```json
{ "reply": "根据《差旅管理办法》第 3 节，……[1]", "traceId": "tr_01H..." }
```

失败时返回 `{ error: { code, message } }` + 对应状态码；网关侧统一降级为「服务暂时不可用」。

#### POST `/internal/wx/bind-confirm`

真实模式下由适配器在扫码确认后调用（也可内部直接调用，做成幂等）：

```json
{ "sessionId": "bs_01", "accountId": "wxacc_01", "wxUserId": "ilink_user_abc", "wxNickname": "张三" }
```

重复调用返回首次结果，不重复建绑定。

### 8.7 错误码表

| code | HTTP | 含义 |
|---|---|---|
| `UNAUTHORIZED` | 401 | 未登录 |
| `INVALID_SIGNATURE` | 401 | HMAC 不匹配 |
| `STALE_REQUEST` | 401 | 时间戳超窗 |
| `REPLAYED_REQUEST` | 401 | nonce 重复 |
| `FORBIDDEN` | 403 | 无权限 |
| `USER_DISABLED` | 403 | 账号停用 |
| `NOT_BOUND` | 403 | 微信未绑定 |
| `BINDING_EXISTS` | 409 | 已有绑定 |
| `WX_ALREADY_BOUND` | 409 | 该微信已绑其他账号 |
| `BIND_IN_PROGRESS` | 409 | 有并发登录流程 |
| `QR_EXPIRED` | 410 | 二维码已过期 |
| `RATE_LIMITED` | 429 | 触发限流 |
| `GATEWAY_UNAVAILABLE` | 503 | 网关/iLink 不可用 |
| `INTERNAL` | 500 | 未预期错误 |

---

## 9. 安全与合规

### 9.1 认证与会话

- 密码哈希：argon2id（优先）或 bcrypt cost 12
- 会话：32 字节随机串，服务端存哈希，7 天有效，滑动续期
- Cookie：`httpOnly`、`Secure`、`SameSite=Lax`
- 所有写接口带 CSRF token（double-submit）
- 登录限流：5 次 / 5 分钟 / IP，连续失败锁定 15 分钟

### 9.2 二维码安全

- TTL 300 秒，一次性，确认即废
- 二维码与会话强绑定：`bind_session.user_id` 是发起人，回调时校验登录态一致
- 页面明示「请勿截图分享给他人」，因为截图等于把绑定权让渡出去
- 绑定成功后页面显示微信昵称，异常可自助解绑
- 全局串行：同一时刻只允许一个登录流程

### 9.3 入站安全

- 只信任 HMAC 签名的来源；`senderId` 一律来自签名后的报文，不接受任何前端传入
- `msgId` 幂等 + nonce 去重，防重放
- 消息长度上限 4000 字，超长截断
- 只处理 `type = text`，其他类型回「暂不支持该消息类型」

### 9.4 凭证与密钥

| 密钥 | 存放 | 轮换 |
|---|---|---|
| HMAC secret | 环境变量 / KMS | 90 天，双密钥并行过渡 |
| Gateway token | 环境变量 | 跟随网关重启 |
| 微信 botToken | **不落我方库**（真实模式在网关侧） | 重新扫码即轮换 |
| 数据库密码 | 环境变量 | 90 天 |

直连 iLink 模式下，如需暂存 botToken，用 AES-256-GCM 加密，密钥不进代码库、不写日志。

### 9.5 审计与留存

- 审计只追加，不允许 UPDATE/DELETE（应用层 + 数据库权限双重限制）
- 记录：登录、建号、改角色、改权限、绑定、解绑、上传、删除、每次问答
- 留存 180 天，到期归档
- 敏感字段（手机号、微信号）日志脱敏

### 9.6 限流

| 维度 | 限制 |
|---|---|
| 登录 | 5 次 / 5 分钟 / IP |
| 取二维码 | 5 次 / 小时 / 用户 |
| 绑定确认 | 3 次 / 小时 / 用户 |
| 微信消息 | 20 条 / 分钟 / 用户；200 条 / 天 |
| 管理端写操作 | 60 次 / 分钟 / 管理员 |

### 9.7 合规提示

- 员工使用前需知情同意：聊天内容会进入公司智能体并留痕
- 离职流程要自动解绑（HR 系统停用 → 触发 `unbind`）
- 不要把个人信息、薪酬明细等高敏资料放进低权限文档域
- 对外（客户）使用不在本方案范围，需另走公众号/企微官方通道

---

## 10. 从 Mock 切到真实网关

### 10.1 配置开关

```bash
QR_PROVIDER=mock | openclaw-rpc | ilink-direct
WX_INBOUND_MODE=mock | gateway
GATEWAY_WS_URL=ws://127.0.0.1:18789
GATEWAY_TOKEN=***
WX_HMAC_SECRET=***
```

前端不需要改：`/api/bind/start` 返回结构在三种 provider 下完全一致。

### 10.2 前置条件

1. 服务器装好 OpenClaw（Node 22+），版本与插件匹配
2. 安装微信插件：`npx -y @tencent-weixin/openclaw-weixin-cli install` 或 `openclaw plugins install "@tencent-weixin/openclaw-weixin"`
3. 启用插件并重启网关
4. 员工微信升级到 8.0.70+，在「我 → 设置 → 插件」里开启 ClawBot

### 10.3 切换 checklist

- [ ] `openclaw config set session.dmScope per-account-channel-peer`
- [ ] `openclaw config set channels.openclaw-weixin.enabled true`
- [ ] 配置 `dmPolicy` 与 `allowFrom`（扫码后写入扫码者的 `ilink_user_id`）
- [ ] 网关配置 operator token，写入 `GATEWAY_TOKEN`
- [ ] 网关侧把私聊消息转发到 `/internal/wx/message`（Agent 只保留这一个 HTTP 工具）
- [ ] 双方配置同一 `WX_HMAC_SECRET`
- [ ] 我方 `QR_PROVIDER=openclaw-rpc`，重启服务
- [ ] 健康检查：`/healthz` 能读出网关 `channels.status`
- [ ] 灰度 3 人联调通过后再全员放开

### 10.4 联调用例

| # | 用例 | 期望 |
|---|---|---|
| 1 | 新员工首次扫码绑定 | 页面 3 秒内变「已绑定」，微信收到欢迎语 |
| 2 | 未绑定微信发消息 | 收到引导绑定话术，不进检索 |
| 3 | staff 问财务问题 | 回「无相关资料」或「无权查看」，不泄露 |
| 4 | admin 问同一问题 | 正常返回 + 引用来源 |
| 5 | 停用账号后发消息 | 回「账号已停用」 |
| 6 | 解绑后发消息 | 回引导绑定话术 |
| 7 | 换微信重绑 | 旧绑定 revoked，新绑定 active |
| 8 | 二维码放置 6 分钟 | 自动刷新或提示过期 |
| 9 | 重复投递同一条消息 | 只处理一次 |
| 10 | 伪造签名请求 | 401，且不写业务数据 |

### 10.5 三个待联调确认项（不要在开发前假设）

1. **`web.login.start` 返回字段名**：文档只描述「返回二维码 + 可选 `sessionKey`」，具体是 `qrDataUrl` / `qr` / `qrImage` 需实机确认，适配器做兼容解析
2. **网关如何把消息转到我们服务**：OpenClaw 是否提供消息级 hook；若无，则用「Agent 只挂一个 HTTP 工具 + 系统提示原样转发」的方式，需实测确认模型不会自行作答
3. **扫码后 `ilink_user_id` 的获取方式**：从 `channels.status` 的账号列表 diff，还是从账号凭证文件的 `userId` 字段读取，取决于插件版本

---

## 11. 实施分期

| 阶段 | 内容 | 预估 | 验收 |
|---|---|---|---|
| P1 | Mock 全流程：登录、建号、角色、绑定页、消息模拟器、上传、检索、审计 | 5–7 人日 | 内部演示能跑通「建号 → 扫码（模拟）→ 发消息 → 查资料」 |
| P2 | 真实网关：RPC 取码、hook 接入、dmPolicy、HMAC 联调 | 7–10 人日 | 10.4 用例全过 |
| P3 | 增强：向量检索、多部门 ACL、审计看板、离职自动解绑、限流面板 | 10 人日+ | 按需排期 |

P1 建议直接照本文第 7、8 章开工，接口和表结构不用再改。

---

## 12. 已知边界与风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 单网关单点 | 网关故障，全员不可用 | 健康检查 + 自动重启；P3 评估双网关分组 |
| 会话隔离≠权限隔离 | 配置失误可能串上下文 | 权限在检索 SQL 强制过滤，不依赖网关隔离 |
| 插件凭证格式变更 | 直连 iLink 模式可能失效 | 锁版本；优先走网关 RPC |
| 微信插件灰度 | 部分员工无入口 | 上线前统一检查版本；提供终端备用流程 |
| 二维码被转发 | 他人微信绑到你的账号 | 短 TTL + 页面提示 + 昵称可见 + 一键解绑 |
| Context Token 仅存内存 | 网关重启后正在生成中的回复会丢 | 告知用户重发；监控重启事件 |
| 提示词注入 | 诱导模型输出越权内容 | 检索层过滤 + 引用校验 + 标题黑名单 |

---

## 附录 A：术语

| 术语 | 含义 |
|---|---|
| ClawBot | 微信官方插件，把 OpenClaw 智能体接到微信私聊 |
| iLink | 腾讯提供给 ClawBot 的后端接口域名 `ilinkai.weixin.qq.com` |
| `ilink_user_id` | 扫码微信在该机器人下的用户标识，即本方案的通道身份 |
| `accountId` | 网关内一个微信渠道账号的 id，一个员工一个 |
| `dmScope` | OpenClaw 的私聊会话隔离配置 |
| `sessionKey` | 二维码登录流程的关联键，`start` 与 `wait` 必须一致 |

## 附录 B：参考

- OpenClaw 微信渠道文档：https://docs.openclaw.ai/zh-CN/channels/wechat
- OpenClaw Gateway 协议（`web.login.start` / `web.login.wait`）：https://docs.openclaw.ai/gateway/protocol/rpc-system-and-channels
- openclaw-weixin 插件静态分析（iLink 接口与凭证格式）：https://runzhliu.cn/openclaw-weixin插件深度分析报告/
- 微信 ClawBot 接入教程：https://openclawlaunch.com/zh/wechat-clawbot
