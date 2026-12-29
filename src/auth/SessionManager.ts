import * as fs from 'fs';
import * as path from 'path';
import axios, { AxiosResponse } from 'axios';
import { config } from '../config';
import { logger } from '../utils/logger';
import { CookieJar, WeiboCookie } from '../utils/cookieHelper';
import { getAxiosProxyConfig } from '../utils/proxyHelper';
import { Notifier } from '../utils/notifier';
import { SessionMetadata, SessionStateV2, SessionExpiredError } from './types';

export class SessionManager {
  private static instance: SessionManager;
  private jar: CookieJar = new CookieJar();
  private metadata: SessionMetadata = {
    createdAt: 0,
    lastValidatedAt: 0,
    lastRefreshAt: 0,
    lastCookieUpdateAt: 0
  };
  private isLoaded = false;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private ssoRenewPromise: Promise<boolean> | null = null;
  private validatePromise: Promise<boolean> | null = null;
  private sessionGeneration = 0;

  public static getInstance(): SessionManager {
    if (!SessionManager.instance) {
      SessionManager.instance = new SessionManager();
    }
    return SessionManager.instance;
  }

  constructor() {}

  /**
   * Load session from state.json, auto-migrating v1 format to v2 format.
   */
  public load(stateFilePath: string = config.STATE_FILE): void {
    if (!fs.existsSync(stateFilePath)) {
      this.jar = new CookieJar();
      this.metadata = {
        createdAt: 0,
        lastValidatedAt: 0,
        lastRefreshAt: 0,
        lastCookieUpdateAt: 0
      };
      this.isLoaded = true;
      return;
    }

    try {
      const content = fs.readFileSync(stateFilePath, 'utf8');
      const parsed = JSON.parse(content);

      if (!parsed.version || parsed.version < 2) {
        // Migrate v1 to v2
        logger.info('[Auth] 检测到旧版 (v1) 会话状态文件，正在自动迁移至 v2 格式...');
        let fileTime = Date.now();
        const gen = this.sessionGeneration;
      try {
          const stats = fs.statSync(stateFilePath);
          fileTime = stats.mtimeMs || stats.birthtimeMs || Date.now();
        } catch {}

        this.jar.load(stateFilePath);
        this.metadata = {
          createdAt: Math.floor(fileTime),
          lastValidatedAt: 0,
          lastRefreshAt: 0,
          lastCookieUpdateAt: Math.floor(fileTime)
        };
        this.isLoaded = true;

        // Persist migrated version immediately
        this.save(stateFilePath);
        logger.info('[Auth] 会话状态已成功升级至 v2 格式。');
      } else {
        // v2 format
        this.jar.load(stateFilePath);
        const meta = parsed.session || {};
        this.metadata = {
          createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Date.now(),
          lastValidatedAt: typeof meta.lastValidatedAt === 'number' ? meta.lastValidatedAt : 0,
          lastRefreshAt: typeof meta.lastRefreshAt === 'number' ? meta.lastRefreshAt : 0,
          lastCookieUpdateAt: typeof meta.lastCookieUpdateAt === 'number' ? meta.lastCookieUpdateAt : 0,
          uid: meta.uid,
          screenName: meta.screenName
        };
        this.isLoaded = true;
        logger.info(`[Auth] 成功载入持久化会话凭证 (Cookies: ${this.jar.getCookies().length}, 上次更新: ${this.metadata.lastCookieUpdateAt ? new Date(this.metadata.lastCookieUpdateAt).toLocaleString() : '无'})`);
      }
    } catch (err: any) {
      logger.error(`[Auth] 读取或解析会话文件失败: ${err.message}`);
      this.jar = new CookieJar();
      this.metadata = {
        createdAt: 0,
        lastValidatedAt: 0,
        lastRefreshAt: 0,
        lastCookieUpdateAt: 0
      };
      this.isLoaded = true;
    }
  }

