import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { logger } from './logger';

const envFilePath = path.join(process.cwd(), '.env');

function formatEnvValueForWrite(rawValue: string): string {
  const clean = rawValue.replace(/[\r\n]/g, '');
  const trimmed = clean.trim();
  if (!trimmed) return '';
  if (clean !== trimmed || clean.includes('#') || clean.includes('"')) {
    return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return trimmed;
}

function writeFileAtomic(targetPath: string, data: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data, 'utf8');
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err: any) {
    if (err?.code === 'EPERM' || err?.code === 'EEXIST' || err?.code === 'EXDEV') {
      fs.copyFileSync(tmpPath, targetPath);
      fs.unlinkSync(tmpPath);
    } else {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }
}

/**
 * Read the current `.env` file as key-value pairs.
 */
export function readEnv(): Record<string, string> {
  if (!fs.existsSync(envFilePath)) {
    return {};
  }
  try {
    const content = fs.readFileSync(envFilePath, 'utf8').replace(/^\uFEFF/, '');
    const lines = content.split(/\r?\n/);
    const env: Record<string, string> = {};
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        let value = trimmed.slice(eqIdx + 1).trim();
        if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
          value = value.slice(1, -1).replace(/\\([\\"])/g, '$1');
        } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
          value = value.slice(1, -1);
        }
        if (key && env[key] === undefined) env[key] = value;
      }
    }
    return env;
  } catch (err) {
    logger.error('Failed to read .env file', err);
    return {};
  }
}

/**
 * Write/update a key-value pair in `.env` file and hot-reload it into process.env and in-memory config.
 */
export function writeEnv(key: string, value: string): void {
  try {
    // 防御 CRLF 注入：去除换行符，防止多行注入恶意环境变量
    const cleanKey = key.replace(/[\r\n]/g, '').trim();
    const rawNoNewline = value.replace(/[\r\n]/g, '');
    let cleanValue = rawNoNewline.trim();
    if (!cleanKey) return;

    // 若传入的是成对空引号（如 "" 或 ''），规范化为空字符串
    if ((cleanValue.startsWith('"') && cleanValue.endsWith('"')) || (cleanValue.startsWith("'") && cleanValue.endsWith("'"))) {
      if (cleanValue.length === 2) {
        cleanValue = '';
      }
    }
    const serializedValue = formatEnvValueForWrite(cleanValue === '' ? '' : rawNoNewline);

    let content = '';
    if (fs.existsSync(envFilePath)) {
      content = fs.readFileSync(envFilePath, 'utf8').replace(/^\uFEFF/, '');
    }
    
    const lines = content.split(/\r?\n/);
    const normKey = (k: string) => k.replace(/^WEIBO_/i, '').toUpperCase();
    const targetNorm = normKey(cleanKey);

    const isMatch = (lineKey: string) => {
      return normKey(lineKey) === targetNorm;
    };

    const activeIndices: { index: number; key: string }[] = [];
    const commentIndices: { index: number; key: string; isPlaceholder: boolean }[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.startsWith('#')) {
        const match = trimmed.match(/^#\s*([A-Za-z0-9_]+)\s*=(.*)$/);
        if (match && isMatch(match[1].trim())) {
          const commentKey = match[1].trim();
          const rawVal = match[2].trim();
          commentIndices.push({
            index: i,
            key: commentKey,
            // 区分注释占位符（如 "# POST_SCRIPT_COMMAND="）与缩进说明示例（如 "#   POST_SCRIPT_COMMAND=..."）
            isPlaceholder: rawVal === '' || !line.startsWith('#   ')
          });
        }
      } else {
        const parts = trimmed.split('=');
        if (parts.length >= 2 && isMatch(parts[0].trim())) {
          activeIndices.push({ index: i, key: parts[0].trim() });
        }
      }
    }

    const updatedLines = [...lines];

    if (activeIndices.length > 0) {
      // 场景 1：已存在生效配置项。更新首个活跃配置，并自动剔除后续的历史重复定义（自愈去重）
      const firstActive = activeIndices[0];
      updatedLines[firstActive.index] = `${firstActive.key}=${serializedValue}`;
      for (let j = activeIndices.length - 1; j >= 1; j--) {
        updatedLines.splice(activeIndices[j].index, 1);
      }
    } else if (commentIndices.length > 0) {
      // 场景 2：尚无生效配置项，但存在注释占位符。优先解注释真正的占位符行，绝不破坏文档中的示例注释
      const targetComment = commentIndices.find(c => c.isPlaceholder) || commentIndices[commentIndices.length - 1];
      updatedLines[targetComment.index] = `${targetComment.key}=${serializedValue}`;
    } else {
      // 场景 3：全新配置项。追加到文件末尾（若末尾已有空行则在空行前插入）
      if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1].trim() === '') {
        updatedLines.splice(updatedLines.length - 1, 0, `${cleanKey}=${serializedValue}`);
      } else {
        updatedLines.push(`${cleanKey}=${serializedValue}`);
      }
    }
    
    writeFileAtomic(envFilePath, updatedLines.join('\n'));
    
    // Also hot-reload into process.env and in-memory config
    process.env[cleanKey] = cleanValue;
    if (!cleanKey.startsWith('WEIBO_')) {
      process.env[`WEIBO_${cleanKey}`] = cleanValue; // keep legacy in-sync
    }
    updateConfigInMemory(cleanKey, cleanValue);

    const isSensitive = /token|chat_id|secret|password|uri|proxy|webhook/i.test(cleanKey);
    logger.info(`Updated .env variable ${cleanKey} to ${isSensitive ? '******' : cleanValue} and hot-reloaded.`);
  } catch (err) {
    logger.error(`Failed to write env variable ${key}`, err);
  }
}

