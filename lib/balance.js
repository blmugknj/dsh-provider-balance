/**
 * dsh-provider-balance — 余额查询适配器。
 *
 * 纯逻辑模块（不依赖 DSH 宿主），便于单元测试和独立运行：
 *   queryProviderBalance({ providerId, apiKey, apiKeyEnv, fetchImpl, manual, credentials, runCli }) → 规范化结果
 *
 * 规范化结果字段：
 *   ok          请求是否被成功处理（路由层）
 *   provider    服务商 id（与 DSH modelSelection 投影里的 provider 一致）
 *   label/title 展示名
 *   status      ok | unsupported | no-key | needs-setup | error | unknown
 *   balance     数值余额（status=ok 时）
 *   currency    CNY | USD | …
 *   display     格式化后的金额文本（如 ¥13.25 / $12.77）
 *   detail      [{ label, value }] 浮层明细
 *   note        补充说明
 *   message     非 ok 状态的说明文字
 *   consoleUrl  平台控制台链接
 *   setupUrl    缺少凭据/CLI 时的配置入口链接（可选）
 *   manual      true 表示余额来自用户手动记录（status=ok 时可能出现）
 *   fetchedAt   数据时间戳（ms）
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATALOG } from './catalog.js';

export const QUERY_TIMEOUT_MS = 12_000;

export class QueryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueryError';
  }
}

/** 适配器需要额外配置（RAM AccessKey / 本机 CLI 登录态）但当前没配好。 */
export class SetupRequiredError extends Error {
  constructor(message, { setupUrl = '' } = {}) {
    super(message);
    this.name = 'SetupRequiredError';
    this.setupUrl = setupUrl;
  }
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : NaN;
}

/** 把金额格式化成带币种符号的短文本。小于 0.01 的非零金额保留 4 位小数，避免显示成 ¥0.00。 */
export function formatMoney(amount, currency) {
  const n = toNumber(amount);
  if (!Number.isFinite(n)) return '—';
  const cur = String(currency || '').toUpperCase();
  const symbol = cur === 'CNY' || cur === 'RMB' ? '¥' : cur === 'USD' ? '$' : cur === 'EUR' ? '€' : '';
  const digits = n !== 0 && Math.abs(n) < 0.01 ? 4 : 2;
  const text = n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return symbol ? `${symbol}${text}` : `${cur || '金额'} ${text}`.trim();
}

function formatTime(ts) {
  const n = toNumber(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function pickUpstreamMessage(json) {
  if (!json || typeof json !== 'object') return '';
  const candidates = [
    json.message,
    json.msg,
    json.Message,
    json.error && typeof json.error === 'object' ? json.error.message : (typeof json.error === 'string' ? json.error : ''),
    json.base_resp && typeof json.base_resp === 'object' ? json.base_resp.status_msg : '',
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 120);
  }
  return '';
}

function describeNetworkError(err) {
  const name = err && err.name;
  if (name === 'TimeoutError' || name === 'AbortError') return `请求超时（${Math.round(QUERY_TIMEOUT_MS / 1000)} 秒）`;
  const cause = err && err.cause;
  const code = cause && (cause.code || cause.errno);
  if (code) return `网络请求失败（${code}）`;
  return `网络请求失败：${(err && err.message) || String(err)}`;
}

async function requestJson(fetchImpl, url, apiKey) {
  const headers = { Accept: 'application/json' };
  if (typeof apiKey === 'string' && apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    throw new QueryError(describeNetworkError(err));
  }

  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }

  if (!res.ok) {
    const upstream = pickUpstreamMessage(json);
    if (res.status === 401 || res.status === 403) throw new QueryError(`API Key 无效或无权限（HTTP ${res.status}）`);
    if (res.status === 410) throw new QueryError(`接口已下线（HTTP 410）${upstream ? `：${upstream}` : ''}`);
    if (res.status === 429) throw new QueryError('请求太频繁，被平台限流（HTTP 429），稍后再试');
    throw new QueryError(`上游返回 HTTP ${res.status}${upstream ? `：${upstream}` : ''}`);
  }
  if (json === null || typeof json !== 'object') throw new QueryError('上游返回的不是合法 JSON');
  return json;
}

function requireBalance(value, fallbackMessage) {
  const n = toNumber(value);
  if (!Number.isFinite(n)) throw new QueryError(fallbackMessage || '返回中没有可解析的余额字段');
  return n;
}

/**
 * 仅适用于与雨云兼容的 New API / One API 网关：
 *   GET /api/usage/token/（Bearer API Key）→ 必须带 data.user_quota.total_available（账户剩余额度，内部 quota）；
 *     只有令牌自身额度（total_available / unlimited_quota）而没有 user_quota 的网关不能当作账户余额。
 *   GET /api/status（公开）→ 必须是 quota_display_type=CNY，且 quota_per_unit / usd_exchange_rate 给出与雨云一致的换算配置。
 * 折合人民币 = 账户额度 ÷ quota_per_unit × usd_exchange_rate。
 * 返回字段、额度语义或币种换算规则不一致的网关需单独核对/适配，不直接复用本函数。
 */
