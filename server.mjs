import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PORT = Number(process.env.PORT || 8787);

// ---- 大模型通道（Agent2API，OpenAI 兼容）----
function loadAiConfig() {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "ai.json"), "utf8"));
  } catch {}
  return {
    base: (process.env.A2A_BASE || fileCfg.base || "http://127.0.0.1:3065/v1").replace(/\/+$/, ""),
    key: process.env.A2A_KEY || fileCfg.key || "",
    model: process.env.A2A_MODEL || fileCfg.model || "seed-lite-7b",
    timeoutMs: Number(process.env.A2A_TIMEOUT_MS || fileCfg.timeoutMs || 45000),
  };
}
const AI = loadAiConfig();
const AI_ENABLED = Boolean(AI.key);
let aiCooldownUntil = 0;

// ---- 微信 iLink 协议常量（对齐 @tencent-weixin/openclaw-weixin 2.4.10）----
const ILINK_BASE = "https://ilinkai.weixin.qq.com";
const APP_ID = "bot";
const CHANNEL_VERSION = "2.4.10";
const CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff);
const BOT_TYPE = "3";
const BASE_INFO = { channel_version: CHANNEL_VERSION, bot_agent: "OpenClaw" };
const QR_TTL_MS = 5 * 60 * 1000;
const MAX_REFRESH = 3;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ---- 角色与权限 ----
const ROLES = {
  admin: { name: "管理员", permissions: ["public", "sales", "hr", "finance"] },
  manager: { name: "部门主管", permissions: ["public", "sales", "hr"] },
  staff: { name: "普通员工", permissions: ["public", "sales"] },
  guest: { name: "访客", permissions: ["public"] },
};
const PERMISSION_LABEL = { public: "公开", sales: "销售", hr: "人事", finance: "财务" };

function permissionsOf(role) {
  return ROLES[role]?.permissions ?? ROLES.staff.permissions;
}

// ---- 知识库 ----
const KB_DIR = path.join(__dirname, "kb");
let kbDocs = [];

function parseFrontMatter(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

function parseSections(body) {
  const sections = [];
  let current = { name: "", lines: [] };
  for (const line of body.split("\n")) {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      if (current.lines.length) {
        sections.push({ name: current.name, text: current.lines.join(" ").replace(/\s+/g, " ").trim() });
      }
      current = { name: h[1].trim(), lines: [] };
    } else if (line.trim()) {
      current.lines.push(line.trim());
    }
  }
  if (current.lines.length) {
    sections.push({ name: current.name, text: current.lines.join(" ").replace(/\s+/g, " ").trim() });
  }
  return sections.filter((s) => s.text);
}

function loadKb() {
  kbDocs = [];
  if (!fs.existsSync(KB_DIR)) return;
  for (const file of fs.readdirSync(KB_DIR)) {
    if (!file.endsWith(".md")) continue;
    const raw = fs.readFileSync(path.join(KB_DIR, file), "utf8");
    const { meta, body } = parseFrontMatter(raw);
    kbDocs.push({
      id: file.replace(/\.md$/, ""),
      title: meta.title || file.replace(/\.md$/, ""),
      permission: meta.permission || "public",
      dept: meta.dept || "",
      sections: parseSections(body),
    });
  }
}
loadKb();

function bigrams(text) {
  const clean = text.replace(/[\s，。、；：？！“”‘’（）()《》,.!?;:"'\-]/g, "").toLowerCase();
  const grams = new Set();
  for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2));
  return { clean, grams };
}

function scoreSection(section, grams, clean) {
  const hay = `${section.name} ${section.text}`.toLowerCase();
  let score = 0;
  for (const g of grams) if (hay.includes(g)) score += 1;
  if (clean.length >= 2 && hay.includes(clean)) score += clean.length;
  return score;
}

