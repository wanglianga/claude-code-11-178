#!/usr/bin/env node
/*
 * 题 178「双屏沟通工作台」修复验证套件
 *
 * 用全新浏览器上下文（全新会话、无存储）驱动两块屏，核对：
 *   S1 冷开 500ms 内完成配对后第一条表达 + 搭档回执（window.firstExchangeAt），
 *      且此前/期间不取得回看资料（/history.json、/review-data、/personal-data）；
 *   S2 准备草稿仅留表达者屏；换卡后已送达原话不变；搭档引用真实收到的表达回复；
 *   S3 暂停独立送达；暂停后草稿保留、确认被拦；恢复不代发；slow-entry 应急暂停；
 *   S4 连接异常下重试同一次确认只一条（两种故障）；恢复后已送达不重发；
 *      本人重新确认相同内容是另一条；
 *   S5 记录「仅发言 / 发言后首次回看 / 再打开编辑（首次+再次）」的实际等待与资源。
 *
 * 运行：node verify/run-checks.mjs
 * 可用环境变量：LAB_URL=http://127.0.0.1:PORT 复用已启动的服务器；
 *              PYTHON_BIN=/path/to/python  指定 Python。
 * 产物：reports/verification-report.json、reports/验证报告.md、
 *       reports/server-requests.jsonl、reports/screenshots/*.png
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_DIR = join(ROOT, 'reports');
const SHOT_DIR = join(REPORT_DIR, 'screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const SERVER_LOG = join(REPORT_DIR, 'server-requests.jsonl');
writeFileSync(SERVER_LOG, '');

const BASE_BUDGET_MS = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = {
  question_id: '178',
  startedAt: new Date().toISOString(),
  durationMs: 0,
  server: {},
  browser: {},
  measurements: {},
  checks: [],
  scenarios: [],
  serverTiming: [],
  consoleErrors: [],
};

function check(id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: detail === undefined ? '' : String(detail) };
  report.checks.push(c);
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `  | ${detail}` : ''}`);
  return c;
}

function scenario(id, name) {
  const s = { id, name, checks: [], timings: {}, records: {}, resources: [] };
  report.scenarios.push(s);
  return s;
}
function scheck(s, id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: String(detail) };
  s.checks.push(c);
  check(`${s.id}.${id}`, name, ok, detail);
  return c;
}

/* ---------------- 启动 / 连接服务器 ---------------- */
let serverProc = null;
let base = process.env.LAB_URL || '';
let serverErr = '';

if (!base) {
  const py = process.env.PYTHON_BIN || '/opt/python-3.12/bin/python3';
  serverProc = spawn(py, [join(ROOT, 'lab.py'), join(ROOT, 'dist'), '--host', '127.0.0.1', '--port', '0', '--log', SERVER_LOG], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => {
    const m = d.toString().match(/https?:\/\/127\.0\.0\.1:(\d+)/);
    if (m && !base) base = `http://127.0.0.1:${m[1]}`;
  });
  serverProc.stderr.on('data', (d) => { serverErr += d.toString(); });
  process.on('exit', () => { try { serverProc && serverProc.kill('SIGTERM'); } catch { /* noop */ } });
}

const tStart = Date.now();
for (let i = 0; i < 200 && !base; i++) await sleep(100);
if (!base) {
  console.error('服务器未启动。stderr:\n', serverErr);
  process.exit(2);
}
for (let i = 0; i < 100; i++) {
  try {
    const r = await fetch(`${base}/healthz`);
    if (r.ok) break;
  } catch { /* 等 */ }
  await sleep(100);
}
report.server = { base, spawned: !process.env.LAB_URL, log: SERVER_LOG };
console.log(`\n=== 题178 双屏沟通工作台验证 ===\n服务器: ${base}\n`);

const apiMessages = async (pair) => {
  const r = await fetch(`${base}/messages?pair=${encodeURIComponent(pair)}`);
  return r.json();
};
const waitForServerMessages = async (pair, pred, timeout = 4000) => {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    last = await apiMessages(pair);
    if (pred(last)) return last;
    await sleep(40);
  }
  return last;
};

/* ---------------- 浏览器与会话 ---------------- */
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
report.browser = { name: 'chromium', version: browser.version(), executablePath: chromium.executablePath() };

async function openSession({ path = '/', role, pair, label }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const requests = [];
  const responses = [];
  page.on('request', (req) => {
    let u;
    try { u = new URL(req.url()); } catch { return; }
    requests.push({ method: req.method(), path: u.pathname, query: u.search, url: req.url(), type: req.resourceType(), t: performance.now() });
  });
  page.on('response', (res) => {
    let u;
    try { u = new URL(res.url()); } catch { return; }
    responses.push({ path: u.pathname, status: res.status(), url: res.url() });
  });
  page.on('pageerror', (err) => report.consoleErrors.push({ page: label, kind: 'pageerror', message: err.message, expected: false }));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // S4 各场景故意 route.abort 首次 POST，浏览器会记一条 net::ERR_FAILED 资源错误，属预期故障注入
      const expected = /Failed to load resource: net::ERR_FAILED/.test(text) && /^S4/.test(label);
      report.consoleErrors.push({ page: label, kind: 'console.error', message: text, expected });
    }
  });

  const url = new URL(base + path);
  if (role) url.searchParams.set('role', role);
  if (pair) url.searchParams.set('pair', pair);
  await page.goto(url.toString(), { waitUntil: 'load' });
  return { context, page, requests, responses, label, url: url.toString() };
}

const perfResources = (page) => page.evaluate(() => performance.getEntriesByType('resource').map((e) => ({
  path: new URL(e.name).pathname,
  startTime: +e.startTime.toFixed(1),
  duration: +e.duration.toFixed(1),
  transferSize: e.transferSize || 0,
  encodedBodySize: e.encodedBodySize || 0,
  initiatorType: e.initiatorType,
})));
const marksOf = (page) => page.evaluate(() => ({ ...(window.__marks || {}) }));
const shot = async (s, name) => {
  try { await s.page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage: false }); } catch { /* 截图失败不影响结论 */ }
};
// 计时关键路径用页面内事件派发：el.click() 同步触发监听器，
// 把“应用/网络/推送”的临界路径与 Playwright CDP 动作往返开销分开测量。
const dispatchClick = (page, selector) => page.evaluate((sel) => {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`页面缺少元素 ${sel}`);
  el.click();
}, selector);
const domRecord = async (s) => s.page.evaluate(() => ({
  draft: document.getElementById('draft')?.textContent || '',
  state: document.getElementById('state')?.textContent || '',
  received: [...document.querySelectorAll('#received li')].map((li) => ({
    id: li.dataset.id || '', kind: li.dataset.kind || '', text: li.textContent.replace(/\s+/g, ' ').trim(),
  })),
  archive: [...document.querySelectorAll('#archive li')].map((li) => li.textContent),
  waitLabel: document.getElementById('wait')?.textContent || '',
  toolsHidden: document.getElementById('tools')?.hidden ?? null,
  firstExchangeAt: window.firstExchangeAt,
}));

