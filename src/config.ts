/**
 * 【配置加载与启动校验】
 *
 * 集中管理所有环境变量的读取、默认值与合法性校验，
 * 避免配置错误等到浏览器启动、甚至调大模型时才暴露（Fail-Fast）。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

/** 项目根目录：以本文件位置往上一层为基准，与终端当前工作目录无关 */
export const ROOT = fileURLToPath(new URL('../', import.meta.url));
/** 运行数据目录（登录态、断点记录、排查截图、结构化日志） */
export const DATA_DIR = join(ROOT, 'data');
/** 登录态文件：保存 Cookie + localStorage */
export const AUTH_FILE = join(DATA_DIR, 'auth.json');
/** 非隐身 Chrome 用户配置目录（保留完整 Cookie/SSO 状态，避免隐身模式拦截第三方 Cookie 导致跳转循环） */
export const PROFILE_DIR = join(DATA_DIR, 'chrome-profile');
/** 已刷完视频的课程清单（断点续刷用） */
export const DONE_FILE = join(DATA_DIR, 'done.txt');
/** 视频已看完、待完成自测的清单（自动考试的入口队列，考完移除） */
export const PENDING_QUIZ_FILE = join(DATA_DIR, 'pending-quiz.txt');
/** 自测已完成（或确认无自测）的课程记录：title | url | score=x | attempts=n | 日期 */
export const EXAM_DONE_FILE = join(DATA_DIR, 'exam-done.txt');
/** 默认结构化日志文件（JSON Lines） */
export const DEFAULT_LOG_FILE = join(DATA_DIR, 'run.jsonl');

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFormat = 'pretty' | 'json';

export interface AppConfig {
  zhipuApiKey: string;
  vlmModel: string;
  headless: boolean;
  chromeExecutablePath: string;
  loginUrl: string;
  /** 学习中心地址（自动发现未完成课程的入口，默认与 loginUrl 相同） */
  centerUrl: string;
  /** 是否强制开启自动发现未完成课程（false 时若 courses.txt 为空也会自动回退启用） */
  autoDiscover: boolean;
  /** 自测交卷方式：true = 答完自动交卷；false = 答完停下等人工检查交卷 */
  examAutoSubmit: boolean;
  /** 自测及格线：低于该分数且还有作答次数时自动重做；0 = 不重做 */
  examPassScore: number;
  /** 单场自测最多作答次数（含首次），1~5 */
  examMaxAttempts: number;
  /** 跳过的课程关键词清单：课程标题或 URL 命中任一关键词就整门课跳过（不刷视频、不做自测） */
  skipCourses: string[];
  logLevel: LogLevel;
  logFormat: LogFormat;
  /** 空字符串表示关闭文件日志 */
  logFile: string;
}

/** 配置类错误：重试无意义，程序应立即退出 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** 登录态失效：需要人工重新登录，整个程序停下 */
export class LoginExpiredError extends Error {
  constructor(message = '登录态已失效') {
    super(message);
    this.name = 'LoginExpiredError';
  }
}

export const DEFAULT_VLM_MODEL = 'glm-4.6v-flashx';
export const DEFAULT_LOGIN_URL = 'https://bjmu-kfkc.webtrn.cn/';

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);
const VALID_LOG_FORMATS = new Set<LogFormat>(['pretty', 'json']);

let dotenvLoaded = false;

/** 确保 .env 已加载到 process.env（幂等） */
export function ensureEnvLoaded(): void {
  if (dotenvLoaded) return;
  dotenv.config({ path: join(ROOT, '.env'), quiet: true });
  dotenvLoaded = true;
}

export interface LoadConfigOptions {
  /** 是否要求必须配置 ZHIPU_API_KEY（npm start 需要，npm run login 不需要） */
  requireApiKey?: boolean;
  /** 自定义环境变量源（供单元测试注入，默认读 process.env） */
  envSource?: NodeJS.ProcessEnv;
  /** 是否检查 CHROME_EXECUTABLE_PATH 文件存在性（默认 true） */
  checkChromePath?: boolean;
}

