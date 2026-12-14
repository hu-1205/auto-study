/**
 * 【视觉大模型客户端】
 *
 * 把"截图 + 任务说明"发给智谱 glm-4.6v-flashx，拿回一个决策：
 *   做什么（action）+ 点哪里（box 坐标）+ 为什么（reason）
 *
 * 直接用 Node 自带的 fetch 调 HTTP 接口，不引入任何 SDK。
 */
import { ConfigError, DEFAULT_VLM_MODEL } from './config.ts';
import { logger } from './logger.ts';
import { VIEWPORT } from './login.ts';

export type VlmAction = 'click' | 'scroll_down' | 'wait' | 'course_done' | 'login_expired' | 'exam_done';

/** 模型给出的一个决策 */
export interface VlmDecision {
  action: VlmAction;
  /** 只有 click / scroll_down 才有：已经换算成"1280x800 页面像素坐标"的落点 */
  point?: { x: number; y: number };
  /** 多目标点击（多选题一次勾多个选项等）：box 写成"数组的数组"时，换算出的多个落点 */
  points?: { x: number; y: number }[];
  /** 模型给的一句话说明，用来打日志 */
  reason: string;
}

/** 配置类错误（API Key 没填、模型名写错……）。重试没有意义，程序应直接退出 */
export class FatalError extends Error {}

const DEFAULT_MODEL = DEFAULT_VLM_MODEL;
// 接口地址写死为智谱官方域名的字面量，不做成配置项——从根上杜绝
// "API Key / 截图被发往其它地址"的风险（SSRF），也就不需要运行时再校验。
const API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

/** 所有任务通用的"人设 + 输出格式"要求，会拼在每条任务说明的前面 */
const SYSTEM_PROMPT = `你是一个网页操作助手，正在帮用户操作"在线学习平台"的课程学习页面。
我给你的是一张 ${VIEWPORT.width}x${VIEWPORT.height} 的浏览器视口截图。每次你只能执行一个动作。

【输出格式】只输出一个 JSON 对象，不要输出任何其它文字，也不要用 Markdown 代码块包裹：
{"action":"动作","box":[x1,y1,x2,y2],"reason":"一句话中文说明"}

【action 只能是下面 6 个之一】
- click：点击某个元素，box 框住要点击的元素
- scroll_down：向下滚动某个区域，box 框住需要滚动的区域（比如右侧的课程目录栏）
- wait：暂时不需要操作 / 页面还在加载 / 没把握
- course_done：课程目录里所有视频小节都已完成（都带绿色对勾）
- login_expired：页面要求重新登录（出现登录框、账号密码输入框、提示登录已失效等）
- exam_done：自测考试流程已走完（已看到成绩，或页面明确提示无法继续做题）

【坐标规则】
- box 使用 0~1000 的归一化坐标：截图左上角是 (0,0)，右下角是 (1000,1000)。
  例：元素位于截图水平 40%、垂直 50% 的位置，则 x ≈ 400，y ≈ 500。
- 需要一次点击多个目标时（如多选题一次勾选所有正确选项、或一次点完多个确认按钮），
  box 写成"数组的数组"，每个子数组框住一个目标：[[x1,y1,x2,y2],[x3,y3,x4,y4],...]
- wait / course_done / exam_done / login_expired 时 box 填 [0,0,0,0]。
- 没把握时返回 wait：宁可不动，也不要乱点。`;

// ───────────── 对外主入口 ─────────────

/**
 * 把截图和任务说明发给视觉模型，拿回一个决策。
 *
 * @param screenshotBase64 截图的 base64 字符串（JPEG）
 * @param instruction      本次要模型做什么（任务说明）
 * @param enableThinking   是否开启思考模式：普通操作关掉（又快又省），做随堂测试题时打开（更准）
 */
