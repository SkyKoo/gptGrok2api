// One Node subprocess belongs to exactly one Python queue reservation.
import readline from 'node:readline';
import path from 'node:path';
import { mkdir, chmod, lstat } from 'node:fs/promises';
import { PrivateRunStore, RegistrationError } from './core.mjs';
import { BrowserRegistration } from './browser.mjs';
import { launchPersistentBrowser } from './browser-runtime.mjs';
import { runAutomaticRegistration } from './auto-runner.mjs';
import { refreshSession } from './session-refresh.mjs';
import { registrationDiagnostics } from './registration-diagnostics.mjs';
import { resumeRegistration } from './registration-recovery.mjs';
import { creationOutcome } from './creation-outcome.mjs';
import { StartupProgress } from './startup-progress.mjs';
import { prepareRegistrationCountry } from './exit-country.mjs';
import { validateMediaState, prepareRegisteredMedia } from './registration-media.mjs';
import { acquireProfileCacheLock, cleanClosedProfileCache } from './profile-cache.mjs';
const output = value => process.stdout.write(`${JSON.stringify(value)}\n`);
// Browser libraries may log, but stdout is a credential-bearing RPC pipe only.
console.log = console.info = console.warn = console.error = () => {};
let store, browser, context, init, refreshLease, closed = false, browserClosed = false, lifecycle = {}, cacheCleanup;
function safeCode(error) { return /^[a-z][a-z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'adobe_browser_failed'; }
async function recordLifecycle(field) {
  lifecycle = { ...lifecycle, [field]: new Date().toISOString() };
  // Diagnostics must not prevent cleanup of a partially initialized browser.
  try { if (store) await store.save({lastLifecycle:lifecycle}); } catch { /* Keep the original close outcome. */ }
}
async function closeBrowser() {
  if (browserClosed) return;
  await recordLifecycle('closeStartedAt');
  const ownedContext = Boolean(browser?.context || context);
  if (browser) await browser.close();
  else if (context) await context.close();
  await recordLifecycle('closeCompletedAt');
  browserClosed = true;
  // 启动失败但未取得context不能当作浏览器已关闭，也不会触碰旧profile缓存。
  if (ownedContext) {
    try {
      cacheCleanup = store ? await store.cleanClosedBrowserCache()
        : await cleanClosedProfileCache(path.join(init.profileRoot, init.profile_id), refreshLease.handle);
    } catch {
      // 缓存诊断不覆盖注册结果或成功的关闭；未知锁仍由原关闭逻辑拒绝释放。
      cacheCleanup = { status: 'blocked', code: 'cache_maintenance_failed' };
    }
    if (store) {
      try { await store.save({ lastCacheCleanup: { ...cacheCleanup, at: new Date().toISOString() } }); }
      catch { cacheCleanup = { ...cacheCleanup, diagnostic_code: 'cache_report_not_saved' }; }
    }
  }
}
async function close() {
  if (closed) return;
  await closeBrowser();
  if (store) await store.close();
  if (refreshLease) await refreshLease.release();
  closed = true;
}
async function refresh(request){
  if(init.mode!=='refresh')throw new RegistrationError('refresh_mode_required');
  const account=await refreshSession(context,init,{workerMode:true,code:request.code||''});
  if(account.stage==='awaiting_verification')return account;
  return {stage:'completed',media_session_refreshed:account.media_session_refreshed,account};
}
async function command(request) {
  if (request.action === 'init') {
    if (init) throw new RegistrationError('session_already_initialized');
    init = request;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(request.profile_id || '')) throw new RegistrationError('invalid_run_id');
    if (!['registration','resume','refresh','media'].includes(request.mode)) throw new RegistrationError('worker_mode_invalid');
    if (request.mode==='media' && (request.require_new===true || request.defer_media===true || request.password)) throw new RegistrationError('media_mode_invalid');
    const startupProgress = new StartupProgress({ emit: progress => output({ id: request.id, event: 'startup_progress', progress }) });
    if (request.mode === 'resume' && !/^[a-zA-Z0-9_-]{1,128}$/.test(request.recovery_id || '')) throw new RegistrationError('recovery_id_required');
    process.env.ADOBE_BROWSER_BACKEND = 'cloakbrowser';
    process.env.ADOBE_BROWSER_PROXY = request.proxy || '';
    const root = process.env.CFM_ADOBE_PROFILE_ROOT || '/data/adobe';
    init.profileRoot = root;
    if (request.mode!=='media') {await mkdir(root, {recursive:true, mode:0o700});await chmod(root, 0o700);}
    if (request.mode === 'refresh') {
      // 刷新同样持已有profile锁，但不能调用store.init而改写注册账本。
      refreshLease = await acquireProfileCacheLock(path.join(root, request.profile_id));
      const dir = path.join(root, request.profile_id, 'browser');
      context = await startupProgress.run('starting_browser', () => launchPersistentBrowser(dir, {headless:process.env.TURNSTILE_HEADLESS === '1',restoreLastSession:false}));
    } else {
      store = new PrivateRunStore(root, request.profile_id);
      const state = await store.init({email:request.email,...(request.mode!=='media'?{config:{profile:request.profile}}:{})}, {
        requireExisting:['resume','media'].includes(request.mode), requireNew:request.require_new === true,
      });
      init.profile = state.config.profile;
      if (request.mode === 'media') {
        validateMediaState(state,{email:request.email,legacyMedia:request.legacy_media===true});
        if (!state.result?.account) {
          const dir=path.join(store.runDir,'browser');
          let profile;
          try {profile=await lstat(dir);} catch(error) {throw new RegistrationError(error.code==='ENOENT'?'browser_profile_missing':'browser_profile_unavailable');}
          if (!profile.isDirectory() || profile.isSymbolicLink() || typeof process.getuid==='function'&&profile.uid!==process.getuid()) throw new RegistrationError('browser_profile_unavailable');
          await chmod(dir,0o700);
          context=await startupProgress.run('starting_browser',()=>launchPersistentBrowser(dir,{headless:process.env.TURNSTILE_HEADLESS==='1',restoreLastSession:false}));
        }
        return {stage:'ready'};
      }
      browser = new BrowserRegistration(store, {headless:process.env.TURNSTILE_HEADLESS === '1', startupProgress});
      browser.workerMode = true;
      browser.deferMedia = request.defer_media === true;
      // A saved verified export is already sufficient for compensation. Do not
      // acquire fresh credentials or navigate a completed registration again.
      const pendingMedia=request.mode==='resume'&&browser.deferMedia&&
        (state.stage==='media_pending'||Object.hasOwn(state,'mediaCheckpoint'))&&!state.result?.account;
      if(pendingMedia)validateMediaState(state,{email:request.email});
      if (!(request.mode === 'resume' && state.result?.account) && !pendingMedia) await browser.open({
        resumeOnly:request.mode === 'resume' && state.submission.started,
        requireExistingProfile:request.mode === 'resume',
      });
    }
    return {stage:'ready'};
  }
  if (request.action === 'close') { await close(); return {stage:'closed', ...(cacheCleanup ? {cache_cleanup:cacheCleanup} : {})}; }
  if (!init) throw new RegistrationError('session_not_initialized');
  if (browserClosed) throw new RegistrationError('registration_attempt_ended');
  if (request.action === 'refresh') return refresh(request);
  if (request.action === 'media') {
    if (init.mode!=='media'||!store) throw new RegistrationError('media_mode_required');
    const result=await prepareRegisteredMedia(context,store,{email:init.email,legacyMedia:init.legacy_media===true});
    const state=await store.load();
    return {...result,submission_started:state.submission.started,...creationOutcome(state)};
  }
  if (request.action === 'prepare') {
    if (!store || !browser || !['registration','resume'].includes(init.mode)) throw new RegistrationError('registration_mode_required');
    const country = await prepareRegistrationCountry(store, { mode:init.mode, requireNew:init.require_new === true, proxy:init.proxy });
    init.profile = (await store.load()).config.profile;
    return {stage:'prepared', registration_country:country};
  }
  if (!browser || !['run','verify','resume'].includes(request.action)) throw new RegistrationError('command_invalid');
  if (request.action === 'resume' && init.mode !== 'resume') throw new RegistrationError('recovery_mode_required');
  const before = await store.load();
  const unresolved = before.submission.started && creationOutcome(before).creation_outcome !== 'accepted';
  const result = unresolved ? {stage:'needs_manual',code:'creation_result_unknown'} : init.mode === 'resume' ? await resumeRegistration(browser, store, {recoveryId:init.recovery_id,code:request.code}) : await runAutomaticRegistration(browser, store, {
    approveCreate:true, resumeBeforeSubmission:true, readInput:async () => ({profile:init.profile, ...(request.code ? {code:request.code} : {})}),
  });
  let state = await store.load();
  const diagnostics = registrationDiagnostics(result, state, {now:Date.now});
  // The browser closes when this attempt ends. Keep its fixed, credential-free
  // observation so a later investigation does not have to repeat signup.
  lifecycle = {diagnosticsCapturedAt:diagnostics.captured_at, responsePreparedAt:new Date().toISOString()};
  await store.save({lastObservation:diagnostics,lastLifecycle:lifecycle,
    ...(browser?.browserLaunch ? {lastBrowserLaunch:browser.browserLaunch} : {})});
  // A failed browser can still issue requests after its last status snapshot.
  // Seal creation evidence only after confirmed closure, before Go may retry.
  if (creationOutcome(state).creation_outcome !== 'accepted' && result.stage !== 'completed') {
    await closeBrowser();
    state = await store.load();
  }
  const creation = creationOutcome(state);
  return {stage:result.stage, code:result.code || '', submission_started:state.submission.started, diagnostics,
    ...creation,
    ...(init.mode === 'resume' ? {recovery_mode:result.recovery_mode || 'resume_session'} : {}),
    ...(result.verification_requested_at ? {verification_requested_at:result.verification_requested_at} : {}),
    ...(result.stage === 'completed' ? {account:{...state.result.account, profile_id:init.profile_id, password:state.config.password}} : {}),
  };
}
for await (const line of readline.createInterface({input:process.stdin, crlfDelay:Infinity})) {
  let request;
  try {
    if (line.length > 65536) throw new RegistrationError('command_too_large');
    request = JSON.parse(line);
    const result = await command(request);
    output({id:request.id, ok:true, result});
    if (closed) break;
  } catch (error) {
    let state;
    try { state = await store?.load(); } catch { /* Missing state is unknown, never proof of no submission. */ }
    let creation = creationOutcome(state);
    if (creation.creation_outcome === 'rejected' && (!browserClosed || error?.code === 'creation_evidence_write_failed')) creation = {creation_outcome:'unknown'};
    output({id:request?.id, ok:false, code:safeCode(error),
      ...(state ? {submission_started:state.submission.started} : {}),
      ...(init?.mode !== 'refresh' ? creation : {}),
      ...(error?.diagnostics ? {diagnostics:error.diagnostics} : request?.action === 'init' && state?.startupFailure
        ? {diagnostics:registrationDiagnostics({code:safeCode(error),failureDiagnostics:state.startupFailure},state)} : {})});
  }
}
await close();