async function queryNewApiGateway(origin, apiKey, fetchImpl = fetch) {
  const base = String(origin || '').replace(/\/+$/, '');
  const [usage, status] = await Promise.all([
    requestJson(fetchImpl, `${base}/api/usage/token/`, apiKey),
    requestJson(fetchImpl, `${base}/api/status`, ''),
  ]);
  if (!usage || usage.code === false || !usage.data || typeof usage.data !== 'object') {
    throw new QueryError(pickUpstreamMessage(usage) || '返回中没有余额信息');
  }
  const data = usage.data;
  const account = data.user_quota && typeof data.user_quota === 'object' ? data.user_quota : null;
  if (!account) {
    throw new QueryError('返回中没有账户可用余额（user_quota）；该网关可能只返回令牌额度，不能当作账户余额');
  }
  const quota = toNumber(account.total_available);
  if (!Number.isFinite(quota)) {
    throw new QueryError('返回中没有可解析的账户可用余额（user_quota.total_available）');
  }
  const statusData = status && status.data && typeof status.data === 'object' ? status.data : {};
  const quotaPerUnit = toNumber(statusData.quota_per_unit);
  const exchangeRate = toNumber(statusData.usd_exchange_rate);
  if (!(quotaPerUnit > 0) || !(exchangeRate > 0)) {
    throw new QueryError('无法读取站点的额度换算配置（quota_per_unit / usd_exchange_rate）');
  }
  const displayType = String(statusData.quota_display_type || '').toUpperCase();
  if (displayType !== 'CNY') {
    throw new QueryError(`站点额度展示币种为 ${displayType || '未知'}，与雨云兼容适配所需的 CNY 换算规则不一致`);
  }
  const toMoney = (rawQuota) => Math.round((rawQuota / quotaPerUnit * exchangeRate) * 10000) / 10000;
  const balance = toMoney(quota);
  const detail = [
    { label: '账户可用额度', value: formatMoney(balance, 'CNY') },
  ];
  const usedQuota = toNumber(data.total_used);
  if (Number.isFinite(usedQuota)) {
    detail.push({ label: '当前 Key 已用', value: formatMoney(toMoney(usedQuota), 'CNY') });
  }
  return { balance, currency: 'CNY', detail };
}

// ─────────────────────────── 阿里云 BSS（百炼） ───────────────────────────

export const ALIYUN_BALANCE_URL = 'https://business.aliyuncs.com/';
const ALIYUN_CRED_KEYS = ['ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET', 'ALIBABA_CLOUD_SECURITY_TOKEN'];
const BSS_VERSION_FUND_ACCOUNT = '2023-09-30';
const BSS_VERSION_CASH_COUPON = '2017-12-14';
const ALIYUN_AVAILABLE_COUPON_STATUS = new Set(['available', 'availabletouse', 'effective']);

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

/** ACS3 要求的 RFC3986 编码。 */
const rfc3986 = (value) => encodeURIComponent(String(value))
  .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  .replace(/%7E/g, '~');

function canonicalQuery(params) {
  return Object.keys(params).sort()
    .map((key) => `${rfc3986(key)}=${rfc3986(params[key])}`).join('&');
}

/**
 * 阿里云 BSS OpenAPI 的 ACS3-HMAC-SHA256 签名（业务参数走 query，请求体为空）。
 * @returns {{ method:'POST', headers:Record<string,string>, body:'', redirect:'manual', query:string }}
 */
