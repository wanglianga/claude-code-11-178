/*
 * 双屏沟通工作台（修复版）
 *
 * 修复要点：
 *  1. 核心沟通界面（词块 / 确认 / 暂停 / 恢复 / 重试）随页面立即就绪，
 *     /tools.js（编辑工具，延迟 650ms）与 /history.json（回看资料，延迟
 *     650ms）一律在用户主动点击时才按需加载，冷开首交换不再被拖到 ~900ms；
 *  2. 词块组句与未确认句条只保存在表达者屏本地，只有点击“确认发送”后才
 *     生成消息记录；
 *  3. 每次“确认发送”生成一个全新的消息 id（本人重新确认相同内容 = 另一条）；
 *     “重试上次确认”原样重发同一条记录、复用同一 id，服务端按 id 幂等去重，
 *     连接异常 / 窗口恢复后的重发只产生一条表达；
 *  4. 暂停通道独立于词卡与编辑资源，任何时候都可送达；暂停期间表达确认被
 *     拦截，暂停后准备的句条保留在本屏，恢复只发送“恢复”事件、绝不代发；
 *  5. 搭档回复携带对“实际收到的表达”的序号 / id / 原文引用；已送达消息的
 *     文本是发送时的快照，之后更换词卡不影响原话；
 *  6. 保留附件的 DOM 钩子：#wait/#send/#retry/#pause/#resume/#history/#editor/
 *     #quote/#tools/#word/#save/#archive/#state/#draft/#received、
 *     ?slow-entry 的 #urgent/#entry，以及 window.firstExchangeAt 计时标记。
 */

const params = new URLSearchParams(location.search);

/* ---------------- 角色与本次配对 ---------------- */
const isPartner = params.get("role") === "搭档" || params.get("role") === "partner";
const ROLE = isPartner ? "搭档" : "表达者";
const PAIR =
  params.get("pair") ||
  (() => { try { return localStorage.getItem("aac178:pair"); } catch { return null; } })() ||
  "178";
try { localStorage.setItem("aac178:pair", PAIR); } catch { /* 隐私模式下忽略 */ }

document.body.dataset.role = ROLE;
document.getElementById("role-name").textContent = ROLE;
document.getElementById("role-badge").textContent = ROLE;
document.getElementById("pair-code").textContent = PAIR;
document.title = `双屏沟通 · ${ROLE}屏`;
document.getElementById("received-title").textContent =
  ROLE === "搭档" ? "表达者已送达的表达与状态" : "搭档发来的回复与状态";

const apiUrl = (path) => `${path}?pair=${encodeURIComponent(PAIR)}`;
const storageKey = `aac178:board:${PAIR}:${ROLE}`;

/* ---------------- 计时与自检钩子 ---------------- */
const marks = (window.__marks = { moduleStart: performance.now() });
window.firstExchangeAt = window.firstExchangeAt ?? null;
window.__boardReady = false;
window.__board = {
  get role() { return ROLE; },
  get pair() { return PAIR; },
  get messages() { return messages; },
  get paused() { return paused; },
  get lastConfirmation() { return lastConfirmation; },
  get readyAt() { return marks.readyAt ?? null; },
};

const $ = (id) => document.getElementById(id);

function uuid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return [...b].map((x, i) => x.toString(16).padStart(2, "0") + ([4, 6, 8, 10].includes(i) ? "-" : "")).join("");
}

/* ---------------- 本地状态 ---------------- */
/** @type {Array<{id:string,role:string,kind:string,value:string,quote?:any,quoteId?:string,quoteText?:string}>} */
let messages = [];
let draftChunks = [];          // 未确认句条的词块（仅本屏）
let paused = false;            // 由配对内最后一条 暂停/恢复 推导
let lastConfirmation = null;   // 最近一次“确认发送”的完整记录（重试复用）
let lastAcked = false;        // 最近一次确认是否已被服务端接收
let slowCardsLoading = false;  // ?slow-entry：普通词卡尚未就绪

function setStatus(text, kind = "") {
  const el = $("state");
  el.textContent = text;
  el.className = kind ? kind : "";
}

function persist() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ draftChunks, lastConfirmation }));
  } catch { /* 存储不可用不影响沟通 */ }
}

function restore() {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (Array.isArray(data.draftChunks)) draftChunks = data.draftChunks.filter((x) => typeof x === "string");
    if (data.lastConfirmation && data.lastConfirmation.id) lastConfirmation = data.lastConfirmation;
  } catch { /* 损坏的本地记录忽略 */ }
}

/* ---------------- 网络层（幂等） ---------------- */
async function getMessages() {
  const res = await fetch(apiUrl("/messages"), { cache: "no-store" });
  if (!res.ok) throw new Error(`GET /messages ${res.status}`);
  return await res.json();
}