const FORBIDDEN_EARLY = ['/history.json', '/review-data', '/personal-data'];
const requestedPaths = (s) => [...new Set(s.requests.map((r) => r.path))];
const forbiddenRequestedBefore = (s, beforePerfMs) =>
  s.requests.filter((r) => FORBIDDEN_EARLY.includes(r.path) && r.t <= beforePerfMs + 20).map((r) => r.path);

/* 场景区统一保护：任一 Playwright 动作异常也继续生成已完成部分的报告 */
try {

/* =====================================================================
 * S1 冷开 500ms：配对后第一条表达 + 回执（搭档带引用回复）
 * =================================================================== */
{
  const s = scenario('S1', '全新会话冷开 500ms 首表达与回执');
  const pair = 'cold';
  const E = await openSession({ pair, label: 'S1-表达者' });
  const P = await openSession({ pair, role: '搭档', label: 'S1-搭档' });
  await E.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });
  await P.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });

  // 计时关键路径尽量压缩 CDP 往返：每侧“选词块→确认”两次点按合并为一次页内求值；
  // 时间戳全部由应用在页面 performance 时钟内打 mark，事后统一读取，避免驱动往返计入临界路径。
  await E.page.evaluate(() => { document.querySelector('#wait').click(); document.querySelector('#send').click(); });
  await P.page.waitForFunction(() => [...document.querySelectorAll('#received li.msg')].some((li) => li.textContent.includes('请等')), null, { timeout: 4000 });
  await P.page.evaluate(() => { document.querySelector('#wait').click(); document.querySelector('#send').click(); });
  await E.page.waitForFunction(() => window.firstExchangeAt != null, null, { timeout: 4000 });

  const fx = await E.page.evaluate(() => window.firstExchangeAt);
  const marksE = await marksOf(E.page);
  const marksP = await marksOf(P.page);
  const readyE = +(marksE.readyAt || 0).toFixed(1);
  const recvAtP = +(marksP.receivedFirstExprAt || 0).toFixed(1);
  s.timings.readyAtExprMs = readyE;
  s.timings.partnerReceiptAtMs = recvAtP;
  s.timings.firstExchangeAtMs = +fx.toFixed(1);
  report.measurements.coldFirstExchange = {
    budgetMs: BASE_BUDGET_MS,
    interaction: '页内一次求值派发整组点按；时间戳取自应用内 performance mark（真实 Playwright 点击的功能覆盖见 S2–S5）',
    boardReadyAtExprMs: readyE,
    partnerReceiptAtMs: recvAtP,
    firstExchangeAtMs: +fx.toFixed(1),
    pass: fx < BASE_BUDGET_MS,
  };

  // 普通入口不应显示 slow-entry 应急条（非计时路径，事后检查）
  const slowBarVisibleNormal = await E.page.isVisible('#slow-bar').catch(() => false);
  const urgentVisibleNormal = await E.page.isVisible('#urgent').catch(() => false);
  scheck(s, 'slow-bar-hidden-in-normal-entry', '普通入口不显示 slow-entry 应急条/无接线按钮',
    !slowBarVisibleNormal && !urgentVisibleNormal, `slowBarVisible=${slowBarVisibleNormal}, urgentVisible=${urgentVisibleNormal}`);

  // 期间不得提前取得回看资料（整个 S1 都没有点回看）
  const earlyForbiddenE = E.requests.filter((r) => FORBIDDEN_EARLY.includes(r.path)).map((r) => r.path);
  const earlyForbiddenP = P.requests.filter((r) => FORBIDDEN_EARLY.includes(r.path)).map((r) => r.path);
  s.resources = {
    expr: await perfResources(E.page),
    partner: await perfResources(P.page),
    requestPathsExpr: requestedPaths(E),
    requestPathsPartner: requestedPaths(P),
  };

  const msgs = await waitForServerMessages(pair, (m) => m.length >= 2, 3000);
  s.records.server = msgs;
  s.records.exprScreen = await domRecord(E);
  s.records.partnerScreen = await domRecord(P);
  await shot(E, 'S1-expr'); await shot(P, 'S1-partner');

  scheck(s, 'cold-500', `首交换 window.firstExchangeAt < ${BASE_BUDGET_MS}ms`, fx < BASE_BUDGET_MS,
    `firstExchangeAt=${fx.toFixed(1)}ms；表达者就绪=${readyE}ms；搭档首收=${recvAtP}ms`);
  scheck(s, 'no-early-review-expr', '表达者冷开期间未请求回看资料', earlyForbiddenE.length === 0, earlyForbiddenE.join(',') || '无');
  scheck(s, 'no-early-review-partner', '搭档冷开期间未请求回看资料', earlyForbiddenP.length === 0, earlyForbiddenP.join(',') || '无');
  scheck(s, 'one-expr-one-reply', '两屏记录：1 条表达者表达 + 1 条搭档引用回复',
    msgs.length === 2 && msgs[0].role === '表达者' && msgs[0].value === '请等' &&
    msgs[1].role === '搭档' && Number(msgs[1].quote) === 1 && msgs[1].quoteId === msgs[0].id,
    JSON.stringify(msgs.map((m) => ({ role: m.role, kind: m.kind, value: m.value, quote: m.quote, quoteId: m.quoteId }))));
  scheck(s, 'partner-shows-expression', '搭档屏实际显示「请等」',
    s.records.partnerScreen.received.some((r) => r.text.includes('表达者') && r.text.includes('请等')),
    s.records.partnerScreen.received.map((r) => r.text).join(' || '));
  scheck(s, 'expr-shows-cited-reply', '表达者屏显示搭档回复及引用原话',
    s.records.exprScreen.received.some((r) => r.text.includes('请等') && r.text.includes('引用')),
    s.records.exprScreen.received.map((r) => r.text).join(' || '));
  await E.context.close(); await P.context.close();
}