/**
 * 读取并校验项目配置。
 * 所有校验错误一次性汇总抛出，方便用户一次改全。
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const { requireApiKey = false, envSource, checkChromePath = true } = options;
  if (!envSource) ensureEnvLoaded();
  const src = envSource ?? process.env;
  const read = (key: string, fallback = '') => src[key]?.trim() || fallback;

  const errors: string[] = [];

  // 1. ZHIPU_API_KEY
  const zhipuApiKey = read('ZHIPU_API_KEY');
  if (requireApiKey && !zhipuApiKey) {
    errors.push('缺少 ZHIPU_API_KEY：请把 .env.example 复制为 .env，并填上你的智谱 API Key。');
  }

  // 2. VLM_MODEL
  const vlmModel = read('VLM_MODEL', DEFAULT_VLM_MODEL);

  // 3. HEADLESS
  const headlessRaw = read('HEADLESS', 'false').toLowerCase();
  if (headlessRaw !== 'true' && headlessRaw !== 'false') {
    errors.push(`HEADLESS 只能是 true 或 false，当前值：${headlessRaw}`);
  }
  const headless = headlessRaw === 'true';

  // 4. CHROME_EXECUTABLE_PATH
  const chromeExecutablePath = read('CHROME_EXECUTABLE_PATH');
  if (chromeExecutablePath && checkChromePath && !existsSync(chromeExecutablePath)) {
    errors.push(`CHROME_EXECUTABLE_PATH 指向的文件不存在：${chromeExecutablePath}`);
  }

  // 5. LOGIN_URL & CENTER_URL
  const loginUrl = read('LOGIN_URL', DEFAULT_LOGIN_URL);
  try {
    const parsed = new URL(loginUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push(`LOGIN_URL 必须以 http:// 或 https:// 开头，当前值：${loginUrl}`);
    }
  } catch {
    errors.push(`LOGIN_URL 不是合法的网址：${loginUrl}`);
  }

  const centerUrl = read('CENTER_URL', loginUrl);
  if (centerUrl !== loginUrl) {
    try {
      const parsed = new URL(centerUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push(`CENTER_URL 必须以 http:// 或 https:// 开头，当前值：${centerUrl}`);
      }
    } catch {
      errors.push(`CENTER_URL 不是合法的网址：${centerUrl}`);
    }
  }

  // 6. AUTO_DISCOVER
  const autoDiscoverRaw = read('AUTO_DISCOVER', 'false').toLowerCase();
  if (autoDiscoverRaw !== 'true' && autoDiscoverRaw !== 'false') {
    errors.push(`AUTO_DISCOVER 只能是 true 或 false，当前值：${autoDiscoverRaw}`);
  }
  const autoDiscover = autoDiscoverRaw === 'true';

  // 7. EXAM_AUTO_SUBMIT
  const examAutoSubmitRaw = read('EXAM_AUTO_SUBMIT', 'true').toLowerCase();
  if (examAutoSubmitRaw !== 'true' && examAutoSubmitRaw !== 'false') {
    errors.push(`EXAM_AUTO_SUBMIT 只能是 true 或 false，当前值：${examAutoSubmitRaw}`);
  }
  const examAutoSubmit = examAutoSubmitRaw === 'true';

  // 8. EXAM_PASS_SCORE
  const examPassScoreRaw = read('EXAM_PASS_SCORE', '60');
  const examPassScore = Number(examPassScoreRaw);
  if (!/^\d+$/.test(examPassScoreRaw) || !Number.isInteger(examPassScore) || examPassScore < 0 || examPassScore > 100) {
    errors.push(`EXAM_PASS_SCORE 必须是 0~100 的整数（0 = 不重做），当前值：${examPassScoreRaw}`);
  }

  // 9. EXAM_MAX_ATTEMPTS
  const examMaxAttemptsRaw = read('EXAM_MAX_ATTEMPTS', '2');
  const examMaxAttempts = Number(examMaxAttemptsRaw);
  if (!/^\d+$/.test(examMaxAttemptsRaw) || !Number.isInteger(examMaxAttempts) || examMaxAttempts < 1 || examMaxAttempts > 5) {
    errors.push(`EXAM_MAX_ATTEMPTS 必须是 1~5 的整数（含首次作答），当前值：${examMaxAttemptsRaw}`);
  }

  // 10. SKIP_COURSES：逗号 / 中文逗号 / 分号 / 换行分隔的关键词，课程标题或 URL 命中即整门课跳过
  const skipCourses = read('SKIP_COURSES')
    .split(/[,，;；\r\n]+/)
    .map(s => s.trim())
    .filter(s => s !== '');

  // 11. LOG_LEVEL
  const logLevelRaw = read('LOG_LEVEL', 'info').toLowerCase() as LogLevel;
  if (!VALID_LOG_LEVELS.has(logLevelRaw)) {
    errors.push(`LOG_LEVEL 只能是 debug / info / warn / error，当前值：${logLevelRaw}`);
  }

  // 12. LOG_FORMAT
  const logFormatRaw = read('LOG_FORMAT', 'pretty').toLowerCase() as LogFormat;
  if (!VALID_LOG_FORMATS.has(logFormatRaw)) {
    errors.push(`LOG_FORMAT 只能是 pretty 或 json，当前值：${logFormatRaw}`);
  }

  // 13. LOG_FILE：默认写 data/run.jsonl；填 false / off / none 可关闭
  const logFileRaw = read('LOG_FILE');
  const logFile =
    logFileRaw === ''
      ? DEFAULT_LOG_FILE
      : ['false', 'off', 'none'].includes(logFileRaw.toLowerCase())
        ? ''
        : logFileRaw;

  if (errors.length > 0) {
    throw new ConfigError(`配置校验失败：\n${errors.map(e => `  - ${e}`).join('\n')}`);
  }

  return {
    zhipuApiKey,
    vlmModel,
    headless,
    chromeExecutablePath,
    loginUrl,
    centerUrl,
    autoDiscover,
    examAutoSubmit,
    examPassScore,
    examMaxAttempts,
    skipCourses,
    logLevel: logLevelRaw,
    logFormat: logFormatRaw,
    logFile,
  };
}

/** 判断一门课程是否命中跳过清单：标题或 URL 包含任一关键词（不区分大小写）即跳过 */
export function isCourseSkipped(course: { title?: string; url: string }, patterns: string[]): boolean {
  const title = (course.title ?? '').trim().toLowerCase();
  const url = course.url.trim().toLowerCase();
  return patterns.some(pattern => {
    const keyword = pattern.trim().toLowerCase();
    if (!keyword) return false;
    return (title !== '' && title.includes(keyword)) || url.includes(keyword);
  });
}
