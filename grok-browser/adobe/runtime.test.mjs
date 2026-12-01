import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  launchPersistentBrowser,
  browserProxy,
  browserLaunchError,
  geoipLaunchFailureReason,
  cleanupStaleGeoipTemps,
} from './browser-runtime.mjs';

test('proxy root slash is normalized and credentials remain separate from the server', () => {
  assert.equal(browserProxy(''), undefined);
  assert.deepEqual(browserProxy('http://host.docker.internal:7897/'), { server: 'http://host.docker.internal:7897' });
  assert.deepEqual(browserProxy('http://fixture:p%40ss@proxy.example.test:8080/'), {
    server: 'http://proxy.example.test:8080', username: 'fixture', password: 'p@ss',
  });
  for (const raw of ['http://proxy.test/path', 'http://proxy.test/?secret=fixture',
    'http://proxy.test/#fragment', 'socks4://proxy.test:1080', 'not-a-url', 'http://proxy.test/\n']) {
    assert.throws(() => browserProxy(raw), error => error.code === 'browser_proxy_invalid' && !error.message.includes(raw));
  }
});

test('SOCKS5 normalizes remote DNS aliases and preserves encoded credentials and IPv6', () => {
  assert.deepEqual(browserProxy('socks5://proxy.example.test:1080/'), { server: 'socks5://proxy.example.test:1080' });
  assert.deepEqual(browserProxy('socks5h://[::1]:1080/'), { server: 'socks5://[::1]:1080' });
  assert.deepEqual(browserProxy('socks5h://fixture%40user:p%40ss%2B%3D%25@[::1]:1080/'), {
    server: 'socks5://[::1]:1080', username: 'fixture@user', password: 'p@ss+=%',
  });
  assert.deepEqual(browserProxy('socks5://fixture:%E7%A7%98%E5%AF%86@proxy.example.test:1080'), {
    server: 'socks5://proxy.example.test:1080', username: 'fixture', password: '秘密',
  });
  for (const raw of ['socks5://proxy.test/path', 'socks5://proxy.test/?secret=fixture',
    'socks5://proxy.test/#fragment', 'socks5://proxy.test:65536',
    'socks5://fixture:%ZZ@proxy.test:1080', 'socks5://:secret@proxy.test:1080']) {
    assert.throws(() => browserProxy(raw), error => error.code === 'browser_proxy_invalid' && !error.message.includes(raw));
  }
});

test('both backends receive unauthenticated SOCKS5 and CloakBrowser retains authenticated SOCKS5', async () => {
  for (const backend of ['playwright', 'cloakbrowser']) {
    for (const scheme of ['socks5', 'socks5h']) {
      let captured;
      await launchPersistentBrowser('/fixture/browser', {}, {
        env: { ADOBE_BROWSER_BACKEND: backend, ADOBE_BROWSER_PROXY: `${scheme}://[::1]:1080/` },
        importer: async () => backend === 'cloakbrowser'
          ? { launchPersistentContext: async options => { captured = options; } }
          : { chromium: { launchPersistentContext: async (_path, options) => { captured = options; } } },
      });
      assert.deepEqual(captured.proxy, { server: 'socks5://[::1]:1080' });
    }
  }
  for (const scheme of ['socks5', 'socks5h']) {
    let captured;
    await launchPersistentBrowser('/fixture/browser', {}, {
      env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser', ADOBE_BROWSER_PROXY: `${scheme}://fixture:p%40ss%2B%3D%25@proxy.test:1080/` },
      importer: async () => ({ launchPersistentContext: async options => { captured = options; } }),
    });
    assert.deepEqual(captured.proxy, { server: 'socks5://proxy.test:1080', username: 'fixture', password: 'p@ss+=%' });
  }
});

