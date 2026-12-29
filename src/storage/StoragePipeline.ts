import * as path from 'path';
import * as fs from 'fs';
import { config } from '../config';
import { logger, formatPostLabel, logColor } from '../utils/logger';
import { ParsedPost, ParsedComment } from '../scraper/parser';
import { MediaDownloader } from '../downloader/MediaDownloader';
import { getDb, initializeSchema, upsertPost, upsertComment, updatePostCommentSyncMeta } from './db';
import { appendPostToCsv, appendCommentsToCsv } from './csv';
import { appendPostToMarkdown } from './markdown';

export class StoragePipeline {
  private downloader: MediaDownloader;

  constructor() {
    this.downloader = new MediaDownloader();
  }

  /**
   * Initializes the pipeline, including database tables.
   */
  async initialize(): Promise<void> {
    if (!config.DB_TYPE) {
      logger.info('数据库持久化已禁用 (WEIBO_DB_TYPE 未配置)。');
      return;
    }
    try {
      const db = getDb();
      await initializeSchema(db);
    } catch (err) {
      logger.error('流水线初始化数据库表结构失败:', err);
      throw err;
    }
  }

  /**
   * Helper to resolve output directory paths for a post.
   */
  private getStorageDirs(post: ParsedPost, screenName: string) {
    let sanitizedScreenName = (screenName || '').replace(/[\\/:*?"<>|]/g, '_').trim();
    if (!sanitizedScreenName || sanitizedScreenName === '.' || sanitizedScreenName === '..') {
      sanitizedScreenName = 'unknown_user';
    }
    const userDir = path.join(config.OUTPUT_DIR, sanitizedScreenName);
    const rawMonth = (post.time || '').substring(0, 7);
    const monthSubDir = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : 'unknown-month';
    const monthDir = path.join(userDir, monthSubDir);

    if (!fs.existsSync(monthDir)) {
      fs.mkdirSync(monthDir, { recursive: true });
    }
    return { sanitizedScreenName, userDir, monthSubDir, monthDir };
  }

  /**
   * Helper to upsert a daily JSON entry for a post and its comments.
   */
  private saveDailyJson(post: any, comments: any[], monthDir: string, options?: { preserveRaw?: boolean }): void {
    const jsonDir = path.join(monthDir, 'json');
    if (!fs.existsSync(jsonDir)) {
      fs.mkdirSync(jsonDir, { recursive: true });
    }
    const rawDate = (post.time || '').substring(0, 10);
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : 'unknown-date';
    const jsonPath = path.join(jsonDir, `${dateStr}.json`);

    let dailyPosts: any[] = [];
    if (fs.existsSync(jsonPath)) {
      try {
        const content = fs.readFileSync(jsonPath, 'utf8');
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed)) {
          dailyPosts = parsed;
        }
      } catch (e) {
        const backupPath = `${jsonPath}.corrupt.${Date.now()}`;
        try {
          fs.copyFileSync(jsonPath, backupPath);
          logger.error(`解析已存在的 JSON 文件 ${jsonPath} 失败，已备份损坏文件至 ${backupPath}:`, e);
        } catch (backupErr) {
          logger.error(`解析并备份 JSON 文件 ${jsonPath} 失败:`, e, backupErr);
          throw e;
        }
      }
    }

    const existingIndex = dailyPosts.findIndex(item => String(item?.post?.id || '') === String(post.id));
    let finalPost = post;
    let finalComments = comments;

    // 当从数据库回读再回写每日 JSON 时，保留原 JSON 中已有的 raw 与未传入的同步元数据
    if (options?.preserveRaw && existingIndex > -1) {
      const existingEntry = dailyPosts[existingIndex];
      const existingPost = existingEntry?.post;
      if (existingPost) {
        const patch: Record<string, any> = {};
        if ((finalPost.raw === null || finalPost.raw === undefined) && existingPost.raw !== undefined && existingPost.raw !== null) {
          patch.raw = existingPost.raw;
        }
        if (finalPost.comments_synced_at === undefined && existingPost.comments_synced_at) {
          patch.comments_synced_at = existingPost.comments_synced_at;
        }
        if (Object.keys(patch).length > 0) {
          finalPost = { ...finalPost, ...patch };
        }
      }
      if (Array.isArray(existingEntry?.comments) && existingEntry.comments.length > 0) {
        const rawMap = new Map<string, any>();
        for (const ec of existingEntry.comments) {
          if (ec && ec.id && ec.raw !== undefined && ec.raw !== null) {
            rawMap.set(String(ec.id), ec.raw);
          }
        }
        if (rawMap.size > 0) {
          finalComments = finalComments.map((c: any) => {
            if (c && (c.raw === null || c.raw === undefined) && rawMap.has(String(c.id))) {
              return { ...c, raw: rawMap.get(String(c.id)) };
            }
            return c;
          });
        }
      }
    }

    const newEntry = {
      post: finalPost,
      comments: finalComments
    };

    if (existingIndex > -1) {
      dailyPosts[existingIndex] = newEntry;
    } else {
      dailyPosts.push(newEntry);
    }

    const tempPath = `${jsonPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(dailyPosts, null, 2), 'utf8');
      try {
        fs.renameSync(tempPath, jsonPath);
      } catch (renameErr: any) {
        if (renameErr?.code === 'EPERM' || renameErr?.code === 'EEXIST' || renameErr?.code === 'EXDEV') {
          fs.copyFileSync(tempPath, jsonPath);
          fs.unlinkSync(tempPath);
        } else {
          throw renameErr;
        }
      }
    } catch (err) {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
      throw err;
    }
  }

  /**
   * 先行安全归档博文正文及多媒体（正文优先模式）。
   * 在耗时较长的海量评论抓取之前，先把正文、超清视频、图片等保存到本地，确保突发中断不丢正文与多媒体。
   */
  async processPost(
    post: ParsedPost,
    screenName: string,
    uid: string
  ): Promise<void> {
    const { userDir, monthSubDir, monthDir } = this.getStorageDirs(post, screenName);

    const enrichedPost = {
      ...post,
      user_id: uid,
      user_name: screenName
    };

    const label = formatPostLabel(post.time, post.id);

    // 1. 下载博文多媒体
    logger.info(`  ├─ 🖼️ 媒体: 图片 ${post.cdn_images.length} | 视频 ${post.cdn_videos.length} | 实况 ${post.cdn_livephotos.length} | 语音 ${post.cdn_audios?.length || 0} (${post.is_retweet ? '转发' : '原创'})`);
    try {
      const localMedia = await this.downloader.downloadPostMedia(
        post.id,
        post.time,
        post.cdn_images,
        post.cdn_videos,
        post.cdn_livephotos,
        post.cdn_audios || [],
        userDir,
        monthSubDir,
        post.is_retweet
      );

      enrichedPost.local_images = localMedia.localImages;
      enrichedPost.local_videos = localMedia.localVideos;
      enrichedPost.local_livephotos = localMedia.localLivePhotos;
      enrichedPost.local_audios = localMedia.localAudios;

      // 同步回原 post 对象引用，保证外部报告和统计准确
      post.local_images = localMedia.localImages;
      post.local_videos = localMedia.localVideos;
      post.local_livephotos = localMedia.localLivePhotos;
      post.local_audios = localMedia.localAudios;
    } catch (mediaErr) {
      logger.error(`为微博 ${post.id} 下载媒体资源出错:`, mediaErr);
    }

    const archivedTargets: string[] = [];

    // 2. 写入数据库 posts 表
    if (config.DB_TYPE) {
      try {
        const db = getDb();
        await upsertPost(db, enrichedPost);
        archivedTargets.push('DB');
      } catch (dbErr) {
        logger.error(`预先保存微博 ${post.id} 到数据库失败:`, dbErr);
      }
    }

    // 3. 写入 CSV
    if (config.SAVE_TYPES.includes('csv')) {
      try {
        await appendPostToCsv(enrichedPost, userDir, monthSubDir);
        archivedTargets.push('CSV');
      } catch (csvErr) {
        logger.error(`预先写入微博 ${post.id} 到 CSV 失败:`, csvErr);
      }
    }

    // 4. 写入 Markdown (此时评论暂为空数组)
    if (config.SAVE_TYPES.includes('markdown')) {
      try {
        await appendPostToMarkdown(enrichedPost, [], userDir, monthSubDir, uid);
        archivedTargets.push('MD');
      } catch (mdErr) {
        logger.error(`预先写入微博 ${post.id} 到 Markdown 失败:`, mdErr);
      }
    }

    // 5. 写入 JSON (此时评论暂为空数组)
    if (config.SAVE_TYPES.includes('json')) {
      try {
        this.saveDailyJson(enrichedPost, [], monthDir);
        archivedTargets.push('JSON');
      } catch (jsonErr) {
        logger.error(`预先写入微博 ${post.id} 到 JSON 发生错误:`, jsonErr);
      }
    }

    logger.info(`  ├─ 💾 ${label} 正文及媒体已预先归档 (${archivedTargets.join(' / ') || '无'})`);
  }

  /**
   * 分批追加已抓取的评论到数据库和 CSV（增量高效保存）
   */
  async appendCommentsBatch(
    post: ParsedPost,
    commentsBatch: ParsedComment[],
    screenName: string,
    uid: string
  ): Promise<void> {
    if (!commentsBatch || commentsBatch.length === 0) return;
    const { userDir, monthSubDir } = this.getStorageDirs(post, screenName);

    // 1. 批量追加/更新到数据库
    if (config.DB_TYPE) {
      try {
        const db = getDb();
        for (const comment of commentsBatch) {
          await upsertComment(db, comment);
        }
      } catch (dbErr) {
        logger.error(`流式保存微博 ${post.id} 评论批次 (${commentsBatch.length} 条) 到数据库失败:`, dbErr);
      }
    }

    // 2. 批量追加到 CSV (内置去重)
    if (config.SAVE_TYPES.includes('csv')) {
      try {
        await appendCommentsToCsv(commentsBatch, userDir, monthSubDir);
      } catch (csvErr) {
        logger.error(`流式追加微博 ${post.id} 评论批次 (${commentsBatch.length} 条) 到 CSV 失败:`, csvErr);
      }
    }
  }

  /**
   * 评论抓取完成（或中断收尾）时最终全量更新同步 Markdown / JSON / DB / CSV。
   */
  async finishPostComments(
    post: ParsedPost,
    allComments: ParsedComment[],
    screenName: string,
    uid: string
  ): Promise<void> {
    const { userDir, monthSubDir, monthDir } = this.getStorageDirs(post, screenName);
    const enrichedPost = {
      ...post,
      user_id: uid,
      user_name: screenName
    };

    const label = formatPostLabel(post.time, post.id);
    let enrichedComments = [...allComments];
    // 下载评论媒体（若开启）
    if (config.DOWNLOAD_COMMENT_MEDIA && allComments.length > 0) {
      logger.debug(`开始为微博 ${post.id} 的评论下载媒体资源...`);
      try {
        const commentMediaMap = await this.downloader.downloadCommentMedia(
          allComments,
          userDir,
          monthSubDir
        );
        enrichedComments = allComments.map(c => {
          const localPath = commentMediaMap.get(c.id) ?? c.local_image ?? null;
          c.local_image = localPath;
          return {
            ...c,
            local_image: localPath
          };
        });
      } catch (commentMediaErr) {
        logger.error(`为微博 ${post.id} 下载评论媒体资源出错:`, commentMediaErr);
      }
    }

    const syncedTargets: string[] = [];

    // 1. 确保数据库完整
    if (config.DB_TYPE) {
      try {
        const db = getDb();
        await upsertPost(db, enrichedPost);
        for (const comment of enrichedComments) {
          await upsertComment(db, comment);
        }
        syncedTargets.push('DB');
      } catch (dbErr) {
        logger.error(`最终同步微博 ${post.id} 及评论到数据库失败:`, dbErr);
      }
    }

    // 2. 确保 CSV 补齐（appendCommentsToCsv 自带去重，幂等安全）
    if (config.SAVE_TYPES.includes('csv')) {
      try {
        await appendPostToCsv(enrichedPost, userDir, monthSubDir);
        if (enrichedComments.length > 0) {
          await appendCommentsToCsv(enrichedComments, userDir, monthSubDir);
        }
        syncedTargets.push('CSV');
      } catch (csvErr) {
        logger.error(`最终同步微博 ${post.id} 到 CSV 失败:`, csvErr);
      }
    }

    // 3. 原地覆盖更新 Markdown（替换 postBlock，加入完整评论列表）
    if (config.SAVE_TYPES.includes('markdown')) {
      try {
        await appendPostToMarkdown(enrichedPost, enrichedComments, userDir, monthSubDir, uid);
        syncedTargets.push('MD');
      } catch (mdErr) {
        logger.error(`最终覆盖更新微博 ${post.id} 到 Markdown 失败:`, mdErr);
      }
    }

    // 4. 原地覆盖更新每日 JSON
    if (config.SAVE_TYPES.includes('json')) {
      try {
        this.saveDailyJson(enrichedPost, enrichedComments, monthDir);
        syncedTargets.push('JSON');
      } catch (jsonErr) {
        logger.error(`最终写入微博 ${post.id} 到 JSON 发生错误:`, jsonErr);
      }
    }

    logger.info(`  └─ ${logColor.green('✅')} ${label} 微博及 ${enrichedComments.length} 条评论已全部写入 (${syncedTargets.join(' / ') || '无'})`);
  }

  /**
   * 仅更新单条微博的评论区与互动统计（不重新下载正文媒体，保留原有本地媒体路径）。
   */
  async updatePostCommentsOnly(
    post: ParsedPost,
    mergedComments: ParsedComment[],
    changedComments: ParsedComment[],
    screenName: string,
    uid: string,
    meta: {
      syncedAt: string;
      remoteCommentsCount: number;
      writeFiles: boolean;
      updateSyncMeta?: boolean;
    }
  ): Promise<{ persisted: boolean; syncedTargets: string[]; failedTargets: string[] }> {
    const { userDir, monthSubDir, monthDir } = this.getStorageDirs(post, screenName);
    const shouldUpdateSyncMeta = meta.updateSyncMeta !== false && Boolean(meta.syncedAt);
    const enrichedPost: any = {
      ...post,
      user_id: uid,
      user_name: screenName,
      local_comments_count: mergedComments.length,
      remote_comments_count: meta.remoteCommentsCount,
    };
    if (shouldUpdateSyncMeta) {
      enrichedPost.comments_synced_at = meta.syncedAt;
    }

    // 若本次没有新增或变更评论，仅刷新数据库中的同步时间元数据，避免无谓重写本地文件
    if (!meta.writeFiles) {
      if (config.DB_TYPE && shouldUpdateSyncMeta) {
        try {
          const db = getDb();
          await initializeSchema(db);
          await updatePostCommentSyncMeta(db, post.id, {
            comments_synced_at: meta.syncedAt,
            local_comments_count: mergedComments.length,
            remote_comments_count: meta.remoteCommentsCount,
            reposts_count: post.reposts_count,
            comments_count: post.comments_count,
            attitudes_count: post.attitudes_count,
          });
          return { persisted: true, syncedTargets: ['DB'], failedTargets: [] };
        } catch (dbErr) {
          logger.error(`更新微博 ${post.id} 评论同步元数据失败:`, dbErr);
          return { persisted: false, syncedTargets: [], failedTargets: ['DB'] };
        }
      }
      return { persisted: true, syncedTargets: [], failedTargets: [] };
    }

    // 1. 仅下载新增/尚未有本地路径的评论图片（已存在的自动跳过）
    let finalMerged = [...mergedComments];
    let finalChanged = [...changedComments];
    if (config.DOWNLOAD_COMMENT_MEDIA && finalChanged.length > 0) {
      const needMedia = finalChanged.filter(c => c.cdn_image && !c.local_image);
      if (needMedia.length > 0) {
        try {
          const commentMediaMap = await this.downloader.downloadCommentMedia(
            needMedia,
            userDir,
            monthSubDir
          );
          finalMerged = finalMerged.map(c => {
            const localPath = commentMediaMap.get(c.id);
            if (!localPath) return c;
            return { ...c, local_image: localPath };
          });
          finalChanged = finalChanged.map(c => {
            const localPath = commentMediaMap.get(c.id);
            if (!localPath) return c;
            return { ...c, local_image: localPath };
          });
        } catch (mediaErr) {
          logger.error(`为微博 ${post.id} 下载新增评论媒体失败:`, mediaErr);
        }
      }
    }

    const syncedTargets: string[] = [];
    const failedTargets: string[] = [];

    // 2. 使用事务原子更新数据库（仅写入新增或变更的评论，防止中途异常导致状态不一致）
    //    若已启用数据库且数据库写入失败，则中止后续本地文件写入，防止 DB 与文件状态分叉。
    if (config.DB_TYPE) {
      try {
        const db = getDb();
        await initializeSchema(db);
        await db.transaction(async (trx) => {
          await upsertPost(trx, enrichedPost);
          for (const comment of finalChanged) {
            await upsertComment(trx, comment);
          }
        });
        syncedTargets.push('DB');
      } catch (dbErr) {
        failedTargets.push('DB');
        logger.error(`更新微博 ${post.id} 评论到数据库失败（已跳过本次文件覆写以保持一致）:`, dbErr);
        return { persisted: false, syncedTargets, failedTargets };
      }
    }

    // 3. 更新 CSV（posts.csv 保留原本地媒体路径，comments.csv 支持刷新已存在行的点赞数/内容）
    if (config.SAVE_TYPES.includes('csv')) {
      try {
        await appendPostToCsv(enrichedPost, userDir, monthSubDir);
        if (finalChanged.length > 0) {
          await appendCommentsToCsv(finalChanged, userDir, monthSubDir, { updateExisting: true });
        }
        syncedTargets.push('CSV');
      } catch (csvErr) {
        failedTargets.push('CSV');
        logger.error(`更新微博 ${post.id} 评论到 CSV 失败:`, csvErr);
      }
    }

    // 4. 原地替换 Markdown 评论区
    if (config.SAVE_TYPES.includes('markdown')) {
      try {
        await appendPostToMarkdown(enrichedPost, finalMerged, userDir, monthSubDir, uid);
        syncedTargets.push('MD');
      } catch (mdErr) {
        failedTargets.push('MD');
        logger.error(`更新微博 ${post.id} 评论到 Markdown 失败:`, mdErr);
      }
    }

    // 5. 原地替换每日 JSON（保留已有 raw 字段）
    if (config.SAVE_TYPES.includes('json')) {
      try {
        this.saveDailyJson(enrichedPost, finalMerged, monthDir, { preserveRaw: true });
        syncedTargets.push('JSON');
      } catch (jsonErr) {
        failedTargets.push('JSON');
        logger.error(`更新微博 ${post.id} 评论到 JSON 失败:`, jsonErr);
      }
    }

    const label = formatPostLabel(post.time, post.id);
    if (syncedTargets.length > 0) {
      logger.info(`  └─ ${logColor.green('🔄')} ${label} 评论区已合并更新（总 ${finalMerged.length} 条 | 变更 ${finalChanged.length} 条 | ${syncedTargets.join(' / ')}${failedTargets.length ? ` | 失败: ${failedTargets.join('/')}` : ''}）`);
    } else if (failedTargets.length > 0) {
      logger.error(`  └─ ${logColor.red('❌')} ${label} 评论区全部存储目标写入失败（${failedTargets.join(' / ')}）`);
    }
    const persisted = syncedTargets.length > 0 || failedTargets.length === 0;
    return { persisted, syncedTargets, failedTargets };
  }

  /**
   * 原生经典模式：一次性处理整篇博文与评论（适合评论量较少的小博文，或作为统一入口）。
   */
  async process(
    post: ParsedPost,
    comments: ParsedComment[],
    screenName: string,
    uid: string
  ): Promise<void> {
    const { userDir, monthSubDir, monthDir } = this.getStorageDirs(post, screenName);

    // Attach user screen name & uid fields to post data (used in DB)
    const enrichedPost = {
      ...post,
      user_id: uid,
      user_name: screenName
    };

    const label = formatPostLabel(post.time, post.id);

    // 2. Download media assets concurrently
    logger.info(`  ├─ 🖼️ 媒体: 图片 ${post.cdn_images.length} | 视频 ${post.cdn_videos.length} | 实况 ${post.cdn_livephotos.length} | 语音 ${post.cdn_audios?.length || 0} (${post.is_retweet ? '转发' : '原创'})`);
    try {
      const localMedia = await this.downloader.downloadPostMedia(
        post.id,
        post.time,
        post.cdn_images,
        post.cdn_videos,
        post.cdn_livephotos,
        post.cdn_audios || [],
        userDir,
        monthSubDir,
        post.is_retweet
      );

      enrichedPost.local_images = localMedia.localImages;
      enrichedPost.local_videos = localMedia.localVideos;
      enrichedPost.local_livephotos = localMedia.localLivePhotos;
      enrichedPost.local_audios = localMedia.localAudios;

      // 修复：必须同时同步回传入的原 post 引用，确保外部 Scraper 统计和报告准确
      post.local_images = localMedia.localImages;
      post.local_videos = localMedia.localVideos;
      post.local_livephotos = localMedia.localLivePhotos;
      post.local_audios = localMedia.localAudios;
    } catch (mediaErr) {
      logger.error(`为微博 ${post.id} 下载媒体资源出错:`, mediaErr);
    }

    // 2.5 Download comment media concurrently
    let enrichedComments = [...comments];
    if (config.DOWNLOAD_COMMENT_MEDIA && comments.length > 0) {
      logger.debug(`开始为微博 ${post.id} 的评论下载媒体资源...`);
      try {
        const commentMediaMap = await this.downloader.downloadCommentMedia(
          comments,
          userDir,
          monthSubDir
        );
        enrichedComments = comments.map(c => {
          const localPath = commentMediaMap.get(c.id) ?? c.local_image ?? null;
          c.local_image = localPath;
          return {
            ...c,
            local_image: localPath
          };
        });
      } catch (commentMediaErr) {
        logger.error(`为微博 ${post.id} 下载评论媒体资源出错:`, commentMediaErr);
      }
    }

    const savedTargets: string[] = [];

    // 3. Save to database (SQLite / MySQL / Postgres)
    if (config.DB_TYPE) {
      try {
        const db = getDb();
        await upsertPost(db, enrichedPost);
        
        for (const comment of enrichedComments) {
          await upsertComment(db, comment);
        }
        savedTargets.push('DB');
      } catch (dbErr) {
        logger.error(`保存微博 ${post.id} 到数据库失败:`, dbErr);
      }
    }

    // 4. Save to CSV
    if (config.SAVE_TYPES.includes('csv')) {
      try {
        await appendPostToCsv(enrichedPost, userDir, monthSubDir);
        if (enrichedComments.length > 0) {
          await appendCommentsToCsv(enrichedComments, userDir, monthSubDir);
        }
        savedTargets.push('CSV');
      } catch (csvErr) {
        logger.error(`写入微博 ${post.id} 到 CSV 失败:`, csvErr);
      }
    }

    // 5. Save to Markdown
    if (config.SAVE_TYPES.includes('markdown')) {
      try {
        await appendPostToMarkdown(enrichedPost, enrichedComments, userDir, monthSubDir, uid);
        savedTargets.push('MD');
      } catch (mdErr) {
        logger.error(`写入微博 ${post.id} 到 Markdown 失败:`, mdErr);
      }
    }

    // 6. Save raw JSON file
    if (config.SAVE_TYPES.includes('json')) {
      try {
        this.saveDailyJson(enrichedPost, enrichedComments, monthDir);
        savedTargets.push('JSON');
      } catch (jsonErr) {
        logger.error(`写入微博 ${post.id} 到 JSON 发生错误:`, jsonErr);
      }
    }

    logger.info(`  └─ ${logColor.green('✅')} ${label} 微博及 ${enrichedComments.length} 条评论已全部写入 (${savedTargets.join(' / ') || '无'})`);
  }
}
