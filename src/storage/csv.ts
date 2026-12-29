import * as fs from 'fs';
import * as path from 'path';
import { ParsedPost, ParsedComment } from '../scraper/parser';

/**
 * Escapes a field for CSV safety according to RFC 4180
 */
function escapeCsvField(val: any): string {
  if (val === null || val === undefined) return '';
  const str = String(val);
  // If the field contains comma, double-quote, or newline, wrap it in double-quotes and double the inner double-quotes.
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

interface CsvCacheEntry {
  ids: Set<string>;
  mtimeMs: number;
  size: number;
}

const csvPostIdsCache = new Map<string, CsvCacheEntry>();
const csvCommentIdsCache = new Map<string, CsvCacheEntry>();

function getCachedIds(csvPath: string, cache: Map<string, CsvCacheEntry>): Set<string> {
  if (!fs.existsSync(csvPath)) {
    cache.delete(csvPath);
    const empty = new Set<string>();
    cache.set(csvPath, { ids: empty, mtimeMs: -1, size: -1 });
    return empty;
  }

  const stat = fs.statSync(csvPath);
  const existing = cache.get(csvPath);
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
    return existing.ids;
  }

  const ids = new Set<string>();
  let readOk = false;
  try {
    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const commaIdx = line.indexOf(',');
      const firstCol = commaIdx !== -1 ? line.substring(0, commaIdx).replace(/^"|"$/g, '') : line;
      if (firstCol) ids.add(firstCol);
    }
    readOk = true;
  } catch {}

  if (readOk) {
    cache.set(csvPath, { ids, mtimeMs: stat.mtimeMs, size: stat.size });
  } else {
    cache.delete(csvPath);
  }
  return ids;
}

function syncCacheStat(csvPath: string, cache: Map<string, CsvCacheEntry>, ids: Set<string>): void {
  try {
    const stat = fs.statSync(csvPath);
    cache.set(csvPath, { ids, mtimeMs: stat.mtimeMs, size: stat.size });
  } catch {}
}

const UTF8_BOM = '\uFEFF';