export function signAliyunRequest({
  accessKeyId, accessKeySecret, securityToken = '', action, version,
  params = {}, now = new Date(), nonce = randomUUID(), endpoint = ALIYUN_BALANCE_URL,
}) {
  const { host, pathname } = new URL(endpoint);
  const query = canonicalQuery(params);
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    host,
    'x-acs-action': action,
    'x-acs-content-sha256': sha256Hex(''),
    'x-acs-date': now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
  };
  if (securityToken) headers['x-acs-security-token'] = securityToken;
  const keys = Object.keys(headers).sort();
  const signedHeaders = keys.join(';');
  const canonicalHeaders = keys.map((key) => `${key}:${headers[key].trim()}\n`).join('');
  const canonical = ['POST', pathname, query, canonicalHeaders, signedHeaders, sha256Hex('')].join('\n');
  const signature = createHmac('sha256', accessKeySecret).update(`ACS3-HMAC-SHA256\n${sha256Hex(canonical)}`).digest('hex');
  headers.Authorization = `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;
  headers.Accept = 'application/json';
  return { method: 'POST', headers, body: '', redirect: 'manual', query };
}

async function callAliyun(fetchImpl, credentials, action, version, params) {
  const signed = signAliyunRequest({
    accessKeyId: credentials.ALIBABA_CLOUD_ACCESS_KEY_ID,
    accessKeySecret: credentials.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
    securityToken: credentials.ALIBABA_CLOUD_SECURITY_TOKEN || '',
    action, version, params,
  });
  const url = signed.query ? `${ALIYUN_BALANCE_URL}?${signed.query}` : ALIYUN_BALANCE_URL;
  let res;
  try {
    res = await fetchImpl(url, {
      method: signed.method, headers: signed.headers, body: signed.body, redirect: 'manual',
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new QueryError(describeNetworkError(err));
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new QueryError(`阿里云鉴权失败（HTTP ${res.status}），请检查 AccessKey、STS 有效期及 RAM 权限（bss:DescribeBillingAccount / bss:DescribeCoupons）`);
    }
    throw new QueryError(`阿里云返回 HTTP ${res.status}${pickUpstreamMessage(json) ? `：${pickUpstreamMessage(json)}` : ''}`);
  }
  if (!json || typeof json !== 'object') throw new QueryError('阿里云返回的不是合法 JSON');
  if ((json.Code && json.Code !== 'Success') || json.Success === false) {
    throw new QueryError(`阿里云返回错误：${json.Code || '未知'}${json.Message ? ` ${String(json.Message).slice(0, 100)}` : ''}`);
  }
  return json;
}

function couponItemsOf(data) {
  if (!data || typeof data !== 'object') return [];
  const body = data.Data ?? data.data;
  const candidates = [
    body,
    body && body.CashCoupon,
    data.CashCoupon,
    body && body.CashCoupon && body.CashCoupon.CashCoupon,
    body && body.CashCouponList,
    body && body.CashCoupons,
  ];
  for (const candidate of candidates) if (Array.isArray(candidate)) return candidate;
  return [];
}

function parseCouponTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return NaN;
  const s = value.trim();
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}+08:00` : s);
}

// 代金券适用范围：QueryCashCoupons 返回 ApplicableProducts（适用产品描述）与 ApplicableScenarios（适用场景描述）。
// 只有「适用产品包含通用/百炼」且「适用场景包含通用/按量付费」的券才可能抵扣百炼按量账单；
// 实际抵扣仍以阿里云控制台「费用与成本 → 卡券」为准。
const ALIYUN_MODEL_STUDIO_SCOPE = /^(通用|general|(?:阿里云)?(?:大模型服务平台)?百炼|(?:alibaba cloud )?model studio|dashscope)$/i;
const ALIYUN_PAYG_SCOPE = /^(通用|不限|general|(?:阿里云)?按量付费(?:账单)?|(?:alibaba cloud )?pay-as-you-go(?: bills?)?)$/i;
const ALIYUN_MODEL_STUDIO_EXCLUSION = /(?:不含|不适用|不支持|排除|except|exclud\w*).*?(?:百炼|model studio|dashscope)|(?:百炼|model studio|dashscope).*?除外/i;

/** 按分隔符切分适用范围条目并逐条精确匹配；括号内的补充说明跟随前一条，不单独作为新条目。 */
function couponScopeMatches(value, pattern) {
  const description = String(value).replaceAll('（', '(').replaceAll('）', ')');
  let start = 0;
  let depth = 0;
  let noteEnd = -1;
  for (let end = 0; end <= description.length; end++) {
    const char = description[end];
    if (char === '(') depth++;
    if (char === ')') {
      depth--;
      if (depth === 0 && noteEnd === -1) noteEnd = end;
    }
    if (depth !== 0 || (end < description.length && !/[，,、;；]/.test(char))) continue;
    const scope = description.slice(start, end).trim();
    const noteAt = scope.indexOf('(');
    if (noteAt === -1 && pattern.test(scope)) return true;
    if (noteAt !== -1 && noteEnd !== -1 && !description.slice(noteEnd + 1, end).trim()
      && pattern.test(scope.slice(0, noteAt).trim())
      && !ALIYUN_MODEL_STUDIO_EXCLUSION.test(scope.slice(noteAt))) return true;
    start = end + 1;
    noteEnd = -1;
  }
  return false;
}

