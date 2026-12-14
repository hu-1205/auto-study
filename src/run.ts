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
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'playwright';
import {
  AUTH_FILE,
  DATA_DIR,
  ROOT,
  VIEWPORT,
  createContext,
  isHeadless,
  launchChrome,
} from './login.ts';
import { FatalError, askVlm, type VlmDecision } from './vlm.ts';

// ───────────── 文件位置与调参 ─────────────

const COURSES_FILE = join(ROOT, 'courses.txt');               // 待刷课程清单
const DONE_FILE = join(DATA_DIR, 'done.txt');                 // 已刷完的课程（断点续刷用）
const LAST_ACTION_FILE = join(DATA_DIR, 'last-action.jpg');   // 最近一次 AI 看到的画面

const CHECK_INTERVAL = 20_000;  // 视频正常播放时，多久看一眼进度（毫秒）
const MAX_VLM_STREAK = 8;       // 同一个卡点最多连续问大模型几次（防烧 token 熔断）
const MAX_SPEED_TRIES = 4;      // 每个小节最多尝试切几次倍速；切不成就按当前倍速继续放
const TARGET_RATE = 2.0;        // 合规红线：只用播放器原生的最高 2.0x，绝不尝试突破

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

// ───────────── 小工具 ─────────────

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const log = (message: string) =>
  console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);

/** 秒 → "mm:ss"；超过 1 小时 → "h:mm:ss" */
function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds / 60) % 60);
  const s = Math.floor(seconds % 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 读取"每行一条、# 开头是注释"的清单文件；文件不存在就当作空清单 */
async function readList(file: string): Promise<string[]> {
  const content = await readFile(file, 'utf8').catch(() => '');
  return content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'));
}

/** 登录态失效：需要人工重新登录，整个程序停下 */
class LoginExpiredError extends Error {}

/** <video> 元素的实时状态（inspectVideo 的返回值） */
interface VideoState {
  found: boolean;        // 页面里有没有找到 <video>
  paused: boolean;
  ended: boolean;
  currentTime: number;   // 已播放秒数
  duration: number;      // 总时长（秒），拿不到时为 0
  playbackRate: number;  // 当前倍速
  /** 视频画面在顶层页面上的位置；换算不出来时没有这个字段 */
  rect?: { x: number; y: number; width: number; height: number };
}

// ───────────── 页面操作 ─────────────

/**
 * 0 成本探测：直接读 <video> 元素的属性，不走大模型。
 * 学习页的播放器通常嵌在 iframe 里，所以要遍历 page.frames()。
 *
 * 注意：page.evaluate 的回调里不要写 "const xxx = () => {}" 这种有名字的内部函数——
 * tsx 转译会给它包上 __name(...)，序列化进浏览器后可能报错（login.ts 注入的垫片会兜底，但尽量别依赖它）。
 * （export 出来只是为了能单独测试）
 */
export async function inspectVideo(page: Page): Promise<VideoState> {
  for (const frame of page.frames()) {
    try {
      const state = await frame.evaluate(() => {
        const videos = Array.from(document.querySelectorAll('video'));
        if (videos.length === 0) return null;
        // 页面里有多个 video 时取画面面积最大的那个（主播放器），避免被隐藏的小 video 干扰
        let video = videos[0];
        let largest = 0;
        for (const v of videos) {
          const r = v.getBoundingClientRect();
          const area = r.width * r.height;
          if (area > largest) {
            largest = area;
            video = v;
          }
        }
        video.muted = true; // 双保险：即使启动参数 --mute-audio 没生效，也不会出声
        const rect = video.getBoundingClientRect();
        return {
          paused: video.paused,
          ended: video.ended,
          currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
          duration: Number.isFinite(video.duration) ? video.duration : 0,
          playbackRate: video.playbackRate,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        };
      });
      if (!state) continue;

      // 上面的 rect 是相对 iframe 内部的坐标。Playwright 的 boundingBox() 返回的是相对"顶层页面视口"的位置
      // （多层嵌套 iframe 它也已经折算好了），所以只需把当前 iframe 自身的位置加上去，
      // 就是 page.mouse 使用的"顶层页面坐标"
      let rect: VideoState['rect'];
      try {
        let { x, y } = state.rect;
        if (frame.parentFrame()) {
          const box = await (await frame.frameElement())?.boundingBox();
          if (!box) throw new Error('iframe 位置不可见');
          x += box.x;
          y += box.y;
        }
        rect = { x, y, width: state.rect.width, height: state.rect.height };
      } catch {
        rect = undefined; // 换算不出来就不做"悬停唤出控制条"，不影响主流程
      }

      const { paused, ended, currentTime, duration, playbackRate } = state;
      return { found: true, paused, ended, currentTime, duration, playbackRate, rect };
    } catch {
      // 这个 iframe 刚好在跳转 / 销毁，跳过它看下一个
    }
  }
  return { found: false, paused: true, ended: false, currentTime: 0, duration: 0, playbackRate: 1 };
}

/**
 * 截取当前视口（JPEG，quality 75），覆盖保存到 data/last-action.jpg，并返回图片内容。
 * 只截视口而不是整页：截图和鼠标坐标用的是同一套 1280x800 坐标系。
 */
async function snapshot(page: Page): Promise<Buffer | null> {
  try {
    const buffer = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 15_000 });
    await writeFile(LAST_ACTION_FILE, buffer);
    return buffer;
  } catch {
    return null; // 页面已关闭 / 崩溃 / 截图超时
  }
}

