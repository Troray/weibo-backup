import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import { ParsedPost, ParsedComment } from '../scraper/parser';
import { getDb, initializeSchema } from './db';
import { getBeijingDateParts, isUserListFile, readUsers } from '../utils/userFileHelper';

function getRawBloggerName(uid: string): string {
  try {
    if (isUserListFile()) {
      const match = readUsers().find(u => u.uid === uid);
      if (match?.name) return match.name;
    }
  } catch {}
  return '';
}

export interface LocalPostCandidate {
  id: string;
  user_id: string;
  user_name: string;
  time: string;
  dateStr: string;
  comments_count: number;
  comments_synced_at?: string | null;
  local_comments_count?: number | null;
  remote_comments_count?: number | null;
  source: 'db' | 'json';
}

export interface LocalPostEntry {
  post: ParsedPost;
  comments: ParsedComment[];
  uid: string;
  screenName: string;
  dateStr: string;
  comments_synced_at?: string | null;
  local_comments_count?: number | null;
  remote_comments_count?: number | null;
  source: 'db' | 'json';
}

export interface MergeCommentsResult {
  mergedComments: ParsedComment[];
  addedComments: ParsedComment[];
  updatedComments: ParsedComment[];
  changedComments: ParsedComment[];
}

function safeJsonParseArray(val: any): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.filter(Boolean).map(String);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
    } catch {}
  }
  return [];
}

function safeJsonParseObject(val: any): any {
  if (!val) return null;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {}
  }
  return null;
}

