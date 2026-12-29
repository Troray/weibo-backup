import { config } from '../config';

export type EnvGroupId = 'crawl' | 'media' | 'schedule' | 'storage' | 'auth_hook' | 'notify';

export type EnvFieldType = 'boolean' | 'number' | 'enum' | 'multiselect' | 'text' | 'date' | 'time_list' | 'duration';

export interface EnvOption {
  value: string;
  label: string;
}

export interface EnvFieldSchema {
  key: string;
  label: string;
  group: EnvGroupId;
  type: EnvFieldType;
  description: string;
  options?: EnvOption[];
  presets?: string[];
  allowClear?: boolean;
  /** Mask value in menus (e.g. webhook tokens, secrets) */
  sensitive?: boolean;
  /** Whether modifying this field while crawling is active should be warned */
  warnWhenCrawling?: boolean;
  getValue: () => string;
  formatValue?: (val: string) => string;
  validate?: (input: string) => { valid: boolean; normalized?: string; error?: string };
}

export interface EnvGroupInfo {
  id: EnvGroupId;
  title: string;
  icon: string;
}

export const ENV_GROUPS: EnvGroupInfo[] = [
  { id: 'crawl', title: '抓取与评论', icon: '🕷️' },
  { id: 'media', title: '媒体下载', icon: '🖼️' },
  { id: 'schedule', title: '定时与范围', icon: '⏰' },
  { id: 'storage', title: '存储与导出', icon: '💾' },
  { id: 'auth_hook', title: '登录与脚本', icon: '🔐' },
  { id: 'notify', title: '通知渠道', icon: '🔔' },
];

const validateNonNegativeInt = (input: string, allowZero = true): { valid: boolean; normalized?: string; error?: string } => {
  const trimmed = input.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { valid: false, error: '请输入有效的整数。' };
  }
  const num = parseInt(trimmed, 10);
  if (!allowZero && num <= 0) {
    return { valid: false, error: '请输入大于 0 的整数。' };
  }
  if (allowZero && num < 0) {
    return { valid: false, error: '请输入大于或等于 0 的整数。' };
  }
  return { valid: true, normalized: String(num) };
};

const validateDateInput = (input: string): { valid: boolean; normalized?: string; error?: string } => {
  const trimmed = input.trim();
  const match = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!match) {
    return { valid: false, error: '日期格式错误，请输入 YYYY-MM-DD（例如 2026-01-01）。' };
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return { valid: false, error: '日期无效（请检查月份天数或闰年），请重新输入。' };
  }
  const normalized = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  return { valid: true, normalized };
};

const validateTimeList = (input: string): { valid: boolean; normalized?: string; error?: string } => {
  const parts = input.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { valid: false, error: '请输入至少一个时间点，格式为 HH:MM（多个用逗号分隔，如 00:30,12:00）。' };
  }
  const normalizedParts: string[] = [];
  for (const p of parts) {
    const m = p.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) {
      return { valid: false, error: `时间 "${p}" 格式错误，请使用 HH:MM（如 08:30）。` };
    }
    const hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      return { valid: false, error: `时间 "${p}" 超出 00:00-23:59 范围。` };
    }
    normalizedParts.push(`${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
  }
  return { valid: true, normalized: normalizedParts.join(',') };
};

const validateDuration = (input: string): { valid: boolean; normalized?: string; error?: string } => {
  const trimmed = input.trim();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(h|m|s|ms)?$/i);
  if (!match) {
    return { valid: false, error: '时长格式错误，请使用如 12h、5m、30s 或毫秒数字。' };
  }
  const num = parseFloat(match[1]);
  const unit = match[2];
  if (num <= 0) {
    return { valid: false, error: '时长必须大于 0。' };
  }
  // envHelper parses unitless numbers as milliseconds; prevent accidental 5ms timeouts
  if (!unit && num < 1000) {
    return { valid: false, error: '未带单位时将按毫秒解析，请加上单位（如 5m、30s）或输入 >= 1000 的毫秒数。' };
  }
  return { valid: true, normalized: trimmed.replace(/\s+/g, '') };
};

const formatMsDuration = (ms: number): string => {
  if (ms >= 3600000 && ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000}m`;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
};

