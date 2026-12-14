/**
 * 【浏览器 + 登录态】
 *
 * 这个文件有两重身份：
 *   1. 作为"工具模块"：对外提供启动 Chrome、新建上下文等公共方法（run.ts 也会 import），
 *      避免登录脚本和刷课脚本各写一份浏览器配置；
 *   2. 作为"启动入口"：被直接运行时（npm run login），打开有头 Chrome 让你手动登录，
 *      然后把登录态保存到 data/auth.json。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { AUTH_FILE, DATA_DIR, PROFILE_DIR, ROOT, ensureEnvLoaded, loadConfig } from './config.ts';
import { logger } from './logger.ts';

export { AUTH_FILE, DATA_DIR, PROFILE_DIR, ROOT };

ensureEnvLoaded();

/** 是否无头模式（true = 不显示浏览器窗口，纯后台跑） */
export const isHeadless = () => (process.env.HEADLESS?.trim().toLowerCase() || 'false') === 'true';

/**
 * 视口尺寸锁死 1280x800，且 1 个 CSS 像素 = 1 个截图像素。
 * 截图和 page.mouse.click(x, y) 用的是同一套坐标系，尺寸固定才能保证"模型看到哪就能点到哪"。
 */
export const VIEWPORT = { width: 1280, height: 800 } as const;

// ───────────── 浏览器 ─────────────

const CHROME_ARGS = [
  '--autoplay-policy=no-user-gesture-required', // 不需要用户点击就允许自动播放
  '--disable-background-timer-throttling',      // 窗口在后台时，网页定时器不被降频
  '--disable-renderer-backgrounding',           // 窗口在后台时，渲染进程不被降低优先级
  '--mute-audio',                               // 静音
  '--window-size=1280,900',                     // 窗口比 1280x800 的视口略高，有头模式下正好能看到整个页面
];

/**
 * 启动系统里安装的官方 Chrome。
 * 注意不能用 Playwright 自带的 Chromium：它是开源版，没有 H.264 解码器，课程视频会黑屏。
 *
 * @param headless       是否无头（不显示窗口）
 * @param executablePath 可选的 Chrome 可执行文件路径
 */
export async function launchChrome(
  headless = isHeadless(),
  executablePath = process.env.CHROME_EXECUTABLE_PATH?.trim() || '',
): Promise<Browser> {
  try {
    return await chromium.launch({
      headless,
      // 二选一：.env 里指定了 chrome.exe 路径就用它；否则用 channel 让 Playwright 自动去找官方 Chrome
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      args: CHROME_ARGS,
    });
  } catch (err) {
    throw new Error(
      `启动 Chrome 失败：${(err as Error).message}\n` +
        '请确认电脑上安装了官方 Google Chrome；如果它装在非默认位置，请在 .env 里填写 CHROME_EXECUTABLE_PATH。',
    );
  }
}

/**
 * 以“非隐身持久化配置目录”启动官方 Chrome（data/chrome-profile）。
 * 相比 browser.newContext() 的隐身模式，非隐身模式不会默认拦截第三方 Cookie，
 * 能避免 bdyxt.com.cn / webtrn.cn 等跨域单点登录（SSO）陷入来回跳转死循环。
 */
export async function launchPersistentContext(
  options: {
    headless?: boolean;
    executablePath?: string;
    injectAntiSwitch?: boolean;
    /** 是否从 data/auth.json 恢复会话级 Cookie（如 JSESSIONID），避免浏览器重启后会话 Cookie 丢失 */
    withAuth?: boolean;
  } = {},
): Promise<BrowserContext> {
  const {
    headless = isHeadless(),
    executablePath = process.env.CHROME_EXECUTABLE_PATH?.trim() || '',
    injectAntiSwitch = true,
    withAuth = false,
  } = options;
  mkdirSync(PROFILE_DIR, { recursive: true });
  try {
    const context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless,
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      args: CHROME_ARGS,
    });
    if (withAuth && existsSync(AUTH_FILE)) {
      try {
        const raw = JSON.parse(readFileSync(AUTH_FILE, 'utf8')) as {
          cookies?: Parameters<BrowserContext['addCookies']>[0];
        };
        if (Array.isArray(raw.cookies) && raw.cookies.length > 0) {
          await context.addCookies(raw.cookies);
          logger.debug('auth_cookies_restored', `已从 auth.json 恢复 ${raw.cookies.length} 条 Cookie`, {
            count: raw.cookies.length,
          });
        }
      } catch (err) {
        logger.warn('auth_cookies_restore_failed', `恢复 auth.json Cookie 失败：${(err as Error).message}`);
      }
    }
    if (injectAntiSwitch) {
      await context.addInitScript({ content: ANTI_SWITCH_SCRIPT });
    }
    return context;
  } catch (err) {
    throw new Error(
      `启动 Chrome 失败：${(err as Error).message}\n` +
        '请确认电脑上安装了官方 Google Chrome（且没有另一个 auto-study 进程正在占用浏览器）；如装在非默认位置，请在 .env 里填写 CHROME_EXECUTABLE_PATH。',
    );
  }
}

/**
 * 注入到每个页面（包括 iframe）最开头的"防切屏"脚本。
 * 很多学习平台一发现你切走窗口（页面不可见 / 失去焦点 / 鼠标移出）就会暂停视频，
 * 这个脚本让网页"以为"自己一直在最前面。
 *
 * 注意：这段必须写成"字符串"，不能写成 TS 函数再交给 addInitScript。
 * 原因：Playwright 是把函数转成字符串送进浏览器执行的，而 tsx 转译时会往函数里塞一个
 * 只存在于 Node 侧的辅助函数 __name(...)；浏览器里没有它，脚本第一行就会抛 ReferenceError，整段失效。
 */
