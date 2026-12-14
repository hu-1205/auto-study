/**
 * 【浏览器 + 登录态】
 *
 * 这个文件有两重身份：
 *   1. 作为"工具模块"：对外提供启动 Chrome、新建上下文等公共方法（run.ts 也会 import），
 *      避免登录脚本和刷课脚本各写一份浏览器配置；
 *   2. 作为"启动入口"：被直接运行时（npm run login），打开有头 Chrome 让你手动登录，
 *      然后把登录态保存到 data/auth.json。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { chromium, type Browser, type BrowserContext } from 'playwright';

// ───────────── 路径与环境变量 ─────────────

/** 项目根目录：以"本文件所在位置"往上一层为基准，和终端当前在哪个目录无关 */
export const ROOT = fileURLToPath(new URL('../', import.meta.url));
/** 运行数据统一放这里（登录态、已刷完清单、排查截图） */
export const DATA_DIR = join(ROOT, 'data');
/** 登录态文件：保存 Cookie + localStorage，相当于一张"免登录票据" */
export const AUTH_FILE = join(DATA_DIR, 'auth.json');

// 把 .env 里的配置加载进 process.env（类比 Spring 启动时读 application.properties）
dotenv.config({ path: join(ROOT, '.env') });

/** 读环境变量；没配置或为空串时返回默认值 */
function env(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback;
}

/** 是否无头模式（true = 不显示浏览器窗口，纯后台跑） */
export const isHeadless = () => env('HEADLESS', 'false') === 'true';

/**
 * 视口尺寸锁死 1280x800，且 1 个 CSS 像素 = 1 个截图像素。
 * 截图和 page.mouse.click(x, y) 用的是同一套坐标系，尺寸固定才能保证"模型看到哪就能点到哪"。
 */
export const VIEWPORT = { width: 1280, height: 800 } as const;

// ───────────── 浏览器 ─────────────

/**
 * 启动系统里安装的官方 Chrome。
 * 注意不能用 Playwright 自带的 Chromium：它是开源版，没有 H.264 解码器，课程视频会黑屏。
 *
 * @param headless 是否无头（不显示窗口）
 */
export async function launchChrome(headless = isHeadless()): Promise<Browser> {
  const executablePath = env('CHROME_EXECUTABLE_PATH');
  try {
    return await chromium.launch({
      headless,
      // 二选一：.env 里指定了 chrome.exe 路径就用它；否则用 channel 让 Playwright 自动去找官方 Chrome
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      args: [
        '--autoplay-policy=no-user-gesture-required', // 不需要用户点击就允许自动播放
        '--disable-background-timer-throttling',      // 窗口在后台时，网页定时器不被降频
        '--disable-renderer-backgrounding',           // 窗口在后台时，渲染进程不被降低优先级
        '--mute-audio',                               // 静音
        '--window-size=1280,900',                     // 窗口比 1280x800 的视口略高，有头模式下正好能看到整个页面
      ],
    });
  } catch (err) {
    throw new Error(
      `启动 Chrome 失败：${(err as Error).message}\n` +
        '请确认电脑上安装了官方 Google Chrome；如果它装在非默认位置，请在 .env 里填写 CHROME_EXECUTABLE_PATH。',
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
export async function createContext(browser: Browser, withAuth: boolean): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: VIEWPORT,        // 视口锁死 1280x800
    deviceScaleFactor: 1,      // 1 个 CSS 像素 = 1 个截图像素，模型给的坐标才能直接点
    ...(withAuth ? { storageState: AUTH_FILE } : {}),
  });
  await context.addInitScript({ content: ANTI_SWITCH_SCRIPT });
  return context;
}

// ───────────── 登录流程 ─────────────

/**
 * 登录采态：打开登录页 → 你手动登录 → 保存登录态到 data/auth.json。
 * 结束方式二选一：回终端按【回车】，或者直接关掉 Chrome 窗口。
 */
async function saveLoginState(): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });
  const browser = await launchChrome(false); // 登录必须看得到窗口，强制有头
  try {
    const context = await createContext(browser, false);
    await context.newPage().then(page => page.goto(env('LOGIN_URL', 'https://bjmu-kfkc.webtrn.cn/')));

    // 每 3 秒自动保存一次登录态：即使你直接关掉浏览器窗口，登录态也已经落盘
    const save = () => context.storageState({ path: AUTH_FILE }).catch(() => {}); // 窗口已关闭时会报错，忽略即可
    const autoSave = setInterval(() => void save(), 3000);
    const closed = new Promise<void>(resolve => browser.once('disconnected', () => resolve()));

    console.log('\n请在打开的 Chrome 窗口里完成登录（账号 / 密码 / 验证码）。\n');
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
      console.log('当前终端接收不到键盘输入：登录完成后，直接关闭 Chrome 窗口即可。\n');
      await closed;
    }
    clearInterval(autoSave);

    if (browser.isConnected()) {
      await save();
      console.log(`\n登录态已保存：${AUTH_FILE}`);
      await browser.close();
    } else {
      console.log(`\n浏览器已关闭，登录态已自动保存：${AUTH_FILE}`);
    }
  } catch (err) {
    await browser.close().catch(() => {});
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
