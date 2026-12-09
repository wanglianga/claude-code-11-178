# 双屏沟通工作台（题 178 · 修复交付）

表达者在平板打开沟通板，只想说一句「请等」，原附件却要等**编辑工具 `/tools.js` 与往次回看 `/history.json`（各延迟 650ms）一起加载完**，两块屏才可用；窗口恢复 / 连接异常后，搭档还可能收到**重复的已送达表达**。

本目录是修复后的可运行工程：零第三方后端依赖（Python 标准库），前端为原生 ES Module，保留附件的全部接口、延迟注入与 DOM 钩子，并提供一键 Docker / Compose 启动与可复跑的 Playwright 验证套件。

## 1. 修复对照（题面要求 → 实现）

| 题面要求 | 修复方式 |
| --- | --- |
| 冷开 500ms 内两屏完成配对后第一条表达和回执，且不提前取回看资料 | 核心界面（词块、确认、暂停、恢复、重试）在 `dist/index.html` 静态外壳 + `app.js` 同步接线后立即可用；`/tools.js` 仅在点「编辑词卡」时动态 `import()`，`/history.json` 仅在点「回看」时 fetch。冷开只请求 `/`、`/app.js`、`/messages`、`/events`（SSE） |
| 编辑与回看资源各延迟 650ms，主动回看/编辑仍完整可用 | `lab.py` 完整保留 `/tools.js`、`/history.json` 各 `0.65s` 的延迟；实测首次回看资源 662–701ms、首次编辑 659–666ms 均 200 并完整渲染；再次打开编辑走模块缓存（59ms、不重复请求） |
| 两人由本次配对确定 | 服务端按 `?pair=` 隔离房间，缺省配对码 `178`（与附件「默认入口 `/`、另开 `/?role=搭档` 同场」的复现方式一致）；页头显示配对码并可复制搭档链接 |
| 词块和未确认句条只留在表达者屏 | 词块组句与草稿仅存浏览器内存 / `localStorage`（按配对+角色隔离），**确认前不发任何请求**；服务端只有本人确认后的记录。验证断言：组草稿后服务端 0 条、搭档屏草稿为空且无消息 |
| 只有本人确认的文本才能出现在对方屏 | 对方屏 `#received` 只渲染 `role !== 当前角色` 的消息；草稿永不离屏 |
| 普通表达未就绪时，暂停仍能独立送达 | 暂停按钮在核心工具栏始终可用；`?slow-entry` 模式下内联脚本在模块加载前就显示 `#urgent` 应急暂停条，`/cards-ready`（延迟 1000ms）只门控词卡，不阻塞暂停。实测应急暂停 38–164ms 内送达，早于词卡就绪（约 1068–1114ms） |
| 暂停后准备的句条留在本人屏，恢复也不代发 | 暂停期间表达者「确认发送」被拦截并提示；草稿跨暂停/恢复保留；「恢复」只发送 `恢复` 事件；验证等待 800ms 确认无自动表达，本人再次手动确认才送达 |
| 搭档能回复并引用实际收到的表达 | 搭档屏每条已收到表达带「引用这条（#N）」按钮，另有回复框 + 常用语；回复记录携带 `quote`（序号，兼容附件 `quote===1` 计时钩子）、`quoteId`、`quoteText`，引用的是真实入库消息 |
| 更换词卡后已送达原话保持原样 | 消息保存发送时的 `value` 快照；编辑保存只改词卡按钮文案。验证：把「请等」改成「请稍等一下」后，旧记录仍为「请等」，新确认才用新文案 |
| 连接异常时重试同一次确认只产生一条；本人重新确认相同内容是另一条 | 每次「确认发送」生成新 `id`；「重试上次确认」**原样重发同一条记录、复用同一 id**；服务端按房间 + id 幂等去重。SSE 即时推送 + 30ms 轮询兜底；窗口 `online`/`visibilitychange`/重载恢复只重发未确认记录（同 id），已送达记录重载后识别为已送达、不重发 |
| 记录三段实际等待与资源、核对两屏记录 | `verify/run-checks.mjs` 自动产出 `reports/verification-report.json` 与 `reports/验证报告.md`（含 40 项断言、计时、资源、服务端日志、两屏记录、截图） |

## 2. 目录结构