test('ordinary Playwright rejects authenticated SOCKS before importing or launching', async () => {
  for (const scheme of ['socks5', 'socks5h']) {
    for (const userinfo of ['fixture:secret', 'fixture']) {
      await assert.rejects(launchPersistentBrowser('/fixture/browser', {}, {
        env: { ADOBE_BROWSER_BACKEND: 'playwright', ADOBE_BROWSER_PROXY: `${scheme}://${userinfo}@proxy.test:1080/` },
        importer: async () => assert.fail('unsupported authentication must not launch or fall back'),
      }), error => error.code === 'browser_proxy_auth_unsupported' && !error.message.includes('secret'));
    }
  }
});

test('both browser backends receive only the explicit normalized proxy', async () => {
  for (const backend of ['playwright', 'cloakbrowser']) {
    let captured;
    await launchPersistentBrowser('/fixture/browser', {}, {
      env: { ADOBE_BROWSER_BACKEND: backend, ADOBE_BROWSER_PROXY: 'http://host.docker.internal:7897/' },
      importer: async () => backend === 'cloakbrowser'
        ? { launchPersistentContext: async options => { captured = options; } }
        : { chromium: { launchPersistentContext: async (_path, options) => { captured = options; } } },
    });
    assert.deepEqual(captured.proxy, { server: 'http://host.docker.internal:7897' });
    if (backend === 'cloakbrowser') {
      assert.equal(Object.hasOwn(captured, 'viewport'), false);
    } else {
      assert.equal(captured.viewport, null);
    }
  }
  await assert.rejects(launchPersistentBrowser('/fixture/browser', {}, {
    env: { ADOBE_BROWSER_PROXY: 'http://proxy.test/bad-path' },
    importer: async () => assert.fail('invalid proxy must fail before launching'),
  }), error => error.code === 'browser_proxy_invalid');
});

test('container Chromium retains the requested disk profile and native context lifecycle', async () => {
  let closed = false;
  const context = { close: async () => { closed = true; } };
  const calls = [];
  const result = await launchPersistentBrowser('/private-fixture/browser', { headless: false }, {
    env: { ADOBE_BROWSER_CHANNEL: 'chromium' },
    importer: async name => {
      assert.equal(name, 'playwright');
      return { chromium: { launchPersistentContext: async (...args) => { calls.push(args); return context; } } };
    },
  });
  assert.equal(result, context);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/private-fixture/browser');
  const options = calls[0][1];
  assert.equal(options.channel, 'chromium');
  assert.equal(options.viewport, null);
  assert.equal(options.headless, false);
  assert.equal(options.timeout, 60_000);
  assert.ok(options.args.includes('--restore-last-session'));
  for (const key of ['userAgent', 'locale', 'timezoneId', 'deviceScaleFactor']) {
    assert.equal(Object.hasOwn(options, key), false);
  }
  await result.close();
  assert.equal(closed, true);
});

test('existing host usage still selects installed Chrome', async () => {
  await launchPersistentBrowser('/fixture/browser', { headless: true }, {
    env: {},
    importer: async () => ({ chromium: { launchPersistentContext: async (_directory, options) => {
      assert.equal(options.channel, 'chrome');
      assert.equal(options.headless, true);
    } } }),
  });
});

