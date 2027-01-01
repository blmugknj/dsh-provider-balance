/**
 * dsh-provider-balance — 宿主侧服务：读取 DSH 配置里的服务商 → 解析凭据 → 查询余额（带短期缓存与并发去重）。
 * 另外负责：读取手动记录的余额、读取顾问模型（dsh-advisor 条目）并查询顾问所用服务商的余额。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATALOG, HIDDEN_PROVIDERS } from './catalog.js';
import { queryProviderBalance } from './balance.js';

export const DEFAULT_CACHE_TTL_MS = 30_000;
export const DEFAULT_MANUAL_PATH = path.join(os.homedir(), '.dsh', 'provider-balance-manual.json');
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MANUAL_CURRENCIES = ['CNY', 'USD', 'EUR'];

/** 展开 Cosmokit 的 Volatile 引用（ConfigEditor 里未落盘的 config 可能是 Volatile 包装）。 */
export function unwrapVolatile(value) {
  let current = value;
  for (let depth = 0; depth < 8 && current && typeof current === 'object' && VOLATILE_WRITE in current && typeof current.get === 'function'; depth++) {
    current = current.get();
  }
  return current;
}

/**
 * 展开单个字段的 volatile 引用：schema 里标注 `.volatile()` 的字段在运行时是 `{ get() }` 引用对象
 * （与 dsh-advisor 的 unwrapReference 同一判定：结构上带 `get` 函数即可）。普通值原样返回。
 */
export function unwrapConfigValue(value) {
  let current = value;
  for (let depth = 0; depth < 8 && current && typeof current === 'object' && typeof current.get === 'function'; depth++) {
    try { current = current.get(); } catch { break; }
  }
  return current;
}

/** 只认活跃的 loader 条目（与 dsh-cost-meter 的判断保持一致）。 */
export function isActiveEntry(entry) {
  const fiber = entry && entry.fiber;
  return Boolean(fiber && fiber.runtime !== null && (fiber.state === undefined || fiber.state === 2));
}

export function configOfEntry(entry) {
  const fiber = entry && entry.fiber;
  if (!fiber) return undefined;
  const raw = fiber.effectiveConfig !== undefined ? fiber.effectiveConfig : fiber.config;
  return unwrapVolatile(raw);
}

/**
 * 从活跃的插件条目里找某个服务商在 DSH 里配置的 apiKeyEnv / displayName。
 * llm-pi-ai 的 providers[providerId]，以及 llm-deepseek（deepseek-official）的 apiKeyEnv。
 */
export function findProviderConfig(entries, providerId) {
  const out = {};
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!isActiveEntry(entry)) continue;
    const eid = entry.options && entry.options.id;
    const cfg = configOfEntry(entry);
    if (!cfg || typeof cfg !== 'object') continue;

    if (eid === 'llm-pi-ai') {
      const providers = unwrapVolatile(cfg.providers);
      const p = providers && typeof providers === 'object' ? unwrapVolatile(providers[providerId]) : null;
      if (p && typeof p === 'object') {
        const apiKeyEnv = unwrapConfigValue(p.apiKeyEnv);
        const displayName = unwrapConfigValue(p.displayName);
        const baseURL = unwrapConfigValue(p.baseURL);
        if (typeof apiKeyEnv === 'string' && apiKeyEnv) out.apiKeyEnv = apiKeyEnv;
        if (typeof displayName === 'string' && displayName) out.displayName = displayName;
        if (typeof baseURL === 'string' && baseURL) out.baseURL = baseURL;
      }
    }

    if (eid === 'llm-deepseek' && (providerId === 'deepseek-official' || providerId === 'deepseek')) {
      const apiKeyEnv = unwrapConfigValue(cfg.apiKeyEnv);
      if (typeof apiKeyEnv === 'string' && apiKeyEnv) out.apiKeyEnv = apiKeyEnv;
      if (!out.displayName) out.displayName = 'DeepSeek';
    }
  }
  return out;
}

/** 从活跃条目里读取顾问模型（dsh-advisor 的 provider / model，字段可能是 volatile `{ get() }` 引用）。 */
export function findAdvisorTarget(entries) {
  if (!Array.isArray(entries)) return { provider: '', model: '' };
  const readFrom = (entry) => {
    if (!entry || !entry.options || entry.options.id !== 'advisor') return null;
    const cfg = configOfEntry(entry);
    if (!cfg || typeof cfg !== 'object') return null;
    const providerRaw = unwrapConfigValue(unwrapVolatile(cfg.provider));
    const modelRaw = unwrapConfigValue(unwrapVolatile(cfg.model));
    const provider = typeof providerRaw === 'string' ? providerRaw.trim() : '';
    const model = typeof modelRaw === 'string' ? modelRaw.trim() : '';
    return provider ? { provider, model } : null;
  };
  for (const entry of entries) {
    if (!isActiveEntry(entry)) continue;
    const hit = readFrom(entry);
    if (hit) return hit;
  }
  // 兜底：条目状态判断与宿主版本有差异时，仍按 id 读取一次
  for (const entry of entries) {
    const hit = readFrom(entry);
    if (hit) return hit;
  }
  return { provider: '', model: '' };
}

