import * as path from 'path';
import { WeiboScraper } from './scraper/WeiboScraper';
import { closeDb } from './storage/db';
import { logger } from './utils/logger';
import { config, getMediaDownloadSummary } from './config';
import { TelegramBot } from './utils/telegramBot';
import { Notifier } from './utils/notifier';
import { sessionManager } from './auth/SessionManager';
import { cleanupActiveHookProcess } from './utils/postScriptRunner';
// Register global unhandled rejection & exception handlers to protect daemon process
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Promise Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception:', err);
});

let activeScraper: WeiboScraper | null = null;

async function start() {
  const args = process.argv;
  const isCrawlArg = args.some(arg => arg === '-c' || arg === '--crawl-post');
  const isDeleteArg = args.some(arg => arg === '-d' || arg === '--delete-post');
  const isUpdateCommentsArg = args.some(arg => arg === '--update-comments' || arg === '-uc');
  const modeLabel = isUpdateCommentsArg
    ? '命令行评论区回访更新'
    : isCrawlArg
      ? '命令行定向爬取'
      : isDeleteArg
        ? '命令行定向删除'
        : (config.DAEMON_MODE ? '守护进程' : '单次抓取');

  logger.info(`正在初始化微博爬虫系统... [模式: ${modeLabel}]`);

  // Configure global fetch proxy if set
  if (config.HTTP_PROXY) {
    try {
      const { ProxyAgent, setGlobalDispatcher } = require('undici');
      let safeProxy = '已配置';
      try {
        const pu = new URL(config.HTTP_PROXY);
        safeProxy = `${pu.protocol}//${pu.host}`;
      } catch {}
      logger.info(`已设置全局 HTTP 代理为: ${safeProxy}`);
      const dispatcher = new ProxyAgent(config.HTTP_PROXY);
      setGlobalDispatcher(dispatcher);
    } catch (err) {
      logger.error('启动时配置全局 HTTP 代理失败:', err);
    }
  }

  // Register graceful shutdown handlers
  let isShuttingDown = false;
  const handleShutdown = async (signal: string) => {
    if (isShuttingDown) {
      logger.warn(`收到重复中断信号，正在强制立即退出...`);
      process.exit(130);
    }

    const hasBotScraper = TelegramBot.hasActiveScraper();
    if ((activeScraper && !activeScraper.isAborting()) || hasBotScraper) {
      isShuttingDown = true;
      logger.warn(`⚠️ 收到 ${signal} (Ctrl+C) 信号。正在安全收尾当前抓取任务并将已获取内容保存到本地，请稍候...（如需强制立即退出请再次按 Ctrl+C）`);
      if (activeScraper && !activeScraper.isAborting()) {
        activeScraper.requestAbort();
      }
      TelegramBot.requestAbort();

      // 周期检测 activeScraper 是否已完成收尾
      const checkInterval = setInterval(async () => {
        if (!activeScraper && !TelegramBot.hasActiveScraper()) {
          clearInterval(checkInterval);
          logger.info('已成功完成当前内容保存，正在结束进程。');
          try {
            cleanupActiveHookProcess();
            sessionManager.stopKeepAlive();
            TelegramBot.stop();
            await closeDb();
          } catch {}
          process.exit(0);
        }
      }, 500);

      // 15 秒超时保底
      setTimeout(async () => {
        clearInterval(checkInterval);
        logger.warn('收尾超时，强制结束进程。');
        try { await closeDb(); } catch {}
        process.exit(130);
      }, 15000).unref();
      return;
    }

    isShuttingDown = true;
    logger.warn(`收到 ${signal} 信号。正在执行退出...`);
    try {
      cleanupActiveHookProcess();
      sessionManager.stopKeepAlive();
      TelegramBot.stop();
      await closeDb();
      logger.info('退出完毕，结束进程。');
    } catch (err) {
      logger.error('退出时关闭数据库出错:', err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  const helpIdx = args.findIndex(arg => arg === '-h' || arg === '--help');
  if (helpIdx > -1) {
    console.log(`
微博爬虫系统命令行帮助手册:

用法:
  node dist/index.js                  默认运行模式 (启动增量同步，或启动 Telegram 交互机器人)
  node dist/index.js -s, --sync-cookie [UID/浏览器] 从本机浏览器 (Firefox/Chrome/Edge/360/115等) 提取并同步会话
  node dist/index.js -c <日期/微博ID>   定向爬取指定日期或单条微博 (配合 -u 指定博主)
  node dist/index.js -d <日期/微博ID>   定向删除指定日期或单条微博的备份 (配合 -u 指定博主)
  node dist/index.js -p [UID]         定向获取/更新博主详细资料 (配合 -u 或直接指定 UID)
  node dist/index.js --update-comments [微博ID/链接] 单独回访更新旧微博评论区 (支持 --days/--mode/--force/-u)

选项:
  -s, --sync-cookie  一键从本机浏览器导入长期登录会话凭据至 state.json (支持直接指定 UID 或浏览器)
  -b, --browser      限定目标浏览器 (如: firefox, chrome, edge, 360, 115, brave 等)
  -c, --crawl-post   定向爬取。值可以是 YYYY-MM-DD 格式日期，或微博链接/MID/BID
  -d, --delete-post  定向物理删除备份。值可以是 YYYY-MM-DD 格式日期，或微博链接/MID/BID
  -p, --profile      定向获取/更新博主详细资料 (配合 -u 或直接指定 UID)
  --update-comments  单独回访更新已有微博的评论区（不重下正文媒体，保留历史评论）
  --days <N>         配合 --update-comments 指定回访天数 N（默认读取 COMMENT_UPDATE_LOOKBACK_DAYS）
  --lookback-mode <模式> 配合 --update-comments 指定日期窗口: range (包含过去 N 天至今天) | exact_day (仅正好 N 天前那一天)
  --mode <模式>      配合 --update-comments 指定策略: incremental (早停增量) | merge (全量合并)
  --force            配合 --update-comments 强制抓取评论（跳过评论数无增长和冷却检查）
  -u, --uid          指定博主的微博 UID (用于多博主配置时限定 -c/-d/-p/--update-comments 操作的目标博主)
  -h, --help         显示此帮助信息
`);
    process.exit(0);
  }

  const syncCookieIdx = args.findIndex(arg => arg === '-s' || arg === '--sync-cookie');
  if (syncCookieIdx > -1) {
    const browserIdx = args.findIndex(arg => arg === '-b' || arg === '--browser');
    const targetBrowser = browserIdx > -1 && args[browserIdx + 1] ? args[browserIdx + 1] : undefined;
    const targetParam = args[syncCookieIdx + 1] && !args[syncCookieIdx + 1].startsWith('-')
      ? args[syncCookieIdx + 1]
      : undefined;

    let targetUid: string | undefined = undefined;
    let browserFilter: string | undefined = targetBrowser;

    if (targetParam) {
      if (/^\d+$/.test(targetParam)) {
        targetUid = targetParam;
      } else if (!browserFilter) {
        browserFilter = targetParam;
      }
    }

    const { BrowserCookieImporter } = require('./auth/BrowserCookieImporter');
    const result = await BrowserCookieImporter.importSession({ uid: targetUid, browser: browserFilter });
    process.exit(result ? 0 : 1);
  }

  const crawlIdx = args.findIndex(arg => arg === '-c' || arg === '--crawl-post');
  const deleteIdx = args.findIndex(arg => arg === '-d' || arg === '--delete-post');
  const uidIdx = args.findIndex(arg => arg === '-u' || arg === '--uid');
  let resolvedUid: string | undefined = undefined;
  if (uidIdx > -1) {
    const rawUid = args[uidIdx + 1];
    if (!rawUid || rawUid.startsWith('-')) {
      logger.error('❌ 参数错误：-u / --uid 需要提供有效的博主 UID。');
      process.exit(1);
    }
    resolvedUid = rawUid;
  } else {
    const uidEq = args.find(arg => arg.startsWith('--uid='));
    if (uidEq) {
      const val = uidEq.slice('--uid='.length).trim();
      if (!val) {
        logger.error('❌ 参数错误：--uid= 不能为空。');
        process.exit(1);
      }
      resolvedUid = val;
    }
  }

  const { getBloggerDisplayName, getActiveUids } = require('./utils/userFileHelper');

  const getOrResolveUid = (): string => {
    if (resolvedUid) return resolvedUid;
    const activeUids = getActiveUids();

    if (activeUids.length === 1) {
      return activeUids[0];
    } else if (activeUids.length === 0) {
      logger.error('❌ 错误：配置中未找到有效的博主 UID。');
      process.exit(1);
    } else {
      logger.error(`❌ 错误：配置中存在多个博主 (${activeUids.join(', ')})。请使用 -u <UID> 或 --uid <UID> 指定目标博主。`);
      process.exit(1);
    }
  };

  if (crawlIdx > -1 && args[crawlIdx + 1]) {
    const rawTarget = args[crawlIdx + 1];
    const dateMatch = rawTarget.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    const isDate = !!dateMatch;
    const target = dateMatch
      ? `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`
      : rawTarget;
    const scraper = new WeiboScraper();
    activeScraper = scraper;
    let res;

    try {
      if (isDate) {
        const uid = getOrResolveUid();
        const displayName = getBloggerDisplayName(uid);
        logger.info(`CLI：开始针对 ${displayName} 在日期 "${target}" 的定向爬取`);

        let startMsg = `🚀 【CLI 已启动定向日期爬取】\n\n`;
        startMsg += `👤 目标博主: ${displayName}\n`;
        startMsg += `📅 目标日期: ${target}\n`;
        startMsg += `⚙️ 运行策略:\n`;
        startMsg += `  • 博文过滤: ${config.ONLY_ORIGINAL ? '仅原创博文' : '全量 (原创 + 转发)'}\n`;
        startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条/篇)` : '已关闭'}\n`;
        startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
        startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
        startMsg += `⏳ 任务正在执行中，完成后将推送数据报告...`;
        await Notifier.sendText(startMsg);

        res = await scraper.crawlDateForUser(uid, target, 'CLI');
      } else {
        logger.info(`CLI：开始针对微博 "${target}" 的定向单条爬取`);

        let startMsg = `🚀 【CLI 已启动单条微博定向爬取】\n\n`;
        startMsg += `🆔 目标对象: ${target}\n`;
        startMsg += `⚙️ 运行策略:\n`;
        startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条)` : '已关闭'}\n`;
        startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
        startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
        startMsg += `⏳ 任务正在执行中，完成后将推送数据报告...`;
        await Notifier.sendText(startMsg);

        res = await scraper.crawlSinglePost(target, 'CLI');
      }

      if (res.success) {
        logger.info(`CLI 运行成功:\n${res.message}`);
        await Notifier.sendText(res.message);
        await closeDb();
        process.exitCode = 0;
      } else {
        logger.error(`CLI 运行失败:\n${res.message}`);
        await Notifier.sendText(`❌ 【定向爬取失败报告】\n\n${res.message}`);
        await closeDb();
        process.exitCode = 1;
      }
    } finally {
      activeScraper = null;
    }
    process.exit(process.exitCode || 0);
  }

  if (deleteIdx > -1 && args[deleteIdx + 1]) {
    const rawTarget = args[deleteIdx + 1];
    const dateMatch = rawTarget.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    const isDate = !!dateMatch;
    const target = dateMatch
      ? `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`
      : rawTarget;
    const { deletePostData, deleteDateData } = require('./storage/deleteUtility');
    let res;

    if (isDate) {
      const uid = getOrResolveUid();
      const displayName = getBloggerDisplayName(uid);
      logger.info(`CLI：开始针对 ${displayName} 在日期 "${target}" 的定向物理删除`);

      let startMsg = `🗑️ 【CLI 已启动定向日期物理清理】\n\n`;
      startMsg += `👤 目标博主: ${displayName}\n`;
      startMsg += `📅 目标日期: ${target}\n`;
      startMsg += `⚠️ 操作说明: 将彻底删除该日期的微博、评论、本地图片/视频等磁盘媒体文件，并同步更新 Markdown、JSON、CSV 及数据库。\n\n`;
      startMsg += `⏳ 正在执行物理清除，完成后将推送清理明细报告...`;
      await Notifier.sendText(startMsg);

      res = await deleteDateData(uid, target);
    } else {
      logger.info(`CLI：开始针对微博 "${target}" 的定向物理删除`);

      let startMsg = `🗑️ 【CLI 已启动单条微博定向物理清理】\n\n`;
      startMsg += `🆔 目标对象: ${target}\n`;
      startMsg += `⚠️ 操作说明: 将彻底删除该微博的所有备份数据（包括关联本地多媒体资产），并同步剔除 Markdown、JSON、CSV 及数据库记录。\n\n`;
      startMsg += `⏳ 正在执行物理清除，完成后将推送清理明细报告...`;
      await Notifier.sendText(startMsg);

      res = await deletePostData(target);
    }

    if (res.success) {
      logger.info(`CLI 运行成功:\n${res.message}`);
      await Notifier.sendText(res.message);
      await closeDb();
      process.exit(0);
    } else {
      logger.error(`CLI 运行失败:\n${res.message}`);
      await Notifier.sendText(`❌ 【定向物理删除失败】\n\n${res.message}`);
      await closeDb();
      process.exit(1);
    }
  }

  const profileIdx = args.findIndex(arg => arg === '-p' || arg === '--profile');
  if (profileIdx > -1) {
    const specifiedTarget = args[profileIdx + 1];
    const targetUid = (specifiedTarget && /^\d+$/.test(specifiedTarget)) ? specifiedTarget : getOrResolveUid();
    const { BloggerProfileManager } = require('./scraper/BloggerProfileManager');
    logger.info(`CLI：开始定向获取/归档博主 (UID: ${targetUid}) 的详细资料...`);
    const profile = await BloggerProfileManager.getInstance().ensureBloggerProfile(targetUid, undefined, { force: true });
    if (profile) {
      const outPath = path.join(config.OUTPUT_DIR, profile.screenName, `${targetUid}.txt`);
      logger.info(`✅ 博主 ${profile.screenName} (${targetUid}) 资料已成功归档至 ${outPath}`);
      await closeDb();
      process.exit(0);
    } else {
      logger.error(`❌ 获取博主资料失败。`);
      await closeDb();
      process.exit(1);
    }
  }

  const updateCommentsIdx = args.findIndex(arg => arg === '--update-comments' || arg === '-uc');
  if (updateCommentsIdx > -1) {
    const cliArgs = args.slice(2);
    const knownUcFlags = new Set(['--update-comments', '-uc', '--days', '--lookback-mode', '--mode', '--force', '-u', '--uid']);
    const valueTakingFlags = new Set(['--days', '--lookback-mode', '--mode', '-u', '--uid']);
    const getFlagValue = (flag: string): string | undefined => {
      const idx = cliArgs.indexOf(flag);
      if (idx > -1) return cliArgs[idx + 1];
      const eq = cliArgs.find(a => a.startsWith(`${flag}=`));
      return eq !== undefined ? eq.slice(flag.length + 1) : undefined;
    };
    for (let i = 0; i < cliArgs.length; i++) {
      const a = cliArgs[i];
      if (!a.startsWith('-')) continue;
      const baseFlag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      if (!knownUcFlags.has(baseFlag)) {
        logger.error(`❌ 未知参数：${a}（可用选项：--days, --lookback-mode, --mode, --force, -u/--uid）。`);
        process.exit(1);
      }
      if (!a.includes('=') && valueTakingFlags.has(baseFlag)) i++;
    }

    const nextArg = args[updateCommentsIdx + 1];
    const targetPost = nextArg && !nextArg.startsWith('-') ? nextArg : undefined;
    const rawDays = getFlagValue('--days');
    const rawLookbackModeInput = getFlagValue('--lookback-mode');
    const rawModeInput = getFlagValue('--mode');
    const forceFlag = cliArgs.includes('--force');

    let lookbackDays: number | undefined = undefined;
    if (rawDays !== undefined) {
      if (!/^\d+$/.test(rawDays)) {
        logger.error(`❌ 参数错误：--days 需要一个非负整数（收到: "${rawDays}"）。`);
        process.exit(1);
      }
      lookbackDays = parseInt(rawDays, 10);
    }

    let lookbackMode: 'range' | 'exact_day' | undefined = undefined;
    if (rawLookbackModeInput !== undefined) {
      const rawLookbackMode = rawLookbackModeInput.toLowerCase().trim();
      if (rawLookbackMode !== 'exact_day' && rawLookbackMode !== 'range') {
        logger.error(`❌ 参数错误：--lookback-mode 仅支持 range 或 exact_day（收到: "${rawLookbackModeInput}"）。`);
        process.exit(1);
      }
      lookbackMode = rawLookbackMode;
    }

    let updateMode: 'incremental' | 'merge' | undefined = undefined;
    if (rawModeInput !== undefined) {
      const rawMode = rawModeInput.toLowerCase().trim();
      if (rawMode !== 'merge' && rawMode !== 'incremental') {
        logger.error(`❌ 参数错误：--mode 仅支持 incremental 或 merge（收到: "${rawModeInput}"）。`);
        process.exit(1);
      }
      updateMode = rawMode;
    }

    const scraper = new WeiboScraper();
    activeScraper = scraper;
    let res: { success: boolean; message: string };
    let exitCode = 0;
    try {
      if (targetPost) {
        logger.info(`CLI：开始定向更新单条微博 "${targetPost}" 的评论区...`);
        res = await scraper.updateCommentsForPost(targetPost, {
          mode: updateMode,
          force: forceFlag ? true : undefined,
          triggerSource: 'CLI',
        });
      } else {
        logger.info(`CLI：开始批量回访更新旧微博评论区...`);
        res = await scraper.updateCommentsBatch({
          uid: resolvedUid,
          lookbackDays,
          lookbackMode,
          mode: updateMode,
          force: forceFlag,
          triggerSource: 'CLI',
        });
      }

      if (res.success) {
        logger.info(`CLI 评论更新完成:\n${res.message}`);
        await Notifier.sendText(res.message);
        await closeDb();
        exitCode = 0;
      } else {
        logger.error(`CLI 评论更新失败:\n${res.message}`);
        await Notifier.sendText(`❌ 【评论区更新失败报告】\n\n${res.message}`);
        await closeDb();
        exitCode = 1;
      }
    } catch (err: any) {
      logger.error('CLI 评论更新异常终止:', err);
      const isExpired = err?.name === 'SessionExpiredError';
      const tip = isExpired
        ? '❌ 微博登录会话已过期，请重新扫码或同步 Cookie 后再试。'
        : `❌ 评论区更新失败: ${err?.message || err}`;
      await Notifier.sendText(tip);
      try {
        await closeDb();
      } catch (closeErr) {
        logger.warn('关闭数据库连接时出错:', closeErr);
      }
      exitCode = 1;
    } finally {
      activeScraper = null;
    }
    process.exit(exitCode);
  }

  // Check if we should run in Telegram Interactive Daemon Mode
  if (config.DAEMON_MODE) {
    if (config.WEIBO_SESSION_REFRESH_ENABLED) {
      sessionManager.startKeepAlive();
    }
    if (config.TELEGRAM_BOT_TOKEN) {
      try {
        await TelegramBot.start();
      } catch (error: any) {
        logger.error('Telegram 机器人守护进程执行发生致命错误:', error);
        process.exit(1);
      }
    } else {
      logger.warn('已启用守护进程模式 (DAEMON_MODE)，但未配置 Telegram Bot Token。将回退到单次运行模式。');
      await runSingleScrape();
    }
  } else {
    // Normal single-run mode (e.g. for crontabs)
    await runSingleScrape();
  }
}

async function runSingleScrape() {
  const scraper = new WeiboScraper();
  activeScraper = scraper;
  try {
    const { getCrawlModeSummary } = require('./utils/userFileHelper');
    const crawlInfo = getCrawlModeSummary();

    let startMsg = `🚀 【单次增量爬取任务启动】\n\n`;
    startMsg += `👥 目标博主: ${crawlInfo.usersDesc}\n`;
    startMsg += `⚙️ 运行策略:\n`;
    startMsg += `  • 抓取模式: ${crawlInfo.modeDesc}\n`;
    startMsg += `  • 博文过滤: ${config.ONLY_ORIGINAL ? '仅原创博文' : '全量 (原创 + 转发)'}\n`;
    startMsg += `  • 评论抓取: ${config.SCRAPE_COMMENTS ? `已开启 (最大上限: ${config.MAX_COMMENTS_PER_POST} 条/篇)` : '已关闭'}\n`;
    startMsg += `  • 媒体下载: ${getMediaDownloadSummary()}\n`;
    startMsg += `  • 存储格式: ${config.SAVE_TYPES.join(', ')} | 数据库: ${config.DB_TYPE || '未开启'}\n\n`;
    startMsg += `⏳ 任务正在执行中，完成后将推送数据报告...`;
    await Notifier.sendText(startMsg);

    const summary = await scraper.run('CLI');
    await closeDb();
    await Notifier.sendText(summary);
  } catch (error: any) {
    logger.error('微博爬虫运行中发生致命错误:', error);
    try {
      await closeDb();
    } catch { }
    await Notifier.sendText(`❌ 【微博爬虫运行失败】\n\n错误信息: ${error.message || error}`);
    process.exit(1);
  } finally {
    activeScraper = null;
  }
}

start();
