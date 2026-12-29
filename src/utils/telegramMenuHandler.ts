import { config, getMediaDownloadSummary } from '../config';
import { escapeHtml } from './htmlHelper';
import { writeEnv } from './envHelper';
import {
  readUsers,
  addUser,
  deleteUser,
  commentUser,
  setUserCursor,
  setUserEndDate,
  isUserListFile,
  getUserFilePath,
  getCrawlModeSummary,
  getTodayString,
  formatCursorDateStr,
  isDateOrTimestamp,
} from './userFileHelper';
import {
  ENV_FIELDS,
  ENV_GROUPS,
  EnvGroupId,
  EnvFieldSchema,
  getEnvFieldsByGroup,
} from './telegramMenuSchema';
import * as path from 'path';

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export type InlineKeyboardMarkup = InlineKeyboardButton[][];

export interface PendingInputState {
  action: 'env_set' | 'user_add' | 'user_cursor' | 'user_enddate';
  fieldIndex?: number;
  uid?: string;
  page?: number;
  menuMessageId: number;
  promptMessageId?: number;
  expiresAt: number;
}

export interface TelegramBotBridge {
  isCrawling: () => boolean;
  isLoggingIn: () => boolean;
  sendMenuMessage: (text: string, keyboard: InlineKeyboardMarkup, parseMode?: 'HTML' | 'Markdown') => Promise<number | null>;
  editMenuMessage: (messageId: number, text: string, keyboard: InlineKeyboardMarkup, parseMode?: 'HTML' | 'Markdown') => Promise<boolean>;
  deleteMessage: (messageId: number) => Promise<void>;
  answerCallback: (callbackQueryId: string, text?: string, showAlert?: boolean) => Promise<void>;
  sendText: (text: string, parseMode?: 'HTML' | 'Markdown') => Promise<void>;
  reloadScheduler: () => void;
  triggerStatus: () => Promise<void>;
  triggerRun: () => Promise<void>;
  triggerStop: () => Promise<void>;
  triggerLogin: () => Promise<void>;
  triggerHelp: () => Promise<void>;
  triggerProfile: (uid: string) => Promise<void>;
}

const INPUT_TTL_MS = 3 * 60 * 1000;
const USERS_PER_PAGE = 6;

export class TelegramMenuHandler {
  private static pendingInput: PendingInputState | null = null;

  static hasPendingInput(): boolean {
    if (!this.pendingInput) return false;
    if (Date.now() > this.pendingInput.expiresAt) {
      this.pendingInput = null;
      return false;
    }
    return true;
  }

  static async clearPendingInput(bridge?: TelegramBotBridge): Promise<boolean> {
    const hadPending = this.hasPendingInput();
    const promptId = this.pendingInput?.promptMessageId;
    this.pendingInput = null;
    if (bridge && promptId) {
      await bridge.deleteMessage(promptId);
    }
    return hadPending;
  }

  // --- 主菜单 ---

  static async showMainMenu(bridge: TelegramBotBridge, editMessageId?: number): Promise<void> {
    const crawlInfo = getCrawlModeSummary();
    const text =
      `🎛️ <b>微博爬虫控制面板</b>\n\n` +
      `• <b>爬取状态</b>: ${bridge.isCrawling() ? '🔄 运行中' : '💤 空闲'}\n` +
      `• <b>监控博主</b>: ${escapeHtml(crawlInfo.bloggerStats)}\n` +
      `• <b>抓取模式</b>: ${escapeHtml(crawlInfo.modeDesc)}\n` +
      `• <b>定时同步</b>: ${config.SCHEDULE_CRAWL_TIME ? `北京时间 ${escapeHtml(config.SCHEDULE_CRAWL_TIME)}` : '未配置'}\n` +
      `• <b>媒体下载</b>: ${escapeHtml(getMediaDownloadSummary())}`;

    const keyboard: InlineKeyboardMarkup = [
      [
        bridge.isCrawling()
          ? { text: '🛑 停止当前任务', callback_data: 'm:stop' }
          : { text: '🚀 立即增量同步', callback_data: 'm:run' },
        { text: '📊 运行状态', callback_data: 'm:status' },
      ],
      [
        { text: '📋 配置总览', callback_data: 'e:view' },
        { text: '⚙️ 修改配置', callback_data: 'e:grp' },
      ],
      [
        { text: '👥 博主管理', callback_data: 'u:l:0' },
        { text: '🔐 登录检查', callback_data: 'm:login' },
      ],
      [{ text: '❓ 指令手册', callback_data: 'm:help' }],
    ];

    if (editMessageId) {
      await bridge.editMenuMessage(editMessageId, text, keyboard, 'HTML');
    } else {
      await bridge.sendMenuMessage(text, keyboard, 'HTML');
    }
  }