```
/workspace/178
├── lab.py                 # 修复版服务器（标准库）：静态托管 + 配对房间 + 幂等 + SSE + 延迟注入 + 计时日志
├── Dockerfile              # 一键镜像（python:3.12-slim，无第三方依赖）
├── docker-compose.yml      # 一键启动，映射 8080，带 healthcheck
├── .dockerignore
├── scripts/run-local.sh    # 本地一键启动（自动使用 /opt/python-3.12/bin/python3）
├── dist/                  # 前端静态工程（交付的工作台）
│   ├── index.html         # 静态核心外壳（全部既有 id + 内联样式 + slow-entry 同步引导）
│   ├── app.js             # 修复版应用逻辑（懒加载/草稿/稳定 id 重试/SSE/引用/恢复）
│   ├── tools.js           # 编辑工具模块（按需动态 import，服务端延迟 650ms）
│   ├── history.json      # 往次回看资源（服务端延迟 650ms）
│   ├── events.json        # /review-data、/personal-data 实验端点所需的 10 条事件
│   └── icons.svg
├── verify/
│   ├── run-checks.mjs     # Playwright 端到端验证套件（自启服务器、双全新会话、出报告）
│   ├── package.json
│   └── node_modules/playwright -> /opt/node-22/lib/node_modules/playwright（环境预装）
└── reports/               # 验证产物（JSON/MD/JSONL/截图，本次实跑生成）
```

## 3. 本地启动

环境已预装 Python 3.12.10（`/opt/python-3.12/bin/python3`），服务端**只用标准库**，无需 `pip install`。

```bash
# 方式 A：与附件复现入口完全一致（随机端口，打印地址后常驻）
python lab.py dist

# 方式 B：指定地址/端口（README 下文使用 8080）
/opt/python-3.12/bin/python3 lab.py dist --host 127.0.0.1 --port 8080

# 方式 C：一键脚本
bash scripts/run-local.sh                 # 默认 127.0.0.1:8080；可用 PORT=9090 HOST=0.0.0.0 覆盖
```

启动后：

- 表达者屏（平板）：<http://127.0.0.1:8080/>
- 搭档屏（另一台设备/另一浏览器会话）：<http://127.0.0.1:8080/?role=%E6%90%AD%E6%A1%83>
- 健康检查：<http://127.0.0.1:8080/healthz> → `{"ok": true}`

> 两屏必须访问**同一个配对码**。不带 `pair` 参数时都落在缺省配对 `178`，即附件约定的同场会话；也可用 `/?pair=自定义码` 隔离不同配对。

## 4. Docker 一键启动

```bash
docker compose up --build        # 构建并后台启动（或 docker compose up --build -d）
# 表达者 http://localhost:8080/
# 搭档   http://localhost:8080/?role=%E6%90%AD%E6%A1%83
docker compose logs -f board     # 查看日志
docker compose down              # 停止
```

镜像基于 `python:3.12-slim`，仅拷贝 `lab.py` 与 `dist/`，无依赖安装步骤；Compose 内置 `/healthz` 健康检查。

## 5. 测试身份与验证入口（无需账号密码）

本工作台是两人配对的现场沟通工具，没有登录体系；两个测试身份即两个角色入口：

| 测试身份 | 入口 URL | 说明 |
| --- | --- | --- |
| 表达者（平板） | `/` | 词块网格、未确认句条、确认发送、重试上次确认、暂停/恢复、回看、编辑词卡 |
| 搭档 | `/?role=搭档` | 接收表达与暂停/恢复、引用实际收到的表达、回复（回复框或沿用 `#wait`+`#send`+`#quote=1` 协议） |
| 指定配对 | `/?pair=178` 与 `/?role=搭档&pair=178` | 两人配对码一致即同场；页头显示当前配对码，「复制搭档链接」可复制带配对码的链接 |
| 慢入口（故障演练） | `/?slow-entry` | 先显示 `#urgent` 应急暂停条；词卡经 `/cards-ready`（1000ms）就绪前暂停即可独立送达 |

自动化验证使用的关键选择器与附件保持一致：`#wait #send #retry #pause #resume #history #editor #quote #tools #word #save #archive #state #draft #received #urgent #entry #app`，并保留 `window.firstExchangeAt`（表达者屏看到搭档 `quote===1` 引用回执时记录 `performance.now()`）。

## 6. 自动化验证（本题验证方式）

