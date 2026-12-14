/**
 * 【自测考试模块】
 *
 * 视频刷完后，自动完成课程目录里的「自测：测试」。注意：一门课有多个自测——
 * 每个讲次后面各挂一个（平台左侧"测试"图标的角标就是待测个数），所以要逐个循环：
 *   进目录 → 点第一个未完成的自测 → AI 逐题作答（视觉模型 + 思考模式）→ 自动交卷 → 读分数
 *   → 回目录找下一个未完成的自测 → …… → 全部做完才记这门课为已完成。
 *   单个自测分数低于及格线且还有作答次数时，自动重做该自测。
 *
 * 设计原则与刷课主循环一致：
 *   - DOM 能精准做的事（点击自测入口、探测题号进度、读分数）用 DOM，0 Token；
 *   - 看页面决策（选答案、找按钮）用视觉模型，逐题开思考模式提高准确率；
 *   - 双熔断：进度不变/画面不变提前止损，绝不无限烧 Token。
 *
 * 触发方式：
 *   - npm start 刷完视频后自动进入本模块；
 *   - npm run exam 单独处理 data/pending-quiz.txt 里的存量课程。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { BrowserContext, Page } from 'playwright';
import {
  AUTH_FILE,
  EXAM_DONE_FILE,
  PENDING_QUIZ_FILE,
  LoginExpiredError,
  ConfigError,
  isCourseSkipped,
  loadConfig,
  type AppConfig,
} from './config.ts';
import { logger } from './logger.ts';
import { DATA_DIR, launchPersistentContext } from './login.ts';
import {
  discoverUnfinishedCourses,
  formatPendingQuizLine,
  tryClickContinueLearning,
  type DiscoveredCourse,
} from './discover.ts';
import {
  LAST_ACTION_FILE,
  MAX_NAV_STREAK,
  MAX_SAME_SCREEN_STREAK,
  getStreakLimit,
  hashBuffer,
  inspectVideo,
  parseList,
  performAction,
  snapshot,
} from './shared.ts';
import { askVlm, FatalError } from './vlm.ts';

// ───────────── 类型与纯函数（便于单元测试） ─────────────

/** 一门课全部自测的最终结果 */
export interface ExamOutcome {
  /** done=自测全部完成；no_exam=课程没有自测节点；manual_stop=答完等人工交卷；blocked=被平台阻止（先完成学习/无权等，下次重试） */
  status: 'done' | 'no_exam' | 'manual_stop' | 'blocked';
  /** 每个已处理自测的分数（顺序与目录一致；读不到时为 null） */
  scores: (number | null)[];
  /** 已处理的自测个数 */
  testsDone: number;
  /** 总作答次数（所有自测合计） */
  attempts: number;
  /** 补充说明（如平台弹窗文案、未交卷原因） */
  note: string;
}

/** DOM 探测到的答题进度（如 "12/50"） */
export interface ExamProgress {
  text: string;
  current: number;
  total: number;
}

/** 从成绩文本里提取 0~100 的分数；提取不到返回 null */
export function parseScore(text: string): number | null {
  // 剔除"通过分数 / 及格线 / 满分 / 总分 + 数字"这类干扰项：测试说明页上就有
  // "通过分数 60 分 / 总分 100 分"，不剔除会把及格线或满分误读成考试成绩（实跑踩过的坑）。
  // 注意必须连同数字一起删，否则剩下的"：60分"还会被兜底正则捞回来
  const normalized = text
    .replace(/\s+/g, '')
    .replace(/(?:通过分数|及格分数|及格线|满分|总分)[:：是]?\d{1,3}分?/g, '');
  const patterns: RegExp[] = [
    // 优先取"本次成绩/本次得分"：成绩页可能同时显示"最高成绩 60 / 本次成绩 20"
    /(?:本次|最新)(?:考试)?(?:成绩|得分|分数)[:：是]?(\d{1,3})分?/,
    /(?:得分|成绩|分数|score)[:：是]?(\d{1,3})分?/i,
    /(\d{1,3})分/,
  ];
  for (const pattern of patterns) {
    const match = normalized.match(pattern);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
    }
  }
  return null;
}

/** 是否应该重做考试：分数低于及格线（读不到分数按未过处理）且还有作答次数 */
export function shouldRetryExam(
  score: number | null,
  attemptsMade: number,
  passScore: number,
  maxAttempts: number,
): boolean {
  if (attemptsMade >= maxAttempts) return false;
  if (passScore <= 0) return false;
  return score === null || score < passScore;
}

/** 从页面文本解析答题进度（如 "第 12/50 题"） */
export function parseExamProgress(text: string): ExamProgress | null {
  const match = text.match(/(\d{1,3})\s*\/\s*(\d{1,3})/);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(current) || !Number.isFinite(total)) return null;
  if (total <= 0 || current < 0 || current > total) return null;
  return { text: `${current}/${total}`, current, total };
}

/** 解析 pending-quiz.txt 内容为课程清单（每行 `标题 | URL`，# 注释/空行/坏行忽略） */
export function parseQuizList(content: string): DiscoveredCourse[] {
  const courses: DiscoveredCourse[] = [];
  for (const line of parseList(content)) {
    const sep = line.indexOf(' | ');
    if (sep <= 0) continue;
    const title = line.slice(0, sep).trim();
    const url = line.slice(sep + 3).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    courses.push({ title, url });
  }
  return courses;
}