const ANTI_SWITCH_SCRIPT = `
  // 兼容垫片：同理，tsx 可能把 page.evaluate 的回调也塞进 __name(...) 调用。
  // 这里补一个"什么都不做"的实现，避免回调在浏览器里报 ReferenceError。
  if (typeof window.__name !== 'function') window.__name = (fn) => fn;

  (() => {
    const blockedEvents = ['visibilitychange', 'blur', 'mouseleave'];

    // 1) 伪造"始终可见、始终有焦点"
    Object.defineProperty(Document.prototype, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(Document.prototype, 'visibilityState', { get: () => 'visible', configurable: true });
    document.hasFocus = () => true;

    // 2) 网页用 addEventListener 监听这些事件时，直接丢弃、不注册
    const nativeAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (blockedEvents.includes(type)) return;
      nativeAdd.call(this, type, listener, options);
    };

    // 3) 兜底：在捕获阶段的最外层把事件直接掐断。对 window.onblur = ... 这种属性写法也有效
    for (const type of blockedEvents) {
      nativeAdd.call(window, type, (event) => event.stopImmediatePropagation(), true);
    }
  })();
`;

/**
 * 新建一个 BrowserContext（可以理解成"一个独立的隐身窗口会话"，不同 context 之间 Cookie 互不干扰）。
 *
 * @param withAuth 是否带上 data/auth.json 里的登录态
 */
export async function createContext(
  browser: Browser,
  withAuth: boolean,
  options: { injectAntiSwitch?: boolean } = {},
): Promise<BrowserContext> {
  const { injectAntiSwitch = true } = options;
  const context = await browser.newContext({
    viewport: VIEWPORT,        // 视口锁死 1280x800
    deviceScaleFactor: 1,      // 1 个 CSS 像素 = 1 个截图像素，模型给的坐标才能直接点
    ...(withAuth ? { storageState: AUTH_FILE } : {}),
  });
  if (injectAntiSwitch) {
    await context.addInitScript({ content: ANTI_SWITCH_SCRIPT });
  }
  return context;
}

// ───────────── 登录流程 ─────────────

/**
 * 登录采态：打开登录页 → 你手动登录 → 保存登录态到 data/auth.json。
 * 结束方式二选一：回终端按【回车】，或者直接关掉 Chrome 窗口。
 */
async function saveLoginState(): Promise<void> {
  const config = loadConfig({ requireApiKey: false });
  logger.configure({ level: config.logLevel, format: config.logFormat, filePath: config.logFile });

  mkdirSync(DATA_DIR, { recursive: true });
  // 登录采态使用非隐身持久化配置且不注入防切屏脚本，避免第三方 Cookie 被拦截导致 SSO 跳转循环
  const context = await launchPersistentContext({
    headless: false,
    executablePath: config.chromeExecutablePath,
    injectAntiSwitch: false,
  });
  let isClosed = false;
  const closed = new Promise<void>(resolve =>
    context.once('close', () => {
      isClosed = true;
      resolve();
    }),
  );

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    let lastNavUrl = '';
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const current = frame.url();
      if (current && current !== lastNavUrl) {
        lastNavUrl = current;
        // 去掉查询参数，避免单点登录跳转 URL 里的 ticket / passwd 写入日志
        const safeUrl = current.split('?')[0];
        logger.debug('login_nav', `页面跳转到：${safeUrl}`, { url: safeUrl });
      }
    });

    await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // 注意：绝对不能在用户登录期间用 setInterval 轮询 context.storageState()！
    // 原因：页面里嵌有跨域客服 iframe（如 livechat.webtrn.cn），Playwright 的 storageState()
    // 为了读取跨域 origin 的 localStorage，每次都会新建一个临时标签页跳转过去再关掉（visitOrigins），
    // 在有头模式下会导致浏览器每 3 秒闪出一个新标签页来回跳，根本没法输入账号密码。
    // 现在使用 launchPersistentContext，登录态已由 Chrome 实时自动落盘到 data/chrome-profile。

    logger.info('login_start', '请在打开的 Chrome 窗口里完成登录（账号 / 密码 / 验证码）。', {
      loginUrl: config.loginUrl,
    });
    const rl = process.stdin.isTTY
      ? readline.createInterface({ input: process.stdin, output: process.stdout })
      : null;
    if (rl) {
      rl.on('SIGINT', () => process.exit(130)); // Ctrl+C = 放弃登录
      await Promise.race([
        closed,
        new Promise<void>(resolve =>
          rl.question('登录成功、看到首页或课程页面后，回到这里按【回车】保存登录态… ', () => resolve()),
        ),
      ]);
      rl.close();
    } else {
      logger.info('login_no_tty', '当前终端接收不到键盘输入：登录完成后，直接关闭 Chrome 窗口即可。');
      await closed;
    }

    if (!isClosed) {
      await context.storageState({ path: AUTH_FILE }).catch(() => {});
      logger.info('login_saved', `登录态已保存：${PROFILE_DIR}`);
      await context.close();
    } else {
      // 用户直接关闭了窗口：登录态已由 Chrome 自动写入 PROFILE_DIR，补写标记文件供启动前检查
      if (!existsSync(AUTH_FILE)) {
        writeFileSync(AUTH_FILE, JSON.stringify({ cookies: [], origins: [] }, null, 2), 'utf8');
      }
      logger.info('login_saved_on_close', `浏览器已关闭，登录态已自动保存在：${PROFILE_DIR}`);
    }
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

// 只有"直接运行本文件"（npm run login）时才执行登录流程；被 run.ts import 时不会执行。
// 类比：只有 Spring Boot 的启动类才调用 SpringApplication.run()。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  saveLoginState().catch(err => {
    console.error(`\n[错误] ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