export async function askVlm(
  screenshotBase64: string,
  instruction: string,
  enableThinking: boolean,
): Promise<VlmDecision> {
  const apiKey = process.env.ZHIPU_API_KEY?.trim();
  if (!apiKey) {
    throw new FatalError('没有配置 ZHIPU_API_KEY：请把 .env.example 复制一份改名为 .env，并填上你的智谱 API Key。');
  }
  const body = JSON.stringify({
    model: process.env.VLM_MODEL?.trim() || DEFAULT_MODEL,
    messages: [
      {
        role: 'user',
        content: [
          // 智谱官方示例：url 里直接放 base64 字符串（不需要 data:image/jpeg;base64, 前缀）
          { type: 'image_url', image_url: { url: screenshotBase64 } },
          { type: 'text', text: `${SYSTEM_PROMPT}\n\n${instruction}` },
        ],
      },
    ],
    thinking: { type: enableThinking ? 'enabled' : 'disabled' },
    // 开思考时推理过程也算输出，额度给大一点，否则答案可能被截断成空
    max_tokens: enableThinking ? 4096 : 1024,
  });

  // 限流 / 网络抖动 / 服务端 5xx 这类临时故障才重试，最多 3 次
  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce(API_URL, apiKey, body);
    } catch (err) {
      if (err instanceof FatalError || err instanceof ConfigError || attempt >= 3) throw err;
      logger.warn('vlm_retry', `视觉模型调用失败，准备第 ${attempt + 1} 次重试：${(err as Error).message}`, {
        attempt,
      });
      await sleep(attempt * 3000);
    }
  }
}

/** 发一次 HTTP 请求（30 秒超时），并把响应解析成决策。url 是编译期字面量，无需运行时校验 */
async function requestOnce(url: string, apiKey: string, body: string): Promise<VlmDecision> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000); // 45 秒没响应才放弃（30 秒时慢请求会被误杀，白白多等一轮重试）
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body,
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => null)) as {
      choices?: { finish_reason?: string; message?: { content?: unknown } }[];
      error?: { code?: string; message?: string };
    } | null;

    if (!res.ok) {
      const detail = data?.error ? `[${data.error.code ?? res.status}] ${data.error.message ?? ''}` : `HTTP ${res.status}`;
      // 429（限流）和 5xx（服务端抖动）重试有意义；其它 4xx 是 Key / 参数问题，重试也没用
      throw res.status === 429 || res.status >= 500
        ? new Error(`视觉模型接口报错：${detail}`)
        : new FatalError(`视觉模型接口拒绝了请求：${detail}`);
    }

    const choice = data?.choices?.[0];
    const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    if (!text.trim()) {
      throw new Error(`视觉模型没有返回内容（finish_reason=${choice?.finish_reason ?? '未知'}）`);
    }
    return parseDecision(text);
  } finally {
    clearTimeout(timer);
  }
}

// ───────────── 坐标防呆解析器 ─────────────