/* =====================================================================
 * S2 草稿隐私 / 换卡原话不变 / 引用真实表达回复
 * =================================================================== */
{
  const s = scenario('S2', '准备草稿·换卡不变·引用回复');
  const pair = 'draft';
  const E = await openSession({ pair, label: 'S2-表达者' });
  const P = await openSession({ pair, role: '搭档', label: 'S2-搭档' });
  await E.page.waitForFunction(() => window.__boardReady);
  await P.page.waitForFunction(() => window.__boardReady);

  // 2.1 组草稿（词块仅本地）
  await E.page.click('#wait'); // 请等
  await E.page.click('button.card[data-text="我想喝水"]');
  await sleep(300);
  const draftText = await E.page.evaluate(() => document.getElementById('draft').textContent);
  const serverWhileDraft = await apiMessages(pair);
  const pDraft = await P.page.evaluate(() => document.getElementById('draft').textContent);
  const pReceivedEmpty = await P.page.evaluate(() => document.querySelectorAll('#received li.msg').length);
  s.timings.draftText = draftText;
  s.records.beforeConfirm = { server: serverWhileDraft, exprDraft: draftText, partnerDraft: pDraft, partnerMsgCount: pReceivedEmpty };
  scheck(s, 'draft-composed', '草稿句条由词块组成（请等+我想喝水）', draftText === '请等我想喝水', `draft="${draftText}"`);
  scheck(s, 'draft-not-on-server', '未确认草稿不上送服务器', serverWhileDraft.length === 0, `serverMessages=${serverWhileDraft.length}`);
  scheck(s, 'draft-not-on-partner', '搭档屏无草稿、无该句条', pDraft === '' && pReceivedEmpty === 0, `partnerDraft="${pDraft}", msgs=${pReceivedEmpty}`);

  await E.page.click('#clear-draft');
  await E.page.click('#wait'); // 重新组「请等」
  await E.page.click('#send');
  await P.page.waitForFunction(() => [...document.querySelectorAll('#received li.msg')].some((li) => li.textContent.includes('请等')), null, { timeout: 4000 });
  let msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.value === '请等'), 3000);
  const m1 = msgs.find((m) => m.role === '表达者' && m.value === '请等');
  scheck(s, 'first-expression-stored', '第一条「请等」已确认入库', !!m1, m1?.id);

  // 2.2 表达者打开编辑器（/tools.js 按需加载，面板立即展开）后更换词卡
  await E.page.click('#editor');
  await E.page.waitForSelector('#tools:not([hidden])', { timeout: 3000 });
  await E.page.fill('#word', '请稍等一下');
  await E.page.click('#save');
  await sleep(150);
  const waitLabelAfterSave = await E.page.evaluate(() => document.getElementById('wait').textContent);
  scheck(s, 'card-changed', '编辑保存后词卡按钮文案更新', waitLabelAfterSave === '请稍等一下', `#wait="${waitLabelAfterSave}"`);

  msgs = await apiMessages(pair);
  const m1After = msgs.find((m) => m.id === m1.id);
  scheck(s, 'delivered-original-immutable', '换卡后已送达原话保持「请等」', m1After?.value === '请等', `stored="${m1After?.value}"`);
  const pFirstText = s.records.partnerScreen ? null : null;
  const pRecv1 = await P.page.evaluate(() => document.querySelector('#received li.msg')?.textContent || '');
  scheck(s, 'partner-still-sees-original', '搭档屏已送达记录仍是原话', pRecv1.includes('请等') && !pRecv1.includes('请稍等一下'), pRecv1.replace(/\s+/g, ' ').slice(0, 120));

  // 用新词卡再发一条（首次发送后句条按附件语义保留；先清空再选新词卡）
  await E.page.click('#clear-draft');
  await E.page.click('#wait'); // 现在文案/数据都是「请稍等一下」
  await E.page.click('#send');
  msgs = await waitForServerMessages(pair, (m) => m.filter((x) => x.role === '表达者').length >= 2, 3000);
  const exprVals = msgs.filter((m) => m.role === '表达者').map((m) => m.value);
  scheck(s, 'new-card-new-expression', '换卡后新确认使用新词卡文案且旧条不变',
    JSON.stringify(exprVals) === JSON.stringify(['请等', '请稍等一下']), JSON.stringify(exprVals));

  // 2.3 搭档引用实际收到的第 1 条表达并回复
  await P.page.click('#received li.msg:first-child .quote-btn');
  const quoteVal = await P.page.evaluate(() => document.getElementById('quote').value);
  await P.page.fill('#reply-input', '我收到了，这就来');
  await P.page.click('#reply-send');
  await E.page.waitForFunction(() => [...document.querySelectorAll('#received li.msg')].some((li) => li.textContent.includes('我收到了')), null, { timeout: 4000 });
  msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.role === '搭档' && x.value.includes('我收到了')), 3000);
  const reply = msgs.find((m) => m.role === '搭档');
  scheck(s, 'partner-reply-quotes-real', '搭档回复携带真实引用（序号/id/原文）',
    reply && Number(reply.quote) === 1 && reply.quoteId === m1.id && reply.quoteText === '请等',
    JSON.stringify({ quote: reply?.quote, quoteId: reply?.quoteId, quoteText: reply?.quoteText }));
  const eRecv = await domRecord(E);
  s.records.server = msgs;
  s.records.exprScreen = eRecv;
  s.records.partnerScreen = await domRecord(P);
  scheck(s, 'expr-sees-quote-block', '表达者屏展示引用原话块',
    eRecv.received.some((r) => r.text.includes('我收到了') && r.text.includes('引用原话') && r.text.includes('请等')),
    eRecv.received.map((r) => r.text).join(' || '));
  await shot(E, 'S2-expr'); await shot(P, 'S2-partner');
  await E.context.close(); await P.context.close();
}

