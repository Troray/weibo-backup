import * as dotenv from 'dotenv';
import * as path from 'path';

// 从 .env 文件中加载环境变量
dotenv.config({ quiet: true });

export type LoginMode = 'TERMINAL_QR' | 'BOT_NOTIFY' | 'LOCAL_SYNC';
export type DbType = 'sqlite' | 'mysql' | 'postgres';
export type DateOrder = 'asc' | 'desc';
export type PostScriptTrigger = 'has_new_data' | 'success' | 'always' | 'failure';
export type CommentUpdateScheduleMode = 'after_crawl' | 'standalone';
export type CommentUpdateLookbackMode = 'range' | 'exact_day';
export type CommentUpdateMode = 'incremental' | 'merge';

export interface ScraperConfig {
  // 目标配置
  USER_ID_LIST: string; // 需要抓取的 UID 列表（支持单用户、多用户以逗号分隔，或者文件名如 userid.txt）
  START_DATE: string | null; // 开始日期（例如 '2026-01-01'）
  END_DATE: string | null; // 结束日期（例如 '2026-07-01'）
  DATE_ORDER: DateOrder; // 日期遍历顺序：asc=从 START 到 END，desc=从 END 到 START
  
  // 登录与通知模式配置
  LOGIN_MODE: LoginMode; // 登录模式：TERMINAL_QR（终端二维码）、BOT_NOTIFY（机器人通知二维码）、LOCAL_SYNC（本地同步）
  STATE_FILE: string; // state.json 存储路径
  WEIBO_SESSION_REFRESH_ENABLED: boolean; // 是否启用定期 Session 自动续期心跳
  WEIBO_SESSION_REFRESH_INTERVAL: number; // 守护模式下自动续期检查间隔（毫秒，默认 12 小时）
  WEIBO_SAVESTATE: number; // 微博通行证 SSO 保持登录天数，默认 180 天
  
  // 机器人通知配置（以 Telegram 为例，可根据需要扩展）
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_API_BASE?: string;
  HTTP_PROXY?: string;
  
  // 守护进程模式
  DAEMON_MODE: boolean;
  SCHEDULE_CRAWL_TIME: string | null; // 每日定时爬取时间 (如 '00:30')

  // 额外通知配置
  DINGTALK_WEBHOOK?: string;
  DINGTALK_SECRET?: string;
  WECHAT_WORK_WEBHOOK?: string;
  FEISHU_WEBHOOK?: string;
  FEISHU_SECRET?: string;
  LARK_WEBHOOK?: string;
  LARK_SECRET?: string;
  
  // 抓取行为控制配置
  ONLY_ORIGINAL: boolean; // 是否仅抓取原创微博（排除转发）
  SCRAPE_COMMENTS: boolean; // 是否抓取评论区
  MAX_COMMENTS_PER_POST: number; // 单条微博最大抓取评论数 (0为不限)
  COMMENT_FLOW: number; // 评论排序模式：0=按热度排序 (默认)，1=按时间排序
  MAX_SUB_COMMENTS_PER_COMMENT: number; // 单条主评论最大抓取子评论(楼中楼)数
  REQUEST_DELAY_MIN: number; // 评论抓取最小延迟（毫秒）
  REQUEST_DELAY_MAX: number; // 评论抓取最大延迟（毫秒）
  COMMENT_CHUNKING_THRESHOLD: number; // 启用评论分批自动保存与断点暂存的评论数量阈值（默认 200，若设置为 0 或负数则禁用）
  
  // 旧微博评论增量回访更新配置
  AUTO_UPDATE_COMMENTS: boolean; // 是否启用定时自动回访更新旧微博评论区
  COMMENT_UPDATE_SCHEDULE_MODE: CommentUpdateScheduleMode; // 调度模式：after_crawl=紧跟定时主任务串行执行，standalone=在独立时间触发
  SCHEDULE_COMMENT_UPDATE_TIME: string | null; // 独立模式下的定时更新时间（北京时间 HH:MM，支持逗号分隔多个时间）
  COMMENT_UPDATE_LOOKBACK_DAYS: number; // 自动回访天数 N（配合 COMMENT_UPDATE_LOOKBACK_MODE 使用）
  COMMENT_UPDATE_LOOKBACK_MODE: CommentUpdateLookbackMode; // 回访窗口模式：range=包含过去 N 天至今天，exact_day=仅回访正好 N 天前那一天
  COMMENT_UPDATE_MODE: CommentUpdateMode; // 抓取策略：incremental=按时间早停增量，merge=全量重抓并与本地合并去重
  COMMENT_UPDATE_EARLY_STOP_COUNT: number; // incremental 模式下连续遇到 N 条已存在主评后早停（默认 20，0 为不早停）
  COMMENT_UPDATE_MIN_INTERVAL_HOURS: number; // 单条微博两次评论同步的最小冷却小时数（0 为不限，需启用数据库记录 sync 时间）
  
