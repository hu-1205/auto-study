/**
 * 【主程序】0 成本盯梢 + AI 救场
 *
 * 核心思路：能不调大模型就不调。
 *   - 视频正常在播 → 直接读 <video> 元素的属性，每 20 秒看一眼进度，一分钱不花；
 *   - 没在播（刚进页面 / 暂停 / 卡住 / 弹题）→ 截图问 GLM"该点哪"，然后照着点；
 *   - 一小节播完 → 截图问 GLM"目录里下一个未完成的视频是哪个"，点它。
 *
 * 运行：npm start
 */
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserContext, Page } from 'playwright';
import {
  ConfigError,
  DONE_FILE,
  LoginExpiredError,
  PENDING_QUIZ_FILE,
  isCourseSkipped,
  loadConfig,
} from './config.ts';
import {
  discoverUnfinishedCourses,
  formatPendingQuizLine,
  tryClickContinueLearning,
  type DiscoveredCourse,
} from './discover.ts';
import { runExamsAfterCourses } from './exam.ts';
import { logger } from './logger.ts';
import {
  AUTH_FILE,
  DATA_DIR,
  ROOT,
  VIEWPORT,
  launchPersistentContext,
  saveAuthCookies,
} from './login.ts';
import {
  LAST_ACTION_FILE,
  MAX_EXAM_STREAK,
  MAX_NAV_STREAK,
  MAX_QUIZ_STREAK,
  MAX_SAME_SCREEN_STREAK,
  MAX_VLM_STREAK,
  getStreakLimit,
  hashBuffer,
  inspectVideo,
  parseList,
  performAction,
  snapshot,
  type VideoState,
  type VlmTaskMode,
} from './shared.ts';
import { FatalError, askVlm } from './vlm.ts';

export {
  LAST_ACTION_FILE,
  MAX_EXAM_STREAK,
  MAX_NAV_STREAK,
  MAX_QUIZ_STREAK,
  MAX_SAME_SCREEN_STREAK,
  MAX_VLM_STREAK,
  getStreakLimit,
  hashBuffer,
  inspectVideo,
  parseList,
  performAction,
  snapshot,
  type VideoState,
  type VlmTaskMode,
};

// ───────────── 文件位置与调参 ─────────────

const COURSES_FILE = join(ROOT, 'courses.txt'); // 待刷课程清单（留空时自动扫描“我的课程 → 未完成”）

const CHECK_INTERVAL = 20_000;        // 视频正常播放时，多久看一眼进度（毫秒）
const MAX_SPEED_TRIES = 4;            // 每个小节最多尝试切几次倍速；切不成就按当前倍速继续放
const TARGET_RATE = 2.0;              // 合规红线：只用播放器原生的最高 2.0x，绝不尝试突破

// ───────────── 给模型的任务说明 ─────────────

/** 任务：当前小节播完了，去目录里点下一个未完成的视频 */
const NEXT_PROMPT = `【当前情况】当前小节的视频已经播放完毕。
【任务】在课程目录里找到"下一个还没完成的视频小节"并点击它，判断规则：
- 目录一般在页面右侧。已完成的小节前面有绿色对勾，这些全部跳过，不要点。
- 跳过"自测：测试""调查问卷"这类不是视频的节点，绝对不要点它们。
- 下面的讲次标题（比如"第3讲""第4讲"）如果是折叠状态（标题下面看不到小节）→ 先 click 该讲次标题，把它展开。
- 屏幕里能看到的目录都看完了，仍然没找到未完成的视频小节，而目录下方可能还有内容 → 返回 scroll_down，box 框住整个目录区域。
- 所有视频小节都已经带绿色对勾 → 返回 course_done。`;

/** 任务：视频在播但倍速不够，切到 2.0x */
function speedPrompt(currentRate: number): string {
  return `【当前情况】视频正在以 ${currentRate}x 倍速播放，需要切换到播放器原生支持的最高倍速 2.0x。
（鼠标已经悬停在视频画面上，播放器底部的控制条通常已经显示出来了）
【任务】只做"切倍速"这一步：
- 倍速菜单还没展开，但控制条上有倍速入口（显示"倍速""1.0x""1.5x"等字样）→ click 它
- 倍速菜单已经展开 → click 菜单里的"2.0x"（如果没有 2.0x，就点倍速最大的那一项）
- 这个播放器没有倍速功能，或者看不清 → 返回 wait`;
}

