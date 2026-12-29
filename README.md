# 🤖 Weibo Backup - 微博数据备份与下载小工具

**weibo-backup** 是一个超轻量的微博备份与归档工具（weibo backup / weibo archiver）。支持扫码登录、原画视频与实况照片的全量与增量下载，并可导出为 Markdown、CSV 或 SQLite。集成 Telegram 机器人交互，并支持企业微信/钉钉/飞书通知。适合需要长期保存微博内容与多格式导出的用户和团队。

基于 Node.js 与 TypeScript 开发，使用原生的网络请求和解析方式，与常见的使用 Playwright/Puppeteer/Selenium 的爬虫不同，运行起来只占几十兆内存，不仅冷启动非常快，即使在几十块钱一年的超低配 VPS 服务器、NAS 或个人电脑后台挂着跑，也不会卡顿。

---

## 📌 它能帮你做什么？

1. **📷 图片、视频、Live Photo 全搞定，绝不漏抓**：
   - 很多微博包含十几张图片，或者图片和视频混在一起发，传统脚本容易解析不到。本项目能自动提取全部资源；
   - 视频会自动从多种清晰度里挑出**最清晰的原画版本（最高可达 1080P/2K/4K）**下载；
   - 支持苹果实况照片（Live Photo），既保存高清静止封面，也把真实会动的 `.mov` 视频源一起下载回来。
2. **📱 手机扫码即可登录，一次登录长期有效**：
   - 支持在黑框框控制台里直接打印字符二维码，用微博手机 App 扫一下就能登录；
   - 登录凭证会自动保存在本地，下一次运行直接自动复用，不用每次都去扫码。
3. **📁 排版整齐，支持多种保存格式**：
   - **Markdown 日报**：按年月分文件夹，每天生成一个 `.md` 文件，图片视频直接嵌在文档里，评论也像盖楼一样排好，用 Obsidian、VS Code 或 Typora 打开就能像刷微博一样看；
   - **Excel 表格 (CSV)**：把每条微博的时间、内容、点赞数、评论数整理成表格，方便筛选和统计；
   - **原始数据 (JSON)**：保留微博官方接口返回的全部原始数据，方便折腾与二次开发；
   - **数据库存储**：自带 SQLite 单文件数据库（不用安装数据库软件就能用），也支持连接 MySQL 或 PostgreSQL。
4. **⏳ 聪明的时间游标，只同步最新内容**：
   - 今天抓完后，程序会自动记下最后一条微博的时间。明天再运行，它会自动接着上次的地方往后抓，绝不浪费时间和磁盘去重复下载老内容。
5. **🎯 支持定向抓取与定向删除**：
   - 看到某条特别想存的微博？直接把微博网页链接复制进命令，就能单独抓下来；
   - 手抖抓错了某天？一条命令就能把本地图片、视频、表格、文档和数据库记录彻底清理干净。
6. **🤖 手机随时远程遥控 (Telegram 机器人)**：
   - 放在服务器后台挂着时，可以通过 Telegram 随时给它发指令，比如查查状态、让它马上抓一次、远程扫码登录、甚至临时加减博主名单。
7. **☁️ 任务后置扩展脚本与网盘自动同步 (Post-Crawl Hook)**：
   - 抓取完成后自动调用你的外部脚本（Python / Shell / PowerShell）或命令行工具（如 `rclone`）；
   - 轻松实现将本地备份自动化同步至 Alist、OneDrive、百度网盘、阿里云盘或远程 NAS；
   - 支持智能判定触发策略（如仅当有新内容时才同步）、阶梯超时熔断保护，并将网盘上传摘要合并推送至 Telegram 通知与终端日志。
8. **🔄 旧微博评论增量回访更新**：
   - 微博刚发出来时往往只有几条评论，后续几天才会陆续增加。开启回访后，程序会定期回访旧微博并合并新增评论与楼中楼回复（不重下正文和媒体，不丢历史评论）；
   - 支持 `incremental`（按时间倒序增量早停，省流量）与 `merge`（全量合并去重）两种策略，可跟随定时主任务串行执行，也可独立设定回访时间；
   - 配合 SQLite 数据库（可用迁移脚本导入历史 JSON）即可加速筛选并记录同步冷却时间。

---

## 📁 项目目录长什么样？