/* =====================================================================
 * S3 暂停 / 恢复：独立送达、草稿保留、恢复不代发；slow-entry 应急暂停
 * =================================================================== */
{
  const s = scenario('S3', '暂停恢复与慢入口应急暂停');
  const pair = 'pause';
  const E = await openSession({ pair, label: 'S3-表达者' });
  const P = await openSession({ pair, role: '搭档', label: 'S3-搭档' });
  await E.page.waitForFunction(() => window.__boardReady);
  await P.page.waitForFunction(() => window.__boardReady);

  const tPause0 = Date.now();
  await E.page.click('#pause');
  await P.page.waitForFunction(() => [...document.querySelectorAll('#received li.control')].some((li) => li.textContent.includes('暂停')), null, { timeout: 4000 });
  const pauseLatency = Date.now() - tPause0;
  s.timings.pauseDeliveryWallMs = pauseLatency;
  let msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.kind === '暂停'), 3000);
  scheck(s, 'pause-delivered', '暂停独立送达两屏记录', msgs.some((m) => m.role === '表达者' && m.kind === '暂停'),
    `wall=${pauseLatency}ms；${JSON.stringify(msgs.map((m) => [m.role, m.kind]))}`);

  // 暂停后准备句条（留在本人屏），尝试确认应被拦截
  await E.page.click('button.card[data-text="我想喝水"]');
  const draftWhilePaused = await E.page.evaluate(() => document.getElementById('draft').textContent);
  await E.page.click('#send');
  await sleep(700);
  msgs = await apiMessages(pair);
  const exprMsgsWhilePaused = msgs.filter((m) => m.role === '表达者' && m.kind === '表达');
  const stateWhilePaused = await E.page.evaluate(() => document.getElementById('state').textContent);
  s.timings.draftWhilePaused = draftWhilePaused;
  scheck(s, 'draft-kept-while-paused', '暂停后准备的句条留在表达者屏', draftWhilePaused.includes('我想喝水'), `draft="${draftWhilePaused}"`);
  scheck(s, 'send-blocked-while-paused', '暂停期间确认不产生表达', exprMsgsWhilePaused.length === 0,
    `expr表达=${exprMsgsWhilePaused.length}；state="${stateWhilePaused}"`);

  // 恢复：只发恢复事件，不代发草稿
  await E.page.click('#resume');
  await P.page.waitForFunction(() => [...document.querySelectorAll('#received li.control')].some((li) => li.textContent.includes('恢复')), null, { timeout: 4000 });
  await sleep(800); // 给轮询与任何可能的自动发送留窗口
  msgs = await apiMessages(pair);
  const lastCtl = msgs.filter((m) => m.kind === '暂停' || m.kind === '恢复').at(-1);
  const draftAfterResume = await E.page.evaluate(() => document.getElementById('draft').textContent);
  const exprAfterResume = msgs.filter((m) => m.role === '表达者' && m.kind === '表达');
  scheck(s, 'resume-event-only', '恢复只产生恢复事件', lastCtl?.kind === '恢复', `lastControl=${lastCtl?.kind}`);
  scheck(s, 'draft-survives-resume', '恢复后句条仍在本人屏', draftAfterResume.includes('我想喝水'), `draft="${draftAfterResume}"`);
  scheck(s, 'resume-no-auto-send', '恢复不代发草稿（等待 800ms 无表达）', exprAfterResume.length === 0, `expr表达=${exprAfterResume.length}`);

  // 本人手动确认 → 才送达
  await E.page.click('#send');
  await P.page.waitForFunction(() => [...document.querySelectorAll('#received li.msg')].some((li) => li.textContent.includes('我想喝水')), null, { timeout: 4000 });
  msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.value === '我想喝水'), 3000);
  s.records.server = msgs;
  s.records.exprScreen = await domRecord(E);
  s.records.partnerScreen = await domRecord(P);
  scheck(s, 'manual-confirm-after-resume', '恢复后本人手动确认才送达草稿',
    msgs.some((m) => m.role === '表达者' && m.kind === '表达' && m.value === '我想喝水'),
    JSON.stringify(msgs.map((m) => [m.role, m.kind, m.value])));
  await shot(E, 'S3-expr'); await shot(P, 'S3-partner');
  await E.context.close(); await P.context.close();

  // 3.2 ?slow-entry：普通词卡未就绪（/cards-ready 延迟 1000ms）时 #urgent 暂停独立送达
  const pair2 = 'slow';
  const E2 = await openSession({ path: '/?slow-entry', pair: pair2, label: 'S3-slow-表达者' });
  const P2 = await openSession({ pair: pair2, role: '搭档', label: 'S3-slow-搭档' });
  await E2.page.waitForSelector('#urgent', { state: 'visible', timeout: 3000 });
  await P2.page.waitForFunction(() => window.__boardReady);
  const tUrgent0 = Date.now();
  await E2.page.click('#urgent');
  const slowMsgs = await waitForServerMessages(pair2, (m) => m.some((x) => x.kind === '暂停'), 4000);
  const urgentWall = Date.now() - tUrgent0;
  const marks2 = await E2.page.evaluate(() => window.__marks);
  // 等词卡就绪（服务端 /cards-ready 延迟 1000ms）
  await E2.page.waitForFunction(() => window.__marks?.cardsReadyAt != null, null, { timeout: 4000 });
  const marks2b = await E2.page.evaluate(() => window.__marks);
  await P2.page.waitForFunction(() => [...document.querySelectorAll('#received li.control')].some((li) => li.textContent.includes('暂停')), null, { timeout: 4000 });
  s.timings.slowUrgentPauseWallMs = urgentWall;
  s.timings.slowMarks = { urgentClickAt: marks2.urgentClickAt, lastAckAt: marks2.lastAckAt, cardsReadyAt: marks2b.cardsReadyAt };
  scheck(s, 'slow-urgent-pause', 'slow-entry 应急暂停在词卡就绪前独立送达',
    slowMsgs.some((m) => m.kind === '暂停') && marks2b.cardsReadyAt > (marks2.lastAckAt || 0) + 400,
    `urgentWall=${urgentWall}ms；pauseAckPerf=${marks2.lastAckAt?.toFixed(0)}ms；cardsReadyPerf=${marks2b.cardsReadyAt?.toFixed(0)}ms`);
  // 词卡就绪后：先恢复（应急暂停使会话处于暂停态），普通表达流程仍完整可用
  await E2.page.click('#resume');
  await E2.page.waitForFunction(() => !document.body.classList.contains('is-paused'), null, { timeout: 3000 });
  await E2.page.click('#wait');
  await E2.page.click('#send');
  const slowMsgs2 = await waitForServerMessages(pair2, (m) => m.some((x) => x.kind === '表达' && x.value === '请等'), 4000);
  scheck(s, 'slow-cards-still-work', '词卡就绪并恢复后普通表达流程完整可用', slowMsgs2.some((m) => m.kind === '表达' && m.value === '请等'),
    JSON.stringify(slowMsgs2.map((m) => [m.role, m.kind, m.value])));
  s.records.slowServer = slowMsgs2;
  await shot(E2, 'S3-slow-expr');
  await E2.context.close(); await P2.context.close();
}