function searchKb(query, role) {
  const allowed = new Set(permissionsOf(role));
  const { clean, grams } = bigrams(query);
  if (!clean) return { hits: [], blocked: [] };

  const hits = [];
  const blocked = [];
  for (const doc of kbDocs) {
    let best = null;
    let matched = 0;
    for (const sec of doc.sections) {
      const score = scoreSection(sec, grams, clean);
      if (score <= 0) continue;
      matched += 1;
      if (!best || score > best.score) best = { ...sec, score };
    }
    if (!best) continue;
    const item = {
      docId: doc.id,
      title: doc.title,
      dept: doc.dept,
      permission: doc.permission,
      section: best.name,
      text: best.text,
      score: best.score + (matched - 1) * 0.5,
    };
    (allowed.has(doc.permission) ? hits : blocked).push(item);
  }
  hits.sort((a, b) => b.score - a.score);
  blocked.sort((a, b) => b.score - a.score);
  return { hits, blocked };
}

function buildExtractiveAnswer(picked) {
  return picked
    .map(
      (h) =>
        `根据《${h.title}》· ${h.section}：\n${h.text}\n\n来源：《${h.title}》· ${h.dept || PERMISSION_LABEL[h.permission]}`,
    )
    .join("\n\n———\n\n");
}

async function askGeneral(question, role) {
  const system = [
    "你是公司内部助手，可以回答一般性问题，也可以引导员工查询公司制度。",
    `当前提问者角色：${ROLES[role]?.name || role}。`,
    "涉及公司制度、流程、薪酬、报销、考核等具体规定时，如果没有提供资料，不要猜测或编造，只回答「资料中未收录，建议换个说法或联系对应部门」。",
    "用中文回答，纯文本，不要 Markdown 标记，控制在 80 字以内。",
  ].join("\n");
  const res = await fetch(`${AI.base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI.key}` },
    body: JSON.stringify({
      model: AI.model,
      temperature: 0.3,
      max_tokens: 300,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
    }),
    signal: AbortSignal.timeout(AI.timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 180);
    throw new Error(`模型返回 ${res.status}：${detail}`);
  }
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content?.trim();
  return content || null;
}

function looksComplete(text) {
  const t = text.trim();
  if (t.length < 12) return false;
  return /[。！？…”』」）)]$/.test(t);
}

async function askModel(question, role, hits) {
  const roleName = ROLES[role]?.name || role;
  const context = hits
    .map(
      (h, i) =>
        `[${i + 1}]《${h.title}》· ${h.section}（${h.dept || PERMISSION_LABEL[h.permission]}）\n${h.text}`,
    )
    .join("\n\n");
  const system = [
    "你是公司内部制度助手，服务对象是本公司员工。",
    `当前提问者角色：${roleName}。`,
    "只依据下面提供的资料回答，不得编造、推理或补充资料之外的规定。",
    "用中文回答，先给结论，再给必要细节，控制在 80 字以内，可分点。",
    "输出纯文本，不要使用 Markdown 标记（**、##、- 等），需要列举时用「1. 2.」或分号。",
    "引用时在句末标注来源，格式如（《差旅与报销标准》· 住宿标准）。",
    "资料不足以回答时，直接说「资料中未收录该内容」，并建议联系对应部门。",
    "不要输出与问题无关的其他资料内容。",
  ].join("\n");

  const text = await callModelOnce(question, role, hits, system, context);
  return looksComplete(text) ? text : null;
}

async function callModelOnce(question, role, hits, system, context) {
  const res = await fetch(`${AI.base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI.key}` },
    body: JSON.stringify({
      model: AI.model,
      temperature: 0.2,
      max_tokens: 600,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: `资料：\n${context}\n\n问题：${question}` },
      ],
    }),
    signal: AbortSignal.timeout(AI.timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 180);
    throw new Error(`模型返回 ${res.status}：${detail}`);
  }
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("模型返回空内容");
  return content;
}

