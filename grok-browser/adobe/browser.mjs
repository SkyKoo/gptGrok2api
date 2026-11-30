import { launchPersistentBrowser } from './browser-runtime.mjs';
import { ensureMediaSession, isCompleteMediaSession, verifyMediaSession } from './media-session.mjs';
import { waitForIdentity } from './session-refresh.mjs';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isTrustedAdobeURL, RegistrationError } from './core.mjs';
import { NetworkDiagnostics, verificationDiagnosis, hasCaptchaRequirement } from './network-diagnostics.mjs';
import { CreationTracker } from './creation-outcome.mjs';
import { StartupProgress, startupExceptionType } from './startup-progress.mjs';
import { verificationObservation } from './verification-observation.mjs';
import { REGISTRATION_TIMEOUTS as TIMEOUT } from './registration-timeouts.mjs';
import { KOREA_REQUIRED_GROUP, KOREA_REQUIRED_CONSENTS, regionalConsentPlan, regionalConsentPreflight } from './regional-consent.mjs';
import { waitForProfileOption } from './profile-options.mjs';
import { registrationButtonAction, registrationLinkAction, isRegistrationButton,
  locateRegistrationButton, locateCreateAccountLink, isSignupPasswordForm } from './form-actions.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function canObserveNavigation(error, page) {
  if (page?.isClosed?.()) return false;
  let url;
  try { url = page?.url?.(); } catch { return false; }
  // 仅允许 Adobe 页面与短暂空白文档；导航错误不能掩盖真实的外域跳转。
  if (url !== 'about:blank' && !isTrustedAdobeURL(url)) return false;
  return startupExceptionType(error) === 'navigation' ||
    error?.code === 'untrusted_page' && url === 'about:blank';
}

/** Adobe 用按钮覆盖原生 select；操作关联的可见列表，再回读实际表单值。 */
export async function selectProfileOption(frame, field, option) {
  if (await field.inputValue() === option.value) return;
  const buttonId = await field.evaluate(element => {
    let parent = element.parentElement;
    for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
      const buttons = parent.querySelectorAll('button[aria-haspopup="listbox"]');
      if (buttons.length === 1 && parent.querySelectorAll('select').length === 1) return buttons[0].id;
    }
    return null;
  });
  if (buttonId === null) {
    await field.selectOption({value:option.value});
  } else {
    if (!buttonId) throw new RegistrationError('profile_dropdown_unrecognized');
    const button = frame.locator(`[id=${JSON.stringify(buttonId)}]`);
    if (await button.count() !== 1) throw new RegistrationError('profile_dropdown_unrecognized');
    if (await button.getAttribute('aria-expanded') !== 'true') await button.click({ timeout: TIMEOUT.actionable });
    const listId = await button.getAttribute('aria-controls');
    if (!listId) throw new RegistrationError('profile_dropdown_unrecognized');
    const list = frame.getByRole('listbox').and(frame.locator(`[id=${JSON.stringify(listId)}]`));
    await list.waitFor({ state: 'visible', timeout: TIMEOUT.actionable });
    const choice = list.getByRole('option', { name: option.label, exact: true });
    if (await choice.count() === 0) {
      // 国家列表按可视区域渲染；只滚动关联列表，不改写 select 或触发提交。
      const metrics = await list.evaluate(element => ({ height: element.clientHeight, total: element.scrollHeight }));
      if (metrics.height <= 0 || metrics.total <= metrics.height) throw new RegistrationError('profile_option_not_rendered');
      const increment = Math.max(1, Math.floor(metrics.height * 0.75));
      const end = Math.max(0, metrics.total - metrics.height);
      const positions = Array.from({ length: Math.min(80, Math.ceil(end / increment) + 1) }, (_, index) => Math.min(index * increment, end));
      for (const top of positions) {
        await list.evaluate((element, offset) => { element.scrollTop = offset; }, top);
        try { await choice.waitFor({ state: 'visible', timeout: 200 }); break; }
        catch (error) { if (error.name !== 'TimeoutError') throw error; }
      }
    }
    await choice.click({ timeout: TIMEOUT.actionable });
  }
  const deadline = Date.now() + 3000;
  while (await field.inputValue() !== option.value) {
    if (Date.now() >= deadline) throw new RegistrationError('profile_selection_not_applied');
    await wait(50);
  }
}