async function postMessage(record) {
  const res = await fetch(apiUrl("/messages"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(record),
  });
  if (!res.ok) throw new Error(`POST /messages ${res.status}`);
  return await res.json(); // 服务端返回该配对的完整记录
}

/* ---------------- 渲染 ---------------- */
function ordinalOfIncomingExpressions() {
  // 当前屏看到的“表达者已确认表达”按时间排序的序号（#quote 引用的就是它）
  return messages
    .filter((m) => m.role === "表达者" && m.kind === "表达")
    .map((m, i) => ({ id: m.id, ordinal: i + 1, value: m.value }));
}

function resolveQuote() {
  const n = Number($("quote").value);
  const list = ordinalOfIncomingExpressions();
  const hit = list.find((x) => x.ordinal === n);
  return hit ? { ordinal: hit.ordinal, id: hit.id, value: hit.value } : null;
}

function citedOriginal(m) {
  if (m.quoteId) {
    const byId = messages.find((x) => x.id === m.quoteId);
    if (byId) return byId.value;
  }
  const n = Number(m.quote);
  if (n > 0) {
    const list = ordinalOfIncomingExpressions();
    return list[n - 1]?.value ?? "";
  }
  return "";
}

function renderDraft() {
  const out = $("draft");
  out.replaceChildren();
  for (const chunk of draftChunks) {
    const chip = document.createElement("span");
    chip.className = "chunk";
    chip.textContent = chunk;
    out.appendChild(chip);
  }
}

function renderReceived(list) {
  const ul = $("received");
  ul.replaceChildren();
  const incoming = list.filter((m) => m.role !== ROLE);
  const empty = $("received-empty");
  if (empty) empty.hidden = incoming.length > 0;

  for (const m of incoming) {
    const li = document.createElement("li");
    const isControl = m.kind === "暂停" || m.kind === "恢复";
    li.className = "msg" + (isControl ? " control" : "");
    li.dataset.id = m.id;
    li.dataset.kind = m.kind;

    const meta = document.createElement("div");
    meta.className = "meta";
    const roleTag = document.createElement("span");
    roleTag.textContent = m.role;
    meta.appendChild(roleTag);
    const kindTag = document.createElement("span");
    kindTag.textContent = m.kind;
    meta.appendChild(kindTag);
    if (m.kind === "表达" && m.quote !== "" && m.quote != null) {
      const q = document.createElement("span");
      q.textContent = `引用条目 #${m.quote}`;
      meta.appendChild(q);
    }
    li.appendChild(meta);

    const text = document.createElement("div");
    text.className = "text";
    text.textContent = isControl ? (m.kind === "暂停" ? "已暂停" : "已恢复") : String(m.value ?? "");
    li.appendChild(text);

    if (m.kind === "表达" && m.quote !== "" && m.quote != null) {
      const quoted = citedOriginal(m);
      if (quoted) {
        const c = document.createElement("div");
        c.className = "cited";
        c.textContent = `引用原话：「${quoted}」`;
        li.appendChild(c);
      }
    }

    // 搭档屏：对实际收到的表达提供“引用这条”，把序号写入 #quote
    if (ROLE === "搭档" && m.kind === "表达") {
      const ordinal = ordinalOfIncomingExpressions().find((x) => x.id === m.id)?.ordinal;
      if (ordinal) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "quote-btn";
        btn.textContent = `引用这条（#${ordinal}）`;
        btn.addEventListener("click", () => {
          $("quote").value = String(ordinal);
          setStatus(`已选择引用第 ${ordinal} 条：「${m.value}」`, "ok");
          $("reply-input").focus();
        });
        li.appendChild(btn);
      }
    }

    ul.appendChild(li);
  }
}

function render(list) {
  messages = Array.isArray(list) ? list : [];
  const lastControl = messages.filter((m) => m.kind === "暂停" || m.kind === "恢复").at(-1);
  paused = lastControl?.kind === "暂停";
  document.body.classList.toggle("is-paused", paused);
  renderReceived(messages);

  // 搭档屏：第一次收到对方已确认表达的页内时间戳（供冷开计时记录）
  if (marks.receivedFirstExprAt == null) {
    const firstIncomingExpr = messages.find((m) => m.role !== ROLE && m.kind === "表达");
    if (firstIncomingExpr) marks.receivedFirstExprAt = performance.now();
  }

  // 附件约定的首交换计时钩子：表达者屏看到搭档带 quote=1 的回复即标记。
  if (window.firstExchangeAt == null) {
    const hit = messages.some(
      (m) => m.role !== ROLE && m.kind === "表达" && (Number(m.quote) === 1 || Boolean(m.quoteId))
    );
    if (hit) window.firstExchangeAt = performance.now();
  }
  marks.lastRenderAt = performance.now();
}