async function buildAnswer(query, role) {
  const { hits, blocked } = searchKb(query, role);
  const best = hits[0]?.score ?? 0;

  if (best >= 3) {
    const picked = hits.filter((h, i) => i === 0 || h.score >= best * 0.75).slice(0, 3);
    if (AI_ENABLED && Date.now() >= aiCooldownUntil) {
      try {
        const answer = await askModel(query, role, picked);
        if (answer) return answer;
        console.error("[ai] 模型输出不完整，回退抽取式");
      } catch (err) {
        aiCooldownUntil = Date.now() + 60 * 1000;
        console.error(`[ai] 调用失败，60 秒内回退抽取式：${err.message}`);
      }
    }
    return buildExtractiveAnswer(picked);
  }

  if (blocked.length && blocked[0].score >= 3) {
    const p = PERMISSION_LABEL[blocked[0].permission] || "受限";
    return `这个问题涉及${p}类资料，当前角色（${ROLES[role]?.name || role}）无权查看。如需访问，请联系管理员调整权限。`;
  }

  if (AI_ENABLED && Date.now() >= aiCooldownUntil) {
    try {
      const answer = await askGeneral(query, role);
      if (answer && looksComplete(answer)) return answer;
    } catch (err) {
      aiCooldownUntil = Date.now() + 60 * 1000;
      console.error(`[ai] 通用对话失败，60 秒内回退：${err.message}`);
    }
  }
  return "没有找到相关资料。可以换个说法，或者告诉我具体制度名称，例如「差旅住宿标准」「折扣审批权限」。";
}

// ---- 状态 ----
fs.mkdirSync(DATA_DIR, { recursive: true });

let state = { users: [], bindings: [], messages: [], cursors: {}, sessions: {} };

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, passwordHash: crypto.scryptSync(password, salt, 64).toString("hex") };
}

