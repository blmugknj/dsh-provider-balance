import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatMoney, queryProviderBalance, ADAPTERS,
  signAliyunRequest, parseXfyunBalance, ALIYUN_BALANCE_URL, xfyunCliCandidateDirs, summarizeAliyunCoupons,
} from '../lib/balance.js';
import { CATALOG, HIDDEN_PROVIDERS } from '../lib/catalog.js';
import { BalanceService, findProviderConfig, findAdvisorTarget, unwrapVolatile } from '../lib/balance-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, '..');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function mockFetch(expectedUrl, body, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    assert.equal(url, expectedUrl);
    assert.match(init.headers.Authorization, /^Bearer /);
    return jsonResponse(body, status);
  };
  fn.calls = calls;
  return fn;
}

test('formatMoney formats CNY / USD / tiny values', () => {
  assert.equal(formatMoney(13.251691, 'CNY'), '¥13.25');
  assert.equal(formatMoney(0, 'CNY'), '¥0.00');
  assert.equal(formatMoney('15.00', 'CNY'), '¥15.00');
  assert.equal(formatMoney(12.7659104, 'USD'), '$12.77');
  assert.equal(formatMoney(0.0041, 'CNY'), '¥0.0041');
  assert.equal(formatMoney(1.5, 'EUR'), '€1.50');
  assert.equal(formatMoney(undefined, 'CNY'), '—');
});

test('DeepSeek adapter parses official /user/balance payload', async () => {
  const fetchImpl = mockFetch('https://api.deepseek.com/user/balance', {
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '17.30', granted_balance: '0.00', topped_up_balance: '17.30' }],
  });
  const out = await ADAPTERS.deepseek('demo-key', fetchImpl);
  assert.equal(out.balance, 17.3);
  assert.equal(out.currency, 'CNY');
  assert.deepEqual(out.detail, [
    { label: '充值余额', value: '¥17.30' },
    { label: '赠送余额', value: '¥0.00' },
  ]);
  assert.equal(fetchImpl.calls.length, 1);
});

test('Moonshot/Kimi adapter parses /v1/users/me/balance payload', async () => {
  const fetchImpl = mockFetch('https://api.moonshot.cn/v1/users/me/balance', {
    code: 0,
    data: { available_balance: 13.251691, voucher_balance: 13.251691, cash_balance: 0 },
    status: true,
  });
  const out = await ADAPTERS.moonshot('demo-key', fetchImpl);
  assert.equal(out.balance, 13.251691);
  assert.equal(out.currency, 'CNY');
  assert.deepEqual(out.detail, [
    { label: '现金余额', value: '¥0.00' },
    { label: '代金券余额', value: '¥13.25' },
  ]);
});

test('Zhipu adapter parses account report payload, including 0E-9 style numbers', async () => {
  const raw = '{"code":200,"msg":"操作成功","data":{"balance":0E-9,"rechargeAmount":0.000000,"giveAmount":0.000000,"totalSpendAmount":0E-9,"todaySpendAmount":null,"availableBalance":0E-9,"frozenBalance":0E-9,"creditBalance":null},"success":true}';
  const fetchImpl = mockFetch('https://open.bigmodel.cn/api/biz/account/query-customer-account-report', raw);
  const out = await ADAPTERS.zhipu('demo-key', fetchImpl);
  assert.equal(out.balance, 0);
  assert.equal(out.currency, 'CNY');
  assert.deepEqual(out.detail, [
    { label: '充值余额', value: '¥0.00' },
    { label: '赠送余额', value: '¥0.00' },
    { label: '累计消费', value: '¥0.00' },
  ]);
});

test('Zhipu adapter throws readable error when upstream code is not 200', async () => {
  const fetchImpl = mockFetch('https://open.bigmodel.cn/api/biz/account/query-customer-account-report', { code: 401, msg: '令牌无效', data: null });
  await assert.rejects(() => ADAPTERS.zhipu('bad-key', fetchImpl), /令牌无效/);
});

test('StepFun adapter parses /v1/accounts payload', async () => {
  const fetchImpl = mockFetch('https://api.stepfun.com/v1/accounts', {
    object: 'account', type: 'prepaid', balance: 14.99, total_cash_balance: 0.0, total_voucher_balance: 14.99,
  });
  const out = await ADAPTERS.stepfun('demo', fetchImpl);
  assert.equal(out.balance, 14.99);
  assert.deepEqual(out.detail, [
    { label: '充值余额', value: '¥0.00' },
    { label: '赠送余额', value: '¥14.99' },
    { label: '账户类型', value: '预付费' },
  ]);
});

test('MiniMax adapter parses /account/query_balance payload', async () => {
  const fetchImpl = mockFetch('https://api.minimaxi.com/account/query_balance', {
    available_amount: '15.00', cash_balance: '0.00', voucher_balance: '15.00', credit_balance: '0.00', owed_amount: '0.00',
    base_resp: { status_code: 0, status_msg: 'success' },
  });
  const out = await ADAPTERS.minimax('demo', fetchImpl);
  assert.equal(out.balance, 15);
  assert.deepEqual(out.detail, [
    { label: '现金余额', value: '¥0.00' },
    { label: '代金券余额', value: '¥15.00' },
  ]);
});

test('MiniMax adapter surfaces base_resp error', async () => {
  const fetchImpl = mockFetch('https://api.minimaxi.com/account/query_balance', {
    base_resp: { status_code: 1004, status_msg: 'authorization failed' },
  });
  await assert.rejects(() => ADAPTERS.minimax('bad', fetchImpl), /authorization failed/);
});

test('Panghu adapter parses /v1/account payload in USD', async () => {
  const fetchImpl = mockFetch('https://api.v7cn.cn/v1/account', {
    object: 'account.summary',
    balance: { wallet: 12.7659104, frozen: 0, unit: 'USD' },
    today: { cost: 0.4231088, actual_cost: 0.6346632 },
  });
  const out = await ADAPTERS.panghu('demo', fetchImpl);
  assert.equal(out.currency, 'USD');
  assert.equal(out.balance, 12.7659104);
  assert.equal(out.note, 'PanghuAI 钱包以美元计价');
  assert.equal(out.detail[0].value, '$0.00');
});

