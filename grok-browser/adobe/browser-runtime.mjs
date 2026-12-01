import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { RegistrationError } from './core.mjs';
import { REGISTRATION_TIMEOUTS } from './registration-timeouts.mjs';

const LAUNCH_TIMEOUT_MS = REGISTRATION_TIMEOUTS.launch;
const DEFAULT_MAC_FONTS_DIR = '/usr/local/share/fonts/mac';
const DEFAULT_MAC_FONTCONFIG_FILE = '/etc/fonts/mac-only.conf';
const DEFAULT_CLOAKBROWSER_LOCALE = 'en-US';
const DEFAULT_GEOIP_TIMEOUT_SECONDS = '8';
const STALE_GEOIP_TMP_MS = 10 * 60 * 1000;
const FALSY_ENV_VALUES = new Set(['0', 'false', 'off', 'no']);

// Playwright errors can contain the full launch command, proxy credentials and
// profile paths. Convert them to fixed categories before crossing the RPC pipe.
export function browserLaunchError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  let code = 'browser_launch_failed';
  if (error?.name === 'CloakBrowserLicenseError') code = 'browser_launch_license_denied';
  else if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_PROXY_AUTH_UNSUPPORTED/.test(message)) code = 'browser_launch_proxy_error';
  else if (/profile.*(?:in use|already in use)/i.test(message)) code = 'browser_launch_profile_locked';
  else if (/ProcessSingleton|SingletonLock/.test(message)) code = 'browser_launch_profile_unavailable';
  else if (error?.name === 'TimeoutError' || /Timeout \d+ms exceeded/.test(message)) code = 'browser_launch_timeout';
  else if (/Target page, context or browser has been closed|Browser closed|process did exit|Failed to launch the browser process/i.test(message)) code = 'browser_launch_process_exited';
  return new RegistrationError(code);
}

// 严格匹配 cloakbrowser@0.6.4 dist/geoip.js 抛出的固定前缀错误，
// 避免代理地址或 profile 路径含 geoip 字样时误把普通启动失败当作 GeoIP 失败重试。
export function geoipLaunchFailureReason(error) {
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  if (/^mmdb-lib is required for geoip\b/i.test(message)) return 'mmdb_missing';
  if (/^GeoIP resolution timed out\b/i.test(message)) return 'timeout';
  if (/^GeoIP resolution failed:.*database is unavailable/i.test(message)) return 'db_unavailable';
  if (/^GeoIP resolution failed:.*egress IP/i.test(message)) return 'egress_ip_unavailable';
  if (/^GeoIP resolution failed:.*could not determine/i.test(message)) return 'fields_incomplete';
  if (/^GeoIP (?:resolution|lookup) failed\b/i.test(message)) return 'lookup_failed';
  return null;
}

function parseGeoipEnabled(raw) {
  if (raw === undefined) return true;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) return true;
  return !FALSY_ENV_VALUES.has(normalized);
}

function hasPopulatedFontsDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).some(entry =>
      !entry.name.startsWith('.') && entry.isFile());
  } catch {
    return false;
  }
}

function hasRegularFile(filePath) {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeToken(value, fallback) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : fallback;
}

// worker-rpc 是短命子进程；CloakBrowser 满 30 天的后台 GeoIP 更新不等待退出，
// 进程提前结束时会在 geoip 目录残留 GeoLite2-City.mmdb.tmp.<ts>。仅清理明确陈旧的普通临时文件。
export function cleanupStaleGeoipTemps(env = process.env, { now = Date.now } = {}) {
  const cacheDir = env.CLOAKBROWSER_CACHE_DIR?.trim() || path.join(homedir(), '.cloakbrowser');
  const geoipDir = path.join(cacheDir, 'geoip');
  let entries;
  try { entries = readdirSync(geoipDir); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    if (!/^GeoLite2-City\.mmdb\.tmp\.\d+$/.test(name)) continue;
    const target = path.join(geoipDir, name);
    try {
      const stat = lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (now() - stat.mtimeMs < STALE_GEOIP_TMP_MS) continue;
      unlinkSync(target);
      removed++;
    } catch { /* 清理失败不阻断浏览器启动。 */ }
  }
  return removed;
}