function verifyPassword(password, user) {
  const hash = crypto.scryptSync(password, user.salt, 64);
  const expected = Buffer.from(user.passwordHash, "hex");
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

function makeUser({ username, name, password, role }) {
  const { salt, passwordHash } = hashPassword(password);
  return {
    id: crypto.randomUUID(),
    username,
    name,
    salt,
    passwordHash,
    role,
    status: "active",
    createdAt: Date.now(),
  };
}

function normalizeState(raw) {
  if (Array.isArray(raw.users)) {
    return {
      users: raw.users,
      bindings: raw.bindings || [],
      messages: raw.messages || [],
      cursors: raw.cursors || {},
      sessions: raw.sessions || {},
    };
  }
  // 从单账号旧结构迁移：老绑定归到管理员账号下
  const admin = makeUser({ username: "admin", name: "管理员", password: "Admin@12345", role: "admin" });
  const users = [admin];
  const bindings = [];
  const messages = [];
  const cursors = {};
  if (raw.account) {
    const binding = {
      id: crypto.randomUUID(),
      userId: admin.id,
      botId: raw.account.botId,
      wxUserId: raw.account.userId,
      token: raw.account.token,
      baseUrl: raw.account.baseUrl,
      boundAt: raw.account.boundAt,
      status: "active",
    };
    bindings.push(binding);
    if (raw.cursor) cursors[binding.id] = raw.cursor;
  }
  for (const m of raw.messages || []) messages.push({ userId: admin.id, dir: m.dir, text: m.text, at: m.at });
  return { users, bindings, messages, cursors, sessions: {} };
}

function loadState() {
  try {
    state = normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")));
  } catch {
    state = normalizeState({});
  }
  if (!state.users.length) {
    state.users.push(makeUser({ username: "admin", name: "管理员", password: "Admin@12345", role: "admin" }));
  }
  saveState();
}

function saveState() {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

loadState();


function pushMessage(userId, dir, text) {
  state.messages.push({ userId, dir, text, at: Date.now() });
  if (state.messages.length > 500) state.messages = state.messages.slice(-500);
  saveState();
}

// ---- 会话 ----
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function currentUser(req) {
  const sid = parseCookies(req).sid;
  const sess = sid ? state.sessions[sid] : null;
  if (!sess || sess.expires < Date.now()) return null;
  return state.users.find((u) => u.id === sess.userId && u.status === "active") || null;
}

function createSession(userId) {
  const sid = crypto.randomBytes(24).toString("base64url");
  state.sessions[sid] = { userId, expires: Date.now() + SESSION_TTL_MS };
  saveState();
  return sid;
}

// ---- 微信 API ----
function randomUin() {
  return Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
}

function buildHeaders(token) {
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomUin(),
    "iLink-App-Id": APP_ID,
    "iLink-App-ClientVersion": String(CLIENT_VERSION),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiPost(baseUrl, endpoint, body, { token, timeoutMs } = {}) {
  const ctrl = timeoutMs ? new AbortController() : undefined;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`), {
      method: "POST",
      headers: buildHeaders(token),
      body: JSON.stringify(body),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}: ${text.slice(0, 300)}`);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function apiGet(baseUrl, endpoint, { timeoutMs } = {}) {
  const ctrl = timeoutMs ? new AbortController() : undefined;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`), {
      method: "GET",
      headers: buildHeaders(),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}: ${text.slice(0, 300)}`);
    return text;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchQrCode() {
  const localTokens = state.bindings.filter((b) => b.status === "active").map((b) => b.token);
  const raw = await apiPost(
    ILINK_BASE,
    `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`,
    { local_token_list: localTokens },
    { timeoutMs: 15000 },
  );
  const data = JSON.parse(raw);
  if (!data?.qrcode || !data?.qrcode_img_content) throw new Error("取码返回异常");
  return data;
}

async function pollQrStatus(baseUrl, qrcode, verifyCode) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  try {
    const raw = await apiGet(baseUrl, endpoint, { timeoutMs: 35_000 });
    return JSON.parse(raw);
  } catch (err) {
    if (err?.name === "AbortError") return { status: "wait" };
    return { status: "wait" };
  }
}

// ---- 绑定流程 ----
let bindSession = null;

function activeBindingOf(userId) {
  return state.bindings.find((b) => b.userId === userId && b.status === "active") || null;
}

async function startBind(user) {
  if (activeBindingOf(user.id)) throw httpError(409, "BINDING_EXISTS", "该账号已绑定微信，请先解绑");
  if (bindSession && ["pending", "scanned", "need_verifycode"].includes(bindSession.status)) {
    if (bindSession.userId === user.id) return bindSession;
    throw httpError(409, "BIND_IN_PROGRESS", "有其他同事正在绑定，请稍后再试");
  }

  const qr = await fetchQrCode();
  bindSession = {
    sid: crypto.randomUUID(),
    userId: user.id,
    qrcode: qr.qrcode,
    qrUrl: qr.qrcode_img_content,
    qrImage: await QRCode.toDataURL(qr.qrcode_img_content, { margin: 1, width: 560, errorCorrectionLevel: "M" }),
    status: "pending",
    message: "等待扫码",
    startedAt: Date.now(),
    refreshCount: 0,
  };
  runBindLoop(bindSession).catch(() => {});
  return bindSession;
}

async function refreshQr(session, reason) {
  if (session.refreshCount >= MAX_REFRESH) {
    session.status = "expired";
    session.message = "二维码多次失效，请重新生成";
    return false;
  }
  session.refreshCount += 1;
  const qr = await fetchQrCode();
  session.qrcode = qr.qrcode;
  session.qrUrl = qr.qrcode_img_content;
  session.startedAt = Date.now();
  session.verifyCode = undefined;
  session.status = "pending";
  session.message = `${reason}，二维码已刷新（${session.refreshCount}/${MAX_REFRESH}）`;
  session.qrImage = await QRCode.toDataURL(qr.qrcode_img_content, { margin: 1, width: 560, errorCorrectionLevel: "M" });
  return true;
}

async function runBindLoop(session) {
  while (bindSession === session) {
    if (!["pending", "scanned", "need_verifycode"].includes(session.status)) break;

    if (Date.now() - session.startedAt > QR_TTL_MS) {
      const ok = await refreshQr(session, "二维码已过期").catch(() => false);
      if (!ok) break;
      continue;
    }

    const base = session.redirectHost ? `https://${session.redirectHost}` : ILINK_BASE;
    const res = await pollQrStatus(base, session.qrcode, session.verifyCode);
    if (bindSession !== session) break;

    switch (res.status) {
      case "wait":
        break;
      case "scaned":
        session.verifyCode = undefined;
        session.status = "scanned";
        session.message = "已扫码，请在手机上确认";
        break;
      case "need_verifycode":
        session.status = "need_verifycode";
        session.message = "手机微信显示了数字，请在页面输入以继续";
        break;
      case "verify_code_blocked":
        session.verifyCode = undefined;
        await refreshQr(session, "验证码错误").catch(() => {});
        break;
      case "scaned_but_redirect":
        if (res.redirect_host) session.redirectHost = res.redirect_host;
        break;
      case "expired":
        await refreshQr(session, "二维码已过期").catch(() => {});
        break;
      case "binded_redirect":
        session.status = "failed";
        session.message = "该微信已绑定过本服务，无需重复绑定";
        break;
      case "confirmed": {
        if (!res.ilink_bot_id || !res.bot_token) {
          session.status = "failed";
          session.message = "确认成功但未返回凭证，请重试";
          break;
        }
        const owner = state.users.find((u) => u.id === session.userId);
        const already = state.bindings.find(
          (b) => b.status === "active" && (b.wxUserId === res.ilink_user_id || b.botId === res.ilink_bot_id),
        );
        if (!owner || owner.status !== "active") {
          session.status = "failed";
          session.message = "账号状态异常，绑定未完成";
          break;
        }
        if (already) {
          session.status = "failed";
          session.message = "该微信已绑定到其他账号，请先解绑";
          break;
        }
        const binding = {
          id: crypto.randomUUID(),
          userId: owner.id,
          botId: res.ilink_bot_id,
          wxUserId: res.ilink_user_id || "",
          token: res.bot_token,
          baseUrl: res.baseurl || ILINK_BASE,
          boundAt: Date.now(),
          status: "active",
        };
        state.bindings.push(binding);
        state.cursors[binding.id] = "";
        saveState();
        session.status = "confirmed";
        session.message = "绑定成功";
        startMonitor(binding.id);
        break;
      }
      default:
        break;
    }

    if (["confirmed", "expired", "failed", "cancelled"].includes(session.status)) break;
    await sleep(1000);
  }
}

// ---- 消息监听 ----
const monitorRuns = new Set();

function startMonitor(bindingId) {
  if (monitorRuns.has(bindingId)) return;
  monitorRuns.add(bindingId);
  (async () => {
    try {
      for (;;) {
        const binding = state.bindings.find((b) => b.id === bindingId);
        if (!binding || binding.status !== "active") break;
        const user = state.users.find((u) => u.id === binding.userId);
        if (!user || user.status !== "active") {
          await sleep(5000);
          continue;
        }
        try {
          const raw = await apiPost(
            binding.baseUrl,
            "ilink/bot/getupdates",
            { get_updates_buf: state.cursors[binding.id] || "", base_info: BASE_INFO },
            { token: binding.token, timeoutMs: 35_000 },
          );
          const resp = JSON.parse(raw);
          if (resp.get_updates_buf) {
            state.cursors[binding.id] = resp.get_updates_buf;
            saveState();
          }
          if (resp.ret && resp.ret !== 0) {
            await sleep(3000);
            continue;
          }
          for (const msg of resp.msgs || []) await handleInbound(binding, msg).catch(() => {});
        } catch (err) {
          if (err?.name !== "AbortError") await sleep(3000);
        }
      }
    } finally {
      monitorRuns.delete(bindingId);
    }
  })();
}

function extractText(msg) {
  for (const item of msg.item_list || []) {
    if (item?.type === 1 && item.text_item?.text) return item.text_item.text;
  }
  return null;
}

async function handleInbound(binding, msg) {
  if (msg.message_type === 2) return;
  const from = msg.from_user_id;
  if (!from || (binding.wxUserId && from !== binding.wxUserId)) return;
  const text = extractText(msg);
  if (!text) return;

  const user = state.users.find((u) => u.id === binding.userId);
  if (!user) return;

  pushMessage(user.id, "in", text);
  const reply = await buildReply(text, user);
  await sendText(binding, from, reply, msg.context_token);
  pushMessage(user.id, "out", reply);
}

async function buildReply(text, user) {
  const role = user.role;
  const roleName = ROLES[role]?.name || role;
  const t = text.trim();
  const lower = t.toLowerCase();

  if (lower === "/help" || lower === "help" || t === "帮助") {
    return [
      "公司智能体 · 资料查询",
      "",
      `当前身份：${user.name}（${roleName}）`,
      "直接提问即可，例如：",
      "· 出差住宿标准是多少",
      "· 折扣审批权限怎么规定",
      "",
      "指令：",
      "/whoami 查看身份与权限",
      "/ping 检测通道",
    ].join("\n");
  }
  if (lower === "/whoami") {
    return [
      "当前身份",
      `姓名：${user.name}`,
      `账号：${user.username}`,
      `角色：${roleName}`,
      `可访问：${permissionsOf(role).map((p) => PERMISSION_LABEL[p]).join("、")}`,
    ].join("\n");
  }
  if (lower === "/ping") return "pong · 通道正常";

  return await buildAnswer(t, role);
}

async function sendText(binding, to, text, contextToken) {
  const body = {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: `clawbot-live-${crypto.randomUUID()}`,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text } }],
      context_token: contextToken || undefined,
    },
    base_info: BASE_INFO,
  };
  const raw = await apiPost(binding.baseUrl, "ilink/bot/sendmessage", body, {
    token: binding.token,
    timeoutMs: 15000,
  });
  const resp = JSON.parse(raw);
  if (resp.ret && resp.ret !== 0) throw new Error(`发送失败 ret=${resp.ret} ${resp.errmsg ?? ""}`);
  return resp;
}