/** 从 exam-done.txt 内容提取已完成考试的 URL 集合（行格式 `标题 | URL | score=x | ...`） */
export function parseExamDoneUrls(content: string): Set<string> {
  const urls = new Set<string>();
  for (const line of parseList(content)) {
    const parts = line.split(' | ');
    const url = parts[1]?.trim() ?? '';
    if (/^https?:\/\//i.test(url)) urls.add(url);
  }
  return urls;
}

/**
 * 合并考试队列：本次刚刷完视频的课程优先，再接 pending-quiz.txt 存量；
 * 按 URL 去重，并剔除已在 exam-done.txt 里的课程。
 */
export function mergeExamQueue(
  fresh: DiscoveredCourse[],
  pendingContent: string,
  doneContent: string,
): DiscoveredCourse[] {
  const doneUrls = parseExamDoneUrls(doneContent);
  const seen = new Set<string>();
  const queue: DiscoveredCourse[] = [];
  for (const course of [...fresh, ...parseQuizList(pendingContent)]) {
    if (doneUrls.has(course.url) || seen.has(course.url)) continue;
    seen.add(course.url);
    queue.push(course);
  }
  return queue;
}

/**
 * 提交保护：判断本次"交卷/提交"点击是否疑似未答完误触，应予拦截。
 * - 若已知总题数（progress.total > 0），至少需勾选 min(5, total) 项（兼容少于 5 题的小型自测）；
 * - 若未知总题数，默认至少需勾选 5 项，防止空白卷直接交卷。
 */
export function shouldVetoExamSubmit(
  stats: ExamAnswerStats | null,
  selections: number | null,
  reason: string,
): boolean {
  if (!/交卷|提交/.test(reason)) return false;
  // 答题统计未达"全部作答"→ 一定还有未答题
  if (stats !== null && stats.answered < stats.total) return true;
  // 统计不可用（DOM 里没有分组信息）时退回勾选数兜底：空白卷/几乎空白卷不许交
  if (stats === null && selections !== null && selections < 5) return true;
  return false;
}

/** 把一门课程从 pending-quiz.txt 内容里移除；按 URL 精确匹配，避免前缀误删 */
export function removeCourseFromQuizList(content: string, url: string): { content: string; removed: boolean } {
  const targetUrl = url.trim();
  const lines = content.split(/\r?\n/);
  const kept = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const sep = trimmed.indexOf(' | ');
    const lineUrl = sep >= 0 ? trimmed.slice(sep + 3).trim() : trimmed;
    return lineUrl !== targetUrl;
  });
  return { content: kept.join('\n'), removed: kept.length !== lines.length };
}

/** 生成 exam-done.txt 的一行记录（一门课一行，分数按自测顺序列出） */
export function formatExamDoneLine(
  course: DiscoveredCourse,
  scores: (number | null)[],
  attempts: number,
  note = '',
): string {
  const label = course.title.trim() || '未命名课程';
  const scoresText = scores.length === 0 ? 'NA' : scores.map(s => (s === null ? 'NA' : String(s))).join(',');
  const date = new Date().toISOString().slice(0, 10);
  return [label, course.url, `scores=${scoresText}`, `attempts=${attempts}`, note, date].filter(Boolean).join(' | ');
}

// ───────────── 给模型的任务说明 ─────────────

/**
 * 任务：在课程目录里找到目标「自测：测试」节点并进入。
 * @param ordinal  处理第几个未完成的自测（0 起）；>0 时提示词里会点名顺序，帮模型瞄准
 * @param redoHint true = 重做场景：提示词改为寻找"重做/再考一次"入口
 */
export function buildExamNavPrompt(ordinal = 0, redoHint = false): string {
  const target = ordinal > 0 ? `接下来处理目录里第 ${ordinal + 1} 个还没完成的自测` : '处理第一个还没完成的自测';
  const redoRule = redoHint
    ? `
- 当前是"重做"场景：页面上有「重做 / 再考一次 / 重新测试」按钮 → click 它，开始新一轮作答
- 只显示成绩、找不到任何重做入口 → 返回 exam_done，reason 写"无重做机会，得分 xx 分"`
    : `
- 点击后直接显示成绩页（该自测之前已做过）→ 返回 exam_done，reason 里写明分数`;
  return `【当前情况】这门课的视频已全部看完。课程目录里有多个「自测：测试」节点（每个讲次后面各挂一个），${target}。
【任务】在课程目录里找到目标「自测：测试」节点并点击进入：
- 【先清障】屏幕上有浮层/弹窗挡住页面（如"欢迎回来…点击下方按钮继续学习"引导面板、"学习助手"、公告通知）→ 先 click 它右上角的关闭按钮（× / 关闭），把浮层关掉再继续
- 目录一般在页面右侧。已完成的节点通常带绿色对勾或显示分数，未完成的带时钟/灰色图标
- click 第一个"还没完成"（没有绿色对勾）的自测节点${redoRule}
- 如果所有自测节点都已完成（都有绿色对勾/分数）→ 返回 exam_done，reason 写"全部自测已完成"
- 已打开测试说明页（显示 开放时间/作答时长/通过分数/题目构成 等）时必须先核对目标：右侧目录里呈高亮/选中状态的自测节点，如果不是"从上往下第 ${ordinal + 1} 个还没完成的自测" → click 目录里正确的那个自测节点，把页面切换过去；确认高亮的就是目标 → click 页面上的"开始考试 / 开始测试 / 继续测试"进入做题
- 目录里找不到自测节点：目录能继续滚动 → 返回 scroll_down（box 框住目录区域）；目录全部看完了仍没有 → 返回 exam_done，reason 写"未找到自测节点"
- 出现提示弹窗（如"请先完成视频学习""无权参加"等）→ 返回 exam_done，reason 里写明弹窗文案
- 跳过视频小节和调查问卷，不要点它们
- 页面要求重新登录 → 返回 login_expired
- 没把握 → 返回 wait`;
}