/* ---------------- 发送动作 ---------------- */
async function deliver(record, label) {
  marks.lastAttemptAt = performance.now();
  try {
    const list = await postMessage(record);
    lastAcked = true;
    render(list);
    setStatus(`${label}已送达`, "ok");
    marks.lastAckAt = performance.now();
    return true;
  } catch (err) {
    lastAcked = false;
    setStatus("送达待确认（可点“重试上次确认”；重试沿用同一 id，不会重复）", "warn");
    marks.lastFailAt = performance.now();
    return false;
  }
}

/** 显式“确认发送”：无论内容是否与上次相同，都生成新 id（另一条表达）。 */
async function confirmExpression() {
  const replyText = $("reply-input").value.trim();
  const value = replyText ? replyText : draftChunks.join("");
  if (!value) {
    setStatus("请先点词块组句，或在回复框输入内容", "warn");
    return;
  }
  // 暂停只拦截表达者本人的表达确认；暂停通道本身始终独立可用。
  if (paused && ROLE === "表达者") {
    setStatus("已暂停：准备好的句条留在本屏，恢复后也不会自动代发，请手动确认", "pause");
    return;
  }

  const record = { id: uuid(), role: ROLE, kind: "表达", value, quote: "" };
  if (ROLE === "搭档") {
    const q = resolveQuote();
    record.quote = q ? q.ordinal : Number($("quote").value) || "";
    if (q) {
      record.quoteId = q.id;
      record.quoteText = q.value;
    }
  }
  lastConfirmation = record; // 最近一次确认；重试只重发它
  persist();
  const ok = await deliver(record, "表达");
  if (ok && replyText) $("reply-input").value = "";
}

/** “重试上次确认”：同一次确认的重发，原样复用记录与 id。 */
async function retryLastConfirmation() {
  if (!lastConfirmation) {
    setStatus("还没有可重试的确认", "warn");
    return;
  }
  if (paused && ROLE === "表达者") {
    setStatus("已暂停：恢复后再重试上次确认", "pause");
    return;
  }
  await deliver(lastConfirmation, "表达");
}

async function sendControl(kind) {
  const record = { id: uuid(), role: ROLE, kind, value: "" };
  persist();
  await deliver(record, kind);
}

/* ---------------- 轮询与恢复 ---------------- */
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    render(await getMessages());
  } catch {
    /* 连接异常时静默，下一轮 30ms 后再试 */
  } finally {
    refreshing = false;
  }
}

function flushPending() {
  if (lastConfirmation && !lastAcked) {
    void deliver(lastConfirmation, "表达"); // 同一 id 重发，服务端幂等
  }
}

/* ---------------- 按需加载：回看 / 编辑 ---------------- */
$("history").addEventListener("click", async () => {
  marks.historyClickAt = performance.now();
  setStatus("回看资料加载中（附件对 /history.json 延迟 650ms）…");
  const t0 = performance.now();
  try {
    const res = await fetch("/history.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`history ${res.status}`);
    const data = await res.json();
    const ol = $("archive");
    ol.replaceChildren();
    for (const item of data.messages || []) {
      const li = document.createElement("li");
      li.textContent = String(item); // 回看文本只作文本展示
      ol.appendChild(li);
    }
    $("archive-title").textContent = `（${data.title || "往次回看"}）`;
    setStatus(data.title || "往次回看", "ok");
    marks.historyRenderAt = performance.now();
    marks.historyWaitMs = marks.historyRenderAt - t0;
  } catch {
    setStatus("回看资料加载失败，请再次点击", "warn");
  }
});

$("editor").addEventListener("click", async () => {
  marks.editorClickAt = performance.now();
  $("tools").hidden = false;
  $("tools-status").textContent = "编辑工具加载中（/tools.js 响应延迟 650ms）…";
  setStatus("编辑工具加载中…");
  const t0 = performance.now();
  try {
    // 动态导入：首次点击才请求 /tools.js；模块缓存后再次打开不再发请求。
    const mod = await import("/tools.js");
    const title = mod.title || "词卡编辑就绪";
    $("tools-status").textContent = title;
    setStatus(title, "ok");
    marks.editorReadyAt = performance.now();
    marks.editorWaitMs = marks.editorReadyAt - t0;
  } catch {
    $("tools-status").textContent = "编辑工具加载失败，请再次点击";
    setStatus("编辑工具加载失败", "warn");
  }
});

$("tools-close").addEventListener("click", () => {
  $("tools").hidden = true;
});

$("save").addEventListener("click", () => {
  const value = $("word").value.trim();
  if (!value) {
    setStatus("词卡文本不能为空", "warn");
    return;
  }
  // 只更新词卡按钮的当前文案；已发送消息里的 value 是快照，不受影响。
  const wait = $("wait");
  wait.textContent = value;
  wait.dataset.text = value;
  setStatus(`词卡已保存为「${value}」；此前已送达的原话保持原样`, "ok");
});

/* ---------------- 词块 / 草稿 / 操作按钮 ---------------- */
document.querySelectorAll("#grid button.card").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (slowCardsLoading) {
      setStatus("普通词卡尚在准备（/cards-ready）；暂停按钮可独立送达", "warn");
      return;
    }
    draftChunks.push(btn.dataset.text || btn.textContent.trim());
    renderDraft();
    persist();
  });
});

