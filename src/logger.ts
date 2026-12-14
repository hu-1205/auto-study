/**
 * 【结构化日志模块】
 *
 * 零外部依赖，同时支持：
 *   - 终端可读格式（pretty）与机器可解析格式（json）；
 *   - 可选落盘到 JSON Lines 文件（默认 data/run.jsonl），方便事后排查；
 *   - 自动脱敏敏感字段（apiKey / token / authorization / cookie 等）。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogFormat, LogLevel } from './config.ts';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN = /(api[-_]?key|token|secret|password|authorization|cookie)/i;

export interface LogRecord {
  ts: string;
  level: LogLevel;
  event: string;
  msg: string;
  fields?: Record<string, unknown>;
}

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  filePath?: string;
  /** 自定义输出函数（便于单元测试捕获） */
  writeStdout?: (line: string) => void;
  writeStderr?: (line: string) => void;
}

/** 递归脱敏敏感字段，防止密钥意外写入日志 */
export function sanitizeFields(
  fields?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      clean[key] = '***';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      clean[key] = sanitizeFields(value as Record<string, unknown>);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

/** 把结构化日志格式化为终端可读的单行文本 */
export function formatPretty(record: LogRecord): string {
  const time = new Date(record.ts).toLocaleTimeString('zh-CN', { hour12: false });
  const tag = record.level === 'info' ? '' : `[${record.level.toUpperCase()}] `;
  const extras =
    record.fields && Object.keys(record.fields).length > 0
      ? ` ${Object.entries(record.fields)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ')}`
      : '';
  return `[${time}] ${tag}${record.msg}${extras}`;
}

/** 把结构化日志格式化为单行 JSON */
export function formatJson(record: LogRecord): string {
  const payload: Record<string, unknown> = {
    ts: record.ts,
    level: record.level,
    event: record.event,
    msg: record.msg,
    ...(record.fields ?? {}),
  };
  return JSON.stringify(payload);
}

export class Logger {
  private level: LogLevel;
  private format: LogFormat;
  private filePath: string;
  private fileDirReady = false;
  private writeStdout: (line: string) => void;
  private writeStderr: (line: string) => void;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.format = options.format ?? 'pretty';
    this.filePath = options.filePath ?? '';
    this.writeStdout = options.writeStdout ?? (line => console.log(line));
    this.writeStderr = options.writeStderr ?? (line => console.error(line));
  }

  configure(options: Partial<Pick<LoggerOptions, 'level' | 'format' | 'filePath'>>): void {
    if (options.level) this.level = options.level;
    if (options.format) this.format = options.format;
    if (options.filePath !== undefined) {
      this.filePath = options.filePath;
      this.fileDirReady = false;
    }
  }

  debug(event: string, msg: string, fields?: Record<string, unknown>): void {
    this.emit('debug', event, msg, fields);
  }

  info(event: string, msg: string, fields?: Record<string, unknown>): void {
    this.emit('info', event, msg, fields);
  }

  warn(event: string, msg: string, fields?: Record<string, unknown>): void {
    this.emit('warn', event, msg, fields);
  }

  error(event: string, msg: string, fields?: Record<string, unknown>): void {
    this.emit('error', event, msg, fields);
  }

  private emit(level: LogLevel, event: string, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;

    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      event,
      msg,
      fields: sanitizeFields(fields),
    };

    const jsonLine = formatJson(record);
    const consoleLine = this.format === 'json' ? jsonLine : formatPretty(record);

    if (level === 'warn' || level === 'error') {
      this.writeStderr(consoleLine);
    } else {
      this.writeStdout(consoleLine);
    }

    if (this.filePath) {
      try {
        if (!this.fileDirReady) {
          mkdirSync(dirname(this.filePath), { recursive: true });
          this.fileDirReady = true;
        }
        appendFileSync(this.filePath, `${jsonLine}\n`, 'utf8');
      } catch {
        // 日志落盘失败不影响主流程
      }
    }
  }
}

/** 全局默认日志实例（启动时按 config 配置） */
export const logger = new Logger();
