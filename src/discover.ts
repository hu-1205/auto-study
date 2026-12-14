/**
 * 【未完成课程自动发现模块】
 *
 * 自动走完 "学习中心 → 我的课程 → 未完成" 流程（含分页），
 * 提取所有未完成课程的详情页 URL，免去手工复制网址到 courses.txt。
 *
 * 也可以单独运行预览待看课程清单：npm run discover
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { BrowserContext, Locator, Page } from 'playwright';
import { AUTH_FILE, DONE_FILE, LoginExpiredError, isCourseSkipped, loadConfig } from './config.ts';
import { logger } from './logger.ts';
import { launchPersistentContext } from './login.ts';

const MAX_PAGES = 50; // 最多翻 50 页，防止异常分页死循环

export interface DiscoveredCourse {
  title: string;
  url: string;
}

// ───────────── 纯函数工具（便于单元测试） ─────────────

/** 把相对或绝对 href 规范化为 http(s) URL；非法链接或 javascript:/# 返回 null */
export function normalizeCourseUrl(href: string | null | undefined, baseUrl: string): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.toLowerCase().startsWith('javascript:')) {
    return null;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/** 按 URL 去重并保留原有顺序与首个非空标题 */
export function dedupeCourses(courses: DiscoveredCourse[]): DiscoveredCourse[] {
  const seen = new Map<string, DiscoveredCourse>();
  for (const course of courses) {
    const existing = seen.get(course.url);
    if (!existing) {
      seen.set(course.url, { title: course.title.trim(), url: course.url });
    } else if (!existing.title && course.title.trim()) {
      existing.title = course.title.trim();
    }
  }
  return Array.from(seen.values());
}

/** 格式化待自测清单的一行记录 */
export function formatPendingQuizLine(course: DiscoveredCourse): string {
  const label = course.title.trim() || '未命名课程';
  return `${label} | ${course.url}`;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// ───────────── 页面交互辅助 ─────────────

/** 检查页面是否处于未登录/会话超时状态 */
async function isLoginRequired(page: Page): Promise<boolean> {
  if (/\/error\/timeout/i.test(page.url())) return true;

  const myCoursesVisible = await page
    .getByText('我的课程', { exact: true })
    .first()
    .isVisible()
    .catch(() => false);
  if (myCoursesVisible) return false;

  const passwordVisible = await page
    .locator('input[type="password"]')
    .first()
    .isVisible()
    .catch(() => false);
  return passwordVisible;
}

/** 点击首个可见的匹配元素，成功返回 true */
async function clickFirstVisible(locator: Locator, timeout = 3_000): Promise<boolean> {
  const count = await locator.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const item = locator.nth(i);
    const visible = await item.isVisible().catch(() => false);
    if (visible) {
      await item.click({ timeout });
      return true;
    }
  }
  return false;
}

/** 尝试在课程详情页用 DOM 精准点击“继续学习 / 开始学习 / 进入学习”（0 Token） */
export async function tryClickContinueLearning(page: Page): Promise<boolean> {
  const selectors = [
    page.locator('button, a, [role="button"], span, div').filter({ hasText: /^(继续学习|开始学习|进入学习)$/ }),
  ];
  for (const locator of selectors) {
    const count = await locator.count().catch(() => 0);
    // 从最内层、最精确的元素开始尝试，避免点到外层大容器
    for (let i = count - 1; i >= 0; i--) {
      const item = locator.nth(i);
      const visible = await item.isVisible().catch(() => false);
      if (!visible) continue;
      const box = await item.boundingBox().catch(() => null);
      if (!box || box.width > 360 || box.height > 120) continue;
      await item.click({ timeout: 5_000 }).catch(() => {});
      logger.info('dom_click_continue', '已通过页面按钮自动点击“继续学习”');
      return true;
    }
  }
  return false;
}

/** 检测并关闭页面上的提示弹窗（例如“本课程无效，您无法学习！”），返回弹窗提示文案 */
async function dismissModalIfPresent(page: Page): Promise<string | null> {
  // 常见弹窗关闭/确认按钮：LayerUI / ElementUI / 通用“确定”按钮
  const confirmLocators: Locator[] = [
    page.locator('.layui-layer .layui-layer-btn0').first(),
    page.locator('.layui-layer .layui-layer-close').first(),
    page.locator('.el-message-box__btns button').first(),
    page.locator('.ant-modal-confirm-btns button').first(),
    page.getByText('确定', { exact: true }).first(),
  ];

  for (const btn of confirmLocators) {
    const visible = await btn.isVisible().catch(() => false);
    if (!visible) continue;

    // 尽量提取弹窗正文，方便打日志说明为什么跳过该课程
    const modalText = await page
      .evaluate(() => {
        const box = document.querySelector(
          '.layui-layer-content, .el-message-box__message, .ant-modal-confirm-content, [role="dialog"]',
        );
        return (box?.textContent || '').replace(/\s+/g, ' ').trim();
      })
      .catch(() => '');

    await btn.click({ timeout: 3_000 }).catch(() => {});
    await sleep(400);
    return modalText || '弹出提示框';
  }
  return null;
}

/** 从当前“我的课程 → 未完成”页面提取本页所有未完成课程卡片的标题与 URL */
async function extractCurrentPageCourses(
  context: BrowserContext,
  page: Page,
): Promise<{ courses: DiscoveredCourse[]; pageSignature: string }> {
  const baseUrl = page.url();

  // 先在浏览器侧一次性扫描所有“查看详情 / 继续学习”按钮，提取静态 href、标题以及是否标记“已完成”
  const cards = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('a, button, span, div')).filter(el => {
      const text = (el.textContent || '').trim();
      if (text !== '查看详情' && text !== '继续学习' && text !== '进入学习') return false;
      // 只取叶子/按钮级节点，避免把外层容器也算进来
      if (el.children.length > 1) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 20 && rect.height > 15;
    });

    const results: { index: number; href: string; title: string; completed: boolean }[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const btn = candidates[i];
      // 向上找合理的课程卡片容器（宽高在卡片范围内）
      let card: HTMLElement | null = btn.parentElement;
      for (let depth = 0; depth < 6 && card; depth++) {
        const r = card.getBoundingClientRect();
        if (r.width >= 180 && r.width <= 600 && r.height >= 120 && r.height <= 500) {
          break;
        }
        card = card.parentElement;
      }

      const cardText = (card?.innerText || '').trim();
      const completed = /已完成/.test(cardText);

      // 优先从 <a> 上取 href
      const anchor = (btn.closest('a') || card?.querySelector('a[href]')) as HTMLAnchorElement | null;
      const href = anchor?.getAttribute('href') || '';

      // 从卡片文本里挑最像课程标题的一行
      const lines = cardText
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(
          s =>
            s.length >= 2 &&
            !/^(查看详情|继续学习|进入学习|上次学习此课程|已完成|未完成|\d+年|\d+学时|.*学分|考核分数.*)$/.test(s),
        );
      const title = lines[0] || '';

      // 给按钮打临时标记，万一没有 href 时方便按顺序点击探测 URL
      btn.setAttribute('data-auto-study-card', String(i));
      results.push({ index: i, href, title, completed });
    }
    return results;
  });

  const pageSignature = cards.map(c => `${c.title}|${c.href}`).join('||');
  const courses: DiscoveredCourse[] = [];

  for (const card of cards) {
    if (card.completed) continue; // 双重保险：即使页面未过滤干净，也跳过“已完成”卡片

    const staticUrl = normalizeCourseUrl(card.href, baseUrl);
    if (staticUrl) {
      courses.push({ title: card.title, url: staticUrl });
      continue;
    }

    // 防止上一张卡片残留弹窗遮挡
    await dismissModalIfPresent(page);

    // SPA 按钮没有 href：点击一次捕获新开标签页或路由跳转后的 URL，再恢复列表页
    const btn = page.locator(`[data-auto-study-card="${card.index}"]`).first();
    if (!(await btn.isVisible().catch(() => false))) continue;

    const beforeUrl = page.url();
    const popupPromise = context.waitForEvent('page', { timeout: 2_500 }).catch(() => null);
    await btn.click({ timeout: 3_000 }).catch(() => {});
    const popup = await popupPromise;

    if (popup) {
      await popup.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
      const resolved = normalizeCourseUrl(popup.url(), beforeUrl);
      if (resolved) courses.push({ title: card.title, url: resolved });
      await popup.close().catch(() => {});
      await page.bringToFront().catch(() => {});
    } else {
      await sleep(600);
      // 检查是否弹出了“本课程无效，您无法学习！”之类的提示框
      const modalMsg = await dismissModalIfPresent(page);
      if (modalMsg) {
        logger.warn('discover_skip_invalid', `跳过无法学习的课程：${card.title || '未命名'}（${modalMsg}）`, {
          title: card.title,
          reason: modalMsg,
        });
        continue;
      }

      const afterUrl = page.url();
      if (afterUrl !== beforeUrl && !afterUrl.endsWith('#')) {
        const resolved = normalizeCourseUrl(afterUrl, beforeUrl);
        if (resolved) courses.push({ title: card.title, url: resolved });
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        await sleep(1_000);
      }
    }
  }

  return { courses, pageSignature };
}

