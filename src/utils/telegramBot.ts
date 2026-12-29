import { config, getMediaDownloadSummary } from '../config';
import { logger } from './logger';
import { 
  readUsers, 
  addUser, 
  deleteUser, 
  commentUser, 
  setUserCursor, 
  setUserEndDate, 
  getCrawlModeSummary, 
  isUserListFile, 
  getActiveUids, 
  getUserFilePath, 
  getBloggerDisplayName,
  formatCursorDateStr 
} from './userFileHelper';
import { readEnv, writeEnv } from './envHelper';
import { WeiboScraper } from '../scraper/WeiboScraper';
import { closeDb } from '../storage/db';
import { Notifier } from './notifier';
import { AuthManager } from '../auth/AuthManager';
import { deletePostData } from '../storage/deleteUtility';
import * as fs from 'fs';
import * as path from 'path';
import { cleanupActiveHookProcess } from './postScriptRunner';
import { escapeHtml } from './htmlHelper';
import {
  TelegramMenuHandler,
  TelegramBotBridge,
  InlineKeyboardMarkup,
} from './telegramMenuHandler';

export class TelegramBot {
  private static running = false;
  private static isCrawling = false;
  private static isLoggingIn = false;
  private static abortRequested = false;
  private static schedulerTimer: NodeJS.Timeout | null = null;
  private static schedulerRunRegistry = new Set<string>();
  private static activeScraper: WeiboScraper | null = null;

  public static requestAbort(): boolean {
    if (!this.isCrawling && !this.activeScraper) {
      return false;
    }
    this.abortRequested = true;
    if (this.activeScraper && !this.activeScraper.isAborting()) {
      this.activeScraper.requestAbort();
      return true;
    }
    return this.isCrawling;
  }

  public static hasActiveScraper(): boolean {
    return this.activeScraper !== null;
  }

  /**
   * Start the Telegram polling listener loop
   */
  static async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    logger.info("Starting Telegram Bot listener daemon...");
    const crawlInfo = getCrawlModeSummary();

    let welcomeMsg = `🤖 【微博爬虫守护进程已启动】\n\n`;
    welcomeMsg += `• 运行模式: Telegram 交互式守护进程\n`;
    welcomeMsg += `• 监控博主: ${crawlInfo.bloggerStats} (${crawlInfo.usersDesc})\n`;
    welcomeMsg += `• 抓取模式: ${crawlInfo.modeDesc}\n`;
    if (config.SCHEDULE_CRAWL_TIME) {
      welcomeMsg += `• 定时同步: 北京时间 ${config.SCHEDULE_CRAWL_TIME}\n`;
    }
    welcomeMsg += `\n发送 /menu 打开交互面板\n发送 /help 查看指令手册\n发送 /status 查看当前配置与状态。`;
    await Notifier.sendText(welcomeMsg);
    await this.registerBotCommands();

    this.startScheduler();

    let lastUpdateId = 0;