/** 显式代理配置，不继承宿主环境；去掉 URL 根斜线，凭据与 server 分开。 */
export function browserProxy(raw) {
  if (!raw) return undefined;
  try {
    if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname ||
        !['', '/'].includes(url.pathname) || url.search || url.hash ||
        (url.password && !url.username)) throw new Error();
    // Chromium 的 SOCKS5 在代理端解析域名；socks5h 使用相同入口。
    // 非 HTTP 协议的 URL.origin 为 null，必须保留实际 host（含 IPv6/端口）。
    const protocol = url.protocol === 'socks5h:' ? 'socks5:' : url.protocol;
    return { server: `${protocol}//${url.host}`,
      ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    };
  } catch { throw new RegistrationError('browser_proxy_invalid'); }
}

/** 同一任务始终使用磁盘 profile；Docker 仅替换浏览器来源，不覆盖网页环境。 */
export async function launchPersistentBrowser(profileDir, { headless = false, restoreLastSession = true } = {}, dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const importer = dependencies.importer ?? (specifier => import(specifier));
  const backend = env.ADOBE_BROWSER_BACKEND || 'playwright';
  if (!['playwright', 'cloakbrowser'].includes(backend)) {
    throw new RegistrationError('browser_backend_invalid');
  }
  const channel = env.ADOBE_BROWSER_CHANNEL || 'chrome';
  if (backend === 'playwright' && !['chrome', 'chromium'].includes(channel)) {
    throw new RegistrationError('browser_channel_invalid');
  }
  const proxy = browserProxy(env.ADOBE_BROWSER_PROXY);
  // CloakBrowser 的 Chromium 支持 RFC 1929；普通 Playwright 不支持认证 SOCKS。
  // 在启动前明确拒绝，不能丢弃凭据或退回直连。
  if (backend === 'playwright' && proxy?.server.startsWith('socks5:') &&
      (proxy.username || proxy.password)) {
    throw new RegistrationError('browser_proxy_auth_unsupported');
  }

  let runtime;
  try { runtime = await importer(backend); }
  catch { throw new RegistrationError('browser_backend_unavailable'); }

  // Dedicated refresh workers explicitly navigate one page. Restoring previous
  // pages makes Playwright wait for their initialization before returning the
  // context, too early for post-launch page cleanup to prevent that workload.
  const restoreArgs = restoreLastSession ? ['--restore-last-session'] : [];
  if (backend === 'cloakbrowser') {
    if (typeof runtime.launchPersistentContext !== 'function') {
      throw new RegistrationError('browser_backend_incompatible');
    }
    // CloakBrowser 的环境参数：默认在代码内启用 macOS 伪装、en-US locale、geoip
    // （由出口 IP 推导时区与 WebRTC exitIp）以及独立 macOS fontconfig 隔离，
    // 不改动镜像 ENV 以兼容 image-only 配套发布。不传 --window-size / viewport，
    // 让 CloakBrowser 按默认最大化窗口策略（--start-maximized + viewport: null）启动。
    const hostPlatform = dependencies.platform ?? process.platform;
    const hasFontsDir = dependencies.hasFontsDir ?? hasPopulatedFontsDir;
    const hasFontconfigFile = dependencies.hasFontconfigFile ?? hasRegularFile;
    const onLaunchDiagnostic = dependencies.onLaunchDiagnostic;
    const cloakArgs = [...restoreArgs];
    const fingerprintPlatform = (env.ADOBE_BROWSER_FINGERPRINT_PLATFORM ?? 'macos').trim().toLowerCase();
    if (fingerprintPlatform) cloakArgs.push(`--fingerprint-platform=${fingerprintPlatform}`);
    const webrtcIp = env.ADOBE_BROWSER_WEBRTC_IP?.trim();
    if (webrtcIp) cloakArgs.push(`--fingerprint-webrtc-ip=${webrtcIp}`);
    const timezone = env.ADOBE_BROWSER_TIMEZONE?.trim();
    // Adobe 表单、重登和 OTP 选择器仅覆盖英文/中文；默认固定 en-US，仍由 geoip 推导时区与 WebRTC exitIp。
    // 显式设 ADOBE_BROWSER_LOCALE=auto 或空字符串时才交由 geoip 推导 locale。
    const rawLocale = env.ADOBE_BROWSER_LOCALE;
    const locale = rawLocale === undefined
      ? DEFAULT_CLOAKBROWSER_LOCALE
      : rawLocale.trim().toLowerCase() === 'auto' ? '' : rawLocale.trim();
    const geoip = parseGeoipEnabled(env.ADOBE_BROWSER_GEOIP);
    const processEnv = dependencies.processEnv ?? (env === process.env ? process.env : null);
    const prevFontconfigFile = processEnv?.FONTCONFIG_FILE;
    const explicitFontconfig = env.FONTCONFIG_FILE !== undefined || Boolean(prevFontconfigFile?.trim());
    const applyMacFontconfig = Boolean(
      !explicitFontconfig
      && processEnv
      && hostPlatform === 'linux'
      && fingerprintPlatform === 'macos'
      && hasFontsDir(DEFAULT_MAC_FONTS_DIR)
      && hasFontconfigFile(DEFAULT_MAC_FONTCONFIG_FILE),
    );
    const baseOptions = {
      userDataDir: profileDir,
      headless,
      humanize: true,
      humanConfig: { idle_between_actions: true },
      args: cloakArgs,
      ...(proxy ? { proxy } : {}),
      ...(timezone ? { timezone } : {}),
      ...(locale ? { locale } : {}),
      launchOptions: { timeout: LAUNCH_TIMEOUT_MS },
    };
    const emitDiagnostic = (geoipFallback, geoipFailureReason) => {
      if (typeof onLaunchDiagnostic !== 'function') return;
      try {
        onLaunchDiagnostic({
          backend: 'cloakbrowser',
          platform: fingerprintPlatform ? safeToken(fingerprintPlatform, 'custom') : 'default',
          mac_fontconfig_applied: applyMacFontconfig,
          human_idle_enabled: true,
          locale: locale ? safeToken(locale, 'custom') : 'auto',
          geoip_requested: geoip,
          geoip_fallback: geoipFallback,
          ...(geoipFailureReason ? { geoip_failure_reason: geoipFailureReason } : {}),
        });
      } catch { /* 诊断回调不得影响已成功的浏览器启动。 */ }
    };
    // npm 0.6.4 的持久接口将 Playwright 启动超时放在 launchOptions；
    // GeoIP 超时与 mac-only fontconfig 均在子进程启动窗口内临时注入 processEnv，不改动镜像 ENV。
    const cleanupGeoipTemps = dependencies.cleanupGeoipTemps ?? (env === process.env ? () => cleanupStaleGeoipTemps(env) : () => 0);
    const prevGeoipTimeout = processEnv?.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS;
    const applyDefaultGeoipTimeout = Boolean(geoip && processEnv && !prevGeoipTimeout?.trim());
    if (geoip) cleanupGeoipTemps();
    if (applyDefaultGeoipTimeout) processEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS = DEFAULT_GEOIP_TIMEOUT_SECONDS;
    if (applyMacFontconfig) processEnv.FONTCONFIG_FILE = DEFAULT_MAC_FONTCONFIG_FILE;
    try {
      const context = await runtime.launchPersistentContext({ ...baseOptions, ...(geoip ? { geoip: true } : {}) });
      emitDiagnostic(false);
      return context;
    } catch (error) {
      // geoip 数据库不可用、出口 IP 探测失败或超时时，回退到不带 geoip 的启动
      // （保留 macOS/fontconfig/代理/locale 及显式 timezone），并记录脱敏回退原因。
      const reason = geoip ? geoipLaunchFailureReason(error) : null;
      if (reason) {
        try {
          const context = await runtime.launchPersistentContext(baseOptions);
          emitDiagnostic(true, reason);
          return context;
        } catch (retryError) { throw browserLaunchError(retryError); }
      }
      throw browserLaunchError(error);
    } finally {
      if (applyDefaultGeoipTimeout) {
        if (prevGeoipTimeout === undefined) delete processEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS;
        else processEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS = prevGeoipTimeout;
      }
      if (applyMacFontconfig) {
        if (prevFontconfigFile === undefined) delete processEnv.FONTCONFIG_FILE;
        else processEnv.FONTCONFIG_FILE = prevFontconfigFile;
      }
    }
  }
  const args = [...restoreArgs, '--window-size=1440,900'];
  if (typeof runtime.chromium?.launchPersistentContext !== 'function') {
    throw new RegistrationError('browser_backend_incompatible');
  }
  try { return await runtime.chromium.launchPersistentContext(profileDir, {
    channel,
    headless,
    viewport: null,
    args,
    ...(proxy ? { proxy } : {}),
    timeout: LAUNCH_TIMEOUT_MS,
  }); } catch (error) { throw browserLaunchError(error); }
}