```text
weibo-backup/
├── src/                       # 核心源代码
│   ├── config.ts              # 读取 .env 配置文件的代码
│   ├── index.ts               # 程序的主入口
│   ├── auth/                  # 专门负责扫码登录、检查有没有掉线
│   ├── scraper/               # 核心爬虫：请求微博、解析文字、图片、视频和评论
│   ├── downloader/            # 核心下载器：负责把图片、视频、实况照片多线程下载到本地
│   ├── storage/               # 负责把抓到的内容存成 Markdown、表格、数据库、JSON
│   └── utils/                 # 各种辅助工具（日志、Telegram机器人、时间转换等）
├── scripts/                   # 辅助脚本（后置网盘同步示例、JSON 迁移 SQLite 等）
├── output/                    # 默认下载下来的所有内容都存在这里
├── userid.txt                 # 你想抓哪些博主？把他们的数字 ID 写在这个文件里
├── state.json                 # 扫码成功后自动生成的登录凭据（注意不要发给别人）
├── config-editor.html         # 双击即可打开的可视化 .env 配置工作台（免安装/离线可用）
├── .env.example               # 配置项参考模板
├── .env                       # 你的专属配置文件（开关、下载选项都在这里调）
├── package.json               # 项目配置文件
└── tsconfig.json              # TypeScript 编译配置
```

---

## 🛠️ 新手快速上手指南