/** 任务：答题主循环（每次调用只做一步）。autoSubmit=false 时不交卷，答完即停等人工 */
export function buildExamAnswerPrompt(autoSubmit: boolean, progress: ExamProgress | null, stats: ExamAnswerStats | null = null): string {
  const progressText = progress ? `DOM 探测到答题进度：${progress.text}。` : '';
  const statsText = stats
    ? `DOM 答题统计：已答 ${stats.answered} / 共 ${stats.total} 题${stats.answered >= stats.total ? '（已全部作答）' : '（还有未答题）'}。`
    : '';
  const submitRule = autoSubmit
    ? `3. 所有题目都已作答（选项都有选中标记，或答题卡里没有未答题）→ click "交卷 / 提交" 按钮
4. 出现"确认交卷 / 确定提交"对话框 → click "确定"`
    : `3. 所有题目都已作答 → 返回 exam_done，reason 写"全部作答完成，等待人工检查交卷"（注意：不要点交卷）
4. 如果已经弹出"确定要交卷吗"之类的确认框（说明误点了交卷）→ click "取消 / 关闭"按钮取消交卷，然后返回 exam_done 并在 reason 里说明"已取消误触的交卷，等待人工检查交卷"`;
  return `【当前情况】你正在"自测：测试"的答题页面上。${progressText}${statsText}
【任务】这是医学继续教育课程的随堂自测，由你来作答。观察当前屏幕，只执行一步最该做的操作：
【交卷红线】只有当 DOM 答题统计显示"已答 = 共 N 题（已全部作答）"、且答题卡上没有灰色/未答题号时，才允许点击"交卷/提交"；统计未达全部作答时绝不交卷，去把没答的题找出来答掉。多选题要把应选的选项都勾上再算答完。
0. 先清障 / 进入考试：
   - 有浮层/弹窗挡住页面（"欢迎回来…点击下方按钮继续学习"引导面板、"学习助手"、公告等）→ 先 click 它右上角的关闭按钮（× / 关闭）
   - 当前还是测试说明页（显示 开放时间/作答时长/通过分数/题目构成 等，还没有题目）→ click "开始考试 / 开始测试 / 继续学习"按钮进入答题
1. 屏幕上有题目和选项（单选 / 多选 / 判断）：
   - 认真读题，用你的医学知识选出正确答案；不确定也必须选一个最可能的，绝不能空着
   - 正确选项还没被选中（没有高亮/对勾）→ click 该选项（点选项的整行文字区域）
   - 多选题：把所有正确选项的 box 写成"数组的数组"一次输出，一轮全部勾完（这样最快）；只有个别选项没把握时才先勾有把握的
   - 单选/判断题：想要的选项已选中 → click "下一题 / 继续 / 保存并继续"（单页整卷的考试跳过本条走规则 3）
2. 是题目列表 / 答题卡（显示所有题号）→ click 题号最靠前的"未作答"题目
${submitRule}
5. 出现成绩 / 得分页面（显示本次考试分数）→ 返回 exam_done，reason 里写明分数（如"得分 88 分"）
6. 页面提示"不可重做 / 次数已用完 / 已交卷无法修改" → 返回 exam_done，reason 写明提示文案
7. 页面要求重新登录 → 返回 login_expired
8. 滚动后才能看到更多题目或按钮 → 返回 scroll_down（box 框住题目区域）
【提速】DOM 答题统计已显示"已全部作答"时，直接走规则 3 交卷，不要再反复滚动复查；已答=总题数说明每道题都动过了。
【禁止】不要点"退出 / 返回 / 放弃 / 取消考试"；不要改动已经选中的选项；不要调整浏览器设置。
【输出格式】照常输出 JSON 决策。`;
}

// ───────────── 页面辅助 ─────────────

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 答题/考试相关的点击节奏：比刷课更慢，更接近真人 */
const EXAM_PACING = { minMs: 800, maxMs: 1800 };

/** 答题阶段的同屏止损阈值（与刷课主循环的 MAX_SAME_SCREEN_STREAK 同一取值） */
const EXAM_SAME_SCREEN_LIMIT = MAX_SAME_SCREEN_STREAK;

/** 页面文本看起来像"答题/成绩"页面（用于判断是否已进入自测）。含测试说明页（开放时间/键盘检测等）与答题页两类信号 */
const EXAM_PAGE_HINT_PATTERN =
  /(交卷|答题卡|下一题|上一题|第\s*\d+\s*题|得分|成绩|单选|多选|判断题|正确答案|开放时间|作答时长|通过分数|题目构成|键盘检测|开始考试|开始测试)/;

/**
 * 0 Token：在课程目录里找未完成的「自测」节点并用真实 DOM 事件点击。
 * @param ordinal 点第几个"看起来未完成"的自测节点（0 起）；超出个数时点最后一个
 * 返回 true 表示找到了匹配节点并已点击（点击后页面是否真的进入考试交给上层判断）。
 */
export async function tryClickExamNode(page: Page, ordinal = 0): Promise<boolean> {
  for (const frame of page.frames()) {
    try {
      const marked = await frame.evaluate(index => {
        // 清掉上次残留的标记
        document.querySelectorAll('[data-exam-node-target]').forEach(el => el.removeAttribute('data-exam-node-target'));
        const nodes = Array.from(document.querySelectorAll('a, span, div, li, p, td')).filter(el => {
          const t = (el.textContent || '').trim();
          if (!/自测/.test(t) || t.length > 20) return false;
          if (el.children.length > 2) return false; // 只取接近叶子的节点，避免点到整个章节容器
          const r = el.getBoundingClientRect();
          return r.width > 10 && r.height > 8;
        });
        // 跳过"看起来已完成"的节点：图标类名带完成字样，或文字里有对勾/已完成/分数
        const pending = nodes.filter(el => {
          const cls = `${el.className} ${el.firstElementChild?.className ?? ''}`;
          const done =
            /(check|done|finish|complete|success)/i.test(cls) ||
            /[✓✔]|已完成|\d+\s*分/.test(el.textContent || '');
          return !done;
        });
        if (pending.length === 0) return false;
        // 优先最内层（children 最少）；同层时按目录顺序（纵坐标）排列
        pending.sort(
          (a, b) =>
            a.children.length - b.children.length ||
            a.getBoundingClientRect().top - b.getBoundingClientRect().top,
        );
        const target = (pending[index] ?? pending[pending.length - 1]) as HTMLElement;
        target.scrollIntoView({ block: 'center' });
        target.setAttribute('data-exam-node-target', '1');
        return true;
      }, ordinal);
      if (!marked) continue;
      // 用 Playwright 真实鼠标点击：webtrn 的目录树不响应 JS 合成的 click 事件（实跑踩过的坑）
      await frame.locator('[data-exam-node-target]').first().click({ timeout: 5_000 });
      return true;
    } catch {
      // 这个 frame 刚好在跳转 / 点击失败，跳过看下一个
    }
  }
  return false;
}