  /**
   * Save current session and metadata to state.json in v2 format.
   */
  public save(stateFilePath: string = config.STATE_FILE): void {
    try {
      const dir = path.dirname(stateFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const state: SessionStateV2 = {
        version: 2,
        cookies: this.jar.getCookies(),
        session: {
          ...this.metadata
        },
        origins: []
      };

      const tmpPath = `${stateFilePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
      const gen = this.sessionGeneration;
      try {
        fs.renameSync(tmpPath, stateFilePath);
      } catch {
        // Fallback for Windows cross-device or file locking: copy and unlink
        fs.copyFileSync(tmpPath, stateFilePath);
        fs.unlinkSync(tmpPath);
      }
      logger.debug(`[Auth] 会话状态已安全保存至本地文件 ${stateFilePath}`);
    } catch (err: any) {
      logger.error(`[Auth] 保存会话状态文件失败: ${err.message}`);
    }
  }

  /**
   * Get Cookie header for target URL
   */
  public getCookieHeader(targetUrl: string): string {
    this.ensureLoaded();
    return this.jar.getCookieHeader(targetUrl);
  }

  /**
   * Process HTTP response to extract Set-Cookie headers, update jar and persist state.
   */
  public processResponse(response: AxiosResponse, requestUrl: string): void {
    this.ensureLoaded();
    const setCookie = response.headers ? response.headers['set-cookie'] : undefined;
    if (setCookie) {
      const addedCount = this.jar.addCookies(setCookie, requestUrl);
      if (addedCount > 0) {
        this.metadata.lastCookieUpdateAt = Date.now();
        this.save();
        logger.debug(`[Auth] 被动续期：已更新 ${addedCount} 条 Cookie 凭据至本地状态库。`);
      }
    }
  }

  /**
   * Check if current session has non-expired SUB cookie for weibo.com in jar.
   */
  public isAuthenticated(): boolean {
    this.ensureLoaded();
    const cookies = this.jar.getCookies();
    return cookies.some(c => c.name === 'SUB' && c.domain.includes('weibo.com'));
  }

  /**
   * Check if current session has non-expired long-lived SSO credential (ALC)
   * capable of silently renewing SUB via login.sina.com.cn.
   */
  public hasSsoTokens(): boolean {
    this.ensureLoaded();
    const ssoCookieHeader = this.jar.getCookieHeader('https://login.sina.com.cn/sso/login.php');
    return /(?:^|;\s*)ALC=[^;]+/.test(ssoCookieHeader);
  }

  /**
   * Copy SUB and SUBP cookies from .sina.com.cn to .weibo.com when .weibo.com lacks them
   * or when .weibo.com did not receive its own Set-Cookie during SSO renewal.
   */
  private syncSubCookiesToWeibo(updatedWeiboCookieNames?: Set<string>): void {
    const cookies = this.jar.getCookies();
    for (const name of ['SUB', 'SUBP'] as const) {
      const sinaCookie = cookies.find(c => c.name === name && c.domain.includes('sina.com.cn'));
      if (!sinaCookie) continue;

      const weiboCookie = cookies.find(c => c.name === name && c.domain.includes('weibo.com'));
      const wasUpdatedByWeibo = updatedWeiboCookieNames?.has(name) ?? false;

      if (!weiboCookie || (!wasUpdatedByWeibo && weiboCookie.value !== sinaCookie.value)) {
        this.jar.upsertCookie({
          ...sinaCookie,
          domain: '.weibo.com',
          path: '/',
          hostOnly: false
        });
      }
    }
  }

  /**
   * Silently renew short-lived SUB/SUBP cookies using long-lived SSO cookies (ALC/ALF).
   * Uses a shared in-flight promise so concurrent callers do not race on one-time ALC rotation.
   */
  public async renewViaSso(): Promise<boolean> {
    this.ensureLoaded();

    if (this.ssoRenewPromise) {
      return this.ssoRenewPromise;
    }

    this.ssoRenewPromise = (async () => {
      if (!this.hasSsoTokens()) {
        logger.debug('[Auth] 无可用的长效 SSO 凭证 (ALC/ALF)，跳过无感续期。');
        return false;
      }

      const ssoUrl = `https://login.sina.com.cn/sso/login.php?entry=miniblog&gateway=1&useticket=1&service=miniblog&returntype=META&url=${encodeURIComponent('https://weibo.com/')}`;
      logger.info('[Auth] 正在尝试使用长效 SSO 凭证 (ALC/ALF) 无感续期 SUB 会话...');

      const gen = this.sessionGeneration;
      try {
        let targetUrl = ssoUrl;
        let referer = 'https://weibo.com/';
        const maxHops = 10;
        const updatedWeiboCookieNames = new Set<string>();
        let completed = false;

        for (let hop = 0; hop < maxHops; hop++) {
          const parsedUrl = new URL(targetUrl);
          const res = await axios({
            url: targetUrl,
            method: 'GET',
            proxy: getAxiosProxyConfig(),
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Referer': referer,
              'Cookie': this.getCookieHeader(targetUrl)
            },
            timeout: 10000,
            maxRedirects: 0,
            validateStatus: (status) => status >= 200 && status < 400
          });

          // Track if this hop set non-empty SUB/SUBP for weibo.com so we don't overwrite crossdomain's own cookies
          const setCookieHeaders = res.headers?.['set-cookie'];
          if (setCookieHeaders) {
            const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
            for (const sc of list) {
              if (typeof sc === 'string' && (parsedUrl.hostname.includes('weibo.com') || /domain=\.?weibo\.com/i.test(sc))) {
                const nameMatch = sc.match(/^\s*(SUBP?)=([^;]+)/);
                if (nameMatch && nameMatch[2].trim() && nameMatch[2].trim().toLowerCase() !== 'deleted') {
                  updatedWeiboCookieNames.add(nameMatch[1]);
                }
              }
            }
          }

          if (gen !== this.sessionGeneration) {
            logger.debug('[Auth] 会话在 SSO 续期期间已变更或登出，跳过 Set-Cookie 写入。');
            return false;
          }

          // Immediately persist Set-Cookie at every hop (rotated ALC/ALF, crossdomain SUB/SUBP/SRT/SRF/WBPSESS)
          this.processResponse(res, targetUrl);

          if (res.status >= 300 && res.status < 400 && res.headers.location) {
            referer = targetUrl;
            targetUrl = new URL(res.headers.location, parsedUrl.origin).toString();
            continue;
          }

          const bodyStr = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
          if (
            bodyStr.includes('retcode=6102') ||
            targetUrl.includes('passport.weibo.com/sso/signin') ||
            targetUrl.includes('passport.weibo.cn/signin') ||
            targetUrl.includes('login.php?url=') ||
            /weibo\.com\/login\.php/i.test(targetUrl)
          ) {
            logger.warn('[Auth] SSO 无感续期未通过（返回 6102 或被跳转至登录页），长效凭证可能已失效。');
            return false;
          }

          const jsRedirectMatch =
            bodyStr.match(/location\.replace\((['"])(.*?)\1\)/) ||
            bodyStr.match(/location\.href\s*=\s*(['"])(.*?)\1/) ||
            bodyStr.match(/<meta[^>]+http-equiv\s*=\s*['"]?refresh['"]?[^>]+content\s*=\s*['"][^'"]*?url\s*=\s*['"]?([^'">\s]+)/i);
          if (jsRedirectMatch) {
            const rawNext = jsRedirectMatch[2] || jsRedirectMatch[1];
            if (rawNext) {
              const nextUrl = new URL(rawNext.replace(/&amp;/g, '&'), parsedUrl.origin).toString();
              if (
                nextUrl.includes('passport.weibo.com/sso/signin') ||
                nextUrl.includes('passport.weibo.cn/signin') ||
                nextUrl.includes('retcode=6102') ||
                /weibo\.com\/login\.php/i.test(nextUrl)
              ) {
                logger.warn('[Auth] SSO 无感续期被重定向至登录页，长效凭证可能已失效。');
                return false;
              }
              referer = targetUrl;
              targetUrl = nextUrl;
              continue;
            }
          }

          completed = true;
          break;
        }

        if (!completed) {
          logger.warn('[Auth] SSO 无感续期重定向次数达到上限 (10 次)，流程可能未完整结束。');
        }

        if (gen !== this.sessionGeneration) {
          logger.debug('[Auth] 会话在 SSO 续期期间已变更或登出，跳过状态写入。');
          return false;
        }

        // Fallback parity sync in case any domain only received SUB on .sina.com.cn
        this.syncSubCookiesToWeibo(updatedWeiboCookieNames);
        this.metadata.lastRefreshAt = Date.now();
        this.metadata.lastValidatedAt = 0;
        this.save();

        logger.info('[Auth] SSO 跨域无感续期流程完成，正在验证新会话有效性...');
        return await this.validate(true, false, false);
      } catch (err: any) {
        logger.warn(`[Auth] SSO 无感续期请求异常: ${err.message}`);
        return false;
      } finally {
        this.ssoRenewPromise = null;
      }
    })();

    return this.ssoRenewPromise;
  }

  /**
   * Remote validation of current session.
   * @param force whether to bypass throttle cache
   * @param allowSsoRenew whether to attempt silent SSO renewal if SUB is expired
   * @param trustLocalOnNetworkError whether to trust local non-expired SUB if remote checks fail due to network errors
   */
  public async validate(
    force: boolean = false,
    allowSsoRenew: boolean = true,
    trustLocalOnNetworkError: boolean = true
  ): Promise<boolean> {
    this.ensureLoaded();

    if (!this.isAuthenticated()) {
      if (allowSsoRenew && this.hasSsoTokens()) {
        logger.info('[Auth] 本地 SUB Cookie 缺失或已过期，检测到长效 SSO 凭证，尝试无感续期...');
        return await this.renewViaSso();
      }
      logger.warn('[Auth] 本地无有效的 SUB Cookie 凭据，判定为未登录状态。');
      return false;
    }

    // Debounce / throttle check: if validated within the last 3 minutes and not forced, reuse result
    const now = Date.now();
    const throttleMs = 3 * 60 * 1000;
    if (!force && this.metadata.lastValidatedAt > 0 && (now - this.metadata.lastValidatedAt < throttleMs)) {
      logger.debug('[Auth] 最近 3 分钟内已完成在线会话校验，直接信任当前会话状态。');
      return true;
    }

    const gen = this.sessionGeneration;
    logger.info('[Auth] 正在向微博服务器进行会话在线有效性校验 (ajax/profile/detail)...');
    const testUrl = 'https://weibo.com/ajax/profile/detail';

    try {
      const response = await axios({
        url: testUrl,
        method: 'GET',
        proxy: getAxiosProxyConfig(),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://weibo.com/',
          'X-Requested-With': 'XMLHttpRequest',
          'Accept': 'application/json, text/plain, */*',
          'Cookie': this.getCookieHeader(testUrl)
        },
        timeout: 10000,
        maxRedirects: 5,
        validateStatus: (status) => status >= 200 && status < 400
      });

      if (gen !== this.sessionGeneration) {
        logger.debug('[Auth] 会话在在线校验期间已变更或登出，跳过状态写入。');
        return false;
      }

      this.processResponse(response, testUrl);

      const finalUrl = response.request?.res?.responseUrl || testUrl;
      const data = response.data;

      if (finalUrl.includes('passport.weibo.com') || finalUrl.includes('login.php')) {
        logger.warn('[Auth] 在线校验未通过：请求被重定向至登录认证页面。');
        if (allowSsoRenew && this.hasSsoTokens()) {
          return await this.renewViaSso();
        }
        return false;
      }

      if (data && (data.ok === -100 || (typeof data.url === 'string' && data.url.includes('login.php')))) {
        logger.warn(`[Auth] 在线校验未通过：服务端明确返回未登录状态 (ok: ${data.ok})。`);
        if (allowSsoRenew && this.hasSsoTokens()) {
          return await this.renewViaSso();
        }
        return false;
      }

      if (!data || typeof data !== 'object' || data.ok !== 1) {
        throw new Error(`主校验接口返回非预期响应 (ok=${data && typeof data === 'object' ? data.ok : typeof data})`);
      }

      if (data.data) {
        const uidMatch = typeof data.data.verified_url === 'string' ? data.data.verified_url.match(/uid=(\d+)/) : null;
        if (uidMatch && uidMatch[1]) {
          this.metadata.uid = uidMatch[1];
        }
      }

      this.metadata.lastValidatedAt = Date.now();
      this.save();
      logger.info(`[Auth] 在线校验成功：微博服务端会话依然有效${this.metadata.uid ? ` (UID: ${this.metadata.uid})` : ''}。`);
      return true;

    } catch (err: any) {
      if (gen !== this.sessionGeneration) {
        logger.debug('[Auth] 会话在在线校验异常期间已变更或登出，跳过备用校验。');
        return false;
      }
      const status = err.response?.status;
      const finalUrl = err.response?.request?.res?.responseUrl || '';

      if (status === 401 || finalUrl.includes('passport.weibo.com') || finalUrl.includes('login.php')) {
        logger.warn(`[Auth] 在线校验失败：服务器返回状态码 ${status || 'Redirect'}，会话明确已失效。`);
        if (allowSsoRenew && this.hasSsoTokens()) {
          return await this.renewViaSso();
        }
        return false;
      }

      // Secondary fallback check on s.weibo.com in case ajax/profile/detail is affected by transient WAF or network
      logger.warn(`[Auth] 主校验接口 (ajax/profile/detail) 返回异常 [${status || err.message}]，尝试备用校验 (s.weibo.com)...`);
      try {
        const fallbackUrl = 'https://s.weibo.com/weibo?q=test';
        const fallbackRes = await axios({
          url: fallbackUrl,
          method: 'GET',
          proxy: getAxiosProxyConfig(),
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Referer': 'https://s.weibo.com/',
            'Cookie': this.getCookieHeader(fallbackUrl)
          },
          timeout: 10000,
          maxRedirects: 5,
          validateStatus: (s) => s >= 200 && s < 400
        });

        if (gen !== this.sessionGeneration) {
          logger.debug('[Auth] 会话在备用校验期间已变更或登出，跳过状态写入。');
          return false;
        }

        this.processResponse(fallbackRes, fallbackUrl);

        const fbFinalUrl = fallbackRes.request?.res?.responseUrl || fallbackUrl;
        const fbBody = typeof fallbackRes.data === 'string' ? fallbackRes.data : '';

        if (fbFinalUrl.includes('passport.weibo.com') || fbFinalUrl.includes('login.php') || fbBody.includes('retcode=6102') || fbBody.includes('location.replace')) {
          logger.warn('[Auth] 备用校验未通过：页面被拦截或重定向至登录页。会话已失效。');
          if (allowSsoRenew && this.hasSsoTokens()) {
            return await this.renewViaSso();
          }
          return false;
        }

        this.metadata.lastValidatedAt = Date.now();
        this.save();
        logger.info('[Auth] 备用校验成功：s.weibo.com 可正常访问，判定会话有效。');
        return true;
      } catch (fbErr: any) {
        const fbStatus = fbErr.response?.status;
        const fbFinalUrl = fbErr.response?.request?.res?.responseUrl || '';
        if (fbStatus === 401 || fbFinalUrl.includes('passport.weibo.com') || fbFinalUrl.includes('login.php')) {
          logger.warn(`[Auth] 备用校验失败：返回 ${fbStatus || 'Redirect'}，确认会话已失效。`);
          if (allowSsoRenew && this.hasSsoTokens()) {
            return await this.renewViaSso();
          }
          return false;
        }
      }

      // If both checks failed with network/timeout errors, only trust local SUB if allowed
      if (!trustLocalOnNetworkError) {
        logger.warn(`[Auth] 网络异常或受阻 (${status || err.message})，无法确认续期后会话有效性。`);
        return false;
      }
      logger.warn(`[Auth] 网络异常或受阻 (${status || err.message})。鉴于本地 SUB Cookie 尚未过期，暂时信任本地凭证以允许重试...`);
      return true;
    }
  }

  /**
   * Health check and keep-alive for session.
   * Validates session with Weibo and records freshness timestamp.
   */
  public async refresh(): Promise<boolean> {
    this.ensureLoaded();

    if (!this.isAuthenticated() && !this.hasSsoTokens()) {
      logger.warn('[Auth] 会话刷新跳过：无有效本地凭证。');
      return false;
    }

    const gen = this.sessionGeneration;
    logger.info('[Auth] 正在向微博发送轻量心跳并校验会话有效性 (ajax/profile/detail)...');
    const isValid = await this.validate(true);

    if (gen !== this.sessionGeneration) {
      logger.debug('[Auth] 会话在心跳校验期间已变更或登出，跳过状态写入。');
      return false;
    }

    if (isValid) {
      this.metadata.lastRefreshAt = Date.now();
      this.save();
      logger.info(`[Auth] 会话心跳检查成功！当前博主: ${this.metadata.screenName || this.metadata.uid || '已鉴权'}，Session 状态正常。`);
      return true;
    } else {
      logger.warn('[Auth] 会话心跳检测失败：微博服务器指示登录态已失效。');
      return false;
    }
  }

  /**
   * Start periodic keep-alive timer for daemon mode.
   */
  public startKeepAlive(intervalMs?: number): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }

    const interval = intervalMs || config.WEIBO_SESSION_REFRESH_INTERVAL || (12 * 60 * 60 * 1000);
    logger.info(`[Auth] 守护进程模式：已启动 Session Keep-Alive 周期续期定时器（间隔: ${Math.round(interval / 3600000)} 小时）`);

    this.keepAliveTimer = setInterval(async () => {
      const gen = this.sessionGeneration;
      try {
        logger.info('[Auth] 定时触发 Session 自动续期任务...');
        const success = await this.refresh();
        if (!success) {
          logger.warn('[Auth] 定时自动续期检测到会话已失效，正在发送预警通知...');
          const gen = this.sessionGeneration;
      try {
            await Notifier.sendText('⚠️ 【微博登录态失效预警】\n\n检测到当前微博登录会话已失效。请在 Telegram 发送 /login 重新扫码，避免影响后续夜间定时爬取任务。');
          } catch {}
        }
      } catch (err: any) {
        logger.error(`[Auth] 定时自动续期任务执行出错: ${err.message}`);
      }
    }, interval);

    // Prevent keep-alive timer from holding process exit if unref available
    if (this.keepAliveTimer.unref) {
      this.keepAliveTimer.unref();
    }
  }

  /**
   * Stop keep-alive timer.
   */
  public stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
      logger.debug('[Auth] Session Keep-Alive 定时器已关闭。');
    }
  }

  /**
   * Explicit logout: clears in-memory cookies and removes state.json safely.
   */
  public clear(stateFilePath: string = config.STATE_FILE): void {
    this.sessionGeneration++;
    this.stopKeepAlive();
    this.jar.clear();
    this.metadata = {
      createdAt: 0,
      lastValidatedAt: 0,
      lastRefreshAt: 0,
      lastCookieUpdateAt: 0
    };
    if (fs.existsSync(stateFilePath)) {
      const gen = this.sessionGeneration;
      try {
        fs.unlinkSync(stateFilePath);
        logger.info(`[Auth] 本地会话状态文件 ${stateFilePath} 已安全清除。`);
      } catch (err: any) {
        logger.error(`[Auth] 清理状态文件失败: ${err.message}`);
      }
    }
  }

  public getJar(): CookieJar {
    this.ensureLoaded();
    return this.jar;
  }

  public getMetadata(): SessionMetadata {
    this.ensureLoaded();
    return { ...this.metadata };
  }

  public setCookies(cookies: WeiboCookie[]): void {
    this.ensureLoaded();
    this.sessionGeneration++;
    this.jar.setCookies(cookies);
    this.metadata.lastCookieUpdateAt = Date.now();
    this.save();
    if (config.DAEMON_MODE && config.WEIBO_SESSION_REFRESH_ENABLED && !this.keepAliveTimer) {
      this.startKeepAlive();
    }
  }

  public updateMetadata(partial: Partial<SessionMetadata>): void {
    this.ensureLoaded();
    this.metadata = {
      ...this.metadata,
      ...partial
    };
    this.save();
  }

  private ensureLoaded(): void {
    if (!this.isLoaded) {
      this.load();
    }
  }
}

export const sessionManager = SessionManager.getInstance();