/**
 * Dynamically updates the in-memory config object.
 */
function updateConfigInMemory(key: string, value: string): void {
  const normKey = key.replace(/^WEIBO_/i, '').toUpperCase();
  
  const parseArray = (val: string): string[] => {
    return val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  };
  
  const parseBool = (val: string, defaultVal: boolean): boolean => {
    const trimmed = val.trim();
    if (!trimmed) return defaultVal;
    const norm = trimmed.toLowerCase();
    return norm === 'true' || norm === '1';
  };
  
  const parseNum = (val: string, defaultVal: number): number => {
    const trimmed = val.trim();
    if (!trimmed) return defaultVal;
    const num = parseInt(trimmed, 10);
    return isNaN(num) ? defaultVal : num;
  };

  const parseDuration = (val: string, defaultMs: number): number => {
    if (!val) return defaultMs;
    const match = val.trim().match(/^(\d+(?:\.\d+)?)\s*(h|m|s|ms)?$/i);
    if (match) {
      const num = parseFloat(match[1]);
      if (num <= 0) return defaultMs;
      const unit = (match[2] || 'ms').toLowerCase();
      if (unit === 'h') return Math.floor(num * 3600 * 1000);
      if (unit === 'm') return Math.floor(num * 60 * 1000);
      if (unit === 's') return Math.floor(num * 1000);
      if (unit === 'ms') return Math.floor(num);
    }
    const parsed = parseInt(val, 10);
    return isNaN(parsed) || parsed <= 0 ? defaultMs : parsed;
  };
  
  const conf = config as any;
  
  switch (normKey) {
    case 'USER_ID_LIST': conf.USER_ID_LIST = value; break;
    case 'START_DATE': conf.START_DATE = value || null; break;
    case 'END_DATE': conf.END_DATE = value || null; break;
    case 'DATE_ORDER': conf.DATE_ORDER = value.trim().toLowerCase() === 'desc' ? 'desc' : 'asc'; break;
    case 'LOGIN_MODE': {
      const lm = value.trim().toUpperCase();
      conf.LOGIN_MODE = ['TERMINAL_QR', 'BOT_NOTIFY', 'LOCAL_SYNC'].includes(lm) ? lm : 'TERMINAL_QR';
      break;
    }
    case 'STATE_FILE': conf.STATE_FILE = value || path.join(process.cwd(), 'state.json'); break;
    case 'WEIBO_SESSION_REFRESH_ENABLED':
    case 'SESSION_REFRESH_ENABLED':
      conf.WEIBO_SESSION_REFRESH_ENABLED = parseBool(value, true);
      break;
    case 'WEIBO_SESSION_REFRESH_INTERVAL':
    case 'SESSION_REFRESH_INTERVAL':
      conf.WEIBO_SESSION_REFRESH_INTERVAL = parseDuration(value, 12 * 60 * 60 * 1000);
      break;
    case 'WEIBO_SAVESTATE':
    case 'SAVESTATE':
      conf.WEIBO_SAVESTATE = parseNum(value, 180) || 180;
      break;
    
    case 'TELEGRAM_BOT_TOKEN': conf.TELEGRAM_BOT_TOKEN = value || undefined; break;
    case 'TELEGRAM_CHAT_ID': conf.TELEGRAM_CHAT_ID = value || undefined; break;
    case 'TELEGRAM_API_BASE': conf.TELEGRAM_API_BASE = value || undefined; break;
    case 'HTTP_PROXY':
      conf.HTTP_PROXY = value || undefined;
      try {
        const { Agent, ProxyAgent, setGlobalDispatcher } = require('undici');
        if (conf.HTTP_PROXY) {
          const dispatcher = new ProxyAgent(conf.HTTP_PROXY);
          setGlobalDispatcher(dispatcher);
        } else {
          setGlobalDispatcher(new Agent());
        }
      } catch (err) {
        logger.error('Failed to update global fetch proxy dispatcher', err);
      }
      break;
    
    case 'DAEMON_MODE': conf.DAEMON_MODE = parseBool(value, false); break;
    case 'SCHEDULE_CRAWL_TIME': conf.SCHEDULE_CRAWL_TIME = value || null; break;
    
    case 'DINGTALK_WEBHOOK': conf.DINGTALK_WEBHOOK = value || undefined; break;
    case 'DINGTALK_SECRET': conf.DINGTALK_SECRET = value || undefined; break;
    case 'WECHAT_WORK_WEBHOOK': conf.WECHAT_WORK_WEBHOOK = value || undefined; break;
    case 'FEISHU_WEBHOOK': conf.FEISHU_WEBHOOK = value || undefined; break;
    case 'FEISHU_SECRET': conf.FEISHU_SECRET = value || undefined; break;
    case 'LARK_WEBHOOK': conf.LARK_WEBHOOK = value || undefined; break;
    case 'LARK_SECRET': conf.LARK_SECRET = value || undefined; break;
    
    case 'ONLY_ORIGINAL': conf.ONLY_ORIGINAL = parseBool(value, false); break;
    case 'SCRAPE_COMMENTS': conf.SCRAPE_COMMENTS = parseBool(value, false); break;
    case 'MAX_COMMENTS_PER_POST': conf.MAX_COMMENTS_PER_POST = parseNum(value, 50); break;
    case 'COMMENT_FLOW': conf.COMMENT_FLOW = parseNum(value, 0); break;
    case 'MAX_SUB_COMMENTS_PER_COMMENT': conf.MAX_SUB_COMMENTS_PER_COMMENT = parseNum(value, 50); break;
    case 'COMMENT_CHUNKING_THRESHOLD': conf.COMMENT_CHUNKING_THRESHOLD = parseNum(value, 200); break;
    case 'AUTO_UPDATE_COMMENTS': conf.AUTO_UPDATE_COMMENTS = parseBool(value, false); break;
    case 'COMMENT_UPDATE_SCHEDULE_MODE':
      conf.COMMENT_UPDATE_SCHEDULE_MODE = value.trim().toLowerCase() === 'standalone' ? 'standalone' : 'after_crawl';
      break;
    case 'SCHEDULE_COMMENT_UPDATE_TIME': conf.SCHEDULE_COMMENT_UPDATE_TIME = value || null; break;
    case 'COMMENT_UPDATE_LOOKBACK_DAYS': conf.COMMENT_UPDATE_LOOKBACK_DAYS = Math.max(0, parseNum(value, 3)); break;
    case 'COMMENT_UPDATE_LOOKBACK_MODE':
      conf.COMMENT_UPDATE_LOOKBACK_MODE = value.trim().toLowerCase() === 'range' ? 'range' : 'exact_day';
      break;
    case 'COMMENT_UPDATE_MODE':
      conf.COMMENT_UPDATE_MODE = value.trim().toLowerCase() === 'merge' ? 'merge' : 'incremental';
      break;
    case 'COMMENT_UPDATE_EARLY_STOP_COUNT': conf.COMMENT_UPDATE_EARLY_STOP_COUNT = Math.max(0, parseNum(value, 20)); break;
    case 'COMMENT_UPDATE_MIN_INTERVAL_HOURS': conf.COMMENT_UPDATE_MIN_INTERVAL_HOURS = Math.max(0, parseNum(value, 0)); break;
    case 'REQUEST_DELAY_MIN': conf.REQUEST_DELAY_MIN = parseNum(value, 1500); break;
    case 'REQUEST_DELAY_MAX': conf.REQUEST_DELAY_MAX = parseNum(value, 3000); break;
    
    case 'DOWNLOAD_ORIGINAL_IMAGES': conf.DOWNLOAD_ORIGINAL_IMAGES = parseBool(value, true); break;
    case 'DOWNLOAD_ORIGINAL_VIDEOS': conf.DOWNLOAD_ORIGINAL_VIDEOS = parseBool(value, true); break;
    case 'DOWNLOAD_ORIGINAL_LIVEPHOTOS': conf.DOWNLOAD_ORIGINAL_LIVEPHOTOS = parseBool(value, true); break;
    case 'DOWNLOAD_ORIGINAL_AUDIOS': conf.DOWNLOAD_ORIGINAL_AUDIOS = parseBool(value, true); break;
    case 'DOWNLOAD_RETWEET_IMAGES': conf.DOWNLOAD_RETWEET_IMAGES = parseBool(value, false); break;
    case 'DOWNLOAD_RETWEET_VIDEOS': conf.DOWNLOAD_RETWEET_VIDEOS = parseBool(value, false); break;
    case 'DOWNLOAD_RETWEET_LIVEPHOTOS': conf.DOWNLOAD_RETWEET_LIVEPHOTOS = parseBool(value, false); break;
    case 'DOWNLOAD_RETWEET_AUDIOS': conf.DOWNLOAD_RETWEET_AUDIOS = parseBool(value, false); break;
    case 'DOWNLOAD_COMMENT_MEDIA': conf.DOWNLOAD_COMMENT_MEDIA = parseBool(value, false); break;
    case 'CONCURRENT_DOWNLOADS': conf.CONCURRENT_DOWNLOADS = parseNum(value, 10); break;
    
    case 'OUTPUT_DIR':
      if (!value) {
        conf.OUTPUT_DIR = path.join(process.cwd(), 'output');
      } else {
        conf.OUTPUT_DIR = path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
      }
      break;
    case 'SAVE_TYPES': conf.SAVE_TYPES = parseArray(value); break;
    
    case 'DB_TYPE': conf.DB_TYPE = value && value.trim() ? (value.trim().toLowerCase() as any) : null; break;
    case 'DB_URI': conf.DB_URI = value || path.join(process.cwd(), 'weibo.sqlite'); break;
    case 'DB_SSL': conf.DB_SSL = value.trim() === '' ? undefined : parseBool(value, false); break;
    case 'DB_SSL_CA': conf.DB_SSL_CA = value || undefined; break;
    case 'DB_SSL_REJECT_UNAUTHORIZED': conf.DB_SSL_REJECT_UNAUTHORIZED = parseBool(value, true); break;

    case 'POST_SCRIPT_COMMAND': conf.POST_SCRIPT_COMMAND = value || undefined; break;
    case 'POST_SCRIPT_TRIGGER': {
      const trig = (value || 'has_new_data').toLowerCase().trim();
      conf.POST_SCRIPT_TRIGGER = ['has_new_data', 'success', 'always', 'failure'].includes(trig) ? trig : 'has_new_data';
      break;
    }
    case 'POST_SCRIPT_WAIT': conf.POST_SCRIPT_WAIT = parseBool(value, true); break;
    case 'POST_SCRIPT_TIMEOUT':
      conf.POST_SCRIPT_TIMEOUT = parseDuration(value, 10 * 60 * 1000);
      break;
    case 'POST_SCRIPT_INHERIT_PROXY': conf.POST_SCRIPT_INHERIT_PROXY = parseBool(value, false); break;
  }
}