/** 跨 frame 读页面可见文本（截断到 4000 字符），读取失败返回空串 */
async function readPageText(page: Page): Promise<string> {
  let text = '';
  for (const frame of page.frames()) {
    try {
      const t = await frame.evaluate(() => (document.body?.innerText || '').slice(0, 4000));
      text += `${t}\n`;
    } catch {
      // frame 跳转中，跳过
    }
  }
  return text;
}

/** DOM 探测答题进度（如 "12/50"）；探测不到返回 null */
export async function probeExamProgress(page: Page): Promise<ExamProgress | null> {
  return parseExamProgress(await readPageText(page));
}

/** 页面是否已经像答题/成绩页（点击自测入口后的确认信号） */
async function looksLikeExamPage(page: Page): Promise<boolean> {
  return EXAM_PAGE_HINT_PATTERN.test(await readPageText(page));
}

/**
 * DOM 兜底：尝试关闭页面上的浮层/弹窗（欢迎引导、"学习助手"面板等）。
 * 只点"关闭特征"明显的小控件（class/aria/title 含 close/cancel，或文本为 ×），
 * 且必须浮在内容上层（高 z-index 或位于弹层类容器里）；找不到返回 false，交给视觉模型按提示词处理。
 */
async function dismissFloatingOverlay(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    try {
      const clicked = await frame.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('button, a, i, span, div, img')).filter(el => {
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8 || r.width > 60 || r.height > 60) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
          const meta = `${el.className} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`.toLowerCase();
          const looksLikeClose =
            /close|cancel|guanbi/.test(meta) || /^[×✕xX]$/.test((el.textContent || '').trim());
          if (!looksLikeClose) return false;
          const z = Number(style.zIndex || 0);
          const inOverlay = Boolean(
            el.closest(
              '[class*="dialog"],[class*="modal"],[class*="popup"],[class*="layer"],[class*="float"],[class*="assistant"],[class*="panel"],[class*="guide"],[class*="tip"]',
            ),
          );
          return z >= 10 || inOverlay;
        });
        if (nodes.length === 0) return false;
        // 点 z-index 最高的（最上层浮层的关闭按钮）
        nodes.sort((a, b) => {
          const za = Number(window.getComputedStyle(a).zIndex || 0);
          const zb = Number(window.getComputedStyle(b).zIndex || 0);
          return zb - za;
        });
        (nodes[0] as HTMLElement).click();
        return true;
      });
      if (clicked) return true;
    } catch {
      // frame 跳转中，跳过
    }
  }
  return false;
}

/**
 * DOM 探测当前已勾选的选项控件数（单选 + 复选，跨 frame 汇总）。
 * 页面上没有选项控件（不在答题页）时返回 null，无法区分时也返回 null。
 */
export async function probeSelectionCount(page: Page): Promise<number | null> {
  let checked = 0;
  let hasInputs = false;
  for (const frame of page.frames()) {
    try {
      const stats = await frame.evaluate(() => ({
        checked: document.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked').length,
        inputs: document.querySelectorAll('input[type="radio"], input[type="checkbox"]').length,
      }));
      checked += stats.checked;
      if (stats.inputs > 0) hasInputs = true;
    } catch {
      // frame 跳转中，跳过
    }
  }
  return hasInputs ? checked : null;
}

/** 答题卡级统计：已答/总题数（按选项控件分组计数，多选题任一选项勾上即算该题已答） */
export interface ExamAnswerStats {
  answered: number;
  total: number;
}

/**
 * DOM 答题统计：把单选/复选控件按题目分组（同 name/id 视为同一题），统计已答题数与总题数。
 * 页面上没有选项控件（不在答题页）时返回 null。
 */
export async function probeAnswerStats(page: Page): Promise<ExamAnswerStats | null> {
  let answered = 0;
  let total = 0;
  let hasInputs = false;
  for (const frame of page.frames()) {
    try {
      const stats = await frame.evaluate(() => {
        const groups = new Map<string, boolean>();
        for (const input of document.querySelectorAll('input[type="radio"], input[type="checkbox"]')) {
          const el = input as HTMLInputElement;
          const key = el.name || el.id;
          if (!key) continue;
          groups.set(key, groups.get(key) === true || el.checked);
        }
        return {
          total: groups.size,
          answered: Array.from(groups.values()).filter(Boolean).length,
          inputs: document.querySelectorAll('input[type="radio"], input[type="checkbox"]').length,
        };
      });
      total += stats.total;
      answered += stats.answered;
      if (stats.inputs > 0) hasInputs = true;
    } catch {
      // frame 跳转中，跳过
    }
  }
  return hasInputs && total > 0 ? { answered, total } : null;
}

/** 尽力从成绩页 DOM 里读分数；读不到返回 null */
export async function readScoreFromPage(page: Page): Promise<number | null> {
  for (const frame of page.frames()) {
    try {
      const text = await frame.evaluate(() => {
        const els = Array.from(document.querySelectorAll('div, span, p, td, strong, b, h1, h2, h3, h4'));
        const hits: string[] = [];
        for (const el of els) {
          const t = (el.textContent || '').trim();
          if (t && t.length <= 40 && /\d/.test(t) && /(得分|成绩|分数|score)/i.test(t)) hits.push(t);
        }
        return hits.join(' || ');
      });
      const score = parseScore(text);
      if (score !== null) return score;
    } catch {
      // frame 跳转中，跳过
    }
  }
  return null;
}

/**
 * 跟踪标签页：考试页可能以新标签页打开，自动切换监控目标；被关闭时回退。
 * 返回一个句柄，内部维护 activePage；用法与 run.ts 的 runCourse 一致。
 */
