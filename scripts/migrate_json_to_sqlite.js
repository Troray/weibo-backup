/**
 * 独立一次性迁移脚本：将本地历史 JSON 归档 (<OUTPUT_DIR>/<博主>/<YYYY-MM>/json/<YYYY-MM-DD>.json)
 * 批量导入到 SQLite 数据库中（幂等 upsert，可重复执行）。
 *
 * 用法：
 *   node scripts/migrate_json_to_sqlite.js
 *   node scripts/migrate_json_to_sqlite.js --output ./output --db ./weibo.sqlite
 *   node scripts/migrate_json_to_sqlite.js --dry-run
 *   node scripts/migrate_json_to_sqlite.js --insert-only   # 仅插入新记录，不覆盖已有记录
 *   node scripts/migrate_json_to_sqlite.js --mark-synced   # 同时用当前时间写入 comments_synced_at
 *
 * 说明：
 *   - 主程序开启 DB_TYPE=sqlite 时不会自动导入历史数据；需要迁移时请手动运行本脚本。
 *   - 本脚本不会修改或删除任何原始 JSON / CSV / Markdown / 媒体文件。
 */
const fs = require('fs');
const path = require('path');
const knex = require('knex');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`
JSON 归档迁移至 SQLite 工具

用法:
  node scripts/migrate_json_to_sqlite.js [选项]

选项:
  -o, --output <dir>   指定 JSON 归档根目录（默认读取 .env 的 OUTPUT_DIR 或 ./output）
  -d, --db <path>      指定目标 SQLite 文件路径（默认读取 .env 的 DB_URI 或 ./weibo.sqlite）
  --dry-run            仅扫描统计待导入数据，不写入数据库
  --insert-only        仅插入数据库中尚不存在的记录，避免覆盖已有更新数据
  --mark-synced        将导入微博的 comments_synced_at 标记为当前时间（仅在原值空时写入）
  -h, --help           显示帮助信息
`);
    process.exit(0);
  }

  let explicitOutput = null;
  let explicitDb = null;

  const knownFlags = new Set(['--dry-run', '--insert-only', '--mark-synced', '--help', '-h']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--output' || arg === '-o') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error(`❌ 参数 ${arg} 缺少有效的目录路径。`);
        process.exit(1);
      }
      explicitOutput = next;
      i++;
    } else if (arg.startsWith('--output=')) {
      const val = arg.slice('--output='.length).trim();
      if (!val) {
        console.error('❌ 参数 --output= 缺少有效的目录路径。');
        process.exit(1);
      }
      explicitOutput = val;
    } else if (arg === '--db' || arg === '-d') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error(`❌ 参数 ${arg} 缺少有效的 SQLite 文件路径。`);
        process.exit(1);
      }
      explicitDb = next;
      i++;
    } else if (arg.startsWith('--db=')) {
      const val = arg.slice('--db='.length).trim();
      if (!val) {
        console.error('❌ 参数 --db= 缺少有效的 SQLite 文件路径。');
        process.exit(1);
      }
      explicitDb = val;
    } else if (arg.startsWith('-') && !knownFlags.has(arg)) {
      console.error(`❌ 未知参数: ${arg}（使用 --help 查看支持的选项）`);
      process.exit(1);
    } else if (!arg.startsWith('-')) {
      console.error(`❌ 未识别的位置参数: ${arg}（请使用 --output / --db 指定路径，--help 查看说明）`);
      process.exit(1);
    }
  }

  const rawDbPath = (explicitDb ?? (process.env.DB_URI || process.env.WEIBO_DB_URI || path.join(process.cwd(), 'weibo.sqlite'))).trim();
  // 防呆与防泄露：在 path.resolve 或打印到 stdout 之前就拦截 MySQL/Postgres 连接串，避免泄露凭证
  if (/^(mysql2?|mariadb|postgres|postgresql):\/\//i.test(rawDbPath)) {
    console.error(
      explicitDb
        ? '❌ --db 参数必须为本地 SQLite 文件路径，不支持 MySQL/PostgreSQL 连接串。'
        : '❌ 检测到 .env 中的 DB_URI 为 MySQL/PostgreSQL 连接串，请通过 --db <本地sqlite文件路径> 显式指定目标 SQLite 文件。'
    );
    process.exit(1);
  }

  const rawOutputDir = explicitOutput ?? (process.env.OUTPUT_DIR || process.env.WEIBO_OUTPUT_DIR || path.join(process.cwd(), 'output'));

  return {
    outputDir: path.isAbsolute(rawOutputDir) ? rawOutputDir : path.resolve(process.cwd(), rawOutputDir),
    dbPath: path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(process.cwd(), rawDbPath),
    dryRun: argv.includes('--dry-run'),
    insertOnly: argv.includes('--insert-only'),
    markSynced: argv.includes('--mark-synced'),
  };
}

