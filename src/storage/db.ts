import knex, { Knex } from 'knex';
import * as path from 'path';
import * as fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';

let dbInstance: Knex | null = null;
const initializedDbs = new WeakSet<Knex>();
const schemaInitPromises = new WeakMap<Knex, Promise<void>>();

function safeDecodeURIComponent(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function buildMysqlConnectionWithSsl(sanitizedUri: string, ssl: Record<string, any>): Knex.MySqlConnectionConfig {
  let u: URL;
  try {
    u = new URL(sanitizedUri);
  } catch {
    throw new Error('MySQL 连接串格式非法，无法安全配置 SSL 连接（已隐藏原始 URI 防止密码泄露）。请检查特殊字符是否已进行 URL 编码。');
  }
  const conn: Record<string, any> = {
    host: safeDecodeURIComponent(u.hostname).replace(/^\[|\]$/g, ''),
    port: u.port ? parseInt(u.port, 10) : 3306,
    user: safeDecodeURIComponent(u.username),
    password: safeDecodeURIComponent(u.password),
    database: safeDecodeURIComponent(u.pathname.replace(/^\//, '')),
    ssl,
  };
  const passthrough = ['charset', 'timezone', 'connectTimeout', 'dateStrings', 'supportBigNumbers', 'bigNumberStrings'];
  for (const key of passthrough) {
    const val = u.searchParams.get(key);
    if (val !== null) {
      if (key === 'connectTimeout') {
        const parsed = parseInt(val, 10);
        if (!Number.isNaN(parsed) && parsed >= 0) conn[key] = parsed;
      } else {
        conn[key] = val === 'true' ? true : (val === 'false' ? false : val);
      }
    }
  }
  return conn;
}

/**
 * 规范化并清洗 MySQL 连接配置：
 * 1. 本地 / 内网环境（默认）：未指定 SSL 模式且无 CA 证书时，保持原生纯文本传输，绝不注入 ssl 配置，确保本地/内网数据库开箱即用；
 * 2. 云数据库环境：识别连接串中的 ssl-mode / sslmode / ssl 参数并清洗剥离，避免触发 mysql2 驱动配置警告；
 * 3. 自定义 CA 证书：若配置了 DB_SSL_CA，自动加载 CA 证书文件并注入安全 SSL 连接选项；
 * 4. 显式配置覆盖：支持通过环境变量 DB_SSL=true/false 或 URI 参数 (?ssl=true/false) 强制开启或关闭 SSL。
 */
export function resolveMysqlConnection(): string | Knex.MySqlConnectionConfig {
  const rawUri = config.DB_URI;
  let sanitizedUri = rawUri;
  let sslRequested: boolean | undefined = config.DB_SSL;
  let removedSslParam = false;

  try {
    const parsed = new URL(rawUri);
    const sslParam = parsed.searchParams.get('ssl');
    const sslModeParam = parsed.searchParams.get('ssl-mode') || parsed.searchParams.get('sslmode');

    if (sslParam !== null) {
      if (['false', '0', 'disable', 'off', 'no'].includes(sslParam.toLowerCase())) {
        if (sslRequested === undefined) sslRequested = false;
      } else if (['true', '1', 'require', 'required', 'on', 'yes'].includes(sslParam.toLowerCase())) {
        if (sslRequested === undefined) sslRequested = true;
      }
      parsed.searchParams.delete('ssl');
      removedSslParam = true;
    }

    if (sslModeParam !== null) {
      const modeLower = sslModeParam.toLowerCase();
      if (modeLower === 'disable') {
        if (sslRequested === undefined) sslRequested = false;
      } else if (modeLower === 'prefer' || modeLower === 'allow') {
        // Leave sslRequested undefined so non-SSL local servers keep working unless DB_SSL=true
      } else {
        if (sslRequested === undefined) sslRequested = true;
      }
      parsed.searchParams.delete('ssl-mode');
      parsed.searchParams.delete('sslmode');
      removedSslParam = true;
    }

    sanitizedUri = parsed.toString();
  } catch {
    if (/[\?&]ssl=(false|0|disable|off|no)(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = false;
    } else if (/[\?&]ssl=(true|1|require|required|on|yes)(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = true;
    }

    if (/[\?&]ssl-?mode=disable(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = false;
    } else if (/[\?&]ssl-?mode=(prefer|allow)(?:&|$)/i.test(rawUri)) {
      // Leave sslRequested undefined for prefer/allow
    } else if (/[\?&]ssl-?mode=[^&]+/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = true;
    }

    let cleaned = rawUri
      .replace(/[?&]ssl-mode=[^&]*/gi, '')
      .replace(/[?&]sslmode=[^&]*/gi, '')
      .replace(/[?&]ssl=[^&]*/gi, '')
      .replace(/\?&/, '?')
      .replace(/\?$/, '');
    if (!cleaned.includes('?') && cleaned.includes('&')) {
      cleaned = cleaned.replace('&', '?');
    }
    if (cleaned !== rawUri) {
      sanitizedUri = cleaned;
      removedSslParam = true;
    }
  }

  if (removedSslParam) {
    logger.info('已自动处理并剥离 MySQL 连接串中不被 mysql2 驱动直接支持的 ssl-mode/ssl 参数，避免触发驱动警告。');
  }

  // 0. 显式禁用 SSL（DB_SSL=false 或 URI ?ssl=false/sslmode=disable）优先级最高
  if (config.DB_SSL === false) {
    return sanitizedUri;
  }

  // 1. 自定义 CA 证书：若配置了 DB_SSL_CA，优先加载证书并启用安全 SSL 连接
  if (config.DB_SSL_CA) {
    const caPath = path.isAbsolute(config.DB_SSL_CA)
      ? config.DB_SSL_CA
      : path.resolve(process.cwd(), config.DB_SSL_CA);
    if (!fs.existsSync(caPath)) {
      throw new Error(`指定的 DB_SSL_CA 证书文件不存在: ${caPath}（已拒绝静默降级为明文连接）。`);
    }
    logger.info(`已加载自定义 MySQL SSL CA 证书: ${caPath}`);
    return buildMysqlConnectionWithSsl(sanitizedUri, {
      ca: fs.readFileSync(caPath),
      rejectUnauthorized: config.DB_SSL_REJECT_UNAUTHORIZED,
    });
  }

  // 2. 若显式或推导需要启用 SSL（如云数据库的 ssl-mode 参数或 DB_SSL=true）
  if (sslRequested === true) {
    logger.info(`已启用 MySQL SSL 安全加密连接 (rejectUnauthorized=${config.DB_SSL_REJECT_UNAUTHORIZED})。`);
    return buildMysqlConnectionWithSsl(sanitizedUri, {
      rejectUnauthorized: config.DB_SSL_REJECT_UNAUTHORIZED,
    });
  }

  // 3. 默认情况（本地环境、内网无 SSL 数据库）：原生明文连接，不注入 ssl 参数
  return sanitizedUri;
}

/**
 * 规范化并清洗 PostgreSQL 连接配置：
 * 1. 本地 / 内网环境（默认）：未指定 SSL 模式且无 CA 证书时，保持原生纯文本传输；
 * 2. 兼容云服务商（如 Aiven, Supabase, Neon）连接串中自带的 sslmode / ssl-mode / ssl 参数；
 * 3. 剥离 query 中的 sslmode，避免 pg 驱动内部覆盖 rejectUnauthorized 选项并引发 self-signed certificate in certificate chain 错误；
 * 4. 支持 DB_SSL_REJECT_UNAUTHORIZED（默认为 true；若连接自签名云数据库证书链请显式设为 false）；
 * 5. 支持 DB_SSL_CA 自定义证书加载；
 * 6. 支持 DB_SSL 环境变量显式强控。
 */
export function resolvePostgresConnection(): string | Knex.PgConnectionConfig {
  const rawUri = config.DB_URI;
  let sanitizedUri = rawUri;
  let sslRequested: boolean | undefined = config.DB_SSL;
  let removedSslParam = false;

  try {
    const parsed = new URL(rawUri);
    const sslParam = parsed.searchParams.get('ssl');
    const sslModeParam = parsed.searchParams.get('sslmode') || parsed.searchParams.get('ssl-mode');

    if (sslParam !== null) {
      if (['false', '0', 'disable', 'off', 'no'].includes(sslParam.toLowerCase())) {
        if (sslRequested === undefined) sslRequested = false;
      } else if (['true', '1', 'require', 'required', 'on', 'yes'].includes(sslParam.toLowerCase())) {
        if (sslRequested === undefined) sslRequested = true;
      }
      parsed.searchParams.delete('ssl');
      removedSslParam = true;
    }

    if (sslModeParam !== null) {
      const modeLower = sslModeParam.toLowerCase();
      if (modeLower === 'disable') {
        if (sslRequested === undefined) sslRequested = false;
      } else if (modeLower === 'prefer' || modeLower === 'allow') {
        // Leave sslRequested undefined so non-SSL local servers keep working unless DB_SSL=true
      } else {
        if (sslRequested === undefined) sslRequested = true;
      }
      parsed.searchParams.delete('sslmode');
      parsed.searchParams.delete('ssl-mode');
      removedSslParam = true;
    }

    sanitizedUri = parsed.toString();
  } catch {
    if (/[\?&]ssl=(false|0|disable|off|no)(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = false;
    } else if (/[\?&]ssl=(true|1|require|required|on|yes)(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = true;
    }

    if (/[\?&]ssl-?mode=disable(?:&|$)/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = false;
    } else if (/[\?&]ssl-?mode=(prefer|allow)(?:&|$)/i.test(rawUri)) {
      // Leave sslRequested undefined for prefer/allow
    } else if (/[\?&]ssl-?mode=[^&]+/i.test(rawUri)) {
      if (sslRequested === undefined) sslRequested = true;
    }

    let cleaned = rawUri
      .replace(/[?&]sslmode=[^&]*/gi, '')
      .replace(/[?&]ssl-mode=[^&]*/gi, '')
      .replace(/[?&]ssl=[^&]*/gi, '')
      .replace(/\?&/, '?')
      .replace(/\?$/, '');
    if (!cleaned.includes('?') && cleaned.includes('&')) {
      cleaned = cleaned.replace('&', '?');
    }
    if (cleaned !== rawUri) {
      sanitizedUri = cleaned;
      removedSslParam = true;
    }
  }

  // 0. 显式禁用 SSL（DB_SSL=false）优先级最高
  if (config.DB_SSL === false) {
    return sanitizedUri;
  }

  // 1. 自定义 CA
  if (config.DB_SSL_CA) {
    const caPath = path.isAbsolute(config.DB_SSL_CA)
      ? config.DB_SSL_CA
      : path.resolve(process.cwd(), config.DB_SSL_CA);
    if (!fs.existsSync(caPath)) {
      throw new Error(`指定的 DB_SSL_CA 证书文件不存在: ${caPath}（已拒绝静默降级为明文连接）。`);
    }
    logger.info(`已加载自定义 PostgreSQL SSL CA 证书: ${caPath}`);
    return {
      connectionString: sanitizedUri,
      ssl: {
        ca: fs.readFileSync(caPath),
        rejectUnauthorized: config.DB_SSL_REJECT_UNAUTHORIZED,
      },
    } as any;
  }

  // 2. 启用 SSL
  if (sslRequested === true) {
    if (removedSslParam) {
      logger.info(`已自动规范化 PostgreSQL 连接参数并配置安全连接 (rejectUnauthorized=${config.DB_SSL_REJECT_UNAUTHORIZED})。`);
    }
    return {
      connectionString: sanitizedUri,
      ssl: {
        rejectUnauthorized: config.DB_SSL_REJECT_UNAUTHORIZED,
      },
    } as any;
  }

  // 3. 默认明文连接
  return sanitizedUri;
}

export function getDb(): Knex {
  if (dbInstance) return dbInstance;

  let dbConfig: Knex.Config;

  if (config.DB_TYPE === 'sqlite') {
    const dbPath = path.isAbsolute(config.DB_URI) 
      ? config.DB_URI 
      : path.resolve(process.cwd(), config.DB_URI);
    
    // Create folder for SQLite file if it doesn't exist
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    dbConfig = {
      client: 'better-sqlite3',
      connection: {
        filename: dbPath,
      },
      useNullAsDefault: true,
    };
    logger.info(`Database connection initialized for SQLite at: ${dbPath}`);
  } else if (config.DB_TYPE === 'mysql') {
    dbConfig = {
      client: 'mysql2',
      connection: resolveMysqlConnection() as any,
    };
    logger.info(`Database connection initialized for MySQL.`);
  } else if (config.DB_TYPE === 'postgres') {
    dbConfig = {
      client: 'pg',
      connection: resolvePostgresConnection() as any,
    };
    logger.info(`Database connection initialized for PostgreSQL.`);
  } else {
    throw new Error(`Unsupported database type: ${config.DB_TYPE}`);
  }

  dbInstance = knex(dbConfig);
  return dbInstance;
}

export async function initializeSchema(db: Knex): Promise<void> {
  if (initializedDbs.has(db)) return;
  const inflight = schemaInitPromises.get(db);
  if (inflight) return inflight;

  const task = initializeSchemaInternal(db).then(() => {
    initializedDbs.add(db);
  }).finally(() => {
    schemaInitPromises.delete(db);
  });
  schemaInitPromises.set(db, task);
  return task;
}

async function initializeSchemaInternal(db: Knex): Promise<void> {
  // Create posts table
  const hasPosts = await db.schema.hasTable('posts');
  if (!hasPosts) {
    await db.schema.createTable('posts', (table) => {
      table.string('id').primary();
      table.string('user_id');
      table.string('user_name');
      table.string('time');
      table.text('content');
      table.integer('reposts_count');
      table.integer('comments_count');
      table.integer('attitudes_count');
      table.string('device');
      table.string('ip_location');
      table.text('cdn_images');
      table.text('local_images');
      table.text('cdn_videos');
      table.text('local_videos');
      table.text('cdn_livephotos');
      table.text('local_livephotos');
      table.text('cdn_audios');
      table.text('local_audios');
      table.text('audio_transcript');
      table.text('poll');
      table.boolean('is_retweet');
      table.string('retweeted_id');
      table.string('retweeted_user');
      table.text('retweeted_content');
      table.string('comments_synced_at');
      table.integer('local_comments_count');
      table.integer('remote_comments_count');
      table.timestamps(true, true);
    });
    logger.info('Table "posts" created.');
  } else {
    // Migration: check if audio columns exist in existing posts table
    const hasAudiosCol = await db.schema.hasColumn('posts', 'local_audios');
    if (!hasAudiosCol) {
      await db.schema.alterTable('posts', (table) => {
        table.text('cdn_audios');
        table.text('local_audios');
        table.text('audio_transcript');
      });
      logger.info('Migrated table "posts": added audio columns.');
    }
    const hasPollCol = await db.schema.hasColumn('posts', 'poll');
    if (!hasPollCol) {
      await db.schema.alterTable('posts', (table) => {
        table.text('poll');
      });
      logger.info('Migrated table "posts": added poll column.');
    }
    const hasCommentsSyncedAtCol = await db.schema.hasColumn('posts', 'comments_synced_at');
    if (!hasCommentsSyncedAtCol) {
      await db.schema.alterTable('posts', (table) => {
        table.string('comments_synced_at');
        table.integer('local_comments_count');
        table.integer('remote_comments_count');
      });
      logger.info('Migrated table "posts": added comment sync metadata columns.');
    }
  }

  // Create comments table
  const hasComments = await db.schema.hasTable('comments');
  if (!hasComments) {
    await db.schema.createTable('comments', (table) => {
      table.string('id').primary();
      table.string('post_id');
      table.string('parent_id');
      table.string('time');
      table.text('content');
      table.string('user_id');
      table.string('user_name');
      table.string('ip_location');
      table.integer('like_count');
      table.string('cdn_image');
      table.string('local_image');
      table.timestamps(true, true);
    });
    logger.info('Table "comments" created.');
  }

  // Create user_profiles table
  const hasProfiles = await db.schema.hasTable('user_profiles');
  if (!hasProfiles) {
    await db.schema.createTable('user_profiles', (table) => {
      table.string('uid').primary();
      table.string('screen_name');
      table.string('gender');
      table.string('birthday');
      table.string('constellation');
      table.string('location');
      table.string('ip_location');
      table.text('education');
      table.text('career');
      table.string('sunshine_credit');
      table.string('created_at_weibo');
      table.boolean('verified');
      table.string('verified_type');
      table.string('verified_reason');
      table.string('real_auth');
      table.string('real_name');
      table.integer('followers_count');
      table.integer('friends_count');
      table.integer('statuses_count');
      table.string('total_cnt');
      table.text('description');
      table.text('avatar_url');
      table.string('avatar_local');
      table.text('cover_phone_url');
      table.string('cover_phone_local');
      table.text('cover_web_url');
      table.string('cover_web_local');
      table.text('raw_json');
      table.timestamps(true, true);
    });
    logger.info('Table "user_profiles" created.');
  } else {
    // Migration: check if real_name column exists in existing user_profiles table
    const hasRealNameCol = await db.schema.hasColumn('user_profiles', 'real_name');
    if (!hasRealNameCol) {
      await db.schema.alterTable('user_profiles', (table) => {
        table.string('real_name');
      });
      logger.info('Migrated table "user_profiles": added real_name column.');
    }
  }
}

export async function upsertPost(db: Knex, post: any): Promise<void> {
  const now = new Date();
  const dbData: Record<string, any> = {
    id: post.id,
    user_id: post.user_id,
    user_name: post.user_name,
    time: post.time,
    content: post.content,
    reposts_count: post.reposts_count,
    comments_count: post.comments_count,
    attitudes_count: post.attitudes_count,
    device: post.device,
    ip_location: post.ip_location,
    cdn_images: JSON.stringify(post.cdn_images || []),
    local_images: JSON.stringify(post.local_images || []),
    cdn_videos: JSON.stringify(post.cdn_videos || []),
    local_videos: JSON.stringify(post.local_videos || []),
    cdn_livephotos: JSON.stringify(post.cdn_livephotos || []),
    local_livephotos: JSON.stringify(post.local_livephotos || []),
    cdn_audios: JSON.stringify(post.cdn_audios || []),
    local_audios: JSON.stringify(post.local_audios || []),
    audio_transcript: post.audio_transcript || '',
    poll: post.poll ? JSON.stringify(post.poll) : null,
    is_retweet: post.is_retweet,
    retweeted_id: post.retweeted_id,
    retweeted_user: post.retweeted_user,
    retweeted_content: post.retweeted_content,
  };

  if (post.comments_synced_at !== undefined) {
    dbData.comments_synced_at = post.comments_synced_at;
  }
  if (post.local_comments_count !== undefined) {
    dbData.local_comments_count = post.local_comments_count;
  }
  if (post.remote_comments_count !== undefined) {
    dbData.remote_comments_count = post.remote_comments_count;
  }

  const updatePayload = { ...dbData, updated_at: now };
  await db('posts')
    .insert({ ...updatePayload, created_at: now })
    .onConflict('id')
    .merge(updatePayload);
}

export async function updatePostCommentSyncMeta(
  db: Knex,
  postId: string,
  meta: {
    comments_synced_at: string;
    local_comments_count?: number;
    remote_comments_count?: number;
    reposts_count?: number;
    comments_count?: number;
    attitudes_count?: number;
  }
): Promise<void> {
  const updateData: Record<string, any> = {
    comments_synced_at: meta.comments_synced_at,
    updated_at: new Date(),
  };
  if (meta.local_comments_count !== undefined) updateData.local_comments_count = meta.local_comments_count;
  if (meta.remote_comments_count !== undefined) updateData.remote_comments_count = meta.remote_comments_count;
  if (meta.reposts_count !== undefined) updateData.reposts_count = meta.reposts_count;
  if (meta.comments_count !== undefined) updateData.comments_count = meta.comments_count;
  if (meta.attitudes_count !== undefined) updateData.attitudes_count = meta.attitudes_count;
  await db('posts').where({ id: postId }).update(updateData);
}

export async function upsertComment(db: Knex, comment: any): Promise<void> {
  const now = new Date();
  const dbData = {
    id: comment.id,
    post_id: comment.post_id,
    parent_id: comment.parent_id,
    time: comment.time,
    content: comment.content,
    user_id: comment.user_id,
    user_name: comment.user_name,
    ip_location: comment.ip_location,
    like_count: comment.like_count,
    cdn_image: comment.cdn_image || null,
    local_image: comment.local_image || null
  };

  const updatePayload = { ...dbData, updated_at: now };
  await db('comments')
    .insert({ ...updatePayload, created_at: now })
    .onConflict('id')
    .merge(updatePayload);
}

export async function upsertUserProfile(db: Knex, profile: any): Promise<void> {
  await initializeSchema(db);
  const now = new Date();
  const dbData = {
    uid: profile.uid,
    screen_name: profile.screenName,
    gender: profile.gender,
    birthday: profile.birthday || '',
    constellation: profile.constellation || '',
    location: profile.location || '',
    ip_location: profile.ipLocation || '',
    education: profile.education || '',
    career: profile.career || '',
    sunshine_credit: profile.sunshineCredit || '',
    created_at_weibo: profile.createdAt || '',
    verified: profile.verified,
    verified_type: profile.verifiedType || '',
    verified_reason: profile.verifiedReason || '',
    real_auth: profile.realAuth || '',
    real_name: profile.realName || '',
    followers_count: profile.followersCount || 0,
    friends_count: profile.friendsCount || 0,
    statuses_count: profile.statusesCount || 0,
    total_cnt: profile.totalInteractions || '',
    description: profile.description || '',
    avatar_url: profile.media?.avatarUrl || '',
    avatar_local: profile.media?.avatarLocalPath || '',
    cover_phone_url: profile.media?.coverPhoneUrl || '',
    cover_phone_local: profile.media?.coverPhoneLocalPath || '',
    cover_web_url: profile.media?.coverWebUrl || '',
    cover_web_local: profile.media?.coverWebLocalPath || '',
    raw_json: JSON.stringify({ rawInfo: profile.rawInfo, rawDetail: profile.rawDetail })
  };

  const updatePayload = { ...dbData, updated_at: now };
  await db('user_profiles')
    .insert({ ...updatePayload, created_at: now })
    .onConflict('uid')
    .merge(updatePayload);
}

export async function closeDb(): Promise<void> {
  if (dbInstance) {
    await dbInstance.destroy();
    dbInstance = null;
    logger.info('Database connection closed.');
  }
}