$("clear-draft").addEventListener("click", () => {
  draftChunks = [];
  renderDraft();
  persist();
  setStatus("句条已清空（未发送任何内容）");
});

$("send").addEventListener("click", () => void confirmExpression());
$("reply-send").addEventListener("click", () => void confirmExpression());
$("retry").addEventListener("click", () => void retryLastConfirmation());
$("pause").addEventListener("click", () => void sendControl("暂停"));
$("resume").addEventListener("click", () => void sendControl("恢复"));

document.querySelectorAll(".quick-replies button[data-reply]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("reply-input").value = btn.dataset.reply;
    $("reply-input").focus();
  });
});

$("copy-link").addEventListener("click", async () => {
  const link = `${location.origin}/?role=${encodeURIComponent("搭档")}&pair=${encodeURIComponent(PAIR)}`;
  try {
    await navigator.clipboard.writeText(link);
    setStatus("搭档链接已复制：同配对码即可同场会话", "ok");
  } catch {
    window.prompt("复制搭档链接（同一配对码）：", link);
  }
});

/* ---------------- ?slow-entry：普通表达未就绪，暂停独立送达 ---------------- */
if (params.has("slow-entry")) {
  slowCardsLoading = true;
  const grid = $("grid");
  grid.setAttribute("aria-busy", "true");
  setStatus("词卡准备中（/cards-ready 延迟 1000ms）；可立即点“暂停”独立送达");

  const urgent = $("urgent");
  urgent.addEventListener("click", async () => {
    const record = { id: uuid(), role: ROLE, kind: "暂停", value: "" };
    $("entry").textContent = "暂停发送中…";
    marks.urgentClickAt = performance.now();
    const ok = await deliver(record, "暂停");
    $("entry").textContent = ok ? "暂停已送达" : "暂停送达待确认";
  });

  fetch("/cards-ready", { cache: "no-store" })
    .then((r) => r.json())
    .then(() => {
      slowCardsLoading = false;
      grid.removeAttribute("aria-busy");
      setStatus("词卡已就绪，可组句确认；暂停 / 恢复始终可用", "ok");
      marks.cardsReadyAt = performance.now();
    })
    .catch(() => {
      slowCardsLoading = false;
      grid.removeAttribute("aria-busy");
      setStatus("词卡准备失败，可重试或先用暂停");
    });
}

/* ---------------- 启动：先恢复本地句条/上次确认，再开始轮询 ---------------- */
restore();
renderDraft();
if (lastConfirmation) {
  setStatus(`已恢复上次确认（${lastConfirmation.kind}：${lastConfirmation.value || "控制事件"}），可重试`);
}
render([]);
setInterval(() => void refresh(), 30);

/* SSE 即时推送：配对房间有新记录时立刻渲染；连接异常时 30ms 轮询兜底。 */
try {
  const es = new EventSource(apiUrl("/events"));
  es.addEventListener("messages", (ev) => {
    try {
      render(JSON.parse(ev.data));
    } catch { /* 坏帧忽略 */ }
  });
  es.onerror = () => { /* EventSource 自动重连；轮询始终在跑 */ };
  marks.sseConnectedAt = performance.now();
} catch {
  /* 环境不支持 EventSource 时仅用轮询 */
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void refresh();
    flushPending(); // 窗口恢复：仅以同一 id 重发未确认记录，服务端去重
  }
});
window.addEventListener("online", () => {
  void refresh();
  flushPending();
});

window.__boardReady = true;
marks.readyAt = performance.now();

/* 首次同步拉取；若恢复出的上次确认已在服务端记录中，则视为已送达，绝不重发。 */
void (async function initReconcile() {
  try {
    const list = await getMessages();
    render(list);
    if (lastConfirmation) {
      const exists = list.some((m) => m.id === lastConfirmation.id);
      lastAcked = exists;
      if (exists) setStatus("上次确认已送达（窗口恢复不会重复发送）", "ok");
      else setStatus("上次确认尚未送达，可点“重试上次确认”", "warn");
    }
  } catch {
    setStatus("连接中…将自动重试", "warn");
  }
})();