function atomicWriteFileSync(filePath: string, data: string | Buffer): void {
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, data);
    try {
      fs.renameSync(tempPath, filePath);
    } catch (renameErr: any) {
      if (renameErr?.code === 'EPERM' || renameErr?.code === 'EEXIST' || renameErr?.code === 'EXDEV') {
        fs.copyFileSync(tempPath, filePath);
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

function ensureBom(filePath: string): void {
  try {
    if (!fs.existsSync(filePath)) return;
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(3);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, header, 0, 3, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (bytesRead === 3 && header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf) {
      return;
    }
    const buf = fs.readFileSync(filePath);
    const bomBuffer = Buffer.from([0xef, 0xbb, 0xbf]);
    atomicWriteFileSync(filePath, Buffer.concat([bomBuffer, buf]));
  } catch {}
}

function stripNewlines(val: string | undefined | null): string {
  return val ? val.replace(/\r?\n/g, ' ') : '';
}

export async function appendPostToCsv(post: ParsedPost, userDir: string, monthSubDir: string): Promise<void> {
  const dir = path.join(userDir, monthSubDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const csvPath = path.join(dir, 'posts.csv');
  const fileExists = fs.existsSync(csvPath) && fs.statSync(csvPath).size > 0;

  const row = {
    id: post.id,
    time: post.time,
    content: stripNewlines(post.content),
    reposts_count: post.reposts_count,
    comments_count: post.comments_count,
    attitudes_count: post.attitudes_count,
    device: stripNewlines(post.device),
    ip_location: stripNewlines(post.ip_location),
    cdn_images: (post.cdn_images || []).join(';'),
    local_images: (post.local_images || []).join(';'),
    cdn_videos: (post.cdn_videos || []).join(';'),
    local_videos: (post.local_videos || []).join(';'),
    cdn_livephotos: (post.cdn_livephotos || []).join(';'),
    local_livephotos: (post.local_livephotos || []).join(';'),
    cdn_audios: (post.cdn_audios || []).join(';'),
    local_audios: (post.local_audios || []).join(';'),
    audio_transcript: stripNewlines(post.audio_transcript),
    is_retweet: post.is_retweet ? 1 : 0,
    retweeted_id: post.retweeted_id || '',
    retweeted_user: stripNewlines(post.retweeted_user),
    retweeted_content: stripNewlines(post.retweeted_content)
  };

  const headers = Object.keys(row).join(',') + '\n';
  const rowStr = Object.values(row).map(escapeCsvField).join(',') + '\n';
  const rowLine = rowStr.replace(/\r?\n$/, '');

  if (fileExists) {
    ensureBom(csvPath);
  }
  const knownIds = getCachedIds(csvPath, csvPostIdsCache);

  // Upsert support: 仅当该微博已存在于 posts.csv 中时，才执行全量覆写更新；新微博直接走极速追加
  if (fileExists && knownIds.has(post.id)) {
    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content.split('\n');
    let header = lines[0].replace(/\r$/, '');
    if (!header.startsWith(UTF8_BOM)) {
      header = UTF8_BOM + header;
    }
    const dataLines = lines.slice(1);
    const updatedLines: string[] = [];
    let replaced = false;

    for (const line of dataLines) {
      const cleanLine = line.replace(/\r$/, '');
      if (!cleanLine.trim()) continue;
      const commaIdx = cleanLine.indexOf(',');
      const idCol = commaIdx !== -1 ? cleanLine.substring(0, commaIdx).replace(/^"|"$/g, '') : cleanLine;
      if (idCol === post.id) {
        updatedLines.push(rowLine);
        replaced = true;
      } else {
        updatedLines.push(cleanLine);
      }
    }

    if (!replaced) {
      updatedLines.push(rowLine);
    }

    atomicWriteFileSync(csvPath, Buffer.from([header, ...updatedLines].join('\n') + '\n', 'utf8'));
    syncCacheStat(csvPath, csvPostIdsCache, knownIds);
    return;
  }

  // Ensure atomic file appending with UTF-8 BOM for Excel compatibility
  if (!fileExists) {
    atomicWriteFileSync(csvPath, Buffer.from(UTF8_BOM + headers, 'utf8'));
  }
  fs.appendFileSync(csvPath, rowStr, 'utf8');
  knownIds.add(post.id);
  syncCacheStat(csvPath, csvPostIdsCache, knownIds);
}

export async function appendCommentsToCsv(
  comments: ParsedComment[],
  userDir: string,
  monthSubDir: string,
  options?: { updateExisting?: boolean }
): Promise<void> {
  if (!comments || comments.length === 0) return;

  const updateExisting = Boolean(options?.updateExisting);

  const dir = path.join(userDir, monthSubDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const csvPath = path.join(dir, 'comments.csv');
  const fileExists = fs.existsSync(csvPath) && fs.statSync(csvPath).size > 0;

  const sampleRow = {
    id: '',
    post_id: '',
    parent_id: '',
    time: '',
    content: '',
    user_id: '',
    user_name: '',
    ip_location: '',
    like_count: 0,
    cdn_image: '',
    local_image: ''
  };
  const headers = Object.keys(sampleRow).join(',') + '\n';

  if (fileExists) {
    ensureBom(csvPath);
  }
  // Deduplication using memory-cached comment IDs
  const existingCommentIds = getCachedIds(csvPath, csvCommentIdsCache);

  if (!fileExists) {
    atomicWriteFileSync(csvPath, Buffer.from(UTF8_BOM + headers, 'utf8'));
  }

  const formatCommentRow = (c: ParsedComment): string => {
    const row = {
      id: c.id,
      post_id: c.post_id,
      parent_id: c.parent_id || '',
      time: c.time,
      content: stripNewlines(c.content),
      user_id: c.user_id,
      user_name: stripNewlines(c.user_name),
      ip_location: stripNewlines(c.ip_location),
      like_count: c.like_count,
      cdn_image: c.cdn_image || '',
      local_image: c.local_image || ''
    };
    return Object.values(row).map(escapeCsvField).join(',');
  };

  let appendData = '';
  const appendedIdSet = new Set<string>();
  const updatesById = new Map<string, string>();
  for (const c of comments) {
    if (existingCommentIds.has(c.id)) {
      if (updateExisting || c.local_image) {
        updatesById.set(c.id, formatCommentRow(c));
      }
      continue;
    }
    if (!appendedIdSet.has(c.id)) {
      appendedIdSet.add(c.id);
      appendData += formatCommentRow(c) + '\n';
    }
  }

  if (updatesById.size > 0 && fileExists) {
    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content.split('\n');
    let header = lines[0].replace(/\r$/, '');
    if (!header.startsWith(UTF8_BOM)) {
      header = UTF8_BOM + header;
    }
    const updatedLines: string[] = [];
    let anyChanged = false;
    for (const line of lines.slice(1)) {
      const cleanLine = line.replace(/\r$/, '');
      if (!cleanLine.trim()) continue;
      const commaIdx = cleanLine.indexOf(',');
      const idCol = commaIdx !== -1 ? cleanLine.substring(0, commaIdx).replace(/^"|"$/g, '') : cleanLine;
      const replacement = updatesById.get(idCol);
      if (replacement !== undefined && replacement !== cleanLine) {
        updatedLines.push(replacement);
        anyChanged = true;
      } else {
        updatedLines.push(cleanLine);
      }
    }
    if (anyChanged) {
      atomicWriteFileSync(csvPath, Buffer.from([header, ...updatedLines].join('\n') + '\n', 'utf8'));
      syncCacheStat(csvPath, csvCommentIdsCache, existingCommentIds);
    }
  }

  if (appendData) {
    fs.appendFileSync(csvPath, appendData, 'utf8');
    for (const id of appendedIdSet) {
      existingCommentIds.add(id);
    }
    syncCacheStat(csvPath, csvCommentIdsCache, existingCommentIds);
  }
}