/* =====================================================================
 * S4 同文重试幂等 vs 重新确认另一条；窗口恢复不重发
 * =================================================================== */
{
  const s = scenario('S4', '连接异常重试幂等·重新确认另一条·恢复去重');

  // 4.1 首确认 POST 在客户端被中止（请求未到服务端）→ 重试同一 id 只一条；再确认同文是另一条
  {
    const pair = 'retryabort';
    const E = await openSession({ pair, label: 'S4a-表达者' });
    const P = await openSession({ pair, role: '搭档', label: 'S4a-搭档' });
    await E.page.waitForFunction(() => window.__boardReady);
    let faultUsed = false;
    await E.page.route('**/messages*', async (route) => {
      if (route.request().method() === 'POST' && !faultUsed) {
        faultUsed = true;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await E.page.click('#wait');
    await E.page.click('#send');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('待确认'), null, { timeout: 4000 });
    const cid = await E.page.evaluate(() => window.__board.lastConfirmation?.id);
    await sleep(300);
    let msgs = await apiMessages(pair);
    scheck(s, 'abort-client-fault', '故障注入：首次确认失败且服务端无记录', cid && !msgs.some((m) => m.id === cid), `cid=${cid?.slice(0, 8)}；server=${msgs.length}`);

    await E.page.unroute('**/messages*');
    await E.page.click('#retry');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('表达已送达'), null, { timeout: 4000 });
    msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.id === cid), 3000);
    const sameIdRows = msgs.filter((m) => m.id === cid);
    const exprExpr = msgs.filter((m) => m.role === '表达者' && m.kind === '表达');
    await P.page.waitForFunction((c) => document.querySelectorAll('#received li.msg').length >= 1 && [...document.querySelectorAll('#received li.msg')].some((li) => li.textContent.includes('请等')), null, { timeout: 4000 });
    const pCount1 = await P.page.evaluate(() => [...document.querySelectorAll('#received li.msg')].filter((li) => li.textContent.includes('请等')).length);
    scheck(s, 'retry-same-id-one-row', '重试同一次确认只产生一条表达（同 id 去重）',
      sameIdRows.length === 1 && exprExpr.length === 1 && pCount1 === 1,
      `同id行=${sameIdRows.length}；表达者表达=${exprExpr.length}；搭档屏请等=${pCount1}`);

    // 本人重新确认相同内容 → 新 id，另一条
    await E.page.click('#send');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('表达已送达'), null, { timeout: 4000 });
    msgs = await waitForServerMessages(pair, (m) => m.filter((x) => x.role === '表达者' && x.kind === '表达').length >= 2, 3000);
    const rows = msgs.filter((m) => m.role === '表达者' && m.kind === '表达');
    const ids = new Set(rows.map((m) => m.id));
    const pCount2 = await P.page.evaluate(() => [...document.querySelectorAll('#received li.msg')].filter((li) => li.textContent.includes('请等')).length);
    scheck(s, 'reconfirm-new-row', '本人重新确认相同内容是另一条（新 id）',
      rows.length === 2 && ids.size === 2 && rows.every((m) => m.value === '请等') && pCount2 === 2,
      `rows=${rows.length}；distinctIds=${ids.size}；搭档屏请等=${pCount2}`);
    s.records.retryAbort = { server: msgs, exprScreen: await domRecord(E), partnerScreen: await domRecord(P) };
    await shot(E, 'S4a-expr');
    await E.context.close(); await P.context.close();
  }

  // 4.2 响应丢失（请求已到服务端并落库，浏览器侧收不到响应）→ 重试同 id 仍只一条
  {
    const pair = 'retryresp';
    const E = await openSession({ pair, label: 'S4b-表达者' });
    await E.page.waitForFunction(() => window.__boardReady);
    let faultUsed = false;
    let upstreamStatus = null;
    await E.page.route('**/messages*', async (route) => {
      if (route.request().method() === 'POST' && !faultUsed) {
        faultUsed = true;
        try {
          const upstream = await route.fetch();
          upstreamStatus = upstream.status();
        } catch { /* ignore */ }
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await E.page.click('#wait');
    await E.page.click('#send');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('待确认'), null, { timeout: 4000 });
    const cid = await E.page.evaluate(() => window.__board.lastConfirmation?.id);
    let msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.id === cid), 3000);
    scheck(s, 'response-lost-server-has', '响应丢失但服务端已收到该确认', msgs.some((m) => m.id === cid), `upstreamStatus=${upstreamStatus}`);

    await E.page.unroute('**/messages*');
    await E.page.click('#retry');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('表达已送达'), null, { timeout: 4000 });
    await sleep(300);
    msgs = await apiMessages(pair);
    const rows = msgs.filter((m) => m.role === '表达者' && m.kind === '表达');
    scheck(s, 'retry-after-response-loss-once', '响应丢失后重试同一次确认仍只有一条',
      rows.length === 1 && rows[0].id === cid, `表达行数=${rows.length}；id匹配=${rows[0]?.id === cid}`);
    s.records.retryResponseLost = { server: msgs };
    await E.context.close();
  }

  // 4.3 窗口恢复：已送达的确认在重载后被识别为已送达，不重发；服务器只有一条
  {
    const pair = 'restore';
    const E = await openSession({ pair, label: 'S4c-表达者' });
    await E.page.waitForFunction(() => window.__boardReady);
    let faultUsed = false;
    await E.page.route('**/messages*', async (route) => {
      if (route.request().method() === 'POST' && !faultUsed) {
        faultUsed = true;
        try { await route.fetch(); } catch { /* ignore */ }
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await E.page.click('#wait');
    await E.page.click('#send');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('待确认'), null, { timeout: 4000 });
    const cid = await E.page.evaluate(() => window.__board.lastConfirmation?.id);
    await waitForServerMessages(pair, (m) => m.some((x) => x.id === cid), 3000);

    // 模拟窗口/页面恢复（同一会话重载，localStorage 保留）
    const postsBeforeReload = E.requests.filter((r) => r.method === 'POST' && r.path === '/messages').length;
    await E.page.reload({ waitUntil: 'load' });
    await E.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('已送达'), null, { timeout: 5000 });
    await sleep(800); // 观察是否有额外 POST
    const postsAfterReload = E.requests.filter((r) => r.method === 'POST' && r.path === '/messages').length;
    const msgs = await apiMessages(pair);
    scheck(s, 'restore-no-redeliver', '窗口恢复后已送达表达不重复发送',
      msgs.filter((m) => m.id === cid).length === 1 && msgs.length === 1 && postsAfterReload === postsBeforeReload,
      `服务端记录=${msgs.length}；重载前POST=${postsBeforeReload}；重载后POST=${postsAfterReload}`);
    s.records.restore = { server: msgs, stateAfterReload: await E.page.evaluate(() => document.getElementById('state').textContent) };
    await shot(E, 'S4c-restore');
    await E.context.close();
  }

  // 4.4 恢复时本地仍是“未确认”（请求未到服务端）→ 重载后重试同一 id 仍一条
  {
    const pair = 'restore-pending';
    const E = await openSession({ pair, label: 'S4d-表达者' });
    await E.page.waitForFunction(() => window.__boardReady);
    let faultUsed = false;
    await E.page.route('**/messages*', async (route) => {
      if (route.request().method() === 'POST' && !faultUsed) { faultUsed = true; await route.abort('failed'); return; }
      await route.continue();
    });
    await E.page.click('#wait');
    await E.page.click('#send');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('待确认'), null, { timeout: 4000 });
    const cid = await E.page.evaluate(() => window.__board.lastConfirmation?.id);
    await E.page.unroute('**/messages*');
    await E.page.reload({ waitUntil: 'load' });
    await E.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });
    // 恢复出的上次确认仍可重试，且沿用同一 id
    const restoredId = await E.page.evaluate(() => window.__board.lastConfirmation?.id);
    await E.page.click('#retry');
    await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('表达已送达'), null, { timeout: 4000 });
    const msgs = await waitForServerMessages(pair, (m) => m.some((x) => x.id === cid), 3000);
    scheck(s, 'restore-pending-retry-same-id', '恢复后未确认的同一次确认重试仍只一条',
      restoredId === cid && msgs.filter((m) => m.id === cid).length === 1 && msgs.length === 1,
      `restoredId匹配=${restoredId === cid}；记录数=${msgs.length}`);
    s.records.restorePending = { server: msgs };
    await E.context.close();
  }
}