### 第一步：准备运行环境
电脑上需要有 **Node.js**（建议版本 20 或以上）。如果还没安装，去 [Node.js 官网](https://nodejs.org/) 下载安装即可。

### 第二步：下载代码并安装依赖
在终端（或 PowerShell / 命令提示符）里进入项目根目录：
```bash
# 推荐使用 pnpm 安装（也可以用 npm install）
pnpm install
```

### 第三步：生成配置文件
最推荐的方式是直接双击打开项目根目录下的 **`config-editor.html`**（无需启动服务，完全离线运行）：
- 在网页里通过开关、下拉和输入框可视化配置全部 **60 项**选项；
- 支持导入或粘贴已有 `.env`，自带跨选项生效提醒、默认示例与实时差异对比；
- 配好后点击右上角「**预览 / 导出**」，下载（或复制）保存为项目根目录的 `.env` 即可。

当然，也可以手动复制一份配置模板后用文本编辑器修改：
```bash
# Windows PowerShell 下执行：
copy .env.example .env

# Mac / Linux 终端下执行：
cp .env.example .env
```

### 第四步：编译代码
将代码转为可以直接运行的 JavaScript：
```bash
pnpm build
```

### 第五步：开始运行
```bash
node dist/index.js
```
第一次运行时，终端里会打印出一个黑白二维码，拿起手机打开微博 App 扫一扫确认登录，程序就会开始自动为你抓取数据啦！

---

## 📄 怎么添加你想备份的博主？(`userid.txt`)

项目根目录下的 `userid.txt` 是你的“博主清单”。如果没有就自己创建一个。它的用法非常简单直白：

### 1. 基础书写格式
```text
# 每一行写一个博主，格式是：博主数字UID [名字] [上次抓取到的时间] [结束时间]
# 分隔符支持管道符“ | ”或空格（单个空格、多个空格、制表符均可自动识别）
# 井号 "#" 开头的行会被当作备注跳过

1234567890 2026-10-10
1234567890 科技小侦探 2026-09-27T01:52:51+08:00
6634214154 | 宋雨琦_i-dle | 2026-01-01T00:00:00
9876543210 摄影达人老王
5462416458
# 以上这几种写法都可以，一行一个博主
```

### 2. 怎么获取博主的数字 UID？
1. 在电脑浏览器打开博主的微博主页，比如：`https://weibo.com/u/1234567890` 或者 `https://weibo.com/1234567890`；
2. 网址里的那串**纯数字**（例如 `1234567890`）就是该博主的 UID。

### 3. 超贴心的小细节：
- **不用自己手打博主名字**：添加新博主时，你**只需要在文件里写那串纯数字 UID** 就够了！程序第一次抓取时，会自动向微博询问博主真实的昵称，并自动帮你把名字工工整整地写回 `userid.txt` 里，以后一眼就能看明白是谁。
- **不用自己管时间**：每次抓完微博，程序会自动在末尾加上一串类似 `2026-09-27T...` 的时间记录，表示“这个博主已经抓到这个时候了”。下一次运行时，它会自动从这个时间接着往后抓，省时又省硬盘空间。
- **想暂时暂停某个人怎么办？**：直接在这一行的最前面加一个 `#` 号（比如 `# 9876543210`），程序就会跳过他，等想抓的时候把 `#` 删掉就行。

---

## 💻 常用命令行（CLI）使用方法

除了直接打 `node dist/index.js` 自动把列表里所有人最新微博抓一遍之外，你还可以用各种参数进行精准操作：

### 1. 命令行参数一览

| 常用参数 | 完整参数 | 说明与用法 |
| :--- | :--- | :--- |
| *(无参数)* | | 默认模式。把 `userid.txt` 里的所有博主挨个同步最新微博。 |
| `-s [UID/浏览器]` | `--sync-cookie` | **从浏览器同步凭据**。一键从本机浏览器 (Firefox/Chrome/Edge/360/115等) 提取长期有效凭证，生成 `state.json`，免扫码。 |
| `-c <目标>` | `--crawl-post` | **定向抓取**。目标可以是一条微博的网页链接、短码、或者某一天。 |
| `-d <目标>` | `--delete-post` | **定向删除**。把某条微博或某一天的本地文件、数据库记录全部清理干净。 |
| `-p [UID]` | `--profile` | **博主资料归档**。定向获取/更新博主个人详细资料档案，并下载超清原画头像与手机/电脑端主页背景图。 |
| `-uc [目标]` | `--update-comments` | **旧微博评论回访**。单独回访更新已有微博的评论区（不重下正文媒体，保留历史评论）；可配合 `--days`、`--lookback-mode`、`--mode`、`--force` 使用。 |
| `-u <UID>` | `--uid` | **指定博主**。如果名单里有很多人，通过这个参数指定到底操作哪位博主。 |
| `-h` | `--help` | 显示帮助说明手册。 |

---

### 2. 一键从本地浏览器同步长期登录凭证 (`-s`)

支持全自动扫描本机所有主流浏览器（包括 **Firefox**、**Google Chrome**、**Microsoft Edge**、**115 浏览器**、**360 极速浏览器/X**、**360 安全浏览器**、**Brave**、**QQ 浏览器**等）中已登录的微博账号：

```bash
# 全自动扫描所有浏览器并同步（若检测到多个浏览器/窗口登录了账号，会自动列出清晰菜单供您交互选择）：
pnpm run sync-cookie
# 或
node dist/index.js -s

# 显式指定浏览器导入 (如只从 firefox / chrome / edge / 360 / 115 提取)：
node dist/index.js -s --browser chrome
node dist/index.js -s -b firefox

# 显式指定同步某个博主 UID：
node dist/index.js -s 1353143215
```

> **💡 提示**：
> 1. 部分 Chromium 浏览器（如 Chrome / Edge）若正在运行可能会独占锁定数据文件，如遇提示请完全退出该浏览器后再执行导入命令即可。
> 2. **VPS 部署技巧**：在本地执行 `-s` 提取生成 `state.json` 后，直接将该文件上传至 VPS，VPS 设置 `LOGIN_MODE=LOCAL_SYNC` 即可享受与家用浏览器相同的长期稳定登录态，彻底告别机房 IP 频繁失效的问题！

---

### 3. 精准抓取示例 (`-c`)

#### 场景 A：看到一条好微博，想单独把它存下来
支持三种输入方式，**最推荐直接复制浏览器地址栏的链接**，最省心：
```bash
# 1. 直接贴微博网址（最方便推荐）：
node dist/index.js -c "https://weibo.com/1234567890/ABC123xyz"

# 2. 用微博网址后面的英文字符短码：
node dist/index.js -c ABC123xyz

# 3. 用微博内部的纯数字编号 (MID)：
node dist/index.js -c 4999999999999999
```

#### 场景 B：只想抓某博主某一整天发的所有微博
格式为 `年-月-日`（如 `2026-09-26`）：
```bash
# 如果你的 userid.txt 里只有一个人，直接写日期就行：
node dist/index.js -c 2026-09-26

# 如果你的名单里有好几个人，需要用 -u 告诉程序抓谁（写那串数字 UID）：
node dist/index.js -c 2026-09-26 -u 1234567890
```

---

### 4. 精准删除备份示例 (`-d`)

如果你测试时抓了不想要的数据，或者某天抓错了想重来，可以用 `-d` 参数彻底物理清除。程序会自动删掉对应的图片、视频、清理 Markdown 文档里的内容，并把数据库里的记录删掉：

```bash
# 1. 删除某一条特定微博的本地备份：
node dist/index.js -d "https://weibo.com/1234567890/ABC123xyz"
node dist/index.js -d ABC123xyz

# 2. 清理某博主某一整天的全部备份：
node dist/index.js -d 2026-09-26 -u 1234567890
```

---

### 5. 定向获取/归档博主个人资料与超清背景大图 (`-p`)

平时爬虫主要下载微博博文与评论，而 `-p`（`--profile`）专门针对博主的**个人主页档案**做深度抓取与归档：
- **高清原画多媒体资产**：自动下载博主超清原图头像、手机端主页背景图、电脑端超清原画主页封面大图（Wallpaper）；
- **全量文字档案**：包含昵称、性别、生日、推算十二星座、注册时间、IP属地、所在地、职业认证、黄V/蓝V认证信息、粉丝数、关注数、累计发博与转评赞总量、阳光信用等级、简介等；
- **自动保存到本地与数据库**：生成工整纯文本档案保存在 `output/博主名字/<UID>.txt`，并写入数据库 `user_profiles` 表；
- **轻量会话验证**：若想测试当前登录 Cookie 是否有效，运行 `-p` 只需 1~2 秒即可验证，且绝不会触发博文或视频的大批量下载。

```bash
# 1. 归档指定博主的资料：
node dist/index.js -p 1234567890

# 2. 配合 -u 参数：
node dist/index.js -p -u 1234567890

# 3. 若 userid.txt 里只有一位博主，可直接不带 UID 参数：
node dist/index.js -p
```

---

### 6. 旧微博评论增量回访更新 (`--update-comments` / `-uc`)

专门用于回访**本地已经保存过**的旧微博并补齐新增评论（只更新评论区和互动数，不会重新下载正文或媒体，也不会覆盖已有历史评论）：

```bash
# 1. 按 .env 默认配置批量回访（默认 exact_day + 3 天前 + incremental 增量早停阈值 20）：
node dist/index.js --update-comments
# 或简写：
node dist/index.js -uc

# 2. 只回访某一位博主最近 14 天的微博：
node dist/index.js -uc --days 14 -u 1234567890

# 3. 只回访“正好 3 天前那一天”的微博（exact_day 模式）：
node dist/index.js -uc --days 3 --lookback-mode exact_day

# 4. 使用 merge 全量合并模式并强制跳过“无增长/冷却”检测：
node dist/index.js -uc --days 7 --mode merge --force

# 5. 定向更新某一条微博的评论区（支持网页链接 / 短码 / MID）：
node dist/index.js -uc "https://weibo.com/1234567890/ABC123xyz"
```

> **💡 历史 JSON 迁移 SQLite（可选）**：
> 如果之前只保存了本地 JSON 归档、现在想开启 SQLite 提升回访效率并支持冷却间隔，可先执行迁移脚本：
> ```bash
> # 1. 先预览待迁移数量（不写库；自动读取 .env 中的 OUTPUT_DIR 和 DB_URI）：
> node scripts/migrate_json_to_sqlite.js --dry-run
>
> # 2. 正式迁移（.env 已配好 OUTPUT_DIR 与 DB_URI 时直接运行即可）：
> node scripts/migrate_json_to_sqlite.js
>
> # 3. 如需手动指定路径（以 weibo_data 为例，若 .env 未设 DB_URI 默认写 ./weibo.sqlite）：
> node scripts/migrate_json_to_sqlite.js --output ./weibo_data --db ./weibo_data/weibo.sqlite
>
> # 常用可选参数：
> #   --insert-only   仅插入新记录，跳过数据库里已存在的微博/评论
> #   --mark-synced   为没有同步时间戳的历史微博补写当前时间，避免首次全量重刷
> ```

---

## ⚙️ 配置文件有哪些选项？(`.env` 人话版说明)

推荐直接双击打开 **`config-editor.html`** 可视化调整，也可以用文本编辑器直接改 `.env` 文件。这里用大白话列出常用设置：

> 💡 小提示：配置文件中，`true` 就是开启，`false` 就是关闭；带有 `#` 开头的行是注释，程序会沿用内置默认值。

### 1. 抓取与内容偏好
- `USER_ID_LIST=userid.txt`：你的博主名单文件，一般默认填 `userid.txt` 即可。
- `START_DATE` / `END_DATE`：如果你想统一抓某个固定时间段（比如 `2026-01-01`），可以在这里填写；留空则使用主页增量模式。`DATE_ORDER`（可选 `asc` / `desc`）控制按日期遍历的顺序。
- `ONLY_ORIGINAL=false`：**是否只抓原创**？如果改成 `true`，博主转发别人的微博就会被直接忽略。
- `SCRAPE_COMMENTS=false`：**要不要顺便把评论区也抓下来**？默认关闭；设为 `true` 后抓取正文时同步抓评论。
- `MAX_COMMENTS_PER_POST=50`：每条微博最多抓多少条评论？默认 50 条；填 `0` 表示不限数量尽量多抓。
- `COMMENT_FLOW=0`：**评论排序抓取模式**。`0`=按热度排序（默认推荐，适合绝大多数大V/明星博主，避免因控评/过滤导致只抓到几条评论），`1`=按时间排序。在热度模式下，若未达到抓取上限，系统还会自动衔接时间线补全更多评论。
- `MAX_SUB_COMMENTS_PER_COMMENT=50`：单条主评论最大抓取的楼中楼（二级回复）数量。
- `COMMENT_CHUNKING_THRESHOLD=200`：评论分批暂存阈值（`0` 关闭分批）。
- `REQUEST_DELAY_MIN=1500` / `REQUEST_DELAY_MAX=3000`：请求评论时的随机延迟区间（毫秒），避免请求过快。

### 2. 旧微博评论增量回访（可选）
- `AUTO_UPDATE_COMMENTS=false`：是否开启定时自动回访更新旧微博评论区（启用时强烈建议同时开启 `DB_TYPE=sqlite`）。
- `COMMENT_UPDATE_SCHEDULE_MODE=after_crawl`：调度模式。`after_crawl`=跟随定时主任务（`SCHEDULE_CRAWL_TIME`）结束后自动回访；`standalone`=独立定时回访（需同时开启 `DAEMON_MODE=true` 并在 `SCHEDULE_COMMENT_UPDATE_TIME` 中填写北京时间 `HH:MM`）。
- `COMMENT_UPDATE_LOOKBACK_DAYS=3` / `COMMENT_UPDATE_LOOKBACK_MODE=exact_day`：回访天数与窗口模式。`exact_day`=仅回访正好 N 天前那一天（默认，零重叠、请求最少）；`range`=回访过去 N 天至今天（`0` 表示全部历史）。
- `COMMENT_UPDATE_MODE=incremental`：回访策略。`incremental`=按时间倒序增量抓取，连续遇到 `COMMENT_UPDATE_EARLY_STOP_COUNT`（默认 `20`，对齐接口单页 `count=20`）条已存在主评后早停（大博主调大到 `50`/`100` 时请同步调高 `MAX_COMMENTS_PER_POST`）；`merge`=全量重抓并与本地合并去重。
- `COMMENT_UPDATE_MIN_INTERVAL_HOURS=0`：单条微博两次评论同步的最小冷却小时数（`0` 不限制，需启用数据库才生效；若每天多次触发定时任务，建议设为 `24`）。

> 💡 如果以前只保存过 JSON 归档、现在想启用 SQLite 配合评论回访，可手动执行一次：`node scripts/migrate_json_to_sqlite.js`。

### 3. 媒体（图片/视频/实况/语音）下载开关
- `DOWNLOAD_ORIGINAL_IMAGES=true`：原创微博里的大图要不要下载到本地？
- `DOWNLOAD_ORIGINAL_VIDEOS=true`：原创微博里的视频要不要下载？
- `DOWNLOAD_ORIGINAL_LIVEPHOTOS=true`：原创微博里的 Live Photo 实况动图要不要下载？
- `DOWNLOAD_ORIGINAL_AUDIOS=true`：原创微博里的语音/音频文件要不要下载？（会自动提取并在 Markdown 中提供播放器与转写文本）
- `DOWNLOAD_RETWEET_IMAGES=false`：转发的微博里的图片要不要下载？（默认关，避免占太多硬盘）
- `DOWNLOAD_RETWEET_VIDEOS=false`：转发微博里的视频要不要下载？
- `DOWNLOAD_RETWEET_LIVEPHOTOS=false`：转发微博里的实况照片要不要下载？
- `DOWNLOAD_RETWEET_AUDIOS=false`：转发微博里的语音/音频要不要下载？
- `DOWNLOAD_COMMENT_MEDIA=false`：评论区里网友附带的表情包/图片要不要下载？
- `CONCURRENT_DOWNLOADS=10`：同时下载多少个文件？数字越大下载越快，一般 5 到 15 就很合适。

### 4. 本地文件导出与数据库连接
- `OUTPUT_DIR=./output`：抓下来的所有东西默认存到当前目录的 `output` 文件夹里。
- `SAVE_TYPES=csv,json,markdown`：本地保存格式，用逗号隔开（若原 `.env` 未写此项，运行时默认仅保存 `csv`；显式留空则不保存本地格式文件）。
- `DB_TYPE=`：数据库类型（`sqlite` / `mysql` / `postgres`），默认留空表示不启用；开启旧微博评论回访时推荐设为 `sqlite`。
- `DB_URI=weibo.sqlite`：SQLite 填本地文件路径（如 `weibo.sqlite`；在 `config-editor.html` 中选中 SQLite 时默认会自动拼接为 `<OUTPUT_DIR>/weibo.sqlite`）；MySQL / PostgreSQL 填标准连接 URI（如 `mysql://user:pass@localhost:3306/db`、`postgres://user:pass@localhost:5432/db`，**不要**填 `http://`）。
- `DB_SSL=`（可选）：留空会自动识别连接串中的 `ssl-mode` / `sslmode` 参数或 `DB_SSL_CA` 证书；也可显式设为 `true` / `false`。
- `DB_SSL_REJECT_UNAUTHORIZED=true`（可选）：留空/注释默认 `true`（严格校验证书）；使用自签名证书链的云数据库可显式设为 `false`。

### 5. 登录、会话与其它设置
- `LOGIN_MODE=TERMINAL_QR`：登录模式。在本地电脑运行推荐 `TERMINAL_QR`（控制台直接出二维码）；VPS 建议配合 `LOCAL_SYNC` 或 `BOT_NOTIFY`。扫码授权超时已内置固定为 **3 分钟**（对齐微博二维码服务端有效期），无需额外配置。
- `STATE_FILE=state.json`：登录凭证文件路径。
- `WEIBO_SAVESTATE=180`：**登录态保持天数**，默认 `180` 天（留空/注释同样按 `180` 天生效）。
- `WEIBO_SESSION_REFRESH_ENABLED=true`：**自动续期与心跳检查**，默认启用（实际会在开启 `DAEMON_MODE=true` 守护进程模式时运行）；检查间隔 `WEIBO_SESSION_REFRESH_INTERVAL` 默认 `12h`。
- `HTTP_PROXY=`：网络代理。如果你的服务器在国外或者连某些通知需要走代理，可以填类似 `http://127.0.0.1:7890`。

### 6. 任务后置扩展脚本与网盘同步配置 (可选)
- `POST_SCRIPT_COMMAND=`：外部脚本路径或执行命令（留空表示不启用）。例如：`scripts/post_hook_example.py`、`rclone sync ./output onedrive:/weibo-backup`
- `POST_SCRIPT_TRIGGER=has_new_data`：触发策略。支持 `has_new_data`（仅当有新博文或新图片视频保存到本地时触发，默认推荐）、`success`（只要成功即触发）、`always`（始终触发）、`failure`（仅失败时触发）
- `POST_SCRIPT_WAIT=true`：是否等待脚本执行完毕并将执行状态与摘要合并推送至 Telegram 报告
- `POST_SCRIPT_TIMEOUT=10m`：脚本执行超时时间（默认 10 分钟），超时将安全熔断强杀，绝不影响爬虫已保存的数据
- `POST_SCRIPT_INHERIT_PROXY=false`：外部脚本是否继承爬虫的代理配置（默认 false，防范局域网 NAS / 国内网盘走代理超时）

---

## 🤖 Telegram 机器人指令（手机随时遥控）

如果你在 `.env` 里配置了 Telegram 机器人的 Token，并开启了守护模式（`DAEMON_MODE=true`），爬虫就会常驻在后台，你可以用手机随时给它发消息发指令：

| 发送指令 | 怎么传参 | 它会帮你做什么 |
| :--- | :--- | :--- |
| `/help` | *(无)* | 查看所有指令的中文使用菜单 |
| `/status` | *(无)* | 看看当前有没有在抓取、有没有掉线、当前设置如何 |
| `/login` | *(无)* | 检查登录，如果掉线了，它会把登录二维码直接发在 Telegram 聊天里，手机扫码即可 |
| `/logout` | *(无)* | 退出登录并清除本地凭证 |
| `/run` 或 `/crawl` | *(无)* | 马上在后台跑一次全员增量同步，抓完了会发总结汇报给你 |
| `/c` | `<网址/短码/日期> [UID]` | **远程定向抓取**某条微博或某一整天 |
| `/d` | `<网址/短码/日期> [UID]` | **远程定向删除**某条微博或某一天的备份 |
| `/p` 或 `/profile` | `[UID]` | **远程归档资料**。获取/更新博主完整资料档案与超清原画背景图 (单博主可省略 UID) |
| `/uc` 或 `/update_comments` | `[链接/BID/MID \| 天数]` | **远程评论回访**。留空按默认配置批量回访；传数字指定回访天数；传微博链接/ID 单独更新该条评论区 |
| `/user list` | *(无)* | 查看现在正在追踪哪些博主，以及分别抓到了哪天 |
| `/user add` | `<UID> <名字>` | 临时添加一个新的博主进去追踪 |
| `/user del` | `<UID>` | 把某个博主从名单里移除 |
| `/user disable` | `<UID>` | 临时暂停抓取某个博主（相当于加个井号） |
| `/user enable` | `<UID>` | 恢复之前暂停的博主 |
| `/env list` | *(无)* | 看看现在的各个设置参数是什么 |
| `/env set` | `<配置名> <新值>` | 手机上直接改配置，**改完立即生效，不用重启程序** |

---

## 🔄 怎么让它在服务器后台一直跑？

如果你希望程序每天自动抓取，关掉终端窗口后还能继续跑，推荐使用最简单的 **PM2** 工具：

### 1. 配合 Telegram 机器人常驻后台（推荐）
在 `.env` 里设置 `DAEMON_MODE=true`，并填上 `SCHEDULE_CRAWL_TIME=08:00,20:00`（表示每天早 8 点和晚 8 点各自动抓一次）：
```bash
# 全局安装进程守护工具 pm2
npm install -g pm2

# 启动程序并取名叫 weibo-bot
pm2 start dist/index.js --name "weibo-bot"

# 查看运行状态
pm2 status

# 看看最新的运行日志（有没有报错看这里）
pm2 logs weibo-bot

# 让服务器重启时也能自动开机启动
pm2 startup
pm2 save
```

### 2. 用系统定时任务跑（不使用 Telegram 机器人）
在 `.env` 里设置 `DAEMON_MODE=false`，使用 Linux 自带的 `crontab -e`：
```cron
# 比如每天凌晨 2 点自动跑一次抓取：
0 2 * * * cd /你的项目绝对路径 && /usr/bin/node dist/index.js >> cron.log 2>&1
```

---

## 💡 常见疑问与排坑小贴士 (FAQ)

- **Q：下载的图片、视频在浏览器里打不开或者报 403 错误？**
  - A：微博的图片服务器会检查“防盗链”。本工具下载时已经自动模拟了官方的网页请求头，只要下载到了本地，直接双击本地文件就能随时随地查看。
- **Q：怎么防止抓太快被微博限制？**
  - A：在 `.env` 里把 `REQUEST_DELAY_MIN` 和 `REQUEST_DELAY_MAX` 稍微调大一点（比如调成 2000 和 4000），同时不要把并发下载数设得太高（默认 10 个就很安全），让程序像真人一样不紧不慢地抓。
- **Q：生成的 Markdown 里的图片怎么看？**
  - A：Markdown 里的图片用的是本地相对路径（比如 `img/xxx.jpg`）。用 Obsidian、VS Code 或者 Typora 打开整个月份目录或者整个项目文件夹，就能直接像平时看网页一样直接显示出图片和播放视频。