function formatCouponDate(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 汇总代金券：只有能在百炼按量付费场景抵扣的券才计入 usable；
 * 范围不匹配单独统计到 other，缺少关键字段的计入 incompleteCount（保守处理，不计入可用余额）。
 */
export function summarizeAliyunCoupons(items, nowMs = Date.now(), currency = 'CNY') {
  let usableCents = 0;
  let usableCount = 0;
  let otherCents = 0;
  let otherCount = 0;
  let incompleteCount = 0;
  let nearestExpiryMs = null;
  const seen = new Set();
  (Array.isArray(items) ? items : []).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const id = item.CashCouponId ?? item.CashCouponNo;
    const key = (typeof id === 'string' && id !== '') || Number.isSafeInteger(id) ? `id:${id}` : `row:${index}`;
    if (seen.has(key)) return;
    seen.add(key);

    const status = String(item.Status ?? '').trim().toLowerCase();
    if (!ALIYUN_AVAILABLE_COUPON_STATUS.has(status)) return;
    const amount = toNumber(item.Balance);
    if (!(amount > 0)) return;
    const cur = String(item.Currency || currency).toUpperCase();
    if (cur && cur !== currency) return;
    const exp = parseCouponTime(item.ExpiryTime !== undefined ? item.ExpiryTime : item.ExpiryDate);
    const eff = parseCouponTime(item.EffectiveTime);
    if (Number.isNaN(exp) || Number.isNaN(eff)) { incompleteCount += 1; return; }
    if (exp !== null && exp <= nowMs) return;
    if (eff !== null && eff > nowMs) return;

    const product = typeof item.ApplicableProducts === 'string' ? item.ApplicableProducts.trim() : '';
    const scenario = typeof item.ApplicableScenarios === 'string' ? item.ApplicableScenarios.trim() : '';
    // 没有适用产品描述的券无法判断能否用于百炼，宁可不计入。
    if (!product) { incompleteCount += 1; return; }
    const usable = couponScopeMatches(product, ALIYUN_MODEL_STUDIO_SCOPE)
      && (!scenario || couponScopeMatches(scenario, ALIYUN_PAYG_SCOPE));
    const cents = Math.round(amount * 100);
    if (usable) {
      usableCents += cents;
      usableCount += 1;
      if (exp !== null && (nearestExpiryMs === null || exp < nearestExpiryMs)) nearestExpiryMs = exp;
    } else {
      otherCents += cents;
      otherCount += 1;
    }
  });
  return {
    usable: usableCents / 100,
    usableCount,
    other: otherCents / 100,
    otherCount,
    incompleteCount,
    nearestExpiryMs,
  };
}

// ─────────────────────────── 讯飞云 CLI（星火） ───────────────────────────

function xfyunTokenConfigPath() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'xfyun-console', 'config.json');
  }
  return path.join(os.homedir(), '.config', 'xfyun-console', 'config.json');
}

export function xfyunCliCandidateDirs(env = process.env, homedir = os.homedir()) {
  return [
    path.join(homedir, '.dsh', 'tools', 'xfyun-cli', 'node_modules', '.bin'),
    path.join(homedir, '.dsh', 'tools', 'xfyun-cli', 'node_modules', '@xfyun', 'cli', 'bin'),
    path.join(env.APPDATA || '', 'npm'),
    path.join(env.LOCALAPPDATA || '', 'npm'),
    ...String(env.PATH || '').split(path.delimiter),
  ].filter(Boolean);
}

function findXfyunCliPath() {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  const explicit = String(process.env.XFYUN_CLI_PATH || '').trim();
  if (explicit) {
    try { if (fs.existsSync(explicit)) return explicit; } catch { /* fall through to probing */ }
  }
  const dirs = xfyunCliCandidateDirs();
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `xfyun${ext}`);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* keep probing */ }
    }
  }
  return '';
}