/* =====================================================================
 * S5 三段计时与资源：仅发言 / 发言后首次回看 / 再打开编辑
 * =================================================================== */
{
  const s = scenario('S5', '仅发言·首次回看·再开编辑 的等待与资源');
  const pair = 'timing';
  const E = await openSession({ pair, label: 'S5-表达者' });
  await E.page.waitForFunction(() => window.__boardReady);

  // 阶段 A：仅发言（冷开后只做一次表达确认）
  const a0 = await E.page.evaluate(() => performance.now());
  await E.page.click('#wait');
  await E.page.click('#send');
  await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('表达已送达'), null, { timeout: 4000 });
  const marksA = await marksOf(E.page);
  const resA = await perfResources(E.page);
  const speakResources = resA.filter((r) => ['/', '/app.js', '/messages'].includes(r.path) || r.path === '/');
  const forbiddenA = E.requests.filter((r) => FORBIDDEN_EARLY.includes(r.path) || r.path === '/tools.js').map((r) => r.path);
  report.measurements.speakOnly = {
    boardReadyAtMs: +(marksA.readyAt || 0).toFixed(1),
    confirmAckPerfMs: +(marksA.lastAckAt || 0).toFixed(1),
    clickToAckApproxMs: marksA.lastAckAt ? +(marksA.lastAckAt - marksA.readyAt).toFixed(1) : null,
    resources: resA,
    forbiddenEarly: forbiddenA,
  };
  s.timings.speakOnly = report.measurements.speakOnly;
  scheck(s, 'speak-only-no-lazy-resource', '仅发言阶段未加载编辑/回看资源', forbiddenA.length === 0, forbiddenA.join(',') || '仅 / 与 /app.js、/messages');

  // 阶段 B：发言后首次回看
  const tHistNode = Date.now();
  await E.page.click('#history');
  await E.page.waitForSelector('#archive li', { timeout: 4000 });
  const histWall = Date.now() - tHistNode;
  await E.page.waitForFunction(() => document.getElementById('state').textContent.includes('往次回看'), null, { timeout: 2000 });
  const marksB = await marksOf(E.page);
  const resB = await perfResources(E.page);
  const histEntry = resB.find((r) => r.path === '/history.json');
  const histStatus = E.responses.filter((r) => r.path === '/history.json').map((r) => r.status).pop();
  const archive = await E.page.evaluate(() => [...document.querySelectorAll('#archive li')].map((li) => li.textContent));
  const title = await E.page.evaluate(() => document.getElementById('archive-title').textContent);
  report.measurements.firstReview = {
    wallClickToRenderMs: histWall,
    appMeasuredWaitMs: marksB.historyWaitMs ? +marksB.historyWaitMs.toFixed(1) : null,
    resource: histEntry || null,
    httpStatus: histStatus,
    title: title.trim(),
    items: archive,
  };
  s.timings.firstReview = report.measurements.firstReview;
  s.resources.history = histEntry || null;
  scheck(s, 'first-review-renders', '发言后首次回看完整渲染（标题+条目）',
    archive.includes('先请等') && title.includes('往次回看'), `title="${title.trim()}" items=${JSON.stringify(archive)}`);
  scheck(s, 'first-review-waits-650', '首次回看实际等待约 650ms（附件延迟注入生效）',
    histEntry && histEntry.duration >= 600 && histEntry.duration <= 1200,
    `resourceDuration=${histEntry?.duration}ms；wall=${histWall}ms；appWait=${marksB.historyWaitMs?.toFixed(0)}ms；HTTP=${histStatus}`);

  // 阶段 C：首次打开编辑（动态 import /tools.js，延迟 650ms）
  const tEdNode = Date.now();
  await E.page.click('#editor');
  await E.page.waitForFunction(() => document.getElementById('tools').hidden === false && document.getElementById('tools-status').textContent.includes('词卡编辑就绪'), null, { timeout: 4000 });
  const edFirstWall = Date.now() - tEdNode;
  const marksC = await marksOf(E.page);
  let resC = await perfResources(E.page);
  const toolsEntryFirst = resC.filter((r) => r.path === '/tools.js').pop();
  const toolsStatusFirst = E.responses.filter((r) => r.path === '/tools.js').map((r) => r.status).pop();
  report.measurements.editorFirstOpen = {
    wallClickToReadyMs: edFirstWall,
    appMeasuredWaitMs: marksC.editorWaitMs ? +marksC.editorWaitMs.toFixed(1) : null,
    resource: toolsEntryFirst || null,
    httpStatus: toolsStatusFirst,
  };
  s.timings.editorFirstOpen = report.measurements.editorFirstOpen;
  scheck(s, 'editor-first-open', '首次打开编辑工具完整可用（标题就绪、面板展开）',
    toolsStatusFirst === 200 && toolsEntryFirst?.duration >= 600,
    `wall=${edFirstWall}ms；resourceDuration=${toolsEntryFirst?.duration}ms；HTTP=${toolsStatusFirst}`);

  // 关闭后再次打开编辑：模块已缓存，不应再请求 /tools.js
  await E.page.click('#tools-close');
  await E.page.waitForFunction(() => document.getElementById('tools').hidden === true);
  const toolsReqCountBefore = E.requests.filter((r) => r.path === '/tools.js').length;
  const tReNode = Date.now();
  await E.page.click('#editor');
  await E.page.waitForFunction(() => document.getElementById('tools').hidden === false && document.getElementById('tools-status').textContent.includes('词卡编辑就绪'), null, { timeout: 3000 });
  const edReWall = Date.now() - tReNode;
  await sleep(200);
  const toolsReqCountAfter = E.requests.filter((r) => r.path === '/tools.js').length;
  const marksD = await marksOf(E.page);
  resC = await perfResources(E.page);
  const toolsEntries = resC.filter((r) => r.path === '/tools.js');
  report.measurements.editorReopen = {
    wallClickToReadyMs: edReWall,
    appMeasuredWaitMs: marksD.editorWaitMs ? +marksD.editorWaitMs.toFixed(1) : null,
    toolsJsResourceEntries: toolsEntries.length,
    toolsJsNetworkRequests: toolsReqCountAfter,
    cached: toolsReqCountAfter === toolsReqCountBefore && toolsEntries.length === 1,
  };
  s.timings.editorReopen = report.measurements.editorReopen;
  scheck(s, 'editor-reopen-instant-cached', '再打开编辑即时可用且不重复取得 /tools.js',
    edReWall < 300 && toolsReqCountAfter === 1 && toolsEntries.length === 1,
    `wall=${edReWall}ms；/tools.js请求数=${toolsReqCountAfter}；资源条目=${toolsEntries.length}；appWait=${marksD.editorWaitMs?.toFixed(1)}ms`);

  // 编辑功能本身可用：保存新词卡
  await E.page.fill('#word', '不客气');
  await E.page.click('#save');
  const waitLabel = await E.page.evaluate(() => document.getElementById('wait').textContent);
  scheck(s, 'editor-save-works', '编辑器保存词卡生效', waitLabel === '不客气', `#wait="${waitLabel}"`);
  s.records.finalScreen = await domRecord(E);
  await shot(E, 'S5-editor-review');
  await E.context.close();
}