test('CloakBrowser defaults to macOS persona, en-US locale, isolated mac fontconfig on Linux, idle humanize, maximized window and geoip', async () => {
  let calls = 0;
  let observedGeoipTimeout;
  let observedFontconfigFile;
  const diagnostics = [];
  const fakeProcessEnv = {};
  const context = {};
  const result = await launchPersistentBrowser('/fixture/retained-profile', {}, {
    env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser', ADOBE_BROWSER_CHANNEL: 'chromium' },
    platform: 'linux',
    hasFontsDir: dir => dir === '/usr/local/share/fonts/mac',
    hasFontconfigFile: file => file === '/etc/fonts/mac-only.conf',
    processEnv: fakeProcessEnv,
    onLaunchDiagnostic: info => diagnostics.push(info),
    importer: async name => {
      assert.equal(name, 'cloakbrowser');
      return { launchPersistentContext: async options => {
        calls++;
        observedGeoipTimeout = fakeProcessEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS;
        observedFontconfigFile = fakeProcessEnv.FONTCONFIG_FILE;
        assert.equal(options.userDataDir, '/fixture/retained-profile');
        assert.equal(Object.hasOwn(options, 'viewport'), false);
        assert.equal(options.headless, false);
        assert.equal(options.humanize, true);
        assert.deepEqual(options.humanConfig, { idle_between_actions: true });
        assert.deepEqual(options.launchOptions, { timeout: 60_000 });
        assert.equal(options.geoip, true);
        assert.equal(options.locale, 'en-US');
        assert.deepEqual(options.args, ['--restore-last-session', '--fingerprint-platform=macos']);
        for (const key of ['channel', 'contextOptions', 'userAgent', 'timezone', 'deviceScaleFactor', 'viewport']) {
          assert.equal(Object.hasOwn(options, key), false);
        }
        return context;
      } };
    },
  });
  assert.equal(calls, 1);
  assert.equal(observedGeoipTimeout, '8');
  assert.equal(observedFontconfigFile, '/etc/fonts/mac-only.conf');
  assert.equal(Object.hasOwn(fakeProcessEnv, 'CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS'), false);
  assert.equal(Object.hasOwn(fakeProcessEnv, 'FONTCONFIG_FILE'), false);
  assert.deepEqual(diagnostics, [{
    backend: 'cloakbrowser',
    platform: 'macos',
    mac_fontconfig_applied: true,
    human_idle_enabled: true,
    locale: 'en-US',
    geoip_requested: true,
    geoip_fallback: false,
  }]);
  assert.equal(result, context);
});