function defaultRunXfyunCli(args) {
  return new Promise((resolve, reject) => {
    const cli = findXfyunCliPath();
    if (!cli) {
      reject(Object.assign(new Error('未检测到讯飞云 CLI（xfyun）'), { code: 'CLI_MISSING' }));
      return;
    }
    try {
      if (!fs.existsSync(xfyunTokenConfigPath())) {
        reject(Object.assign(new Error('讯飞云 CLI 尚未登录（未找到令牌配置）'), { code: 'CLI_NOT_LOGGED_IN' }));
        return;
      }
    } catch { /* fallthrough to exec */ }
    const cmd = /\s/.test(cli) ? `"${cli}"` : cli;
    execFile(cmd, args, {
      timeout: QUERY_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      shell: process.platform === 'win32',
    }, (err, stdout, stderr) => {
      if (err) { err.stdout = String(stdout || ''); err.stderr = String(stderr || ''); reject(err); return; }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 解析 `xfyun ... --json` 的输出（标准 envelope：{ok, status, data, error}），兼容直接输出的 JSON。 */
export function parseXfyunCliOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new QueryError('讯飞云 CLI 没有输出');
  let json = null;
  try { json = JSON.parse(text); } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) { try { json = JSON.parse(text.slice(start, end + 1)); } catch { json = null; } }
  }
  if (!json || typeof json !== 'object') throw new QueryError('讯飞云 CLI 输出不是合法 JSON');
  return json;
}

/** 把 `xfyun maas account balance --json` 的 data 归一化成余额结果（字段名以实际返回为准，做宽松匹配）。 */
export function parseXfyunBalance(data) {
  if (!data || typeof data !== 'object') throw new QueryError('讯飞云 CLI 返回中没有可解析的余额字段');
  const flat = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== null && v !== undefined && typeof v !== 'object') flat[k] = v;
  }
  const pick = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(flat, key)) {
        const n = toNumber(flat[key]);
        if (Number.isFinite(n)) return { key, value: n };
      }
    }
    return null;
  };
  const total = pick(
    'balance', 'availableBalance', 'available_balance', 'availableAmount', 'available_amount',
    'totalBalance', 'total_balance', 'totalAmount', 'total_amount',
    'remainingAmount', 'remaining_amount', 'amount',
  );
  if (!total) throw new QueryError('讯飞云 CLI 返回中没有可解析的余额字段');

  const detail = [];
  const known = [
    ['cashBalance', '现金余额'], ['cash_balance', '现金余额'],
    ['rechargeBalance', '充值余额'], ['recharge_balance', '充值余额'],
    ['giftBalance', '赠送余额'], ['gift_balance', '赠送余额'],
    ['grantBalance', '赠送余额'], ['grant_balance', '赠送余额'],
    ['voucherBalance', '代金券余额'], ['voucher_balance', '代金券余额'],
    ['totalBalance', '账户总余额'], ['total_balance', '账户总余额'],
  ];
  const seenLabels = new Set();
  for (const [key, label] of known) {
    if (key === total.key || seenLabels.has(label)) continue;
    const n = toNumber(flat[key]);
    if (!Number.isFinite(n)) continue;
    detail.push({ label, value: formatMoney(n, 'CNY') });
    seenLabels.add(label);
  }
  if (detail.length === 0) {
    for (const [key, value] of Object.entries(flat)) {
      if (key === total.key || detail.length >= 6) continue;
      const n = toNumber(value);
      if (Number.isFinite(n)) detail.push({ label: key, value: formatMoney(n, 'CNY') });
    }
  }
  return { balance: total.value, currency: 'CNY', detail, note: '数据来自讯飞云 CLI（xfyun maas account balance）' };
}

// ─────────────────────────── 各家适配器 ───────────────────────────

/**
 * 每家平台的查询方式（前 6 家已于 2026-12-28 用真实账号实测通过；
 * 百炼 / 星火 为 2026-12-28 新增：百炼走阿里云 BSS OpenAPI，星火走讯飞云 CLI）。
 * 每个适配器接收 (apiKey, fetchImpl, helpers)，返回 { balance, currency, detail, note }。
 */
