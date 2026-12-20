/**
 * 批量迁移历史 Markdown 日报存档：
 * 1. 从同月 json/YYYY-MM-DD.json 补充解析投票数据（poll）并原地重渲染（保留已有长正文与本地媒体路径）。
 * 2. 对没有对应 JSON 的旧 Markdown 条目，通过正则将 `## 📝 微博 [ID](url)` 升级为 `## HH:mm:ss` + `📝 微博 [ID](url)`。
 *
 * 用法:
 *   node scripts/migrate_markdown_archive.js --dry-run   # 仅预览统计，不修改文件
 *   node scripts/migrate_markdown_archive.js             # 执行原地迁移
 *   node scripts/migrate_markdown_archive.js --backup    # 迁移前保存 .bak 备份
 */

const fs = require('fs');
const path = require('path');

const distConfigPath = path.join(__dirname, '..', 'dist', 'config.js');
const distParserPath = path.join(__dirname, '..', 'dist', 'scraper', 'parser.js');
const distMarkdownPath = path.join(__dirname, '..', 'dist', 'storage', 'markdown.js');

if (!fs.existsSync(distConfigPath) || !fs.existsSync(distParserPath) || !fs.existsSync(distMarkdownPath)) {
  console.error('❌ 未找到编译产物 dist/，请先执行 npm run build');
  process.exit(1);
}

const { config } = require(distConfigPath);
const { parsePost } = require(distParserPath);
const { appendPostToMarkdown } = require(distMarkdownPath);

const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run');
const createBackup = args.includes('--backup');
const userArgIdx = args.indexOf('--user');
const targetUser = userArgIdx !== -1 ? args[userArgIdx + 1] : null;

const outputRoot = path.resolve(config.OUTPUT_DIR || path.join(__dirname, '..', 'output'));
console.log(`📂 扫描输出目录: ${outputRoot}`);
const MONTH_DIR_RE = /^\d{4}-\d{2}$/;
const MD_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;
const OLD_HEADING_RE = /## 📝 微博 \[([^\]]+)\]\((https?:\/\/[^)]+)\)(\r?\n\r?\n)📅 \*\*发布时间\*\*: ([^\r\n]+)/g;

function resolveUidFromUserDir(userDir) {
  try {
    const files = fs.readdirSync(userDir);
    const txt = files.find(f => /^\d+\.txt$/.test(f));
    if (txt) return txt.replace('.txt', '');
  } catch {}
  return '';
}

function migrateHeadingsByRegex(content) {
  let count = 0;
  const updated = content.replace(OLD_HEADING_RE, (full, id, url, sep, timeStr) => {
    const timeMatch = timeStr.match(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})/);
    const displayTime = timeMatch ? timeMatch[1] : id;
    count++;
    return `## ${displayTime}\n\n📝 微博 [${id}](${url})${sep}📅 **发布时间**: ${timeStr}`;
  });
  return { updated, count };
}

async function run() {
  if (!fs.existsSync(outputRoot)) {
    console.error(`❌ output 目录不存在: ${outputRoot}`);
    process.exit(1);
  }

  const userDirs = fs.readdirSync(outputRoot, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .filter(d => !targetUser || d.name === targetUser);

  let totalMdFiles = 0;
  let totalJsonPostsUpdated = 0;
  let totalPollsAdded = 0;
  let totalRegexHeadingsUpdated = 0;
  let totalFilesModified = 0;

  for (const userEntry of userDirs) {
    const userDir = path.join(outputRoot, userEntry.name);
    const fallbackUid = resolveUidFromUserDir(userDir);

    const monthDirs = fs.readdirSync(userDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && MONTH_DIR_RE.test(d.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const monthEntry of monthDirs) {
      const monthSubDir = monthEntry.name;
      const monthDir = path.join(userDir, monthSubDir);
      const jsonDir = path.join(monthDir, 'json');

      const mdFiles = fs.readdirSync(monthDir)
        .filter(f => MD_FILE_RE.test(f))
        .sort();

      for (const mdFile of mdFiles) {
        totalMdFiles++;
        const dateStr = mdFile.replace('.md', '');
        const mdPath = path.join(monthDir, mdFile);
        const jsonPath = path.join(jsonDir, `${dateStr}.json`);

        const originalMd = fs.readFileSync(mdPath, 'utf8');
        let fileChanged = false;
        let jsonEntries = [];

        if (fs.existsSync(jsonPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
            if (Array.isArray(parsed)) {
              jsonEntries = parsed;
            }
          } catch (err) {
            console.warn(`⚠️ 解析 JSON 失败，跳过 JSON 重渲染 (${jsonPath}): ${err.message}`);
          }
        }

        const hasOldHeading = OLD_HEADING_RE.test(originalMd);
        OLD_HEADING_RE.lastIndex = 0;

        let postsWithPoll = 0;
        const enrichedEntries = [];
        for (const item of jsonEntries) {
          if (!item || !item.post || !item.post.id) continue;
          const post = { ...item.post };
          if (!post.poll && post.raw) {
            const reparsed = parsePost(post.raw);
            if (reparsed.poll) {
              post.poll = reparsed.poll;
              postsWithPoll++;
            }
          }
          enrichedEntries.push({ post, comments: item.comments || [] });
        }

        const needsJsonRender = enrichedEntries.length > 0 && (hasOldHeading || postsWithPoll > 0);

        if (isDryRun) {
          if (needsJsonRender) {
            totalJsonPostsUpdated += enrichedEntries.length;
            totalPollsAdded += postsWithPoll;
            totalFilesModified++;
          } else if (hasOldHeading) {
            const { count } = migrateHeadingsByRegex(originalMd);
            if (count > 0) {
              totalRegexHeadingsUpdated += count;
              totalFilesModified++;
            }
          }
          continue;
        }

        if (createBackup && (needsJsonRender || hasOldHeading)) {
          fs.copyFileSync(mdPath, `${mdPath}.bak`);
        }

        if (needsJsonRender) {
          for (const { post, comments } of enrichedEntries) {
            const uid = post.user_id || post.raw?.user?.idstr || String(post.raw?.user?.id || '') || fallbackUid;
            const enrichedPost = {
              ...post,
              user_id: uid,
              user_name: post.user_name || userEntry.name,
            };
            await appendPostToMarkdown(enrichedPost, comments, userDir, monthSubDir, uid);
            totalJsonPostsUpdated++;
          }
          totalPollsAdded += postsWithPoll;
          fileChanged = true;
        }

        // 正则兜底：处理未出现在 JSON 中的旧格式条目
        const afterJsonMd = fs.readFileSync(mdPath, 'utf8');
        const { updated, count } = migrateHeadingsByRegex(afterJsonMd);
        if (count > 0) {
          fs.writeFileSync(mdPath, updated, 'utf8');
          totalRegexHeadingsUpdated += count;
          fileChanged = true;
        }

        if (fileChanged) {
          totalFilesModified++;
        }
      }
    }
  }

  console.log(`\n${isDryRun ? '🔍 [DRY-RUN 预览]' : '✅ [迁移完成]'}`);
  console.log(`- 扫描 Markdown 日报文件: ${totalMdFiles} 个`);
  console.log(`- 涉及变更文件数: ${totalFilesModified} 个`);
  console.log(`- 通过 JSON 重渲染微博数: ${totalJsonPostsUpdated} 条（其中补全历史投票: ${totalPollsAdded} 条）`);
  console.log(`- 通过正则兜底转换标题数: ${totalRegexHeadingsUpdated} 条`);
}

run().catch((err) => {
  console.error('❌ 迁移脚本执行失败:', err);
  process.exit(1);
});
