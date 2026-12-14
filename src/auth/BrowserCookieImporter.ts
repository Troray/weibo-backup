import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execSync } from 'child_process';
import * as readline from 'readline';
import axios from 'axios';
import { logger } from '../utils/logger';
import { WeiboCookie } from '../utils/cookieHelper';
import { getAxiosProxyConfig } from '../utils/proxyHelper';
import { sessionManager } from './SessionManager';
import { config } from '../config';

const Database = require('better-sqlite3');

export interface BrowserSessionCandidate {
  browser: string;
  profileName: string;
  contextId: string;
  contextLabel: string;
  uid: string;
  screenName: string;
  cookies: WeiboCookie[];
  cookieCount: number;
  lastAccessed: number;
}

interface BrowserDefinition {
  name: string;
  type: 'firefox' | 'chromium';
  paths: {
    win32?: string[];
    darwin?: string[];
    linux?: string[];
  };
}

export class BrowserCookieImporter {
  private static cachedMasterKeys = new Map<string, Buffer>();

  /**
   * Comprehensive registry of supported browsers across platforms.
   */
  private static getBrowserDefinitions(): BrowserDefinition[] {
    const localAppData = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';
    const home = os.homedir();

    return [
      // 1. Firefox 系 (Gecko)
      {
        name: 'Mozilla Firefox',
        type: 'firefox',
        paths: {
          win32: appData ? [path.join(appData, 'Mozilla', 'Firefox', 'Profiles')] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles')],
          linux: [path.join(home, '.mozilla', 'firefox')]
        }
      },
      // 2. Google Chrome (Chromium)
      {
        name: 'Google Chrome',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, 'Google', 'Chrome', 'User Data')] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')],
          linux: [path.join(home, '.config', 'google-chrome')]
        }
      },
      // 3. Microsoft Edge (Chromium)
      {
        name: 'Microsoft Edge',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, 'Microsoft', 'Edge', 'User Data')] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'Microsoft Edge')],
          linux: [path.join(home, '.config', 'microsoft-edge')]
        }
      },
      // 4. 115 浏览器 (Chromium)
      {
        name: '115 浏览器',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, '115Chrome', 'User Data')] : []
        }
      },
      // 5. 360 极速浏览器 / 极速版 X (Chromium)
      {
        name: '360 极速浏览器X',
        type: 'chromium',
        paths: {
          win32: localAppData ? [
            path.join(localAppData, '360ChromeX', 'Chrome', 'User Data'),
            path.join(localAppData, '360Chrome', 'Chrome', 'User Data')
          ] : []
        }
      },
      // 6. 360 安全浏览器 (Chromium)
      {
        name: '360 安全浏览器',
        type: 'chromium',
        paths: {
          win32: appData ? [path.join(appData, '360se6', 'User Data')] : []
        }
      },
      // 7. Brave Browser (Chromium)
      {
        name: 'Brave Browser',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser')],
          linux: [path.join(home, '.config', 'BraveSoftware', 'Brave-Browser')]
        }
      },
      // 8. QQ 浏览器 (Chromium)
      {
        name: 'QQ 浏览器',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, 'Tencent', 'QQBrowser', 'User Data')] : []
        }
      },
      // 9. Vivaldi (Chromium)
      {
        name: 'Vivaldi',
        type: 'chromium',
        paths: {
          win32: localAppData ? [path.join(localAppData, 'Vivaldi', 'User Data')] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'Vivaldi')],
          linux: [path.join(home, '.config', 'vivaldi')]
        }
      },
      // 10. Opera (Chromium)
      {
        name: 'Opera',
        type: 'chromium',
        paths: {
          win32: appData ? [
            path.join(appData, 'Opera Software', 'Opera Stable'),
            path.join(appData, 'Opera Software', 'Opera GX Stable')
          ] : [],
          darwin: [path.join(home, 'Library', 'Application Support', 'com.operasoftware.Opera')],
          linux: [path.join(home, '.config', 'opera')]
        }
      }
    ];
  }

  /**
   * Main entry point to detect, extract and import cookies from local browser.
   */
  public static async importSession(options: {
    browser?: string;
    profile?: string;
    uid?: string;
    nonInteractive?: boolean;
  } = {}): Promise<BrowserSessionCandidate | null> {
    logger.info('[BrowserSync] 正在扫描本机已安装浏览器的持久化登录会话 (涵盖 Firefox / Chrome / Edge / 360 / 115 / Brave 等)...');

    const candidates = await this.findAllCandidates(options.browser);

    if (candidates.length === 0) {
      logger.warn('[BrowserSync] 未能在本地已扫描的浏览器中检索到有效的微博登录会话。');
      logger.info('[BrowserSync] 建议检查：');
      logger.info('  1. 请确保您已在 Firefox / Chrome / Edge / 360 / 115 等浏览器中正常登录微博 (https://weibo.com)。');
      logger.info('  2. 若使用的是 Chrome / Edge，如遇锁定提示，请完全关闭对应浏览器后重新运行导入命令。');
      return null;
    }

    logger.info(`[BrowserSync] 共检测到 ${candidates.length} 个有效的已登录微博会话凭证。`);

    let selected: BrowserSessionCandidate | null = null;

    // 1. Filter by profile / UID if provided
    let filteredCandidates = candidates;
    if (options.profile) {
      const profileLower = options.profile.toLowerCase();
      const matchedByProfile = candidates.filter(
        c => c.profileName.toLowerCase().includes(profileLower) || c.contextLabel.toLowerCase().includes(profileLower)
      );
      if (matchedByProfile.length > 0) {
        filteredCandidates = matchedByProfile;
      } else {
        logger.warn(`[BrowserSync] 未找到与配置名称 "${options.profile}" 匹配的浏览器会话，将列出全部可用会话。`);
      }
    }

    if (options.uid) {
      selected = filteredCandidates.find(c => c.uid === options.uid) || null;
      if (!selected) {
        logger.warn(`[BrowserSync] 未找到与 UID ${options.uid} 匹配的浏览器会话，将进入选择列表。`);
      }
    }

    // 2. Filter by single candidate
    if (!selected && filteredCandidates.length === 1) {
      selected = filteredCandidates[0];
      logger.info(`[BrowserSync] 检测到唯一可用账号: ${selected.screenName || selected.uid} [${selected.browser}]，已自动选定。`);
    }

    // 3. Fallback for non-interactive
    if (!selected && options.nonInteractive) {
      // Prioritize default container/profile
      selected = filteredCandidates.find(c => c.contextId === 'default' || c.contextId === '' || c.profileName.toLowerCase() === 'default') || filteredCandidates[0];
      logger.info(`[BrowserSync] 非交互模式：默认选用首选账号 ${selected.screenName || selected.uid} [${selected.browser}]。`);
    }

    // 4. Interactive selection
    if (!selected) {
      selected = await this.promptUserSelection(filteredCandidates);
    }

    if (!selected) {
      logger.warn('[BrowserSync] 用户取消或未选择任何会话，操作终止。');
      return null;
    }

    // Ensure cross-domain parity (SUB & SUBP on both .weibo.com and .sina.com.cn)
    const finalCookies = this.ensureCrossDomainParity(selected.cookies);

    // Apply to SessionManager & save state.json safely
    sessionManager.setCookies(finalCookies);
    sessionManager.updateMetadata({
      uid: selected.uid,
      screenName: selected.screenName,
      lastValidatedAt: Date.now(),
      lastRefreshAt: Date.now()
    });

    console.log('\n' + '='.repeat(64));
    console.log('🎉 【浏览器会话凭证同步成功】');
    console.log(`👤 目标博主: ${selected.screenName || '未知'} (UID: ${selected.uid})`);
    console.log(`🌐 来源环境: ${selected.browser} (配置: ${selected.profileName} | ${selected.contextLabel})`);
    console.log(`🍪 提取凭证: 包含 SUB, SUBP, PC_TOKEN 等共 ${finalCookies.length} 条高信誉 Cookie`);
    console.log(`💾 状态文件: 已安全保存至 ${path.resolve(config.STATE_FILE)}`);
    console.log('='.repeat(64));
    console.log('💡 【VPS 部署与同步提示】:');
    console.log('1. 本地免扫码运行: 直接运行 node dist/index.js 即可复用该持久化凭据。');
    console.log(`2. 部署到远程 VPS: 将本地的 state.json 上传替换 VPS 上的 state.json，并在 VPS 的 .env 中设置 LOGIN_MODE=LOCAL_SYNC。`);
    console.log('   由于该凭据来自真实浏览器长期活跃会话，抗风控与防掉线能力远高于接口模拟扫码凭据！');
    console.log('='.repeat(64) + '\n');

    return selected;
  }

  /**
   * Search all registered browsers to find valid Weibo sessions.
   */
  public static async findAllCandidates(browserFilter?: string): Promise<BrowserSessionCandidate[]> {
    const candidates: BrowserSessionCandidate[] = [];
    const platform = process.platform as 'win32' | 'darwin' | 'linux';
    const definitions = this.getBrowserDefinitions();

    for (const def of definitions) {
      if (browserFilter) {
        const filterLower = browserFilter.toLowerCase();
        const matchesName = def.name.toLowerCase().includes(filterLower);
        const matchesType = def.type.toLowerCase() === filterLower;
        if (!matchesName && !matchesType) continue;
      }

      const paths = def.paths[platform] || [];
      for (const p of paths) {
        if (!fs.existsSync(p)) continue;

        try {
          if (def.type === 'firefox') {
            const ffCandidates = await this.scanFirefoxProfileDir(p, def.name);
            candidates.push(...ffCandidates);
          } else if (def.type === 'chromium') {
            const crCandidates = await this.scanChromiumUserDataDir(p, def.name);
            candidates.push(...crCandidates);
          }
        } catch (err: any) {
          logger.debug(`[BrowserSync] 扫描浏览器 ${def.name} (${p}) 出错: ${err.message}`);
        }
      }
    }

    return candidates;
  }

  /**
   * Scan Firefox profiles directory.
   */
  private static async scanFirefoxProfileDir(profilesDir: string, browserName: string): Promise<BrowserSessionCandidate[]> {
    const candidates: BrowserSessionCandidate[] = [];
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(profilesDir);
    } catch {
      return candidates;
    }

    for (const entry of entries) {
      const profDir = path.join(profilesDir, entry);
      try {
        if (!fs.statSync(profDir).isDirectory()) continue;
      } catch {
        continue;
      }

      const cookieDb = path.join(profDir, 'cookies.sqlite');
      if (!fs.existsSync(cookieDb)) continue;

      const profCandidates = await this.extractFromFirefoxDb(cookieDb, entry, browserName);
      candidates.push(...profCandidates);
    }

    return candidates;
  }

  /**
   * Query Firefox SQLite database and validate discovered sessions.
   */
  private static async extractFromFirefoxDb(cookieDbPath: string, profileName: string, browserName: string): Promise<BrowserSessionCandidate[]> {
    const results: BrowserSessionCandidate[] = [];
    const tempDb = path.join(os.tmpdir(), `ff_ck_${Date.now()}_${Math.random().toString(36).substring(2)}.sqlite`);
    const tempWal = `${tempDb}-wal`;
    const tempShm = `${tempDb}-shm`;
    let db: any = null;

    try {
      try {
        fs.copyFileSync(cookieDbPath, tempDb);
        const walPath = `${cookieDbPath}-wal`;
        if (fs.existsSync(walPath)) {
          try { fs.copyFileSync(walPath, tempWal); } catch {}
        }
        const shmPath = `${cookieDbPath}-shm`;
        if (fs.existsSync(shmPath)) {
          try { fs.copyFileSync(shmPath, tempShm); } catch {}
        }
      } catch (copyErr: any) {
        if (copyErr.code === 'EBUSY' || copyErr.code === 'EPERM') {
          logger.warn(`[BrowserSync] ⚠️ 检测到 ${browserName} 正在运行并锁定了 Cookie 数据库。若需从该浏览器导入，请先完全退出该浏览器。`);
        }
        return results;
      }

      db = new Database(tempDb, { readonly: true });
      const rows: any[] = db.prepare(`
        SELECT originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, lastAccessed
        FROM moz_cookies
        WHERE host LIKE '%weibo.com%' OR host LIKE '%sina.com.cn%' OR host LIKE '%passport.weibo.com%'
      `).all();

      if (rows.length === 0) return results;

      // Group by originAttributes (Firefox Multi-Account Containers)
      const groups = new Map<string, any[]>();
      for (const row of rows) {
        const attr = row.originAttributes || '';
        if (!groups.has(attr)) {
          groups.set(attr, []);
        }
        groups.get(attr)!.push(row);
      }

      for (const [attr, cookieRows] of groups.entries()) {
        const subCookie = cookieRows.find(c => c.name === 'SUB');
        if (!subCookie || !subCookie.value) continue;

        const nowSec = Math.floor(Date.now() / 1000);
        const weiboCookies: WeiboCookie[] = cookieRows.map(r => {
          let expires: number | null = null;
          if (typeof r.expiry === 'number' && r.expiry > 0) {
            if (r.expiry > 1e14) {
              expires = Math.floor(r.expiry / 1000000);
            } else if (r.expiry > 1e11) {
              expires = Math.floor(r.expiry / 1000);
            } else {
              expires = Math.floor(r.expiry);
            }
          }

          let sameSite: 'Lax' | 'Strict' | 'None' = 'Lax';
          if (r.sameSite === 1) sameSite = 'Lax';
          else if (r.sameSite === 2) sameSite = 'Strict';
          else if (r.sameSite === 0) sameSite = 'None';

          const domain = String(r.host || '');
          const hostOnly = !domain.startsWith('.');

          return {
            name: String(r.name),
            value: String(r.value),
            domain,
            path: String(r.path || '/'),
            expires,
            httpOnly: Boolean(r.isHttpOnly),
            secure: Boolean(r.isSecure),
            sameSite,
            hostOnly
          };
        }).filter(c => !c.expires || c.expires > nowSec);

        const validSession = await this.verifyAndFetchProfile(weiboCookies);
        if (validSession) {
          const contextLabel = attr === '' ? '常规标签页 (Default)' : `容器标签页 (${attr.replace(/^\^/, '')})`;
          const maxLastAccessed = Math.max(...cookieRows.map(r => Number(r.lastAccessed) || 0));

          results.push({
            browser: browserName,
            profileName,
            contextId: attr || 'default',
            contextLabel,
            uid: validSession.uid,
            screenName: validSession.screenName,
            cookies: weiboCookies,
            cookieCount: weiboCookies.length,
            lastAccessed: maxLastAccessed
          });
        }
      }

    } catch (err: any) {
      logger.debug(`[BrowserSync] 解析 Firefox ${profileName} cookies 失败: ${err.message}`);
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
      try { if (fs.existsSync(tempDb)) fs.unlinkSync(tempDb); } catch {}
      try { if (fs.existsSync(tempWal)) fs.unlinkSync(tempWal); } catch {}
      try { if (fs.existsSync(tempShm)) fs.unlinkSync(tempShm); } catch {}
    }

    return results;
  }

  /**
   * Scan Chromium-based User Data directory (Chrome / Edge / 360 / 115 / Brave / Opera).
   */
  private static async scanChromiumUserDataDir(userDataDir: string, browserName: string): Promise<BrowserSessionCandidate[]> {
    const candidates: BrowserSessionCandidate[] = [];
    const localStatePath = path.join(userDataDir, 'Local State');
    if (!fs.existsSync(localStatePath)) return candidates;

    // Decrypt or retrieve cached master key
    const masterKey = this.getChromiumMasterKey(localStatePath);
    if (!masterKey) {
      logger.debug(`[BrowserSync] 未能解密 ${browserName} 的 Local State 主密钥。`);
      return candidates;
    }

    let entries: string[] = [];
    try {
      entries = fs.readdirSync(userDataDir);
    } catch {
      return candidates;
    }

    const profileDirs = entries.filter(e => e === 'Default' || e.startsWith('Profile '));

    for (const p of profileDirs) {
      const fullProfileDir = path.join(userDataDir, p);
      let cookieDb = path.join(fullProfileDir, 'Network', 'Cookies');
      if (!fs.existsSync(cookieDb)) {
        cookieDb = path.join(fullProfileDir, 'Cookies');
      }

      if (!fs.existsSync(cookieDb)) continue;

      const profileCandidate = await this.extractFromChromiumDb(cookieDb, p, browserName, masterKey);
      if (profileCandidate) {
        candidates.push(profileCandidate);
      }
    }

    return candidates;
  }

  /**
   * Query Chromium SQLite database, decrypt cookies, and validate.
   */
  private static async extractFromChromiumDb(
    cookieDbPath: string,
    profileName: string,
    browserName: string,
    masterKey: Buffer
  ): Promise<BrowserSessionCandidate | null> {
    const tempDb = path.join(os.tmpdir(), `cr_ck_${Date.now()}_${Math.random().toString(36).substring(2)}.sqlite`);
    const tempWal = `${tempDb}-wal`;
    const tempShm = `${tempDb}-shm`;
    let db: any = null;

    try {
      try {
        fs.copyFileSync(cookieDbPath, tempDb);
        const walPath = `${cookieDbPath}-wal`;
        if (fs.existsSync(walPath)) {
          try { fs.copyFileSync(walPath, tempWal); } catch {}
        }
        const shmPath = `${cookieDbPath}-shm`;
        if (fs.existsSync(shmPath)) {
          try { fs.copyFileSync(shmPath, tempShm); } catch {}
        }
      } catch (copyErr: any) {
        if (copyErr.code === 'EBUSY' || copyErr.code === 'EPERM') {
          logger.warn(`[BrowserSync] ⚠️ 检测到 ${browserName} 正在运行并独占锁定了 Cookie 文件。若需从该浏览器导入，请先完全退出该浏览器。`);
        }
        return null;
      }

      db = new Database(tempDb, { readonly: true });
      const rows: any[] = db.prepare(`
        SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite
        FROM cookies
        WHERE host_key LIKE '%weibo.com%' OR host_key LIKE '%sina.com.cn%' OR host_key LIKE '%passport.weibo.com%'
      `).all();

      if (rows.length === 0) return null;

      const nowSec = Math.floor(Date.now() / 1000);
      const weiboCookies: WeiboCookie[] = [];
      let hasV20Encrypted = false;

      for (const r of rows) {
        let val = typeof r.value === 'string' && r.value.length > 0 ? r.value : '';
        if (!val && r.encrypted_value) {
          if (Buffer.isBuffer(r.encrypted_value) && r.encrypted_value.subarray(0, 3).toString('utf8') === 'v20') {
            hasV20Encrypted = true;
          }
          val = this.decryptChromiumValue(r.encrypted_value, masterKey);
        }

        if (!val) continue;

        let expires: number | null = null;
        if (typeof r.expires_utc === 'number' && r.expires_utc > 0) {
          // Chromium timestamp: microseconds since 1601-01-01
          expires = Math.floor((r.expires_utc / 1000000) - 11644473600);
        }

        if (expires && expires <= nowSec) {
          continue; // Expired
        }

        let sameSite: 'Lax' | 'Strict' | 'None' = 'Lax';
        if (r.samesite === 1) sameSite = 'Lax';
        else if (r.samesite === 2) sameSite = 'Strict';
        else if (r.samesite === 0) sameSite = 'None';

        const domain = String(r.host_key || '');
        const hostOnly = !domain.startsWith('.');

        weiboCookies.push({
          name: String(r.name),
          value: val,
          domain,
          path: String(r.path || '/'),
          expires,
          httpOnly: Boolean(r.is_httponly),
          secure: Boolean(r.is_secure),
          sameSite,
          hostOnly
        });
      }

      const subCookie = weiboCookies.find(c => c.name === 'SUB');
      if (!subCookie) {
        if (hasV20Encrypted) {
          logger.warn(`[BrowserSync] ${browserName} (${profileName}) 使用了新版 Chromium App-Bound Encryption (v20) 加密 Cookie，当前无法直接离线解密；建议使用 Firefox 或旧版内核浏览器导入。`);
        }
        return null; // Not logged in
      }

      const validSession = await this.verifyAndFetchProfile(weiboCookies);
      if (validSession) {
        return {
          browser: browserName,
          profileName,
          contextId: profileName,
          contextLabel: `配置窗口 (${profileName})`,
          uid: validSession.uid,
          screenName: validSession.screenName,
          cookies: weiboCookies,
          cookieCount: weiboCookies.length,
          lastAccessed: Date.now()
        };
      }

      return null;

    } catch (err: any) {
      logger.debug(`[BrowserSync] 解析 Chromium ${browserName} ${profileName} 出错: ${err.message}`);
      return null;
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
      try { if (fs.existsSync(tempDb)) fs.unlinkSync(tempDb); } catch {}
      try { if (fs.existsSync(tempWal)) fs.unlinkSync(tempWal); } catch {}
      try { if (fs.existsSync(tempShm)) fs.unlinkSync(tempShm); } catch {}
    }
  }

  /**
   * Extract and decrypt Chromium AES master key from Local State (Windows DPAPI).
   */
  private static getChromiumMasterKey(localStatePath: string): Buffer | null {
    if (this.cachedMasterKeys.has(localStatePath)) {
      return this.cachedMasterKeys.get(localStatePath)!;
    }

    if (process.platform !== 'win32') {
      logger.debug(`[BrowserSync] 当前平台 (${process.platform}) 暂不支持直接解密 Chromium Local State，仅支持 Firefox 导入。`);
      return null;
    }

    try {
      const content = fs.readFileSync(localStatePath, 'utf8');
      const json = JSON.parse(content);
      const b64Key = json.os_crypt?.encrypted_key;
      if (!b64Key) return null;

      const raw = Buffer.from(b64Key, 'base64');
      // Must start with DPAPI prefix (5 bytes)
      if (raw.length < 5) return null;
      const dpapiCiphertext = raw.subarray(5);

      const b64Cipher = dpapiCiphertext.toString('base64');
      const psScript = `
        Add-Type -AssemblyName System.Security;
        $bytes = [System.Convert]::FromBase64String('${b64Cipher}');
        $unprotected = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);
        [System.Convert]::ToBase64String($unprotected);
      `.trim();

      const output = execSync(`powershell -NoProfile -Command "${psScript.replace(/\r?\n/g, ' ')}"`, {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();

      const masterKey = Buffer.from(output, 'base64');
      if (masterKey.length > 0) {
        this.cachedMasterKeys.set(localStatePath, masterKey);
        return masterKey;
      }
      return null;

    } catch (err: any) {
      logger.debug(`[BrowserSync] DPAPI 解密失败 (${localStatePath}): ${err.message}`);
      return null;
    }
  }

  /**
   * Decrypt AES-256-GCM / DPAPI encrypted cookie value from Chromium.
   */
  private static decryptChromiumValue(encryptedValue: Buffer, masterKey: Buffer): string {
    if (!encryptedValue || encryptedValue.length < 3) return '';
    const prefix = encryptedValue.subarray(0, 3).toString('utf8');

    // Modern Chromium AES-256-GCM (v10 or v11): requires at least 3 (prefix) + 12 (nonce) + 16 (tag) = 31 bytes
    if (prefix === 'v10' || prefix === 'v11') {
      if (encryptedValue.length < 31) return '';
      try {
        const nonce = encryptedValue.subarray(3, 15); // 12 bytes
        const ciphertext = encryptedValue.subarray(15, encryptedValue.length - 16);
        const tag = encryptedValue.subarray(encryptedValue.length - 16); // 16 bytes

        const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        return '';
      }
    }

    if (process.platform !== 'win32') return '';

    // Legacy Chromium direct DPAPI
    try {
      const b64Cipher = encryptedValue.toString('base64');
      const psScript = `
        Add-Type -AssemblyName System.Security;
        $bytes = [System.Convert]::FromBase64String('${b64Cipher}');
        $unprotected = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);
        [System.Convert]::ToBase64String($unprotected);
      `.trim();
      const output = execSync(`powershell -NoProfile -Command "${psScript.replace(/\r?\n/g, ' ')}"`, {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();
      return Buffer.from(output, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }

  /**
   * Ensure SUB and SUBP exist on both .weibo.com and .sina.com.cn.
   */
  private static ensureCrossDomainParity(cookies: WeiboCookie[]): WeiboCookie[] {
    const list = [...cookies];
    const subWeibo = list.find(c => c.name === 'SUB' && c.domain.includes('weibo.com'));
    const subSina = list.find(c => c.name === 'SUB' && c.domain.includes('sina.com.cn'));

    if (subWeibo && !subSina) {
      list.push({
        ...subWeibo,
        domain: '.sina.com.cn',
        hostOnly: false
      });
    } else if (subSina && !subWeibo) {
      list.push({
        ...subSina,
        domain: '.weibo.com',
        hostOnly: false
      });
    }

    const subpWeibo = list.find(c => c.name === 'SUBP' && c.domain.includes('weibo.com'));
    const subpSina = list.find(c => c.name === 'SUBP' && c.domain.includes('sina.com.cn'));

    if (subpWeibo && !subpSina) {
      list.push({
        ...subpWeibo,
        domain: '.sina.com.cn',
        hostOnly: false
      });
    } else if (subpSina && !subpWeibo) {
      list.push({
        ...subpSina,
        domain: '.weibo.com',
        hostOnly: false
      });
    }

    return list;
  }

  /**
   * Verify candidate cookies and fetch profile (UID and screenName).
   */
  private static async verifyAndFetchProfile(cookies: WeiboCookie[]): Promise<{ uid: string; screenName: string } | null> {
    const cookieHeader = cookies
      .filter(c => c.domain.includes('weibo.com'))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');

    const proxyConfig = getAxiosProxyConfig();

    try {
      const res = await axios.get('https://weibo.com/ajax/profile/detail', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://weibo.com/',
          'Cookie': cookieHeader
        },
        proxy: proxyConfig,
        timeout: 8000,
        validateStatus: () => true
      });

      if (!res.data || res.data.ok !== 1) {
        return null;
      }

      let uid = '';
      const dataObj = res.data?.data;
      if (typeof dataObj?.verified_url === 'string') {
        const match = dataObj.verified_url.match(/uid=(\d+)/);
        if (match) uid = match[1];
      }
      if (!uid && dataObj?.user?.id) {
        uid = String(dataObj.user.id);
      }
      if (!uid && dataObj?.uid) {
        uid = String(dataObj.uid);
      }

      let screenName = '';
      if (dataObj?.user?.screen_name) {
        screenName = String(dataObj.user.screen_name);
      }

      // If UID still not found, query multiversion user logininfo endpoint
      if (!uid) {
        try {
          const loginInfoRes = await axios.get('https://weibo.com/ajax/multiversion/user/logininfo', {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Referer': 'https://weibo.com/',
              'Cookie': cookieHeader
            },
            proxy: proxyConfig,
            timeout: 5000,
            validateStatus: () => true
          });
          if (loginInfoRes.data?.data?.uid) {
            uid = String(loginInfoRes.data.data.uid);
            if (!screenName && loginInfoRes.data.data.screen_name) {
              screenName = String(loginInfoRes.data.data.screen_name);
            }
          }
        } catch {}
      }

      if (uid && !screenName) {
        try {
          const infoRes = await axios.get(`https://weibo.com/ajax/profile/info?uid=${uid}`, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Referer': 'https://weibo.com/',
              'Cookie': cookieHeader
            },
            proxy: proxyConfig,
            timeout: 5000,
            validateStatus: () => true
          });
          if (infoRes.data?.data?.user?.screen_name) {
            screenName = String(infoRes.data.data.user.screen_name);
          }
        } catch {}
      }

      return {
        uid: uid || '已登录博主',
        screenName: screenName || uid || '已登录博主'
      };

    } catch {
      return null;
    }
  }

  /**
   * Display interactive selection menu in CLI with auto-timeout.
   */
  private static async promptUserSelection(candidates: BrowserSessionCandidate[]): Promise<BrowserSessionCandidate | null> {
    if (!process.stdin.isTTY) {
      const defaultOne = candidates.find(c => c.contextId === 'default' || c.contextId === '' || c.profileName.toLowerCase() === 'default') || candidates[0];
      return defaultOne;
    }

    console.log('\n' + '-'.repeat(64));
    console.log('📋 【检测到本机多个浏览器/窗口登录了微博，请选择要同步的账号】:');
    candidates.forEach((cand, idx) => {
      console.log(`  [${idx + 1}] 博主: ${cand.screenName} (UID: ${cand.uid}) | 浏览器: ${cand.browser} [${cand.contextLabel}] (Cookies: ${cand.cookieCount})`);
    });
    console.log('-'.repeat(64));

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });

    return new Promise<BrowserSessionCandidate | null>((resolve) => {
      let resolved = false;

      const finish = (candidate: BrowserSessionCandidate | null) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        rl.close();
        resolve(candidate);
      };

      // 30 seconds auto-timeout to prevent CLI hang
      const timer = setTimeout(() => {
        console.log('\n等待超时 (30s)，默认选用第 [1] 个账号。');
        finish(candidates[0]);
      }, 30000);

      rl.on('close', () => {
        if (!resolved) {
          finish(candidates[0]);
        }
      });

      rl.question('请输入要选择的账号序号 (直接回车默认选择 [1]): ', (answer) => {
        const trimmed = answer.trim();
        if (!trimmed) {
          finish(candidates[0]);
          return;
        }

        const choice = parseInt(trimmed, 10);
        if (!isNaN(choice) && choice >= 1 && choice <= candidates.length) {
          finish(candidates[choice - 1]);
        } else {
          console.log('输入序号无效，默认选用第 [1] 个账号。');
          finish(candidates[0]);
        }
      });
    });
  }
}