/** 截图前把鼠标挪到播放器画面中央：很多播放器的控制条平时藏着，鼠标悬停才会出现 */
async function hoverPlayer(page: Page, video: VideoState): Promise<void> {
  if (!video.rect) return;
  const x = video.rect.x + video.rect.width / 2;
  const y = video.rect.y + video.rect.height / 2;
  if (x < 0 || x > VIEWPORT.width || y < 0 || y > VIEWPORT.height) return; // 播放器不在可视区内就不动
  await page.mouse.move(x, y, { steps: 3 }).catch(() => {});
  await sleep(500); // 给控制条一点浮现动画的时间
}

/** 执行模型的动作：随机延迟 → 画红点 → 移动鼠标 → 点击 / 滚轮（export 出来只是为了能单独测试） */
export async function performAction(page: Page, decision: VlmDecision): Promise<void> {
  if (!decision.point) return; // 理论上不会发生：没有坐标的 click 已经被解析器降级成了 wait
  const { x, y } = decision.point;

  await sleep(1000 + Math.random() * 1500); // 点击前随机等 1~2.5 秒，别像机器人一样瞬间连点
  if (!isHeadless()) {
    // 有头模式下画一个红点（800ms 后自动消失），方便肉眼核对 AI 点得准不准
    await page
      .evaluate(({ x, y }) => {
        const dot = document.createElement('div');
        Object.assign(dot.style, {
          position: 'fixed',
          left: `${x - 7}px`,
          top: `${y - 7}px`,
          width: '14px',
          height: '14px',
          borderRadius: '50%',
          background: 'red',
          border: '2px solid white',
          zIndex: '2147483647',
          pointerEvents: 'none', // 红点不能拦截鼠标事件，否则会挡住真正的点击
        });
        document.documentElement.appendChild(dot);
        setTimeout(() => dot.remove(), 800);
      }, { x, y })
      .catch(() => {});
  }

  await page.mouse.move(x, y); // 先把鼠标移过去：需要悬停才显示的播放器控制条会在这时出现
  await sleep(300);
  if (decision.action === 'scroll_down') {
    // 先 move 到目标区域再滚轮：滚的才是指针底下的目录栏，而不是整个页面
    await page.mouse.wheel(0, 400);
  } else {
    await page.mouse.click(x, y);
  }
}

// ───────────── 单门课的主循环 ─────────────

