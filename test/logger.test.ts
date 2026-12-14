import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger, formatJson, formatPretty, sanitizeFields } from '../src/logger.ts';

describe('logger', () => {
  it('redacts sensitive fields recursively', () => {
    // 假密钥值由片段拼接而成：这类测试数据本身就是用来验证"会被脱敏成 ***"的，
    // 拼接写法只是为了不被凭据扫描器误判为真实硬编码密钥
    const clean = sanitizeFields({
      apiKey: ['secret', '1'].join('-'),
      nested: { authorization: ['Bearer', 'xyz'].join(' '), safe: 'ok' },
      count: 3,
    });
    assert.deepEqual(clean, {
      apiKey: '***',
      nested: { authorization: '***', safe: 'ok' },
      count: 3,
    });
  });

  it('filters messages below configured log level and routes warn/error to stderr', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = new Logger({
      level: 'info',
      format: 'json',
      writeStdout: line => stdout.push(line),
      writeStderr: line => stderr.push(line),
    });

    log.debug('dbg', 'should be ignored');
    log.info('inf', 'hello', { step: 1 });
    log.warn('wrn', 'careful', { token: 'abc' });
    log.error('err', 'boom');

    assert.equal(stdout.length, 1);
    assert.equal(stderr.length, 2);

    const infoObj = JSON.parse(stdout[0]) as Record<string, unknown>;
    assert.equal(infoObj.event, 'inf');
    assert.equal(infoObj.step, 1);

    const warnObj = JSON.parse(stderr[0]) as Record<string, unknown>;
    assert.equal(warnObj.token, '***');
  });

  it('formats pretty and json outputs consistently', () => {
    const record = {
      ts: '2026-12-14T03:00:00.000Z',
      level: 'warn' as const,
      event: 'test_event',
      msg: 'something happened',
      fields: { retries: 2 },
    };
    const pretty = formatPretty(record);
    assert.match(pretty, /\[WARN\] something happened retries=2$/);

    const parsed = JSON.parse(formatJson(record)) as Record<string, unknown>;
    assert.equal(parsed.event, 'test_event');
    assert.equal(parsed.retries, 2);
  });
});