function collectJsonFiles(outputDir) {
  const files = [];
  if (!fs.existsSync(outputDir)) return files;

  const userDirs = fs.readdirSync(outputDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'));

  for (const userEntry of userDirs) {
    const userDir = path.join(outputDir, userEntry.name);
    let monthDirs = [];
    try {
      monthDirs = fs.readdirSync(userDir, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^\d{4}-\d{2}$/.test(d.name));
    } catch {
      continue;
    }

    for (const monthEntry of monthDirs) {
      const jsonDir = path.join(userDir, monthEntry.name, 'json');
      if (!fs.existsSync(jsonDir)) continue;
      try {
        const dayFiles = fs.readdirSync(jsonDir)
          .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
          .sort();
        for (const f of dayFiles) {
          files.push({
            jsonPath: path.join(jsonDir, f),
            bloggerFolder: userEntry.name,
          });
        }
      } catch {
        continue;
      }
    }
  }
  return files;
}

async function ensureSchema(db) {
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
  } else {
    if (!(await db.schema.hasColumn('posts', 'local_audios'))) {
      await db.schema.alterTable('posts', (table) => {
        table.text('cdn_audios');
        table.text('local_audios');
        table.text('audio_transcript');
      });
    }
    if (!(await db.schema.hasColumn('posts', 'poll'))) {
      await db.schema.alterTable('posts', (table) => {
        table.text('poll');
      });
    }
    if (!(await db.schema.hasColumn('posts', 'comments_synced_at'))) {
      await db.schema.alterTable('posts', (table) => {
        table.string('comments_synced_at');
        table.integer('local_comments_count');
        table.integer('remote_comments_count');
      });
    }
  }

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
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  console.log('\n================ JSON -> SQLite 历史数据迁移工具 ================');
  console.log(`📂 源归档目录: ${opts.outputDir}`);
  console.log(`🗄️ 目标 SQLite: ${opts.dbPath}`);
  console.log(`⚙️ 运行模式: ${opts.dryRun ? '仅预览统计 (--dry-run)' : (opts.insertOnly ? '仅插入新记录 (--insert-only)' : '安全合并写入 (保留较新数据)')}`);
  console.log('=================================================================\n');

  if (!fs.existsSync(opts.outputDir)) {
    console.error(`❌ 源归档目录不存在: ${opts.outputDir}`);
    process.exit(1);
  }

  const files = collectJsonFiles(opts.outputDir);
  if (files.length === 0) {
    console.log('ℹ️ 未在归档目录中找到任何每日 JSON 文件 (YYYY-MM/json/YYYY-MM-DD.json)。');
    return;
  }

  console.log(`🔍 共扫描到 ${files.length} 个每日 JSON 文件，开始处理...\n`);

  let db = null;
  if (!opts.dryRun) {
    const dbDir = path.dirname(opts.dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: opts.dbPath },
      useNullAsDefault: true,
    });
    await ensureSchema(db);
  }

  let totalPosts = 0;
  let totalComments = 0;
  let skippedPosts = 0;
  let skippedComments = 0;
  let failedFiles = 0;
  const nowIso = new Date().toISOString();
  const startTime = Date.now();

  const mergeJsonArray = (existingRaw, incomingRaw) => {
    const parseArr = (v) => {
      if (!v) return [];
      try {
        const p = JSON.parse(v);
        return Array.isArray(p) ? p.filter(Boolean).map(String) : [];
      } catch {
        return [];
      }
    };
    const existArr = parseArr(existingRaw);
    const incArr = parseArr(incomingRaw);
    if (existArr.length === 0) return JSON.stringify(incArr);
    if (incArr.length === 0) return JSON.stringify(existArr);
    return JSON.stringify(Array.from(new Set([...existArr, ...incArr])));
  };

  try {
    for (const fileInfo of files) {
      let entries;
      try {
        const content = fs.readFileSync(fileInfo.jsonPath, 'utf8');
        entries = JSON.parse(content);
        if (!Array.isArray(entries)) continue;
      } catch (err) {
        failedFiles++;
        console.error(`⚠️ 解析失败已跳过: ${fileInfo.jsonPath} (${err.message})`);
        continue;
      }

      if (opts.dryRun) {
        for (const item of entries) {
          if (!item?.post?.id) continue;
          totalPosts++;
          totalComments += Array.isArray(item.comments) ? item.comments.length : 0;
        }
        continue;
      }

      await db.transaction(async (trx) => {
        const now = new Date();
        for (const item of entries) {
          const post = item?.post;
          if (!post || !post.id) continue;
          const comments = Array.isArray(item.comments) ? item.comments : [];

          const postRow = {
            id: String(post.id),
            user_id: post.user_id ? String(post.user_id) : null,
            user_name: post.user_name || fileInfo.bloggerFolder,
            time: post.time || '',
            content: post.content || '',
            reposts_count: Number(post.reposts_count) || 0,
            comments_count: Number(post.comments_count) || 0,
            attitudes_count: Number(post.attitudes_count) || 0,
            device: post.device || '',
            ip_location: post.ip_location || '',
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
            is_retweet: Boolean(post.is_retweet),
            retweeted_id: post.retweeted_id || null,
            retweeted_user: post.retweeted_user || null,
            retweeted_content: post.retweeted_content || null,
            local_comments_count: comments.length,
            remote_comments_count: post.remote_comments_count !== undefined && post.remote_comments_count !== null
              ? Number(post.remote_comments_count)
              : Number(post.comments_count) || 0,
            updated_at: now,
          };

          const existingPost = await trx('posts').where({ id: postRow.id }).first();
          if (post.comments_synced_at) {
            postRow.comments_synced_at = post.comments_synced_at;
          } else if (opts.markSynced && (!existingPost || !existingPost.comments_synced_at)) {
            postRow.comments_synced_at = nowIso;
          }

          if (existingPost) {
            if (!opts.insertOnly) {
              // 安全合并：保留数据库中已有的较新计数、同步时间、非空媒体路径、转写与投票数据
              const mergedPostRow = {
                ...postRow,
                user_id: postRow.user_id || existingPost.user_id || null,
                user_name: postRow.user_name || existingPost.user_name || '',
                time: postRow.time || existingPost.time || '',
                content: postRow.content || existingPost.content || '',
                device: postRow.device || existingPost.device || '',
                ip_location: postRow.ip_location || existingPost.ip_location || '',
                is_retweet: Boolean(postRow.is_retweet || existingPost.is_retweet),
                retweeted_id: postRow.retweeted_id || existingPost.retweeted_id || null,
                retweeted_user: postRow.retweeted_user || existingPost.retweeted_user || null,
                retweeted_content: postRow.retweeted_content || existingPost.retweeted_content || null,
                cdn_images: mergeJsonArray(existingPost.cdn_images, postRow.cdn_images),
                local_images: mergeJsonArray(existingPost.local_images, postRow.local_images),
                cdn_videos: mergeJsonArray(existingPost.cdn_videos, postRow.cdn_videos),
                local_videos: mergeJsonArray(existingPost.local_videos, postRow.local_videos),
                cdn_livephotos: mergeJsonArray(existingPost.cdn_livephotos, postRow.cdn_livephotos),
                local_livephotos: mergeJsonArray(existingPost.local_livephotos, postRow.local_livephotos),
                cdn_audios: mergeJsonArray(existingPost.cdn_audios, postRow.cdn_audios),
                local_audios: mergeJsonArray(existingPost.local_audios, postRow.local_audios),
                audio_transcript: postRow.audio_transcript || existingPost.audio_transcript || '',
                poll: postRow.poll || existingPost.poll || null,
                reposts_count: Math.max(Number(existingPost.reposts_count) || 0, postRow.reposts_count),
                comments_count: Math.max(Number(existingPost.comments_count) || 0, postRow.comments_count),
                attitudes_count: Math.max(Number(existingPost.attitudes_count) || 0, postRow.attitudes_count),
                local_comments_count: Math.max(Number(existingPost.local_comments_count) || 0, postRow.local_comments_count),
                remote_comments_count: Math.max(Number(existingPost.remote_comments_count) || 0, postRow.remote_comments_count),
              };
              const existSync = existingPost.comments_synced_at ? Date.parse(existingPost.comments_synced_at) : NaN;
              const incSync = postRow.comments_synced_at ? Date.parse(postRow.comments_synced_at) : NaN;
              if (!isNaN(existSync) && (isNaN(incSync) || existSync >= incSync)) {
                mergedPostRow.comments_synced_at = existingPost.comments_synced_at;
              }
              await trx('posts').where({ id: postRow.id }).update(mergedPostRow);
              totalPosts++;
            } else {
              skippedPosts++;
            }
          } else {
            await trx('posts').insert({ ...postRow, created_at: now });
            totalPosts++;
          }

          for (const c of comments) {
            if (!c || !c.id) continue;
            const commentRow = {
              id: String(c.id),
              post_id: String(c.post_id || post.id),
              parent_id: c.parent_id ? String(c.parent_id) : null,
              time: c.time || '',
              content: c.content || '',
              user_id: c.user_id ? String(c.user_id) : '',
              user_name: c.user_name || '',
              ip_location: c.ip_location || '',
              like_count: Number(c.like_count) || 0,
              cdn_image: c.cdn_image || null,
              local_image: c.local_image || null,
              updated_at: now,
            };
            const existingComment = await trx('comments').where({ id: commentRow.id }).first();
            if (existingComment) {
              if (!opts.insertOnly) {
                await trx('comments').where({ id: commentRow.id }).update({
                  ...commentRow,
                  parent_id: existingComment.parent_id || commentRow.parent_id,
                  time: commentRow.time || existingComment.time || '',
                  content: commentRow.content || existingComment.content || '',
                  user_id: commentRow.user_id || existingComment.user_id || '',
                  user_name: commentRow.user_name || existingComment.user_name || '',
                  ip_location: commentRow.ip_location || existingComment.ip_location || '',
                  like_count: Math.max(Number(existingComment.like_count) || 0, commentRow.like_count),
                  cdn_image: commentRow.cdn_image || existingComment.cdn_image || null,
                  local_image: commentRow.local_image || existingComment.local_image || null,
                });
                totalComments++;
              } else {
                skippedComments++;
              }
            } else {
              await trx('comments').insert({ ...commentRow, created_at: now });
              totalComments++;
            }
          }
        }
      });
    }
  } finally {
    if (db) {
      await db.destroy();
    }
  }

  const sec = ((Date.now() - startTime) / 1000).toFixed(2);
  console.log('================ 迁移结果汇总 ================');
  console.log(`📄 扫描文件: ${files.length} 个（解析失败跳过: ${failedFiles} 个）`);
  console.log(`📝 ${opts.dryRun ? '待导入' : '已导入/更新'}微博: ${totalPosts} 条${opts.insertOnly && skippedPosts ? `（跳过已存在: ${skippedPosts} 条）` : ''}`);
  console.log(`💬 ${opts.dryRun ? '待导入' : '已导入/更新'}评论: ${totalComments} 条${opts.insertOnly && skippedComments ? `（跳过已存在: ${skippedComments} 条）` : ''}`);
  console.log(`⏱️ 耗时: ${sec} 秒`);
  console.log('==============================================\n');

  if (!opts.dryRun) {
    console.log('💡 提示：如需让爬虫后续持续写入 SQLite，请在 .env 中设置：');
    console.log('   DB_TYPE=sqlite');
    console.log(`   DB_URI=${path.relative(process.cwd(), opts.dbPath) || opts.dbPath}\n`);
  }

  if (failedFiles > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('❌ 迁移失败:', err);
  process.exit(1);
});
