import * as winston from 'winston';
import * as path from 'path';
import * as fs from 'fs';

const logDir = path.join(process.cwd(), 'logs');
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir);
}

// Strip ANSI escape codes for clean plain-text log files
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B\[[0-9;]*m/g;
const stripAnsiStr = (val: unknown): string =>
  typeof val === 'string' ? val.replace(ANSI_REGEX, '') : String(val ?? '');

const consoleFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.colorize(),
  winston.format.printf(({ timestamp, level, message, stack }) => {
    return `[${timestamp}] [${level}]: ${message}${stack ? `\n${stack}` : ''}`;
  })
);

const fileFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, stack }) => {
    const cleanMsg = stripAnsiStr(message);
    const cleanStack = stack ? `\n${stripAnsiStr(stack)}` : '';
    return `[${timestamp}] [${level.toUpperCase()}]: ${cleanMsg}${cleanStack}`;
  })
);

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  transports: [
    new winston.transports.Console({
      format: consoleFormat
    }),
    new winston.transports.File({ 
      filename: path.join(logDir, 'error.log'), 
      level: 'error',
      format: fileFormat,
      maxsize: 10 * 1024 * 1024, // 10MB
      maxFiles: 5,
      tailable: true
    }),
    new winston.transports.File({ 
      filename: path.join(logDir, 'combined.log'),
      format: fileFormat,
      maxsize: 20 * 1024 * 1024, // 20MB
      maxFiles: 5,
      tailable: true
    })
  ]
});

/**
 * Lightweight ANSI color helpers for terminal readability (automatically stripped in log files).
 */
export const logColor = {
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[90m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

/**
 * Format a post timestamp (e.g. "2026-12-18T14:16:37+08:00") into "2026-12-18 14:16:37".
 */
export function formatLogTime(isoTime?: string): string {
  if (!isoTime) return '';
  const match = isoTime.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : isoTime;
}

/**
 * Format a human-readable post identifier with timestamp + dimmed ID.
 */
export function formatPostLabel(isoTime?: string, postId?: string): string {
  const t = formatLogTime(isoTime);
  if (t && postId) {
    return `${logColor.cyan(t)} ${logColor.dim(`(${postId})`)}`;
  }
  if (t) return logColor.cyan(t);
  return postId ? logColor.dim(`(${postId})`) : '';
}