  // 媒体下载配置
  DOWNLOAD_ORIGINAL_IMAGES: boolean; // 是否下载原创微博的高清大图
  DOWNLOAD_ORIGINAL_VIDEOS: boolean; // 是否下载原创微博的超清视频
  DOWNLOAD_ORIGINAL_LIVEPHOTOS: boolean; // 是否下载原创微博的实况照片 (Live Photo)
  DOWNLOAD_ORIGINAL_AUDIOS: boolean; // 是否下载原创微博的语音音频
  DOWNLOAD_RETWEET_IMAGES: boolean; // 是否下载转发微博的媒体图片
  DOWNLOAD_RETWEET_VIDEOS: boolean; // 是否下载转发微博的媒体视频
  DOWNLOAD_RETWEET_LIVEPHOTOS: boolean; // 是否下载转发微博的实况照片 (Live Photo)
  DOWNLOAD_RETWEET_AUDIOS: boolean; // 是否下载转发微博的语音音频
  DOWNLOAD_COMMENT_MEDIA: boolean; // 是否下载评论区中包含的媒体文件
  CONCURRENT_DOWNLOADS: number; // 媒体文件并发下载限制数
  
  // 数据持久化输出配置
  OUTPUT_DIR: string; // 文件输出的根目录
  SAVE_TYPES: string[]; // 保存的数据类型格式列表 (如 csv, json, markdown)
  
  // 关系型数据库配置
  DB_TYPE: DbType | null; // 数据库类型（sqlite, mysql, postgres，若留空则为 null）
  DB_URI: string; // 数据库连接地址。SQLite 填写文件路径，MySQL/PG 填写 URI 连接字符串
  DB_SSL?: boolean; // 是否显式启用 SSL（可选：true 强制开启，false 强制关闭；留空则根据 URI 和 CA 证书自动判断）
  DB_SSL_CA?: string; // 自定义 SSL CA 证书路径（适用于云数据库如 Aiven、AWS RDS 等提供的 ca.pem）
  DB_SSL_REJECT_UNAUTHORIZED: boolean; // 是否严格校验 SSL 证书合法性（默认 true，若遇到自签名证书可设为 false）
  
  // 任务后置扩展脚本配置
  POST_SCRIPT_COMMAND?: string; // 任务完成后调用的外部脚本路径或执行命令 (留空不启用)
  POST_SCRIPT_TRIGGER: PostScriptTrigger; // 脚本触发时机策略: has_new_data | success | always | failure
  POST_SCRIPT_WAIT: boolean; // 是否等待脚本执行完毕 (默认 true)
  POST_SCRIPT_TIMEOUT: number; // 脚本执行超时时间（毫秒，默认 10 分钟）
  POST_SCRIPT_INHERIT_PROXY: boolean; // 是否继承爬虫的 HTTP_PROXY 代理配置 (默认 false)
}

const getRawEnv = (key: string, ...aliases: string[]): string | undefined => {
  const candidates = [key, `WEIBO_${key}`, ...aliases];
  for (const name of candidates) {
    if (process.env[name] !== undefined) return process.env[name];
  }
  return undefined;
};

const getEnvArray = (key: string, defaultValue: string[]): string[] => {
  const value = getRawEnv(key);
  if (value === undefined) return defaultValue;
  return value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
};

const getEnvBool = (key: string, defaultValue: boolean, ...aliases: string[]): boolean => {
  const value = getRawEnv(key, ...aliases);
  if (value === undefined || value.trim() === '') return defaultValue;
  const norm = value.trim().toLowerCase();
  return norm === 'true' || norm === '1';
};

const getEnvNum = (key: string, defaultValue: number, ...aliases: string[]): number => {
  const value = getRawEnv(key, ...aliases);
  if (value === undefined || value.trim() === '') return defaultValue;
  const num = parseInt(value.trim(), 10);
  return isNaN(num) ? defaultValue : num;
};

const getEnvStr = (key: string, defaultValue?: string, ...aliases: string[]): string | undefined => {
  const value = getRawEnv(key, ...aliases);
  return value !== undefined ? value : defaultValue;
};

const parseDurationMs = (raw: string | undefined, defaultMs: number): number => {
  if (!raw || !raw.trim()) return defaultMs;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (match) {
    const val = parseFloat(match[1]);
    if (!(val > 0)) return defaultMs;
    const unit = (match[2] || 'ms').toLowerCase();
    if (unit === 'h') return Math.floor(val * 3600 * 1000);
    if (unit === 'm') return Math.floor(val * 60 * 1000);
    if (unit === 's') return Math.floor(val * 1000);
    if (unit === 'ms') return Math.floor(val);
  }
  const num = parseInt(raw.trim(), 10);
  return isNaN(num) || num <= 0 ? defaultMs : num;
};