function sanitizeScreenName(screenName: string): string {
  const s = (screenName || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  return !s || s === '.' || s === '..' ? 'unknown_user' : s;
}

function rowToParsedPost(row: any): ParsedPost {
  return {
    id: String(row.id),
    user_id: row.user_id ? String(row.user_id) : undefined,
    user_name: row.user_name ? String(row.user_name) : undefined,
    time: row.time || '',
    content: row.content || '',
    reposts_count: Number(row.reposts_count) || 0,
    comments_count: Number(row.comments_count) || 0,
    attitudes_count: Number(row.attitudes_count) || 0,
    device: row.device || '',
    ip_location: row.ip_location || '',
    cdn_images: safeJsonParseArray(row.cdn_images),
    local_images: safeJsonParseArray(row.local_images),
    cdn_videos: safeJsonParseArray(row.cdn_videos),
    local_videos: safeJsonParseArray(row.local_videos),
    cdn_livephotos: safeJsonParseArray(row.cdn_livephotos),
    local_livephotos: safeJsonParseArray(row.local_livephotos),
    cdn_audios: safeJsonParseArray(row.cdn_audios),
    local_audios: safeJsonParseArray(row.local_audios),
    audio_transcript: row.audio_transcript || '',
    poll: safeJsonParseObject(row.poll),
    is_retweet: Boolean(row.is_retweet),
    retweeted_id: row.retweeted_id || null,
    retweeted_user: row.retweeted_user || null,
    retweeted_content: row.retweeted_content || null,
    raw: null,
  };
}

function rowToParsedComment(row: any): ParsedComment {
  return {
    id: String(row.id),
    post_id: String(row.post_id),
    parent_id: row.parent_id ? String(row.parent_id) : null,
    time: row.time || '',
    content: row.content || '',
    user_id: row.user_id ? String(row.user_id) : '',
    user_name: row.user_name || '',
    ip_location: row.ip_location || '',
    like_count: Number(row.like_count) || 0,
    cdn_image: row.cdn_image || null,
    local_image: row.local_image || null,
    raw: null,
  };
}

function getDateStrFromPostTime(timeStr: string): string {
  const rawDate = (timeStr || '').substring(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return rawDate;
  const ts = Date.parse(timeStr || '');
  if (!isNaN(ts)) return getBeijingDateParts(ts).dateStr;
  return 'unknown-date';
}

function getTargetDateRange(
  lookbackDays: number,
  lookbackMode: 'range' | 'exact_day'
): { allowedDates: Set<string> | null; startDateStr: string | null; endExclusiveDateStr: string | null } {
  const now = Date.now();
  if (lookbackMode === 'exact_day') {
    const targetMs = now - Math.max(0, lookbackDays) * 24 * 3600 * 1000;
    const targetDateStr = getBeijingDateParts(targetMs).dateStr;
    const nextDateStr = getBeijingDateParts(targetMs + 24 * 3600 * 1000).dateStr;
    return {
      allowedDates: new Set([targetDateStr]),
      startDateStr: targetDateStr,
      endExclusiveDateStr: nextDateStr,
    };
  }

  if (!lookbackDays || lookbackDays <= 0) {
    return { allowedDates: null, startDateStr: null, endExclusiveDateStr: null };
  }

  const dates = new Set<string>();
  for (let i = 0; i <= lookbackDays; i++) {
    dates.add(getBeijingDateParts(now - i * 24 * 3600 * 1000).dateStr);
  }
  const cutoffDateStr = getBeijingDateParts(now - lookbackDays * 24 * 3600 * 1000).dateStr;
  return { allowedDates: dates, startDateStr: cutoffDateStr, endExclusiveDateStr: null };
}

/**
 * 列出需要回访检查评论的本地微博候选列表。
 * 优先级：启用 DB 时从数据库高效查询（支持 comments_synced_at 冷却过滤）；否则回退扫描本地 JSON 归档目录。
 */
export async function listLocalPostsForCommentUpdate(options: {
  uids?: string[];
  lookbackDays: number;
  lookbackMode?: 'range' | 'exact_day';
  minIntervalHours?: number;
}): Promise<LocalPostCandidate[]> {
  const { uids, lookbackDays, lookbackMode = 'range', minIntervalHours = 0 } = options;
  const { allowedDates, startDateStr, endExclusiveDateStr } = getTargetDateRange(lookbackDays, lookbackMode);
  const cooldownMs = minIntervalHours > 0 ? minIntervalHours * 3600 * 1000 : 0;
  const nowMs = Date.now();

  if (config.DB_TYPE) {
    try {
      const db = getDb();
      await initializeSchema(db);
      let query = db('posts').select(
        'id',
        'user_id',
        'user_name',
        'time',
        'comments_count',
        'comments_synced_at',
        'local_comments_count',
        'remote_comments_count'
      );

      if (uids && uids.length > 0) {
        query = query.whereIn('user_id', uids);
      }
      if (startDateStr) {
        query = query.where('time', '>=', startDateStr);
      }
      if (endExclusiveDateStr) {
        query = query.where('time', '<', endExclusiveDateStr);
      }

      const rows = await query.orderBy('time', 'desc');
      const candidates: LocalPostCandidate[] = [];
      for (const row of rows) {
        if (cooldownMs > 0 && row.comments_synced_at) {
          const lastSyncMs = Date.parse(row.comments_synced_at);
          if (!isNaN(lastSyncMs) && nowMs - lastSyncMs < cooldownMs) {
            continue;
          }
        }
        candidates.push({
          id: String(row.id),
          user_id: String(row.user_id || ''),
          user_name: String(row.user_name || ''),
          time: String(row.time || ''),
          dateStr: getDateStrFromPostTime(row.time),
          comments_count: Number(row.comments_count) || 0,
          comments_synced_at: row.comments_synced_at || null,
          local_comments_count: row.local_comments_count !== null && row.local_comments_count !== undefined ? Number(row.local_comments_count) : null,
          remote_comments_count: row.remote_comments_count !== null && row.remote_comments_count !== undefined ? Number(row.remote_comments_count) : null,
          source: 'db',
        });
      }
      return candidates;
    } catch (err) {
      logger.error('从数据库查询待更新评论的微博列表失败，尝试回退至 JSON 扫描:', err);
    }
  }

  // Fallback: scan local JSON archives
  return scanJsonPostsForCommentUpdate(uids, allowedDates);
}

function scanJsonPostsForCommentUpdate(uids: string[] | undefined, allowedDates: Set<string> | null): LocalPostCandidate[] {
  const outputDir = config.OUTPUT_DIR;
  if (!fs.existsSync(outputDir)) return [];

  const allowedMonths = allowedDates
    ? new Set(Array.from(allowedDates).map(d => d.substring(0, 7)))
    : null;
  const uidSet = uids && uids.length > 0 ? new Set(uids) : null;

  // Map preferred blogger folders when uid filter is active
  const candidateFolderNames = new Set<string>();
  if (uidSet) {
    for (const uid of uidSet) {
      const rawName = getRawBloggerName(uid);
      if (rawName) {
        candidateFolderNames.add(sanitizeScreenName(rawName));
      }
    }
  }

  const seenIds = new Set<string>();
  const candidates: LocalPostCandidate[] = [];

  let userFolders: fs.Dirent[] = [];
  try {
    userFolders = fs.readdirSync(outputDir, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
  } catch (err) {
    logger.warn(`读取输出目录 ${outputDir} 失败:`, err);
    return [];
  }

  for (const userEntry of userFolders) {
    // If we know the folder name isn't matched by any uid display name, still check if folder contains matching UID posts only when candidateFolderNames is empty
    const userDir = path.join(outputDir, userEntry.name);
    let monthEntries: fs.Dirent[] = [];
    try {
      monthEntries = fs.readdirSync(userDir, { withFileTypes: true }).filter(d => d.isDirectory() && /^\d{4}-\d{2}$/.test(d.name));
    } catch {
      continue;
    }

    for (const monthEntry of monthEntries) {
      if (allowedMonths && !allowedMonths.has(monthEntry.name)) continue;
      const jsonDir = path.join(userDir, monthEntry.name, 'json');
      if (!fs.existsSync(jsonDir)) continue;

      let files: string[] = [];
      try {
        files = fs.readdirSync(jsonDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
      } catch {
        continue;
      }

      for (const file of files) {
        const dateStr = file.replace(/\.json$/, '');
        if (allowedDates && !allowedDates.has(dateStr)) continue;
        const jsonPath = path.join(jsonDir, file);
        try {
          const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          if (!Array.isArray(parsed)) continue;
          for (const item of parsed) {
            const p = item?.post;
            if (!p || !p.id) continue;
            const postId = String(p.id);
            if (seenIds.has(postId)) continue;
            const postUid = String(p.user_id || '');
            if (uidSet && postUid && !uidSet.has(postUid)) continue;
            if (uidSet && !postUid && candidateFolderNames.size > 0 && !candidateFolderNames.has(userEntry.name)) continue;
            seenIds.add(postId);
            const comments = Array.isArray(item.comments) ? item.comments : [];
            candidates.push({
              id: postId,
              user_id: postUid,
              user_name: String(p.user_name || userEntry.name),
              time: String(p.time || ''),
              dateStr: getDateStrFromPostTime(p.time || dateStr),
              comments_count: Number(p.comments_count) || 0,
              comments_synced_at: p.comments_synced_at || null,
              local_comments_count: comments.length,
              remote_comments_count: p.remote_comments_count !== undefined && p.remote_comments_count !== null
                ? Number(p.remote_comments_count)
                : Number(p.comments_count) || 0,
              source: 'json',
            });
          }
        } catch (err) {
          logger.warn(`解析 JSON 文件 ${jsonPath} 失败，已跳过:`, err);
        }
      }
    }
  }

  candidates.sort((a, b) => b.time.localeCompare(a.time));
  return candidates;
}

/**
 * 读取单条微博的本地存档（正文 + 本地媒体路径 + 历史评论）。
 * 回源优先级：DB > JSON。
 */
export async function loadLocalPostEntry(params: {
  postId: string;
  uid?: string;
  screenName?: string;
  dateStr?: string;
}): Promise<LocalPostEntry | null> {
  const { postId, uid, screenName, dateStr } = params;

  // 1. 优先从数据库回读
  if (config.DB_TYPE) {
    try {
      const db = getDb();
      await initializeSchema(db);
      const postRow = await db('posts').where({ id: postId }).first();
      if (postRow) {
        const commentRows = await db('comments').where({ post_id: postId }).orderBy('time', 'asc');
        const post = rowToParsedPost(postRow);
        const comments = commentRows.map(rowToParsedComment);
        const resolvedUid = String(postRow.user_id || uid || '');
        const resolvedName = String(postRow.user_name || screenName || resolvedUid);
        const resolvedDateStr = getDateStrFromPostTime(post.time || dateStr || '');
        return {
          post,
          comments,
          uid: resolvedUid,
          screenName: resolvedName,
          dateStr: resolvedDateStr,
          comments_synced_at: postRow.comments_synced_at || null,
          local_comments_count: postRow.local_comments_count !== null && postRow.local_comments_count !== undefined
            ? Number(postRow.local_comments_count)
            : comments.length,
          remote_comments_count: postRow.remote_comments_count !== null && postRow.remote_comments_count !== undefined
            ? Number(postRow.remote_comments_count)
            : Number(postRow.comments_count) || 0,
          source: 'db',
        };
      }
    } catch (err) {
      logger.warn(`从数据库读取微博 ${postId} 存档失败，尝试回退 JSON:`, err);
    }
  }

  // 2. 回退从本地 JSON 归档读取
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const monthSubDir = dateStr.substring(0, 7);
    const candidateNames = new Set<string>();
    if (screenName) candidateNames.add(sanitizeScreenName(screenName));
    if (uid) {
      const rawName = getRawBloggerName(uid);
      if (rawName) candidateNames.add(sanitizeScreenName(rawName));
    }

    for (const folderName of candidateNames) {
      const jsonPath = path.join(config.OUTPUT_DIR, folderName, monthSubDir, 'json', `${dateStr}.json`);
      const found = findPostInJsonFile(jsonPath, postId, uid, folderName, dateStr);
      if (found) return found;
    }

    // If nickname changed, scan all user folders for this exact date file
    if (fs.existsSync(config.OUTPUT_DIR)) {
      try {
        const dirs = fs.readdirSync(config.OUTPUT_DIR, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
        for (const d of dirs) {
          if (candidateNames.has(d.name)) continue;
          const jsonPath = path.join(config.OUTPUT_DIR, d.name, monthSubDir, 'json', `${dateStr}.json`);
          const found = findPostInJsonFile(jsonPath, postId, uid, d.name, dateStr);
          if (found) return found;
        }
      } catch {}
    }
  }

  return null;
}

function findPostInJsonFile(
  jsonPath: string,
  postId: string,
  fallbackUid: string | undefined,
  folderName: string,
  dateStr: string
): LocalPostEntry | null {
  if (!fs.existsSync(jsonPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    if (!Array.isArray(parsed)) return null;
    const entry = parsed.find(item => String(item?.post?.id || '') === String(postId));
    if (!entry || !entry.post) return null;
    const rawPost = entry.post as ParsedPost;
    const p: ParsedPost = {
      ...rawPost,
      cdn_images: Array.isArray(rawPost.cdn_images) ? rawPost.cdn_images : [],
      local_images: Array.isArray(rawPost.local_images) ? rawPost.local_images : [],
      cdn_videos: Array.isArray(rawPost.cdn_videos) ? rawPost.cdn_videos : [],
      local_videos: Array.isArray(rawPost.local_videos) ? rawPost.local_videos : [],
      cdn_livephotos: Array.isArray(rawPost.cdn_livephotos) ? rawPost.cdn_livephotos : [],
      local_livephotos: Array.isArray(rawPost.local_livephotos) ? rawPost.local_livephotos : [],
      cdn_audios: Array.isArray(rawPost.cdn_audios) ? rawPost.cdn_audios : [],
      local_audios: Array.isArray(rawPost.local_audios) ? rawPost.local_audios : [],
    };
    const comments: ParsedComment[] = Array.isArray(entry.comments) ? entry.comments : [];
    const resolvedUid = String(p.user_id || fallbackUid || '');
    const resolvedName = String(p.user_name || folderName || resolvedUid);
    return {
      post: p,
      comments,
      uid: resolvedUid,
      screenName: resolvedName,
      dateStr: getDateStrFromPostTime(p.time || dateStr),
      comments_synced_at: (p as any).comments_synced_at || null,
      local_comments_count: comments.length,
      remote_comments_count: (p as any).remote_comments_count !== undefined && (p as any).remote_comments_count !== null
        ? Number((p as any).remote_comments_count)
        : Number(p.comments_count) || 0,
      source: 'json',
    };
  } catch (err) {
    logger.warn(`读取 JSON 文件 ${jsonPath} 失败:`, err);
    return null;
  }
}

/**
 * 合并历史本地评论与新抓取的评论（按 comment.id 去重）。
 * - 保留本地已存在但远端已删除/折叠的历史评论；
 * - 保留已下载的 local_image 路径；
 * - 更新点赞数、内容、IP 属地、昵称及 CDN 图片地址。
 */
export function mergeComments(
  existingComments: ParsedComment[],
  fetchedComments: ParsedComment[]
): MergeCommentsResult {
  const mergedMap = new Map<string, ParsedComment>();
  const addedComments: ParsedComment[] = [];
  const updatedComments: ParsedComment[] = [];

  for (const c of existingComments) {
    if (!c || !c.id) continue;
    mergedMap.set(String(c.id), { ...c, id: String(c.id), post_id: String(c.post_id) });
  }

  for (const incoming of fetchedComments) {
    if (!incoming || !incoming.id) continue;
    const id = String(incoming.id);
    const prev = mergedMap.get(id);

    if (!prev) {
      const normalized: ParsedComment = { ...incoming, id, post_id: String(incoming.post_id) };
      mergedMap.set(id, normalized);
      addedComments.push(normalized);
      continue;
    }

    const nextLikeCount = Number(incoming.like_count) || 0;
    const prevLikeCount = Number(prev.like_count) || 0;
    const nextContent = incoming.content || prev.content;
    const nextIp = incoming.ip_location || prev.ip_location;
    const nextUserName = incoming.user_name || prev.user_name;
    const nextCdnImage = incoming.cdn_image || prev.cdn_image || null;
    const nextLocalImage = prev.local_image || incoming.local_image || null;
    const nextParentId = prev.parent_id || incoming.parent_id || null;

    const changed =
      nextLikeCount !== prevLikeCount ||
      nextContent !== prev.content ||
      nextIp !== prev.ip_location ||
      nextUserName !== prev.user_name ||
      nextCdnImage !== (prev.cdn_image || null) ||
      nextLocalImage !== (prev.local_image || null) ||
      nextParentId !== (prev.parent_id || null);

    if (changed) {
      const updated: ParsedComment = {
        ...prev,
        ...incoming,
        id,
        post_id: String(prev.post_id || incoming.post_id),
        parent_id: nextParentId,
        time: incoming.time || prev.time,
        user_id: incoming.user_id || prev.user_id,
        content: nextContent,
        user_name: nextUserName,
        ip_location: nextIp,
        like_count: nextLikeCount,
        cdn_image: nextCdnImage,
        local_image: nextLocalImage,
      };
      mergedMap.set(id, updated);
      updatedComments.push(updated);
    }
  }

  return {
    mergedComments: Array.from(mergedMap.values()),
    addedComments,
    updatedComments,
    changedComments: [...addedComments, ...updatedComments],
  };
}