function trackPages(context: BrowserContext, firstPage: Page): {
  get: () => Page;
  dispose: () => Promise<void>;
  closeExceptFirst: () => Promise<void>;
} {
  let activePage = firstPage;
  const openedPages = new Set<Page>([firstPage]);
  const onNewPage = (newPage: Page) => {
    openedPages.add(newPage);
    activePage = newPage;
    void newPage.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
    logger.info('exam_page_switched', '检测到新标签页打开，考试监控已自动切换', { url: newPage.url() });
  };
  context.on('page', onNewPage);
  return {
    get: () => {
      if (activePage.isClosed()) {
        const open = Array.from(openedPages).filter(p => !p.isClosed());
        if (open.length === 0) throw new Error('考试相关标签页已全部关闭');
        activePage = open[open.length - 1];
        logger.info('exam_page_fallback', '原标签页已关闭，回退到剩余标签页', { url: activePage.url() });
      }
      return activePage;
    },
    /** 收掉考试过程中新开的标签页（交卷后残留的考试页/成绩页），回到课程学习页，避免干扰下一个自测 */
    closeExceptFirst: async () => {
      const extras = Array.from(openedPages).filter(p => p !== firstPage);
      for (const p of extras) await p.close().catch(() => {});
      if (activePage !== firstPage && !firstPage.isClosed()) activePage = firstPage;
    },
    dispose: async () => {
      context.off('page', onNewPage);
      for (const p of openedPages) await p.close().catch(() => {});
    },
  };
}

// ───────────── 考试执行 ─────────────

/** 进入自测的结果 */
type EnterExamResult =
  | { kind: 'entered' }
  | { kind: 'already_done'; note: string }
  | { kind: 'no_exam'; note: string }
  | { kind: 'no_redo'; note: string }
  | { kind: 'blocked'; note: string };

/**
 * 进入自测：先 0 Token 用 DOM 点击「自测」节点，点击后页面不像考试页时再用 VLM 导航循环。
 * @param opts.ordinal 处理第几个未完成的自测（0 起）
 * @param opts.redoHint true = 找"重做/再考一次"入口（低分重做场景）
 */
async function enterExam(
  context: BrowserContext,
  tracker: ReturnType<typeof trackPages>,
  opts: { ordinal: number; redoHint: boolean },
): Promise<EnterExamResult> {
  let page = tracker.get();
  // 进课程页平台会自动打开"上次离开位置"的说明页（可能是任意讲次的自测），
  // 必须先关浮层、再显式点目标序号的自测节点，否则会从错序的自测开始做
  await dismissFloatingOverlay(page);
  await sleep(1_000);
  page = tracker.get();
  await tryClickExamNode(page, opts.ordinal);
  await sleep(2_500);
  page = tracker.get();
  await dismissFloatingOverlay(page);
  await sleep(800);
  page = tracker.get();

  // 注意：这里不做"看到考试页就进入"的短路判断——预打开的说明页可能不是目标自测。
  // 是否已对准目标，交给下面的 VLM 核对轮（核对目录高亮节点）来决定。

  // VLM 导航循环（exam_nav 模式，不开思考模式——只是找入口，不需要解题）
  let streak = 0;
  let lastDecisionKey = '';
  let sameDecisionCount = 0;
  while (streak < getStreakLimit('exam_nav')) {
    const shot = await snapshot(page);
    if (!shot) throw new Error('考试导航时截图失败（页面可能已关闭或崩溃）');
    const decision = await askVlm(shot.toString('base64'), buildExamNavPrompt(opts.ordinal, opts.redoHint), false);
    logger.info('exam_nav_decision', `[AI·导航] ${decision.action}：${decision.reason}`, {
      action: decision.action,
      reason: decision.reason,
      vlmStreak: streak,
    });

    // 重复点击检测：模型连续 3 轮给出完全相同的点击 → 大概率被浮层拦截吞掉了点击，DOM 兜底关一次浮层
    const decisionKey = `${decision.action}|${decision.point ? `${Math.round(decision.point.x)},${Math.round(decision.point.y)}` : ''}`;
    if (decisionKey === lastDecisionKey) {
      sameDecisionCount++;
    } else {
      sameDecisionCount = 1;
      lastDecisionKey = decisionKey;
    }
    if (sameDecisionCount >= 3 && decision.action === 'click') {
      const dismissed = await dismissFloatingOverlay(page);
      if (dismissed) {
        logger.info('exam_overlay_dismissed', '连续 3 轮重复相同点击，疑似浮层拦截；已用 DOM 关闭浮层');
        await sleep(1_500);
        page = tracker.get();
        if (await looksLikeExamPage(page)) return { kind: 'entered' };
      }
    }

    switch (decision.action) {
      case 'login_expired':
        throw new LoginExpiredError('考试导航时检测到登录态已失效');
      case 'exam_done': {
        const reason = decision.reason;
        if (/未找到|没有.*自测|找不到/.test(reason)) return { kind: 'no_exam', note: reason };
        if (/请先|先完成|无权|不允许|次数已用完|不可重做/.test(reason)) return { kind: 'blocked', note: reason };
        if (/无重做机会/.test(reason)) return { kind: 'no_redo', note: reason };
        return { kind: 'already_done', note: reason };
      }
      case 'wait':
        await sleep(5_000);
        break;
      case 'click':
      case 'scroll_down': {
        await performAction(page, decision);
        await sleep(3_000);
        page = tracker.get();
        if (await looksLikeExamPage(page)) return { kind: 'entered' };
        break;
      }
      case 'course_done':
        // 导航阶段不该出现：目录里视频都完成了，但没找到自测
        return { kind: 'no_exam', note: decision.reason };
    }
    streak++;
  }
  return { kind: 'blocked', note: `自测导航连续 ${MAX_NAV_STREAK} 轮仍未进入考试页（截图：${LAST_ACTION_FILE}）` };
}

/** 一次作答尝试的结果 */
type AttemptResult =
  | { kind: 'submitted'; score: number | null }
  | { kind: 'manual_stop'; note: string }
  | { kind: 'blocked'; note: string };

/**
 * 答题主循环：逐题作答 → （autoSubmit 时）交卷 → 确认 → 成绩页。
 * 熔断：进度/URL 变化会重置连续计数；画面连续无变化提前止损。
 */
