# auto-study

面向网梯（webtrn）在线学习平台的自动挂机工具。核心思路为 **“0 成本本地盯梢 + 按需调用视觉大模型救场”**：

- **视频正常播放时（0 成本）**：通过 Playwright 跨 `iframe` 直接读取 `<video>` 元素状态，每 20 秒轮询一次进度，不调用大模型。
- **遇到异常或需要切集时（AI 介入）**：在暂停、卡顿、随堂测验弹窗、倍速不足、当前小节播完切集或登录失效时截屏交给智谱视觉模型（默认 `glm-4.6v-flashx`），由模型返回动作与坐标，再模拟人类鼠标点击或滚动。

---

## 功能特性

- **自动发现未完成课程**：无需手工复制链接，`courses.txt` 留空（或开启 `AUTO_DISCOVER=true`）时自动访问「学习中心 → 我的课程 → 未完成」并翻页提取待看课程；也支持 `npm run discover` 单独预览待看列表。
- **详情页 0 Token 自动进播放页**：进入课程详情页后优先通过 DOM 精准点击「继续学习 / 开始学习 / 进入学习」，并自动跟随新打开的播放标签页。
- **断点续刷**：每门课视频全部看完后自动记入 `data/done.txt` 避免重复播放。
- **视频完成度预检**：进入课程页先用 1 次模型调用判断目录里视频是否全部带绿勾——全勾直接跳过视频阶段移交考试，避免把已看完的视频从头重播（平台把"视频看完但自测没做"的课也列在未完成清单里）。
- **自动考试（「自测：测试」）**：视频看完后自动逐个完成课程目录里的「自测：测试」——一门课每个讲次后面各挂一个自测（左侧「测试」图标的红色角标就是待测个数），脚本会循环"进目录 → 点第一个未完成的自测 → AI 逐题作答（思考模式）→ 自动交卷 → 读分数"，全部做完才收尾。单个自测分数低于及格线（`EXAM_PASS_SCORE`）且还有作答次数（`EXAM_MAX_ATTEMPTS`）时自动重做；`EXAM_AUTO_SUBMIT=false` 可改为答完即停等人工交卷。考试队列自动合并三路来源：本次刷完的课程、`data/pending-quiz.txt` 存量、平台「未完成」课程清单（历史积压无需手工登记），并剔除 `data/exam-done.txt` 已考完的课程；历史积压也可随时用 `npm run exam` 单独补考。
- **精准换集检测**：同时基于 `<video>` 的 `currentSrc` 变化与播放进度回退检测小节切换，避免极短视频或断点续播场景漏重置倍速状态。
- **新标签页自动跟随**：监听 `context.on('page')`，点击“进入学习”以新标签页打开课程播放页时自动切换监控目标；当前标签页关闭时自动回退到剩余打开页面。
- **两级防误熔断**：
  - 按任务阶段区分连续调用上限：普通救场/切倍速 `8` 次、随堂测试（带思考模式）`15` 次、长目录切集滚动/展开 `20` 次；
  - 结合截图 SHA-256 指纹：若连续 `4` 次操作后画面字节完全未变，提前止损跳过并保存 `data/last-action.jpg`，防止死循环烧 Token。
- **防切屏注入**：启动时向所有页面及 `iframe` 注入防切屏脚本，屏蔽 `visibilitychange` / `blur` / `mouseleave` 事件。
- **启动前配置校验（Fail-Fast）与结构化日志**：在启动 Chrome 前一次性校验 `.env` 配置；支持终端 `pretty` / `json` 两种日志格式，并默认将脱敏后的 JSONL 日志落盘至 `data/run.jsonl`。

---

## 环境要求