环境已全局安装 Playwright 1.65.1 与 Chromium（`/home/node/.cache/ms-playwright/chromium-1255`），`verify/node_modules/playwright` 已链接到全局包。

```bash
# 在工程根目录执行；脚本会自行启动 lab.py（随机端口 + reports/server-requests.jsonl），
# 用两个全新 BrowserContext（无 cookie/localStorage 预置）跑完全部场景并生成报告。
node verify/run-checks.mjs
# 复用已运行的服务器： LAB_URL=http://127.0.0.1:8080 node verify/run-checks.mjs
# 指定 Python：       PYTHON_BIN=/opt/python-3.12/bin/python3 node verify/run-checks.mjs
```

产物：

- `reports/verification-report.json`：机读结果（40 项断言、计时、ResourceTiming、服务端耗时、两屏记录、控制台错误分类）
- `reports/验证报告.md`：人读报告（含三段等待/资源表与逐场景两屏记录）
- `reports/server-requests.jsonl`：服务器逐请求计时日志（已加锁，行级完整）
- `reports/screenshots/*.png`：各场景两屏截图

覆盖场景：S1 冷开 500ms 首交换且无提前回看；S2 草稿隐私/换卡原话不变/真实引用回复；S3 暂停恢复与 slow-entry 应急暂停；S4 三种连接故障下的重试幂等、重新确认另一条、窗口恢复不重发；S5 仅发言/首次回看/再开编辑的等待与资源。

### 本次实际执行结果（2026-12-09，本容器内实跑）

`node verify/run-checks.mjs` 退出码 0：**40/40 断言通过**（收尾时连续复跑 3 遍均为 40/40），单遍耗时约 11–14s，Chromium 159（Playwright 1.65.1）。关键实测（取最终一遍 `reports/verification-report.json`，并标注复跑区间）：

| 记录项 | 实测值 |
| --- | --- |
| 冷开首交换 `window.firstExchangeAt`（页面起点计） | **最终遍 337 ms < 500 ms**；驱动压缩后连续 3 遍为 **395 / 423 / 337 ms**，全部达标；核心界面就绪 43–132ms，搭档首条收到「请等」的应用内戳记 190–204ms |
| 冷开阶段取得资源 | 仅 `/`、`/app.js`、`/messages`、`/events`（SSE）；**无** `/history.json`、`/review-data`、`/personal-data`、`/tools.js` |
| 仅发言阶段确认回执 | 核心界面就绪约 42–52ms；真实点击驱动下确认 POST 回执戳约 147–231ms（POST 本身为毫秒级，差值是自动化点击/CDP 往返） |
| 发言后首次回看 | 点击→列表渲染墙钟 820ms；应用内计时 659ms；`/history.json` 资源耗时 658ms、HTTP 200（服务端日志 653ms，即附件注入的 650ms 延迟）；渲染标题「往次回看」与条目「先请等」（多遍资源耗时 658–701ms） |
| 首次打开编辑 | 墙钟 696ms；应用内 664ms；`/tools.js` 资源耗时 663ms、HTTP 200（服务端 655ms）；面板展开、状态「词卡编辑就绪」 |
| 关闭后再次打开编辑 | 墙钟 61ms、应用内 13ms；`/tools.js` 网络请求累计 **1** 次（模块缓存，不重复取得）；保存新词卡生效 |
| 暂停独立送达 | 普通暂停墙钟 50–164ms；slow-entry `#urgent` 墙钟 38–47ms，暂停回执戳约 352–618ms，而 `/cards-ready` 就绪戳约 1068–1114ms（暂停不等待词卡） |
| 同文重试 | 客户端中止（请求未到服务端）与响应丢失（服务端已落库）两种故障下，重试同一确认均只有 **1 条**（同 id 去重）；再次「确认发送」同文产生**第 2 条**（新 id）；重载恢复后已送达记录 POST 不增加、服务端仍 1 条；重载后未确认记录重试沿用同一 id 仍 1 条 |
| 草稿/暂停恢复两屏 | 组草稿「请等我想喝水」时服务端 0 条、搭档屏无草稿无消息；暂停期间确认被拦（0 表达）；恢复后草稿仍在且 800ms 内无自动发送；手动确认后搭档收到「我想喝水」 |
| 引用与换卡 | 搭档回复 `quote=1 / quoteId=<首条表达 id> / quoteText="请等"`，表达者屏出现「引用原话：「请等」」；换卡后旧记录仍为「请等」，新条为「请稍等一下」 |
| 控制台 | 非预期错误 0；4 条 `net::ERR_FAILED` 均为 S4 故意 `route.abort` 故障注入的预期噪声，应用已捕获并提示「送达待确认」 |