async function attemptExam(
  tracker: ReturnType<typeof trackPages>,
  config: AppConfig,
): Promise<AttemptResult> {
  let page = tracker.get();
  let streak = 0;
  let lastShotHash = '';
  let sameScreenStreak = 0;
  let lastSignature = '';

  while (streak < getStreakLimit('exam')) {
    page = tracker.get();
    const progress = await probeExamProgress(page);
    const stats = await probeAnswerStats(page);
    const selections = await probeSelectionCount(page);
    // 卡点指纹：题号进度 / URL / 答题统计变了 = 在推进，熔断计数清零
    const signature = `${page.url()}|${progress?.text ?? ''}|${stats ? `${stats.answered}/${stats.total}` : ''}`;
    if (signature !== lastSignature) {
      streak = 0;
      lastSignature = signature;
    }

    const shot = await snapshot(page);
    if (!shot) throw new Error('考试作答时截图失败（页面可能已关闭或崩溃）');

    // 同屏止损：连续多次操作后画面字节完全未变，提前熔断省 Token
    const shotHash = hashBuffer(shot);
    if (shotHash === lastShotHash) {
      sameScreenStreak++;
    } else {
      lastShotHash = shotHash;
      sameScreenStreak = 1;
    }
    if (sameScreenStreak > EXAM_SAME_SCREEN_LIMIT) {
      return { kind: 'blocked', note: `画面已连续多轮操作无任何变化，提前止损（截图：${LAST_ACTION_FILE}）` };
    }

    const decision = await askVlm(
      shot.toString('base64'),
      buildExamAnswerPrompt(config.examAutoSubmit, progress, stats),
      true,
    );
    logger.info(
      'exam_decision',
      `[AI·答题] ${decision.action}：${decision.reason}`,
      { action: decision.action, reason: decision.reason, point: decision.point, progress: progress?.text, vlmStreak: streak },
    );

    switch (decision.action) {
      case 'login_expired':
        throw new LoginExpiredError('考试作答时检测到登录态已失效');
      case 'exam_done': {
        const reason = decision.reason;
        let domScore = await readScoreFromPage(page);
        if (domScore === null) {
          // 交卷成功提示在考试标签页里，而成绩（最高/本次）显示在课程页的说明区——
          // 收掉考试标签页、回到课程页再读一次（实跑踩过的坑：盯着考试页永远读不到分）
          await tracker.closeExceptFirst();
          await sleep(1_500);
          page = tracker.get();
          domScore = await readScoreFromPage(page);
        }
        const score = domScore ?? parseScore(reason);
        // 手动交卷模式：读不到分数 = 还没真正交卷（可能停在交卷确认框 / 答完待检查），
        // 一律按"等人工"收场——不重试、不代交，防止误消耗平台允许的作答次数
        if (!config.examAutoSubmit && score === null) {
          return { kind: 'manual_stop', note: reason };
        }
        if (/次数已用完|不可重做|无法重做|不能重做/.test(reason) && score === null) {
          return { kind: 'blocked', note: reason };
        }
        // 自动模式：没有真实分数就不采信"已完成"（防止把说明页/确认框/交卷成功弹窗误当成绩页），
        // 继续循环让模型接着操作；持续误报由熔断兜底
        if (score === null) {
          logger.warn('exam_done_without_score', `模型返回 exam_done 但读不到分数，不采信，继续作答：${reason}`);
          await sleep(5_000);
          break;
        }
        return { kind: 'submitted', score };
      }
      case 'wait':
        await sleep(5_000);
        break;
      case 'scroll_down':
        await performAction(page, decision, EXAM_PACING);
        await sleep(1_200); // 给页面切换/选项高亮一点时间
        break;
      case 'click': {
        // 提交保护：答题统计未达"全部作答"却要点"交卷/提交"时拦截——
        // 实跑踩过的坑：空白卷被判"全部已答"交卷得 20 分；只报勾选数不报总数又导致答完后死循环滚动
        if (shouldVetoExamSubmit(stats, selections, decision.reason)) {
          logger.warn('exam_submit_veto', `未答完（已答 ${stats ? `${stats.answered}/${stats.total}` : '?'} 题），拦截交卷点击：${decision.reason}`, {
            answered: stats?.answered,
            total: stats?.total,
            selections,
            reason: decision.reason,
          });
          // 拦截不算"画面无变化"：重置同屏计数，给模型机会按提示词里的统计线索去答剩下的题
          sameScreenStreak = 1;
          await sleep(5_000);
          break;
        }
        await performAction(page, decision, EXAM_PACING);
        await sleep(1_200); // 给页面切换/选项高亮一点时间
        break;
      }
      case 'course_done':
        // 答题阶段不该出现：把 course_done 当作 exam_done 处理兜底
        {
          const reason = decision.reason;
          const score = (await readScoreFromPage(page)) ?? parseScore(reason);
          return { kind: 'submitted', score };
        }
    }
    streak++;
  }
  return { kind: 'blocked', note: `考试作答连续 ${getStreakLimit('exam')} 轮仍未交卷（截图：${LAST_ACTION_FILE}）` };
}

/** 单门课最多循环处理的自测个数（防御目录异常导致的死循环；截图里见过 8 个的课） */
const MAX_TESTS_PER_COURSE = 30;

/**
 * 完成一门课的全部自测（每个讲次一个，含单个自测的低分重做）。
 *
 * 流程：打开课程页 → 循环{ 进目录找第一个未完成的自测 → 逐题作答交卷 → 读分数
 * → 低于及格线且有次数则找"重做"入口再答 }直到所有自测完成。
 */