  static async showEnvOverview(bridge: TelegramBotBridge, editMessageId?: number): Promise<void> {
    const crawlInfo = getCrawlModeSummary();
    const b = (flag: boolean) => (flag ? '✅' : '❌');
    const formatDuration = (ms: number) => {
      if (ms >= 3600000 && ms % 3600000 === 0) return `${ms / 3600000}h`;
      if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000}m`;
      if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
      return `${ms}ms`;
    };

    const sections: string[] = [
      `📋 <b>当前生效配置总览</b>\n` +
        `👥 <b>监控博主</b>: ${escapeHtml(crawlInfo.bloggerStats)} (${escapeHtml(crawlInfo.usersDesc)})\n` +
        `🧭 <b>抓取模式</b>: ${escapeHtml(crawlInfo.modeDesc)}`,

      `🕷️ <b>抓取与评论</b>\n<blockquote expandable>` +
        `• 博文范围：<code>${config.ONLY_ORIGINAL ? '仅原创' : '全量 (原创+转发)'}</code>　|　评论区：${b(config.SCRAPE_COMMENTS)} ${config.SCRAPE_COMMENTS ? '开启' : '关闭'}\n` +
        `• 评论上限：<code>${config.MAX_COMMENTS_PER_POST === 0 ? '不限' : config.MAX_COMMENTS_PER_POST}</code>（${config.COMMENT_FLOW === 1 ? '按时间' : '按热度'}排序）\n` +
        `• 楼中楼上限：<code>${config.MAX_SUB_COMMENTS_PER_COMMENT === 0 ? '跟随上限' : config.MAX_SUB_COMMENTS_PER_COMMENT}</code>　|　分批阈值：<code>${config.COMMENT_CHUNKING_THRESHOLD === 0 ? '关闭' : config.COMMENT_CHUNKING_THRESHOLD}</code>\n` +
        `• 请求延迟：<code>${config.REQUEST_DELAY_MIN} ~ ${config.REQUEST_DELAY_MAX} ms</code>` +
        `</blockquote>`,

      `🖼️ <b>媒体下载</b>（并发：<code>${config.CONCURRENT_DOWNLOADS}</code>）\n<blockquote expandable>` +
        `• 原创：${b(config.DOWNLOAD_ORIGINAL_IMAGES)} 图　${b(config.DOWNLOAD_ORIGINAL_VIDEOS)} 视　${b(config.DOWNLOAD_ORIGINAL_LIVEPHOTOS)} 实况　${b(config.DOWNLOAD_ORIGINAL_AUDIOS)} 音\n` +
        `• 转发：${b(config.DOWNLOAD_RETWEET_IMAGES)} 图　${b(config.DOWNLOAD_RETWEET_VIDEOS)} 视　${b(config.DOWNLOAD_RETWEET_LIVEPHOTOS)} 实况　${b(config.DOWNLOAD_RETWEET_AUDIOS)} 音\n` +
        `• 评论区图片：${b(config.DOWNLOAD_COMMENT_MEDIA)} ${config.DOWNLOAD_COMMENT_MEDIA ? '开启' : '关闭'}` +
        `</blockquote>`,

      `⏰ <b>定时与范围</b>\n<blockquote expandable>` +
        `• 数据源：<code>${escapeHtml(config.USER_ID_LIST)}</code>　|　${b(config.DAEMON_MODE)} 守护模式\n` +
        `• 定时同步：<code>${escapeHtml(config.SCHEDULE_CRAWL_TIME || '未配置')}</code>\n` +
        `• 评论回访：${b(config.AUTO_UPDATE_COMMENTS)} ${config.AUTO_UPDATE_COMMENTS ? '开启' : '关闭'}（${config.COMMENT_UPDATE_SCHEDULE_MODE === 'standalone' ? `独立 ${escapeHtml(config.SCHEDULE_COMMENT_UPDATE_TIME || '未配时间')}` : '紧跟主任务'} | ${config.COMMENT_UPDATE_LOOKBACK_MODE === 'exact_day' ? `单日 ${config.COMMENT_UPDATE_LOOKBACK_DAYS}天前` : `范围 ${config.COMMENT_UPDATE_LOOKBACK_DAYS}天`} | ${escapeHtml(config.COMMENT_UPDATE_MODE)} | 早停 ${config.COMMENT_UPDATE_EARLY_STOP_COUNT} | 冷却 ${config.COMMENT_UPDATE_MIN_INTERVAL_HOURS}h）\n` +
        `• 日期范围：<code>${escapeHtml(config.START_DATE || '不限')}</code> ~ <code>${escapeHtml(config.END_DATE || '动态当天')}</code>（${config.DATE_ORDER === 'desc' ? '倒序' : '正序'}）` +
        `</blockquote>`,

      `💾 <b>存储与导出</b>\n<blockquote expandable>` +
        `• 本地格式：<code>${escapeHtml(config.SAVE_TYPES.join(',') || '无 (仅入库)')}</code>　|　数据库：<code>${escapeHtml(config.DB_TYPE || '未启用')}</code>\n` +
        `• 连接地址：${b(Boolean(config.DB_URI))} ${config.DB_URI ? '已配置' : '未配置'}　|　SSL：<code>${config.DB_SSL === undefined ? '自动' : config.DB_SSL ? '开启' : '关闭'}</code>　|　严格校验：${b(config.DB_SSL_REJECT_UNAUTHORIZED)}\n` +
        `• 输出目录：<code>${escapeHtml(config.OUTPUT_DIR)}</code>` +
        `</blockquote>`,

      `🔐 <b>登录与脚本</b>\n<blockquote expandable>` +
        `• 登录模式：<code>${escapeHtml(config.LOGIN_MODE)}</code>\n` +
        `• 自动续期：${b(config.WEIBO_SESSION_REFRESH_ENABLED)} ${config.WEIBO_SESSION_REFRESH_ENABLED ? '开启' : '关闭'}（间隔 <code>${escapeHtml(formatDuration(config.WEIBO_SESSION_REFRESH_INTERVAL))}</code> | 保持 ${config.WEIBO_SAVESTATE} 天）\n` +
        `• 网络代理：${b(Boolean(config.HTTP_PROXY))} ${config.HTTP_PROXY ? '已配置' : '未配置'}\n` +
        `• 后置脚本：<code>${escapeHtml(config.POST_SCRIPT_COMMAND || '未配置')}</code>（${escapeHtml(config.POST_SCRIPT_TRIGGER)} | 超时 ${escapeHtml(formatDuration(config.POST_SCRIPT_TIMEOUT))}）\n` +
        `• 脚本选项：${b(config.POST_SCRIPT_WAIT)} 等待完成　|　${b(config.POST_SCRIPT_INHERIT_PROXY)} 继承代理` +
        `</blockquote>`,

      `🔔 <b>通知渠道</b>\n<blockquote expandable>` +
        `• 钉钉：${b(Boolean(config.DINGTALK_WEBHOOK))} ${config.DINGTALK_WEBHOOK ? '已配置' : '未配置'}　|　企业微信：${b(Boolean(config.WECHAT_WORK_WEBHOOK))} ${config.WECHAT_WORK_WEBHOOK ? '已配置' : '未配置'}\n` +
        `• 飞书：${b(Boolean(config.FEISHU_WEBHOOK))} ${config.FEISHU_WEBHOOK ? '已配置' : '未配置'}　|　Lark：${b(Boolean(config.LARK_WEBHOOK))} ${config.LARK_WEBHOOK ? '已配置' : '未配置'}` +
        `</blockquote>`,
    ];

    const text = sections.join('\n\n');

    const keyboard: InlineKeyboardMarkup = [];
    for (let i = 0; i < ENV_GROUPS.length; i += 2) {
      const row: InlineKeyboardButton[] = [
        { text: `✏️ ${ENV_GROUPS[i].title}`, callback_data: `e:g:${ENV_GROUPS[i].id}` },
      ];
      if (ENV_GROUPS[i + 1]) {
        row.push({
          text: `✏️ ${ENV_GROUPS[i + 1].title}`,
          callback_data: `e:g:${ENV_GROUPS[i + 1].id}`,
        });
      }
      keyboard.push(row);
    }
    keyboard.push([
      { text: '⚙️ 配置分类', callback_data: 'e:grp' },
      { text: '🏠 主菜单', callback_data: 'm:main' },
    ]);

    if (editMessageId) {
      await bridge.editMenuMessage(editMessageId, text, keyboard, 'HTML');
    } else {
      await bridge.sendMenuMessage(text, keyboard, 'HTML');
    }
  }

  // --- 环境配置菜单 ---

  static async showEnvGroupsMenu(bridge: TelegramBotBridge, editMessageId?: number): Promise<void> {
    const text =
      `⚙️ <b>环境变量配置 (.env)</b>\n\n` +
      `请选择要修改的配置分类（修改后立即写入 .env 并热重载）：\n` +
      `<i>注：Bot Token、Chat ID、数据库 URI 等敏感连接参数为防失联已隐藏，请通过终端修改。</i>`;

    const keyboard: InlineKeyboardMarkup = [
      [{ text: '📋 查看全部当前生效配置（总览）', callback_data: 'e:view' }],
    ];
    for (let i = 0; i < ENV_GROUPS.length; i += 2) {
      const row: InlineKeyboardButton[] = [
        { text: `${ENV_GROUPS[i].icon} ${ENV_GROUPS[i].title}`, callback_data: `e:g:${ENV_GROUPS[i].id}` },
      ];
      if (ENV_GROUPS[i + 1]) {
        row.push({
          text: `${ENV_GROUPS[i + 1].icon} ${ENV_GROUPS[i + 1].title}`,
          callback_data: `e:g:${ENV_GROUPS[i + 1].id}`,
        });
      }
      keyboard.push(row);
    }
    keyboard.push([{ text: '🔙 返回主菜单', callback_data: 'm:main' }]);

    if (editMessageId) {
      await bridge.editMenuMessage(editMessageId, text, keyboard, 'HTML');
    } else {
      await bridge.sendMenuMessage(text, keyboard, 'HTML');
    }
  }

  private static formatFieldDisplayValue(field: EnvFieldSchema): string {
    const raw = field.getValue();
    if (field.sensitive) {
      return raw ? '已配置 (******)' : '未配置';
    }
    if (field.formatValue) {
      return field.formatValue(raw);
    }
    if (field.type === 'boolean') {
      return raw === 'true' ? '✅ 开启' : '❌ 关闭';
    }
    return raw || '未设置';
  }

  private static async showEnvGroupFields(
    bridge: TelegramBotBridge,
    groupId: EnvGroupId,
    messageId: number
  ): Promise<void> {
    const group = ENV_GROUPS.find(g => g.id === groupId);
    if (!group) return;

    const items = getEnvFieldsByGroup(groupId);
    let text = `${group.icon} <b>${group.title}</b>\n\n`;
    const keyboard: InlineKeyboardMarkup = [];

    for (const { field, index } of items) {
      const valText = this.formatFieldDisplayValue(field);
      text += `• <b>${escapeHtml(field.label)}</b> (<code>${field.key}</code>): <code>${escapeHtml(valText)}</code>\n`;

      if (field.type === 'boolean') {
        if (field.formatValue) {
          keyboard.push([{ text: `🔄 ${field.label}: ${valText}（切换）`, callback_data: `e:t:${index}` }]);
        } else {
          const icon = field.getValue() === 'true' ? '✅' : '❌';
          keyboard.push([{ text: `${icon} ${field.label}（点击切换）`, callback_data: `e:t:${index}` }]);
        }
      } else {
        keyboard.push([{ text: `✏️ ${field.label}: ${valText}`, callback_data: `e:f:${index}` }]);
      }
    }

    keyboard.push([
      { text: '🔙 返回分类', callback_data: 'e:grp' },
      { text: '🏠 主菜单', callback_data: 'm:main' },
    ]);

    await bridge.editMenuMessage(messageId, text, keyboard, 'HTML');
  }

  private static async showEnvFieldDetail(
    bridge: TelegramBotBridge,
    fieldIndex: number,
    messageId: number
  ): Promise<void> {
    const field = ENV_FIELDS[fieldIndex];
    if (!field) return;

    const valText = this.formatFieldDisplayValue(field);
    let text =
      `⚙️ <b>修改配置项：${escapeHtml(field.label)}</b>\n\n` +
      `• <b>变量名</b>: <code>${field.key}</code>\n` +
      `• <b>当前值</b>: <code>${escapeHtml(valText)}</code>\n` +
      `• <b>说明</b>: ${escapeHtml(field.description)}`;

    if (field.warnWhenCrawling && bridge.isCrawling()) {
      text += `\n\n⚠️ <b>注意</b>：当前爬虫正在运行中，修改此项建议在任务结束后生效。`;
    }

    const keyboard: InlineKeyboardMarkup = [];

    if (field.type === 'enum' && field.options) {
      const currentVal = field.getValue();
      for (let i = 0; i < field.options.length; i += 2) {
        const row: InlineKeyboardButton[] = [];
        for (const optIdx of [i, i + 1]) {
          const opt = field.options[optIdx];
          if (!opt) continue;
          const mark = opt.value === currentVal ? '🔘 ' : '';
          row.push({ text: `${mark}${opt.label}`, callback_data: `e:s:${fieldIndex}:${optIdx}` });
        }
        keyboard.push(row);
      }
    } else if (field.type === 'multiselect' && field.options) {
      const activeSet = new Set(
        field
          .getValue()
          .split(',')
          .map(s => s.trim().toLowerCase())
          .filter(Boolean)
      );
      const row: InlineKeyboardButton[] = field.options.map((opt, optIdx) => {
        const checked = activeSet.has(opt.value.toLowerCase());
        return {
          text: `${checked ? '☑️' : '⬜'} ${opt.label}`,
          callback_data: `e:ms:${fieldIndex}:${optIdx}`,
        };
      });
      keyboard.push(row);
    } else {
      // 数值 / 文本 / 日期 / 时长：提供快捷预设 + 手动输入入口
      if (field.presets && field.presets.length > 0) {
        const row: InlineKeyboardButton[] = [];
        field.presets.forEach((preset, pIdx) => {
          row.push({ text: preset, callback_data: `e:p:${fieldIndex}:${pIdx}` });
          if (row.length === 3) {
            keyboard.push([...row]);
            row.length = 0;
          }
        });
        if (row.length > 0) keyboard.push(row);
      }

      const actionRow: InlineKeyboardButton[] = [
        { text: '⌨️ 手动输入新值', callback_data: `e:in:${fieldIndex}` },
      ];
      if (field.allowClear) {
        actionRow.push({ text: '🗑️ 清空此项', callback_data: `e:clr:${fieldIndex}` });
      }
      keyboard.push(actionRow);
    }

    keyboard.push([
      { text: '🔙 返回上级', callback_data: `e:g:${field.group}` },
      { text: '🏠 主菜单', callback_data: 'm:main' },
    ]);

    await bridge.editMenuMessage(messageId, text, keyboard, 'HTML');
  }

  // --- 博主管理菜单 ---

  static async showUsersMenu(bridge: TelegramBotBridge, page = 0, editMessageId?: number): Promise<void> {
    if (!isUserListFile()) {
      const text =
        `👥 <b>博主管理</b>\n\n` +
        `当前 <code>USER_ID_LIST</code> 为直接指定 UID 模式：<code>${escapeHtml(config.USER_ID_LIST)}</code>。\n` +
        `如需通过菜单动态增删博主与设置时间游标，请先切换为 <code>userid.txt</code> 文件模式。`;

      const keyboard: InlineKeyboardMarkup = [
        [{ text: '📄 一键切换为 userid.txt 模式', callback_data: 'u:swtxt' }],
        [{ text: '🔙 返回主菜单', callback_data: 'm:main' }],
      ];

      if (editMessageId) {
        await bridge.editMenuMessage(editMessageId, text, keyboard, 'HTML');
      } else {
        await bridge.sendMenuMessage(text, keyboard, 'HTML');
      }
      return;
    }

    const allEntries = readUsers().filter(u => u.uid);
    const total = allEntries.length;
    const totalPages = Math.max(1, Math.ceil(total / USERS_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = safePage * USERS_PER_PAGE;
    const pageItems = allEntries.slice(startIdx, startIdx + USERS_PER_PAGE);

    const fileName = path.basename(getUserFilePath());
    let text = `👥 <b>博主列表管理</b> (<code>${escapeHtml(fileName)}</code>)\n`;
    text += `共 <b>${total}</b> 位博主（第 ${safePage + 1}/${totalPages} 页），点击博主可管理游标或启停：\n\n`;

    if (pageItems.length === 0) {
      text += `<i>暂无博主记录，请点击下方“添加博主”。</i>`;
    } else {
      pageItems.forEach((u, idx) => {
        const status = u.isCommented ? '🔴' : '🟢';
        const cursor = u.cursor || '无';
        const end = u.endDate ? ` → ${u.endDate}` : '';
        text += `${startIdx + idx + 1}. ${status} <b>${escapeHtml(u.name || '未命名')}</b> (<code>${u.uid}</code>) | 游标: ${escapeHtml(cursor)}${escapeHtml(end)}\n`;
      });
    }

    const keyboard: InlineKeyboardMarkup = [];
    for (const u of pageItems) {
      const icon = u.isCommented ? '🔴' : '🟢';
      const label = `${icon} ${u.name || u.uid} (${u.uid})`;
      keyboard.push([{ text: label, callback_data: `u:d:${u.uid}:${safePage}` }]);
    }

    if (totalPages > 1) {
      const navRow: InlineKeyboardButton[] = [];
      if (safePage > 0) {
        navRow.push({ text: '⬅️ 上一页', callback_data: `u:l:${safePage - 1}` });
      }
      navRow.push({ text: `${safePage + 1}/${totalPages}`, callback_data: `u:l:${safePage}` });
      if (safePage < totalPages - 1) {
        navRow.push({ text: '下一页 ➡️', callback_data: `u:l:${safePage + 1}` });
      }
      keyboard.push(navRow);
    }

    keyboard.push([
      { text: '➕ 添加博主', callback_data: `u:add:${safePage}` },
      { text: '🔙 返回主菜单', callback_data: 'm:main' },
    ]);

    if (editMessageId) {
      await bridge.editMenuMessage(editMessageId, text, keyboard, 'HTML');
    } else {
      await bridge.sendMenuMessage(text, keyboard, 'HTML');
    }
  }

  private static async showUserDetail(
    bridge: TelegramBotBridge,
    uid: string,
    page: number,
    messageId: number,
    confirmDelete = false
  ): Promise<void> {
    const user = readUsers().find(u => u.uid === uid);
    if (!user) {
      await this.showUsersMenu(bridge, page, messageId);
      return;
    }

    const statusText = user.isCommented ? '🔴 已禁用（跳过抓取）' : '🟢 已启用';
    const text =
      `👤 <b>博主管理详情</b>\n\n` +
      `• <b>昵称</b>: ${escapeHtml(user.name || '未命名')}\n` +
      `• <b>UID</b>: <code>${uid}</code>\n` +
      `• <b>状态</b>: ${statusText}\n` +
      `• <b>起始游标</b>: <code>${escapeHtml(user.cursor || '无 (全量/遵循全局)')}</code>\n` +
      `• <b>结束时间</b>: <code>${escapeHtml(user.endDate || '无 (动态今天/全局)')}</code>`;

    const keyboard: InlineKeyboardMarkup = [
      [
        {
          text: user.isCommented ? '🟢 启用该博主' : '🔴 禁用该博主',
          callback_data: `u:tg:${uid}:${page}`,
        },
        { text: '👤 获取/刷新档案', callback_data: `u:prof:${uid}:${page}` },
      ],
      [
        { text: '📅 设起始游标', callback_data: `u:c:${uid}:${page}` },
        { text: '🏁 设结束时间', callback_data: `u:ed:${uid}:${page}` },
      ],
    ];

    if (confirmDelete) {
      keyboard.push([
        { text: '⚠️ 确认删除该博主', callback_data: `u:delc:${uid}:${page}` },
        { text: '❌ 取消删除', callback_data: `u:d:${uid}:${page}` },
      ]);
    } else {
      keyboard.push([{ text: '🗑️ 从列表删除', callback_data: `u:del:${uid}:${page}` }]);
    }

    keyboard.push([
      { text: '🔙 返回博主列表', callback_data: `u:l:${page}` },
      { text: '🏠 主菜单', callback_data: 'm:main' },
    ]);

    await bridge.editMenuMessage(messageId, text, keyboard, 'HTML');
  }

  private static async showUserDateMenu(
    bridge: TelegramBotBridge,
    uid: string,
    page: number,
    mode: 'cursor' | 'enddate',
    messageId: number
  ): Promise<void> {
    const user = readUsers().find(u => u.uid === uid);
    if (!user) {
      await this.showUsersMenu(bridge, page, messageId);
      return;
    }

    const isCursor = mode === 'cursor';
    const title = isCursor ? '起始游标 (cursor)' : '结束时间 (endDate)';
    const curVal = isCursor ? user.cursor : user.endDate;

    const text =
      `📅 <b>设置 ${title}</b>\n\n` +
      `• <b>博主</b>: ${escapeHtml(user.name || '未命名')} (<code>${uid}</code>)\n` +
      `• <b>当前值</b>: <code>${escapeHtml(curVal || '未设置')}</code>\n\n` +
      `可点击下方快捷按钮，或选择“手动输入日期”回复 <code>YYYY-MM-DD</code>：`;

    const prefix = isCursor ? 'u:c' : 'u:ed';
    const keyboard: InlineKeyboardMarkup = [
      [
        { text: '📆 设为今天', callback_data: `${prefix}t:${uid}:${page}` },
        { text: '🧹 清空日期', callback_data: `${prefix}c:${uid}:${page}` },
      ],
      [{ text: '⌨️ 手动输入日期', callback_data: `${prefix}i:${uid}:${page}` }],
      [{ text: '🔙 返回博主详情', callback_data: `u:d:${uid}:${page}` }],
    ];

    await bridge.editMenuMessage(messageId, text, keyboard, 'HTML');
  }

  // --- Callback Query 路由处理 ---

  static async handleCallbackQuery(bridge: TelegramBotBridge, callbackQuery: any): Promise<void> {
    const queryId = callbackQuery.id;
    const data: string = callbackQuery.data || '';
    const messageId: number | undefined = callbackQuery.message?.message_id;

    if (!messageId) {
      await bridge.answerCallback(queryId);
      return;
    }

    // 点击任意按钮时，取消未完成的等待输入状态（取消按钮本身也走这里）
    if (this.pendingInput && data !== 'm:cancel') {
      if (this.pendingInput.promptMessageId) {
        await bridge.deleteMessage(this.pendingInput.promptMessageId);
      }
      this.pendingInput = null;
    }

    try {
      // 1. 取消当前输入
      if (data === 'm:cancel') {
        if (this.pendingInput?.promptMessageId) {
          await bridge.deleteMessage(this.pendingInput.promptMessageId);
        } else {
          await bridge.deleteMessage(messageId);
        }
        this.pendingInput = null;
        await bridge.answerCallback(queryId, '已取消输入');
        return;
      }

      // 2. 主菜单与快捷触发
      if (data === 'm:main') {
        await this.showMainMenu(bridge, messageId);
        await bridge.answerCallback(queryId);
        return;
      }
      if (data === 'm:status') {
        await bridge.answerCallback(queryId);
        await bridge.triggerStatus();
        return;
      }
      if (data === 'm:run') {
        await bridge.answerCallback(queryId, '正在处理增量同步请求...');
        await bridge.triggerRun();
        return;
      }
      if (data === 'm:stop') {
        await bridge.answerCallback(queryId, '正在发送停止指令...');
        await bridge.triggerStop();
        return;
      }
      if (data === 'm:login') {
        await bridge.answerCallback(queryId, '正在检查登录状态...');
        await bridge.triggerLogin();
        return;
      }
      if (data === 'm:help') {
        await bridge.answerCallback(queryId);
        await bridge.triggerHelp();
        return;
      }

      // 3. .env 配置菜单路由
      if (data === 'e:view') {
        await this.showEnvOverview(bridge, messageId);
        await bridge.answerCallback(queryId);
        return;
      }

      if (data === 'e:grp') {
        await this.showEnvGroupsMenu(bridge, messageId);
        await bridge.answerCallback(queryId);
        return;
      }

      if (data.startsWith('e:g:')) {
        const groupId = data.slice(4) as EnvGroupId;
        await this.showEnvGroupFields(bridge, groupId, messageId);
        await bridge.answerCallback(queryId);
        return;
      }

      if (data.startsWith('e:t:')) {
        const idx = parseInt(data.slice(4), 10);
        const field = ENV_FIELDS[idx];
        if (!field || field.type !== 'boolean') {
          await bridge.answerCallback(queryId, '配置项无效', true);
          return;
        }
        const nextVal = field.getValue() === 'true' ? 'false' : 'true';
        this.applyEnvChange(bridge, field, nextVal);
        await this.showEnvGroupFields(bridge, field.group, messageId);
        await bridge.answerCallback(queryId, `已更新 ${field.key} = ${nextVal}`);
        return;
      }

      if (data.startsWith('e:f:')) {
        const idx = parseInt(data.slice(4), 10);
        await this.showEnvFieldDetail(bridge, idx, messageId);
        await bridge.answerCallback(queryId);
        return;
      }

      if (data.startsWith('e:s:')) {
        const [, , idxStr, optIdxStr] = data.split(':');
        const idx = parseInt(idxStr, 10);
        const optIdx = parseInt(optIdxStr, 10);
        const field = ENV_FIELDS[idx];
        const opt = field?.options?.[optIdx];
        if (!field || !opt) {
          await bridge.answerCallback(queryId, '选项无效', true);
          return;
        }
        this.applyEnvChange(bridge, field, opt.value);
        await this.showEnvFieldDetail(bridge, idx, messageId);
        await bridge.answerCallback(queryId, `已设置 ${field.key} = ${opt.value || '空'}`);
        return;
      }

      if (data.startsWith('e:ms:')) {
        const [, , idxStr, optIdxStr] = data.split(':');
        const idx = parseInt(idxStr, 10);
        const optIdx = parseInt(optIdxStr, 10);
        const field = ENV_FIELDS[idx];
        const opt = field?.options?.[optIdx];
        if (!field || !opt || !field.options) {
          await bridge.answerCallback(queryId, '选项无效', true);
          return;
        }
        const current = new Set(
          field
            .getValue()
            .split(',')
            .map(s => s.trim().toLowerCase())
            .filter(Boolean)
        );
        const val = opt.value.toLowerCase();
        if (current.has(val)) {
          current.delete(val);
        } else {
          current.add(val);
        }
        // 保持 schema 中定义的顺序
        const ordered = field.options.map(o => o.value).filter(v => current.has(v.toLowerCase()));
        const nextVal = ordered.join(',');
        this.applyEnvChange(bridge, field, nextVal);
        await this.showEnvFieldDetail(bridge, idx, messageId);
        await bridge.answerCallback(queryId, `已更新 ${field.key} = ${nextVal || '无'}`);
        return;
      }

      if (data.startsWith('e:p:')) {
        const [, , idxStr, pIdxStr] = data.split(':');
        const idx = parseInt(idxStr, 10);
        const pIdx = parseInt(pIdxStr, 10);
        const field = ENV_FIELDS[idx];
        const presetVal = field?.presets?.[pIdx];
        if (!field || presetVal === undefined) {
          await bridge.answerCallback(queryId, '预设值无效', true);
          return;
        }
        this.applyEnvChange(bridge, field, presetVal);
        await this.showEnvFieldDetail(bridge, idx, messageId);
        await bridge.answerCallback(queryId, `已设置 ${field.key} = ${presetVal}`);
        return;
      }

      if (data.startsWith('e:clr:')) {
        const idx = parseInt(data.slice(6), 10);
        const field = ENV_FIELDS[idx];
        if (!field || !field.allowClear) {
          await bridge.answerCallback(queryId, '该项不支持清空', true);
          return;
        }
        this.applyEnvChange(bridge, field, '');
        await this.showEnvFieldDetail(bridge, idx, messageId);
        await bridge.answerCallback(queryId, `已清空 ${field.key}`);
        return;
      }

      if (data.startsWith('e:in:')) {
        const idx = parseInt(data.slice(5), 10);
        const field = ENV_FIELDS[idx];
        if (!field) {
          await bridge.answerCallback(queryId, '配置项无效', true);
          return;
        }
        const promptText =
          `⌨️ <b>请输入 ${escapeHtml(field.label)} (<code>${field.key}</code>) 的新值：</b>\n\n` +
          `<i>${escapeHtml(field.description)}</i>\n` +
          `请直接回复一条消息提交（3 分钟内有效）。`;
        const promptMsgId = await bridge.sendMenuMessage(
          promptText,
          [[{ text: '❌ 取消输入', callback_data: 'm:cancel' }]],
          'HTML'
        );
        this.pendingInput = {
          action: 'env_set',
          fieldIndex: idx,
          menuMessageId: messageId,
          promptMessageId: promptMsgId || undefined,
          expiresAt: Date.now() + INPUT_TTL_MS,
        };
        await bridge.answerCallback(queryId);
        return;
      }

      // 4. 博主管理菜单路由
      if (data === 'u:swtxt') {
        writeEnv('USER_ID_LIST', 'userid.txt');
        await this.showUsersMenu(bridge, 0, messageId);
        await bridge.answerCallback(queryId, '已切换为 userid.txt 模式');
        return;
      }

      if (data.startsWith('u:l:')) {
        const page = parseInt(data.slice(4), 10) || 0;
        await this.showUsersMenu(bridge, page, messageId);
        await bridge.answerCallback(queryId);
        return;
      }

      if (data.startsWith('u:add:')) {
        const page = parseInt(data.slice(6), 10) || 0;
        const promptText =
          `➕ <b>添加博主</b>\n\n` +
          `请直接回复博主的 <b>UID</b> 和 <b>昵称</b>（空格分隔），例如：\n` +
          `<code>1234567890 科技小侦探</code>\n\n` +
          `<i>只发 UID 也可以，昵称将默认为“未命名”。</i>`;
        const promptMsgId = await bridge.sendMenuMessage(
          promptText,
          [[{ text: '❌ 取消添加', callback_data: 'm:cancel' }]],
          'HTML'
        );
        this.pendingInput = {
          action: 'user_add',
          page,
          menuMessageId: messageId,
          promptMessageId: promptMsgId || undefined,
          expiresAt: Date.now() + INPUT_TTL_MS,
        };
        await bridge.answerCallback(queryId);
        return;
      }

      // 其余 u:<op>:<uid>:<page> 路由
      const uParts = data.split(':');
      if (uParts[0] === 'u' && uParts.length >= 4) {
        const op = uParts[1];
        const uid = uParts[2];
        const page = parseInt(uParts[3], 10) || 0;

        if (op === 'd') {
          await this.showUserDetail(bridge, uid, page, messageId, false);
          await bridge.answerCallback(queryId);
          return;
        }
        if (op === 'tg') {
          const user = readUsers().find(u => u.uid === uid);
          if (user) {
            const nextDisabled = !user.isCommented;
            commentUser(uid, nextDisabled);
            await this.showUserDetail(bridge, uid, page, messageId, false);
            await bridge.answerCallback(queryId, nextDisabled ? '已禁用该博主' : '已启用该博主');
          } else {
            await bridge.answerCallback(queryId, '未找到该博主', true);
          }
          return;
        }
        if (op === 'prof') {
          await bridge.answerCallback(queryId, '开始获取博主档案...');
          await bridge.triggerProfile(uid);
          return;
        }
        if (op === 'del') {
          await this.showUserDetail(bridge, uid, page, messageId, true);
          await bridge.answerCallback(queryId);
          return;
        }
        if (op === 'delc') {
          const ok = deleteUser(uid);
          await this.showUsersMenu(bridge, page, messageId);
          await bridge.answerCallback(queryId, ok ? `已删除博主 ${uid}` : '未找到该博主');
          return;
        }
        if (op === 'c') {
          await this.showUserDateMenu(bridge, uid, page, 'cursor', messageId);
          await bridge.answerCallback(queryId);
          return;
        }
        if (op === 'ed') {
          await this.showUserDateMenu(bridge, uid, page, 'enddate', messageId);
          await bridge.answerCallback(queryId);
          return;
        }
        if (op === 'ct') {
          const today = getTodayString();
          setUserCursor(uid, today);
          await this.showUserDetail(bridge, uid, page, messageId);
          await bridge.answerCallback(queryId, `起始游标已设为 ${today}`);
          return;
        }
        if (op === 'cc') {
          setUserCursor(uid, '');
          await this.showUserDetail(bridge, uid, page, messageId);
          await bridge.answerCallback(queryId, '已清空起始游标');
          return;
        }
        if (op === 'edt') {
          const today = getTodayString();
          setUserEndDate(uid, today);
          await this.showUserDetail(bridge, uid, page, messageId);
          await bridge.answerCallback(queryId, `结束时间已设为 ${today}`);
          return;
        }
        if (op === 'edc') {
          setUserEndDate(uid, '');
          await this.showUserDetail(bridge, uid, page, messageId);
          await bridge.answerCallback(queryId, '已清空结束时间');
          return;
        }
        if (op === 'ci' || op === 'edi') {
          const isCursor = op === 'ci';
          const promptText =
            `📅 <b>请输入博主 <code>${uid}</code> 的${isCursor ? '起始游标' : '结束时间'}：</b>\n\n` +
            `支持格式：<code>YYYY-MM-DD</code>（例如 <code>2026-01-01</code>）${isCursor ? '，或带时间 <code>YYYY-MM-DDTHH:mm:ss</code>' : ''}。`;
          const promptMsgId = await bridge.sendMenuMessage(
            promptText,
            [[{ text: '❌ 取消输入', callback_data: 'm:cancel' }]],
            'HTML'
          );
          this.pendingInput = {
            action: isCursor ? 'user_cursor' : 'user_enddate',
            uid,
            page,
            menuMessageId: messageId,
            promptMessageId: promptMsgId || undefined,
            expiresAt: Date.now() + INPUT_TTL_MS,
          };
          await bridge.answerCallback(queryId);
          return;
        }
      }

      await bridge.answerCallback(queryId);
    } catch (err: any) {
      await bridge.answerCallback(queryId, `操作失败: ${err.message || err}`, true);
    }
  }

  // --- 待输入文本消息处理 ---

  static async handlePendingTextInput(bridge: TelegramBotBridge, text: string): Promise<boolean> {
    if (!this.hasPendingInput() || !this.pendingInput) {
      return false;
    }

    const state = this.pendingInput;

    if (state.action === 'env_set' && state.fieldIndex !== undefined) {
      const field = ENV_FIELDS[state.fieldIndex];
      if (!field) {
        this.pendingInput = null;
        return false;
      }

      let normalizedVal = text.trim();
      if (field.allowClear && ['clear', 'none', '""', "''"].includes(normalizedVal.toLowerCase())) {
        normalizedVal = '';
      } else if (field.validate) {
        const res = field.validate(normalizedVal);
        if (!res.valid) {
          await bridge.sendText(`⚠️ ${res.error}\n请重新输入，或发送 /cancel 取消。`);
          return true;
        }
        normalizedVal = res.normalized ?? normalizedVal;
      }

      this.applyEnvChange(bridge, field, normalizedVal);
      this.pendingInput = null;
      if (state.promptMessageId) {
        await bridge.deleteMessage(state.promptMessageId);
      }
      await this.showEnvFieldDetail(bridge, state.fieldIndex, state.menuMessageId);
      const displayVal = field.sensitive ? (normalizedVal ? '******' : '空') : (normalizedVal || '空');
      await bridge.sendText(`✅ 已更新 <code>${field.key}</code> = <code>${escapeHtml(displayVal)}</code>`);
      return true;
    }

    if (state.action === 'user_add') {
      const parts = text.trim().split(/\s+/);
      const uid = parts[0];
      const name = parts.slice(1).join(' ') || '未命名';
      if (!uid || !/^\d+$/.test(uid)) {
        await bridge.sendText('⚠️ UID 格式错误（必须为纯数字），请重新输入如 `1234567890 昵称`，或发送 /cancel 取消。', 'Markdown');
        return true;
      }
      addUser(uid, name);
      this.pendingInput = null;
      if (state.promptMessageId) {
        await bridge.deleteMessage(state.promptMessageId);
      }
      await this.showUsersMenu(bridge, state.page || 0, state.menuMessageId);
      await bridge.sendText(`✅ 已添加博主 <b>${escapeHtml(name)}</b> (<code>${uid}</code>)`);
      return true;
    }

    if ((state.action === 'user_cursor' || state.action === 'user_enddate') && state.uid) {
      const trimmed = text.trim();
      const isClear = ['clear', 'none', '""', "''"].includes(trimmed.toLowerCase());
      const isCursor = state.action === 'user_cursor';

      let finalVal = '';
      if (!isClear) {
        if (!isDateOrTimestamp(trimmed)) {
          await bridge.sendText('⚠️ 日期格式错误，请输入 `YYYY-MM-DD`（如 `2026-01-01`），或发送 /cancel 取消。', 'Markdown');
          return true;
        }
        finalVal = isCursor ? trimmed : (formatCursorDateStr(trimmed) || trimmed);
      }

      const ok = isCursor ? setUserCursor(state.uid, finalVal) : setUserEndDate(state.uid, finalVal);
      this.pendingInput = null;
      if (state.promptMessageId) {
        await bridge.deleteMessage(state.promptMessageId);
      }
      if (ok) {
        await this.showUserDetail(bridge, state.uid, state.page || 0, state.menuMessageId);
        await bridge.sendText(
          `✅ 已更新博主 <code>${state.uid}</code> 的${isCursor ? '起始游标' : '结束时间'}为 <code>${escapeHtml(finalVal || '空')}</code>`
        );
      } else {
        await bridge.sendText(`❌ 未找到 UID 为 ${state.uid} 的博主。`);
      }
      return true;
    }

    return false;
  }

  private static applyEnvChange(bridge: TelegramBotBridge, field: EnvFieldSchema, value: string): void {
    writeEnv(field.key, value);
    if (
      field.key === 'SCHEDULE_CRAWL_TIME' ||
      field.key === 'AUTO_UPDATE_COMMENTS' ||
      field.key === 'COMMENT_UPDATE_SCHEDULE_MODE' ||
      field.key === 'SCHEDULE_COMMENT_UPDATE_TIME'
    ) {
      bridge.reloadScheduler();
    } else if (
      field.key === 'WEIBO_SESSION_REFRESH_ENABLED' ||
      field.key === 'WEIBO_SESSION_REFRESH_INTERVAL'
    ) {
      if (config.DAEMON_MODE) {
        const { sessionManager } = require('../auth/SessionManager');
        if (config.WEIBO_SESSION_REFRESH_ENABLED) {
          sessionManager.startKeepAlive();
        } else {
          sessionManager.stopKeepAlive();
        }
      }
    }
  }
}
