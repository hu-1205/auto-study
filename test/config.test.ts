import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ConfigError,
  DEFAULT_LOGIN_URL,
  DEFAULT_LOG_FILE,
  DEFAULT_VLM_MODEL,
  isCourseSkipped,
  loadConfig,
} from '../src/config.ts';

// 占位用的假 Key：由片段拼接而成，避免被凭据扫描器误判为真实硬编码密钥
const FAKE_API_KEY = ['test', 'key', '123'].join('-');

describe('loadConfig', () => {
  it('returns sensible defaults when optional env vars are omitted', () => {
    const cfg = loadConfig({ requireApiKey: false, envSource: {} });
    assert.equal(cfg.zhipuApiKey, '');
    assert.equal(cfg.vlmModel, DEFAULT_VLM_MODEL);
    assert.equal(cfg.headless, false);
    assert.equal(cfg.chromeExecutablePath, '');
    assert.equal(cfg.loginUrl, DEFAULT_LOGIN_URL);
    assert.equal(cfg.centerUrl, DEFAULT_LOGIN_URL);
    assert.equal(cfg.autoDiscover, false);
    assert.equal(cfg.examAutoSubmit, true);
    assert.equal(cfg.examPassScore, 60);
    assert.equal(cfg.examMaxAttempts, 2);
    assert.deepEqual(cfg.skipCourses, []);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.logFormat, 'pretty');
    assert.equal(cfg.logFile, DEFAULT_LOG_FILE);
  });

  it('throws ConfigError when ZHIPU_API_KEY is required but missing', () => {
    assert.throws(
      () => loadConfig({ requireApiKey: true, envSource: {} }),
      (err: unknown) => err instanceof ConfigError && err.message.includes('ZHIPU_API_KEY'),
    );
  });

  it('parses valid custom configuration values', () => {
    const cfg = loadConfig({
      requireApiKey: true,
      checkChromePath: false,
      envSource: {
        ZHIPU_API_KEY: `  ${FAKE_API_KEY}  `,
        VLM_MODEL: 'glm-4.6v',
        HEADLESS: 'true',
        CHROME_EXECUTABLE_PATH: 'C:\\Chrome\\chrome.exe',
        LOGIN_URL: 'https://example.com/login',
        CENTER_URL: 'https://example.com/center',
        AUTO_DISCOVER: 'true',
        SKIP_COURSES: ' 医疗大模型，核医学；肿瘤放射 ,  ',
        EXAM_AUTO_SUBMIT: 'false',
        EXAM_PASS_SCORE: '  70  ',
        EXAM_MAX_ATTEMPTS: '3',
        LOG_LEVEL: 'debug',
        LOG_FORMAT: 'json',
        LOG_FILE: 'false',
      },
    });
    assert.equal(cfg.zhipuApiKey, 'test-key-123');
    assert.equal(cfg.vlmModel, 'glm-4.6v');
    assert.equal(cfg.headless, true);
    assert.equal(cfg.chromeExecutablePath, 'C:\\Chrome\\chrome.exe');
    assert.equal(cfg.loginUrl, 'https://example.com/login');
    assert.equal(cfg.centerUrl, 'https://example.com/center');
    assert.equal(cfg.autoDiscover, true);
    assert.deepEqual(cfg.skipCourses, ['医疗大模型', '核医学', '肿瘤放射']);
    assert.equal(cfg.examAutoSubmit, false);
    assert.equal(cfg.examPassScore, 70);
    assert.equal(cfg.examMaxAttempts, 3);
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.logFormat, 'json');
    assert.equal(cfg.logFile, '');
  });

  it('aggregates multiple validation errors in a single ConfigError', () => {
    assert.throws(
      () =>
        loadConfig({
          requireApiKey: true,
          envSource: {
            HEADLESS: 'yes',
            LOGIN_URL: 'ftp://invalid.example.com',
            LOG_LEVEL: 'verbose',
            LOG_FORMAT: 'xml',
          },
        }),
      (err: unknown) =>
        err instanceof ConfigError &&
        err.message.includes('ZHIPU_API_KEY') &&
        err.message.includes('HEADLESS') &&
        err.message.includes('LOGIN_URL') &&
        err.message.includes('LOG_LEVEL') &&
        err.message.includes('LOG_FORMAT'),
    );
  });

  it('validates non-existent CHROME_EXECUTABLE_PATH when checkChromePath is true', () => {
    assert.throws(
      () =>
        loadConfig({
          requireApiKey: false,
          checkChromePath: true,
          envSource: {
            CHROME_EXECUTABLE_PATH: 'Z:\\definitely-does-not-exist\\chrome.exe',
          },
        }),
      (err: unknown) => err instanceof ConfigError && err.message.includes('CHROME_EXECUTABLE_PATH'),
    );
  });

  it('rejects invalid exam settings', () => {
    assert.throws(
      () => loadConfig({ requireApiKey: false, envSource: { EXAM_AUTO_SUBMIT: 'maybe' } }),
      (err: unknown) => err instanceof ConfigError && err.message.includes('EXAM_AUTO_SUBMIT'),
    );
    assert.throws(
      () => loadConfig({ requireApiKey: false, envSource: { EXAM_PASS_SCORE: '120' } }),
      (err: unknown) => err instanceof ConfigError && err.message.includes('EXAM_PASS_SCORE'),
    );
    assert.throws(
      () => loadConfig({ requireApiKey: false, envSource: { EXAM_MAX_ATTEMPTS: '0' } }),
      (err: unknown) => err instanceof ConfigError && err.message.includes('EXAM_MAX_ATTEMPTS'),
    );
  });

  it('matches skip keywords against course title or url', () => {
    assert.equal(
      isCourseSkipped({ title: '医疗大模型精调与智能体构建（2024）', url: 'https://x.com/c/1' }, ['医疗大模型']),
      true,
    );
    // URL 命中也跳过（courses.txt 手工模式没有标题时靠它）
    assert.equal(isCourseSkipped({ title: '', url: 'https://bjmu-kfkc.webtrn.cn/learn/abc123' }, ['abc123']), true);
    // 大小写不敏感
    assert.equal(isCourseSkipped({ title: 'AI Course', url: 'https://x.com/1' }, ['ai course']), true);
    assert.equal(isCourseSkipped({ title: '老年健康照护', url: 'https://x.com/old' }, ['医疗大模型']), false);
    // 空清单 / 空关键词不跳过任何课程
    assert.equal(isCourseSkipped({ title: '任意课程', url: 'https://x.com/1' }, []), false);
    assert.equal(isCourseSkipped({ title: '任意课程', url: 'https://x.com/1' }, ['']), false);
  });
});