> 测量方法说明：S1 的 500ms 门禁在两个全新 BrowserContext 中进行；为把“应用/网络/推送”的临界路径与 Playwright CDP 动作往返开销分开，每侧的“点词块→确认”两次点按合并为**一次页内求值**派发，所有时间戳（`__marks.readyAt`、`receivedFirstExprAt`、`window.firstExchangeAt`）都由应用在页面 `performance.now()` 时钟内打记、事后统一读取。该方式在原附件上会因 `#wait` 被 650ms×2 资源阻塞到约 890ms 才渲染而直接找不到元素，回归区分度明确。相同按钮的**真实 Playwright 点击**交互在 S2–S5 的 30+ 断言中全部通过（含真实 `fill`、路由故障注入、重载）。报告 JSON 保留了每个断言的细节与全部两屏记录；收尾连续 3 遍复跑的控制台结果均为 40/40。

### 手动验证步骤（也可按此人工核对）

1. `bash scripts/run-local.sh`，开两个浏览器会话：一个 `/`（表达者），一个 `/?role=搭档`。
2. 表达者点「请等」→「确认发送」：搭档屏立即出现「请等」；表达者屏状态「表达已送达」。
3. 搭档点该条「引用这条（#1）」→ 可填回复 →「发送回复」：表达者屏出现带引用块的回复。
4. 表达者点「回看往次对话」：约 0.65s 后出现「先请等」；点「编辑词卡」：约 0.65s 后工具就绪，改词卡保存，观察已送达旧条不变、新词卡用于后续表达。
5. 点「暂停」→ 组草稿但不确认 → 点「恢复」：草稿仍在、对方未收到草稿；手动「确认发送」后才送达。
6. 故障演练：浏览器 DevTools 网络离线或用验证套件 S4 的路由中止，点「确认发送」看到「送达待确认」后点「重试上次确认」，两屏始终只有一条；再点一次「确认发送」相同内容，则出现第二条。
7. 冷启动性能：用全新浏览器上下文打开页面，DevTools Performance/Network 或报告中的 `window.firstExchangeAt` 核对 500ms 预算与资源列表。

## 7. 实现要点与附件兼容性

- **服务器 `lab.py`**：在附件 `lab.py` 基础上增强，保留原 CLI（`python lab.py dist` 随机端口常驻并打印地址）、全部端点（`/messages`、`/tools.js`、`/history.json`、`/icons.svg`、`/tone-*`、`/cards-ready`、`/voice-session`、`/personal-session`、`/voice-revoke`、`/voice-reset`、`/withdraw-review`、`/review-data`、`/personal-data`、`/events.json` 404）、Cookie 语义与 650ms/600ms/360ms/80ms/1000ms 延迟；新增配对房间、按 id 幂等、SSE `/events` 广播、`/healthz`、`/__lab/requests`、`/__lab/rooms` 与加锁 JSONL 计时日志。
- **前端 `dist/`**：无构建步骤、无外部 CDN/字体/图片依赖（`icons.svg` 保留但不被首屏引用），样式内联；保留附件全部元素 id、中文角色值（`表达者`/`搭档`）、消息字段（`id/role/kind/value/quote`）与 `window.firstExchangeAt`、`?slow-entry`+`#urgent`+`#entry` 钩子。
- **实时性**：SSE 即时推送为主、30ms 轮询兜底；所有写操作按记录 id 幂等。
- **本地数据**：草稿与最近确认记录按 `配对码+角色` 存 `localStorage`，仅用于跨窗口恢复时复用同一确认 id；不上报草稿。

## 8. 验证边界说明

本环境提供了 Dockerfile/Compose 配置，但当前容器内没有 `docker` CLI（仅有 `docker-entrypoint.sh`），因此**未在本容器实际执行 `docker compose build`**；服务端与前端已使用题目指定的预装 `/opt/python-3.12/bin/python3` 直接运行，并通过上述 Playwright 套件完成真实浏览器端到端验证。镜像仅含 Python 标准库与静态文件，构建不依赖网络安装。