/** 查找并点击分页组件的“下一页”按钮；没有下一页则返回 false */
async function clickNextPage(page: Page): Promise<boolean> {
  const nextSelectors = [
    'button.btn-next:not([disabled])',
    '.el-pagination .btn-next:not([disabled])',
    '.ant-pagination-next:not(.ant-pagination-disabled) button',
    '.ant-pagination-next:not(.ant-pagination-disabled)',
    'a:has-text("下一页"):not(.disabled)',
    'button:has-text("下一页"):not([disabled])',
    'li.next:not(.disabled) a',
  ];

  for (const selector of nextSelectors) {
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    const disabled = await loc
      .evaluate(el => {
        const htmlEl = el as HTMLElement & { disabled?: boolean };
        return (
          Boolean(htmlEl.disabled) ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('disabled') ||
          el.classList.contains('is-disabled')
        );
      })
      .catch(() => true);
    if (disabled) continue;

    await loc.click({ timeout: 5_000 }).catch(() => {});
    await sleep(1_500);
    return true;
  }
  return false;
}

// ───────────── 主发现入口 ─────────────

/**
 * 自动访问学习中心 → 我的课程 → 未完成，翻页收集所有未完成课程的详情页 URL。
 */
export async function discoverUnfinishedCourses(
  context: BrowserContext,
  centerUrl: string,
): Promise<DiscoveredCourse[]> {
  const page = await context.newPage();
  try {
    logger.info('discover_start', '开始自动扫描“我的课程 → 未完成”列表…', { centerUrl });
    await page.goto(centerUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    await sleep(1_500);

    // 1. 如果在首页，尝试点进“学习中心”
    const hasMyCourses = await page
      .getByText('我的课程', { exact: true })
      .first()
      .isVisible()
      .catch(() => false);
    if (!hasMyCourses) {
      if (await isLoginRequired(page)) {
        throw new LoginExpiredError('自动发现课程时检测到未登录，请先执行 npm run login 重新登录。');
      }
      const clickedCenter = await clickFirstVisible(page.getByText('学习中心', { exact: true }));
      if (clickedCenter) {
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        await sleep(1_500);
      }
    }

    if (await isLoginRequired(page)) {
      throw new LoginExpiredError('自动发现课程时检测到登录态已失效，请先执行 npm run login 重新登录。');
    }

    // 2. 点击左侧“我的课程”
    const clickedMyCourses = await clickFirstVisible(page.getByText('我的课程', { exact: true }));
    if (!clickedMyCourses) {
      throw new Error(
        `在页面 ${page.url()} 上找不到“我的课程”入口；如学习中心网址与首页不同，请在 .env 中配置 CENTER_URL。`,
      );
    }
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    await sleep(1_500);

    // 3. 点击顶部“未完成”筛选标签
    const clickedUnfinished = await clickFirstVisible(page.getByText('未完成', { exact: true }));
    if (clickedUnfinished) {
      logger.info('discover_filter_unfinished', '已切换到“未完成”课程筛选标签');
      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
      await sleep(1_500);
    } else {
      logger.warn('discover_no_filter_tab', '未找到“未完成”筛选标签，将扫描当前列表并自动过滤掉“已完成”课程');
    }

    // 4. 逐页提取未完成课程
    const collected: DiscoveredCourse[] = [];
    let lastPageSignature = '';
    for (let pageIndex = 1; pageIndex <= MAX_PAGES; pageIndex++) {
      const { courses, pageSignature } = await extractCurrentPageCourses(context, page);
      if (pageSignature && pageSignature === lastPageSignature) {
        break; // 翻页后内容没变化，说明已经到达最后一页
      }
      lastPageSignature = pageSignature;
      collected.push(...courses);
      logger.info('discover_page', `第 ${pageIndex} 页扫描到 ${courses.length} 门未完成课程`, {
        pageIndex,
        foundOnPage: courses.length,
      });

      const hasNext = await clickNextPage(page);
      if (!hasNext) break;
    }

    const deduped = dedupeCourses(collected);
    logger.info('discover_done', `自动扫描完成，共发现 ${deduped.length} 门未完成课程`, {
      total: deduped.length,
    });
    return deduped;
  } finally {
    await page.close().catch(() => {});
  }
}

// ───────────── 独立运行入口（npm run discover） ─────────────

async function runDiscoverCli(): Promise<void> {
  const config = loadConfig({ requireApiKey: false });
  logger.configure({ level: config.logLevel, format: config.logFormat, filePath: config.logFile });

  if (!existsSync(AUTH_FILE)) {
    throw new Error(`找不到登录态文件 ${AUTH_FILE}，请先执行 npm run login 登录一次。`);
  }

  const doneContent = await readFile(DONE_FILE, 'utf8').catch(() => '');
  const doneSet = new Set(
    doneContent
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(s => s && !s.startsWith('#')),
  );

  const context = await launchPersistentContext({
    headless: config.headless,
    executablePath: config.chromeExecutablePath,
    injectAntiSwitch: false,
    withAuth: true,
  });
  try {
    const discovered = await discoverUnfinishedCourses(context, config.centerUrl);
    // 预览清单同样应用 SKIP_COURSES 过滤，并单独列出被跳过的课程，与 npm start 行为一致
    const skipped = discovered.filter(c => isCourseSkipped(c, config.skipCourses));
    const pending = discovered.filter(c => !doneSet.has(c.url) && !isCourseSkipped(c, config.skipCourses));
    if (skipped.length > 0) {
      console.log(`以下 ${skipped.length} 门课程命中 SKIP_COURSES，已跳过：`);
      for (const course of skipped) {
        console.log(`  - ${course.title || course.url}`);
      }
    }
    console.log(`\n共发现 ${discovered.length} 门未完成课程（其中 ${pending.length} 门待处理）：`);
    for (const [i, course] of pending.entries()) {
      console.log(`  ${i + 1}. ${formatPendingQuizLine(course)}`);
    }
  } finally {
    await context.close().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runDiscoverCli().catch(err => {
    logger.error('discover_fatal', (err as Error).message);
    process.exitCode = 1;
  });
}