/** 任务：刚进课程页时判断"视频学习"是否已全部完成（全完成就直接移交后续阶段，避免重播已看完的视频） */
const ALL_WATCHED_PROMPT = `【当前情况】刚打开这门课的学习页面。需要判断"视频学习"部分是否已经全部完成，避免重复观看。
【任务】观察课程目录（如果有关闭浮层需要先点一下，只允许这一种点击）：
- 【先清障】屏幕上有浮层/弹窗挡住目录（如"欢迎回来…点击下方按钮继续学习"引导面板、"学习助手"）→ 先 click 它右上角的关闭按钮（× / 关闭）
- 目录里**全部**讲次都已展开、底部没有未展开的折叠讲次且没有更多隐藏目录项，并且所有"视频"小节全部带绿色对勾 → 返回 course_done
- 有任何一个视频小节没有绿色对勾 → 返回 wait
- 目录里有折叠的讲次（比如标题下面看不到视频小节，或目录下方明显还有内容未滚动到底）→ 返回 wait（宁可保守，绝不误判完成）
- 页面要求重新登录（登录框、账号密码输入框）→ 返回 login_expired
【注意】"自测/测试"节点不算视频，它们的完成状态不影响判断；正在播放的视频如果带绿勾也算已完成。`;

/** 任务：视频没在播（暂停 / 卡住 / 弹题 / 刚进页面），找出原因并恢复播放 */
function rescuePrompt(video: VideoState): string {
  let situation: string;
  if (!video.found) {
    situation = '页面上没有找到视频播放器。';
  } else if (video.paused) {
    situation = `视频处于暂停状态（进度 ${formatTime(video.currentTime)} / 总长 ${formatTime(video.duration)}），很可能是弹出了随堂测试或提示弹窗。`;
  } else {
    situation = '视频没有暂停，但进度连续两次检查都没有变化，像是卡住了。';
  }
  return `【当前情况】${situation}
【任务】判断原因，并且只做"一步"最该做的操作，按下面的优先级来：
1. 页面要求重新登录（出现登录框、账号密码输入框、"登录已失效"等）→ 返回 login_expired
2. 弹出了随堂测试 / 选择题 → 选出正确答案：还没选时 click 你认为正确的选项；选项已选好且有"提交 / 确定"按钮就 click 提交；提交后出现"下一题 / 继续"就 click 它
3. 有提示弹窗（"继续学习""确定""我知道了""是否继续播放"等）→ click 确认 / 继续按钮
4. 视频是暂停状态 → click 播放按钮（画面中央的播放图标，或底部控制条上的播放键）
5. 页面上根本没有播放器（比如还停在课程介绍页）→ click "进入学习 / 开始学习 / 继续学习"这类按钮
不要点击"退出""注销""返回"之类的按钮；不要调整清晰度（保持标清）。`;
}