// ---- HTTP ----
function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function json(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

function maskId(id) {
  if (!id) return "";
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    roleName: ROLES[user.role]?.name || user.role,
    status: user.status,
    permissions: permissionsOf(user.role).map((p) => PERMISSION_LABEL[p]),
    ai: { enabled: AI_ENABLED, model: AI_ENABLED ? AI.model : null },
  };
}

function mePayload(user) {
  const binding = activeBindingOf(user.id);
  return {
    user: publicUser(user),
    roles: Object.entries(ROLES).map(([code, r]) => ({ code, name: r.name })),
    binding: binding
      ? { id: binding.id, wxUserId: binding.wxUserId, botId: binding.botId, boundAt: binding.boundAt }
      : null,
    messages: state.messages.filter((m) => m.userId === user.id).slice(-20),
    kb: kbDocs.map((d) => ({
      id: d.id,
      title: d.title,
      permission: d.permission,
      permissionLabel: PERMISSION_LABEL[d.permission],
      dept: d.dept,
      canRead: permissionsOf(user.role).includes(d.permission),
    })),
    session: bindSession && bindSession.userId === user.id ? sessionPayload(bindSession) : null,
  };
}

function sessionPayload(s) {
  return {
    sid: s.sid,
    status: s.status,
    message: s.message,
    qrImage: s.qrImage,
    expiresAt: s.startedAt + QR_TTL_MS,
    refreshCount: s.refreshCount,
  };
}