/* ---------------- 服务端计时日志（权威服务端等待） ---------------- */
} catch (e) {
  report.fatalError = String(e && e.stack ? e.stack : e);
  check('FATAL', '验证流程无未捕获异常（报告仍生成）', false, e.message || String(e));
  console.error('验证流程中断:', e);
}

try {
  const lines = readFileSync(SERVER_LOG, 'utf8').trim().split('\n').filter(Boolean);
  report.serverTiming = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .filter((r) => ['/tools.js', '/history.json', '/cards-ready', '/icons.svg'].includes(r.path)
      || (r.method === 'POST' && r.path === '/messages'))
    .map((r) => ({ seq: r.seq, method: r.method, path: r.path, query: r.query || '', status: r.status, ms: r.ms }));
} catch (e) {
  report.serverTimingError = String(e);
}

report.finishedAt = new Date().toISOString();
report.durationMs = Date.now() - tStart;
const unexpectedErrors = report.consoleErrors.filter((e) => !e.expected);
check('CONSOLE', '无预期之外的浏览器控制台错误（S4 故障注入的 ERR_FAILED 已归类）', unexpectedErrors.length === 0,
  `控制台错误 ${report.consoleErrors.length} 条，其中预期故障噪声 ${report.consoleErrors.length - unexpectedErrors.length} 条，非预期 ${unexpectedErrors.length} 条`);
const failed = report.checks.filter((c) => !c.ok);
report.summary = { total: report.checks.length, passed: report.checks.length - failed.length, failed: failed.length };

writeFileSync(join(REPORT_DIR, 'verification-report.json'), JSON.stringify(report, null, 2), 'utf8');