test('queryProviderBalance returns normalized ok result', async () => {
  const fetchImpl = async () => jsonResponse({
    code: 0, data: { available_balance: 13.251691, voucher_balance: 13.251691, cash_balance: 0 }, status: true,
  });
  const r = await queryProviderBalance({ providerId: 'kimi', apiKey: 'x-key', apiKeyEnv: 'KIMI_API_KEY', fetchImpl, now: () => 1234 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'ok');
  assert.equal(r.label, 'Kimi');
  assert.equal(r.display, '¥13.25');
  assert.equal(r.fetchedAt, 1234);
  assert.equal(r.currency, 'CNY');
});

test('queryProviderBalance marks platforms without a balance API as unsupported and never fetches', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; return jsonResponse({}); };
  for (const id of ['siliconflow', 'teleai', 'sensenova', 'ant-maas']) {
    const r = await queryProviderBalance({ providerId: id, apiKey: 'x-key', fetchImpl });
    assert.equal(r.status, 'unsupported', id);
    assert.equal(r.label, CATALOG[id].label);
    assert.ok(r.message.length > 10, id);
    assert.match(r.consoleUrl, /^https:\/\//, id);
    assert.equal(r.detail.length, 0);
  }
  assert.equal(called, 0);
});

test('aliyun / xfyun report needs-setup (with guidance) instead of unsupported when not configured', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; return jsonResponse({}); };
  const aliyun = await queryProviderBalance({ providerId: 'aliyun', apiKey: 'x-key', fetchImpl, credentials: {} });
  assert.equal(aliyun.status, 'needs-setup');
  assert.match(aliyun.message, /ALIBABA_CLOUD_ACCESS_KEY_ID/);
  assert.match(aliyun.setupUrl, /^https:\/\//);
  assert.equal(called, 0);

  const xfyun = await queryProviderBalance({
    providerId: 'xfyun', apiKey: 'x-key', fetchImpl,
    runCli: async () => { throw Object.assign(new Error('未检测到讯飞云 CLI'), { code: 'CLI_MISSING' }); },
  });
  assert.equal(xfyun.status, 'needs-setup');
  assert.match(xfyun.message, /xfyun console login/);
  assert.match(xfyun.setupUrl, /^https:\/\//);
  assert.equal(called, 0);
});

test('Aliyun ACS3 signature request has the expected shape', () => {
  const signed = signAliyunRequest({
    accessKeyId: 'AKID_DEMO', accessKeySecret: 'SECRET_DEMO',
    action: 'GetFundAccountAvailableAmount', version: '2023-09-30', params: {},
    now: new Date('2026-12-28T06:00:00.000Z'), nonce: 'nonce-1',
  });
  assert.equal(signed.method, 'POST');
  assert.equal(signed.body, '');
  assert.equal(signed.query, '');
  assert.equal(new URL(ALIYUN_BALANCE_URL).host, 'business.aliyuncs.com');
  assert.equal(signed.headers['x-acs-action'], 'GetFundAccountAvailableAmount');
  assert.equal(signed.headers['x-acs-version'], '2023-09-30');
  assert.equal(signed.headers['x-acs-date'], '2026-12-28T06:00:00Z');
  assert.equal(signed.headers['x-acs-signature-nonce'], 'nonce-1');
  assert.match(signed.headers.Authorization, /^ACS3-HMAC-SHA256 Credential=AKID_DEMO,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=[0-9a-f]{64}$/);
});

test('Aliyun adapter sums fund account balance and available cash coupons', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.match(init.headers.Authorization, /^ACS3-HMAC-SHA256 Credential=AKID_DEMO,/);
    assert.equal(init.method, 'POST');
    assert.equal(init.body, '');
    const action = init.headers['x-acs-action'];
    if (action === 'GetFundAccountAvailableAmount') {
      assert.equal(url, 'https://business.aliyuncs.com/');
      return jsonResponse({ Success: true, Code: 'Success', AvailableAmount: '100.50', Currency: 'CNY' });
    }
    if (action === 'QueryCashCoupons') {
      assert.equal(init.headers['x-acs-version'], '2017-12-14');
      return jsonResponse({
        Success: true, Code: 'Success',
        Data: {
          TotalCount: 3,
          CashCoupon: [
            { Status: 'Available', Balance: '20.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00', ApplicableProducts: '通用', ApplicableScenarios: '阿里云按量付费账单' },
            { Status: 'AvailableToUse', Balance: '5.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00', ApplicableProducts: '通用', ApplicableScenarios: '阿里云按量付费账单' },
            { Status: 'Used', Balance: '30.00', Currency: 'CNY' },
          ],
        },
      });
    }
    throw new Error('unexpected action: ' + action);
  };
  const r = await queryProviderBalance({
    providerId: 'aliyun', apiKey: '', fetchImpl,
    credentials: { ALIBABA_CLOUD_ACCESS_KEY_ID: 'AKID_DEMO', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'SECRET_DEMO' },
    now: () => 1000,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.balance, 125.5);
  assert.equal(r.currency, 'CNY');
  assert.equal(r.display, '¥125.50');
  assert.deepEqual(r.detail, [
    { label: '资金账户可用金', value: '¥100.50' },
    { label: '百炼可用代金券（2 张）', value: '¥25.00' },
    { label: '最近代金券到期', value: '2099-12-31' },
  ]);
  assert.equal(calls.length, 2);
});