// ───────────── 纯函数工具（便于单元测试） ─────────────

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 秒 → "mm:ss"；超过 1 小时 → "h:mm:ss" */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds / 60) % 60);
  const s = Math.floor(seconds % 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 读取清单文件；文件不存在就当作空清单 */
async function readList(file: string): Promise<string[]> {
  const content = await readFile(file, 'utf8').catch(() => '');
  return parseList(content);
}

/** 判断当前视频小节是否已经播放结束 */
export function isSectionEnded(video: VideoState): boolean {
  return (
    video.found &&
    (video.ended || (video.duration > 0 && video.duration - video.currentTime <= 1.5))
  );
}

/**
 * 判断是否已经切换到新的视频小节：
 *   1) 视频源 URL（currentSrc）发生变化（最准确，兼容极短视频与断点续播）；
 *   2) 或者播放进度大幅回退（兜底 blob URL 复用等情况）。
 */
export function detectSectionChanged(
  video: VideoState,
  lastTime: number,
  lastSrc: string,
): boolean {
  if (!video.found) return false;
  if (video.src && lastSrc && video.src !== lastSrc) return true;
  if (lastTime >= 0 && video.currentTime < lastTime - 5) return true;
  return false;
}

// ───────────── 页面操作 ─────────────

/** 截图前把鼠标挪到播放器画面中央：很多播放器的控制条平时藏着，鼠标悬停才会出现 */
async function hoverPlayer(page: Page, video: VideoState): Promise<void> {
  if (!video.rect) return;
  const x = video.rect.x + video.rect.width / 2;
  const y = video.rect.y + video.rect.height / 2;
  if (x < 0 || x > VIEWPORT.width || y < 0 || y > VIEWPORT.height) return; // 播放器不在可视区内就不动
  await page.mouse.move(x, y, { steps: 3 }).catch(() => {});
  await sleep(500); // 给控制条一点浮现动画的时间
}

// ───────────── 单门课的主循环 ─────────────

/** 刷一门课。返回 'done' = 全部视频小节完成；'skipped' = 中途放弃（不计入 done.txt） */
async function runCourse(context: BrowserContext, url: string): Promise<'done' | 'skipped'> {
  let activePage: Page = await context.newPage();
  const openedPages = new Set<Page>([activePage]);

  // 监听新标签页弹出（例如点击"进入学习"以 target="_blank" 打开课程播放页），自动跟随切换
  const onNewPage = (newPage: Page) => {
    openedPages.add(newPage);
    void (async () => {
      await newPage.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
      const targetUrl = newPage.url();
      // 如果误点或手动打开了考试子系统（bjmu-exam / /student/exam/），不要把视频监控切过去，直接关掉
      if (/bjmu-exam|\/student\/exam\//i.test(targetUrl)) {
        logger.warn('exam_tab_ignored', '检测到打开了考试标签页，自动关闭并留在原视频学习页', {
          url: targetUrl,
        });
        openedPages.delete(newPage);
        await newPage.close().catch(() => {});
        return;
      }
      activePage = newPage;
      logger.info('page_switched', '检测到新标签页打开，已自动切换监控目标', {
        url: targetUrl,
      });
    })();
  };
  context.on('page', onNewPage);

  try {
    await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // 先短暂等待页面渲染；如果是课程详情页（没有 <video>），优先用 DOM 精准点击“继续学习”（0 Token）
    await sleep(2_000);
    if (!(await inspectVideo(activePage)).found) {
      const clicked = await tryClickContinueLearning(activePage);
      if (clicked) {
        await sleep(3_000);
      }
    }

    let lastTime = -1;            // 上一次检查时的播放进度（秒）
    let lastSrc = '';             // 上一次检查时的视频源地址
    let stallCount = 0;           // 进度"连续没动"的检查次数
    let vlmStreak = 0;            // 同一个卡点已经连续调用大模型的次数（熔断用）
    let lastSignature = '';       // 卡点指纹：指纹变了 = 视频状态变了，熔断计数清零
    let lastShotHash = '';        // 上一次截图指纹：检测 AI 操作后画面是否真的在变
    let sameScreenStreak = 0;     // 画面完全没变化的连续次数（提前止损用）
    let speedTries = 0;           // 本小节已经尝试切倍速的次数
    let lowSpeedAccepted = false; // 多次切不到 2.0x 之后是否已经"认命"

    // 刚进页面先等播放器自己初始化（最多 20 秒），别对着还在加载的页面白调大模型
    for (let i = 0; i < 10 && !(await inspectVideo(activePage)).found; i++) {
      await sleep(2_000);
    }

    // 视频完成度预检（最多 2 轮：第 1 轮允许先关闭遮挡目录的浮层，再判断一次）：
    // 目录里视频确认全带绿勾且无折叠未展开讲次 → 直接记完成，避免重播已看完的视频。
    try {
      for (let precheckRound = 0; precheckRound < 2; precheckRound++) {
        const shot = await snapshot(activePage);
        if (!shot) break;
        const decision = await askVlm(shot.toString('base64'), ALL_WATCHED_PROMPT, false);
        logger.info('video_precheck', `[AI·预检] ${decision.action}：${decision.reason}`, {
          url,
          round: precheckRound + 1,
        });
        if (decision.action === 'login_expired') {
          throw new LoginExpiredError();
        }
        if (decision.action === 'course_done') {
          // 仅同步 Cookie，不调用 storageState() 避免触发临时标签页与 onNewPage 监听
          await saveAuthCookies(context);
          return 'done';
        }
        if (decision.action === 'click' && decision.point && precheckRound === 0) {
          await performAction(activePage, decision);
          await sleep(1_500);
          continue;
        }
        break;
      }
    } catch (err) {
      if (err instanceof LoginExpiredError || err instanceof FatalError || err instanceof ConfigError) {
        throw err;
      }
      // 预检失败（截图/网络抖动）不影响主流程：按正常刷课流程继续
      logger.debug('video_precheck_error', `视频完成度预检失败，按正常流程刷：${(err as Error).message}`);
    }

    while (true) {
      // 如果当前监控的标签页被关闭了，尝试回退到本门课打开的剩余标签页
      if (activePage.isClosed()) {
        const openPages = Array.from(openedPages).filter(p => !p.isClosed());
        if (openPages.length === 0) {
          throw new Error('课程标签页已全部关闭');
        }
        activePage = openPages[openPages.length - 1];
        logger.info('page_fallback', '原标签页已关闭，回退到剩余打开的标签页', {
          url: activePage.url(),
        });
      }

      const video = await inspectVideo(activePage);

      // 检测到新视频源或进度大幅回退 → 说明已经换了小节，倍速相关的状态归零
      if (detectSectionChanged(video, lastTime, lastSrc)) {
        logger.debug('section_changed', '检测到切换新小节，重置倍速尝试状态', {
          prevTime: Math.round(lastTime),
          nextTime: Math.round(video.currentTime),
        });
        speedTries = 0;
        lowSpeedAccepted = false;
      }

      const sectionEnded = isSectionEnded(video);
      const advancing = video.found && !video.paused && !video.ended && video.currentTime > lastTime; // 进度在往前走
      stallCount = video.found && !video.paused && !sectionEnded && !advancing ? stallCount + 1 : 0;

      // 卡点指纹：只要"有无视频 / 是否暂停 / 是否播完 / 进度取整 / 视频源"里有一项变了，就算新的状态
      const signature = `${video.found}|${video.paused}|${video.ended}|${Math.round(video.currentTime)}|${video.src}`;
      if (signature !== lastSignature) {
        vlmStreak = 0;
        lastShotHash = '';
        sameScreenStreak = 0;
        lastSignature = signature;
      }
      if (video.found) {
        lastTime = video.currentTime;
        if (video.src) lastSrc = video.src;
      }

      // ① 正常播放中（进度在走，且倍速已达标）：不打扰、不花钱
      if (advancing && !sectionEnded && (lowSpeedAccepted || video.playbackRate >= TARGET_RATE - 0.01)) {
        logger.info(
          'video_playing',
          `播放中 ${formatTime(video.currentTime)} / ${formatTime(video.duration)}（${video.playbackRate}x）`,
          {
            currentTime: Math.round(video.currentTime),
            duration: Math.round(video.duration),
            rate: video.playbackRate,
          },
        );
        await sleep(CHECK_INTERVAL);
        continue;
      }

      // ② 只是这一次进度没动：先再观察一轮，连续两次没动才判定为卡住
      if (video.found && !video.paused && !sectionEnded && !advancing && stallCount < 2) {
        logger.debug('video_stall_watch', '进度单次未变化，继续观察一轮', {
          currentTime: Math.round(video.currentTime),
        });
        await sleep(CHECK_INTERVAL);
        continue;
      }

      // ③ 走到这里说明需要 AI。先决定"让它干什么"
      let task: string;
      let mode: VlmTaskMode;
      let thinking = false;
      if (sectionEnded) {
        task = NEXT_PROMPT;
        mode = 'next_section';
      } else if (advancing) {
        // 视频在播，但倍速不到 2.0x
        if (speedTries < MAX_SPEED_TRIES) {
          speedTries++;
          task = speedPrompt(video.playbackRate);
          mode = 'speed';
        } else {
          lowSpeedAccepted = true;
          logger.info(
            'speed_fallback',
            `尝试 ${MAX_SPEED_TRIES} 次仍切不到 2.0x，按当前 ${video.playbackRate}x 倍速继续播放。`,
            { rate: video.playbackRate },
          );
          await sleep(CHECK_INTERVAL);
          continue;
        }
      } else {
        // 没有视频 / 暂停 / 连续两次进度没动
        task = rescuePrompt(video);
        // 视频播到一半突然停了，大概率是随堂测试 → 开启思考模式，提高答题准确率
        thinking = video.found && video.currentTime > 5;
        mode = thinking ? 'quiz' : 'rescue';
      }

      // ───── AI 救场（两级熔断保护） ─────
      const streakLimit = getStreakLimit(mode);
      if (vlmStreak >= streakLimit) {
        await snapshot(activePage);
        logger.warn(
          'circuit_break_streak',
          `同一个卡点（${mode}）已连续调用大模型 ${vlmStreak} 次仍未恢复，放弃这门课。现场截图：${LAST_ACTION_FILE}`,
          { mode, vlmStreak, streakLimit, url },
        );
        return 'skipped';
      }

      vlmStreak++;
      try {
        // 切倍速第 2 次起不要把鼠标移回画面中央，否则刚点开的倍速菜单会因为鼠标移出而收起
        if (mode !== 'speed' || speedTries <= 1) {
          await hoverPlayer(activePage, video);
        }
        const shot = await snapshot(activePage);
        if (!shot) throw new Error('截图失败（页面可能已关闭或崩溃）');

        // 画面指纹检测：连续多次操作后画面字节完全未变，提前止损省 Token
        const shotHash = hashBuffer(shot);
        if (shotHash === lastShotHash) {
          sameScreenStreak++;
        } else {
          lastShotHash = shotHash;
          sameScreenStreak = 1;
        }
        if (sameScreenStreak > MAX_SAME_SCREEN_STREAK) {
          logger.warn(
            'circuit_break_static',
            `画面已连续 ${MAX_SAME_SCREEN_STREAK} 次操作无任何变化，提前熔断放弃这门课。现场截图：${LAST_ACTION_FILE}`,
            { mode, vlmStreak, sameScreenStreak, url },
          );
          return 'skipped';
        }

        const decision = await askVlm(shot.toString('base64'), task, thinking);
        logger.info(
          'vlm_decision',
          `[AI${thinking ? '·带思考' : ''}] ${decision.action}：${decision.reason}`,
          {
            mode,
            action: decision.action,
            thinking,
            point: decision.point,
            vlmStreak,
          },
        );

        switch (decision.action) {
          case 'login_expired':
            throw new LoginExpiredError();
          case 'course_done':
            // 仅同步最新 Cookie 到 auth.json，不调 storageState() 避免闪出临时标签页
            await saveAuthCookies(context);
            return 'done';
          case 'wait':
            await sleep(5_000);
            break;
          case 'click':
          case 'scroll_down':
            await performAction(activePage, decision);
            break;
        }
      } catch (err) {
        if (err instanceof LoginExpiredError || err instanceof FatalError || err instanceof ConfigError) {
          throw err; // 这三类需要整体停机
        }
        logger.warn('vlm_rescue_error', `AI 救场出错：${(err as Error).message}`, {
          mode,
          vlmStreak,
        });
        await sleep(15_000);
        continue;
      }
      // 切倍速菜单展开后尽快截下一帧点 2.0x，避免控制条自动隐藏
      await sleep(mode === 'speed' ? 1_200 : 4_000);
    }
  } finally {
    context.off('page', onNewPage);
    // 刷完这门课后关掉它打开的所有标签页，释放页面内存
    for (const p of openedPages) {
      await p.close().catch(() => {});
    }
  }
}

// ───────────── 程序入口 ─────────────

function printLoginExpiredBanner(): void {
  console.log('');
  console.log('!'.repeat(64));
  console.log('!!  登录态已失效，脚本已经停下。');
  console.log(`!!  现场截图：${LAST_ACTION_FILE}`);
  console.log('!!  处理办法：先执行 npm run login 重新登录，再执行 npm run start。');
  console.log('!!  已刷完的课程记在 data/done.txt 里，重跑会自动跳过，不会白刷。');
  console.log('!'.repeat(64));
}

/** 把刚看完视频的课程追加到待自测清单（按 URL 去重） */
async function recordPendingQuiz(course: DiscoveredCourse): Promise<void> {
  const existing = await readFile(PENDING_QUIZ_FILE, 'utf8').catch(() => '');
  if (existing.includes(course.url)) return;
  await appendFile(PENDING_QUIZ_FILE, `${formatPendingQuizLine(course)}\n`);
}

async function main(): Promise<void> {
  // 启动前一次性校验配置（Fail-Fast），缺 API Key 或参数错误时立刻报错，不白启动 Chrome
  const config = loadConfig({ requireApiKey: true });
  logger.configure({ level: config.logLevel, format: config.logFormat, filePath: config.logFile });

  await mkdir(DATA_DIR, { recursive: true });

  if (!existsSync(AUTH_FILE)) {
    throw new Error(`找不到登录态文件 ${AUTH_FILE}，请先执行 npm run login 登录一次。`);
  }

  const done = new Set(await readList(DONE_FILE));
  const manualUrls = await readList(COURSES_FILE);
  const useAutoDiscover = config.autoDiscover || manualUrls.length === 0;

  const context = await launchPersistentContext({
    headless: config.headless,
    executablePath: config.chromeExecutablePath,
    injectAntiSwitch: true,
    withAuth: true,
  });
  const unfinished: DiscoveredCourse[] = [];
  const completedForQuiz: DiscoveredCourse[] = [];
  try {
    let candidates: DiscoveredCourse[];
    if (useAutoDiscover) {
      logger.info(
        'course_source_auto',
        manualUrls.length === 0
          ? 'courses.txt 为空，启用自动发现：扫描“我的课程 → 未完成”列表'
          : '已启用 AUTO_DISCOVER=true：扫描“我的课程 → 未完成”列表',
      );
      candidates = await discoverUnfinishedCourses(context, config.centerUrl);
    } else {
      candidates = manualUrls.map(url => ({ title: '', url }));
    }

    const notDone = candidates.filter(c => !done.has(c.url));
    // SKIP_COURSES 命中的课程整门跳过（不刷视频也不考试），打日志留痕
    const skippedCourses = notDone.filter(c => isCourseSkipped(c, config.skipCourses));
    for (const course of skippedCourses) {
      logger.info('course_skipped', `已按 SKIP_COURSES 跳过：${course.title || course.url}`, {
        title: course.title,
        url: course.url,
      });
    }
    const courses = notDone.filter(c => !isCourseSkipped(c, config.skipCourses));
    if (courses.length === 0) {
      logger.info('no_courses', '没有需要刷的视频课程：全部课程已完成视频学习，或未发现待看课程。接下来检查自测考试。');
    } else {
      logger.info('run_start', `待刷课程 ${courses.length} 门（已刷完视频的 ${done.size} 门自动跳过）`, {
        pending: courses.length,
        completed: done.size,
        source: useAutoDiscover ? 'auto_discover' : 'courses.txt',
        model: config.vlmModel,
        headless: config.headless,
      });

      for (const [index, course] of courses.entries()) {
        const label = course.title ? `${course.title} (${course.url})` : course.url;
        logger.info('course_start', `===== 第 ${index + 1} / ${courses.length} 门课：${label} =====`, {
          index: index + 1,
          total: courses.length,
          title: course.title,
          url: course.url,
        });
        try {
          // 刷完一门就关掉它的标签页，下一门重新开（见 runCourse），把内存放出来
          if ((await runCourse(context, course.url)) === 'done') {
            done.add(course.url);
            await appendFile(DONE_FILE, `${course.url}\n`);
            await recordPendingQuiz(course);
            completedForQuiz.push(course);
            logger.info('course_done', '这门课视频已全部看完，已记入 data/done.txt 与待自测清单', {
              title: course.title,
              url: course.url,
            });
          } else {
            unfinished.push(course);
          }
        } catch (err) {
          if (err instanceof LoginExpiredError || err instanceof FatalError || err instanceof ConfigError) {
            throw err; // 需要整体停止
          }
          logger.warn('course_error', `这门课运行出错：${(err as Error).message}`, {
            title: course.title,
            url: course.url,
          });
          unfinished.push(course);
        }
      }
    }

    // ───── 自动考试阶段（无条件执行）─────
    // 不再只依赖"本次刷完的视频"：exam 模块内部会合并 pending-quiz.txt 存量与
    // 平台"未完成"课程清单（视频看完但自测没做的历史积压课程就在这里面）。
    // candidates 是本流程开头扫好的未完成清单，直接传入复用，省一次重复扫描。
    await runExamsAfterCourses(context, completedForQuiz, config, candidates);
  } catch (err) {
    if (!(err instanceof LoginExpiredError)) throw err;
    logger.error('login_expired', '登录态已失效，脚本停止运行', { screenshot: LAST_ACTION_FILE });
    printLoginExpiredBanner();
    process.exitCode = 1;
    return;
  } finally {
    await context.close().catch(() => {});
  }

  logger.info('run_finish', '本次运行结束', {
    completedVideos: completedForQuiz.length,
    unfinished: unfinished.length,
  });

  if (unfinished.length > 0) {
    console.log('\n以下课程视频尚未看完（没有写入 done.txt；解决问题后重新 npm run start 会接着刷）：');
    for (const course of unfinished) console.log(`  - ${formatPendingQuizLine(course)}`);
    process.exitCode = 1;
  }
}

// 只有"直接运行本文件"（npm start）时才启动主程序；被别的文件 import 时不会执行。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(err => {
    logger.error('fatal_error', (err as Error).message);
    process.exitCode = 1;
  });
}