export const config: ScraperConfig = {
  USER_ID_LIST: getEnvStr('USER_ID_LIST', 'userid.txt')!,
  START_DATE: getEnvStr('START_DATE') || null,
  END_DATE: getEnvStr('END_DATE') || null,
  DATE_ORDER: (getEnvStr('DATE_ORDER', 'asc') as DateOrder),
  
  LOGIN_MODE: (getEnvStr('LOGIN_MODE', 'TERMINAL_QR') as LoginMode),
  STATE_FILE: getEnvStr('STATE_FILE') || path.join(process.cwd(), 'state.json'),
  WEIBO_SESSION_REFRESH_ENABLED: getEnvBool('WEIBO_SESSION_REFRESH_ENABLED', true, 'SESSION_REFRESH_ENABLED'),
  WEIBO_SESSION_REFRESH_INTERVAL: parseDurationMs(
    getEnvStr('WEIBO_SESSION_REFRESH_INTERVAL', undefined, 'SESSION_REFRESH_INTERVAL'),
    12 * 60 * 60 * 1000
  ),
  WEIBO_SAVESTATE: getEnvNum('WEIBO_SAVESTATE', 180, 'SAVESTATE'),
  
  TELEGRAM_BOT_TOKEN: getEnvStr('TELEGRAM_BOT_TOKEN'),
  TELEGRAM_CHAT_ID: getEnvStr('TELEGRAM_CHAT_ID'),
  TELEGRAM_API_BASE: getEnvStr('TELEGRAM_API_BASE', 'https://api.telegram.org'),
  HTTP_PROXY: getEnvStr('HTTP_PROXY'),
  
  DAEMON_MODE: getEnvBool('DAEMON_MODE', false),
  SCHEDULE_CRAWL_TIME: getEnvStr('SCHEDULE_CRAWL_TIME') || null,
  
  DINGTALK_WEBHOOK: getEnvStr('DINGTALK_WEBHOOK'),
  DINGTALK_SECRET: getEnvStr('DINGTALK_SECRET'),
  WECHAT_WORK_WEBHOOK: getEnvStr('WECHAT_WORK_WEBHOOK'),
  FEISHU_WEBHOOK: getEnvStr('FEISHU_WEBHOOK'),
  FEISHU_SECRET: getEnvStr('FEISHU_SECRET'),
  LARK_WEBHOOK: getEnvStr('LARK_WEBHOOK'),
  LARK_SECRET: getEnvStr('LARK_SECRET'),
  
  ONLY_ORIGINAL: getEnvBool('ONLY_ORIGINAL', false),
  SCRAPE_COMMENTS: getEnvBool('SCRAPE_COMMENTS', false),
  MAX_COMMENTS_PER_POST: getEnvNum('MAX_COMMENTS_PER_POST', 50),
  COMMENT_FLOW: getEnvNum('COMMENT_FLOW', 0),
  MAX_SUB_COMMENTS_PER_COMMENT: getEnvNum('MAX_SUB_COMMENTS_PER_COMMENT', 50),
  REQUEST_DELAY_MIN: getEnvNum('REQUEST_DELAY_MIN', 1500),
  REQUEST_DELAY_MAX: getEnvNum('REQUEST_DELAY_MAX', 3000),
  COMMENT_CHUNKING_THRESHOLD: getEnvNum('COMMENT_CHUNKING_THRESHOLD', 200),
  
  AUTO_UPDATE_COMMENTS: getEnvBool('AUTO_UPDATE_COMMENTS', false),
  COMMENT_UPDATE_SCHEDULE_MODE: (() => {
    const raw = (getEnvStr('COMMENT_UPDATE_SCHEDULE_MODE') || 'after_crawl').toLowerCase().trim();
    return raw === 'standalone' ? 'standalone' : 'after_crawl';
  })(),
  SCHEDULE_COMMENT_UPDATE_TIME: getEnvStr('SCHEDULE_COMMENT_UPDATE_TIME') || null,
  COMMENT_UPDATE_LOOKBACK_DAYS: Math.max(0, getEnvNum('COMMENT_UPDATE_LOOKBACK_DAYS', 3)),
  COMMENT_UPDATE_LOOKBACK_MODE: (() => {
    const raw = (getEnvStr('COMMENT_UPDATE_LOOKBACK_MODE') || 'exact_day').toLowerCase().trim();
    return raw === 'range' ? 'range' : 'exact_day';
  })(),
  COMMENT_UPDATE_MODE: (() => {
    const raw = (getEnvStr('COMMENT_UPDATE_MODE') || 'incremental').toLowerCase().trim();
    return raw === 'merge' ? 'merge' : 'incremental';
  })(),
  COMMENT_UPDATE_EARLY_STOP_COUNT: Math.max(0, getEnvNum('COMMENT_UPDATE_EARLY_STOP_COUNT', 20)),
  COMMENT_UPDATE_MIN_INTERVAL_HOURS: Math.max(0, getEnvNum('COMMENT_UPDATE_MIN_INTERVAL_HOURS', 0)),
  
  DOWNLOAD_ORIGINAL_IMAGES: getEnvBool('DOWNLOAD_ORIGINAL_IMAGES', true),
  DOWNLOAD_ORIGINAL_VIDEOS: getEnvBool('DOWNLOAD_ORIGINAL_VIDEOS', true),
  DOWNLOAD_ORIGINAL_LIVEPHOTOS: getEnvBool('DOWNLOAD_ORIGINAL_LIVEPHOTOS', true),
  DOWNLOAD_ORIGINAL_AUDIOS: getEnvBool('DOWNLOAD_ORIGINAL_AUDIOS', true),
  DOWNLOAD_RETWEET_IMAGES: getEnvBool('DOWNLOAD_RETWEET_IMAGES', false),
  DOWNLOAD_RETWEET_VIDEOS: getEnvBool('DOWNLOAD_RETWEET_VIDEOS', false),
  DOWNLOAD_RETWEET_LIVEPHOTOS: getEnvBool('DOWNLOAD_RETWEET_LIVEPHOTOS', false),
  DOWNLOAD_RETWEET_AUDIOS: getEnvBool('DOWNLOAD_RETWEET_AUDIOS', false),
  DOWNLOAD_COMMENT_MEDIA: getEnvBool('DOWNLOAD_COMMENT_MEDIA', false),
  CONCURRENT_DOWNLOADS: getEnvNum('CONCURRENT_DOWNLOADS', 10),
  
  OUTPUT_DIR: (() => {
    const raw = getEnvStr('OUTPUT_DIR');
    if (!raw) return path.join(process.cwd(), 'output');
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  })(),
  SAVE_TYPES: getEnvArray('SAVE_TYPES', ['csv']),
  
  DB_TYPE: (() => {
    const val = getEnvStr('DB_TYPE');
    if (!val || !val.trim()) return null;
    return val.trim().toLowerCase() as DbType;
  })(),
  DB_URI: getEnvStr('DB_URI') || path.join(process.cwd(), 'weibo.sqlite'),
  DB_SSL: (() => {
    const raw = getEnvStr('DB_SSL');
    if (raw === undefined || raw.trim() === '') return undefined;
    const norm = raw.trim().toLowerCase();
    return norm === 'true' || norm === '1';
  })(),
  DB_SSL_CA: getEnvStr('DB_SSL_CA') || undefined,
  DB_SSL_REJECT_UNAUTHORIZED: getEnvBool('DB_SSL_REJECT_UNAUTHORIZED', true),
  
  POST_SCRIPT_COMMAND: getEnvStr('POST_SCRIPT_COMMAND') || undefined,
  POST_SCRIPT_TRIGGER: (() => {
    const raw = (getEnvStr('POST_SCRIPT_TRIGGER') || 'has_new_data').toLowerCase().trim();
    if (['has_new_data', 'success', 'always', 'failure'].includes(raw)) {
      return raw as PostScriptTrigger;
    }
    return 'has_new_data';
  })(),
  POST_SCRIPT_WAIT: getEnvBool('POST_SCRIPT_WAIT', true),
  POST_SCRIPT_TIMEOUT: parseDurationMs(getEnvStr('POST_SCRIPT_TIMEOUT', '10m'), 10 * 60 * 1000),
  POST_SCRIPT_INHERIT_PROXY: getEnvBool('POST_SCRIPT_INHERIT_PROXY', false),
};

export function getMediaDownloadSummary(): string {
  const img = config.DOWNLOAD_ORIGINAL_IMAGES || config.DOWNLOAD_RETWEET_IMAGES ? '✓' : '✗';
  const vid = config.DOWNLOAD_ORIGINAL_VIDEOS || config.DOWNLOAD_RETWEET_VIDEOS ? '✓' : '✗';
  const live = config.DOWNLOAD_ORIGINAL_LIVEPHOTOS || config.DOWNLOAD_RETWEET_LIVEPHOTOS ? '✓' : '✗';
  const aud = config.DOWNLOAD_ORIGINAL_AUDIOS || config.DOWNLOAD_RETWEET_AUDIOS ? '✓' : '✗';
  return `图[${img}] 视[${vid}] 实况[${live}] 音[${aud}]`;
}