test('Aliyun adapter excludes coupons whose product/scenario do not cover Bailian', async () => {
  const fetchImpl = async (url, init) => {
    const action = init.headers['x-acs-action'];
    if (action === 'GetFundAccountAvailableAmount') {
      return jsonResponse({ Success: true, Code: 'Success', AvailableAmount: '10.00', Currency: 'CNY' });
    }
    if (action === 'QueryCashCoupons') {
      return jsonResponse({
        Success: true, Code: 'Success',
        Data: {
          TotalCount: 4,
          CashCoupon: [
            { CashCouponId: 1, Status: 'Available', Balance: '50.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00', ApplicableProducts: '云服务器ECS', ApplicableScenarios: '阿里云新购' },
            { CashCouponId: 2, Status: 'Available', Balance: '50.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00', ApplicableProducts: '百炼', ApplicableScenarios: '阿里云新购' },
            { CashCouponId: 3, Status: 'Available', Balance: '8.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00', ApplicableProducts: '阿里云百炼', ApplicableScenarios: '阿里云按量付费账单' },
            { CashCouponId: 4, Status: 'Available', Balance: '99.00', Currency: 'CNY', ExpiryTime: '2099-12-31 23:59:59', EffectiveTime: '2026-01-01 00:00:00' },
          ],
        },
      });
    }
    throw new Error('unexpected action: ' + action);
  };
  const r = await queryProviderBalance({
    providerId: 'aliyun', apiKey: '', fetchImpl,
    credentials: { ALIBABA_CLOUD_ACCESS_KEY_ID: 'AKID_DEMO', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'SECRET_DEMO' },
    now: () => 1000,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.balance, 18);
  assert.equal(r.display, '¥18.00');
  assert.deepEqual(r.detail, [
    { label: '资金账户可用金', value: '¥10.00' },
    { label: '百炼可用代金券（1 张）', value: '¥8.00' },
    { label: '最近代金券到期', value: '2099-12-31' },
    { label: '其他代金券（不适用于百炼，2 张）', value: '¥100.00' },
    { label: '代金券信息不完整（1 张，未计入）', value: '—' },
  ]);
  assert.match(r.note, /不匹配百炼，未计入/);
  assert.match(r.note, /缺少适用产品或时间信息，未计入/);
});

test('Aliyun coupon scope matching honors parenthetical exclusions and expiry', () => {
  const now = Date.parse('2026-12-28T00:00:00Z');
  const summary = summarizeAliyunCoupons([
    { CashCouponId: 1, Status: 'Available', Balance: '10.00', Currency: 'CNY', EffectiveTime: '2026-01-01 00:00:00', ExpiryTime: '2099-01-01 00:00:00', ApplicableProducts: '通用（不含百炼）', ApplicableScenarios: '阿里云按量付费账单' },
    { CashCouponId: 2, Status: 'Available', Balance: '20.00', Currency: 'CNY', EffectiveTime: '2026-01-01 00:00:00', ExpiryTime: '2026-01-01 00:00:00', ApplicableProducts: '通用', ApplicableScenarios: '阿里云按量付费账单' },
    { CashCouponId: 3, Status: 'Available', Balance: '30.00', Currency: 'CNY', EffectiveTime: '2026-01-01 00:00:00', ExpiryTime: '2099-01-01 00:00:00', ApplicableProducts: '通用', ApplicableScenarios: '阿里云按量付费账单' },
  ], now, 'CNY');
  assert.equal(summary.usable, 30);
  assert.equal(summary.usableCount, 1);
  assert.equal(summary.otherCount, 1);
  assert.equal(summary.other, 10);
  assert.equal(summary.incompleteCount, 0);
  assert.equal(summary.nearestExpiryMs, Date.parse('2099-01-01T00:00:00+08:00'));
});

test('Aliyun adapter keeps fund balance when coupon query is denied', async () => {
  let couponCalled = 0;
  const fetchImpl = async (url, init) => {
    if (init.headers['x-acs-action'] === 'GetFundAccountAvailableAmount') {
      return jsonResponse({ Success: true, Code: 'Success', AvailableAmount: 66.6, Currency: 'CNY' });
    }
    couponCalled++;
    return jsonResponse({ Code: 'Forbidden.RAM', Message: 'no permission' }, 403);
  };
  const out = await ADAPTERS.aliyun('', fetchImpl, {
    credentials: { ALIBABA_CLOUD_ACCESS_KEY_ID: 'AK', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'SK' },
  });
  assert.equal(couponCalled, 1);
  assert.equal(out.balance, 66.6);
  assert.deepEqual(out.detail, [
    { label: '资金账户可用金', value: '¥66.60' },
    { label: '可用代金券', value: '查询失败' },
  ]);
  assert.match(out.note, /代金券查询失败/);
});

test('Xfyun CLI adapter invokes xfyun maas account balance and parses envelope', async () => {
  const seen = [];
  const runCli = async (args) => {
    seen.push(args);
    return { stdout: JSON.stringify({ ok: true, status: 'completed', data: { balance: '26.80', cashBalance: '20.00', giftBalance: '6.80' }, error: null }), stderr: '' };
  };
  const r = await queryProviderBalance({ providerId: 'xfyun', apiKey: '', fetchImpl: async () => { throw new Error('should not fetch'); }, runCli, now: () => 2000 });
  assert.deepEqual(seen, [['maas', 'account', 'balance', '--json']]);
  assert.equal(r.status, 'ok');
  assert.equal(r.balance, 26.8);
  assert.equal(r.display, '¥26.80');
  assert.deepEqual(r.detail, [
    { label: '现金余额', value: '¥20.00' },
    { label: '赠送余额', value: '¥6.80' },
  ]);
  assert.match(r.note, /讯飞云 CLI/);
});

test('Xfyun CLI adapter maps login/auth failures to needs-setup', async () => {
  const runCli = async () => { throw Object.assign(new Error('未登录'), { code: 3 }); };
  const r = await queryProviderBalance({ providerId: 'xfyun', apiKey: '', fetchImpl: async () => jsonResponse({}), runCli });
  assert.equal(r.status, 'needs-setup');
  assert.match(r.message, /xfyun console login/);

  const runCliEnvErr = async () => ({ stdout: JSON.stringify({ ok: false, status: 'user_action_required', error: { code: 'TOKEN_EXPIRED', message: '令牌已失效，请重新登录' } }) });
  const r2 = await queryProviderBalance({ providerId: 'xfyun', apiKey: '', fetchImpl: async () => jsonResponse({}), runCli: runCliEnvErr });
  assert.equal(r2.status, 'needs-setup');
});

test('parseXfyunBalance accepts alternate field names and rejects empty data', () => {
  const out = parseXfyunBalance({ availableAmount: 9.9, totalBalance: 12.5 });
  assert.equal(out.balance, 9.9);
  assert.equal(out.detail[0].label, '账户总余额');
  assert.throws(() => parseXfyunBalance({ note: 'nothing' }), /没有可解析的余额字段/);
  assert.throws(() => parseXfyunBalance(null), /没有可解析的余额字段/);
});

test('manual balance overrides unsupported status and keeps console link', async () => {
  const r = await queryProviderBalance({
    providerId: 'siliconflow', apiKey: 'x-key', fetchImpl: async () => { throw new Error('should not fetch'); },
    manual: { balance: 88.8, currency: 'CNY', updatedAt: Date.UTC(2026, 11, 28, 6, 30) }, now: () => 5555,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.balance, 88.8);
  assert.equal(r.display, '¥88.80');
  assert.equal(r.manual, true);
  assert.equal(r.fetchedAt, 5555);
  assert.equal(r.detail[0].value, '手动记录');
  assert.match(r.consoleUrl, /^https:\/\//);
  assert.match(r.note, /手动记录/);
});

test('queryProviderBalance reports no-key without calling upstream', async () => {
  let called = 0;
  const r = await queryProviderBalance({ providerId: 'deepseek-official', apiKey: '', apiKeyEnv: 'DEEPSEEK_API_KEY', fetchImpl: async () => { called++; return jsonResponse({}); } });
  assert.equal(r.status, 'no-key');
  assert.match(r.message, /DEEPSEEK_API_KEY/);
  assert.equal(called, 0);
});

test('panghu console link points to the working keys page', () => {
  assert.equal(CATALOG.panghu.consoleUrl, 'https://chaxun.fusrx.cn/keys');
  // 胖虎 DeepSeek 通道与 panghu 同网关同余额接口，使用自己的 API Key
  assert.equal(CATALOG['panghu-deepseek'].adapter, 'panghu');
  assert.equal(CATALOG['panghu-deepseek'].env, 'PANGHU_DEEPSEEK_API_KEY');
  assert.equal(CATALOG['panghu-deepseek'].consoleUrl, CATALOG.panghu.consoleUrl);
  // 官方 API Key 接口不返回套餐余额，浮层需注明只显示钱包余额
  assert.match(CATALOG.panghu.note, /钱包余额.*套餐余额/);
  assert.match(CATALOG['panghu-deepseek'].note, /钱包余额.*套餐余额/);
});

test('queryProviderBalance reports unknown provider', async () => {
  const r = await queryProviderBalance({ providerId: 'mystery', apiKey: 'x-key', fetchImpl: async () => jsonResponse({}) });
  assert.equal(r.status, 'unknown');
  assert.equal(r.provider, 'mystery');
  assert.equal(r.ok, true);
});

test('queryProviderBalance turns HTTP errors into readable messages', async () => {
  const r401 = await queryProviderBalance({ providerId: 'kimi', apiKey: 'bad', fetchImpl: async () => jsonResponse({ message: 'Invalid Authentication' }, 401) });
  assert.equal(r401.status, 'error');
  assert.match(r401.message, /API Key 无效或无权限（HTTP 401）/);

  const r410 = await queryProviderBalance({ providerId: 'kimi', apiKey: 'sk', fetchImpl: async () => jsonResponse({ message: 'deprecated' }, 410) });
  assert.match(r410.message, /接口已下线（HTTP 410）/);

  const rHtml = await queryProviderBalance({ providerId: 'kimi', apiKey: 'sk', fetchImpl: async () => jsonResponse('<html>bad gateway</html>', 502) });
  assert.match(rHtml.message, /HTTP 502/);
});

test('queryProviderBalance handles network failures and timeouts', async () => {
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  const r1 = await queryProviderBalance({ providerId: 'kimi', apiKey: 'sk', fetchImpl: async () => { throw timeout; } });
  assert.equal(r1.status, 'error');
  assert.match(r1.message, /请求超时/);

  const offline = new Error('fetch failed');
  offline.cause = { code: 'ENOTFOUND' };
  const r2 = await queryProviderBalance({ providerId: 'kimi', apiKey: 'sk', fetchImpl: async () => { throw offline; } });
  assert.match(r2.message, /网络请求失败（ENOTFOUND）/);
});

test('catalog contains every non-hidden provider in the desktop profile', () => {
  const expected = [
    'zhipu', 'xfyun', 'sensenova', 'ark', 'doubao-cloud', 'kimi', 'siliconflow', 'teleai', 'aliyun',
    'minimax', 'stepfun', 'panghu', 'panghu-deepseek', 'rainyun', 'ant-maas', 'deepseek-official', 'deepseek-account',
  ];
  for (const id of expected) {
    const covered = Object.prototype.hasOwnProperty.call(CATALOG, id) || HIDDEN_PROVIDERS.includes(id);
    assert.ok(covered, `provider ${id} should be covered by catalog or HIDDEN_PROVIDERS`);
  }
  for (const id of ['ark', 'doubao-cloud', 'workbuddy', 'workbuddy-global']) {
    assert.ok(HIDDEN_PROVIDERS.includes(id));
    assert.equal(Object.prototype.hasOwnProperty.call(CATALOG, id), false);
  }
  // 查询型服务商都必须有 env 和 adapter；不支持型必须有 reason
  for (const [id, entry] of Object.entries(CATALOG)) {
    assert.ok(entry.label && entry.title && entry.env, `${id} meta`);
    assert.ok(Boolean(entry.adapter) || Boolean(entry.reason), `${id} adapter or reason`);
  }
  assert.equal(CATALOG.aliyun.adapter, 'aliyun');
  assert.equal(CATALOG.aliyun.credentialMode, 'extra');
  assert.ok(CATALOG.aliyun.extraCreds.includes('ALIBABA_CLOUD_ACCESS_KEY_ID'));
  assert.equal(CATALOG.xfyun.adapter, 'xfyun');
  assert.equal(CATALOG.xfyun.credentialMode, 'cli');
  assert.equal(CATALOG.sensenova.adapter, undefined);
  assert.equal(CATALOG['ant-maas'].adapter, undefined);
  assert.equal(CATALOG.siliconflow.adapter, undefined);
  assert.equal(CATALOG.teleai.adapter, undefined);
  // DeepSeek 的两条入口（API 与 DSH 账号）共用同一个余额查询接口
  assert.equal(CATALOG['deepseek-official'].adapter, 'deepseek');
  assert.equal(CATALOG['deepseek-account'].adapter, 'deepseek');
  assert.equal(CATALOG['deepseek-account'].env, 'DEEPSEEK_API_KEY');
  assert.equal(CATALOG['deepseek-account'].consoleUrl, CATALOG['deepseek-official'].consoleUrl);
});

test('deepseek-account (DSH desktop account route) reuses the DeepSeek balance query', async () => {
  const fetchImpl = mockFetch('https://api.deepseek.com/user/balance', {
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '0.00', topped_up_balance: '12.34' }],
  });
  const r = await queryProviderBalance({ providerId: 'deepseek-account', apiKey: 'demo-key', fetchImpl });
  assert.equal(r.status, 'ok');
  assert.equal(r.provider, 'deepseek-account');
  assert.equal(r.label, 'DeepSeek');
  assert.equal(r.title, 'DeepSeek（账号）');
  assert.equal(r.display, '¥12.34');
  // 账号入口复用 API Key 查询，浮层需注明余额来源
  assert.match(r.note, /余额来源：已配置的 DeepSeek API Key/);
  assert.equal(fetchImpl.calls.length, 1);
});

test('unwrapVolatile + findProviderConfig read apiKeyEnv from llm-pi-ai and llm-deepseek entries', () => {
  const volatile = { [Symbol.for('cosmokit.volatile.write')]: true, get: () => ({ apiKeyEnv: 'ZHIZPU_ALT', displayName: 'GLM' }) };
  const entries = [
    { options: { id: 'llm-pi-ai' }, fiber: { state: 2, runtime: {}, effectiveConfig: { providers: { zhipu: volatile, kimi: { apiKeyEnv: 'KIMI_KEY', baseURL: 'https://api.moonshot.cn/v1' } } } } },
    { options: { id: 'llm-deepseek' }, fiber: { state: 2, runtime: {}, config: { apiKeyEnv: 'DS_KEY' } } },
    { options: { id: 'llm-pi-ai-2' }, fiber: { state: 1, runtime: null, effectiveConfig: { providers: { zhipu: { apiKeyEnv: 'NOPE' } } } } },
  ];
  assert.equal(unwrapVolatile(volatile).apiKeyEnv, 'ZHIZPU_ALT');
  assert.deepEqual(findProviderConfig(entries, 'zhipu'), { apiKeyEnv: 'ZHIZPU_ALT', displayName: 'GLM' });
  assert.deepEqual(findProviderConfig(entries, 'kimi'), { apiKeyEnv: 'KIMI_KEY', baseURL: 'https://api.moonshot.cn/v1' });
  assert.deepEqual(findProviderConfig(entries, 'deepseek-official'), { apiKeyEnv: 'DS_KEY', displayName: 'DeepSeek' });
  assert.deepEqual(findProviderConfig(null, 'kimi'), {});
});

test('findAdvisorTarget reads provider/model from the active advisor entry', () => {
  // 普通字符串
  const entries = [
    { options: { id: 'advisor' }, fiber: { state: 1, runtime: null, config: { provider: 'kimi', model: 'old' } } },
    { options: { id: 'advisor' }, fiber: { state: 2, runtime: {}, effectiveConfig: { provider: 'panghu', model: 'gpt-6.3-astra' } } },
  ];
  assert.deepEqual(findAdvisorTarget(entries), { provider: 'panghu', model: 'gpt-6.3-astra' });
  // volatile { get() } 引用（dsh-advisor 的真实运行时形态）
  const volatileEntries = [
    { options: { id: 'advisor' }, fiber: { state: 2, runtime: {}, effectiveConfig: { provider: { get: () => 'panghu' }, model: { get: () => 'gpt-6.3-astra' } } } },
  ];
  assert.deepEqual(findAdvisorTarget(volatileEntries), { provider: 'panghu', model: 'gpt-6.3-astra' });
  assert.deepEqual(findAdvisorTarget([]), { provider: '', model: '' });
  assert.deepEqual(findAdvisorTarget(null), { provider: '', model: '' });
});

test('BalanceService resolves credentials, caches results and honors force refresh', async () => {
  let clock = 10_000;
  let fetched = 0;
  const fetchImpl = async () => {
    fetched++;
    return jsonResponse({ code: 0, data: { available_balance: 8.5, cash_balance: 8.5, voucher_balance: 0 }, status: true });
  };
  const ctx = {
    get(name) {
      if (name === 'configEditor') {
        return {
          entries: () => [{
            options: { id: 'llm-pi-ai' },
            fiber: { state: 2, runtime: {}, effectiveConfig: { providers: { kimi: { apiKeyEnv: 'MY_KIMI_KEY' } } } },
          }],
        };
      }
      if (name === 'credentials') {
        return { resolve: async (n) => (n === 'MY_KIMI_KEY' ? { value: 'demo-from-credentials' } : undefined) };
      }
      return undefined;
    },
  };
  const svc = new BalanceService(ctx, { fetchImpl, now: () => clock, cacheTtlMs: 1000, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-a.json`) });

  const a = await svc.getBalance('kimi');
  assert.equal(a.status, 'ok');
  assert.equal(a.cached, false);
  assert.equal(fetched, 1);

  clock += 500;
  const b = await svc.getBalance('kimi');
  assert.equal(b.cached, true);
  assert.equal(fetched, 1);

  const c = await svc.getBalance('kimi', { force: true });
  assert.equal(c.cached, false);
  assert.equal(fetched, 2);

  clock += 1500;
  await svc.getBalance('kimi');
  assert.equal(fetched, 3);

  await assert.rejects(() => svc.getBalance(''), (err) => err.status === 400);
});

test('BalanceService reports no-key when credential is missing everywhere', async () => {
  const svc = new BalanceService({ get: () => undefined }, { fetchImpl: async () => { throw new Error('should not fetch'); }, cacheTtlMs: 0, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-b.json`) });
  const r = await svc.getBalance('zhipu');
  assert.equal(r.status, 'no-key');
  assert.match(r.message, /ZHIPU_API_KEY/);
});