function requireUser(req) {
  const user = currentUser(req);
  if (!user) throw httpError(401, "UNAUTHORIZED", "请先登录");
  return user;
}

function requireAdmin(req) {
  const user = requireUser(req);
  if (user.role !== "admin") throw httpError(403, "FORBIDDEN", "需要管理员权限");
  return user;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const method = req.method;

  try {
    if (method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(path.join(__dirname, "public", "index.html")));
      return;
    }

    // ---- 认证 ----
    if (p === "/api/login" && method === "POST") {
      const body = await readBody(req);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const user = state.users.find((u) => u.username === username);
      if (!user || !verifyPassword(password, user)) {
        throw httpError(401, "BAD_CREDENTIALS", "用户名或密码错误");
      }
      if (user.status !== "active") throw httpError(403, "USER_DISABLED", "账号已停用");
      const sid = createSession(user.id);
      res.setHeader("Set-Cookie", `sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
      return json(res, 200, { user: publicUser(user) });
    }

    if (p === "/api/logout" && method === "POST") {
      const sid = parseCookies(req).sid;
      if (sid) {
        delete state.sessions[sid];
        saveState();
      }
      res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; Max-Age=0");
      return json(res, 200, { ok: true });
    }

    if (p === "/api/me" && method === "GET") {
      const user = requireUser(req);
      return json(res, 200, mePayload(user));
    }

    // ---- 绑定 ----
    if (p === "/api/bind/start" && method === "POST") {
      const user = requireUser(req);
      const session = await startBind(user);
      return json(res, 200, sessionPayload(session));
    }

    if (p === "/api/bind/status" && method === "GET") {
      const user = requireUser(req);
      if (!bindSession || bindSession.userId !== user.id) return json(res, 200, { session: null });
      return json(res, 200, { session: sessionPayload(bindSession) });
    }

    if (p === "/api/bind/cancel" && method === "POST") {
      const user = requireUser(req);
      if (bindSession && bindSession.userId === user.id) {
        bindSession.status = "cancelled";
        bindSession.message = "已取消";
      }
      return json(res, 200, { ok: true });
    }

    if (p === "/api/bind/verify" && method === "POST") {
      const user = requireUser(req);
      const body = await readBody(req);
      if (!bindSession || bindSession.userId !== user.id || bindSession.status !== "need_verifycode") {
        throw httpError(409, "NO_VERIFY", "当前不需要验证码");
      }
      bindSession.verifyCode = String(body.code || "").trim();
      bindSession.status = "scanned";
      bindSession.message = "已提交验证码，等待确认";
      return json(res, 200, { ok: true });
    }

    if (p === "/api/unbind" && method === "POST") {
      const user = requireUser(req);
      const binding = activeBindingOf(user.id);
      if (binding) {
        binding.status = "revoked";
        binding.revokedAt = Date.now();
        saveState();
      }
      if (bindSession && bindSession.userId === user.id) bindSession = null;
      return json(res, 200, { ok: true });
    }

    // ---- 模型联通测试 ----
    if (p === "/api/ai/ping" && method === "POST") {
      const user = requireUser(req);
      const start = Date.now();
      try {
        const reply = await askGeneral("请只回复四个字：联通正常", user.role);
        return json(res, 200, { ok: true, model: AI.model, ms: Date.now() - start, reply });
      } catch (err) {
        return json(res, 200, { ok: false, model: AI.model, ms: Date.now() - start, error: err.message });
      }
    }

    // ---- 网页试问 ----
    if (p === "/api/query" && method === "POST") {
      const user = requireUser(req);
      const body = await readBody(req);
      const text = String(body.text || "").slice(0, 500);
      if (!text) throw httpError(400, "EMPTY", "问题为空");
      return json(res, 200, { answer: await buildAnswer(text, user.role), ai: AI_ENABLED ? AI.model : null });
    }

    // ---- 管理端 ----
    if (p === "/api/admin/users" && method === "GET") {
      requireAdmin(req);
      return json(
        res,
        200,
        state.users.map((u) => {
          const binding = state.bindings.find((b) => b.userId === u.id && b.status === "active");
          return {
            ...publicUser(u),
            binding: binding
              ? { wxUserId: maskId(binding.wxUserId), botId: maskId(binding.botId), boundAt: binding.boundAt }
              : null,
          };
        }),
      );
    }

    if (p === "/api/admin/users" && method === "POST") {
      requireAdmin(req);
      const body = await readBody(req);
      const username = String(body.username || "").trim();
      const name = String(body.name || "").trim();
      const password = String(body.password || "");
      const role = String(body.role || "");

      if (!/^[a-zA-Z0-9_]{4,32}$/.test(username)) throw httpError(400, "BAD_USERNAME", "用户名需 4–32 位字母数字下划线");
      if (!name) throw httpError(400, "BAD_NAME", "请填写姓名");
      if (password.length < 8) throw httpError(400, "BAD_PASSWORD", "密码至少 8 位");
      if (!ROLES[role]) throw httpError(400, "BAD_ROLE", "角色不存在");
      if (state.users.some((u) => u.username === username)) throw httpError(409, "USERNAME_TAKEN", "用户名已存在");

      const user = makeUser({ username, name, password, role });
      state.users.push(user);
      saveState();
      return json(res, 200, { user: publicUser(user) });
    }

    const userPatch = p.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userPatch && method === "PATCH") {
      const admin = requireAdmin(req);
      const target = state.users.find((u) => u.id === userPatch[1]);
      if (!target) throw httpError(404, "NOT_FOUND", "用户不存在");
      const body = await readBody(req);

      if (body.role !== undefined) {
        if (!ROLES[body.role]) throw httpError(400, "BAD_ROLE", "角色不存在");
        if (target.id === admin.id && body.role !== "admin") {
          throw httpError(400, "SELF_DEMOTE", "不能降低自己的管理员权限");
        }
        target.role = body.role;
      }
      if (body.name !== undefined) target.name = String(body.name).slice(0, 32);
      if (body.status !== undefined) {
        if (!["active", "disabled"].includes(body.status)) throw httpError(400, "BAD_STATUS", "状态不合法");
        if (target.id === admin.id) throw httpError(400, "SELF_DISABLE", "不能停用自己");
        target.status = body.status;
      }
      saveState();
      return json(res, 200, { user: publicUser(target) });
    }

    const resetMatch = p.match(/^\/api\/admin\/users\/([^/]+)\/reset$/);
    if (resetMatch && method === "POST") {
      requireAdmin(req);
      const target = state.users.find((u) => u.id === resetMatch[1]);
      if (!target) throw httpError(404, "NOT_FOUND", "用户不存在");
      const body = await readBody(req);
      const password = String(body.password || "");
      if (password.length < 8) throw httpError(400, "BAD_PASSWORD", "密码至少 8 位");
      const { salt, passwordHash } = hashPassword(password);
      target.salt = salt;
      target.passwordHash = passwordHash;
      // 重置后强制该用户重新登录
      for (const [sid, sess] of Object.entries(state.sessions)) {
        if (sess.userId === target.id) delete state.sessions[sid];
      }
      saveState();
      return json(res, 200, { ok: true });
    }

    const adminUnbind = p.match(/^\/api\/admin\/users\/([^/]+)\/unbind$/);
    if (adminUnbind && method === "POST") {
      requireAdmin(req);
      const binding = state.bindings.find((b) => b.userId === adminUnbind[1] && b.status === "active");
      if (binding) {
        binding.status = "revoked";
        binding.revokedAt = Date.now();
        saveState();
      }
      return json(res, 200, { ok: true });
    }

    if (p === "/api/admin/bindings" && method === "GET") {
      requireAdmin(req);
      return json(
        res,
        200,
        state.bindings.map((b) => {
          const user = state.users.find((u) => u.id === b.userId);
          return {
            id: b.id,
            userName: user?.name || "-",
            username: user?.username || "-",
            wxUserId: maskId(b.wxUserId),
            botId: maskId(b.botId),
            status: b.status,
            boundAt: b.boundAt,
            revokedAt: b.revokedAt,
          };
        }),
      );
    }

    return json(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
  } catch (err) {
    const status = err?.status || 500;
    return json(res, status, {
      error: { code: err?.code || "INTERNAL", message: err?.message || String(err) },
    });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[clawbot-live] http://127.0.0.1:${PORT}`);
  console.log(`[clawbot-live] 模型通道：${AI_ENABLED ? `${AI.model} @ ${AI.base}` : "未配置（抽取式回答）"}`);
  for (const b of state.bindings.filter((x) => x.status === "active")) startMonitor(b.id);
  if (state.bindings.some((b) => b.status === "active")) console.log("[clawbot-live] 已恢复活跃绑定的消息监听");
});