/* ---------------- Markdown 报告（生成失败不影响 JSON 结论） ---------------- */
try {
const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const fmtRes = (r) => r ? `${r.path}（${r.duration}ms，${r.transferSize || r.encodedBodySize || 0}B）` : '—';
let md = '';
md += `# 题 178 双屏沟通工作台 — 修复验证报告\n\n`;
md += `- 执行时间：${report.startedAt} → ${report.finishedAt}（耗时 ${(report.durationMs / 1000).toFixed(1)}s）\n`;
md += `- 服务器：\`${report.server.base}\`（${report.server.spawned ? '验证脚本自启 lab.py' : '复用 LAB_URL'}）\n`;
md += `- 浏览器：${report.browser.name} ${report.browser.version}（全新 BrowserContext，无 cookie/localStorage 预置）\n`;
md += `- 结果：**${report.summary.passed}/${report.summary.total} 项断言通过**${failed.length ? `，失败 ${failed.length} 项：${failed.map((f) => f.id).join(', ')}` : '，全部通过'}\n\n`;

md += `## 1. 冷开 500ms 首表达与回执（S1）\n\n`;
const c = report.measurements.coldFirstExchange;
md += `| 指标 | 实测（页面 performance.now，自导航起点） | 阈值 |\n| --- | --- | --- |\n`;
md += `| 表达者核心界面就绪 \`__boardReady\` | ${c.boardReadyAtExprMs.toFixed(0)} ms | — |\n`;
md += `| 搭档屏收到第一条「请等」 | ${c.partnerReceiptAtMs.toFixed(0)} ms | — |\n`;
md += `| 表达者收到搭档带引用回执 \`window.firstExchangeAt\` | **${c.firstExchangeAtMs.toFixed(0)} ms** | < ${c.budgetMs} ms ${c.pass ? '✅' : '❌'} |\n\n`;
md += `冷开阶段两屏实际取得的资源（均无 \`/history.json\`、\`/review-data\`、\`/personal-data\`、\`/tools.js\`）：\n\n`;
md += `- 表达者请求路径：${report.scenarios[0].resources.requestPathsExpr.join(', ')}\n`;
md += `- 搭档请求路径：${report.scenarios[0].resources.requestPathsPartner.join(', ')}\n\n`;

md += `## 2. 三段实际等待与取得资源（S5）\n\n`;
const sp = report.measurements.speakOnly;
md += `### 2.1 仅发言\n`;
md += `- 核心界面就绪：${sp.boardReadyAtMs.toFixed(0)}ms；确认 POST 回执戳：${sp.confirmAckPerfMs.toFixed(0)}ms（相对页面起点）\n`;
md += `- 取得资源：${sp.resources.filter((r) => r.path === '/' || r.path === '/app.js' || r.path === '/messages').map((r) => `${r.path}(${r.duration}ms)`).join('、')}\n`;
md += `- 提前加载的编辑/回看资源：${sp.forbiddenEarly.length ? sp.forbiddenEarly.join(', ') : '无 ✅'}\n\n`;
const fr = report.measurements.firstReview;
md += `### 2.2 发言后首次回看（点击 \`#history\`）\n`;
md += `| 项 | 值 |\n| --- | --- |\n| 点击到列表渲染（Playwright 墙钟） | ${fr.wallClickToRenderMs} ms |\n| 应用内计时（fetch 起→渲染） | ${fr.appMeasuredWaitMs?.toFixed(0) ?? '—'} ms |\n| 资源 | ${fmtRes(fr.resource)}，HTTP ${fr.httpStatus} |\n| 渲染标题/条目 | ${esc(fr.title)}；${JSON.stringify(fr.items)} |\n\n`;
const e1 = report.measurements.editorFirstOpen;
const e2 = report.measurements.editorReopen;
md += `### 2.3 再打开编辑（首次动态导入 / 再次打开）\n`;
md += `| 阶段 | 墙钟等待 | 应用内计时 | 资源 | HTTP |\n| --- | --- | --- | --- | --- |\n`;
md += `| 首次打开编辑 | ${e1.wallClickToReadyMs} ms | ${e1.appMeasuredWaitMs?.toFixed(0) ?? '—'} ms | ${fmtRes(e1.resource)} | ${e1.httpStatus} |\n`;
md += `| 关闭后再次打开 | ${e2.wallClickToReadyMs} ms | ${e2.appMeasuredWaitMs?.toFixed(1) ?? '—'} ms | /tools.js 网络请求累计 ${e2.toolsJsNetworkRequests} 次、ResourceTiming 条目 ${e2.toolsJsResourceEntries} 条（模块缓存） | — |\n\n`;
md += `服务端计时日志（权威响应耗时，节选延迟资源与 POST）：\n\n`;
md += `| seq | 方法 | 路径 | 状态 | 服务端耗时 ms |\n| --- | --- | --- | --- | --- |\n`;
for (const r of report.serverTiming.filter((x) => ['/tools.js', '/history.json', '/cards-ready'].includes(x.path)).slice(-12)) {
  md += `| ${r.seq} | ${r.method} | ${r.path} | ${r.status} | ${r.ms} |\n`;
}
md += `\n`;

md += `## 3. 两屏记录核对\n\n`;
for (const s of report.scenarios) {
  md += `### ${s.id} ${s.name}\n\n`;
  md += `| 断言 | 结果 | 细节 |\n| --- | --- | --- |\n`;
  for (const c of s.checks) md += `| ${esc(c.name)} | ${c.ok ? '✅ 通过' : '❌ 失败'} | ${esc(c.detail)} |\n`;
  md += `\n`;
  if (s.records.server) {
    md += `服务端配对记录：\n\n\`\`\`json\n${JSON.stringify(s.records.server, null, 1).slice(0, 4000)}\n\`\`\`\n\n`;
  }
  if (s.records.beforeConfirm) {
    md += `草稿阶段两屏：表达者 draft="${esc(s.records.beforeConfirm.exprDraft)}"；搭档 draft="${esc(s.records.beforeConfirm.partnerDraft)}"、消息数=${s.records.beforeConfirm.partnerMsgCount}；服务端记录数=${s.records.beforeConfirm.server.length}\n\n`;
  }
}

md += `## 4. 全部断言清单（${report.summary.passed}/${report.summary.total}）\n\n`;
md += `| ID | 断言 | 结果 | 细节 |\n| --- | --- | --- | --- |\n`;
for (const c of report.checks) md += `| ${c.id} | ${esc(c.name)} | ${c.ok ? '✅' : '❌'} | ${esc(c.detail)} |\n`;
md += `\n`;

const expectedConsole = report.consoleErrors.filter((e) => e.expected);
const unexpectedConsole = report.consoleErrors.filter((e) => !e.expected);
md += `## 5. 浏览器控制台错误\n\n`;
md += `- 非预期错误：**${unexpectedConsole.length}** 条${unexpectedConsole.length ? '' : '（无 pageerror / 业务 console.error）'}\n`;
for (const e of unexpectedConsole.slice(0, 30)) md += `  - [${e.page}] ${e.kind}: ${esc(e.message)}\n`;
md += `- S4 故障注入产生的预期资源错误（route.abort 首次 POST，应用已捕获并转入“送达待确认”）：${expectedConsole.length} 条\n`;
for (const e of expectedConsole.slice(0, 10)) md += `  - [${e.page}] ${esc(e.message)}\n`;
md += `\n`;

md += `## 6. 复现方式\n\n\`\`\`bash\n# 本地（容器自带 Python 3.12 即可，仅用标准库）\npython lab.py dist            # 或：python lab.py dist --host 127.0.0.1 --port 8080\n# 表达者：http://127.0.0.1:8080/\n# 搭档：  http://127.0.0.1:8080/?role=%E6%90%AD%E6%A1%83\n\n# 端到端验证（使用预装全局 Playwright + Chromium）\nnode verify/run-checks.mjs\n# 报告：reports/verification-report.json 与 reports/验证报告.md\n\n# Docker 一键启动\ndocker compose up --build\n# 打开 http://localhost:8080/ 与 http://localhost:8080/?role=搭档\n\`\`\`\n`;

writeFileSync(join(REPORT_DIR, '验证报告.md'), md, 'utf8');
} catch (mdErr) {
  console.error('Markdown 报告生成失败（JSON 报告已写出）:', mdErr);
}

console.log(`\n=== 结果 ${report.summary.passed}/${report.summary.total} passed, ${failed.length} failed ===`);
console.log(`报告: ${join(REPORT_DIR, 'verification-report.json')}`);
console.log(`报告: ${join(REPORT_DIR, '验证报告.md')}`);

try { await browser.close(); } catch { /* noop */ }
if (serverProc) { try { serverProc.kill('SIGTERM'); } catch { /* noop */ } }
process.exit(failed.length ? 1 : 0);