test('BalanceService manual store: set, read, clear with atomic file', async () => {
  const manualPath = path.join(os.tmpdir(), `pb-test-${process.pid}-c.json`);
  try { fs.rmSync(manualPath, { force: true }); } catch { /* ignore */ }
  let clock = 50_000;
  const svc = new BalanceService({ get: () => undefined }, { fetchImpl: async () => { throw new Error('should not fetch'); }, now: () => clock, cacheTtlMs: 0, manualPath });

  const unsupported = await svc.getBalance('siliconflow');
  assert.equal(unsupported.status, 'unsupported');

  const saved = await svc.setManual('siliconflow', { balance: 12.345, currency: 'CNY' });
  assert.equal(saved.status, 'ok');
  assert.equal(saved.manual, true);
  assert.equal(saved.balance, 12.345);
  assert.equal(saved.display, '¥12.35');
  assert.equal(JSON.parse(fs.readFileSync(manualPath, 'utf8')).providers.siliconflow.currency, 'CNY');

  const again = await svc.getBalance('siliconflow');
  assert.equal(again.status, 'ok');
  assert.equal(again.manual, true);

  const cleared = await svc.clearManual('siliconflow');
  assert.equal(cleared.status, 'unsupported');

  await assert.rejects(() => svc.setManual('siliconflow', { balance: -1 }), (err) => err.status === 400);
  await assert.rejects(() => svc.setManual('siliconflow', { balance: 'abc' }), (err) => err.status === 400);
  await assert.rejects(() => svc.setManual('siliconflow', { balance: 1, currency: 'JPY' }), (err) => err.status === 400);
  await assert.rejects(() => svc.setManual('not-a-provider', { balance: 1 }), (err) => err.status === 400);
  try { fs.rmSync(manualPath, { force: true }); } catch { /* ignore */ }
});

