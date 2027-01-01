/**
 * dsh-provider-balance — DSH 宿主插件入口。
 *
 * 只注册几条本机回环 HTTP 路由：
 *   GET  /plugins/dsh-provider-balance/balance?provider=<id>[&refresh=1]  当前模型服务商余额
 *   GET  /plugins/dsh-provider-balance/advisor[?refresh=1][&sessionId=<id>]  顾问（dsh-advisor）所用服务商余额（可按会话覆盖模型）
 *   GET  /plugins/dsh-provider-balance/advisor-target[?sessionId=<id>]      顾问当前生效的 provider/model（轻量只读，不查余额）
 *   POST /plugins/dsh-provider-balance/manual                             手动记录/清除某服务商余额
 *   GET  /plugins/dsh-provider-balance/catalog                            服务商目录
 * 余额数字只在本机进程内查询和缓存，不会发送到其他任何地方；API Key 只在宿主进程里用于请求对应平台自己的余额接口。
 */
import { BalanceService } from './balance-service.js';
import { CATALOG, HIDDEN_PROVIDERS } from './catalog.js';

export const PLUGIN_NAME = 'dsh-provider-balance';
export const ROUTE_PREFIX = '/plugins/dsh-provider-balance';

export const name = PLUGIN_NAME;
export const inject = [];

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isAllowedHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/** 只接受本机回环请求，并校验 Host / Origin，避免被其他网页跨站读取余额。 */
function requireLoopback(req, res) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return false;
  }
  const host = (req.headers && req.headers.host) || '';
  let hostName = '';
  try { hostName = new URL(`http://${host}`).hostname; } catch { hostName = ''; }
  if (!isAllowedHostname(hostName)) {
    sendJson(res, 403, { ok: false, error: 'host-not-trusted' });
    return false;
  }
  if (req.headers && req.headers.origin) {
    let originName = '';
    try { originName = new URL(req.headers.origin).hostname; } catch { originName = ''; }
    if (!isAllowedHostname(originName)) {
      sendJson(res, 403, { ok: false, error: 'origin-not-trusted' });
      return false;
    }
  }
  return true;
}

/** 读取小体积 JSON 请求体（最多 4 KB）。 */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { fail(Object.assign(new Error('请求体过大'), { status: 413 })); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) { resolve({}); return; }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

export function apply(ctx, config = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger(PLUGIN_NAME) : (ctx.logger || console);
  const cacheTtlMs = Number.isFinite(config.cacheTtlMs) ? Number(config.cacheTtlMs) : undefined;
  const service = new BalanceService(ctx, {
    logger,
    ...(cacheTtlMs !== undefined ? { cacheTtlMs } : {}),
    ...(typeof config.manualPath === 'string' && config.manualPath ? { manualPath: config.manualPath } : {}),
  });

  ctx.effect(() => () => {
    service.cache.clear();
    service.inflight.clear();
    service.seq.clear();
  }, 'dsh-provider-balance: cache');

  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => {
      const route = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}/balance`,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (!requireLoopback(req, res)) return;
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const provider = (url.searchParams.get('provider') || '').trim();
            if (!provider) {
              sendJson(res, 400, { ok: false, error: '缺少 provider 参数' });
              return;
            }
            if (HIDDEN_PROVIDERS.includes(provider)) {
              sendJson(res, 200, {
                ok: true,
                provider,
                label: provider,
                title: provider,
                status: 'skip',
                detail: [],
                message: '该服务商的余额由已有插件显示。',
                fetchedAt: Date.now(),
              });
              return;
            }
            const force = url.searchParams.get('refresh') === '1';
            const result = await service.getBalance(provider, { force });
            sendJson(res, 200, result);
          } catch (err) {
            const status = Number.isInteger(err && err.status) ? err.status : 500;
            sendJson(res, status, { ok: false, error: (err && err.message) || String(err) });
          }
        },
      };

      // 顾问余额：读取 dsh-advisor 条目的 provider/model，返回其服务商余额。
      const advisorRoute = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}/advisor`,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (!requireLoopback(req, res)) return;
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const force = url.searchParams.get('refresh') === '1';
            const sessionId = (url.searchParams.get('sessionId') || '').trim().slice(0, 200);
            if (!service.advisorService()) return sendJson(res, 200, { ok: true, advisorAvailable: false });
            const result = await service.getAdvisorBalance({ force, sessionId });
            sendJson(res, 200, { ...result, advisorAvailable: true });
          } catch (err) {
            const status = Number.isInteger(err && err.status) ? err.status : 500;
            sendJson(res, status, { ok: false, error: (err && err.message) || String(err) });
          }
        },
      };

      // 顾问当前生效模型（会话覆盖优先，否则全局配置）；供前端轻量轮询，发现切换后再刷新余额。
      const advisorTargetRoute = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}/advisor-target`,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (!requireLoopback(req, res)) return;
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const sessionId = (url.searchParams.get('sessionId') || '').trim().slice(0, 200);
            if (!service.advisorService()) return sendJson(res, 200, { ok: true, advisorAvailable: false });
            const sessionTarget = service.getAdvisorSessionTarget(sessionId);
            const target = sessionTarget || service.getAdvisorTarget();
            sendJson(res, 200, {
              ok: true,
              provider: target.provider,
              model: target.model,
              advisorAvailable: true,
              source: sessionTarget ? 'session' : 'global',
            });
          } catch (err) {
            const status = Number.isInteger(err && err.status) ? err.status : 500;
            sendJson(res, status, { ok: false, error: (err && err.message) || String(err) });
          }
        },
      };

      // 手动记录余额：平台没有 API 余额接口时，对照控制台填入；body={provider,balance,currency} 或 {provider,clear:true}。
      const manualRoute = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}/manual`,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (!requireLoopback(req, res)) return;
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const provider = String(body.provider || '').trim();
            if (!provider) {
              sendJson(res, 400, { ok: false, error: '缺少 provider 参数' });
              return;
            }
            const result = body.clear === true
              ? await service.clearManual(provider)
              : await service.setManual(provider, { balance: body.balance, currency: body.currency });
            sendJson(res, 200, result);
          } catch (err) {
            const status = Number.isInteger(err && err.status) ? err.status : 500;
            sendJson(res, status, { ok: false, error: (err && err.message) || String(err) });
          }
        },
      };

      // 目录接口：告诉客户端哪些服务商由别的插件负责、各自短名（客户端也有同样的兜底表，这里只是备用）。
      const catalogRoute = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}/catalog`,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (!requireLoopback(req, res)) return;
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            hidden: HIDDEN_PROVIDERS,
            providers: Object.fromEntries(Object.entries(CATALOG).map(([id, v]) => [
              id,
              {
                label: v.label,
                title: v.title,
                queryable: Boolean(v.adapter),
                credentialMode: v.credentialMode || (v.adapter ? 'api-key' : 'none'),
              },
            ])),
          });
        },
      };

      const disposers = [route, advisorRoute, advisorTargetRoute, manualRoute, catalogRoute].map((entry) => wctx.webServer.register(entry));
      return () => {
        for (const d of disposers) {
          try { if (typeof d === 'function') d(); } catch { /* already disposed */ }
        }
      };
    }, 'dsh-provider-balance: web routes');
  });
}