export const ADAPTERS = {
  /** DeepSeek 官方：GET /user/balance */
  async deepseek(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://api.deepseek.com/user/balance', apiKey);
    const infos = Array.isArray(json.balance_infos) ? json.balance_infos : [];
    if (infos.length === 0) throw new QueryError('返回中没有余额信息（balance_infos 为空）');
    const primary = infos.find((i) => String(i.currency || '').toUpperCase() === 'CNY') || infos[0];
    const currency = String(primary.currency || 'CNY').toUpperCase();
    const balance = requireBalance(primary.total_balance);
    const detail = [
      { label: '充值余额', value: formatMoney(primary.topped_up_balance, currency) },
      { label: '赠送余额', value: formatMoney(primary.granted_balance, currency) },
    ];
    for (const extra of infos) {
      if (extra === primary) continue;
      const cur = String(extra.currency || '').toUpperCase();
      detail.push({ label: `${cur || '其他币种'} 余额`, value: formatMoney(extra.total_balance, cur || currency) });
    }
    const note = json.is_available === false ? '账户当前不可用（可能余额不足）' : '';
    return { balance, currency, detail, note };
  },

  /** Kimi / Moonshot：GET /v1/users/me/balance */
  async moonshot(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://api.moonshot.cn/v1/users/me/balance', apiKey);
    const d = json.data;
    if (json.code !== 0 || !d || typeof d !== 'object') {
      throw new QueryError(pickUpstreamMessage(json) || '返回中没有余额信息');
    }
    const balance = requireBalance(d.available_balance);
    const detail = [
      { label: '现金余额', value: formatMoney(d.cash_balance, 'CNY') },
      { label: '代金券余额', value: formatMoney(d.voucher_balance, 'CNY') },
    ];
    return { balance, currency: 'CNY', detail };
  },

  /** 智谱 GLM：GET /api/biz/account/query-customer-account-report */
  async zhipu(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://open.bigmodel.cn/api/biz/account/query-customer-account-report', apiKey);
    const d = json.data;
    if (json.code !== 200 || !d || typeof d !== 'object') {
      throw new QueryError(pickUpstreamMessage(json) || '返回中没有余额信息');
    }
    const balance = requireBalance(d.availableBalance !== undefined && d.availableBalance !== null ? d.availableBalance : d.balance);
    const detail = [
      { label: '充值余额', value: formatMoney(d.rechargeAmount, 'CNY') },
      { label: '赠送余额', value: formatMoney(d.giveAmount, 'CNY') },
      { label: '累计消费', value: formatMoney(d.totalSpendAmount, 'CNY') },
    ];
    const today = toNumber(d.todaySpendAmount);
    if (Number.isFinite(today)) detail.push({ label: '今日消费', value: formatMoney(today, 'CNY') });
    return { balance, currency: 'CNY', detail };
  },

  /** 阶跃星辰 StepFun：GET /v1/accounts */
  async stepfun(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://api.stepfun.com/v1/accounts', apiKey);
    const balance = requireBalance(json.balance);
    const typeText = json.type === 'prepaid' ? '预付费' : json.type === 'postpaid' ? '后付费' : String(json.type || '—');
    const detail = [
      { label: '充值余额', value: formatMoney(json.total_cash_balance, 'CNY') },
      { label: '赠送余额', value: formatMoney(json.total_voucher_balance, 'CNY') },
      { label: '账户类型', value: typeText },
    ];
    return { balance, currency: 'CNY', detail };
  },

  /** MiniMax（国内站）：GET /account/query_balance */
  async minimax(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://api.minimaxi.com/account/query_balance', apiKey);
    const resp = json.base_resp;
    if (resp && typeof resp === 'object' && resp.status_code !== undefined && Number(resp.status_code) !== 0) {
      throw new QueryError(resp.status_msg || `MiniMax 返回错误码 ${resp.status_code}`);
    }
    const balance = requireBalance(json.available_amount);
    const detail = [
      { label: '现金余额', value: formatMoney(json.cash_balance, 'CNY') },
      { label: '代金券余额', value: formatMoney(json.voucher_balance, 'CNY') },
    ];
    const owed = toNumber(json.owed_amount);
    if (Number.isFinite(owed) && owed > 0) detail.push({ label: '欠费金额', value: formatMoney(owed, 'CNY') });
    return { balance, currency: 'CNY', detail };
  },

  /** PanghuAI（v7cn.cn）：GET /v1/account */
  async panghu(apiKey, fetchImpl = fetch) {
    const json = await requestJson(fetchImpl, 'https://api.v7cn.cn/v1/account', apiKey);
    const wallet = json.balance && typeof json.balance === 'object' ? json.balance : null;
    if (!wallet) throw new QueryError(pickUpstreamMessage(json) || '返回中没有余额信息');
    const balance = requireBalance(wallet.wallet);
    const currency = String(wallet.unit || 'USD').toUpperCase();
    const detail = [];
    const frozen = toNumber(wallet.frozen);
    if (Number.isFinite(frozen)) detail.push({ label: '冻结金额', value: formatMoney(frozen, currency) });
    if (json.today && typeof json.today === 'object') {
      const cost = toNumber(json.today.cost);
      if (Number.isFinite(cost)) detail.push({ label: '今日消费', value: formatMoney(cost, currency) });
      const actual = toNumber(json.today.actual_cost);
      if (Number.isFinite(actual)) detail.push({ label: '今日实际扣费', value: formatMoney(actual, currency) });
    }
    const note = currency === 'USD' ? 'PanghuAI 钱包以美元计价' : '';
    return { balance, currency, detail, note };
  },

  /** 雨云 AI 大模型（New API 网关）：GET /api/usage/token/ + GET /api/status */
  async rainyun(apiKey, fetchImpl = fetch) {
    return queryNewApiGateway('https://ai.rainyun.com', apiKey, fetchImpl);
  },

  /**
   * 阿里云百炼：用阿里云 RAM AccessKey 调 BSS OpenAPI。
   * 资金账户可用金：GetFundAccountAvailableAmount（Version 2023-09-30）
   * 代金券余额：QueryCashCoupons（Version 2017-12-14，需要 bss:DescribeCoupons）
   */
  async aliyun(_apiKey, fetchImpl = fetch, helpers = {}) {
    const credentials = helpers.credentials || {};
    const ak = String(credentials.ALIBABA_CLOUD_ACCESS_KEY_ID || '').trim();
    const sk = String(credentials.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '').trim();
    if (!ak || !sk) throw new SetupRequiredError(CATALOG.aliyun.setupMessage, { setupUrl: CATALOG.aliyun.setupUrl });

    const fund = await callAliyun(fetchImpl, credentials, 'GetFundAccountAvailableAmount', BSS_VERSION_FUND_ACCOUNT, {});
    const cash = requireBalance(fund.AvailableAmount, '阿里云余额响应缺少有效的 AvailableAmount');
    const currency = String(fund.Currency || 'CNY').toUpperCase();
    if (!['CNY', 'USD', 'EUR'].includes(currency)) throw new QueryError(`阿里云返回了不支持的币种：${currency}`);

    let summary = { usable: 0, usableCount: 0, other: 0, otherCount: 0, incompleteCount: 0, nearestExpiryMs: null };
    let couponFailed = false;
    try {
      const res = await callAliyun(fetchImpl, credentials, 'QueryCashCoupons', BSS_VERSION_CASH_COUPON, {});
      summary = summarizeAliyunCoupons(couponItemsOf(res), Date.now(), currency);
    } catch {
      couponFailed = true;
    }

    const balance = Math.round((cash + (couponFailed ? 0 : summary.usable)) * 100) / 100;
    const detail = [{ label: '资金账户可用金', value: formatMoney(cash, currency) }];
    if (couponFailed) {
      detail.push({ label: '可用代金券', value: '查询失败' });
    } else {
      detail.push({
        label: summary.usableCount > 0 ? `百炼可用代金券（${summary.usableCount} 张）` : '百炼可用代金券',
        value: formatMoney(summary.usable, currency),
      });
      const expiry = formatCouponDate(summary.nearestExpiryMs);
      if (expiry) detail.push({ label: '最近代金券到期', value: expiry });
      if (summary.otherCount > 0) {
        detail.push({ label: `其他代金券（不适用于百炼，${summary.otherCount} 张）`, value: formatMoney(summary.other, currency) });
      }
      if (summary.incompleteCount > 0) {
        detail.push({ label: `代金券信息不完整（${summary.incompleteCount} 张，未计入）`, value: '—' });
      }
    }
    const notes = [];
    if (couponFailed) notes.push('代金券查询失败（需要 bss:DescribeCoupons 权限），仅显示资金账户可用金');
    else {
      if (summary.usableCount === 0) notes.push('没有适用于百炼按量付费的代金券');
      else notes.push('代金券已按券面适用产品/场景筛选，实际能否抵扣以阿里云控制台「费用与成本 → 卡券」为准');
      if (summary.otherCount > 0) notes.push(`另有 ${summary.otherCount} 张代金券适用产品/场景不匹配百炼，未计入`);
      if (summary.incompleteCount > 0) notes.push(`${summary.incompleteCount} 张代金券缺少适用产品或时间信息，未计入`);
    }
    const out = { balance, currency, detail };
    if (notes.length) out.note = notes.join('；');
    return out;
  },

  /**
   * 讯飞星辰 MaaS：执行 `xfyun maas account balance --json`（@xfyun/cli，需先 xfyun console login "<CLI令牌>"）。
   * 备注：本机未安装/未登录讯飞云 CLI，适配器的主流程用手工构造的 CLI 输出做了单元测试，尚未用真实账号实测。
   */
  async xfyun(_apiKey, _fetchImpl = fetch, helpers = {}) {
    const runCli = typeof helpers.runCli === 'function' ? helpers.runCli : defaultRunXfyunCli;
    let res;
    try {
      res = await runCli(['maas', 'account', 'balance', '--json']);
    } catch (err) {
      const code = err && err.code;
      const text = `${err && err.message ? err.message : ''} ${err && err.stdout ? err.stdout : ''} ${err && err.stderr ? err.stderr : ''}`;
      if (code === 'CLI_MISSING' || code === 'ENOENT') {
        throw new SetupRequiredError(CATALOG.xfyun.setupMessage, { setupUrl: CATALOG.xfyun.setupUrl });
      }
      if (code === 'CLI_NOT_LOGGED_IN' || code === 3 || /未登录|登录|令牌|token|认证|auth/i.test(text)) {
        throw new SetupRequiredError(CATALOG.xfyun.setupMessage, { setupUrl: CATALOG.xfyun.setupUrl });
      }
      if (code === 'ETIMEDOUT' || (err && err.killed)) throw new QueryError(`讯飞云 CLI 执行超时（${Math.round(QUERY_TIMEOUT_MS / 1000)} 秒）`);
      throw new QueryError(`讯飞云 CLI 执行失败：${String((err && err.message) || err).slice(0, 120)}`);
    }

    const parsed = parseXfyunCliOutput(res && res.stdout !== undefined ? res.stdout : res);
    if (parsed.ok === false) {
      const errMsg = (parsed.error && typeof parsed.error === 'object' ? (parsed.error.message || parsed.error.code) : parsed.error) || parsed.message || '未知错误';
      if (/登录|令牌|token|认证|auth/i.test(String(errMsg))) {
        throw new SetupRequiredError(CATALOG.xfyun.setupMessage, { setupUrl: CATALOG.xfyun.setupUrl });
      }
      throw new QueryError(`讯飞云 CLI 返回错误：${String(errMsg).slice(0, 120)}`);
    }
    return parseXfyunBalance(parsed.data !== undefined ? parsed.data : parsed);
  },
};