    while (this.running) {
      try {
        const token = config.TELEGRAM_BOT_TOKEN;
        if (!token) {
          logger.error("TELEGRAM_BOT_TOKEN is not configured. Stopping Telegram Bot.");
          this.running = false;
          break;
        }

        const apiBase = config.TELEGRAM_API_BASE || 'https://api.telegram.org';
        const url = `${apiBase}/bot${token}/getUpdates?offset=${lastUpdateId + 1}&timeout=30`;
        const response = await fetch(url, { signal: AbortSignal.timeout(45000) });

        if (response.ok) {
          const data = (await response.json()) as any;
          if (data.ok && data.result && data.result.length > 0) {
            for (const update of data.result) {
              lastUpdateId = update.update_id;
              await this.handleUpdate(update);
            }
          }
        } else {
          logger.error(`Telegram getUpdates failed with status ${response.status}: ${await response.text()}`);
        }
      } catch (err) {
        logger.error("Error in Telegram bot polling loop", err);
      }

      // Delay before next polling request to avoid spamming on error
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  /**
   * Stop the Telegram polling listener loop
   */
  static stop(): void {
    this.running = false;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    cleanupActiveHookProcess();
    logger.info("Telegram Bot listener daemon stopped.");
  }

  /**
   * Process incoming updates
   */
  private static async handleUpdate(update: any): Promise<void> {
    if (update.callback_query) {
      const cq = update.callback_query;
      const cqChatId = cq.message?.chat?.id?.toString() || cq.from?.id?.toString();
      if (!cqChatId || cqChatId !== config.TELEGRAM_CHAT_ID) {
        logger.warn(`Unauthorized callback_query from Chat ID: ${cqChatId || 'unknown'}`);
        await this.answerCallback(cq.id, '❌ 未经授权的访问', true);
        return;
      }
      await TelegramMenuHandler.handleCallbackQuery(this.getBridge(), cq);
      return;
    }

    const message = update.message;
    if (!message || !message.text) return;

    const chatId = message.chat.id.toString();
    const text = message.text.trim();

    // Security Check: Verify Telegram Chat ID
    if (chatId !== config.TELEGRAM_CHAT_ID) {
      logger.warn(`Unauthorized command attempt from Chat ID: ${chatId}.`);
      try {
        const token = config.TELEGRAM_BOT_TOKEN;
        const apiBase = config.TELEGRAM_API_BASE || 'https://api.telegram.org';
        await fetch(`${apiBase}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: "❌ 未经授权的访问。此微博爬虫机器人是私有的，仅对其所有者响应。",
          }),
        });
      } catch (err) {
        logger.error("Failed to send unauthorized reply", err);
      }
      return;
    }

    if (!text.startsWith('/') && TelegramMenuHandler.hasPendingInput()) {
      const handled = await TelegramMenuHandler.handlePendingTextInput(this.getBridge(), text);
      if (handled) return;
    }

    const parts = text.split(/\s+/);
    const command = parts[0].toLowerCase().split('@')[0];

    if (command.startsWith('/')) {
      if (command === '/cancel') {
        const hadPending = await TelegramMenuHandler.clearPendingInput(this.getBridge());
        await Notifier.sendText(hadPending ? '✅ 已取消当前输入操作。' : 'ℹ️ 当前没有进行中的输入操作。');
        return;
      }
      await TelegramMenuHandler.clearPendingInput(this.getBridge());
    }

    try {
      if (command === '/menu' || command === '/start') {
        await TelegramMenuHandler.showMainMenu(this.getBridge());
      } else if (command === '/config') {
        await TelegramMenuHandler.showEnvOverview(this.getBridge());
      } else if (command === '/help') {
        await this.showHelp();
      } else if (command === '/status') {
        await this.showStatus();
      } else if (command === '/logout') {
        const stateExists = fs.existsSync(config.STATE_FILE);
        AuthManager.logout();
        if (stateExists) {
          await Notifier.sendText("✅ 已成功退出登录。会话凭证已安全清除。");
        } else {
          await Notifier.sendText("ℹ️ 已经是退出登录状态。未找到本地会话凭证。");
        }
      } else if (command === '/login') {
        await this.handleLogin();
      } else if (command === '/run' || command === '/crawl') {
        await this.handleCrawlRun();
      } else if (command === '/stop' || command === '/abort') {
        await this.handleStop();
      } else if (command === '/crawl_post' || command === '/c') {
        await this.handleCrawlPost(parts);
      } else if (command === '/update_comments' || command === '/uc') {
        await this.handleUpdateComments(parts);
      } else if (command === '/delete_post' || command === '/d') {
        await this.handleDeletePost(parts);
      } else if (command === '/user' || command === '/userid') {
        await this.handleUserCommand(parts);
      } else if (command === '/profile' || command === '/p') {
        await this.handleProfileCommand(parts);
      } else if (command === '/env') {
        await this.handleEnvCommand(parts, text);
      } else {
        await Notifier.sendText(`❓ 未知指令: ${command}。输入 /help 查看所有可用指令。`);
      }
    } catch (err: any) {
      logger.error(`Error processing command ${command}`, err);
      await Notifier.sendText(`❌ 处理指令失败: ${err.message || err}`);
    }
  }

  private static async showHelp(): Promise<void> {
    const currentFileName = path.basename(getUserFilePath());
    const helpMsg = `🤖 微博爬虫机器人指令手册 🤖

你可以通过发送以下指令与微博爬虫交互：

核心指令：
• /menu - 打开交互式控制面板（推荐，支持按钮设置环境变量与博主）。
• /config - 查看当前全部生效配置总览（含默认值，带快捷修改入口）。
• /help - 显示此帮助菜单。
• /status - 查看当前的爬虫配置和运行状态。
• /login - 启动浏览器进行登录状态检查，若失效则接收登录二维码。
• /logout - 清除登录会话（删除 state.json）。
• /run 或 /crawl - 在后台启动主程序的增量爬取。
• /stop (或 /abort) - 安全停止当前正在运行的爬取/回访任务（保存已抓取内容与检查点）。
• /cancel - 取消当前正在进行的交互式输入。

定向操作（绕过日期和游标限制）：
• \`/c\` <链接/BID/MID> 或 <日期> [UID] - 定向爬取单条微博或指定日期的数据。
• \`/uc\` [链接/BID/MID | 天数] - 单独更新评论区（留空则按默认配置批量回访；传数字为天数；传微博链接/ID 为单条更新）。
• \`/d\` <链接/BID/MID> 或 <日期> [UID] - 定向物理删除单条微博或指定日期的备份数据（包括媒体文件、数据库记录、Markdown、CSV）。
• \`/p\` [UID] (或 \`/profile\` [UID]) - 定向获取/归档博主个人主页档案、超清头像与背景大图。
  （注意：如果 ${currentFileName} 中只配置启用了一个博主，[UID] 参数可以省略）。

博主列表（${currentFileName}）管理：
• /user - 打开交互式博主管理菜单。
• \`/user list\` - 以纯文本列出所有目标博主和增量游标。
• \`/user add\` <UID> <名称> - 在列表中新增博主 UID 及昵称。
• \`/user del\` <UID> - 从列表中删除指定博主。
• \`/user disable\` <UID> - 暂时禁用（注释掉）指定博主。
• \`/user enable\` <UID> - 重新启用指定博主。
• \`/user date\` <UID> <YYYY-MM-DD> - 为指定博主设置自定义的同步起点日期游标。
• \`/user enddate\` <UID> <YYYY-MM-DD|clear> - 设置或清除指定博主的自定义结束时间。
• \`/user profile\` [UID] - 查看或重新获取归档指定博主的详细资料。

环境变量（.env）配置管理：
• /env - 打开交互式环境变量配置菜单。
• \`/env view\` (或 /config) - 分组总览当前全部生效配置。
• \`/env list\` - 以纯文本显示 .env 文件原始配置值。
• \`/env get\` <键名> - 获取特定变量的值.
• \`/env set\` <键名> <变量值> - 修改配置并立即生效。`;

    await Notifier.sendText(helpMsg, 'Markdown');
  }

  private static async showStatus(): Promise<void> {
    const stateExists = fs.existsSync(config.STATE_FILE);
    const sessionExpired = stateExists ? await AuthManager.isSessionExpired() : true;

    const crawlInfo = getCrawlModeSummary();

    const statusMsg = `📊 【微博爬虫当前运行状态与配置】

• 登录状态：${stateExists ? (sessionExpired ? "❌ 登录已过期" : "✅ 已登录") : "❌ 未登录 (无 state.json)"}
• 爬取状态：${this.isCrawling ? (this.abortRequested ? "🛑 正在安全停止..." : "🔄 运行中") : "💤 空闲"}
• 守护模式：${config.DAEMON_MODE ? "🟢 已启用" : "🔴 已禁用"}
• 监控博主：${crawlInfo.bloggerStats}
• 抓取模式：${crawlInfo.modeDesc}
• 博文过滤：${config.ONLY_ORIGINAL ? '仅原创' : '全量 (原创+转发)'}
• 评论抓取：${config.SCRAPE_COMMENTS ? `已开启 (上限: ${config.MAX_COMMENTS_PER_POST} 条/篇)` : '已禁用'}
• 媒体下载：${getMediaDownloadSummary()}
• 自动定时：${config.SCHEDULE_CRAWL_TIME || '未配置'}
• 评论回访：${config.AUTO_UPDATE_COMMENTS ? `已开启 (${config.COMMENT_UPDATE_SCHEDULE_MODE === 'standalone' ? `独立定时 ${config.SCHEDULE_COMMENT_UPDATE_TIME || '未设时间'}` : '紧跟定时主任务串行'} | ${config.COMMENT_UPDATE_LOOKBACK_MODE === 'exact_day' ? `仅 ${config.COMMENT_UPDATE_LOOKBACK_DAYS} 天前` : (config.COMMENT_UPDATE_LOOKBACK_DAYS === 0 ? '全部历史' : `近 ${config.COMMENT_UPDATE_LOOKBACK_DAYS} 天内`)} | ${config.COMMENT_UPDATE_MODE})` : '已禁用'}
• 存储格式：${config.SAVE_TYPES.join(', ')}
• 数据库类型：${config.DB_TYPE || "未配置"}
• 输出目录：${config.OUTPUT_DIR}
• 后置脚本：${config.POST_SCRIPT_COMMAND ? `🟢 已配置 (${path.basename(config.POST_SCRIPT_COMMAND)} | 触发: ${config.POST_SCRIPT_TRIGGER})` : '🔴 未配置'}`;

    await Notifier.sendText(statusMsg);
  }

  private static async handleLogin(): Promise<void> {
    if (this.isCrawling) {
      await Notifier.sendText("⚠️ 爬虫程序正在运行，请待其结束后再执行登录检查。");
      return;
    }
    if (this.isLoggingIn) {
      await Notifier.sendText("⚠️ 已经在进行登录检查或等待扫码中，请勿重复操作。");
      return;
    }

    this.isLoggingIn = true;

    // Run login check in background
    (async () => {
      const originalMode = config.LOGIN_MODE;
      try {
        await Notifier.sendText("🔍 正在检查登录状态... 若需要重新扫码，稍后将发送二维码图片。");
        // Temporarily force bot notify mode so QR code is sent to Telegram
        config.LOGIN_MODE = 'BOT_NOTIFY';

        await AuthManager.ensureLogin("✅ 扫码登录成功！当前会话已同步。");

        await Notifier.sendText("✅ 登录检查完毕，已成功登录！");
      } catch (err: any) {
        logger.error("Login failed during bot command", err);
        await Notifier.sendText(`❌ 登录检查失败: ${err.message || err}`);
      } finally {
        if (config.LOGIN_MODE === 'BOT_NOTIFY' && originalMode !== 'BOT_NOTIFY') {
          config.LOGIN_MODE = originalMode;
        }
        this.isLoggingIn = false;
      }
    })();
  }

  private static async handleStop(): Promise<void> {
    if (!this.isCrawling && !this.activeScraper) {
      await Notifier.sendText("ℹ️ 当前没有正在运行的爬取或回访任务。");
      return;
    }
    if (this.abortRequested) {
      await Notifier.sendText("⏳ 已收到停止指令，正在安全收尾并保存已抓取的内容与检查点，请稍候...");
      return;
    }
    this.abortRequested = true;
    if (this.activeScraper && !this.activeScraper.isAborting()) {
      this.activeScraper.requestAbort();
    }
    logger.warn("[TG Bot] 收到用户 /stop 指令，正在安全中断当前任务...");
    await Notifier.sendText("🛑 已发送停止指令！正在安全中断当前任务并将已抓取内容保存到本地，完成后将推送报告。\n（注：如需强杀卡死的外呼脚本/网络请求，仍需重启进程）");
  }

  private static async handleCrawlRun(): Promise<void> {
    if (this.isCrawling) {
      await Notifier.sendText("⚠️ 爬虫已经在后台运行中。如需中止请发送 /stop。");
      return;
    }
    if (this.isLoggingIn) {
      await Notifier.sendText("⚠️ 正在执行登录检查，请待其完成后再启动爬虫。");
      return;
    }

    const crawlInfo = getCrawlModeSummary();
    if (crawlInfo.activeCount === 0) {
      await Notifier.sendText("⚠️ 未配置或未启用任何有效博主（UID）。请先使用 /user add 添加或启用博主后再运行爬虫。");
      return;
    }

    this.isCrawling = true;
    this.abortRequested = false;

    let startMsg = `🚀 【已启动微博增量同步任务】\n\n`;
    startMsg += `👥 目标博主: 共 ${crawlInfo.activeCount} 位\n`;
    if (crawlInfo.userLines.length > 0) {
      startMsg += `${crawlInfo.userLines.join('\n')}\n`;
    }
    startMsg += `\n⚙️ 运行策略:\n`;
    startMsg += `  • 抓取模式: ${crawlInfo.modeDesc}\n`;
    startMsg += `  • 博文过滤: ${config.ONLY_ORIGINAL ? '仅原创博文' : '全量 (原创 + 转发)'}\n`;
    startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条/篇)` : '已关闭'}\n`;
    startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
    startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
    startMsg += `⏳ 任务已在后台并发队列中执行，处理完毕后将推送汇总报告。`;

    // Run scraper in background
    (async () => {
      try {
        await Notifier.sendText(startMsg);
        if (this.abortRequested) {
          await Notifier.sendText("🛑 任务在启动前已被 /stop 取消。");
          return;
        }
        const scraper = new WeiboScraper();
        this.activeScraper = scraper;
        const summary = await scraper.run('TG_BOT');
        await closeDb();
        await Notifier.sendText(summary);
      } catch (err: any) {
        logger.error("Crawl run failed via bot command", err);
        try {
          await closeDb();
        } catch { }
        await Notifier.sendText(`❌ 微博爬虫同步失败: ${err.message || err}`);
      } finally {
        this.activeScraper = null;
        this.abortRequested = false;
        this.isCrawling = false;
      }
    })();
  }

  private static async handleUserCommand(parts: string[]): Promise<void> {
    const sub = parts[1]?.toLowerCase();
    if (!sub) {
      await TelegramMenuHandler.showUsersMenu(this.getBridge(), 0);
      return;
    }
    if (!isUserListFile()) {
      if (sub === 'list') {
        const uids = getActiveUids();
        await Notifier.sendText(`📋 当前 USER_ID_LIST 为直接指定 UID 模式（非文件模式）：\n已启用 ${uids.length} 位博主: ${uids.join(', ')}\n\n💡 提示：如需通过机器人动态管理博主与时间游标，请在 .env 中将 USER_ID_LIST 配置为文本文件（如 userid.txt）。`);
      } else {
        await Notifier.sendText(`⚠️ 当前 USER_ID_LIST 为纯 UID 列表（${config.USER_ID_LIST}），非文本文件模式。如需通过命令动态管理博主与时间游标，请在 .env 中将 USER_ID_LIST 设置为文件名（如 userid.txt）。`);
      }
      return;
    }

    const currentFileName = path.basename(getUserFilePath());
    if (sub === 'list') {
      const users = readUsers();
      if (users.length === 0) {
        await Notifier.sendText(`ℹ️ 博主列表文件（${currentFileName}）中未发现任何记录。`);
      } else {
        let msg = "📋 博主列表及增量游标：\n";
        users.forEach((u, i) => {
          if (u.rawLine !== undefined) {
            if (u.rawLine.trim()) {
              msg += `${i + 1}. [注释/其他] ${u.rawLine}\n`;
            }
          } else {
            const status = u.isCommented ? '🔴 禁用' : '🟢 启用';
            const endTag = u.endDate ? ` | 结束: ${u.endDate}` : '';
            msg += `${i + 1}. ${status} | \`${u.uid}\` | ${u.name || '无昵称'} | 起始: ${u.cursor || '无'}${endTag}\n`;
          }
        });
        await Notifier.sendText(msg, 'Markdown');
      }
    } else if (sub === 'add') {
      const uid = parts[2];
      const name = parts.slice(3).join(' ') || '未命名';
      if (!uid || !/^\d+$/.test(uid)) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user add <UID> <名称>");
      } else {
        addUser(uid, name);
        await Notifier.sendText(`✅ 成功添加博主 ${name} (${uid})`);
      }
    } else if (sub === 'del' || sub === 'delete' || sub === 'remove') {
      const uid = parts[2];
      if (!uid) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user del <UID>");
      } else {
        const displayName = this.getBloggerDisplayName(uid);
        const ok = deleteUser(uid);
        if (ok) {
          await Notifier.sendText(`✅ 成功从列表中删除：${displayName}`);
        } else {
          await Notifier.sendText(`❌ 未找到 UID 为 ${uid} 的博主。`);
        }
      }
    } else if (sub === 'disable' || sub === 'comment') {
      const uid = parts[2];
      if (!uid) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user disable <UID>");
      } else {
        const displayName = this.getBloggerDisplayName(uid);
        const ok = commentUser(uid, true);
        if (ok) {
          await Notifier.sendText(`✅ 已成功禁用：${displayName}`);
        } else {
          await Notifier.sendText(`❌ 未找到 UID 为 ${uid} 的博主。`);
        }
      }
    } else if (sub === 'enable' || sub === 'uncomment') {
      const uid = parts[2];
      if (!uid) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user enable <UID>");
      } else {
        const displayName = this.getBloggerDisplayName(uid);
        const ok = commentUser(uid, false);
        if (ok) {
          await Notifier.sendText(`✅ 已成功启用：${displayName}`);
        } else {
          await Notifier.sendText(`❌ 未找到 UID 为 ${uid} 的博主。`);
        }
      }
    } else if (sub === 'date' || sub === 'setdate' || sub === 'cursor') {
      const uid = parts[2];
      const dateStr = parts.slice(3).join(' ');
      if (!uid || !dateStr) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user date <UID> <YYYY-MM-DD[THH:mm:ss]|clear>");
      } else {
        const displayName = this.getBloggerDisplayName(uid);
        const isClear = dateStr.toLowerCase() === 'clear' || dateStr.toLowerCase() === 'none';
        const actualDate = isClear ? '' : dateStr;
        const ok = setUserCursor(uid, actualDate);
        if (ok) {
          if (actualDate) {
            await Notifier.sendText(`✅ 已成功为 ${displayName} 设置同步起点游标为 ${actualDate}`);
          } else {
            await Notifier.sendText(`✅ 已成功清除 ${displayName} 的同步游标（下次将从头全量同步或遵循 START_DATE）`);
          }
        } else {
          await Notifier.sendText(`❌ 未找到 UID 为 ${uid} 的博主。`);
        }
      }
    } else if (sub === 'enddate' || sub === 'setenddate') {
      const uid = parts[2];
      const dateStr = parts.slice(3).join(' ');
      if (!uid || !dateStr) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/user enddate <UID> <YYYY-MM-DD|clear>");
      } else {
        const displayName = this.getBloggerDisplayName(uid);
        const isClear = dateStr.toLowerCase() === 'clear' || dateStr.toLowerCase() === 'none';
        const normalized = isClear ? '' : (formatCursorDateStr(dateStr) || dateStr);
        const ok = setUserEndDate(uid, normalized);
        if (ok) {
          if (normalized) {
            await Notifier.sendText(`✅ 已成功为 ${displayName} 设置同步结束时间为 ${normalized}`);
          } else {
            await Notifier.sendText(`✅ 已成功清除 ${displayName} 的自定义结束时间（将默认遵循全局 END_DATE 或动态今天）`);
          }
        } else {
          await Notifier.sendText(`❌ 未找到 UID 为 ${uid} 的博主。`);
        }
      }
    } else if (sub === 'profile' || sub === 'info') {
      await this.handleProfileCommand(parts.slice(1));
    } else {
      await Notifier.sendText("❓ 未知子命令。请使用 /user list, /user add, /user del, /user disable, /user enable, /user date, /user enddate, 或 /user profile。");
    }
  }

  private static async handleProfileCommand(parts: string[]): Promise<void> {
    if (this.isCrawling || this.isLoggingIn) {
      await Notifier.sendText('⚠️ 当前正在执行抓取、清理或登录任务，请稍后再执行 /p。');
      return;
    }
    let uid = parts[1];
    if (!uid) {
      const activeUids = getActiveUids();
      if (activeUids.length === 1) {
        uid = activeUids[0];
      }
    }

    if (!uid || !/^\d+$/.test(uid)) {
      const activeUids = getActiveUids();
      if (activeUids.length > 1) {
        await Notifier.sendText(`⚠️ 配置了多个博主 (${activeUids.join(', ')})，请指定 UID：\`/p <UID>\` 或 \`/profile <UID>\``, 'Markdown');
      } else {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/p <UID> 或 /profile <UID>");
      }
      return;
    }

    const { BloggerProfileManager } = require('../scraper/BloggerProfileManager');
    this.isCrawling = true;
    await Notifier.sendText(`⏳ 正在获取/归档博主 (${uid}) 的详细资料，请稍候...`);
    try {
      const profile = await BloggerProfileManager.getInstance().ensureBloggerProfile(uid, undefined, { force: true });
      if (profile) {
        let msg = `👤 <b>博主详细资料归档报告</b>\n\n`;
        msg += `• <b>UID</b>: <code>${profile.uid}</code>\n`;
        msg += `• <b>昵称</b>: <b>${escapeHtml(profile.screenName)}</b>\n`;
        msg += `• <b>性别</b>: ${profile.gender} | <b>所在地</b>: ${escapeHtml(profile.location)} (${escapeHtml(profile.ipLocation)})\n`;
        msg += `• <b>阳光信用</b>: ${escapeHtml(profile.sunshineCredit)} | <b>注册时间</b>: ${profile.createdAt}\n`;
        msg += `• <b>认证信息</b>: ${escapeHtml(profile.verified ? (profile.verifiedReason || profile.verifiedType) : '未认证')}\n`;
        msg += `• <b>粉丝数量</b>: ${profile.followersCountStr} (${profile.followersCount.toLocaleString()} 人)\n`;
        msg += `• <b>互动数据</b>: 转评赞总计 ${profile.totalInteractions} (评 ${profile.commentCount} | 转 ${profile.repostCount} | 赞 ${profile.likeCount})\n`;
        msg += `• <b>微博总量</b>: ${profile.statusesCount} 条\n\n`;
        const relPath = path.join(config.OUTPUT_DIR, profile.screenName, `${profile.uid}.txt`).replace(/\\/g, '/');
        msg += `📁 <b>资料归档路径</b>: <code>${escapeHtml(relPath)}</code>`;
        await Notifier.sendText(msg);
      } else {
        await Notifier.sendText(`❌ 获取博主 (${uid}) 资料失败。`);
      }
    } catch (err: any) {
      logger.error(`获取博主资料出错:`, err);
      await Notifier.sendText(`❌ 获取博主资料出错: ${err.message || err}`);
    } finally {
      try { await closeDb(); } catch {}
      this.isCrawling = false;
    }
  }

  private static async handleEnvCommand(parts: string[], rawText?: string): Promise<void> {
    const sub = parts[1]?.toLowerCase();
    if (!sub) {
      await TelegramMenuHandler.showEnvGroupsMenu(this.getBridge());
      return;
    }
    if (sub === 'view' || sub === 'overview') {
      await TelegramMenuHandler.showEnvOverview(this.getBridge());
      return;
    }
    if (sub === 'list') {
      const env = readEnv();
      let msg = "⚙️ 环境变量当前配置：\n";
      for (const [key, val] of Object.entries(env)) {
        const isSensitive = /token|chat_id|secret|password|uri|proxy|webhook/i.test(key);
        const displayVal = isSensitive ? "******" : val;
        if (displayVal === '') {
          msg += `\`${key}\` = \`""\`\n`;
        } else {
          msg += `\`${key}\` = \`${displayVal}\`\n`;
        }
      }
      await Notifier.sendText(msg, 'Markdown');
    } else if (sub === 'get') {
      const key = parts[2]?.toUpperCase();
      if (!key) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/env get <键名>");
      } else {
        const env = readEnv();
        const val = env[key] || env[`WEIBO_${key}`];
        if (val === undefined) {
          await Notifier.sendText(`❌ 未找到变量：${key}`);
        } else {
          const isSensitive = /token|chat_id|secret|password|uri|proxy|webhook/i.test(key);
          const displayVal = isSensitive ? "******" : val;
          if (displayVal === '') {
            await Notifier.sendText(`\`${key}\` = \`""\``, 'Markdown');
          } else {
            await Notifier.sendText(`\`${key}\` = \`${displayVal}\``, 'Markdown');
          }
        }
      }
    } else if (sub === 'set') {
      const key = parts[2]?.toUpperCase();
      if (!key || parts.length < 4) {
        await Notifier.sendText("⚠️ 格式错误。正确格式：/env set <键名> <配置值>\n💡 提示：若需清空变量值，可将配置值传入 `\"\"` 或 `clear`。");
      } else {
        // 优先从原始输入文本中完整截取配置值，保证空格、特殊符号与长参数原样保留
        let value = '';
        if (rawText) {
          const match = rawText.match(/^\/env\s+set\s+[^\s]+\s+([\s\S]*)$/i);
          value = match ? match[1].trim() : parts.slice(3).join(' ');
        } else {
          value = parts.slice(3).join(' ');
        }

        // 统一清空指令识别
        if (value.toLowerCase() === 'clear' || value.toLowerCase() === 'none' || value === '""' || value === "''") {
          value = '';
        }

        writeEnv(key, value);
        if (
          key === 'SCHEDULE_CRAWL_TIME' ||
          key === 'WEIBO_SCHEDULE_CRAWL_TIME' ||
          key === 'AUTO_UPDATE_COMMENTS' ||
          key === 'WEIBO_AUTO_UPDATE_COMMENTS' ||
          key === 'COMMENT_UPDATE_SCHEDULE_MODE' ||
          key === 'WEIBO_COMMENT_UPDATE_SCHEDULE_MODE' ||
          key === 'SCHEDULE_COMMENT_UPDATE_TIME' ||
          key === 'WEIBO_SCHEDULE_COMMENT_UPDATE_TIME'
        ) {
          this.startScheduler();
        } else if (
          key === 'WEIBO_SESSION_REFRESH_ENABLED' ||
          key === 'SESSION_REFRESH_ENABLED' ||
          key === 'WEIBO_SESSION_REFRESH_INTERVAL' ||
          key === 'SESSION_REFRESH_INTERVAL'
        ) {
          const { sessionManager } = require('../auth/SessionManager');
          if (config.WEIBO_SESSION_REFRESH_ENABLED) {
            sessionManager.startKeepAlive(config.WEIBO_SESSION_REFRESH_INTERVAL);
          } else {
            sessionManager.stopKeepAlive();
          }
        }
        const isSensitive = /token|chat_id|secret|password|uri|proxy|webhook/i.test(key);
        const displayVal = isSensitive ? "******" : value;
        if (displayVal === '') {
          await Notifier.sendText(`✅ 已成功清空并重新加载配置：\`${key}\` = \`""\``, 'Markdown');
        } else {
          await Notifier.sendText(`✅ 已成功修改并重新加载配置：\`${key}\` = \`${displayVal}\``, 'Markdown');
        }
      }
    } else {
      await Notifier.sendText("❓ 未知子命令。请使用 /env list, /env get <键名>, 或 /env set <键名> <配置值>。");
    }
  }

  private static async handleCrawlPost(parts: string[]): Promise<void> {
    const target = parts[1];
    if (!target) {
      await Notifier.sendText("⚠️ 格式错误。正确格式：/c <链接/BID/MID> 或 /c <日期> [UID]");
      return;
    }
    if (this.isCrawling) {
      await Notifier.sendText("⚠️ 爬虫正忙，请待当前任务结束后再试。");
      return;
    }
    if (this.isLoggingIn) {
      await Notifier.sendText("⚠️ 登录状态检查中，请稍候。");
      return;
    }

    const dateMatch = target.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    const isDate = !!dateMatch;
    let targetDate = target;
    if (dateMatch) {
      targetDate = `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`;
    }

    let resolvedUid = "";
    if (isDate) {
      try {
        const specUid = parts[2];
        const activeUids = getActiveUids();
        if (specUid) {
          resolvedUid = specUid;
        } else if (activeUids.length === 1) {
          resolvedUid = activeUids[0];
        } else if (activeUids.length === 0) {
          await Notifier.sendText("❌ 错误：在用户配置中未找到启用的博主。");
          return;
        } else {
          await Notifier.sendText(`❌ 错误：配置了多个博主，请指定 UID：\`/c ${targetDate} <UID>\``, 'Markdown');
          return;
        }
      } catch (err: any) {
        await Notifier.sendText(`❌ 解析博主失败: ${err.message}`);
        return;
      }
    }

    this.isCrawling = true;
    this.abortRequested = false;
    let startMsg = '';
    if (isDate) {
      const displayName = this.getBloggerDisplayName(resolvedUid);
      startMsg = `🚀 【已启动定向日期爬取任务】\n\n`;
      startMsg += `👤 目标博主: ${displayName}\n`;
      startMsg += `📅 目标日期: ${targetDate}\n`;
      startMsg += `⚙️ 运行策略:\n`;
      startMsg += `  • 博文过滤: ${config.ONLY_ORIGINAL ? '仅原创博文' : '全量 (原创 + 转发)'}\n`;
      startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条/篇)` : '已关闭'}\n`;
      startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
      startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
      startMsg += `⏳ 任务已在后台执行，爬取完成后将推送详细数据报告。`;
    } else {
      startMsg = `🚀 【已启动单条微博定向爬取任务】\n\n`;
      startMsg += `🆔 目标对象: ${target}\n`;
      startMsg += `⚙️ 运行策略:\n`;
      startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条)` : '已关闭'}\n`;
      startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
      startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
      startMsg += `⏳ 任务已在后台执行，爬取完成后将推送详细数据报告。`;
    }

    // Run in background
    (async () => {
      try {
        await Notifier.sendText(startMsg);
        if (this.abortRequested) {
          await Notifier.sendText("🛑 定向爬取任务在启动前已被 /stop 取消。");
          return;
        }
        const scraper = new WeiboScraper();
        this.activeScraper = scraper;
        let res;
        if (isDate) {
          res = await scraper.crawlDateForUser(resolvedUid, targetDate, 'TG_BOT');
        } else {
          res = await scraper.crawlSinglePost(target, 'TG_BOT');
        }

        if (res.success) {
          await Notifier.sendText(res.message);
        } else {
          await Notifier.sendText(`❌ 【定向爬取失败报告】\n\n${res.message}`);
        }
      } catch (err: any) {
        logger.error(`Error in bot crawl command:`, err);
        await Notifier.sendText(`❌ 定向爬取过程中发生错误: ${err.message || err}`);
      } finally {
        try {
          await closeDb();
        } catch { }
        this.activeScraper = null;
        this.abortRequested = false;
        this.isCrawling = false;
      }
    })();
  }

  private static async handleDeletePost(parts: string[]): Promise<void> {
    const target = parts[1];
    if (!target) {
      await Notifier.sendText("⚠️ 格式错误。正确格式：/d <链接/BID/MID> 或 /d <日期> [UID]");
      return;
    }
    if (this.isCrawling) {
      await Notifier.sendText("⚠️ 爬虫正忙，为了防止冲突，请在任务结束后再进行删除。");
      return;
    }
    if (this.isLoggingIn) {
      await Notifier.sendText("⚠️ 正在执行登录检查，请待其完成后再执行删除操作。");
      return;
    }

    const dateMatch = target.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    const isDate = !!dateMatch;
    let targetDate = target;
    if (dateMatch) {
      targetDate = `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`;
    }

    let resolvedUid = "";
    if (isDate) {
      try {
        const specUid = parts[2];
        const activeUids = getActiveUids();
        if (specUid) {
          resolvedUid = specUid;
        } else if (activeUids.length === 1) {
          resolvedUid = activeUids[0];
        } else if (activeUids.length === 0) {
          await Notifier.sendText("❌ 错误：在用户配置中未找到启用的博主。");
          return;
        } else {
          await Notifier.sendText(`❌ 错误：配置了多个博主，请指定 UID：\`/d ${targetDate} <UID>\``, 'Markdown');
          return;
        }
      } catch (err: any) {
        await Notifier.sendText(`❌ 解析博主失败: ${err.message}`);
        return;
      }
    }

    this.isCrawling = true;
    (async () => {
      try {
        if (isDate) {
          const displayName = this.getBloggerDisplayName(resolvedUid);
          let startMsg = `🗑️ 【已启动定向日期物理清理任务】\n\n`;
          startMsg += `👤 目标博主: ${displayName}\n`;
          startMsg += `📅 目标日期: ${targetDate}\n`;
          startMsg += `⚠️ 操作说明: 将彻底删除该日期的微博、评论、本地图片/视频等磁盘媒体文件，并同步更新 Markdown、JSON、CSV 及数据库。\n\n`;
          startMsg += `⏳ 正在执行物理清除，完成后将推送清理明细报告...`;
          await Notifier.sendText(startMsg);
        } else {
          let startMsg = `🗑️ 【已启动单条微博定向物理清理任务】\n\n`;
          startMsg += `🆔 目标对象: ${target}\n`;
          startMsg += `⚠️ 操作说明: 将彻底删除该微博的所有备份数据（包括关联本地多媒体资产），并同步剔除 Markdown、JSON、CSV 及数据库记录。\n\n`;
          startMsg += `⏳ 正在执行物理清除，完成后将推送清理明细报告...`;
          await Notifier.sendText(startMsg);
        }

        let res;
        if (isDate) {
          const { deleteDateData } = require('../storage/deleteUtility');
          res = await deleteDateData(resolvedUid, targetDate);
        } else {
          res = await deletePostData(target);
        }

        if (res.success) {
          await Notifier.sendText(res.message);
        } else {
          await Notifier.sendText(`❌ 【定向物理删除失败】\n\n${res.message}`);
        }
      } catch (err: any) {
        logger.error(`Error in bot delete command:`, err);
        await Notifier.sendText(`❌ 定向物理删除发生错误: ${err.message || err}`);
      } finally {
        try {
          await closeDb();
        } catch { }
        this.abortRequested = false;
        this.isCrawling = false;
      }
    })();
  }

  /**
   * Handle manual /update_comments (/uc) command from Telegram
   */
  private static async handleUpdateComments(parts: string[]): Promise<void> {
    if (this.isCrawling) {
      await Notifier.sendText("⚠️ 爬虫目前正忙，请待当前任务结束后再执行评论区更新。");
      return;
    }
    if (this.isLoggingIn) {
      await Notifier.sendText("⚠️ 系统当前正在执行登录检查，请稍候再试。");
      return;
    }

    const arg1 = parts[1]?.trim();
    const isDays = arg1 && /^\d+$/.test(arg1) && arg1.length <= 4;
    const targetPost = arg1 && !isDays ? arg1 : undefined;
    const lookbackDays = isDays ? Math.max(0, parseInt(arg1, 10)) : undefined;

    this.isCrawling = true;
    this.abortRequested = false;
    (async () => {
      try {
        const scraper = new WeiboScraper();
        this.activeScraper = scraper;
        if (targetPost) {
          await Notifier.sendText(`🔄 [评论更新启动] 正在单独更新微博 <code>${escapeHtml(targetPost)}</code> 的评论区...`);
          if (this.abortRequested) {
            await Notifier.sendText("🛑 评论更新任务在启动前已被 /stop 取消。");
            return;
          }
          const res = await scraper.updateCommentsForPost(targetPost, { triggerSource: 'TG_BOT' });
          await closeDb();
          await Notifier.sendText(res.message);
        } else {
          const daysText = lookbackDays !== undefined ? lookbackDays : config.COMMENT_UPDATE_LOOKBACK_DAYS;
          const rangeLabel = config.COMMENT_UPDATE_LOOKBACK_MODE === 'exact_day'
            ? (daysText === 0 ? '仅今天' : `仅 ${daysText} 天前`)
            : (daysText === 0 ? '全部历史' : `最近 ${daysText} 天内`);
          await Notifier.sendText(`🔄 [评论批量回访启动] 范围: ${rangeLabel} | 模式: ${config.COMMENT_UPDATE_MODE}...`);
          if (this.abortRequested) {
            await Notifier.sendText("🛑 评论回访任务在启动前已被 /stop 取消。");
            return;
          }
          const res = await scraper.updateCommentsBatch({ lookbackDays, triggerSource: 'TG_BOT' });
          await closeDb();
          await Notifier.sendText(res.message);
        }
      } catch (err: any) {
        logger.error('[TG Bot] 手动评论更新失败:', err);
        try { await closeDb(); } catch {}
        await Notifier.sendText(`❌ [评论更新失败]\n\n错误原因: ${err.message || err}`);
      } finally {
        this.activeScraper = null;
        this.abortRequested = false;
        this.isCrawling = false;
      }
    })();
  }

  /**
   * Starts daily checks for scheduled auto crawls (SCHEDULE_CRAWL_TIME)
   * and optional standalone comment updates (SCHEDULE_COMMENT_UPDATE_TIME).
   */
  private static startScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    const parseTimeList = (raw: string | null, label: string): { hour: number; minute: number; raw: string }[] => {
      if (!raw) return [];
      const times = raw.split(',').map(t => t.trim()).filter(Boolean);
      const result: { hour: number; minute: number; raw: string }[] = [];
      for (const timeStr of times) {
        const parts = timeStr.split(':');
        const targetHour = parseInt(parts[0], 10);
        const targetMinute = parseInt(parts[1], 10);
        if (isNaN(targetHour) || isNaN(targetMinute) || targetHour < 0 || targetHour > 23 || targetMinute < 0 || targetMinute > 59) {
          logger.error(`[Scheduler] 无法解析${label}时间: "${timeStr}"。期望格式为 HH:MM。`);
          continue;
        }
        result.push({ hour: targetHour, minute: targetMinute, raw: timeStr });
      }
      return result;
    };

    const parsedCrawlTimes = parseTimeList(config.SCHEDULE_CRAWL_TIME, '自动爬取');
    const standaloneCommentUpdateEnabled =
      config.AUTO_UPDATE_COMMENTS && config.COMMENT_UPDATE_SCHEDULE_MODE === 'standalone';
    const parsedCommentTimes = standaloneCommentUpdateEnabled
      ? parseTimeList(config.SCHEDULE_COMMENT_UPDATE_TIME, '评论回访')
      : [];

    if (parsedCrawlTimes.length === 0 && parsedCommentTimes.length === 0) {
      logger.info('[Scheduler] 未配置定时任务时间，定时器未启用。');
      return;
    }

    if (parsedCrawlTimes.length > 0) {
      const chainNote =
        config.AUTO_UPDATE_COMMENTS && config.COMMENT_UPDATE_SCHEDULE_MODE === 'after_crawl'
          ? '（完成后串行执行评论区回访更新）'
          : '';
      logger.info(`[Scheduler] 自动爬取定时器已启动。设定运行时间：北京时间 ${parsedCrawlTimes.map(pt => pt.raw).join(', ')}${chainNote}`);
    }
    if (parsedCommentTimes.length > 0) {
      logger.info(`[Scheduler] 评论回访独立定时器已启动。设定运行时间：北京时间 ${parsedCommentTimes.map(pt => pt.raw).join(', ')}`);
    } else if (standaloneCommentUpdateEnabled) {
      logger.warn('[Scheduler] 已启用 AUTO_UPDATE_COMMENTS 且模式为 standalone，但未配置 SCHEDULE_COMMENT_UPDATE_TIME。');
    }

    const runRegistry = this.schedulerRunRegistry;

    this.schedulerTimer = setInterval(async () => {
      try {
        // 计算北京时间 (UTC+8)，使用 UTC getters 避免宿主机夏令时偏移
        const beijingTime = new Date(Date.now() + 3600000 * 8);

        const hour = beijingTime.getUTCHours();
        const minute = beijingTime.getUTCMinutes();
        const year = beijingTime.getUTCFullYear();
        const month = String(beijingTime.getUTCMonth() + 1).padStart(2, '0');
        const day = String(beijingTime.getUTCDate()).padStart(2, '0');
        const todayDateStr = `${year}-${month}-${day}`;
        const nowTotalMinutes = hour * 60 + minute;

        const yBj = new Date(beijingTime.getTime() - 24 * 3600 * 1000);
        const yesterdayDateStr = `${yBj.getUTCFullYear()}-${String(yBj.getUTCMonth() + 1).padStart(2, '0')}-${String(yBj.getUTCDate()).padStart(2, '0')}`;
        const matchScheduleSlot = (prefix: string, raw: string, targetHour: number, targetMinute: number): string | null => {
          const targetTotal = targetHour * 60 + targetMinute;
          let diff = nowTotalMinutes - targetTotal;
          let slotDate = todayDateStr;
          if (diff < 0 && diff + 1440 <= 2) {
            diff += 1440;
            slotDate = yesterdayDateStr;
          }
          if (diff >= 0 && diff <= 2) {
            const key = `${prefix}_${slotDate}_${raw}`;
            return runRegistry.has(key) ? null : key;
          }
          return null;
        };

        // 每天清理历史 registry 键防止内存泄露（保留今日与昨日以支持跨午夜 23:59 任务去重）
        for (const key of runRegistry) {
          if (!key.includes(`_${todayDateStr}_`) && !key.includes(`_${yesterdayDateStr}_`)) {
            runRegistry.delete(key);
          }
        }

        // 1. 主定时增量爬取任务
        for (const pt of parsedCrawlTimes) {
          const registryKey = matchScheduleSlot('crawl', pt.raw, pt.hour, pt.minute);
          if (registryKey) {
            runRegistry.add(registryKey);

            if (this.isCrawling) {
              logger.warn(`[Scheduler] 达到定时时间 ${pt.raw}，但爬虫目前正忙。跳过本次定时爬取。`);
              await Notifier.sendText(`⚠️ [定时任务跳过提示] 达到定时自动爬取时间 (${pt.raw})，但爬虫当前正在运行中，已跳过本次任务。`);
              continue;
            }

            if (this.isLoggingIn) {
              logger.warn(`[Scheduler] 达到定时时间 ${pt.raw}，但正在执行登录检查。跳过本次定时爬取。`);
              await Notifier.sendText(`⚠️ [定时任务跳过提示] 达到定时自动爬取时间 (${pt.raw})，但系统当前正处于登录状态检查中，已跳过本次任务。`);
              continue;
            }

            const activeUids = getActiveUids();
            if (activeUids.length === 0) {
              logger.warn(`[Scheduler] 达到定时时间 ${pt.raw}，但未找到任何启用的博主。跳过本次任务。`);
              continue;
            }

            this.isCrawling = true;
            this.abortRequested = false;
            logger.info(`[Scheduler] 定时任务触发：开始进行自动增量爬取...`);

            (async () => {
              try {
                await Notifier.sendText(`⏰ [定时任务触发] 达到北京时间 ${pt.raw}，开始执行自动增量同步...`);
                if (this.abortRequested) {
                  await Notifier.sendText("🛑 定时任务在启动前已被 /stop 取消。");
                  return;
                }
                const scraper = new WeiboScraper();
                this.activeScraper = scraper;
                const summary = await scraper.run('SCHEDULE');
                const banner = (scraper.isAborting() || this.abortRequested)
                  ? '⚠️ [定时任务已中断]'
                  : '⏰ [定时任务同步完成]';
                await Notifier.sendText(`${banner}\n\n${summary}`);

                // 若配置了“紧跟定时任务串行执行评论区回访”
                if (config.AUTO_UPDATE_COMMENTS && config.COMMENT_UPDATE_SCHEDULE_MODE === 'after_crawl' && !scraper.isAborting() && !this.abortRequested) {
                  logger.info('[Scheduler] 主任务已完成，正在串行执行旧微博评论区回访更新...');
                  try {
                    const commentRes = await scraper.updateCommentsBatch({
                      triggerSource: 'SCHEDULE',
                      preserveAbort: true,
                      skipHookIfNoNewComments:
                        scraper.didLastRunExecuteHook() &&
                        (config.POST_SCRIPT_TRIGGER === 'always' || config.POST_SCRIPT_TRIGGER === 'success'),
                    });
                    await Notifier.sendText(commentRes.message);
                  } catch (commentErr: any) {
                    logger.error("[Scheduler] 串行评论回访失败:", commentErr);
                    await Notifier.sendText(`❌ [定时评论回访失败]\n\n主任务增量同步已完成，但串行评论回访出错: ${commentErr.message || commentErr}`);
                  }
                }

                await closeDb();
              } catch (err: any) {
                logger.error("[Scheduler] 定时任务爬取失败:", err);
                try {
                  await closeDb();
                } catch { }
                await Notifier.sendText(`❌ [定时任务同步失败]\n\n错误原因: ${err.message || err}`);
              } finally {
                this.activeScraper = null;
                this.abortRequested = false;
                this.isCrawling = false;
              }
            })();
          }
        }

        // 2. 独立定时评论回访任务
        for (const pt of parsedCommentTimes) {
          const registryKey = matchScheduleSlot('comment', pt.raw, pt.hour, pt.minute);
          if (registryKey) {
            runRegistry.add(registryKey);

            if (this.isCrawling) {
              logger.warn(`[Scheduler] 达到评论回访定时时间 ${pt.raw}，但爬虫目前正忙。跳过本次回访。`);
              await Notifier.sendText(`⚠️ [评论回访跳过提示] 达到定时评论回访时间 (${pt.raw})，但爬虫当前正在运行中，已跳过本次任务。`);
              continue;
            }

            if (this.isLoggingIn) {
              logger.warn(`[Scheduler] 达到评论回访定时时间 ${pt.raw}，但正在执行登录检查。跳过本次回访。`);
              await Notifier.sendText(`⚠️ [评论回访跳过提示] 达到定时评论回访时间 (${pt.raw})，但系统当前正处于登录状态检查中，已跳过本次任务。`);
              continue;
            }

            this.isCrawling = true;
            this.abortRequested = false;
            logger.info(`[Scheduler] 独立评论回访定时任务触发...`);

            (async () => {
              try {
                await Notifier.sendText(`🔄 [定时评论回访触发] 达到北京时间 ${pt.raw}，开始回访更新旧微博评论区...`);
                if (this.abortRequested) {
                  await Notifier.sendText("🛑 定时评论回访在启动前已被 /stop 取消。");
                  return;
                }
                const scraper = new WeiboScraper();
                this.activeScraper = scraper;
                const commentRes = await scraper.updateCommentsBatch({ triggerSource: 'SCHEDULE' });
                await closeDb();
                await Notifier.sendText(commentRes.message);
              } catch (err: any) {
                logger.error("[Scheduler] 定时评论回访失败:", err);
                try {
                  await closeDb();
                } catch { }
                await Notifier.sendText(`❌ [定时评论回访失败]\n\n错误原因: ${err.message || err}`);
              } finally {
                this.activeScraper = null;
                this.abortRequested = false;
                this.isCrawling = false;
              }
            })();
          }
        }
      } catch (err: any) {
        logger.error("[Scheduler] 定时器轮询发生异常:", err);
      }
    }, 30000); // 每 30 秒检查一次
  }

  /**
   * Resolve nickname and format displayName: Nickname (UID) or just UID if not found
   */
  private static getBloggerDisplayName(uid: string): string {
    return getBloggerDisplayName(uid);
  }

  // --- Interactive Menu & Telegram Bot API Helpers ---

  private static getBridge(): TelegramBotBridge {
    return {
      isCrawling: () => this.isCrawling,
      isLoggingIn: () => this.isLoggingIn,
      sendMenuMessage: (text, keyboard, parseMode) => this.sendMenuMessage(text, keyboard, parseMode),
      editMenuMessage: (messageId, text, keyboard, parseMode) => this.editMenuMessage(messageId, text, keyboard, parseMode),
      deleteMessage: messageId => this.deleteMessage(messageId),
      answerCallback: (callbackQueryId, text, showAlert) => this.answerCallback(callbackQueryId, text, showAlert),
      sendText: (text, parseMode) => Notifier.sendText(text, parseMode),
      reloadScheduler: () => this.startScheduler(),
      triggerStatus: () => this.showStatus(),
      triggerRun: () => this.handleCrawlRun(),
      triggerStop: () => this.handleStop(),
      triggerLogin: () => this.handleLogin(),
      triggerHelp: () => this.showHelp(),
      triggerProfile: uid => this.handleProfileCommand(['/profile', uid]),
    };
  }

  private static async callTelegramApi(
    method: string,
    payload: Record<string, any>,
    timeoutMs = 15000
  ): Promise<{ ok: boolean; result?: any; errorText?: string }> {
    const token = config.TELEGRAM_BOT_TOKEN;
    if (!token) return { ok: false, errorText: 'Missing TELEGRAM_BOT_TOKEN' };
    const apiBase = config.TELEGRAM_API_BASE || 'https://api.telegram.org';
    try {
      const res = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return { ok: false, errorText: `(${res.status}) ${await res.text()}` };
      }
      const data = (await res.json()) as any;
      return { ok: Boolean(data?.ok), result: data?.result };
    } catch (err: any) {
      return { ok: false, errorText: err?.message || String(err) };
    }
  }

  private static async registerBotCommands(): Promise<void> {
    const commands = [
      { command: 'menu', description: '打开交互式控制面板' },
      { command: 'config', description: '查看当前生效配置总览' },
      { command: 'status', description: '查看当前运行状态与配置' },
      { command: 'run', description: '立即执行增量同步' },
      { command: 'stop', description: '安全停止当前正在运行的任务' },
      { command: 'uc', description: '回访更新旧微博评论区' },
      { command: 'user', description: '博主列表管理菜单' },
      { command: 'env', description: '环境变量配置菜单' },
      { command: 'login', description: '检查或扫码登录微博' },
      { command: 'cancel', description: '取消当前输入操作' },
      { command: 'help', description: '查看指令手册' },
    ];
    const res = await this.callTelegramApi('setMyCommands', { commands }, 10000);
    if (!res.ok) {
      logger.warn(`Telegram setMyCommands failed: ${res.errorText}`);
    }
  }

  private static async sendMenuMessage(
    text: string,
    keyboard: InlineKeyboardMarkup,
    parseMode: 'HTML' | 'Markdown' = 'HTML'
  ): Promise<number | null> {
    const chatId = config.TELEGRAM_CHAT_ID;
    if (!chatId) return null;
    const res = await this.callTelegramApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      reply_markup: { inline_keyboard: keyboard },
    });
    if (!res.ok) {
      logger.error(`Telegram sendMenuMessage failed: ${res.errorText}`);
      return null;
    }
    return res.result?.message_id ?? null;
  }

  private static async editMenuMessage(
    messageId: number,
    text: string,
    keyboard: InlineKeyboardMarkup,
    parseMode: 'HTML' | 'Markdown' = 'HTML'
  ): Promise<boolean> {
    const chatId = config.TELEGRAM_CHAT_ID;
    if (!chatId) return false;
    const res = await this.callTelegramApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: parseMode,
      reply_markup: { inline_keyboard: keyboard },
    });
    if (!res.ok) {
      if (res.errorText?.includes('message is not modified')) {
        return true;
      }
      logger.warn(`Telegram editMenuMessage failed: ${res.errorText}`);
      // Fallback: if the original menu message was deleted or expired, send a fresh menu message
      const newMsgId = await this.sendMenuMessage(text, keyboard, parseMode);
      return newMsgId !== null;
    }
    return true;
  }

  private static async deleteMessage(messageId: number): Promise<void> {
    const chatId = config.TELEGRAM_CHAT_ID;
    if (!chatId) return;
    await this.callTelegramApi('deleteMessage', { chat_id: chatId, message_id: messageId }, 10000);
  }

  private static async answerCallback(callbackQueryId: string, text?: string, showAlert = false): Promise<void> {
    const payload: Record<string, any> = { callback_query_id: callbackQueryId };
    if (text) {
      payload.text = text;
      payload.show_alert = showAlert;
    }
    const res = await this.callTelegramApi('answerCallbackQuery', payload, 10000);
    if (!res.ok) {
      logger.warn(`Failed to answer Telegram callback query: ${res.errorText}`);
    }
  }
}
