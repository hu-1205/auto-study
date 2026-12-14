/**
 * 【浏览器交互与状态机共享工具】
 *
 * 供 run.ts（视频刷课）与 exam.ts（自测考试）共同复用，
 * 避免两个业务模块互相引用形成循环依赖。
 */
import { createHash, randomInt } from 'node:crypto';
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { DATA_DIR, isHeadless } from './login.ts';
import type { VlmDecision } from './vlm.ts';

// ───────────── 公共路径与熔断调参 ─────────────

export const LAST_ACTION_FILE = join(DATA_DIR, 'last-action.jpg'); // 最近一次 AI 看到的画面
const SHOTS_DIR = join(DATA_DIR, 'shots'); // AI 截图环形缓冲（带时间戳，回放排查用）
const SHOTS_KEEP = 60; // 最多保留的张数

export const MAX_VLM_STREAK = 8; // 普通卡点最多连续问大模型几次
export const MAX_QUIZ_STREAK = 15; // 随堂测试（多题/多步骤）最多连续问几次
export const MAX_NAV_STREAK = 20; // 切集滚动长目录/展开讲次最多连续问几次
export const MAX_SAME_SCREEN_STREAK = 4; // 连续多少次截图完全无变化后提前止损
export const MAX_EXAM_STREAK = 120; // 自测考试单次作答尝试最多连续问大模型几次（整卷上限，另有同屏止损兜底）

export type VlmTaskMode = 'next_section' | 'speed' | 'quiz' | 'rescue' | 'exam' | 'exam_nav';

/** <video> 元素的实时状态（inspectVideo 的返回值） */
export interface VideoState {
  found: boolean; // 页面里有没有找到 <video>
  paused: boolean;
  ended: boolean;
  currentTime: number; // 已播放秒数
  duration: number; // 总时长（秒），拿不到时为 0
  playbackRate: number; // 当前倍速
  src: string; // 当前视频源地址（currentSrc || src），用于精准检测换集
  /** 视频画面在顶层页面上的位置；换算不出来时没有这个字段 */
  rect?: { x: number; y: number; width: number; height: number };
}

// ───────────── 纯函数工具 ─────────────

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 解析"每行一条、# 开头是注释"的清单文本 */
export function parseList(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'));
}

/** 计算截图内容的 SHA-256 指纹，用于判断 AI 操作后画面是否发生变化 */
export function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 不同任务阶段对应的连续调用熔断上限 */
export function getStreakLimit(mode: VlmTaskMode): number {
  switch (mode) {
    case 'next_section':
    case 'exam_nav':
      return MAX_NAV_STREAK;
    case 'quiz':
      return MAX_QUIZ_STREAK;
    case 'exam':
      return MAX_EXAM_STREAK;
    case 'speed':
    case 'rescue':
      return MAX_VLM_STREAK;
  }
}

// ───────────── 页面操作 ─────────────

/**
 * 0 成本探测：直接读 <video> 元素的属性，不走大模型。
 * 学习页的播放器通常嵌在 iframe 里，所以要遍历 page.frames()。
 *
 * 注意：page.evaluate 的回调里不要写 "const xxx = () => {}" 这种有名字的内部函数——
 * tsx 转译会给它包上 __name(...)，序列化进浏览器后可能报错（login.ts 注入的垫片会兜底，但尽量别依赖它）。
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
          src: video.currentSrc || video.src || '',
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

      const { paused, ended, currentTime, duration, playbackRate, src } = state;
      return { found: true, paused, ended, currentTime, duration, playbackRate, src, rect };
    } catch {
      // 这个 iframe 刚好在跳转 / 销毁，跳过它看下一个
    }
  }
  return { found: false, paused: true, ended: false, currentTime: 0, duration: 0, playbackRate: 1, src: '' };
}

/**
 * 截取当前视口（JPEG，quality 75），覆盖保存到 data/last-action.jpg，并返回图片内容。
 * 同时在 data/shots/ 留一份带时间戳的副本（环形保留最近 SHOTS_KEEP 张），便于事后回放 AI 每一步看到的画面。
 * 只截视口而不是整页：截图和鼠标坐标用的是同一套 1280x800 坐标系。
 */
export async function snapshot(page: Page): Promise<Buffer | null> {
  try {
    const buffer = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 15_000 });
    await writeFile(LAST_ACTION_FILE, buffer);
    const shotFile = join(SHOTS_DIR, `shot-${Date.now()}.jpg`);
    await mkdir(SHOTS_DIR, { recursive: true }).catch(() => {});
    await writeFile(shotFile, buffer).catch(() => {});
    void pruneShots();
    return buffer;
  } catch {
    return null; // 页面已关闭 / 崩溃 / 截图超时
  }
}

let pruningShots = false;

/** 把 data/shots/ 里最老的截图删掉，只保留最近 SHOTS_KEEP 张（加互斥标记防并发重复清理） */
async function pruneShots(): Promise<void> {
  if (pruningShots) return;
  pruningShots = true;
  try {
    const files = (await readdir(SHOTS_DIR)).filter(f => f.endsWith('.jpg')).sort();
    for (const file of files.slice(0, Math.max(0, files.length - SHOTS_KEEP))) {
      await unlink(join(SHOTS_DIR, file)).catch(() => {});
    }
  } catch {
    // 目录不存在 / 删除失败都不影响主流程
  } finally {
    pruningShots = false;
  }
}

/** 执行模型的动作：随机延迟 → 画红点 → 移动鼠标 → 点击 / 滚轮。pacing 可自定义点击前的延迟区间（毫秒） */
export async function performAction(
  page: Page,
  decision: VlmDecision,
  pacing: { minMs?: number; maxMs?: number } = {},
): Promise<void> {
  // 多目标点击（多选题一次勾选多个选项等）：依次逐个点；单目标走 point
  const targets =
    decision.points && decision.points.length > 0
      ? decision.points
      : decision.point
        ? [decision.point]
        : [];
  if (targets.length === 0) return; // 理论上不会发生：没有坐标的 click 已经被解析器降级成了 wait

  const minMs = pacing.minMs ?? 1000;
  const maxMs = pacing.maxMs ?? 2500;
  // randomInt 要求 min < max，相同时退化为固定延迟
  await sleep(maxMs > minMs ? randomInt(minMs, maxMs) : minMs); // 点击前随机延迟，别像机器人一样瞬间连点

  for (const [index, { x, y }] of targets.entries()) {
    if (!isHeadless()) {
      // 有头模式下画一个红点（800ms 后自动消失），方便肉眼核对 AI 点得准不准
      await page
        .evaluate(
          ({ x, y }) => {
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
          },
          { x, y },
        )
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
    // 多目标时目标之间稍作停顿再点下一个（单目标时无影响）
    if (index < targets.length - 1) await sleep(350);
  }
}