export const ENV_FIELDS: EnvFieldSchema[] = [
  // --- 1. 抓取与评论 ---
  {
    key: 'ONLY_ORIGINAL',
    label: '博文抓取范围',
    group: 'crawl',
    type: 'boolean',
    description: 'true = 仅抓取原创微博；false = 全量抓取（包含原创和转发）。',
    getValue: () => String(config.ONLY_ORIGINAL),
    formatValue: v => (v === 'true' ? '仅原创' : '全量 (原创+转发)'),
  },
  {
    key: 'SCRAPE_COMMENTS',
    label: '抓取评论区',
    group: 'crawl',
    type: 'boolean',
    description: '开启后同步抓取每条微博底部的评论。',
    getValue: () => String(config.SCRAPE_COMMENTS),
  },
  {
    key: 'MAX_COMMENTS_PER_POST',
    label: '单博最大评论数',
    group: 'crawl',
    type: 'number',
    description: '单条微博最多抓取的主评论数，填 0 表示不限制（抓取全部）。',
    presets: ['0', '20', '50', '100', '200'],
    getValue: () => String(config.MAX_COMMENTS_PER_POST),
    formatValue: v => (v === '0' ? '0 (不限)' : v),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'COMMENT_FLOW',
    label: '评论排序模式',
    group: 'crawl',
    type: 'enum',
    description: '0 = 按热度排序（推荐）；1 = 按时间排序。',
    options: [
      { value: '0', label: '0 (按热度)' },
      { value: '1', label: '1 (按时间)' },
    ],
    getValue: () => String(config.COMMENT_FLOW),
    formatValue: v => (v === '1' ? '1 (按时间)' : '0 (按热度)'),
  },
  {
    key: 'MAX_SUB_COMMENTS_PER_COMMENT',
    label: '楼中楼最大回复数',
    group: 'crawl',
    type: 'number',
    description: '单条主评论最多抓取的二级回复数，填 0 表示尽量深入抓取。',
    presets: ['0', '10', '20', '50', '100'],
    getValue: () => String(config.MAX_SUB_COMMENTS_PER_COMMENT),
    formatValue: v => (v === '0' ? '0 (跟随上限)' : v),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'COMMENT_CHUNKING_THRESHOLD',
    label: '评论分批暂存阈值',
    group: 'crawl',
    type: 'number',
    description: '评论数达到阈值时启用分批安全保存与断点暂存，填 0 关闭。',
    presets: ['0', '100', '200', '500'],
    getValue: () => String(config.COMMENT_CHUNKING_THRESHOLD),
    formatValue: v => (v === '0' ? '0 (关闭)' : v),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'REQUEST_DELAY_MIN',
    label: '请求最小延迟 (ms)',
    group: 'crawl',
    type: 'number',
    description: '请求评论 API 时的随机等待下限（毫秒）。',
    presets: ['500', '1000', '1500', '3000'],
    getValue: () => String(config.REQUEST_DELAY_MIN),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'REQUEST_DELAY_MAX',
    label: '请求最大延迟 (ms)',
    group: 'crawl',
    type: 'number',
    description: '请求评论 API 时的随机等待上限（毫秒）。',
    presets: ['1500', '3000', '5000', '8000'],
    getValue: () => String(config.REQUEST_DELAY_MAX),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'AUTO_UPDATE_COMMENTS',
    label: '旧微博评论自动回访',
    group: 'schedule',
    type: 'boolean',
    description: '开启后自动回访近 N 天内的旧微博，增量补充新增评论（不重下正文媒体、保留历史评论）。建议同时启用 DB_TYPE=sqlite 以提升性能与安全性。',
    getValue: () => String(config.AUTO_UPDATE_COMMENTS),
  },
  {
    key: 'COMMENT_UPDATE_SCHEDULE_MODE',
    label: '评论回访调度模式',
    group: 'schedule',
    type: 'enum',
    description: 'after_crawl=紧跟定时主任务完成后串行执行；standalone=在独立时间 SCHEDULE_COMMENT_UPDATE_TIME 触发。',
    options: [
      { value: 'after_crawl', label: '紧跟定时主任务串行' },
      { value: 'standalone', label: '独立定时触发' },
    ],
    getValue: () => config.COMMENT_UPDATE_SCHEDULE_MODE,
  },
  {
    key: 'SCHEDULE_COMMENT_UPDATE_TIME',
    label: '评论回访独立时间',
    group: 'schedule',
    type: 'time_list',
    description: '仅在 standalone 模式下生效（北京时间 HH:MM，多个用英文逗号分隔，如 02:00）。保存后自动重载定时器。',
    presets: ['02:00', '03:00,15:00'],
    allowClear: true,
    getValue: () => config.SCHEDULE_COMMENT_UPDATE_TIME || '',
    formatValue: v => (v ? v : '未配置'),
    validate: validateTimeList,
  },
  {
    key: 'COMMENT_UPDATE_LOOKBACK_DAYS',
    label: '评论回访天数',
    group: 'crawl',
    type: 'number',
    description: '配合回访窗口模式使用：exact_day 模式下 3=仅回访正好 3 天前那一天（0 为仅今天）；range 模式下 3=过去 3 天至今天（0 为全部历史）。',
    presets: ['3', '7', '14', '30', '0'],
    getValue: () => String(config.COMMENT_UPDATE_LOOKBACK_DAYS),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'COMMENT_UPDATE_LOOKBACK_MODE',
    label: '评论回访窗口模式',
    group: 'crawl',
    type: 'enum',
    description: 'exact_day=（默认）仅回访正好 N 天前那一天（零重叠、请求最少）；range=包含过去 N 天至今天的所有微博。',
    options: [
      { value: 'range', label: 'range (包含 N 天内)' },
      { value: 'exact_day', label: 'exact_day (仅 N 天前当天)' },
    ],
    getValue: () => config.COMMENT_UPDATE_LOOKBACK_MODE,
  },
  {
    key: 'COMMENT_UPDATE_MODE',
    label: '评论回访抓取策略',
    group: 'crawl',
    type: 'enum',
    description: 'incremental=按时间早停增量（快、低风控）；merge=全量重抓并与本地合并去重（更完整，保留被删历史评）。',
    options: [
      { value: 'incremental', label: 'incremental (早停增量)' },
      { value: 'merge', label: 'merge (全量合并)' },
    ],
    getValue: () => config.COMMENT_UPDATE_MODE,
  },
  {
    key: 'COMMENT_UPDATE_EARLY_STOP_COUNT',
    label: '早停连续已知主评数',
    group: 'crawl',
    type: 'number',
    description: 'incremental 模式下连续遇到多少条本地已存在的一级主评后提前停止翻页（默认 20，0 为不早停；调大时请同步调高 MAX_COMMENTS_PER_POST）。',
    presets: ['20', '50', '100', '0'],
    getValue: () => String(config.COMMENT_UPDATE_EARLY_STOP_COUNT),
    validate: v => validateNonNegativeInt(v, true),
  },
  {
    key: 'COMMENT_UPDATE_MIN_INTERVAL_HOURS',
    label: '评论回访冷却时间 (小时)',
    group: 'crawl',
    type: 'number',
    description: '单条微博两次同步间的最小间隔小时数（0 为不限，需启用数据库记录 comments_synced_at）。',
    presets: ['0', '12', '24', '48'],
    getValue: () => String(config.COMMENT_UPDATE_MIN_INTERVAL_HOURS),
    validate: v => validateNonNegativeInt(v, true),
  },

  // --- 2. 媒体下载 ---
  {
    key: 'DOWNLOAD_ORIGINAL_IMAGES',
    label: '原创图片下载',
    group: 'media',
    type: 'boolean',
    description: '下载原创微博的高清大图。',
    getValue: () => String(config.DOWNLOAD_ORIGINAL_IMAGES),
  },
  {
    key: 'DOWNLOAD_ORIGINAL_VIDEOS',
    label: '原创视频下载',
    group: 'media',
    type: 'boolean',
    description: '下载原创微博的超清原画视频。',
    getValue: () => String(config.DOWNLOAD_ORIGINAL_VIDEOS),
  },
  {
    key: 'DOWNLOAD_ORIGINAL_LIVEPHOTOS',
    label: '原创实况图下载',
    group: 'media',
    type: 'boolean',
    description: '下载原创微博的 Live Photo 实况照片。',
    getValue: () => String(config.DOWNLOAD_ORIGINAL_LIVEPHOTOS),
  },
  {
    key: 'DOWNLOAD_ORIGINAL_AUDIOS',
    label: '原创语音下载',
    group: 'media',
    type: 'boolean',
    description: '下载原创微博的语音/音频文件。',
    getValue: () => String(config.DOWNLOAD_ORIGINAL_AUDIOS),
  },
  {
    key: 'DOWNLOAD_RETWEET_IMAGES',
    label: '转发图片下载',
    group: 'media',
    type: 'boolean',
    description: '下载转发微博携带的图片。',
    getValue: () => String(config.DOWNLOAD_RETWEET_IMAGES),
  },
  {
    key: 'DOWNLOAD_RETWEET_VIDEOS',
    label: '转发视频下载',
    group: 'media',
    type: 'boolean',
    description: '下载转发微博携带的视频。',
    getValue: () => String(config.DOWNLOAD_RETWEET_VIDEOS),
  },
  {
    key: 'DOWNLOAD_RETWEET_LIVEPHOTOS',
    label: '转发实况图下载',
    group: 'media',
    type: 'boolean',
    description: '下载转发微博携带的实况照片。',
    getValue: () => String(config.DOWNLOAD_RETWEET_LIVEPHOTOS),
  },
  {
    key: 'DOWNLOAD_RETWEET_AUDIOS',
    label: '转发语音下载',
    group: 'media',
    type: 'boolean',
    description: '下载转发微博携带的语音文件。',
    getValue: () => String(config.DOWNLOAD_RETWEET_AUDIOS),
  },
  {
    key: 'DOWNLOAD_COMMENT_MEDIA',
    label: '评论区图片下载',
    group: 'media',
    type: 'boolean',
    description: '下载评论区中用户附带的媒体图片。',
    getValue: () => String(config.DOWNLOAD_COMMENT_MEDIA),
  },
  {
    key: 'CONCURRENT_DOWNLOADS',
    label: '媒体并发下载数',
    group: 'media',
    type: 'number',
    description: '同时下载媒体文件的最大并发数，推荐 5-10。',
    presets: ['3', '5', '10', '15', '20'],
    getValue: () => String(config.CONCURRENT_DOWNLOADS),
    validate: v => validateNonNegativeInt(v, false),
  },

  // --- 3. 定时与范围 ---
  {
    key: 'USER_ID_LIST',
    label: '博主数据源',
    group: 'schedule',
    type: 'text',
    description: '可填游标文件名（如 userid.txt）或英文逗号分隔的 UID 列表。',
    presets: ['userid.txt'],
    warnWhenCrawling: true,
    getValue: () => config.USER_ID_LIST,
    validate: v => (v.trim() ? { valid: true, normalized: v.trim() } : { valid: false, error: 'USER_ID_LIST 不能为空。' }),
  },
  {
    key: 'DAEMON_MODE',
    label: '守护进程模式',
    group: 'schedule',
    type: 'boolean',
    description: '开启后保持 Telegram 机器人与定时任务在后台常驻运行（需重启生效）。',
    getValue: () => String(config.DAEMON_MODE),
  },
  {
    key: 'SCHEDULE_CRAWL_TIME',
    label: '每日定时同步 (北京时间)',
    group: 'schedule',
    type: 'time_list',
    description: '格式为 HH:MM，多个时间用英文逗号分隔（如 00:30,12:00）。保存后自动重载定时器。',
    presets: ['00:30', '08:00,20:00'],
    allowClear: true,
    getValue: () => config.SCHEDULE_CRAWL_TIME || '',
    formatValue: v => (v ? v : '未配置'),
    validate: validateTimeList,
  },
  {
    key: 'START_DATE',
    label: '全局起始日期',
    group: 'schedule',
    type: 'date',
    description: '全局抓取起始日期（YYYY-MM-DD）。留空则使用默认主页 Feed 模式或博主各自游标。',
    allowClear: true,
    getValue: () => config.START_DATE || '',
    formatValue: v => (v ? v : '未设置'),
    validate: validateDateInput,
  },
  {
    key: 'END_DATE',
    label: '全局结束日期',
    group: 'schedule',
    type: 'date',
    description: '全局抓取结束日期（YYYY-MM-DD）。留空则默认以当天为结束日期。',
    allowClear: true,
    getValue: () => config.END_DATE || '',
    formatValue: v => (v ? v : '动态当天'),
    validate: validateDateInput,
  },
  {
    key: 'DATE_ORDER',
    label: '日期遍历顺序',
    group: 'schedule',
    type: 'enum',
    description: 'asc = 从开始日期向后抓取；desc = 从结束日期倒序抓取。',
    options: [
      { value: 'asc', label: 'asc (正序)' },
      { value: 'desc', label: 'desc (倒序)' },
    ],
    getValue: () => config.DATE_ORDER,
  },

  // --- 4. 存储与导出 ---
  {
    key: 'SAVE_TYPES',
    label: '本地保存格式',
    group: 'storage',
    type: 'multiselect',
    description: '点击下方按钮可多选或取消本地导出格式。',
    options: [
      { value: 'csv', label: 'CSV' },
      { value: 'json', label: 'JSON' },
      { value: 'markdown', label: 'Markdown' },
    ],
    warnWhenCrawling: true,
    getValue: () => config.SAVE_TYPES.join(','),
    formatValue: v => (v ? v : '无 (仅入库)'),
  },
  {
    key: 'OUTPUT_DIR',
    label: '数据输出目录',
    group: 'storage',
    type: 'text',
    description: '支持相对路径（如 ./output）或绝对路径。',
    presets: ['./output'],
    warnWhenCrawling: true,
    getValue: () => config.OUTPUT_DIR,
    validate: v => (v.trim() ? { valid: true, normalized: v.trim() } : { valid: false, error: '输出目录不能为空。' }),
  },
  {
    key: 'DB_TYPE',
    label: '关系型数据库',
    group: 'storage',
    type: 'enum',
    description: '选择持久化数据库类型；关闭则不写入数据库。强烈推荐在启用“评论自动回访”时设为 sqlite（单文件零运维，可显著提升查询/楼中楼比对性能与断电时的数据安全性，并支持同步状态追踪）。历史 JSON 可单独运行 node scripts/migrate_json_to_sqlite.js 迁移。',
    options: [
      { value: '', label: '不启用' },
      { value: 'sqlite', label: 'SQLite (推荐)' },
      { value: 'mysql', label: 'MySQL' },
      { value: 'postgres', label: 'PostgreSQL' },
    ],
    warnWhenCrawling: true,
    getValue: () => config.DB_TYPE || '',
    formatValue: v => (v ? v : '未启用'),
  },
  {
    key: 'DB_URI',
    label: '数据库连接地址',
    group: 'storage',
    type: 'text',
    description: 'SQLite 填本地文件路径（如 weibo.sqlite）；MySQL/PostgreSQL 填连接 URI。',
    presets: ['weibo.sqlite'],
    sensitive: true,
    warnWhenCrawling: true,
    getValue: () => config.DB_URI,
    validate: v => (v.trim() ? { valid: true, normalized: v.trim() } : { valid: false, error: 'DB_URI 不能为空，SQLite 请填文件路径（如 weibo.sqlite）。' }),
  },
  {
    key: 'DB_SSL',
    label: '数据库 SSL 加密',
    group: 'storage',
    type: 'enum',
    description: '留空为自动识别（根据 URI 参数或 CA 证书）；也可强制开启或关闭。',
    options: [
      { value: '', label: '自动识别' },
      { value: 'true', label: '强制开启' },
      { value: 'false', label: '强制关闭' },
    ],
    getValue: () => (config.DB_SSL === undefined ? '' : String(config.DB_SSL)),
    formatValue: v => (v === 'true' ? '强制开启' : v === 'false' ? '强制关闭' : '自动识别'),
  },
  {
    key: 'DB_SSL_CA',
    label: '数据库 CA 证书路径',
    group: 'storage',
    type: 'text',
    description: '云数据库自签名或专用 SSL CA 证书文件路径（如 ./ca.pem）。',
    allowClear: true,
    getValue: () => config.DB_SSL_CA || '',
    formatValue: v => (v ? v : '未配置'),
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'DB_SSL_REJECT_UNAUTHORIZED',
    label: '严格校验 SSL 证书',
    group: 'storage',
    type: 'boolean',
    description: '开启后严格校验证书链；使用云数据库自签名证书时建议关闭。',
    getValue: () => String(config.DB_SSL_REJECT_UNAUTHORIZED),
  },

  // --- 5. 登录与脚本 ---
  {
    key: 'LOGIN_MODE',
    label: '默认登录模式',
    group: 'auth_hook',
    type: 'enum',
    description: 'TERMINAL_QR（终端扫码）/ BOT_NOTIFY（机器人推送）/ LOCAL_SYNC（本地凭证）。',
    options: [
      { value: 'TERMINAL_QR', label: 'TERMINAL_QR' },
      { value: 'BOT_NOTIFY', label: 'BOT_NOTIFY' },
      { value: 'LOCAL_SYNC', label: 'LOCAL_SYNC' },
    ],
    getValue: () => config.LOGIN_MODE,
  },
  {
    key: 'STATE_FILE',
    label: '登录凭证文件路径',
    group: 'auth_hook',
    type: 'text',
    description: 'Cookie/LocalStorage 会话凭证 state.json 的保存路径。',
    presets: ['state.json'],
    getValue: () => config.STATE_FILE,
    validate: v => (v.trim() ? { valid: true, normalized: v.trim() } : { valid: false, error: 'STATE_FILE 不能为空。' }),
  },
  {
    key: 'WEIBO_SESSION_REFRESH_ENABLED',
    label: 'Session 自动续期',
    group: 'auth_hook',
    type: 'boolean',
    description: '是否开启定期会话自动续期心跳。',
    getValue: () => String(config.WEIBO_SESSION_REFRESH_ENABLED),
  },
  {
    key: 'WEIBO_SESSION_REFRESH_INTERVAL',
    label: '续期检查间隔',
    group: 'auth_hook',
    type: 'duration',
    description: '支持如 6h、12h、24h。',
    presets: ['6h', '12h', '24h'],
    getValue: () => formatMsDuration(config.WEIBO_SESSION_REFRESH_INTERVAL),
    validate: validateDuration,
  },
  {
    key: 'WEIBO_SAVESTATE',
    label: '登录态保持天数',
    group: 'auth_hook',
    type: 'number',
    description: '登录状态保持的天数（默认 180 天），越大越久不用重新扫码。',
    presets: ['7', '30', '90', '180'],
    getValue: () => String(config.WEIBO_SAVESTATE),
    validate: v => validateNonNegativeInt(v, false),
  },
  {
    key: 'POST_SCRIPT_COMMAND',
    label: '后置脚本命令',
    group: 'auth_hook',
    type: 'text',
    description: '任务完成后执行的外部脚本路径或命令（如 rclone 同步）。',
    allowClear: true,
    getValue: () => config.POST_SCRIPT_COMMAND || '',
    formatValue: v => (v ? v : '未配置'),
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'POST_SCRIPT_TRIGGER',
    label: '后置脚本触发时机',
    group: 'auth_hook',
    type: 'enum',
    description: '何时触发后置脚本执行。',
    options: [
      { value: 'has_new_data', label: 'has_new_data (有新数据)' },
      { value: 'success', label: 'success (成功即触发)' },
      { value: 'always', label: 'always (总是触发)' },
      { value: 'failure', label: 'failure (仅失败时)' },
    ],
    getValue: () => config.POST_SCRIPT_TRIGGER,
  },
  {
    key: 'POST_SCRIPT_TIMEOUT',
    label: '后置脚本超时时间',
    group: 'auth_hook',
    type: 'duration',
    description: '后置脚本允许执行的最大时长（支持如 5m、10m、30m）。',
    presets: ['5m', '10m', '30m'],
    getValue: () => formatMsDuration(config.POST_SCRIPT_TIMEOUT),
    validate: validateDuration,
  },
  {
    key: 'POST_SCRIPT_WAIT',
    label: '等待后置脚本完成',
    group: 'auth_hook',
    type: 'boolean',
    description: '开启后爬虫会等待脚本执行完再结束任务。',
    getValue: () => String(config.POST_SCRIPT_WAIT),
  },
  {
    key: 'POST_SCRIPT_INHERIT_PROXY',
    label: '后置脚本继承代理',
    group: 'auth_hook',
    type: 'boolean',
    description: '是否将 HTTP_PROXY 环境变量传递给后置脚本。',
    getValue: () => String(config.POST_SCRIPT_INHERIT_PROXY),
  },
  {
    key: 'HTTP_PROXY',
    label: 'HTTP 网络代理',
    group: 'auth_hook',
    type: 'text',
    sensitive: true,
    description: 'Telegram 机器人及通知请求的代理地址（如 http://127.0.0.1:7890），留空不使用代理。',
    allowClear: true,
    getValue: () => config.HTTP_PROXY || '',
    formatValue: v => (v ? v : '未配置'),
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'TELEGRAM_API_BASE',
    label: 'Telegram API 反代地址',
    group: 'auth_hook',
    type: 'text',
    description: '自定义 Telegram API 地址（如反代域名），清空将恢复默认 https://api.telegram.org。',
    presets: ['https://api.telegram.org'],
    allowClear: true,
    getValue: () => config.TELEGRAM_API_BASE || 'https://api.telegram.org',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },

  // --- 6. 通知渠道 ---
  {
    key: 'DINGTALK_WEBHOOK',
    label: '钉钉机器人 Webhook',
    group: 'notify',
    type: 'text',
    description: '钉钉群自定义机器人 Webhook 地址，留空禁用。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.DINGTALK_WEBHOOK || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'DINGTALK_SECRET',
    label: '钉钉加签密钥',
    group: 'notify',
    type: 'text',
    description: '钉钉机器人安全设置中的加签 Secret（可选）。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.DINGTALK_SECRET || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'WECHAT_WORK_WEBHOOK',
    label: '企业微信 Webhook',
    group: 'notify',
    type: 'text',
    description: '企业微信群机器人 Webhook 地址，留空禁用。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.WECHAT_WORK_WEBHOOK || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'FEISHU_WEBHOOK',
    label: '飞书机器人 Webhook',
    group: 'notify',
    type: 'text',
    description: '飞书群机器人 Webhook 地址，留空禁用。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.FEISHU_WEBHOOK || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'FEISHU_SECRET',
    label: '飞书加签密钥',
    group: 'notify',
    type: 'text',
    description: '飞书机器人签名校验密钥（可选）。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.FEISHU_SECRET || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'LARK_WEBHOOK',
    label: 'Lark 机器人 Webhook',
    group: 'notify',
    type: 'text',
    description: 'Lark (飞书国际版) 机器人 Webhook 地址，留空禁用。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.LARK_WEBHOOK || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
  {
    key: 'LARK_SECRET',
    label: 'Lark 加签密钥',
    group: 'notify',
    type: 'text',
    description: 'Lark 机器人签名校验密钥（可选）。',
    allowClear: true,
    sensitive: true,
    getValue: () => config.LARK_SECRET || '',
    validate: v => ({ valid: true, normalized: v.trim() }),
  },
];

export function getEnvFieldsByGroup(group: EnvGroupId): { field: EnvFieldSchema; index: number }[] {
  const result: { field: EnvFieldSchema; index: number }[] = [];
  ENV_FIELDS.forEach((field, index) => {
    if (field.group === group) {
      result.push({ field, index });
    }
  });
  return result;
}