export async function runExamForCourse(
  context: BrowserContext,
  course: DiscoveredCourse,
  config: AppConfig,
): Promise<ExamOutcome> {
  const firstPage = await context.newPage();
  const tracker = trackPages(context, firstPage);
  try {
    await firstPage.goto(course.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await sleep(2_000);
    // 课程详情页没有视频：优先用 DOM 精准点击“继续学习”进学习页（0 Token）
    if (!(await inspectVideo(tracker.get())).found) {
      await tryClickContinueLearning(tracker.get());
      await sleep(3_000);
    }

    const scores: (number | null)[] = []; // 每个已处理自测的分数
    let attemptsTotal = 0;
    let note = '';

    for (let ordinal = 0; ordinal < MAX_TESTS_PER_COURSE; ordinal++) {
      // 每个自测开始前收掉上一个自测残留的考试/成绩标签页，回到课程目录页再找下一个目标
      await tracker.closeExceptFirst();
      await sleep(800);
      let enter = await enterExam(context, tracker, { ordinal, redoHint: false });

      if (enter.kind === 'no_exam') {
        // 一个都没做过 → 这门课确实没有自测；做过几个后找不到下一个 → 按已完成部分收尾
        if (scores.length === 0) return { status: 'no_exam', scores, testsDone: 0, attempts: 0, note: enter.note };
        note = enter.note;
        break;
      }
      if (enter.kind === 'blocked') {
        // 可恢复的阻止（如"请先完成视频学习"）→ 保持待考状态下次重试；
        // 不可恢复的（如"次数已用完"）→ 按已完成部分收尾记为 done，避免每次运行都白跑一趟
        const recoverable = /请先|先完成|无权|不允许/.test(enter.note);
        if (scores.length === 0 && attemptsTotal === 0) {
          return { status: 'blocked', scores, testsDone: 0, attempts: 0, note: enter.note };
        }
        if (recoverable) {
          return { status: 'blocked', scores, testsDone: scores.length, attempts: attemptsTotal, note: enter.note };
        }
        note = enter.note;
        break;
      }
      if (enter.kind === 'already_done') {
        // 这个自测之前已做过（重跑续作/人工做过）：记下成绩，处理下一个
        if (/全部自测已完成/.test(enter.note)) {
          return { status: 'done', scores, testsDone: scores.length, attempts: attemptsTotal, note: enter.note };
        }
        scores.push(parseScore(enter.note));
        note = enter.note;
        continue;
      }

      // entered：作答这个自测（内层 do-while 处理低分重做）
      let testScore: number | null = null;
      let testAttempts = 0;
      let redo = false;
      do {
        logger.info('exam_attempt_start', `开始第 ${ordinal + 1} 个自测的第 ${testAttempts + 1} 次作答（单测最多 ${config.examMaxAttempts} 次）`, {
          title: course.title,
          url: course.url,
          testIndex: ordinal + 1,
          attempt: testAttempts + 1,
        });
        const result = await attemptExam(tracker, config);
        testAttempts++;
        attemptsTotal++;

        if (result.kind === 'manual_stop') {
          // 未交卷：这个自测不计分，整门课保持待考状态，人工交卷后下次运行会自动续上
          return { status: 'manual_stop', scores, testsDone: scores.length, attempts: attemptsTotal, note: result.note };
        }
        if (result.kind === 'blocked') {
          note = result.note;
          redo = false;
          break;
        }

        testScore = result.score;
        redo = shouldRetryExam(testScore, testAttempts, config.examPassScore, config.examMaxAttempts);
        if (redo) {
          logger.warn(
            'exam_retry',
            `第 ${ordinal + 1} 个自测分数 ${testScore ?? '读不到'} 低于及格线 ${config.examPassScore}，寻找重做入口（${testAttempts + 1} / ${config.examMaxAttempts}）`,
            { title: course.title, score: testScore, passScore: config.examPassScore },
          );
          enter = await enterExam(context, tracker, { ordinal, redoHint: true });
          if (enter.kind === 'entered') continue; // 拿到重做入口，再答一轮
          // 无重做机会 / 被阻止：带当前分数收尾这个自测
          if (enter.kind === 'no_redo' || enter.kind === 'blocked') note = enter.note;
          redo = false;
        }
      } while (redo);

      // 双保险：没读到分数就绝不当作"完成"（不写 NA 记录、不推进到下一个自测）。
      // 手动模式：正常终态——答案已由平台自动保存，等人工检查交卷；
      // 自动模式：异常（如交卷被拦截后熔断），保持待考状态，下次运行重进续做
      if (testScore === null) {
        if (!config.examAutoSubmit) {
          return {
            status: 'manual_stop',
            scores,
            testsDone: scores.length,
            attempts: attemptsTotal,
            note: `第 ${ordinal + 1} 个自测已答完（答案已由平台自动保存），等待人工检查交卷`,
          };
        }
        return {
          status: 'blocked',
          scores,
          testsDone: scores.length,
          attempts: attemptsTotal,
          note: `第 ${ordinal + 1} 个自测未读到分数，保持待考下次重试`,
        };
      }

      scores.push(testScore);
      logger.info('exam_test_done', `第 ${ordinal + 1} 个自测完成：${testScore ?? '分数读不到'} 分（作答 ${testAttempts} 次，累计完成 ${scores.length} 个）`, {
        title: course.title,
        score: testScore,
        testAttempts,
        testsDone: scores.length,
      });
    }

    return { status: 'done', scores, testsDone: scores.length, attempts: attemptsTotal, note };
  } finally {
    await tracker.dispose();
  }
}

// ───────────── 批量执行与文件记录 ─────────────

/** 批量考试的结果（供调用方汇总打印） */
export interface ExamRunSummary {
  course: DiscoveredCourse;
  outcome: ExamOutcome;
}

/**
 * 扫描平台"我的课程 → 未完成"清单作为考试候选来源。
 * 覆盖历史积压：视频已看完但自测没做的课程（平台在自测完成前一直列为"未完成"）就在这里面。
 * 扫描失败不阻塞考试主流程（告警后仅用本地待考清单）。
 */
async function discoverExamCandidates(context: BrowserContext, config: AppConfig): Promise<DiscoveredCourse[]> {
  try {
    return await discoverUnfinishedCourses(context, config.centerUrl);
  } catch (err) {
    if (err instanceof LoginExpiredError) throw err;
    logger.warn('exam_discover_failed', `扫描“未完成”课程清单失败，仅使用本地待考清单：${(err as Error).message}`);
    return [];
  }
}

/**
 * 自动考试入口：合并"本次刷完的课程 + pending-quiz.txt 存量 + 平台未完成课程清单"，
 * 逐门考试；完成的写入 exam-done.txt 并从 pending-quiz.txt 移除；login 过期等整体错误向上抛。
 * @param preDiscovered 调用方已扫描过的"未完成"课程清单（npm start 主流程扫过时传入，避免重复扫描）；不传则现场扫描
 */
export async function runExamsAfterCourses(
  context: BrowserContext,
  freshCourses: DiscoveredCourse[],
  config: AppConfig,
  preDiscovered?: DiscoveredCourse[],
): Promise<ExamRunSummary[]> {
  const pendingContent = await readFile(PENDING_QUIZ_FILE, 'utf8').catch(() => '');
  const doneContent = await readFile(EXAM_DONE_FILE, 'utf8').catch(() => '');
  const discovered = preDiscovered ?? (await discoverExamCandidates(context, config));
  const merged = mergeExamQueue([...freshCourses, ...discovered], pendingContent, doneContent);
  // SKIP_COURSES 命中的课程连考试一起跳过
  const skippedCourses = merged.filter(c => isCourseSkipped(c, config.skipCourses));
  for (const course of skippedCourses) {
    logger.info('exam_course_skipped', `已按 SKIP_COURSES 跳过考试：${course.title || course.url}`, {
      title: course.title,
      url: course.url,
    });
  }
  const queue = merged.filter(c => !isCourseSkipped(c, config.skipCourses));

  if (queue.length === 0) {
    logger.info('exam_queue_empty', '没有待完成的自测考试');
    return [];
  }
  logger.info('exam_queue_start', `开始自动考试，共 ${queue.length} 门待考课程`, {
    total: queue.length,
    autoSubmit: config.examAutoSubmit,
    passScore: config.examPassScore,
    maxAttempts: config.examMaxAttempts,
  });

  const summaries: ExamRunSummary[] = [];
  for (const [index, course] of queue.entries()) {
    const label = course.title ? `${course.title} (${course.url})` : course.url;
    logger.info('exam_course_start', `===== 第 ${index + 1} / ${queue.length} 门自测：${label} =====`, {
      index: index + 1,
      total: queue.length,
      title: course.title,
      url: course.url,
    });
    try {
      const outcome = await runExamForCourse(context, course, config);
      summaries.push({ course, outcome });
      await recordExamResult(course, outcome);

      const scoreText = formatScores(outcome.scores);
      const statusText: Record<ExamOutcome['status'], string> = {
        done: '考试完成',
        no_exam: '没有找到自测节点',
        manual_stop: '已答完，等待人工检查交卷',
        blocked: '被平台阻止，稍后需重试',
      };
      const logFn = outcome.status === 'done' || outcome.status === 'no_exam' ? logger.info.bind(logger) : logger.warn.bind(logger);
      logFn(
        'exam_course_result',
        `自测结果：${statusText[outcome.status]}（完成 ${outcome.testsDone} 个自测，分数 ${scoreText}，作答 ${outcome.attempts} 次）${outcome.note ? `。${outcome.note}` : ''}`,
        {
          title: course.title,
          url: course.url,
          status: outcome.status,
          scores: outcome.scores,
          testsDone: outcome.testsDone,
          attempts: outcome.attempts,
        },
      );
    } catch (err) {
      if (err instanceof LoginExpiredError || err instanceof ConfigError || err instanceof FatalError) {
        throw err; // 需要整体停止（登录失效 / 配置错误 / API Key 问题）
      }
      logger.warn('exam_course_error', `这门课考试出错，跳过（保持待考状态，下次运行会重试）：${(err as Error).message}`, {
        title: course.title,
        url: course.url,
      });
    }
  }
  return summaries;
}

/** 把分数列表格式化成可读文本（"88 / 92 / 读不到"） */
function formatScores(scores: (number | null)[]): string {
  if (scores.length === 0) return '无';
  return scores.map(s => (s === null ? '读不到' : String(s))).join(' / ');
}

/** 把考试结果写入 exam-done.txt，并从 pending-quiz.txt 移除（仅 done / no_exam 两种终态） */
async function recordExamResult(course: DiscoveredCourse, outcome: ExamOutcome): Promise<void> {
  if (outcome.status !== 'done' && outcome.status !== 'no_exam') return;
  const note = outcome.status === 'no_exam' ? 'no-exam' : outcome.note;
  await appendFile(EXAM_DONE_FILE, `${formatExamDoneLine(course, outcome.scores, outcome.attempts, note)}\n`);
  const pendingContent = await readFile(PENDING_QUIZ_FILE, 'utf8').catch(() => '');
  const { content, removed } = removeCourseFromQuizList(pendingContent, course.url);
  if (removed) await writeFile(PENDING_QUIZ_FILE, content, 'utf8');
}

// ───────────── 独立运行入口（npm run exam） ─────────────

async function runExamCli(): Promise<void> {
  const config = loadConfig({ requireApiKey: true });
  logger.configure({ level: config.logLevel, format: config.logFormat, filePath: config.logFile });

  if (!existsSync(AUTH_FILE)) {
    throw new Error(`找不到登录态文件 ${AUTH_FILE}，请先执行 npm run login 登录一次。`);
  }
  mkdirSync(DATA_DIR, { recursive: true });

  const context = await launchPersistentContext({
    headless: config.headless,
    executablePath: config.chromeExecutablePath,
    injectAntiSwitch: true,
    withAuth: true,
  });
  try {
    // 队列来源在 runExamsAfterCourses 内部合并：本地待考清单 + 平台"未完成"课程清单 − exam-done
    const summaries = await runExamsAfterCourses(context, [], config);
    if (summaries.length === 0) {
      console.log('\n本次没有课程完成考试。中途出错跳过的课程仍保持待考状态，下次运行会自动接着做。');
      return;
    }
    console.log(`\n===== 自测考试完成：${summaries.length} 门 =====`);
    for (const { course, outcome } of summaries) {
      const scoreText = formatScores(outcome.scores);
      console.log(
        `  - [${outcome.status}] ${formatPendingQuizLine(course)}：完成 ${outcome.testsDone} 个自测，分数 ${scoreText}（作答 ${outcome.attempts} 次）`,
      );
    }
  } finally {
    await context.close().catch(() => {});
  }
}

// 只有"直接运行本文件"（npm run exam）时才执行；被 run.ts import 时不会执行。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runExamCli().catch(err => {
    logger.error('exam_fatal', (err as Error).message);
    process.exitCode = 1;
  });
}