/** 刷一门课。返回 'done' = 全部视频小节完成；'skipped' = 中途放弃（不计入 done.txt） */
async function runCourse(browser: Browser, url: string): Promise<'done' | 'skipped'> {
  // 每门课用一个全新的 BrowserContext：带上登录态、视口 1280x800、注入防切屏脚本
  const context = await createContext(browser, true);
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    let lastTime = -1;            // 上一次检查时的播放进度（秒）
    let stallCount = 0;           // 进度"连续没动"的检查次数
    let vlmStreak = 0;            // 同一个卡点已经连续调用大模型的次数（熔断用）
    let lastSignature = '';       // 卡点指纹：指纹变了 = 页面状态变了，熔断计数清零
    let speedTries = 0;           // 本小节已经尝试切倍速的次数
    let lowSpeedAccepted = false; // 多次切不到 2.0x 之后是否已经"认命"

    // 刚进页面先等播放器自己初始化（最多 20 秒），别对着还在加载的页面白调大模型
    for (let i = 0; i < 10 && !(await inspectVideo(page)).found; i++) {
      await sleep(2_000);
    }

    while (true) {
      const video = await inspectVideo(page);

      // 播放进度突然退回到很前面 → 说明已经换了小节，倍速相关的状态归零
      if (video.found && video.currentTime < lastTime - 5) {
        speedTries = 0;
        lowSpeedAccepted = false;
      }

      const sectionEnded =
        video.found && (video.ended || (video.duration > 0 && video.duration - video.currentTime <= 1.5));
      const advancing = video.found && !video.paused && !video.ended && video.currentTime > lastTime; // 进度在往前走
      stallCount = video.found && !video.paused && !sectionEnded && !advancing ? stallCount + 1 : 0;

      // 卡点指纹：只要"有无视频 / 是否暂停 / 是否播完 / 进度取整"里有一项变了，就算新的状态
      const signature = `${video.found}|${video.paused}|${video.ended}|${Math.round(video.currentTime)}`;
      if (signature !== lastSignature) {
        vlmStreak = 0;
        lastSignature = signature;
      }
      lastTime = video.found ? video.currentTime : lastTime;

      // ① 正常播放中（进度在走，且倍速已达标）：不打扰、不花钱
      if (advancing && !sectionEnded && (lowSpeedAccepted || video.playbackRate >= TARGET_RATE - 0.01)) {
        log(`播放中 ${formatTime(video.currentTime)} / ${formatTime(video.duration)}（${video.playbackRate}x）`);
        await sleep(CHECK_INTERVAL);
        continue;
      }

      // ② 只是这一次进度没动：先再观察一轮，连续两次没动才判定为卡住
      if (video.found && !video.paused && !sectionEnded && !advancing && stallCount < 2) {
        await sleep(CHECK_INTERVAL);
        continue;
      }

      // ③ 走到这里说明需要 AI。先决定"让它干什么"（task 为 null 表示这一轮不用调模型）
      let task: string | null = null;
      let thinking = false;
      if (sectionEnded) {
        task = NEXT_PROMPT;
      } else if (advancing) {
        // 视频在播，但倍速不到 2.0x
        if (speedTries < MAX_SPEED_TRIES) {
          speedTries++;
          task = speedPrompt(video.playbackRate);
        } else {
          lowSpeedAccepted = true;
          log(`[提示] 尝试 ${MAX_SPEED_TRIES} 次仍切不到 2.0x，按当前 ${video.playbackRate}x 倍速继续播放。`);
          await sleep(CHECK_INTERVAL);
          continue;
        }
      } else {
        // 没有视频 / 暂停 / 连续两次进度没动
        task = rescuePrompt(video);
        // 视频播到一半突然停了，大概率是随堂测试 → 开启思考模式，提高答题准确率
        thinking = video.found && video.currentTime > 5;
      }

      // ───── AI 救场 ─────
      if (vlmStreak >= MAX_VLM_STREAK) {
        // 熔断：同一个卡点连续问了这么多次还没恢复播放，再问下去只是烧 token
        await snapshot(page);
        log(`[跳过] 同一个卡点已连续调用大模型 ${vlmStreak} 次仍未恢复播放，放弃这门课。`);
        log(`       现场截图：${LAST_ACTION_FILE}（这门课没有写入 done.txt，排查后可重跑）`);
        return 'skipped';
      }
      vlmStreak++;

      try {
        await hoverPlayer(page, video);
        const shot = await snapshot(page);
        if (!shot) throw new Error('截图失败（页面可能已关闭或崩溃）');
        const decision = await askVlm(shot.toString('base64'), task, thinking);
        log(`[AI${thinking ? '·带思考' : ''}] ${decision.action}：${decision.reason}`);

        switch (decision.action) {
          case 'login_expired':
            throw new LoginExpiredError();
          case 'course_done':
            // 这期间 Cookie 可能被平台刷新过，写回登录态文件，下一门课加载的就是最新的
            await context.storageState({ path: AUTH_FILE }).catch(() => {});
            return 'done';
          case 'wait':
            await sleep(5_000);
            break;
          case 'click':
          case 'scroll_down':
            await performAction(page, decision);
            break;
        }
      } catch (err) {
        if (err instanceof LoginExpiredError || err instanceof FatalError) throw err; // 这两类要往上抛
        log(`[警告] AI 救场出错：${(err as Error).message}`);
        await sleep(15_000);
        continue; // 本次已计入熔断次数，下一轮重试
      }
      await sleep(4_000); // 给页面一点反应时间（弹窗关闭 / 视频起播 / 菜单展开）
    }
  } finally {
    await context.close().catch(() => {}); // 不管成功失败，这门课的上下文都关掉，释放内存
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

async function main(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });

  if (!existsSync(AUTH_FILE)) {
    throw new Error(`找不到登录态文件 ${AUTH_FILE}，请先执行 npm run login 登录一次。`);
  }

  // 读取课程清单，跳过已经刷完的（断点续刷），然后严格串行逐门刷
  const done = new Set(await readList(DONE_FILE));
  const courses = (await readList(COURSES_FILE)).filter(url => !done.has(url));
  if (courses.length === 0) {
    log(`没有需要刷的课程：courses.txt 是空的，或者里面的课都已经记在 data/done.txt 里。`);
    return;
  }
  log(`待刷课程 ${courses.length} 门（已刷完的 ${done.size} 门自动跳过）`);

  const browser = await launchChrome();
  const unfinished: string[] = [];
  try {
    for (const [index, url] of courses.entries()) {
      log(`===== 第 ${index + 1} / ${courses.length} 门课 =====`);
      try {
        // 刷完一门就关掉它的 BrowserContext，下一门重新建（见 runCourse），把内存放出来
        if (await runCourse(browser, url) === 'done') {
          done.add(url);
          await appendFile(DONE_FILE, `${url}\n`);
          log('[完成] 这门课已刷完，已记入 data/done.txt');
        } else {
          unfinished.push(url);
        }
      } catch (err) {
        if (err instanceof LoginExpiredError || err instanceof FatalError) throw err; // 需要整体停止
        log(`[跳过] 这门课运行出错：${(err as Error).message}`);
        unfinished.push(url);
      }
    }
  } catch (err) {
    if (!(err instanceof LoginExpiredError)) throw err;
    printLoginExpiredBanner();
    process.exitCode = 1;
    return;
  } finally {
    await browser.close().catch(() => {});
  }

  log('本次运行结束');
  if (unfinished.length > 0) {
    console.log('\n以下课程没有刷完（没有写入 done.txt；解决问题后重新 npm run start 会接着刷）：');
    for (const url of unfinished) console.log(`  - ${url}`);
    process.exitCode = 1;
  }
}

// 只有"直接运行本文件"（npm start）时才启动主程序；被别的文件 import 时不会执行。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(err => {
    console.error(`\n[错误] ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