export class BalanceService {
  /**
   * @param {object} ctx  Cordis 宿主上下文（用于 ctx.get('configEditor') / ctx.get('credentials')）
   */
  constructor(ctx, {
    logger = null, cacheTtlMs = DEFAULT_CACHE_TTL_MS, fetchImpl = fetch, now = Date.now,
    manualPath = DEFAULT_MANUAL_PATH,
  } = {}) {
    this.ctx = ctx;
    this.logger = logger;
    this.cacheTtlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.manualPath = manualPath;
    this.cache = new Map(); // providerId → { at, result }
    this.inflight = new Map(); // providerId → Promise<result>
    this.seq = new Map(); // providerId → 最新一次请求的序号（防止旧请求晚到覆盖新结果）
  }

  providerEntries() {
    try {
      const editor = this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('configEditor') : undefined;
      if (editor && typeof editor.entries === 'function') {
        const entries = editor.entries();
        if (Array.isArray(entries)) return entries;
      }
    } catch { /* 宿主版本差异：退回目录里的默认凭据名 */ }
    return null;
  }

  async readCredential(name) {
    if (typeof name !== 'string' || !CREDENTIAL_REF.test(name)) return '';
    try {
      const credentials = this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('credentials') : undefined;
      if (credentials && typeof credentials.resolve === 'function') {
        const hit = await credentials.resolve(name);
        if (hit && typeof hit.value === 'string' && hit.value.trim()) return hit.value.trim();
      }
    } catch { /* 凭据服务不可用时退回环境变量 */ }
    const env = process.env[name];
    return typeof env === 'string' && env.trim() ? env.trim() : '';
  }

  async resolveKey(providerId) {
    const entry = Object.prototype.hasOwnProperty.call(CATALOG, providerId) ? CATALOG[providerId] : null;
    const cfg = findProviderConfig(this.providerEntries(), providerId);
    const names = [];
    if (cfg.apiKeyEnv) names.push(cfg.apiKeyEnv);
    if (entry && entry.env) names.push(entry.env);
    if (entry && Array.isArray(entry.envAliases)) names.push(...entry.envAliases);
    const unique = [...new Set(names.filter((n) => typeof n === 'string' && CREDENTIAL_REF.test(n)))];
    for (const name of unique) {
      const value = await this.readCredential(name);
      if (value) return { apiKey: value, apiKeyEnv: name };
    }
    return { apiKey: '', apiKeyEnv: unique[0] || '' };
  }

  /** 解析适配器需要的额外凭据（如阿里云 RAM AccessKey）。 */
  async resolveExtraCredentials(providerId) {
    const entry = Object.prototype.hasOwnProperty.call(CATALOG, providerId) ? CATALOG[providerId] : null;
    const out = {};
    if (!entry || !Array.isArray(entry.extraCreds)) return out;
    for (const name of entry.extraCreds) {
      if (typeof name !== 'string' || !CREDENTIAL_REF.test(name)) continue;
      out[name] = await this.readCredential(name);
    }
    return out;
  }

  // ── 手动记录余额（平台没有 API 余额接口时，对照控制台填入） ──

  loadManualAll() {
    try {
      const raw = fs.readFileSync(this.manualPath, 'utf8');
      const json = JSON.parse(raw);
      if (json && typeof json === 'object' && json.providers && typeof json.providers === 'object') return json.providers;
    } catch { /* 文件不存在或损坏都当作没有记录 */ }
    return {};
  }

  getManual(providerId) {
    const all = this.loadManualAll();
    const item = Object.prototype.hasOwnProperty.call(all, providerId) ? all[providerId] : null;
    if (!item || typeof item !== 'object') return null;
    const balance = Number(item.balance);
    if (!Number.isFinite(balance)) return null;
    const currency = String(item.currency || 'CNY').toUpperCase();
    return { balance, currency: MANUAL_CURRENCIES.includes(currency) ? currency : 'CNY', updatedAt: Number(item.updatedAt) || 0 };
  }