test('CloakBrowser skips mac-only fontconfig on Windows persona, non-Linux host, missing fonts/config, or explicit FONTCONFIG_FILE', async () => {
  for (const [label, opts] of [
    ['windows persona', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser', ADOBE_BROWSER_FINGERPRINT_PLATFORM: 'Windows' }, platform: 'linux', hasFontsDir: () => true, hasFontconfigFile: () => true, processEnv: {}, expectedPlatform: 'windows' }],
    ['darwin host', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' }, platform: 'darwin', hasFontsDir: () => true, hasFontconfigFile: () => true, processEnv: {}, expectedPlatform: 'macos' }],
    ['empty fonts dir', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' }, platform: 'linux', hasFontsDir: () => false, hasFontconfigFile: () => true, processEnv: {}, expectedPlatform: 'macos' }],
    ['missing fontconfig file', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' }, platform: 'linux', hasFontsDir: () => true, hasFontconfigFile: () => false, processEnv: {}, expectedPlatform: 'macos' }],
    ['explicit empty FONTCONFIG_FILE', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser', FONTCONFIG_FILE: '' }, platform: 'linux', hasFontsDir: () => true, hasFontconfigFile: () => true, processEnv: {}, expectedPlatform: 'macos' }],
    ['existing processEnv FONTCONFIG_FILE', { env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' }, platform: 'linux', hasFontsDir: () => true, hasFontconfigFile: () => true, processEnv: { FONTCONFIG_FILE: '/etc/fonts/custom.conf' }, expectedPlatform: 'macos', expectedFontconfig: '/etc/fonts/custom.conf' }],
  ]) {
    let captured;
    let observedFontconfig;
    const diagnostics = [];
    await launchPersistentBrowser('/fixture/retained-profile', {}, {
      env: opts.env,
      platform: opts.platform,
      hasFontsDir: opts.hasFontsDir,
      hasFontconfigFile: opts.hasFontconfigFile,
      processEnv: opts.processEnv,
      onLaunchDiagnostic: info => diagnostics.push(info),
      importer: async () => ({ launchPersistentContext: async options => {
        captured = options;
        observedFontconfig = opts.processEnv.FONTCONFIG_FILE;
        return {};
      } }),
    });
    assert.deepEqual(captured.args, [
      '--restore-last-session',
      `--fingerprint-platform=${opts.expectedPlatform}`,
    ], label);
    assert.equal(observedFontconfig, opts.expectedFontconfig, label);
    assert.equal(diagnostics[0].mac_fontconfig_applied, false, label);
    assert.equal(diagnostics[0].platform, opts.expectedPlatform, label);
  }
});

test('CloakBrowser forwards explicit env overrides and supports falsy geoip and auto locale', async () => {
  for (const falsy of ['0', ' 0 ', 'false', 'FALSE', 'off', 'no']) {
    let captured;
    await launchPersistentBrowser('/fixture/retained-profile', {}, {
      env: {
        ADOBE_BROWSER_BACKEND: 'cloakbrowser',
        ADOBE_BROWSER_GEOIP: falsy,
        ADOBE_BROWSER_TIMEZONE: 'Asia/Tokyo',
        ADOBE_BROWSER_LOCALE: 'ja-JP',
        ADOBE_BROWSER_FINGERPRINT_PLATFORM: 'windows',
        ADOBE_BROWSER_WEBRTC_IP: 'auto',
      },
      platform: 'linux',
      hasFontsDir: () => true,
      hasFontconfigFile: () => true,
      importer: async () => ({ launchPersistentContext: async options => { captured = options; return {}; } }),
    });
    assert.equal(Object.hasOwn(captured, 'geoip'), false);
    assert.equal(captured.timezone, 'Asia/Tokyo');
    assert.equal(captured.locale, 'ja-JP');
    assert.deepEqual(captured.args, [
      '--restore-last-session',
      '--fingerprint-platform=windows',
      '--fingerprint-webrtc-ip=auto',
    ]);
  }
  for (const autoLocale of ['auto', 'AUTO', '']) {
    let captured;
    const diagnostics = [];
    await launchPersistentBrowser('/fixture/retained-profile', {}, {
      env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser', ADOBE_BROWSER_LOCALE: autoLocale },
      platform: 'linux',
      hasFontsDir: () => false,
      onLaunchDiagnostic: info => diagnostics.push(info),
      importer: async () => ({ launchPersistentContext: async options => { captured = options; return {}; } }),
    });
    assert.equal(Object.hasOwn(captured, 'locale'), false);
    assert.equal(captured.geoip, true);
    assert.equal(diagnostics[0].locale, 'auto');
  }
});

test('CloakBrowser respects an existing CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS value', async () => {
  const fakeProcessEnv = { CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS: '15' };
  let observed;
  await launchPersistentBrowser('/fixture/retained-profile', {}, {
    env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
    platform: 'linux',
    hasFontsDir: () => false,
    processEnv: fakeProcessEnv,
    importer: async () => ({ launchPersistentContext: async () => {
      observed = fakeProcessEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS;
      return {};
    } }),
  });
  assert.equal(observed, '15');
  assert.equal(fakeProcessEnv.CLOAKBROWSER_GEOIP_TIMEOUT_SECONDS, '15');
});

test('CloakBrowser falls back to a non-geoip launch only on real GeoIP errors and records sanitized diagnostics', async () => {
  const geoipErrors = [
    ['GeoIP resolution timed out after 8s', 'timeout'],
    ['GeoIP lookup failed for 203.0.113.9: corrupt db', 'lookup_failed'],
    ['GeoIP resolution failed: GeoIP database is unavailable', 'db_unavailable'],
    ['GeoIP resolution failed: could not discover the egress IP', 'egress_ip_unavailable'],
    ['GeoIP resolution failed: could not determine timezone', 'fields_incomplete'],
    ['mmdb-lib is required for geoip: true. Install it with: npm install mmdb-lib', 'mmdb_missing'],
  ];
  for (const [message, expectedReason] of geoipErrors) {
    assert.equal(geoipLaunchFailureReason(new Error(message)), expectedReason);
    const geoipEnabled = [];
    const locales = [];
    const diagnostics = [];
    const context = {};
    const result = await launchPersistentBrowser('/fixture/retained-profile', {}, {
      env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
      platform: 'linux',
      hasFontsDir: () => false,
      onLaunchDiagnostic: info => diagnostics.push(info),
      importer: async () => ({ launchPersistentContext: async options => {
        geoipEnabled.push(options.geoip === true);
        locales.push(options.locale);
        if (options.geoip === true) throw new Error(message);
        return context;
      } }),
    });
    assert.deepEqual(geoipEnabled, [true, false]);
    assert.deepEqual(locales, ['en-US', 'en-US']);
    assert.equal(result, context);
    assert.deepEqual(diagnostics, [{
      backend: 'cloakbrowser',
      platform: 'macos',
      mac_fontconfig_applied: false,
      human_idle_enabled: true,
      locale: 'en-US',
      geoip_requested: true,
      geoip_fallback: true,
      geoip_failure_reason: expectedReason,
    }]);
    assert.equal(JSON.stringify(diagnostics).includes('203.0.113.9'), false);
  }

  // Fallback retry failure still maps to a sanitized fixed category.
  let retryCalls = 0;
  await assert.rejects(launchPersistentBrowser('/fixture/retained-profile', {}, {
    env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
    platform: 'linux',
    hasFontsDir: () => false,
    importer: async () => ({ launchPersistentContext: async options => {
      retryCalls++;
      if (options.geoip === true) throw new Error('GeoIP resolution timed out after 8s');
      throw new Error('Timeout 60000ms exceeded proxy=secret-token');
    } }),
  }), error => error.code === 'browser_launch_timeout' && !error.message.includes('secret-token'));
  assert.equal(retryCalls, 2);

  // Non-GeoIP failures mentioning "geoip" in a proxy host or path must not trigger a retry.
  for (const rawMessage of [
    'browserType.launchPersistentContext: Timeout 60000ms exceeded --proxy-server=http://geoip.proxy.test:8080',
    'Failed to create ProcessSingleton at /tmp/geoip-profile/browser',
  ]) {
    assert.equal(geoipLaunchFailureReason(new Error(rawMessage)), null);
    let attempts = 0;
    await assert.rejects(launchPersistentBrowser('/fixture/retained-profile', {}, {
      env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
      platform: 'linux',
      hasFontsDir: () => false,
      importer: async () => ({ launchPersistentContext: async () => {
        attempts++;
        throw new Error(rawMessage);
      } }),
    }), error => !error.message.includes('geoip.proxy.test'));
    assert.equal(attempts, 1);
  }
});

test('cleanupStaleGeoipTemps removes only stale regular GeoIP temp downloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'adobe-geoip-tmp-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const geoipDir = join(root, 'geoip');
  await mkdir(geoipDir, { recursive: true });
  const nowMs = Date.parse('2026-11-30T12:00:00Z');
  const stale = join(geoipDir, 'GeoLite2-City.mmdb.tmp.1000');
  const fresh = join(geoipDir, 'GeoLite2-City.mmdb.tmp.2000');
  const activeDb = join(geoipDir, 'GeoLite2-City.mmdb');
  const unrelated = join(geoipDir, 'keep.txt');
  const linkTarget = join(root, 'outside.tmp');
  const linked = join(geoipDir, 'GeoLite2-City.mmdb.tmp.3000');
  for (const file of [stale, fresh, activeDb, unrelated, linkTarget]) await writeFile(file, 'fixture');
  await symlink(linkTarget, linked);
  const oldTime = new Date(nowMs - 20 * 60 * 1000);
  const recentTime = new Date(nowMs - 60 * 1000);
  await utimes(stale, oldTime, oldTime);
  await utimes(activeDb, oldTime, oldTime);
  await utimes(unrelated, oldTime, oldTime);
  await utimes(fresh, recentTime, recentTime);

  const removed = cleanupStaleGeoipTemps({ CLOAKBROWSER_CACHE_DIR: root }, { now: () => nowMs });
  assert.equal(removed, 1);
  const remaining = (await readdir(geoipDir)).sort();
  assert.deepEqual(remaining, [
    'GeoLite2-City.mmdb',
    'GeoLite2-City.mmdb.tmp.2000',
    'GeoLite2-City.mmdb.tmp.3000',
    'keep.txt',
  ]);
});

test('unknown backends and channels stop before importing or launching any browser', async () => {
  for (const [env, code] of [
    [{ ADOBE_BROWSER_BACKEND: 'unknown' }, 'browser_backend_invalid'],
    [{ ADOBE_BROWSER_CHANNEL: 'unknown' }, 'browser_channel_invalid'],
  ]) {
    await assert.rejects(launchPersistentBrowser('/fixture/browser', {}, {
      env, importer: async () => { assert.fail('must not load invalid runtime'); },
    }), error => error.code === code);
  }
});

test('missing or failed CloakBrowser never silently falls back to another backend', async () => {
  const imported = [];
  await assert.rejects(launchPersistentBrowser('/fixture/browser', {}, {
    env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
    importer: async name => { imported.push(name); throw new Error('private implementation details'); },
  }), error => error.code === 'browser_backend_unavailable' && !error.message.includes('private'));
  assert.deepEqual(imported, ['cloakbrowser']);

  const launchError = new Error('simulated browser launch failure');
  let launches = 0;
  await assert.rejects(launchPersistentBrowser('/fixture/browser', {}, {
    env: { ADOBE_BROWSER_BACKEND: 'cloakbrowser' },
    importer: async () => ({ launchPersistentContext: async () => { launches++; throw launchError; } }),
  }), error => error.code === 'browser_launch_failed' && !error.message.includes(launchError.message));
  assert.equal(launches, 1);
});

test('dedicated refresh opts out of tab restoration without changing stored identity or proxy', async () => {
  for (const backend of ['playwright','cloakbrowser']) {
    let captured, directory;
    const context = {};
    const result = await launchPersistentBrowser('/fixture/existing-profile', {restoreLastSession:false}, {
      env:{ADOBE_BROWSER_BACKEND:backend,ADOBE_BROWSER_PROXY:'http://fixture:secret@proxy.test:8080'},
      platform: 'linux',
      hasFontsDir: () => true,
      importer:async()=>backend === 'cloakbrowser'
        ? {launchPersistentContext:async options=>{captured=options;directory=options.userDataDir;return context;}}
        : {chromium:{launchPersistentContext:async(dir,options)=>{captured=options;directory=dir;return context;}}},
    });
    assert.equal(result,context);
    assert.equal(directory,'/fixture/existing-profile');
    if (backend === 'cloakbrowser') {
      assert.equal(captured.locale, 'en-US');
      assert.deepEqual(captured.args, ['--fingerprint-platform=macos']);
      assert.equal(Object.hasOwn(captured, 'viewport'), false);
    } else {
      assert.deepEqual(captured.args, ['--window-size=1440,900']);
      assert.equal(captured.viewport, null);
    }
    assert.equal(captured.proxy.password,'secret');
  }
});

test('startup failures expose fixed categories without raw browser details', () => {
  const fixtures = [
    [{name:'TimeoutError',message:'private-token'},'browser_launch_timeout'],
    [new Error('Timeout 30000ms exceeded. proxy=private-token'),'browser_launch_timeout'],
    [new Error('net::ERR_PROXY_CONNECTION_FAILED private-token'),'browser_launch_proxy_error'],
    [new Error('Failed to create ProcessSingleton private-token'),'browser_launch_profile_unavailable'],
    [new Error('Profile appears to be in use private-token'),'browser_launch_profile_locked'],
    [{name:'CloakBrowserLicenseError',message:'private-token'},'browser_launch_license_denied'],
    [new Error('Target page, context or browser has been closed private-token'),'browser_launch_process_exited'],
    [new Error('something private-token'),'browser_launch_failed'],
    [{code:'private-token'},'browser_launch_failed'],
  ];
  for(const [raw,code] of fixtures){
    const safe = browserLaunchError(raw);
    assert.equal(safe.code,code);
    assert.equal(safe.message.includes('private-token'),false);
    assert.equal(safe.cause,undefined);
  }
});