- **Node.js >= 22**
- 本机已安装 **官方 Google Chrome**（不可用 Playwright 自带的开源 Chromium，因缺少 H.264 解码器会导致课程视频黑屏）
- 智谱开放平台 API Key（[open.bigmodel.cn](https://open.bigmodel.cn)）

---

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

复制模板文件并填入真实配置：

```bash
cp .env.example .env
```

编辑 `.env`，至少填写 `ZHIPU_API_KEY`。

### 3. 采集登录态

```bash
npm run login
```

在弹出的 Chrome 窗口中手动完成登录（含验证码），看到首页或课程页后，在终端按回车或直接关闭浏览器窗口即可，登录态将自动保存到 `data/auth.json`。

### 4. 启动自动看课（两种方式二选一）

- **方式 A（推荐，全自动发现）**：保持 `courses.txt` 为空（或在 `.env` 设置 `AUTO_DISCOVER=true`）。可先运行 `npm run discover` 预览扫描到的未完成课程，确认无误后直接运行：

  ```bash
  npm start
  ```

- **方式 B（手动指定课程）**：将指定课程的详情页或播放页 URL 逐行填入 `courses.txt`（支持 `#` 注释与空行），然后运行 `npm start`。

所有课程的视频播放完成后，脚本会自动进入「自测：测试」逐个作答并交卷（低分自动重做），结果写入 `data/exam-done.txt`；如配置 `EXAM_AUTO_SUBMIT=false`，则答完停下等你在浏览器里检查交卷。调查问卷仍需本人完成。历史积压的待考课程可用 `npm run exam` 单独处理。

---

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ZHIPU_API_KEY` | `npm start` 必填 | — | 智谱开放平台 API Key |
| `VLM_MODEL` | 否 | `glm-4.6v-flashx` | 视觉模型名称 |
| `HEADLESS` | 否 | `false` | `false` 显示浏览器窗口（点击前闪红点），`true` 后台无头运行 |
| `CHROME_EXECUTABLE_PATH` | 否 | 自动查找 | 官方 Chrome 安装在非默认路径时填写 `chrome.exe` 完整路径 |
| `LOGIN_URL` | 否 | `https://bjmu-kfkc.webtrn.cn/` | `npm run login` 打开的登录页地址 |
| `CENTER_URL` | 否 | 同 `LOGIN_URL` | 自动发现课程时的学习中心入口地址 |
| `AUTO_DISCOVER` | 否 | `false` | `true` 强制自动扫描“我的课程 → 未完成”；`false` 时若 `courses.txt` 为空也会自动扫描 |
| `EXAM_AUTO_SUBMIT` | 否 | `true` | 自测交卷方式：`true` 答完自动交卷；`false` 答完停下等人工检查交卷（首跑建议） |
| `EXAM_PASS_SCORE` | 否 | `60` | 自测及格线，低于该分数且还有作答次数时自动重做；`0` = 不重做 |
| `EXAM_MAX_ATTEMPTS` | 否 | `2` | 单个自测最多作答次数（含首次），1~5；注意平台本身也可能限制考试次数 |
| `SKIP_COURSES` | 否 | 空 | 跳过课程关键词（逗号分隔），命中标题或 URL 即跳过；手动 `courses.txt` 模式下需填 URL 片段/`courseId` |
| `LOG_LEVEL` | 否 | `info` | 日志级别：`debug` / `info` / `warn` / `error` |
| `LOG_FORMAT` | 否 | `pretty` | 终端日志格式：`pretty`（人类可读）或 `json`（结构化单行 JSON） |
| `LOG_FILE` | 否 | `data/run.jsonl` | 结构化 JSONL 日志落盘路径，设为 `false` 可关闭文件日志 |

> **安全说明**：智谱接口地址在 `src/vlm.ts` 中硬编码为官方域名 `https://open.bigmodel.cn/api/paas/v4/chat/completions`，不可通过环境变量覆盖，从根源避免 API Key 与页面截图外发。

---

## 目录结构

```text
auto-study/
├── src/
│   ├── config.ts       # 环境变量加载与启动前统一校验
│   ├── logger.ts       # 零依赖结构化日志（pretty/json、文件落盘、敏感字段脱敏）
│   ├── login.ts        # Chrome 启动封装、防切屏脚本注入与登录态采集
│   ├── vlm.ts          # 智谱视觉模型客户端与多层兜底坐标解析器
│   ├── discover.ts     # 自动发现“我的课程 → 未完成”（翻页、DOM 精准点击）
│   ├── shared.ts       # 浏览器交互与状态机共享工具（截图、点击、视频探测、熔断常量）
│   ├── exam.ts         # 自动考试：逐个完成各讲次的「自测：测试」（答题/交卷/低分重做）
│   └── run.ts          # 主状态机循环、视频探测、新标签页跟随与两级熔断
├── test/
│   ├── config.test.ts  # 配置校验单元测试
│   ├── discover.test.ts # 课程发现纯函数单元测试
│   ├── logger.test.ts  # 日志格式、级别过滤与脱敏测试
│   ├── vlm.test.ts     # 视觉模型输出与坐标防呆解析测试
│   ├── exam.test.ts    # 考试纯函数（分数解析、清单合并、提示词）测试
│   └── run.test.ts     # 状态机辅助函数（切集、完播、熔断阈值、指纹）测试
├── courses.txt         # 待刷课程 URL 列表
├── .env.example        # 环境变量模板
├── package.json
└── tsconfig.json
```

---

## 开发与测试

```bash
# TypeScript 严格类型检查（含 src 与 test）
npm run typecheck

# 运行单元测试（基于 Node 22 内置 node:test）
npm test
```

### 常见问题排查

- **某门课中途被跳过**：查看 `data/last-action.jpg`（最后一次 AI 看到的画面）与 `data/run.jsonl`（结构化事件日志），确认卡点原因后重新运行 `npm start` 会自动接着刷未完成的课程。
- **提示登录态失效**：执行 `npm run login` 重新登录，再执行 `npm start`。
- **开启调试日志**：在 `.env` 中设置 `LOG_LEVEL=debug` 查看小节切换、单次停顿观察等细节。