  writeManualAll(providers) {
    const dir = path.dirname(this.manualPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.manualPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ providers }, null, 2), 'utf8');
    fs.renameSync(tmp, this.manualPath);
  }

  /** 保存手动余额并立即返回最新查询结果。 */
  async setManual(providerId, { balance, currency = 'CNY' } = {}) {
    const id = String(providerId || '').trim();
    if (!Object.prototype.hasOwnProperty.call(CATALOG, id)) {
      throw Object.assign(new Error('不支持为该服务商记录手动余额'), { status: 400 });
    }
    const amount = Number(balance);
    if (!Number.isFinite(amount) || amount < 0) throw Object.assign(new Error('余额必须是非负数字'), { status: 400 });
    const cur = String(currency || 'CNY').toUpperCase();
    if (!MANUAL_CURRENCIES.includes(cur)) throw Object.assign(new Error('币种只支持 CNY / USD / EUR'), { status: 400 });
    const all = this.loadManualAll();
    all[id] = { balance: Math.round(amount * 10000) / 10000, currency: cur, updatedAt: this.now() };
    this.writeManualAll(all);
    this.cache.delete(id);
    return this.getBalance(id, { force: true });
  }

  /** 清除手动余额并返回最新查询结果（回到平台自身状态）。 */
  async clearManual(providerId) {
    const id = String(providerId || '').trim();
    if (!Object.prototype.hasOwnProperty.call(CATALOG, id)) {
      throw Object.assign(new Error('未知的服务商'), { status: 400 });
    }
    const all = this.loadManualAll();
    if (Object.prototype.hasOwnProperty.call(all, id)) {
      delete all[id];
      this.writeManualAll(all);
    }
    this.cache.delete(id);
    return this.getBalance(id, { force: true });
  }

  /** 查询某服务商余额；force=true 跳过缓存强制刷新。 */
  async getBalance(rawProviderId, { force = false } = {}) {
    const providerId = String(rawProviderId || '').trim().slice(0, 80);
    if (!providerId) throw Object.assign(new Error('缺少 provider 参数'), { status: 400 });

    const cached = this.cache.get(providerId);
    if (!force && cached && this.now() - cached.at < this.cacheTtlMs) {
      return { ...cached.result, cached: true };
    }

    const running = this.inflight.get(providerId);
    if (running && !force) return running;

    const token = (this.seq.get(providerId) || 0) + 1;
    this.seq.set(providerId, token);
    const task = (async () => {
      const { apiKey, apiKeyEnv } = await this.resolveKey(providerId);
      const credentials = await this.resolveExtraCredentials(providerId);
      const manual = this.getManual(providerId);
      const result = await queryProviderBalance({
        providerId,
        apiKey,
        apiKeyEnv,
        fetchImpl: this.fetchImpl,
        now: this.now,
        manual,
        credentials,
      });
      const stamped = this.now();
      result.cached = false;
      if (this.seq.get(providerId) === token) this.cache.set(providerId, { at: stamped, result });
      if (result.status === 'error') {
        this.logger?.warn?.(`[dsh-provider-balance] ${providerId}: ${result.message}`);
      }
      return result;
    })().finally(() => {
      if (this.inflight.get(providerId) === task) this.inflight.delete(providerId);
    });

    this.inflight.set(providerId, task);
    return task;
  }

  /** 顾问（dsh-advisor）全局配置的 provider / model。 */
  getAdvisorTarget() {
    return findAdvisorTarget(this.providerEntries());
  }

  /**
   * 读取某个会话当前生效的审阅模型（会话覆盖优先，否则由 dsh-advisor 回退到全局默认）。
   * 宿主 `advisor` 服务是可选依赖：服务不可用、会话不在线或返回错误时返回 null，调用方回退到全局配置。
   */
  advisorService() {
    try {
      const advisor = this.ctx?.get?.('advisor');
      return typeof advisor?.getSession === 'function' ? advisor : null;
    } catch { return null; }
  }

  getAdvisorSessionTarget(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) return null;
    try {
      const advisor = this.advisorService();
      if (!advisor) return null;
      const outcome = advisor.getSession(id);
      const snapshot = outcome && outcome.snapshot;
      const effective = snapshot && snapshot.effectiveModel;
      if (effective && typeof effective.provider === 'string' && effective.provider.trim()) {
        return {
          provider: effective.provider.trim(),
          model: typeof effective.model === 'string' ? effective.model.trim() : '',
        };
      }
    } catch { /* 宿主版本差异 / 会话已销毁：回退全局配置 */ }
    return null;
  }

  /** 顾问目标：优先某会话的生效模型（含会话覆盖），读不到时回退全局 dsh-advisor 配置。 */
  resolveAdvisorTarget(sessionId) {
    return this.getAdvisorSessionTarget(sessionId) || this.getAdvisorTarget();
  }

  /** 查询顾问所用服务商的余额；结果形状与 getBalance 一致，额外带 model / advisorProvider / advisor=true。 */
  async getAdvisorBalance({ force = false, sessionId = '' } = {}) {
    const target = this.resolveAdvisorTarget(sessionId);
    const fetchedAt = this.now();
    if (!target.provider) {
      return {
        ok: true, advisor: true, provider: '', model: '', advisorProvider: '',
        label: '顾问', title: '顾问模型', status: 'unknown', detail: [],
        message: '没有在 DSH 配置里找到顾问模型（dsh-advisor 的 provider）。',
        consoleUrl: '', fetchedAt,
      };
    }
    if (HIDDEN_PROVIDERS.includes(target.provider)) {
      const entry = Object.prototype.hasOwnProperty.call(CATALOG, target.provider) ? CATALOG[target.provider] : null;
      return {
        ok: true, advisor: true, provider: target.provider, model: target.model, advisorProvider: target.provider,
        label: (entry && entry.label) || target.provider, title: (entry && entry.title) || target.provider,
        status: 'skip', detail: [],
        message: '顾问当前使用的服务商余额由已有胶囊（豆包积分 / WB 积分）显示。',
        consoleUrl: (entry && entry.consoleUrl) || '', fetchedAt,
      };
    }
    const result = await this.getBalance(target.provider, { force });
    return { ...result, advisor: true, model: target.model, advisorProvider: target.provider };
  }
}