/** 手动记录余额的规范化结果。 */
function manualResult(id, meta, manual, fetchedAt) {
  const currency = String(manual.currency || 'CNY').toUpperCase();
  const balance = Number(manual.balance);
  return {
    ok: true,
    provider: id,
    ...meta,
    status: 'ok',
    balance,
    currency,
    display: formatMoney(balance, currency),
    detail: [
      { label: '余额来源', value: '手动记录' },
      { label: '记录时间', value: formatTime(manual.updatedAt) },
    ],
    note: '手动记录的余额（对照控制台填写），不会自动从平台更新',
    message: '',
    manual: true,
    manualUpdatedAt: manual.updatedAt || 0,
    fetchedAt,
  };
}

/**
 * 查询一个服务商的余额，永远返回规范化结果（不抛异常）。
 *
 * @param {object} opts
 * @param {string} opts.providerId
 * @param {string} [opts.apiKey]        服务商 API Key（仅 credentialMode='api-key' 的适配器需要）
 * @param {string} [opts.apiKeyEnv]
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.now]
 * @param {{balance:number,currency:string,updatedAt:number}|null} [opts.manual] 手动记录的余额
 * @param {Record<string,string>} [opts.credentials] 额外凭据（阿里云 AK/SK 等）
 * @param {Function} [opts.runCli]      测试注入：模拟执行讯飞云 CLI
 */