/** 国家切换可能重建资料控件；稳定窗只等待结构，不代替提交前的必填检查。 */
async function waitForProfileControls(readForm, {
  timeoutMs = TIMEOUT.form, pollIntervalMs = 100, now = Date.now, pause = wait,
} = {}) {
  const deadline = now() + timeoutMs;
  const coreFields = [/country|region|国家|地区/i, /first.?name|名字|名$/i,
    /last.?name|姓氏|^姓$/i, /month|月份|^月$/i, /year|年份|^年$/i];
  let previous;
  let stableSince;
  while (true) {
    const form = await readForm();
    const code = formBlockingCode(form);
    // 新地区可能立即把尚待填写的资料标红；先填已知字段，最终统一校验。
    if (code && code !== 'form_rejected') return { form, code };
    // 国家控件可先于姓名和生日重新出现；缺项或禁用期间不能开始稳定计时。
    const profileVisible = classifyForm(form) === 'awaiting_profile' && coreFields.every(pattern =>
      form.fields.some(field => field.disabled !== true && pattern.test(`${field.name} ${field.id} ${field.label}`)));
    const shape = profileVisible ? JSON.stringify(form.fields.map(field => [
      field.tag, field.type, field.name, field.id, field.label, field.required, field.disabled,
    ])) : null;
    if (shape !== null && shape === previous) {
      if (now() - stableSince >= 250) return { form, code: null };
    } else {
      previous = shape;
      stableSince = now();
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw new RegistrationError('profile_controls_not_ready');
    await pause(Math.min(pollIntervalMs, remaining));
  }
}

function profileFieldMissing(field, fields) {
  if (field.disabled === true || field.required !== true) return false;
  if (field.type === 'checkbox') return field.checked !== true;
  // 同组另一项被选中时，required radio 自身未勾选仍可合法。
  if (field.type === 'radio') return field.validity?.valueMissing === true ||
    !(field.name ? fields.some(other => other.type === 'radio' && other.name === field.name && other.checked === true) : field.checked === true);
  return field.validity?.valueMissing === true || field.filled === false;
}

function profileFormPreflight(form, { country, deferRegionalConsents = false } = {}) {
  form = regionalConsentPreflight(form, country, deferRegionalConsents);
  return { ...form, fields: form.fields.map(field => {
    const nativeInvalid = field.disabled !== true && ['valueMissing','typeMismatch','patternMismatch',
      'rangeUnderflow','rangeOverflow','tooShort','tooLong','badInput','stepMismatch']
      .some(key => field.validity?.[key] === true);
    return profileFieldMissing(field, form.fields) || nativeInvalid ? { ...field, invalid: true } : field;
  }) };
}

export function classifyForm(form) {
  const text = `${form.headings.join(' ')} ${form.notices.join(' ')}`;
  if (form.humanVerification?.required === true) return 'needs_manual';
  if (/captcha|verify you are human|prove you.re human|人机验证|证明您是|验证您是人/i.test(text)) return 'needs_manual';
  if (/not available in your (country|region)|不适用于您所在|所在地区.*不可用/i.test(text)) return 'needs_manual';
  if (form.fields.some(f => /one-time-code/i.test(f.autocomplete) || /verification.code|验证码/i.test(f.label))) return 'awaiting_verification';
  if (/verify your email|check your (email|inbox)|verification code|验证您的电子邮件|查看您的电子邮件|验证码/i.test(text)) return 'awaiting_verification';
  if (form.fields.some(f => /first.?name|last.?name|birth|country|region|名字|姓氏|出生|国家|地区|月份|年份/i.test(`${f.name} ${f.id} ${f.label}`))) return 'awaiting_profile';
  if (form.fields.some(f => f.type === 'password')) return 'awaiting_password';
  if (form.fields.some(f => f.type === 'email' || /email|电子邮件|邮箱/i.test(`${f.name} ${f.label}`))) return 'awaiting_email';
  if (form.buttons.some(b => isRegistrationButton(b, 'create'))) return 'awaiting_approval';
  return 'needs_manual';
}

/** 仅依据可见挑战和表单错误，不用整页导航文案推断注册结果。 */
export function formBlockingCode(form) {
  const text = `${form.headings.join(' ')} ${form.notices.join(' ')}`;
  if (form.humanVerification?.required === true || /captcha|verify you are human|prove you.re human|人机验证|证明您是|验证您是人/i.test(text)) return 'human_verification_required';
  if (/not available in your (country|region)|不适用于您所在|所在地区.*不可用/i.test(text)) return 'region_unavailable';
  const errors = form.notices.join(' ');
  if (/too many|rate.?limit|try again later|请求过于频繁|稍后再试/i.test(errors)) return 'upstream_rate_limited';
  if (/email.{0,60}(already in use|already registered)|account.{0,40}already exists|邮箱.{0,20}(已注册|已使用)|帐户已存在|账户已存在/i.test(errors)) return 'account_already_exists';
  // Explicit account/password errors may be notices without aria-invalid.
  if (formFailureDiagnostics(form).form_error) return 'form_rejected';
  if (form.fields.some(field => field.invalid) || /\b(invalid|incorrect|error|failed|unable|cannot)\b|无效|不正确|错误|失败|无法|不能/i.test(errors)) return 'form_rejected';
  return null;
}

/** Only visible error notices and invalid controls classify a rejection; never headings/navigation text. */
export function formFailureDiagnostics(form) {
  const fields = Array.isArray(form?.fields) ? form.fields.slice(0, 100) : [];
  const invalid = new Set();
  const reasons = new Map();
  for (const field of fields) {
    if (!field || field.invalid !== true) continue;
    const identity = `${field.name || ''} ${field.id || ''} ${field.label || ''} ${field.autocomplete || ''}`;
    let category = 'other';
    if (/one-time-code|verification.?code|验证码/i.test(identity)) category = 'verification_code';
    else if (field.type === 'password') category = 'password';
    else if (field.type === 'email' || /email|username|电子邮件|邮箱/i.test(identity)) category = 'email';
    else if (field.type === 'tel' || /phone|mobile|telephone|手机号|电话号码/i.test(identity)) category = 'phone';
    else if (field.type === 'checkbox' && (Object.hasOwn(KOREA_REQUIRED_CONSENTS, field.regionalConsent || '') || /terms|conditions|agree|consent|privacy|条款|同意|隐私/i.test(identity))) category = 'terms';
    else if (/first.?name|given.?name|名字|(?:^|\s)名(?:\s|$)/i.test(identity)) category = 'first_name';
    else if (/last.?name|family.?name|姓氏|(?:^|\s)姓(?:\s|$)/i.test(identity)) category = 'last_name';
    // Native controls may be called only day/month/year or bday-*, without "birth".
    // Month/year precede day so a label like "Birthday month" stays unambiguous.
    else if (/month|月份|(?:^|\s)月(?:\s|$)/i.test(identity)) category = 'birth_month';
    else if (/year|年份|(?:^|\s)年(?:\s|$)/i.test(identity)) category = 'birth_year';
    else if (/birth.?day|(?:^|[\s_-])day(?:[\s_-]|$)|日期|(?:^|\s)日(?:\s|$)/i.test(identity)) category = 'birth_day';
    else if (/country|region|国家|地区/i.test(identity)) category = 'country';
    else if (/birth|出生/i.test(identity)) category = 'profile';
    invalid.add(category);
    const validity = field.validity || {};
    let reason;
    if (field.type === 'checkbox' && field.checked === false && field.required === true) reason = 'unchecked';
    else if (validity.valueMissing === true || (field.required === true && field.filled === false)) reason = 'required';
    else if (validity.rangeUnderflow === true || validity.rangeOverflow === true || validity.stepMismatch === true) reason = 'range';
    else if (['typeMismatch','patternMismatch','tooShort','tooLong','badInput'].some(key => validity[key] === true)) reason = 'format';
    if (reason && !reasons.has(category)) reasons.set(category, reason);
  }
  const errors = (Array.isArray(form?.notices) ? form.notices : [])
    .slice(0, 20).filter(value => typeof value === 'string').map(value => value.slice(0, 300)).join(' ');
  let classification;
  if (/\b(?:account|adobe id) (?:does not|doesn't|doesn’t) exist\b|\bno account (?:was )?(?:found|exists)\b|\b(?:could not|couldn't|couldn’t|cannot|can't|can’t) find (?:an? |your )?account\b|(?:找不到|未找到|不存在).{0,8}(?:帐户|账户|账号)|(?:帐户|账户|账号).{0,8}不存在/i.test(errors)) classification = 'account_not_found';
  else if (/\b(?:invalid|incorrect|wrong) (?:verification |security )?code\b|\b(?:verification|security) code (?:is )?(?:invalid|incorrect|wrong)\b|验证码.{0,8}(?:无效|不正确|错误)/i.test(errors)) classification = 'invalid_verification_code';
  else if (/\b(?:invalid|incorrect|wrong) password\b|\bpassword (?:is )?(?:invalid|incorrect|wrong)\b|密码.{0,8}(?:无效|不正确|错误)/i.test(errors)) classification = 'invalid_password';
  else if (/\b(?:invalid|incorrect) e-?mail(?: address)?\b|\be-?mail(?: address)? (?:is )?(?:invalid|incorrect)\b|\b(?:enter|provide) (?:a )?valid e-?mail(?: address)?\b|(?:邮箱|电子邮件).{0,8}(?:无效|不正确|错误)/i.test(errors)) classification = 'invalid_email';
  else if (invalid.size) classification = 'invalid_field';
  else if (/\b(invalid|incorrect|error|failed|unable|cannot)\b|无效|不正确|错误|失败|无法|不能/i.test(errors)) classification = 'generic_notice';
  return { ...(classification ? { form_error: classification } : {}),
    ...(invalid.size ? { invalid_fields: [...invalid] } : {}),
    ...(reasons.size ? { invalid_field_reasons: [...reasons].map(([field, reason]) => ({field, reason})) } : {}) };
}

/** 等待后置条件；只读取状态，超时或导航不确定时绝不重放提交。 */
export async function waitForFormStage(readForm, {
  fromStage,
  accept = stage => stage !== 'needs_manual' && stage !== fromStage,
  timeoutMs = TIMEOUT.stage,
  pollIntervalMs = 250,
  verificationGraceMs = 15_000,
  now = Date.now,
  pause = wait,
  onVerificationWait = () => {},
} = {}) {
  const deadline = now() + timeoutMs;
  const observation = verificationObservation(now, onVerificationWait);
  let verificationDeadline;
  while (true) {
    try {
      const form = await readForm();
      const code = formBlockingCode(form);
      // A verification frame or instruction can briefly appear while Adobe
      // advances its own checks. Observe the same bounded window for both,
      // without touching challenge controls or replaying the submit.
      const transientVerification = code === 'human_verification_required' &&
        ['visible_challenge_frame', 'upstream_captcha_response', 'visible_instruction'].includes(form.humanVerification?.source);
      if (code && !transientVerification) {
        observation.finish('observation_error');
        return { form, stage: 'needs_manual', code };
      }
      if (transientVerification) {
        observation.begin();
        verificationDeadline ??= Math.min(deadline, now() + verificationGraceMs);
        if (now() >= verificationDeadline) {
          observation.finish('still_required');
          return { form, stage: 'needs_manual', code };
        }
      }
      const stage = classifyForm(form);
      if (!transientVerification && await accept(stage, form)) {
        observation.finish('resolved');
        return { form, stage, code: null };
      }
    } catch (error) {
      // 导航期间的 DOM 替换可以继续观察，关闭页面及未知错误必须交回调用方。
      if (!/Execution context was destroyed|Frame was detached|Cannot find context with specified id/i.test(String(error.message))) {
        observation.finish('observation_error');
        throw error;
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      observation.finish('observation_error');
      throw new RegistrationError('stage_transition_timeout');
    }
    await pause(Math.min(pollIntervalMs, remaining));
  }
}

/** 沿用 CFM 的单次会话与提交前落盘规则；仅操作 Adobe 官方页面。 */
export class BrowserRegistration {
  constructor(store, { headless = false, onEvent = () => {}, startupProgress = new StartupProgress() } = {}, { launchBrowser = launchPersistentBrowser } = {}) {
    this.store = store;
    this.headless = headless;
    this.onEvent = onEvent;
    this.startupProgress = startupProgress;
    this.launchBrowser = launchBrowser;
    this.context = null;
    this.page = null;
    this.network = [];
    this.otpProgressPages = new WeakMap();
  }

  async waitForStage(options = {}) {
    return waitForFormStage(() => this.form(), { ...this.stageWaitOptions, ...options,
      onVerificationWait: observation => { this.verificationWait = observation; } });
  }

  async open({ resumeOnly = false, requireExistingProfile = false } = {}) {
    const state = await this.store.load();
    if (resumeOnly) this.focusPageOnly = true;
    const profileDir = path.join(this.store.runDir, 'browser');
    if (!requireExistingProfile) {
      try { await mkdir(profileDir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw new RegistrationError('browser_profile_unavailable'); }
    }
    let profile;
    try { profile = await lstat(profileDir); }
    catch (error) { throw new RegistrationError(error.code === 'ENOENT' ? 'browser_profile_missing' : 'browser_profile_unavailable'); }
    if (!profile.isDirectory() || profile.isSymbolicLink()) throw new RegistrationError('browser_profile_unavailable');
    await chmod(profileDir, 0o700);
    const launch = this.launchBrowser === launchPersistentBrowser
      ? () => this.launchBrowser(profileDir, { headless: this.headless }, {
        onLaunchDiagnostic: info => { this.browserLaunch = info; },
      })
      : () => this.launchBrowser(profileDir, { headless: this.headless });
    this.context = await this.startupProgress.run('starting_browser', launch);
    this.creationTracker = new CreationTracker(this.store, this.context);
    this.networkDiagnostics ??= new NetworkDiagnostics();
    this.networkDiagnostics.attach(this.context);
    this.page = this.context.pages()[0] || await this.context.newPage();
    if (resumeOnly || state.emailSubmitted || state.passwordSubmitted || state.submission.started) {
      const restored = this.context.pages().filter(p => isTrustedAdobeURL(p.url()));
      if (restored.length) {
        this.page = restored.at(-1);
        return this.observeRestoredPage(state);
      }
    }
    try {
      await this.startupProgress.run('adobe_loading_account_page', () => this.page.goto('https://account.adobe.com/', { waitUntil: 'domcontentloaded', timeout: TIMEOUT.navigation }));
    } catch (error) {
      try { await this.store.save({ startupFailure: this.startupProgress.failureDetails(error),
        ...(this.browserLaunch ? { lastBrowserLaunch: this.browserLaunch } : {}) }); }
      catch { /* Preserve the navigation failure if diagnostic persistence fails. */ }
      throw error;
    }
    if (resumeOnly || state.submission.started) return this.observeRestoredPage(state);
    const createLink = locateCreateAccountLink(this.page);
    try {
      try { await this.startupProgress.run('adobe_waiting_create_entry', () => createLink.waitFor({state:'visible',timeout:TIMEOUT.form})); }
      catch (error) {
        const blockedFont = new URL(this.page.url()).hostname === 'auth.services.adobe.com' && await this.page.evaluate(() =>
          document.readyState === 'loading' && !!document.querySelector('link[rel="stylesheet"][href="https://use.typekit.net/znu8cfp.css"]') &&
          !performance.getEntriesByName('https://use.typekit.net/znu8cfp.css').length,
        );
        if (!blockedFont) throw error;
        await this.page.route('https://use.typekit.net/znu8cfp.css', route=>route.abort('failed'));
        await this.startupProgress.run('adobe_reloading_account_page', () => this.page.reload({waitUntil:'domcontentloaded',timeout:TIMEOUT.reload}));
        await this.startupProgress.run('adobe_waiting_create_entry', () => createLink.waitFor({state:'visible',timeout:TIMEOUT.form}));
        this.onEvent({code:'optional_font_load_skipped'});
      }
      await this.startupProgress.run('adobe_opening_registration', async () => {
        if (await createLink.count() !== 1) throw new RegistrationError('create_entry_not_ready');
        await createLink.click({timeout:TIMEOUT.click});
      });
      await this.startupProgress.run('adobe_waiting_registration_form', () => this.page.locator('input[autocomplete="new-password"]').waitFor({state:'visible',timeout:TIMEOUT.form}));
      const outcome = await this.startupProgress.run('adobe_checking_registration_form', () => this.waitForStage());
      await this.store.setStage(outcome.code ? 'needs_manual' : 'form_ready', outcome.code);
    } catch (error) {
      await this.store.save({ stage: 'needs_manual', code: 'login_ui_not_ready',
        startupFailure: this.startupProgress.failureDetails(error),
        ...(this.browserLaunch ? { lastBrowserLaunch: this.browserLaunch } : {}) });
    }
    return this.status();
  }

  /** 恢复标签仍可能导航；只重新读取，不刷新页面或重放任何注册动作。 */
  async observeRestoredPage(state) {
    const { timeoutMs = TIMEOUT.restoration, pollIntervalMs = 250, now = Date.now, pause = wait } = this.restorationWaitOptions || {};
    try {
      return await this.startupProgress.run('adobe_restoring_registration_page', async () => {
        const deadline = now() + timeoutMs;
        while (true) {
          const remaining = deadline - now();
          if (remaining <= 0) throw new RegistrationError('recovery_page_observation_timeout');
          let timer;
          try {
            const result = await Promise.race([
              this.status({ observeNavigation: false }),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new RegistrationError('recovery_page_observation_timeout')), remaining); }),
            ]);
            // 状态读取完成时也核对当前目的页，不能把跳出 Adobe 当作恢复成功。
            if (!isTrustedAdobeURL(this.page.url())) throw new RegistrationError('untrusted_page');
            return result;
          } catch (error) {
            const url = this.page.url();
            const pendingDocument = error?.code === 'untrusted_page' &&
              (url === 'about:blank' || isTrustedAdobeURL(url));
            if (!canObserveNavigation(error, this.page) && !pendingDocument) throw error;
          } finally { clearTimeout(timer); }
          const remainingAfterRead = deadline - now();
          if (remainingAfterRead <= 0) throw new RegistrationError('recovery_page_observation_timeout');
          await pause(Math.min(pollIntervalMs, remainingAfterRead));
        }
      });
    } catch (error) {
      const details = { ...this.startupProgress.failureDetails(error),
        failure_phase: state.submission.started ? 'submission_started' : 'before_submission' };
      const code = error?.code === 'recovery_page_observation_timeout' ? error.code
        : details.exception_type === 'page_closed' ? 'recovery_page_closed'
        : error?.code === 'untrusted_page' ? 'recovery_page_untrusted' : 'recovery_page_observation_failed';
      try { await this.store.save({ startupFailure: details }); }
      catch { /* Retain the original fixed failure when diagnostics cannot be saved. */ }
      throw new RegistrationError(code);
    }
  }

  async authFrame() {
    // 显式打开 Firefly 后固定当前页；热更新前的实例缺省保持原跨页查找行为。
    const candidates = this.focusPageOnly === true ? [this.page] : [...this.context.pages()].reverse();
    for (const candidate of candidates) {
      if (!isTrustedAdobeURL(candidate.url())) continue;
      if (new URL(candidate.url()).hostname === 'auth.services.adobe.com') {
        this.page = candidate;
        return candidate.mainFrame();
      }
      for (const frame of [...candidate.frames()].reverse()) {
        if (!isTrustedAdobeURL(frame.url())) continue;
        if (await frame.locator('input:visible,select:visible').count()) {
          this.page = candidate;
          return frame;
        }
      }
    }
    if (!isTrustedAdobeURL(this.page.url())) throw new RegistrationError('untrusted_page');
    return this.page.mainFrame();
  }

  async form() {
    const frame = await this.authFrame();
    let humanVerification = await this.detectHumanVerification();
    const verificationEvidence = this.activeNetwork;
    // Adobe 登录页自身也使用 Shadow DOM；由 Playwright 穿透，不能在 body 上 querySelector。
    const [fields, headings, notices, rawButtons, agreements, fieldErrors, regionalGroupCount, rawLinks] = await Promise.all([
      frame.locator('input:visible,select:visible').evaluateAll(elements => elements.map(e => {
        const group = e.closest('[data-id="MarketingConsent-SouthKorea-Required"]');
        const marker = e.closest('[data-id="SouthKorea-StorageConsent"],[data-id="SouthKorea-ServiceProviderConsent"]');
        const regionalConsent = group && marker && group.contains(marker)
          ? ({'SouthKorea-StorageConsent':'kr_storage','SouthKorea-ServiceProviderConsent':'kr_transfer'})[marker.getAttribute('data-id')] : undefined;
        return {
        tag: e.tagName.toLowerCase(), type: e.type || '', id: e.id, name: e.name || '',
        label: (e.getAttribute('aria-label') || [...(e.labels || [])].map(l => {const copy=l.cloneNode(true);copy.querySelectorAll('select,input,option').forEach(n=>n.remove());return copy.textContent.trim();}).join(' ') || e.placeholder || '').slice(0,200),
        autocomplete: e.autocomplete || '',
        filled: ['checkbox','radio'].includes(e.type) ? !!e.checked : !!e.value,
        required: e.required === true || e.getAttribute('aria-required') === 'true', disabled: e.disabled === true,
        ...(['checkbox','radio'].includes(e.type) ? {checked:!!e.checked} : {}),
        ...(regionalConsent ? {regionalConsent} : {}),
        invalid: e.getAttribute('aria-invalid') === 'true',
        validity: Object.fromEntries(['valueMissing','typeMismatch','patternMismatch','rangeUnderflow','rangeOverflow',
          'tooShort','tooLong','badInput','stepMismatch'].map(key => [key,e.validity?.[key] === true])),
        ...(e.tagName === 'SELECT' && e.name === 'month' ? {options:[...e.options].map(o=>({value:o.value,label:o.label}))}:{}),
      }; })),
      frame.locator('h1:visible,h2:visible,h3:visible').evaluateAll(elements => elements.map(e => e.textContent.trim().slice(0,200))),
      frame.locator('[role="alert"]:visible,.error:visible,.alert:visible').evaluateAll(elements => elements.map(e => e.textContent.trim().slice(0,300))),
      frame.locator('button:visible,input[type="submit"]:visible').evaluateAll(elements => elements.map(e => ({text:(e.textContent || e.value || e.getAttribute('aria-label') || '').trim().slice(0,200),disabled:!!e.disabled,
        dataId:e.getAttribute('data-id'),clickEvent:e.getAttribute('data-click-event')}))),
      frame.locator('p:visible,span:visible,small:visible').evaluateAll(elements => elements.map(e => e.textContent.trim()).filter(t => /by (continuing|clicking).{0,80}(agree|accept)|继续即.{0,30}同意/is.test(t)).map(t => t.slice(0,300)).slice(0,5)),
      // 错误可能仅由输入框的 ARIA 属性关联，位于 Shadow DOM 中且没有 .error 类。
      frame.locator('input[aria-invalid="true"]:visible,select[aria-invalid="true"]:visible').evaluateAll(elements => elements.flatMap(element => {
        const ids = `${element.getAttribute('aria-describedby') || ''} ${element.getAttribute('aria-errormessage') || ''}`.trim().split(/\s+/);
        const root = element.getRootNode();
        return ids.filter(Boolean).map(id => root.getElementById?.(id) || element.ownerDocument.getElementById(id))
          .filter(node => node && node.getClientRects().length)
          .map(node => node.textContent.trim().slice(0,300)).filter(Boolean);
      })),
      frame.locator('[data-id="MarketingConsent-SouthKorea-Required"]:visible').evaluateAll(elements => elements.length),
      frame.locator('[data-id="EmailPage-CreateAccountLink"]:visible').evaluateAll(elements => elements.map(e => ({dataId:e.getAttribute('data-id')}))),
    ]);
    const buttons = rawButtons.map(({dataId,clickEvent,...button}) => {
      const action = registrationButtonAction({dataId,clickEvent});
      return {...button,...(action ? {action} : {})};
    });
    const links = rawLinks.map(link => ({action:registrationLinkAction(link)})).filter(link => link.action);
    notices.push(...fieldErrors.filter(message => !notices.includes(message)));
    // A new visible OTP field proves progress beyond the old account endpoint's
    // captcha response. Preserve the network history, but do not let that stale
    // response hide the current form. A visible challenge still takes priority.
    const hasOTP = fields.some(field => field.type !== 'hidden' && /one-time-code/i.test(field.autocomplete));
    let upstreamCaptchaSuperseded = false;
    const visibleChallenge = ['visible_challenge_frame', 'visible_instruction'].includes(humanVerification.source);
    const documentVersion = this.networkDiagnostics?.documentVersion(this.page) || 0;
    if (hasOTP && !visibleChallenge && this.otpProgressPages.get(this.page) !== documentVersion) {
      await this.creationTracker?.accepted();
      this.otpProgressPages.set(this.page, documentVersion);
      const superseded = this.networkDiagnostics?.supersedeProgressEvidence(this.page, verificationEvidence, { includeAborted: true }) > 0;
      if (humanVerification.source === 'upstream_captcha_response') {
        upstreamCaptchaSuperseded = superseded;
        if (upstreamCaptchaSuperseded) humanVerification = {required:false};
      }
    }
    // 仅添加固定提示，不读取或输出挑战题目、令牌及解答。
    if (humanVerification.required) notices.unshift('人机验证需要手动完成');
    const result = {fields,headings,notices,buttons,agreements,humanVerification,upstreamCaptchaSuperseded,
      ...(links.length ? {links} : {}),
      ...(Number.isInteger(regionalGroupCount) && regionalGroupCount > 0 ? {regionalConsentGroupCount:regionalGroupCount} : {})};
    const url = new URL(frame.url());
    const state = await this.store.load();
    // 页面错误偶尔包含邮箱；输出只保留表单结构和经脱敏的提示。
    let serialized = JSON.stringify(result).replaceAll(state.email, '[email]');
    if (state.config.password) serialized = serialized.replaceAll(state.config.password, '[password]');
    return { ...JSON.parse(serialized), host: url.hostname, path: url.pathname };
  }

  async detectHumanVerification() {
    await this.networkStatus();
    const captchaRequired = hasCaptchaRequirement(this.activeNetwork ?? this.network);
    let visibleChallengeFrame = false;
    const instructions = [
      ['start_puzzle', /start puzzle|开始拼图/i],
      ['complete_puzzle', /完成拼图/i],
      ['prove_human', /verify you are human|prove you(?:'|’)re human|人机验证|验证您是人/i],
      ['not_robot', /not a robot/i],
      ['identity_instruction', /证明您是/i],
    ];
    const provider = /(?:^|\.)(?:arkoselabs\.com|funcaptcha\.com|hcaptcha\.com|recaptcha\.net)$|^challenges\.cloudflare\.com$/i;
    // 仅检查当前表单所属页面，避免旧注册标签页残留的验证框遮盖新页面状态。
    for (const page of this.page ? [this.page] : []) {
      if (!isTrustedAdobeURL(page.url())) continue;
      // page.frames() 包含所有层级；逐层核对宿主 iframe，排除隐藏的预加载验证框。
      for (const frame of page.frames()) {
        try {
          let visible = true;
          for (let nested = frame; nested.parentFrame(); nested = nested.parentFrame()) {
            const element = await nested.frameElement();
            try {
              const box = await element.boundingBox();
              if (!await element.isVisible() || !box || box.width < 120 || box.height < 60) visible = false;
            } finally { await element.dispose(); }
            if (!visible) break;
          }
          if (!visible) continue;
          const url = new URL(frame.url());
          const knownProvider = url.hostname === 'arks-client.adobe.com' || provider.test(url.hostname) ||
            (/(?:^|\.)google\.com$/i.test(url.hostname) && /^\/recaptcha\//.test(url.pathname));
          if (frame.parentFrame() && knownProvider) {
            visibleChallengeFrame = true;
          }
          // 只查询固定人工验证文案是否可见，不读取页面正文或挑战交互控件的值。
          for (const [kind, instruction] of instructions) {
            const matches = await frame.getByText(instruction).all();
            for (const match of matches.slice(0, 10)) {
              if (!await match.isVisible()) continue;
              let puzzleEntry;
              try {
                const buttons = await frame.getByRole('button', {name:/^(Start puzzle|开始拼图)$/i}).all();
                puzzleEntry = false;
                for (const button of buttons.slice(0,10)) if (await button.isVisible()) { puzzleEntry = true; break; }
              } catch { /* Unknown is distinct from an observed missing control. */ }
              return { required: true, code: 'human_verification_required', source: 'visible_instruction',
                instruction_kind: kind,
                frame_kind: url.hostname === 'arks-client.adobe.com' ? 'adobe_verification' : knownProvider ? 'challenge_provider' : isTrustedAdobeURL(frame.url()) ? 'adobe_page' : 'other_frame',
                ...(typeof puzzleEntry === 'boolean' ? {puzzle_entry_visible:puzzleEntry} : {}) };
            }
          }
        } catch {
          // 页面导航或 iframe 被移除时，在下一次只读状态查询中重新判定。
        }
      }
    }
    if (visibleChallengeFrame) return { required: true, code: 'human_verification_required', source: 'visible_challenge_frame' };
    return captchaRequired
      ? { required: true, code: 'captcha_required', source: 'upstream_captcha_response' }
      : { required: false };
  }

  async networkStatus() {
    // 热更新已有实例也能回读当前页保留的请求；不导航、不发起任何额外请求。
    this.networkDiagnostics ??= new NetworkDiagnostics();
    this.networkDiagnostics.attach(this.context);
    await this.networkDiagnostics.capture(this.page);
    this.network = this.networkDiagnostics.snapshot(this.page);
    this.activeNetwork = this.networkDiagnostics.activeSnapshot(this.page);
    return verificationDiagnosis(this.activeNetwork);
  }

  async status({ observeNavigation = true } = {}) {
    if (!observeNavigation) return this.readStatus();
    const { timeoutMs = TIMEOUT.navigationObservation, pollIntervalMs = 100, now = Date.now, pause = wait } = this.statusWaitOptions || {};
    let deadline;
    while (true) {
      let timer, result, ready = false;
      try {
        // 正常首次读取沿用原超时；只有已知导航中断才启动额外观察窗口。
        if (deadline === undefined) result = await this.readStatus({ captureScreenshot: false });
        else {
          const readBudget = deadline - now();
          if (readBudget <= 0) throw new RegistrationError('stage_transition_timeout');
          result = await Promise.race([
            this.readStatus({ captureScreenshot: false }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new RegistrationError('stage_transition_timeout')), readBudget); }),
          ]);
        }
        if (!isTrustedAdobeURL(this.page?.url?.())) throw new RegistrationError('untrusted_page');
        ready = true;
      } catch (error) {
        if (!canObserveNavigation(error, this.page)) throw error;
        deadline ??= now() + timeoutMs;
      } finally { clearTimeout(timer); }
      if (ready) {
        // CLI 诊断截图保持原十秒上限，不占用导航观察预算。
        await this.captureScreenshot(result.screenshot);
        return result;
      }
      const remaining = deadline - now();
      if (remaining <= 0) throw new RegistrationError('stage_transition_timeout');
      await pause(Math.min(pollIntervalMs, remaining));
    }
  }

  async captureScreenshot(screenshot) {
    if (!screenshot || this.workerMode || !this.page?.screenshot) return;
    await this.page.screenshot({ path: screenshot, timeout: 10000 })
      .then(() => chmod(screenshot, 0o600)).catch(() => {});
  }

  /** 单次快照不执行动作；status 仅在已知导航中断时有界重读整个快照。 */
  async readStatus({ captureScreenshot = true } = {}) {
    const state = await this.store.load();
    const form = await this.form();
    const networkDiagnosis = await this.networkStatus();
    const humanVerificationRequired = form.humanVerification?.required === true;
    const detected = humanVerificationRequired ? 'needs_manual' : classifyForm(form);
    const screenshot = this.workerMode ? undefined : path.join(this.store.runDir, 'current.png');
    if (captureScreenshot) await this.captureScreenshot(screenshot);
    const pages = this.context.pages().map(page => {const u = new URL(page.url() || 'about:blank'); return {host:u.hostname,path:u.pathname};});
    const visibleChallenge = ['visible_challenge_frame', 'visible_instruction'].includes(form.humanVerification?.source);
    return { stage: humanVerificationRequired || networkDiagnosis.code ? 'needs_manual' : state.stage,
      code: visibleChallenge ? 'human_verification_required' : networkDiagnosis.code || (humanVerificationRequired ? 'human_verification_required' : state.code),
      recordedStage: state.stage, detected, submissionStarted: state.submission.started,
      ...(this.verificationWait ? { verificationWait: this.verificationWait } : {}),
      ...(state.code === 'login_ui_not_ready' && state.startupFailure ? { failureDiagnostics: state.startupFailure } : {}),
      form, pages, network:this.network, networkDiagnosis, screenshot };
  }

  async rejectedFormStatus(form) {
    // 失败已由当前快照证明；不再读 DOM/网络，以免导航或后来的状态覆盖字段证据。
    const state = await this.store.load();
    return { stage: state.stage, code: 'form_rejected', recordedStage: state.stage,
      detected: classifyForm(form), submissionStarted: state.submission.started,
      ...(this.verificationWait ? { verificationWait: this.verificationWait } : {}),
      form, network: this.network, failureDiagnostics: formFailureDiagnostics(form) };
  }

  async profilePreflight(profile, { deferRegionalConsents = false } = {}) {
    let form = await this.form();
    if (profile?.country) {
      const country = form.fields.find(field => /country|region|国家|地区/i.test(`${field.name} ${field.id} ${field.label}`));
      if (!country) throw new RegistrationError('profile_field_unrecognized');
      const field = await this.field(await this.authFrame(), country);
      let expected = String(profile.country);
      if (country.tag === 'select') {
        const options = await field.locator('option').evaluateAll(options => options.map(option => ({value:option.value,label:option.label})));
        expected = (options.find(option => option.value === expected) || options.find(option => option.label === expected))?.value;
      }
      if (expected === undefined || await field.inputValue() !== expected) {
        form = { ...form, fields: form.fields.map(item => item === country ? { ...item, invalid: true } : item) };
      }
    }
    return profileFormPreflight(form, { country: profile?.country, deferRegionalConsents });
  }

  async regionalConsentControl(key) {
    const marker = KOREA_REQUIRED_CONSENTS[key];
    if (!marker) throw new RegistrationError('regional_consent_not_ready');
    const frame = await this.authFrame();
    const groups = frame.locator(`[data-id="${KOREA_REQUIRED_GROUP}"]:visible`);
    const markers = groups.locator(`[data-id="${marker}"]:visible`);
    // Spectrum 会将 data-id 放在 input 自身；旧页面也可能保留在包裹节点上。
    const control = groups.locator(`input[type="checkbox"][data-id="${marker}"]:visible`)
      .or(markers.locator('input[type="checkbox"]:visible'));
    if (await groups.count() !== 1 || await markers.count() !== 1 || await control.count() !== 1 || !await control.isEnabled()) {
      throw new RegistrationError('regional_consent_not_ready');
    }
    return control;
  }

  async field(frame, descriptor) {
    const visible = frame.locator('input:visible,select:visible');
    const items = await visible.all();
    for (const element of items) {
      const same = await element.evaluate((e, d) => e.tagName.toLowerCase() === d.tag && e.type === d.type && e.id === d.id && (e.name || '') === d.name, descriptor);
      if (same) return element;
    }
    throw new RegistrationError('field_changed');
  }

  async clickContinue(frame, beforeClick, fromStage, form) {
    const button = await locateRegistrationButton(frame, 'continue', form);
    await button.waitFor({state:'visible',timeout:TIMEOUT.actionable});
    if (await button.count() !== 1) throw new RegistrationError('continue_not_ready');
    // Playwright 的 trial 只等待可交互，不产生表单点击。
    await button.click({ trial: true, timeout: TIMEOUT.actionable });
    await beforeClick?.();
    try {
      await button.click({ timeout: TIMEOUT.click });
      return await this.waitForStage({ fromStage });
    } catch {
      await this.store.setStage('needs_manual', 'continuation_result_unknown');
      throw new RegistrationError('continuation_result_unknown');
    }
  }

  async advance(input = {}) {
    let state = await this.store.load();
    if (input.action === 'challenge_ui') {
      if (input.approved !== true || !isTrustedAdobeURL(this.page.url()) ||
          (await this.detectHumanVerification()).required !== true) throw new RegistrationError('challenge_not_ready');
      const allowedButtons = ['Start puzzle', 'Navigate to previous image', 'Navigate to next image', 'Reload Challenge', 'Submit', 'Audio', 'Restart', 'Play', 'Done', 'Visual'];
      const visibleChallengeFrame = async frame => {
        try {
          if (!frame || frame === this.page.mainFrame()) return false;
          const url = new URL(frame.url());
          if (url.protocol !== 'https:' || url.hostname !== 'arks-client.adobe.com' ||
              url.username || url.password || url.port) return false;
          let nested = frame;
          let depth = 0;
          while (nested.parentFrame()) {
            if (++depth > 16) return false;
            const element = await nested.frameElement();
            try {
              const box = await element.boundingBox();
              if (!await element.isVisible() || !box || box.width < 120 || box.height < 60) return false;
            } finally { await element.dispose(); }
            nested = nested.parentFrame();
          }
          return nested === this.page.mainFrame();
        } catch { return false; }
      };
      const frames = this.page.frames();
      if (input.button !== undefined) {
        if (!Number.isInteger(input.frame) || !frames[input.frame] || !allowedButtons.includes(input.button)) throw new RegistrationError('challenge_control_invalid');
        const frame = frames[input.frame];
        if (!await visibleChallengeFrame(frame)) throw new RegistrationError('challenge_frame_unrecognized');
        const button = frame.getByRole('button', {name:input.button,exact:true});
        if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled()) throw new RegistrationError('challenge_control_not_ready');
        if (!await visibleChallengeFrame(frame)) throw new RegistrationError('challenge_frame_unrecognized');
        await button.click({timeout:TIMEOUT.actionable});
        await wait(input.button === 'Submit' ? 2000 : 700);
      }
      const controls = [];
      for (const [index,frame] of this.page.frames().entries()) {
        if (!await visibleChallengeFrame(frame)) continue;
        const buttons = await frame.locator('button:visible,[role="button"]:visible').evaluateAll((elements,allowed)=>elements.map(e=>({text:(e.getAttribute('aria-label') || e.textContent || '').trim(),disabled:!!e.disabled})).filter(button=>allowed.includes(button.text)),allowedButtons);
        if (buttons.length) controls.push({frame:index,host:'arks-client.adobe.com',buttons});
      }
      return {controls,...await this.status()};
    }
    if (input.action === 'open_firefly') {
      this.page = await this.context.newPage();
      this.focusPageOnly = true;
      await this.page.goto('https://firefly.adobe.com/',{waitUntil:'domcontentloaded',timeout:TIMEOUT.navigation});
      const outcome = await this.waitForStage({ accept: async (stage, form) => {
        if (['awaiting_email', 'awaiting_password', 'awaiting_verification'].includes(stage)) return true;
        if (form.host !== 'firefly.adobe.com') return false;
        // Firefly 初始 HTML 可先于 IMS 和登录跳转完成；只等就绪，不在这里读取身份凭据。
        return this.page.evaluate(async () => {
          const ims = window.adobeIMS;
          if (!ims || typeof ims.isSignedInUser !== 'function' ||
              typeof ims.getProfile !== 'function' || typeof ims.getAccessToken !== 'function') return false;
          try { return await ims.isSignedInUser() === true; } catch { return false; }
        });
      } });
      if (outcome.code) await this.store.setStage('needs_manual', outcome.code);
      return this.status();
    }
    if (state.submission.started) throw new RegistrationError('submission_already_started');
    if (input.action === 'retry_font_load') {
      if (new URL(this.page.url()).hostname !== 'auth.services.adobe.com') throw new RegistrationError('diagnostic_page_mismatch');
      // 仅跳过已观察到阻塞解析的可选字体 CSS；不拦截身份、验证码或验证脚本。
      await this.page.route('https://use.typekit.net/znu8cfp.css', route => route.abort('failed'));
      await this.page.reload({waitUntil:'domcontentloaded',timeout:TIMEOUT.navigation});
      await this.page.locator('input:visible').first().waitFor({timeout:TIMEOUT.form}).catch(() => {});
      return this.status();
    }
    if (input.action === 'diagnose') {
      const frame = await this.authFrame();
      const document = await frame.evaluate(() => ({
        readyState:document.readyState,
        htmlLength:document.documentElement.outerHTML.length,
        links:[...document.querySelectorAll('link[href]')].map(s=>{const u=new URL(s.href);return {rel:s.rel,host:u.hostname,path:u.pathname};}),
        scripts:[...document.scripts].filter(s=>s.src).map(s=>{const u=new URL(s.src);return {host:u.hostname,path:u.pathname};}),
        resources:performance.getEntriesByType('resource').map(r=>{const u=new URL(r.name);return {host:u.hostname,path:u.pathname,status:r.responseStatus,type:r.initiatorType,duration:Math.round(r.duration)};}).slice(-30),
      }));
      const cdp = await this.context.newCDPSession(this.page);
      const errors = [];
      const clean = value => String(value).replaceAll(state.email,'[email]').replace(/https?:\/\/\S+/g,'[url]').slice(0,350);
      cdp.on('Runtime.exceptionThrown',event=>errors.push(clean(event.exceptionDetails.exception?.description || event.exceptionDetails.text)));
      cdp.on('Runtime.consoleAPICalled',event=>{if(event.type==='error') errors.push(clean(event.args.map(a=>a.value || a.description || '').join(' ')));});
      await cdp.send('Runtime.enable');
      await wait(100);
      await cdp.detach();
      return {diagnostics:document,errors:errors.slice(-10),network:this.network};
    }
    if (input.action === 'open_account') {
      this.page = await this.context.newPage();
      await this.page.goto('https://account.adobe.com/', {waitUntil:'domcontentloaded',timeout:TIMEOUT.navigation});
      const entry = locateCreateAccountLink(this.page);
      await entry.waitFor({state:'visible',timeout:TIMEOUT.navigation}).catch(() => {});
      if (await entry.count() === 1 && await entry.isVisible()) await entry.click({timeout:TIMEOUT.click});
      return this.status();
    }
    const frame = await this.authFrame();
    const form = await this.form();
    const kind = classifyForm(form);
    const blocked = formBlockingCode(form);
    if (blocked) {
      await this.store.setStage('needs_manual', blocked);
      return this.status();
    }
    const createLink = locateCreateAccountLink(frame, form);
    if (kind === 'awaiting_email' && (form.links?.some(link => link.action === 'create_account') || /^(Sign in|登录)$/i.test(form.headings.join(' ').trim())) && await createLink.count() === 1) {
      await createLink.click({timeout:TIMEOUT.click});
      const outcome = await this.waitForStage({ fromStage: 'awaiting_email' });
      await this.store.setStage(outcome.code ? 'needs_manual' : 'form_ready', outcome.code);
      return this.status();
    }
    const text = [...form.headings,...form.notices,...form.agreements].join(' ');
    let outcome;
    if (kind === 'awaiting_email') {
      if (state.emailSubmitted) throw new RegistrationError('email_already_submitted');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.email)) throw new RegistrationError('email_required');
      // 邮箱继续若同时代表同意条款，也必须留在当前页面等待确认。
      if (/by (continuing|clicking).{0,80}(agree|accept)|继续即.{0,30}同意/is.test(text)) {
        await this.store.setStage('needs_manual', 'early_agreement_requires_manual');
        return this.status();
      }
      const descriptor = form.fields.find(f => f.type === 'email' || /email|电子邮件|邮箱/i.test(`${f.name} ${f.label}`));
      await (await this.field(frame, descriptor)).fill(state.email);
      outcome = await this.clickContinue(frame, () => this.store.save({ emailSubmitted: true, emailSubmittedAt: new Date().toISOString(), stage: 'awaiting_email' }), kind, form);
    } else if (kind === 'awaiting_password') {
      // 不把登录已有账户或修改密码当作新账号注册。
      if (!isSignupPasswordForm(form) && !/create.{0,20}account|sign up|创建.{0,3}[帐账]户|注册/i.test(form.headings.join(' '))) {
        await this.store.setStage('needs_manual', 'existing_account_or_password_required');
        return this.status();
      }
      if (state.passwordSubmitted) throw new RegistrationError('password_already_submitted');
      const password = state.config.password || `${randomBytes(24).toString('base64url')}aA9!`;
      state = await this.store.save({ config: { ...state.config, password } });
      for (const descriptor of form.fields.filter(f => f.type === 'email' || f.type === 'password')) {
        await (await this.field(frame, descriptor)).fill(descriptor.type === 'password' ? password : state.email);
      }
      if (form.buttons.some(b => isRegistrationButton(b, 'create'))) {
        await this.store.setStage('awaiting_approval', 'account_agreement_required');
        return this.status();
      }
      if (form.agreements.length) {
        await this.store.setStage('needs_manual', 'early_agreement_requires_manual');
        return this.status();
      }
      outcome = await this.clickContinue(frame, () => this.store.save({ passwordSubmitted: true, stage: 'awaiting_password' }), kind, form);
    } else if (kind === 'awaiting_profile') {
      const profile = input.profile || state.config.profile;
      if (!profile) { await this.store.setStage('awaiting_profile', 'profile_required'); return this.status(); }
      if (!profile.firstName || !profile.lastName || !profile.birthMonth || !profile.birthYear || !profile.country) throw new RegistrationError('profile_incomplete');
      if (![profile.firstName,profile.lastName,profile.country].every(v=>typeof v==='string' && v.trim() && v.length<=120) || !/^\d{4}$/.test(String(profile.birthYear))) throw new RegistrationError('profile_invalid');
      await this.store.save({ config: { ...state.config, profile } });
      const fillProfileField = async (key, descriptor) => {
        if (!descriptor) throw new RegistrationError('profile_field_unrecognized');
        let currentFrame = await this.authFrame();
        let field = await this.field(currentFrame, descriptor);
        let value = String(profile[key]);
        if (descriptor.tag === 'select') {
          // Spectrum 的 select 可先出现，集合随后才挂载；只读等待完整选项，
          // 每次重新定位以跟随 React 重建，不能猜月份基数或改写原生日。
          const match = await waitForProfileOption(async () => {
            currentFrame = await this.authFrame();
            field = await this.field(currentFrame, descriptor);
            return field.locator('option').evaluateAll(options => options.map(o => ({
              value:o.value, label:o.label, disabled:o.disabled || o.parentElement?.disabled === true,
            })));
          }, key, value, this.stageWaitOptions);
          await selectProfileOption(currentFrame, field, match);
          return match.value;
        } else await field.fill(value);
        return value;
      };
      const countryPattern = /country|region|国家|地区/i;
      const countryDescriptor = form.fields.find(field => countryPattern.test(`${field.name} ${field.id} ${field.label}`));
      await fillProfileField('country', countryDescriptor);
      const countryForm = await waitForProfileControls(() => this.form(), this.stageWaitOptions);
      if (countryForm.code) {
        await this.store.setStage('needs_manual', countryForm.code);
        return this.status();
      }
      const fields = countryForm.form.fields;
      const rules = [
        ['firstName', /first.?name|名字|名$/i], ['lastName', /last.?name|姓氏|^姓$/i],
        ['birthMonth', /month|月份|^月$/i], ['birthYear', /year|年份|^年$/i],
      ];
      // 必须依据国家切换后的控件判断是否需要“日”，保留原生成日期。
      const dayPattern = /birth.?day|(^|\s)day(\s|$)|日期|^日$/i;
      const dayDescriptor = fields.find(field => {
        const text = `${field.name} ${field.id} ${field.label}`;
        return dayPattern.test(text) && !/month|year|月|年/i.test(text);
      });
      if (dayDescriptor) {
        const day = Number(profile.birthDay);
        const maxDay = new Date(Date.UTC(Number(profile.birthYear), Number(profile.birthMonth), 0)).getUTCDate();
        if (!Number.isInteger(day) || day < 1 || day > maxDay) throw new RegistrationError('profile_invalid');
        rules.push(['birthDay', dayPattern, dayDescriptor]);
      }
      for (const [key, pattern, providedDescriptor] of rules) {
        const descriptor = providedDescriptor || fields.find(field => pattern.test(`${field.name} ${field.id} ${field.label}`));
        await fillProfileField(key, descriptor);
      }
      const ready = await waitForFormStage(() => this.profilePreflight(profile, {deferRegionalConsents:true}), { ...this.stageWaitOptions,
        onVerificationWait: observation => { this.verificationWait = observation; },
        accept: (_stage, current) => current.buttons.some(button => isRegistrationButton(button, 'create') && !button.disabled),
      });
      await this.store.setStage(ready.code ? 'needs_manual' : 'awaiting_approval', ready.code || 'account_agreement_required');
      if (ready.code === 'form_rejected') return this.rejectedFormStatus(ready.form);
      return this.status();
    } else {
      await this.store.setStage(kind, kind === 'needs_manual' ? 'unrecognized_page' : null);
      return this.status();
    }
    await this.store.setStage(outcome.stage, outcome.code);
    return this.status();
  }

  async approveCreate() {
    const state = await this.store.load();
    if (state.submission.started) throw new RegistrationError('submission_already_started');
    if (state.stage !== 'awaiting_approval') throw new RegistrationError('approval_not_ready');
    // 在持久化提交标记前再观察一次，防止晚出现的地区必填项被误记为已提交。
    let form = await this.profilePreflight(state.config.profile, {deferRegionalConsents:true});
    let blocking = formBlockingCode(form);
    // 先确认这是唯一明确的创建动作，再接受地区必选同意；不能在中间步骤先勾选。
    if (!blocking) await locateRegistrationButton(await this.authFrame(), 'create', form);
    const plan = blocking ? [] : regionalConsentPlan(form, state.config.profile?.country);
    if (!blocking && plan.length) {
      // 只有显式创建入口才能接受已核对的两项地区必选同意。
      for (const {key} of plan) {
        form = await this.profilePreflight(state.config.profile, {deferRegionalConsents:true});
        blocking = formBlockingCode(form);
        if (blocking) break;
        const control = await this.regionalConsentControl(key);
        if (!await control.isChecked()) {
          try { await control.check({timeout:TIMEOUT.actionable}); }
          catch { throw new RegistrationError('regional_consent_not_applied'); }
        }
      }
      // 正常控件事件必须真正生效；勾选后重新核对国家及所有必填项。
      if (!blocking) {
        form = await this.profilePreflight(state.config.profile);
        blocking = formBlockingCode(form);
        if (regionalConsentPlan(form, state.config.profile?.country).length !== plan.length) {
          throw new RegistrationError('regional_consent_not_ready');
        }
      }
    }
    if (blocking) {
      await this.store.setStage('needs_manual', blocking);
      if (blocking === 'form_rejected') return this.rejectedFormStatus(form);
      return { ...await this.status(), form };
    }
    const frame = await this.authFrame();
    const button = await locateRegistrationButton(frame, 'create', form);
    if (await button.count() !== 1 || !await button.isEnabled()) throw new RegistrationError('create_button_not_ready');
    await this.store.markSubmissionStarted();
    this.creationTracker ??= new CreationTracker(this.store, this.context);
    await this.creationTracker.begin(this.page);
    try {
      try { await button.click({ timeout: TIMEOUT.click }); }
      catch (error) {
        // Create 可能已成功而页面跳转令点击抛错；只观察后置页面，绝不再次点击。
        if (!canObserveNavigation(error, this.page)) throw error;
      }
      const outcome = await this.waitForStage({ accept: (stage, form) => stage === 'awaiting_verification' ||
        form.host === 'firefly.adobe.com' || form.host === 'account.adobe.com' });
      // 账户欢迎页证明页面已跳转，不证明 Firefly 身份或会话可用；成功仍由 exportSession 核对。
      const code = outcome.form.host === 'account.adobe.com' ? 'firefly_identity_required' : 'creation_needs_verification';
      await this.store.setStage(outcome.stage === 'awaiting_verification' ? outcome.stage : 'needs_manual', outcome.code || code);
      if (outcome.code === 'form_rejected') return this.rejectedFormStatus(outcome.form);
      return await this.status();
    } catch {
      await this.store.markOutcomeUnknown();
      throw new RegistrationError('submission_result_unknown');
    }
  }

  async verify(input = {}, { recoveryId } = {}) {
    const state = await this.store.load();
    const attempt = recoveryId ? state.recoveryAttempts?.[recoveryId] : null;
    if (recoveryId && (!state.submission.started || !attempt?.verificationRequestedAt)) throw new RegistrationError('verification_not_ready');
    const alreadySubmitted = recoveryId ? attempt.verificationSubmitted : state.verificationSubmitted;
    const markSubmitted = () => this.store.save(recoveryId
      ? { recoveryAttempts: { ...state.recoveryAttempts, [recoveryId]: { ...attempt, verificationSubmitted: true } }, stage: 'verification' }
      : { verificationSubmitted: true, stage: 'verification' });
    let actionStarted = false;
    try {
      let applyVerification;
      if (input.verificationURL) {
        if (!isTrustedAdobeURL(input.verificationURL)) throw new RegistrationError('untrusted_verification_link');
        if (alreadySubmitted) throw new RegistrationError('verification_already_submitted');
        await markSubmitted();
        actionStarted = true;
        applyVerification = () => this.page.goto(input.verificationURL, { waitUntil: 'domcontentloaded', timeout: TIMEOUT.navigation });
      } else {
        if (!/^\d{6}$/.test(String(input.code || ''))) throw new RegistrationError('verification_required');
        const frame = await this.authFrame();
        const form = await this.form();
        if (classifyForm(form) !== 'awaiting_verification') throw new RegistrationError('verification_not_ready');
        if (alreadySubmitted) throw new RegistrationError('verification_already_submitted');
        const descriptor = form.fields.find(f => /one-time-code/i.test(f.autocomplete) || /verification.code|验证码/i.test(f.label));
        if (!descriptor) throw new RegistrationError('verification_field_unrecognized');
        // 输入六位码可能即触发校验，先保存单次提交标记。
        await markSubmitted();
        actionStarted = true;
        applyVerification = async () => (await this.field(frame, descriptor)).fill(String(input.code));
      }
      // 填完验证码可能立即导航并令 fill 抛错；动作只执行一次，结果交给只读后置观察判断。
      try { await applyVerification(); } catch { /* 不重放输入或导航，也不额外点击 Verify。 */ }
      // Adobe 可在填码时自动提交；只观察后置条件，不能因旧表单尚在而再次点 Verify。
      const outcome = await this.waitForStage({
        fromStage: 'awaiting_verification',
        accept: async (stage, form) => {
          if (stage === 'awaiting_verification') return false;
          if (form.host === 'firefly.adobe.com') {
            return this.page.evaluate(async expectedEmail => {
              const ims = window.adobeIMS;
              if (!ims || typeof ims.isSignedInUser !== 'function' ||
                  typeof ims.getProfile !== 'function' || typeof ims.getAccessToken !== 'function') return false;
              try {
                if (!await ims.isSignedInUser()) return false;
                const profile = await ims.getProfile();
                return typeof profile?.email === 'string' && profile.email.trim().toLowerCase() === expectedEmail &&
                  typeof profile.userId === 'string' && !!profile.userId.trim() && profile.emailVerified !== false;
              } catch { return false; }
            }, state.email.trim().toLowerCase());
          }
          return stage !== 'needs_manual' || form.host === 'account.adobe.com';
        },
      });
      if (outcome.code) await this.store.setStage('needs_manual', outcome.code);
    } catch (error) {
      if (!actionStarted) throw error;
      await this.store.setStage('needs_manual', 'verification_result_unknown');
      throw new RegistrationError('verification_result_unknown');
    }
    return this.status();
  }

  async exportSession() {
    const state = await this.store.load();
    if (!state.submission.started) throw new RegistrationError('registration_not_submitted');
    if (this.workerMode && this.deferMedia && (state.stage==='media_pending'||Object.hasOwn(state,'mediaCheckpoint')) && !state.result?.account) {
      const {validateMediaState} = await import('./registration-media.mjs');
      validateMediaState(state,{email:state.email});
      await this.store.setStage('media_pending');
      return {stage:'media_pending',fireflySessionVerified:true,emailVerified:true,generationVerified:false};
    }
    const nonempty = value => typeof value === 'string' && value.trim().length > 0;
    const matchingIdentity = account => account && nonempty(account.email) &&
      account.email.trim().toLowerCase() === state.email.trim().toLowerCase() &&
      nonempty(account.account_id) && nonempty(account.token);
    let result = state.result;
    if (result?.account) {
      // 恢复只复用已核对的原始快照，避免新 Token/Cookie 改变已落地文件的字节。
      if (result.fireflySessionVerified !== true || !matchingIdentity(result.account) || (!nonempty(result.account.cookie) && !isCompleteMediaSession(result.account))) {
        throw new RegistrationError('saved_identity_not_verified');
      }
      if (result.emailVerified === false) throw new RegistrationError('email_verification_required');
    } else {
      if (state.stage === 'completed') throw new RegistrationError('saved_identity_not_verified');
      const pageURL = this.page?.url();
      if (!isTrustedAdobeURL(pageURL) || new URL(pageURL).hostname !== 'firefly.adobe.com') {
        throw new RegistrationError('firefly_session_not_ready');
      }
      let identity = this.workerMode ? await waitForIdentity(this.page,{timeoutMs:TIMEOUT.identity}) : await this.page.evaluate(async () => {
        const ims = window.adobeIMS;
        if (!ims || typeof ims.isSignedInUser !== 'function' || !await ims.isSignedInUser() ||
            typeof ims.getProfile !== 'function' || typeof ims.getAccessToken !== 'function') return null;
        const profile = await ims.getProfile();
        const credential = await ims.getAccessToken();
        if (!profile?.email || !profile?.userId || !credential?.token) return null;
        return {
          email: profile.email, account_id: profile.userId, token: credential.token, user_agent: typeof navigator === 'object' ? navigator.userAgent : '',
          emailVerified: typeof profile.emailVerified === 'boolean' ? profile.emailVerified : null,
        };
      });
      if (!matchingIdentity(identity)) throw new RegistrationError('identity_not_verified');
      await this.creationTracker?.accepted();
      if (identity.emailVerified === false) throw new RegistrationError('email_verification_required');
      if (this.workerMode && this.deferMedia) {
        const {saveMediaCheckpoint} = await import('./registration-media.mjs');
        await saveMediaCheckpoint(this.store,identity);
        return {stage:'media_pending',fireflySessionVerified:true,emailVerified:true,generationVerified:false};
      }
      let media, cookie;
      if (this.workerMode) {
        const expectedAccountID = identity.account_id;
        media = await ensureMediaSession(this.page,this.context,{identity});
        if (!isCompleteMediaSession(media)) throw new RegistrationError('media_session_incomplete');
        identity = await waitForIdentity(this.page,{timeoutMs:TIMEOUT.identity});
        if (!matchingIdentity(identity) || identity.account_id !== expectedAccountID) throw new RegistrationError('identity_not_verified');
        if (identity.emailVerified === false) throw new RegistrationError('email_verification_required');
        await verifyMediaSession(this.page,media,identity);
        cookie = media.cookie;
      } else {
        const cookies = await this.context.cookies('https://firefly.adobe.com/');
        cookie = cookies.filter(c => nonempty(c.name) && typeof c.value === 'string').map(c => `${c.name}=${c.value}`).join('; ');
        if (!cookie) throw new RegistrationError('firefly_cookie_missing');
      }
      const refreshCookies = await this.context.cookies("https://adobeid-na1.services.adobe.com/ims/check/v6/token");
      const refresh_cookie = refreshCookies.map(c => `${c.name}=${c.value}`).join("; ");
      const account = { email: identity.email, account_id: identity.account_id, token: identity.token, cookie, refresh_cookie, user_agent:identity.user_agent,
        ...(media?{media_session_arp_mode:media.media_session_arp_mode,media_session_arp_source:media.media_session_arp_source}:{}) };
      result = { ...result, account, fireflySessionVerified: true, emailVerified: identity.emailVerified, generationVerified: false };
      await this.store.save({ stage: 'credentials_saved', result });
    }
    let destination;
    if (!this.workerMode) try {
      // 独立模块URL兼容运行中的旧core缓存；热更新不重建浏览器或重放注册。
      const { writePrivateJSONOnce } = await import('./core.mjs?private-export-v1');
      destination = await writePrivateJSONOnce(this.store.runDir, 'adobe2api-import.json', { accounts: [result.account] });
    } catch (error) {
      const allowed = new Set(['private_file_conflict', 'private_file_too_large', 'invalid_private_filename', 'unsafe_storage', 'invalid_state', 'storage_error']);
      throw new RegistrationError(allowed.has(error?.code) ? error.code : 'private_export_failed');
    }
    if (state.stage !== 'completed') {
      await this.store.save({ stage: 'completed', result: { ...result, ...(destination?{credentialFile: destination}:{}), exportComplete: true } });
    }
    return {
      stage: 'completed', credentialFile: destination, fireflySessionVerified: true,
      emailVerified: result.emailVerified === true ? true : null, generationVerified: false,
    };
  }

  async close() {
    if (this.context) await this.context.close();
    this.context = null;
    await this.creationTracker?.closed();
  }
}