test('BalanceService resolves Aliyun extra credentials from credentials service', async () => {
  const fetchImpl = async (url, init) => {
    assert.match(url, /business\.aliyuncs\.com/);
    if (init.headers['x-acs-action'] === 'GetFundAccountAvailableAmount') {
      return jsonResponse({ Success: true, Code: 'Success', AvailableAmount: '7.77', Currency: 'CNY' });
    }
    return jsonResponse({ Success: true, Code: 'Success', Data: { CashCoupon: [] } });
  };
  const ctx = {
    get(name) {
      if (name === 'credentials') {
        return {
          resolve: async (n) => (n === 'ALIBABA_CLOUD_ACCESS_KEY_ID' ? { value: 'AK_FROM_CRED' } : n === 'ALIBABA_CLOUD_ACCESS_KEY_SECRET' ? { value: 'SK_FROM_CRED' } : undefined),
        };
      }
      return undefined;
    },
  };
  const svc = new BalanceService(ctx, { fetchImpl, cacheTtlMs: 0, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-d.json`) });
  const r = await svc.getBalance('aliyun');
  assert.equal(r.status, 'ok');
  assert.equal(r.balance, 7.77);
});

test('BalanceService.getAdvisorBalance follows advisor provider config (panghu)', async () => {
  let fetched = 0;
  const fetchImpl = async (url, init) => {
    fetched++;
    assert.equal(url, 'https://api.v7cn.cn/v1/account');
    assert.equal(init.headers.Authorization, 'Bearer demo-panghu-key');
    return jsonResponse({
      object: 'account.summary',
      balance: { wallet: 12.64, frozen: 0, unit: 'USD' },
      today: { cost: 0.51, actual_cost: 0.76 },
    });
  };
  const ctx = {
    get(name) {
      if (name === 'configEditor') {
        return {
          entries: () => [
            { options: { id: 'llm-pi-ai' }, fiber: { state: 2, runtime: {}, effectiveConfig: { providers: { panghu: { apiKeyEnv: 'PANGHU_API_KEY' } } } } },
            { options: { id: 'advisor' }, fiber: { state: 2, runtime: {}, effectiveConfig: { provider: 'panghu', model: 'gpt-6.3-astra' } } },
          ],
        };
      }
      if (name === 'credentials') {
        return { resolve: async (n) => (n === 'PANGHU_API_KEY' ? { value: 'demo-panghu-key' } : undefined) };
      }
      return undefined;
    },
  };
  const svc = new BalanceService(ctx, { fetchImpl, cacheTtlMs: 0, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-e.json`) });
  const r = await svc.getAdvisorBalance({ force: true });
  assert.equal(r.advisor, true);
  assert.equal(r.model, 'gpt-6.3-astra');
  assert.equal(r.advisorProvider, 'panghu');
  assert.equal(r.status, 'ok');
  assert.equal(r.display, '$12.64');
  assert.equal(fetched, 1);

  // 顾问未配置时给出可读结果，不抛异常
  const svcNoAdvisor = new BalanceService({ get: () => undefined }, { fetchImpl: async () => jsonResponse({}), cacheTtlMs: 0, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-f.json`) });
  const none = await svcNoAdvisor.getAdvisorBalance();
  assert.equal(none.ok, true);
  assert.equal(none.status, 'unknown');
  assert.match(none.message, /没有在 DSH 配置里找到顾问模型/);
});

test('BalanceService.getAdvisorBalance follows per-session advisor model and falls back to global config', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (String(url) === 'https://api.deepseek.com/user/balance') {
      assert.equal(init.headers.Authorization, 'Bearer demo-ds-key');
      return jsonResponse({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '1.02', granted_balance: '0.00', topped_up_balance: '1.02' }],
      });
    }
    if (String(url) === 'https://api.v7cn.cn/v1/account') {
      assert.equal(init.headers.Authorization, 'Bearer demo-panghu-key');
      return jsonResponse({
        object: 'account.summary',
        balance: { wallet: 19.77, frozen: 0, unit: 'USD' },
        today: { cost: 0, actual_cost: 0 },
      });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const ctx = {
    get(name) {
      if (name === 'configEditor') {
        return {
          entries: () => [
            { options: { id: 'llm-pi-ai' }, fiber: { state: 2, runtime: {}, effectiveConfig: { providers: { panghu: { apiKeyEnv: 'PANGHU_API_KEY' } } } } },
            { options: { id: 'advisor' }, fiber: { state: 2, runtime: {}, effectiveConfig: { provider: 'panghu', model: 'gpt-6.3-astra' } } },
          ],
        };
      }
      if (name === 'credentials') {
        return {
          resolve: async (n) => {
            if (n === 'PANGHU_API_KEY') return { value: 'demo-panghu-key' };
            if (n === 'DEEPSEEK_API_KEY') return { value: 'demo-ds-key' };
            return undefined;
          },
        };
      }
      if (name === 'advisor') {
        return {
          getSession(id) {
            if (id === 'sess-override') {
              return {
                snapshot: {
                  sessionId: id,
                  modelSource: 'session',
                  modelOverride: { provider: 'deepseek-official', model: 'deepseek-flash' },
                  effectiveModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
                },
              };
            }
            if (id === 'sess-global') {
              return { snapshot: { sessionId: id, modelSource: 'global', effectiveModel: { provider: 'panghu', model: 'gpt-6.3-astra' } } };
            }
            if (id === 'sess-throw') throw new Error('advisor service unexpected failure');
            return { error: { tag: 'advisor/session-unknown', message: 'advisor: session is not live' } };
          },
        };
      }
      return undefined;
    },
  };
  const svc = new BalanceService(ctx, { fetchImpl, cacheTtlMs: 0, manualPath: path.join(os.tmpdir(), `pb-test-${process.pid}-g.json`) });
  // 会话覆盖、全局继承、已销毁会话、服务异常、无 sessionId 的解析结果
  assert.deepEqual(svc.resolveAdvisorTarget('sess-override'), { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.deepEqual(svc.resolveAdvisorTarget('sess-global'), { provider: 'panghu', model: 'gpt-6.3-astra' });
  assert.deepEqual(svc.resolveAdvisorTarget('sess-dead'), { provider: 'panghu', model: 'gpt-6.3-astra' });
  assert.deepEqual(svc.resolveAdvisorTarget('sess-throw'), { provider: 'panghu', model: 'gpt-6.3-astra' });
  assert.deepEqual(svc.resolveAdvisorTarget(''), { provider: 'panghu', model: 'gpt-6.3-astra' });

  const overridden = await svc.getAdvisorBalance({ force: true, sessionId: 'sess-override' });
  assert.equal(overridden.advisor, true);
  assert.equal(overridden.advisorProvider, 'deepseek-official');
  assert.equal(overridden.model, 'deepseek-flash');
  assert.equal(overridden.status, 'ok');
  assert.equal(overridden.display, '¥1.02');

  // 会话不在线（或已重置为继承）时回退到全局 dsh-advisor 配置
  const dead = await svc.getAdvisorBalance({ force: true, sessionId: 'sess-dead' });
  assert.equal(dead.advisorProvider, 'panghu');
  assert.equal(dead.model, 'gpt-6.3-astra');
  assert.equal(dead.status, 'ok');
  assert.equal(dead.display, '$19.77');
  assert.deepEqual(calls, ['https://api.deepseek.com/user/balance', 'https://api.v7cn.cn/v1/account']);
});

test('Rainyun adapter converts account quota to CNY with site quota config', async () => {
  const calls = [];
  const usageBody = {
    code: true,
    data: {
      expires_at: 0,
      name: 'deepseek基础版',
      object: 'token_usage',
      total_available: -7642,
      total_granted: 0,
      total_used: 7642,
      unlimited_quota: true,
      user_quota: { total_available: 342466, total_used: 0 },
    },
    message: 'ok',
  };
  const statusBody = {
    code: true,
    data: { quota_per_unit: 500000, usd_exchange_rate: 7.3, quota_display_type: 'CNY', display_in_currency: true },
    message: 'ok',
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === 'https://ai.rainyun.com/api/usage/token/') {
      assert.equal(init.headers.Authorization, 'Bearer demo-rainyun-key');
      return jsonResponse(usageBody);
    }
    if (url === 'https://ai.rainyun.com/api/status') {
      // 公开状态接口不应携带 API Key
      assert.equal(init.headers.Authorization, undefined);
      return jsonResponse(statusBody);
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const out = await ADAPTERS.rainyun('demo-rainyun-key', fetchImpl);
  // 342466 / 500000 * 7.3 = 5.0000036 → ¥5.00
  assert.equal(out.balance, 5);
  assert.equal(out.currency, 'CNY');
  assert.deepEqual(out.detail, [
    { label: '账户可用额度', value: '¥5.00' },
    { label: '当前 Key 已用', value: '¥0.11' },
  ]);
  assert.equal(calls.length, 2);

  // 只返回令牌自身额度、没有 user_quota 的网关不能当账户余额
  const tokenOnlyFetch = async (url) => {
    if (url === 'https://ai.rainyun.com/api/usage/token/') {
      return jsonResponse({ code: true, data: { total_available: 250000, total_used: 0, unlimited_quota: false } });
    }
    return jsonResponse(statusBody);
  };
  await assert.rejects(() => ADAPTERS.rainyun('demo-rainyun-key', tokenOnlyFetch), /没有账户可用余额（user_quota）/);

  // 非人民币展示（如 USD）的网关不能套用雨云 CNY 换算规则
  const usdStatusFetch = async (url) => {
    if (url === 'https://ai.rainyun.com/api/usage/token/') {
      return jsonResponse({ code: true, data: { total_used: 0, user_quota: { total_available: 500000, total_used: 0 } } });
    }
    return jsonResponse({ code: true, data: { quota_per_unit: 500000, usd_exchange_rate: 1, quota_display_type: 'USD' } });
  };
  await assert.rejects(() => ADAPTERS.rainyun('demo-rainyun-key', usdStatusFetch), /展示币种为 USD/);
});

test('host routes and client slot registrations are wired', () => {
  const indexSrc = fs.readFileSync(path.join(pluginRoot, 'lib', 'index.js'), 'utf8');
  const clientSrc = fs.readFileSync(path.join(pluginRoot, 'lib', 'client.js'), 'utf8');
  const serviceSrc = fs.readFileSync(path.join(pluginRoot, 'lib', 'balance-service.js'), 'utf8');

  assert.match(indexSrc, /path: `\$\{ROUTE_PREFIX\}\/balance`/);
  assert.match(indexSrc, /path: `\$\{ROUTE_PREFIX\}\/advisor`/);
  assert.match(indexSrc, /path: `\$\{ROUTE_PREFIX\}\/advisor-target`/);
  assert.match(indexSrc, /path: `\$\{ROUTE_PREFIX\}\/manual`/);
  assert.match(indexSrc, /service\.getAdvisorBalance/);
  assert.match(indexSrc, /service\.getAdvisorSessionTarget/);
  assert.match(indexSrc, /path: `\$\{ROUTE_PREFIX\}\/advisor-target`[\s\S]*?getAdvisorSessionTarget\(sessionId\)/);
  assert.match(indexSrc, /service\.setManual/);
  assert.match(indexSrc, /service\.clearManual/);

  assert.match(serviceSrc, /getAdvisorBalance/);
  assert.match(serviceSrc, /findAdvisorTarget/);
  assert.match(serviceSrc, /getAdvisorSessionTarget\(sessionId\)/);
  assert.match(serviceSrc, /resolveAdvisorTarget\(sessionId\)/);
  assert.match(serviceSrc, /provider-balance-manual\.json/);

  // 输入栏胶囊（保留原有注册）
  assert.match(clientSrc, /name: "conversation\.input\.right",\s*\n\s*id: "dsh-provider-balance-composer-pill",\s*\n\s*order: 6,/);
  // 顾问余额胶囊：标题栏 actions 插槽，order 0.5（介于顾问默认 0 与费用明细 1 之间），inject 注入 sessionId
  assert.match(clientSrc, /name: "conversation\.session\.header\.actions",\s*\n\s*id: "dsh-provider-balance-advisor",\s*\n\s*order: 0\.5,\s*\n\s*inject: \(sessionId\) => \(\{ sessionId \}\),/);
  assert.match(clientSrc, /function AdvisorBalancePill\(props\)/);
  assert.match(clientSrc, /advisor-target/);
  assert.match(clientSrc, /ADVISOR_TARGET_POLL_MS/);
  assert.match(clientSrc, /顾问余额 /);
  assert.match(clientSrc, /apiPost\("manual"/);
  assert.match(clientSrc, /needs-setup/);

  // 悬浮层定位：输入栏胶囊向上展开（anchorPos），顾问胶囊在标题栏向下展开（anchorPosBelow）
  assert.match(clientSrc, /function anchorPos\(e, panelWidth\)[\s\S]*?bottom: Math\.max\(8, window\.innerHeight - r\.top \+ 8\)/);
  assert.match(clientSrc, /function belowPosFromRect\(r, panelWidth\)[\s\S]*?top: Math\.max\(8, r\.bottom \+ 8\)/);
  assert.match(clientSrc, /function anchorPosBelow\(e, panelWidth\)[\s\S]*?return belowPosFromRect\(r, panelWidth\)/);
  const advisorFnStart = clientSrc.indexOf('function AdvisorBalancePill(props)');
  assert.ok(advisorFnStart > 0, 'AdvisorBalancePill component should exist');
  const advisorFnSrc = clientSrc.slice(advisorFnStart);
  assert.match(advisorFnSrc, /setPos\(anchorPosBelow\(e, 292\)\)/);
  assert.match(advisorFnSrc, /useState\(\{ left: 12, top: 64 \}\)/);
  assert.doesNotMatch(advisorFnSrc, /setPos\(anchorPos\(e, 292\)\)/);
  // 顾问余额跟随本会话审阅模型：请求带 sessionId，轮询 advisor-target 发现切换后重新查询
  assert.match(advisorFnSrc, /const sessionId = props && typeof props\.sessionId === "string" \? props\.sessionId : ""/);
  assert.match(advisorFnSrc, /sessionId=\$\{encodeURIComponent\(sessionId\)\}/);
  assert.match(advisorFnSrc, /api\(`advisor-target\$\{query\}`\)/);
  assert.match(advisorFnSrc, /if \(key !== prev\) \{\s*\n\s*targetKeyRef\.current = key;\s*\n\s*void load\(false\);/);
  // 保留原有 5 分钟自动刷新 + 窗口重新可见时刷新
  assert.match(advisorFnSrc, /setInterval\(refresh, REFRESH_MS\)/);

  // 标题栏胶囊样式：用固定 CSS 类管理 hover/展开/聚焦，禁止动态增删内联 borderColor
  assert.match(advisorFnSrc, /className: HEADER_PILL_CLASS/);
  assert.doesNotMatch(advisorFnSrc, /onMouseEnter|onMouseLeave/);
  assert.doesNotMatch(advisorFnSrc, /borderColor/);
  assert.match(clientSrc, /\.dsh-pb-header-pill:hover,\.dsh-pb-header-pill\[aria-expanded="true"\]\{color:var\(--dsw-alias-label-primary/);
  assert.match(clientSrc, /\.dsh-pb-header-pill\[aria-expanded="true"\]\{background:var\(--dsw-alias-bg-layer-3/);
  assert.match(clientSrc, /\.dsh-pb-header-pill:focus\{outline:none\}/);
  assert.match(clientSrc, /\.dsh-pb-header-pill:focus-visible\{outline:2px solid/);
  assert.match(clientSrc, /"panghu-deepseek": "胖虎 DeepSeek",\s*\n\s*rainyun: "雨云",/);
  assert.equal(CATALOG.rainyun.adapter, 'rainyun');
  assert.equal(CATALOG.rainyun.env, 'RAINYUN_API_KEY');
  assert.match(clientSrc, /"deepseek-official": "DeepSeek",\s*\n\s*"deepseek-account": "DeepSeek",/);
  // 新会话：modelSelection 投影为空时回退到宿主模型目录的默认模型（catalog.value.default）
  assert.match(clientSrc, /ctx\.inject\(\["modelDirectories"\]/);
  assert.match(clientSrc, /catalog\.value\.default/);
  assert.match(clientSrc, /\(selected && selected\.provider\) \|\| \(catalogDefault && catalogDefault\.provider\)/);
  assert.match(clientSrc, /function useCatalogDefaultSelection\(\)/);
  assert.match(clientSrc, /function apply\(ctx\) \{\s*\n\s*ensureStyles\(\);/);
});

test('xfyunCliCandidateDirs includes the standalone tools dir before global npm/PATH', () => {
  const dirs = xfyunCliCandidateDirs(
    { APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local', PATH: 'C:\\Windows;C:\\Tools' },
    'C:\\Users\\demo',
  );
  assert.equal(dirs[0], path.join('C:\\Users\\demo', '.dsh', 'tools', 'xfyun-cli', 'node_modules', '.bin'));
  assert.ok(dirs.includes(path.join('C:\\Roaming', 'npm')));
  assert.ok(dirs.includes('C:\\Tools'));
});