export async function queryProviderBalance({
  providerId, apiKey = '', apiKeyEnv = '', fetchImpl = fetch, now = Date.now,
  manual = null, credentials = null, runCli = null,
}) {
  const id = String(providerId || '').trim();
  const fetchedAt = now();
  const entry = Object.prototype.hasOwnProperty.call(CATALOG, id) ? CATALOG[id] : null;

  if (!entry) {
    return {
      ok: true,
      provider: id,
      label: id,
      title: id,
      status: 'unknown',
      detail: [],
      message: '这个服务商不在内置的余额查询列表里，插件暂时不知道怎样查询它的余额。',
      consoleUrl: '',
      fetchedAt,
    };
  }

  const meta = { label: entry.label, title: entry.title, consoleUrl: entry.consoleUrl || '' };
  if (entry.setupUrl) meta.setupUrl = entry.setupUrl;
  const adapter = entry.adapter ? ADAPTERS[entry.adapter] : null;
  const hasManual = Boolean(manual && Number.isFinite(Number(manual.balance)));

  if (typeof adapter !== 'function') {
    if (hasManual) return manualResult(id, meta, manual, fetchedAt);
    return {
      ok: true,
      provider: id,
      ...meta,
      status: 'unsupported',
      detail: [],
      message: entry.reason || '该平台未提供 API 余额查询接口，请到控制台查看。',
      fetchedAt,
    };
  }

  const mode = entry.credentialMode || 'api-key';
  const key = String(apiKey || '').trim();
  if (mode === 'api-key' && !key) {
    return {
      ok: true,
      provider: id,
      ...meta,
      status: 'no-key',
      detail: [],
      message: `没有找到 ${apiKeyEnv || entry.env || 'API Key'}，请先在 DSH「设置 → 模型」里确认该服务商的 API Key 已配置。`,
      fetchedAt,
    };
  }

  try {
    const out = await adapter(key, fetchImpl, {
      credentials: credentials || {},
      runCli,
      now,
    });
    const currency = String(out.currency || 'CNY').toUpperCase();
    return {
      ok: true,
      provider: id,
      ...meta,
      status: 'ok',
      balance: out.balance,
      currency,
      display: formatMoney(out.balance, currency),
      detail: Array.isArray(out.detail) ? out.detail : [],
      note: [out.note, entry.note].filter(Boolean).join('；'),
      message: '',
      fetchedAt,
    };
  } catch (err) {
    if (err instanceof SetupRequiredError) {
      return {
        ok: true,
        provider: id,
        ...meta,
        ...(err.setupUrl ? { setupUrl: err.setupUrl } : {}),
        status: 'needs-setup',
        detail: [],
        message: err.message,
        fetchedAt,
      };
    }
    const message = err instanceof QueryError ? err.message : `查询失败：${(err && err.message) || String(err)}`;
    return {
      ok: true,
      provider: id,
      ...meta,
      status: 'error',
      detail: [],
      message,
      fetchedAt,
    };
  }
}

export { ALIYUN_CRED_KEYS };