const ACTIONS: readonly VlmAction[] = ['login_expired', 'course_done', 'exam_done', 'scroll_down', 'click', 'wait'];
/** 按优先级排列的 box 提取规则，谁先匹配上就用谁（用正则字面量，避免动态构造 RegExp） */
const BOX_PATTERNS: RegExp[] = [
  // JSON 里的 box 字段（容忍写成 [[x1,y1,x2,y2]]、或者 JSON 只回了半截）
  /"box"\s*:\s*\(?\s*\[?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
  // GLM-4V 系列的原生定位写法：<|begin_of_box|>(x1,y1,x2,y2)<|end_of_box|>
  /<\|begin_of_box\|>\s*\(?\s*\[?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
  // 裸数组：[x1,y1,x2,y2] 或 [[x1,y1,x2,y2]]
  /\[\s*\[?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
];

/**
 * 把模型的文字回复解析成结构化决策。
 * 模型理论上只回 JSON，但实际什么格式都可能出来，所以层层兜底：
 *   1) 剥掉 Markdown 代码围栏，尝试整体按 JSON 解析；
 *   2) 失败就用正则从原文里把 action / box / reason 逐个"捞"出来。
 */
export function parseDecision(text: string): VlmDecision {
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text.replace(/```[a-z]*\s*/gi, '').trim());
    if (parsed !== null && typeof parsed === 'object') json = parsed as Record<string, unknown>;
  } catch {
    // 不是纯 JSON：交给下面的正则兜底
  }

  // 动作：优先认 JSON / "action" 字段；都没有就在全文里找动作关键字；实在找不到就当 wait
  const actionField = String(json.action ?? text.match(/"action"\s*:\s*"([^"]+)"/)?.[1] ?? '')
    .trim()
    .toLowerCase();
  const action = ACTIONS.find(a => a === actionField) ?? ACTIONS.find(a => text.toLowerCase().includes(a)) ?? 'wait';

  // 坐标框：JSON 里的 box 合法就直接用；否则按规则逐个正则尝试。
  // 多目标 box（"数组的数组"，如多选题一轮勾多个选项）先单独取出，避免被单框兜底正则覆盖
  let multiBox: unknown[] | undefined;
  let box: unknown = json.box;
  if (Array.isArray(box) && box.length > 0 && (box as unknown[]).every(isValidBox)) {
    multiBox = box as unknown[];
    box = undefined;
  }
  if (!isValidBox(box)) {
    box = undefined;
    for (const pattern of BOX_PATTERNS) {
      const match = text.match(pattern);
      if (match) {
        box = match.slice(1, 5).map(Number);
        break;
      }
    }
  }

  // 说明：打日志用，拿不到就截一段原文
  const reasonText = typeof json.reason === 'string' ? json.reason : text.match(/"reason"\s*:\s*"([^"]*)"/)?.[1];
  const reason = reasonText?.trim() || text.replace(/\s+/g, ' ').trim().slice(0, 80) || '（模型没有给出说明）';

  if (action === 'scroll_down') {
    // 没给出目录区域也不浪费这次调用：默认滚页面右侧（目录栏通常在这一侧）
    const point = isValidBox(box) ? toPoint(box) : { x: VIEWPORT.width - 180, y: VIEWPORT.height / 2 };
    return { action, point, reason };
  }
  if (action === 'click') {
    // 多目标点击：每个子框换算成一个落点，交给 performAction 依次点击
    if (multiBox && multiBox.length > 0) {
      const points = multiBox.map(item => toPoint(item as number[])).filter(p => p.x > 5 || p.y > 5);
      if (points.length > 0) {
        return { action, points, reason };
      }
    }
    // click 没给出合法坐标（比如 [0,0,0,0]）→ 降级成 wait，本轮什么都不点
    if (isValidBox(box) && box.some(n => n > 0)) {
      return { action, point: toPoint(box), reason };
    }
    return { action: 'wait', reason: `${reason}（模型没给出有效的点击坐标，本轮不点击）` };
  }
  return { action, reason };
}

/** 合法的 box：4 个 ≥ 0 的有限数字 */
function isValidBox(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
  );
}

/**
 * box → 页面上的落点（取矩形中心）。
 * - 4 个数都不超过 1000：按 0~1000 归一化坐标，映射成 1280x800 的像素；
 * - 只要出现大于 1000 的数：按原始像素坐标理解；
 * - 两种情况都把落点钳制在 [5, 1275] × [5, 795]，避免点到屏幕边缘外。
 */
function toPoint(box: number[]): { x: number; y: number } {
  const [x1, y1, x2, y2] = box;
  const normalized = Math.max(...box) <= 1000;
  const scaleX = normalized ? VIEWPORT.width / 1000 : 1;
  const scaleY = normalized ? VIEWPORT.height / 1000 : 1;
  return {
    x: clamp(Math.round(((x1 + x2) / 2) * scaleX), 5, VIEWPORT.width - 5),
    y: clamp(Math.round(((y1 + y2) / 2) * scaleY), 5, VIEWPORT.height - 5),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
