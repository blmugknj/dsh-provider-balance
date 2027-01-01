window.__ModuleLoader__.load({
  id: "dsh-provider-balance",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    let ReactDOM = null;
    try { ReactDOM = require("react-dom"); } catch { ReactDOM = null; }
    const h = React.createElement;
    const { useEffect, useState, useCallback, useRef } = React;
    const createPortal = ReactDOM && typeof ReactDOM.createPortal === "function" ? ReactDOM.createPortal : null;

    const API_BASE = "plugins/dsh-provider-balance";
    const REFRESH_MS = 5 * 60 * 1000;
    // 顾问余额胶囊轻量校验生效模型是否切换的间隔（只查本机 provider/model，不查外部余额）。
    const ADVISOR_TARGET_POLL_MS = 2000;

    // 新会话还没有会话历史时，modelSelection 投影的 next/lastUsed 都为空；
    // 宿主模型选择器这时显示的是全局模型目录里的默认模型（catalog.value.default）。
    // 这里共享同一份模型目录快照，作为输入栏余额胶囊的 provider 回退来源。
    const catalogDefaultListeners = new Set();
    let modelCatalogStore = null;

    function snapshotCatalogDefault() {
      try {
        const state = modelCatalogStore && typeof modelCatalogStore.getSnapshot === "function"
          ? modelCatalogStore.getSnapshot()
          : null;
        const def = state && state.value && state.value.default;
        return def && typeof def.provider === "string" && def.provider ? def : null;
      } catch { return null; }
    }

    function notifyCatalogDefault() {
      for (const fn of Array.from(catalogDefaultListeners)) {
        try { fn(); } catch { /* ignore */ }
      }
    }

    function bindModelCatalogStore(scope) {
      try {
        const md = scope && scope.modelDirectories;
        const store = md && md.catalogState;
        if (!store || typeof store.getSnapshot !== "function") { notifyCatalogDefault(); return; }
        if (store === modelCatalogStore) { notifyCatalogDefault(); return; }
        modelCatalogStore = store;
        if (typeof store.subscribe === "function") {
          store.subscribe(() => { notifyCatalogDefault(); });
        }
      } catch { /* 宿主没有模型目录服务时退回原行为 */ }
      notifyCatalogDefault();
    }

    function useCatalogDefaultSelection() {
      const [value, setValue] = useState(() => snapshotCatalogDefault());
      useEffect(() => {
        const update = () => setValue(snapshotCatalogDefault());
        catalogDefaultListeners.add(update);
        update();
        return () => { catalogDefaultListeners.delete(update); };
      }, []);
      return value;
    }

    // 这些服务商的输入栏余额由已有插件显示（豆包积分胶囊 / WorkBuddy 积分胶囊），本插件不重复画。
    const HIDDEN_PROVIDERS = ["ark", "doubao-cloud", "workbuddy", "workbuddy-global"];

    // 与宿主 lib/catalog.js 的 label 保持一致；用于结果还没回来时先显示名字。
    const LABELS = {
      "deepseek-official": "DeepSeek",
      "deepseek-account": "DeepSeek",
      kimi: "Kimi",
      zhipu: "GLM",
      minimax: "MiniMax",
      stepfun: "阶跃",
      panghu: "PanghuAI",
      "panghu-deepseek": "胖虎 DeepSeek",
      rainyun: "雨云",
      siliconflow: "硅基流动",
      aliyun: "百炼",
      xfyun: "星火",
      sensenova: "商汤",
      teleai: "天翼",
      "ant-maas": "蚂蚁数科",
    };

    const TRIGGER_STYLE = {
      appearance: "none", display: "inline-flex", alignItems: "center", alignSelf: "stretch",
      padding: "2px 6px", border: 0, borderRadius: 6, background: "transparent",
      fontSize: 12, lineHeight: "18px",
      color: "var(--dsw-alias-label-tertiary,#999)",
      whiteSpace: "nowrap", cursor: "pointer", fontVariantNumeric: "tabular-nums",
    };

    // 标题栏小胶囊：与「顾问」「费用明细」按钮同款描边圆角胶囊（参考 dsh-advisor 的 trigger 样式）。
    // 悬停/展开/聚焦统一交给 CSS 类管理，避免在 border 简写之外动态增删 borderColor，
    // 导致 React 清空内联 borderColor 后边框回落到 currentColor（出现深色边框不消失）。
    const HEADER_PILL_CLASS = "dsh-pb-header-pill";
    const STYLE_ELEMENT_ID = "dsh-provider-balance-styles";
    const HEADER_PILL_CSS = [
      ".dsh-pb-header-pill{appearance:none;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.32));color:var(--dsw-alias-label-secondary,#646a73);cursor:pointer;white-space:nowrap;background:transparent;border-radius:999px;padding:3px 12px;font-size:13px;line-height:20px;font-family:inherit;font-variant-numeric:tabular-nums}",
      `.dsh-pb-header-pill:hover,.dsh-pb-header-pill[aria-expanded="true"]{color:var(--dsw-alias-label-primary,#1f2329);border-color:var(--dsw-alias-label-dimmed,#a0a6ad)}`,
      `.dsh-pb-header-pill[aria-expanded="true"]{background:var(--dsw-alias-bg-layer-3,transparent)}`,
      ".dsh-pb-header-pill:focus{outline:none}",
      ".dsh-pb-header-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#3b6ef6);outline-offset:1px}",
    ].join("");

    let stylesInjected = false;
    function ensureStyles() {
      if (typeof document === "undefined" || !document.head) return;
      if (stylesInjected || document.getElementById(STYLE_ELEMENT_ID)) { stylesInjected = true; return; }
      const el = document.createElement("style");
      el.id = STYLE_ELEMENT_ID;
      el.textContent = HEADER_PILL_CSS;
      document.head.appendChild(el);
      stylesInjected = true;
    }

    // 浮层必须是不透明实色：DSH 的 --dsw-specific-menu 带 alpha 会让底层聊天文字透出来，
    // 这里固定一套浅色主题的局部变量 + 纯白背景（与豆包积分胶囊一致）。
    const POPUP_THEME = {
      "--dsw-alias-label-primary": "#1f2329",
      "--dsw-alias-label-secondary": "#646a73",
      "--dsw-alias-label-tertiary": "#8a9099",
      "--dsw-alias-border-l1": "rgba(31,35,41,.14)",
      "--dsw-alias-brand-primary": "#3b6ef6",
      "--dsw-alias-state-error-primary": "#d13438",
      "--dsw-alias-state-success-primary": "#1a7f37",
      "--dsw-alias-label-warning": "#b86e00",
    };

    const FOOTER_STYLE = { marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 11, color: "var(--dsw-alias-label-tertiary,#999)" };
    const LINK_STYLE = { color: "var(--dsw-alias-brand-primary,#3b6ef6)", textDecoration: "none", fontWeight: 600, whiteSpace: "nowrap" };
    const REFRESH_BTN_STYLE = { border: 0, background: "transparent", cursor: "pointer", color: "var(--dsw-alias-brand-primary,#3b6ef6)", fontSize: 12, padding: "2px 4px", whiteSpace: "nowrap", flex: "none" };
    const OUTLINE_BTN_STYLE = { display: "inline-block", padding: "5px 10px", borderRadius: 8, border: "1px solid var(--dsw-alias-brand-primary,#3b6ef6)", color: "var(--dsw-alias-brand-primary,#3b6ef6)", textDecoration: "none", fontSize: 12, fontWeight: 600 };
    const INPUT_STYLE = { flex: "1 1 80px", minWidth: 0, boxSizing: "border-box", padding: "4px 8px", border: "1px solid #d0d5dd", borderRadius: 6, fontSize: 12, lineHeight: "18px", color: "#1f2329", background: "#ffffff", outline: "none" };
    const SELECT_STYLE = { flex: "none", padding: "4px 4px", border: "1px solid #d0d5dd", borderRadius: 6, fontSize: 12, lineHeight: "18px", color: "#1f2329", background: "#ffffff" };
    const SAVE_BTN_STYLE = { flex: "none", padding: "4px 10px", border: 0, borderRadius: 6, background: "#3b6ef6", color: "#ffffff", fontSize: 12, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" };

    function apiUrl(p) {
      return new URL(`${API_BASE}/${p.replace(/^\/+/, "")}`, document.baseURI).toString();
    }

    async function api(p) {
      try {
        const r = await fetch(apiUrl(p), { credentials: "same-origin", headers: { accept: "application/json" } });
        const text = await r.text();
        let j = null;
        try { j = JSON.parse(text); } catch { /* ignore */ }
        if (!j || typeof j !== "object") return { ok: false, error: "网络返回异常，请稍后重试。" };
        return j;
      } catch {
        return { ok: false, error: "连接本地服务失败，请稍后再试。" };
      }
    }

    async function apiPost(p, body) {
      try {
        const r = await fetch(apiUrl(p), {
          method: "POST", credentials: "same-origin",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(body || {}),
        });
        const text = await r.text();
        let j = null;
        try { j = JSON.parse(text); } catch { /* ignore */ }
        if (!j || typeof j !== "object") return { ok: false, error: "网络返回异常，请稍后重试。" };
        return j;
      } catch {
        return { ok: false, error: "连接本地服务失败，请稍后再试。" };
      }
    }

    function fmtTime(ts) {
      if (!ts) return "";
      try {
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) return "";
        const p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      } catch { return ""; }
    }

    function safeHttpUrl(u) {
      return typeof u === "string" && /^https?:\/\//i.test(u) ? u : "";
    }

    function valueTextOf(cur) {
      if (!cur) return "查询中…";
      if (cur.ok === false) return "读取失败";
      switch (cur.status) {
        case "ok": return cur.display || "—";
        case "unsupported": return "暂无查询";
        case "needs-setup": return "待配置";
        case "no-key": return "未配置密钥";
        case "error": return "查询失败";
        case "unknown": return "未适配";
        case "skip": return "已有显示";
        default: return "—";
      }
    }

    // 输入栏（页面底部）用：浮层底边贴在按钮上方，向上展开。
    function anchorPos(e, panelWidth) {
      try {
        const r = e.currentTarget.getBoundingClientRect();
        if (r && typeof window !== "undefined" && window.innerHeight) {
          return {
            left: Math.max(8, Math.min(r.left, window.innerWidth - (panelWidth + 16))),
            bottom: Math.max(8, window.innerHeight - r.top + 8),
          };
        }
      } catch { /* keep default pos */ }
      return { left: 12, bottom: 80 };
    }

    // 标题栏（页面顶部）用：浮层顶边贴在按钮下方，向下展开，并限制在视口内、超高可滚动。
    function belowPosFromRect(r, panelWidth) {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      return {
        left: Math.max(8, Math.min(r.left, vw - (panelWidth + 16))),
        top: Math.max(8, r.bottom + 8),
        maxHeight: Math.max(160, vh - r.bottom - 16),
      };
    }

    function anchorPosBelow(e, panelWidth) {
      try {
        const r = e.currentTarget.getBoundingClientRect();
        if (r && typeof window !== "undefined" && window.innerHeight) {
          return belowPosFromRect(r, panelWidth);
        }
      } catch { /* keep default pos */ }
      return { left: 12, top: 64 };
    }

    function usePopoverDismiss(open, setOpen, rootRef, panelRef) {
      useEffect(() => {
        if (!open || typeof document === "undefined" || !document.addEventListener) return undefined;
        const onDown = (ev) => {
          try {
            if (rootRef.current && rootRef.current.contains && rootRef.current.contains(ev.target)) return;
            if (panelRef.current && panelRef.current.contains && panelRef.current.contains(ev.target)) return;
          } catch { /* ignore */ }
          setOpen(false);
        };
        const onKey = (ev) => { if (ev.key === "Escape") setOpen(false); };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
          if (document.removeEventListener) {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey);
          }
        };
      }, [open, setOpen, rootRef, panelRef]);
    }

    function Popover(props) {
      const pos = props.pos || {};
      const anchor = (pos.top != null)
        ? { top: pos.top, maxHeight: pos.maxHeight || "calc(100dvh - 16px)", overflowY: "auto" }
        : { bottom: pos.bottom };
      return h("div", {
        ref: props.panelRef,
        role: "dialog",
        "aria-label": props.ariaLabel,
        style: Object.assign({
          position: "fixed", zIndex: 1100, width: 292, maxWidth: "calc(100vw - 16px)", boxSizing: "border-box", padding: 14,
          border: "1px solid #dcdfe6", borderRadius: 14,
          background: "#ffffff", backgroundColor: "#ffffff", opacity: 1,
          boxShadow: "0 10px 32px rgba(15,23,42,.22)", isolation: "isolate",
          fontSize: 12, lineHeight: "18px", color: POPUP_THEME["--dsw-alias-label-primary"],
          left: pos.left,
        }, anchor, POPUP_THEME),
      }, props.children);
    }

    /** 两个胶囊共用的浮层内容。opts: { title, subtitle, refreshing, canRefresh, onRefresh, manualForm } */
    function buildPanelChildren(cur, opts) {
      const o = opts || {};
      const body = [];
      const titleText = o.title || ((cur && cur.title) ? `${cur.title} · 余额` : "余额");
      body.push(h("div", { key: "head", style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, gap: 8 } },
        h("span", { style: { fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, titleText),
        o.canRefresh ? h("button", { type: "button", disabled: !!o.refreshing, style: REFRESH_BTN_STYLE, onClick: o.onRefresh }, o.refreshing ? "刷新中…" : "刷新") : null
      ));
      if (o.subtitle) {
        body.push(h("div", { key: "sub", style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary,#999)", marginBottom: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: o.subtitle }, o.subtitle));
      }

      if (!cur) {
        body.push(h("div", { key: "loading", style: { color: "var(--dsw-alias-label-secondary,#646a73)", padding: "6px 0" } }, "正在读取余额…"));
        return body;
      }
      if (cur.ok === false) {
        body.push(h("div", { key: "route-err", style: { color: "var(--dsw-alias-state-error-primary,#d13438)", lineHeight: "19px", padding: "4px 0" } }, cur.error || "本地余额服务暂时不可用"));
        return body;
      }

      if (cur.status === "ok") {
        body.push(h("div", { key: "num", style: { display: "flex", alignItems: "baseline", gap: 6, marginBottom: 4 } },
          h("span", { style: { fontSize: 24, fontWeight: 700, fontVariantNumeric: "tabular-nums" } }, cur.display || "—"),
          h("span", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary,#999)" } }, cur.manual ? "手动记录的余额" : "当前可用余额")
        ));
        if (cur.note) {
          body.push(h("div", { key: "note", style: { fontSize: 11, color: "var(--dsw-alias-label-warning,#b86e00)", marginBottom: 6 } }, cur.note));
        }
        const detail = Array.isArray(cur.detail) ? cur.detail : [];
        if (detail.length) {
          body.push(h("div", { key: "detail", style: { paddingTop: 8, marginTop: 4, borderTop: "1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))" } },
            detail.map((row, i) => h("div", { key: `d-${i}`, style: { display: "flex", justifyContent: "space-between", gap: 10, padding: "2px 0" } },
              h("span", { style: { color: "var(--dsw-alias-label-secondary,#646a73)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: String(row.label || "") }, row.label),
              h("span", { style: { fontVariantNumeric: "tabular-nums", fontWeight: 600, whiteSpace: "nowrap" } }, row.value)
            ))
          ));
        }
      } else {
        body.push(h("div", { key: "msg", style: { color: cur.status === "error" ? "var(--dsw-alias-state-error-primary,#d13438)" : "var(--dsw-alias-label-secondary,#646a73)", lineHeight: "19px", marginBottom: 8 } }, cur.message || "暂时读不到余额"));
        if (cur.status === "unsupported" || cur.status === "needs-setup") {
          const links = [];
          const setupUrl = safeHttpUrl(cur.setupUrl);
          const consoleU = safeHttpUrl(cur.consoleUrl);
          if (setupUrl) links.push(h("a", { key: "setup", href: setupUrl, target: "_blank", rel: "noopener noreferrer", style: OUTLINE_BTN_STYLE }, cur.status === "needs-setup" ? "去配置凭据 ↗" : "打开配置页 ↗"));
          if (consoleU) links.push(h("a", { key: "console", href: consoleU, target: "_blank", rel: "noopener noreferrer", style: OUTLINE_BTN_STYLE }, "打开控制台 ↗"));
          if (links.length) body.push(h("div", { key: "links", style: { display: "flex", gap: 8, flexWrap: "wrap" } }, links));
        }
      }

      if (o.manualForm) body.push(o.manualForm);

      const footerLeft = [];
      if (cur.fetchedAt) footerLeft.push(`更新于 ${fmtTime(cur.fetchedAt)}`);
      const consoleUrl = (cur.status !== "unsupported" && cur.status !== "needs-setup") ? safeHttpUrl(cur.consoleUrl) : "";
      if (footerLeft.length || consoleUrl) {
        body.push(h("div", { key: "foot", style: FOOTER_STYLE },
          h("span", null, footerLeft.join(" ")),
          consoleUrl ? h("a", { href: consoleUrl, target: "_blank", rel: "noopener noreferrer", style: LINK_STYLE }, "控制台 ↗") : null
        ));
      }
      return body;
    }

    function ProviderBalancePill(props) {
      const useProjection = props.useProjection;
      const projection = typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
      const catalogDefault = useCatalogDefaultSelection();
      const selected = projection && (projection.next || projection.lastUsed);
      const rawProvider = (selected && selected.provider) || (catalogDefault && catalogDefault.provider) || "";
      const provider = String(rawProvider).replace(/-vision$/, "");
      const visible = provider !== "" && HIDDEN_PROVIDERS.indexOf(provider) === -1;

      const [data, setData] = useState(null);
      const [open, setOpen] = useState(false);
      const [pos, setPos] = useState({ left: 12, bottom: 80 });
      const [refreshing, setRefreshing] = useState(false);
      const [manualText, setManualText] = useState("");
      const [manualCur, setManualCur] = useState("CNY");
      const [savingManual, setSavingManual] = useState(false);
      const [manualErr, setManualErr] = useState("");
      const rootRef = useRef(null);
      const panelRef = useRef(null);
      const seqRef = useRef(0);

      const load = useCallback(async (force) => {
        if (!visible) return;
        const seq = ++seqRef.current;
        if (force) setRefreshing(true);
        const r = await api(`balance?provider=${encodeURIComponent(provider)}${force ? "&refresh=1" : ""}`);
        if (seq !== seqRef.current) return;
        setData(Object.assign({}, r, { provider: (r && r.provider) || provider }));
        setRefreshing(false);
      }, [provider, visible]);

      // 切服务商 / 首次出现：清空旧读数并立即查一次，之后每 5 分钟自动刷新。
      useEffect(() => {
        if (!visible) { setData(null); setOpen(false); return undefined; }
        let alive = true;
        setData(null);
        setOpen(false);
        setManualText("");
        setManualErr("");
        setManualCur("CNY");
        void load(false);
        const onVisible = () => { if (alive && (typeof document === "undefined" || !document.hidden)) void load(false); };
        const t = setInterval(onVisible, REFRESH_MS);
        if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("visibilitychange", onVisible);
        return () => {
          alive = false;
          clearInterval(t);
          if (typeof document !== "undefined" && document.removeEventListener) document.removeEventListener("visibilitychange", onVisible);
        };
      }, [provider, visible, load]);

      usePopoverDismiss(open, setOpen, rootRef, panelRef);

      const saveManual = useCallback(async () => {
        const raw = String(manualText || "").trim();
        const num = Number(raw);
        if (!raw || !Number.isFinite(num) || num < 0) { setManualErr("请输入有效的非负数字"); return; }
        setSavingManual(true);
        setManualErr("");
        const r = await apiPost("manual", { provider, balance: num, currency: manualCur });
        setSavingManual(false);
        if (r && r.ok !== false && r.provider) {
          setData(Object.assign({}, r, { provider }));
          setManualText("");
        } else {
          setManualErr((r && r.error) || "保存失败，请稍后再试");
        }
      }, [manualText, manualCur, provider]);

      const clearManual = useCallback(async () => {
        setSavingManual(true);
        setManualErr("");
        const r = await apiPost("manual", { provider, clear: true });
        setSavingManual(false);
        if (r && r.ok !== false && r.provider) {
          setData(Object.assign({}, r, { provider }));
          setManualText("");
        } else {
          setManualErr((r && r.error) || "清除失败，请稍后再试");
        }
      }, [provider]);

      if (!visible) return null;

      const cur = data && data.provider === provider ? data : null;
      const label = (cur && cur.label) || LABELS[provider] || provider;
      const title = (cur && cur.title) || label;
      const valueText = valueTextOf(cur);
      const canRefresh = !cur || cur.ok === false || cur.status === "ok" || cur.status === "error" || cur.status === "needs-setup";
      const showManual = Boolean(cur && cur.ok !== false && (
        cur.status === "unsupported" || cur.status === "needs-setup" || cur.status === "error" || cur.manual === true
      ));

      const manualForm = showManual ? h("div", { key: "manual", style: { marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))" } },
        h("div", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary,#999)", marginBottom: 5 } }, cur.manual ? "修改手动余额（对照控制台填写）" : "手动记录余额（对照控制台填写，仅保存在本机）"),
        h("div", { style: { display: "flex", gap: 6, alignItems: "center" } },
          h("input", {
            type: "number", step: "0.01", min: "0",
            value: manualText,
            placeholder: cur.manual ? String(cur.balance) : "可用余额",
            onChange: (e) => { setManualText(e.target.value); if (manualErr) setManualErr(""); },
            style: INPUT_STYLE,
            "aria-label": `${label} 手动余额`,
          }),
          h("select", { value: manualCur, onChange: (e) => setManualCur(e.target.value), style: SELECT_STYLE, "aria-label": "币种" },
            ["CNY", "USD", "EUR"].map((c) => h("option", { key: c, value: c }, c))
          ),
          h("button", { type: "button", disabled: savingManual, style: SAVE_BTN_STYLE, onClick: () => { void saveManual(); } }, savingManual ? "保存中…" : "保存")
        ),
        cur.manual ? h("button", {
          type: "button", disabled: savingManual,
          style: { marginTop: 6, border: 0, background: "transparent", padding: 0, cursor: "pointer", color: "var(--dsw-alias-label-tertiary,#8a9099)", fontSize: 11, textDecoration: "underline" },
          onClick: () => { void clearManual(); },
        }, "清除手动记录") : null,
        manualErr ? h("div", { style: { color: "var(--dsw-alias-state-error-primary,#d13438)", fontSize: 11, marginTop: 5 } }, manualErr) : null
      ) : null;

      const panelBody = h(Popover, { panelRef, pos, ariaLabel: `${title} 余额` },
        buildPanelChildren(cur, {
          title: `${title} · 余额`,
          canRefresh,
          refreshing,
          onRefresh: () => { void load(true); },
          manualForm,
        })
      );

      return h("span", { ref: rootRef, style: { display: "inline-flex", alignItems: "center", position: "relative" } },
        h("button", {
          type: "button",
          style: TRIGGER_STYLE,
          title: `点击查看 ${title} 余额`,
          "aria-haspopup": "dialog",
          "aria-expanded": open,
          onClick: (e) => {
            setPos(anchorPos(e, 292));
            setOpen(!open);
          },
        }, `${label} · ${valueText}`),
        open ? (createPortal ? createPortal(panelBody, document.body) : panelBody) : null
      );
    }

    /**
     * 顾问余额胶囊：放在会话标题栏操作区（conversation.session.header.actions），
     * order 0.5 → 排在「顾问」（默认 order 0）与「费用明细」（order 1）之间。
     * 显示顾问模型（dsh-advisor 生效模型：本会话审阅模型覆盖优先，否则全局配置）所用服务商的余额。
     * 插槽 inject 会把当前 sessionId 传进来，切换本会话审阅模型后余额随之刷新。
     */
    function AdvisorBalancePill(props) {
      const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
      const [data, setData] = useState(null);
      const [open, setOpen] = useState(false);
      const [pos, setPos] = useState({ left: 12, top: 64 });
      const [refreshing, setRefreshing] = useState(false);
      const rootRef = useRef(null);
      const panelRef = useRef(null);
      const seqRef = useRef(0);
      const [advisorAvailable, setAdvisorAvailable] = useState(null);
      // 最近一次查到的顾问生效目标（provider\0model），用于比对本会话是否切换了审阅模型。
      const targetKeyRef = useRef("");

      const load = useCallback(async (force) => {
        const seq = ++seqRef.current;
        if (force) setRefreshing(true);
        const params = [];
        if (sessionId) params.push(`sessionId=${encodeURIComponent(sessionId)}`);
        if (force) params.push("refresh=1");
        const r = await api(`advisor${params.length ? `?${params.join("&")}` : ""}`);
        if (seq !== seqRef.current) return;
        const next = r && typeof r === "object" ? r : { ok: false, error: "网络返回异常，请稍后重试。" };
        if (typeof next.advisorAvailable === "boolean") setAdvisorAvailable(next.advisorAvailable);
        if (next.advisorAvailable === true) {
          const p = String(next.advisorProvider || next.provider || "").trim();
          const m = String(next.model || "").trim();
          targetKeyRef.current = `${p}\u0000${m}`;
        }
        setData(next);
        setRefreshing(false);
      }, [sessionId]);

      // dsh-advisor 切换本会话审阅模型不会广播事件：轻量轮询当前生效的 provider/model，
      // 发现变化才重新查余额；不增加外部余额接口的调用频率。
      const checkTarget = useCallback(async () => {
        if (typeof document !== "undefined" && document.hidden) return;
        const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
        const r = await api(`advisor-target${query}`);
        if (!r || r.ok === false) return;
        if (r.advisorAvailable === false) {
          ++seqRef.current;
          setAdvisorAvailable(false);
          setRefreshing(false);
          setOpen(false);
          return;
        }
        const key = `${String(r.provider || "").trim()}\u0000${String(r.model || "").trim()}`;
        const prev = targetKeyRef.current;
        if (!prev) { targetKeyRef.current = key; return; }
        if (key !== prev) {
          targetKeyRef.current = key;
          void load(false);
        }
      }, [sessionId, load]);

      useEffect(() => {
        targetKeyRef.current = "";
        setData(null);
        setOpen(false);
        void load(false);
        return () => { ++seqRef.current; };
      }, [load]);

      const needsRetry = advisorAvailable === null && data !== null;
      useEffect(() => {
        if (needsRetry) {
          let retrying = false;
          const retry = async () => {
            if (retrying || (typeof document !== "undefined" && document.hidden)) return;
            retrying = true;
            try { await load(false); } finally { retrying = false; }
          };
          if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", retry);
          if (typeof window !== "undefined") window.addEventListener?.("focus", retry);
          return () => {
            if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", retry);
            if (typeof window !== "undefined") window.removeEventListener?.("focus", retry);
          };
        }
        if (!advisorAvailable) return;
        let alive = true;
        const poll = () => { if (alive) void checkTarget(); };
        const refresh = () => {
          if (!alive) return;
          if (typeof document !== "undefined" && document.hidden) return;
          void load(false);
        };
        const targetTimer = setInterval(poll, ADVISOR_TARGET_POLL_MS);
        const refreshTimer = setInterval(refresh, REFRESH_MS);
        if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("visibilitychange", refresh);
        if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("focus", poll);
        return () => {
          alive = false;
          clearInterval(targetTimer);
          clearInterval(refreshTimer);
          if (typeof document !== "undefined" && document.removeEventListener) document.removeEventListener("visibilitychange", refresh);
          if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("focus", poll);
        };
      }, [advisorAvailable, needsRetry, load, checkTarget]);

      // 打开浮层时立即核对一次，避免刚切换模型就点开时看到旧目标。
      useEffect(() => {
        if (open && advisorAvailable) void checkTarget();
      }, [advisorAvailable, open, checkTarget]);

      usePopoverDismiss(open, setOpen, rootRef, panelRef);

      // 打开期间窗口尺寸/缩放变化时重新贴合按钮下沿，避免浮层跑出视口。
      useEffect(() => {
        if (!open || typeof window === "undefined" || !window.addEventListener) return undefined;
        const update = () => {
          try {
            const el = rootRef.current;
            if (!el || typeof el.getBoundingClientRect !== "function") return;
            setPos(belowPosFromRect(el.getBoundingClientRect(), 292));
          } catch { /* ignore */ }
        };
        window.addEventListener("resize", update);
        return () => { window.removeEventListener("resize", update); };
      }, [open]);

      if (!advisorAvailable) return null;
      const cur = data;
      const valueText = valueTextOf(cur);
      const provider = (cur && cur.ok !== false && (cur.advisorProvider || cur.provider)) || "";
      const model = (cur && cur.ok !== false && cur.model) || "";
      const label = (cur && cur.ok !== false && cur.label) || provider || "顾问";
      const title = `顾问模型 · ${label} 余额`;
      const subtitle = provider ? `当前顾问模型：${provider}${model ? ` · ${model}` : ""}` : "";
      const canRefresh = !cur || cur.ok === false || cur.status === "ok" || cur.status === "error" || cur.status === "needs-setup";

      const panelBody = h(Popover, { panelRef, pos, ariaLabel: title },
        buildPanelChildren(cur, {
          title,
          subtitle,
          canRefresh,
          refreshing,
          onRefresh: () => { void load(true); },
        })
      );

      return h("span", { ref: rootRef, style: { display: "inline-flex", alignItems: "center", position: "relative" } },
        h("button", {
          type: "button",
          className: HEADER_PILL_CLASS,
          title: provider ? `点击查看顾问模型（${provider}${model ? ` · ${model}` : ""}）的余额` : "点击查看顾问模型余额",
          "aria-haspopup": "dialog",
          "aria-expanded": open,
          onClick: (e) => {
            setPos(anchorPosBelow(e, 292));
            setOpen(!open);
          },
        }, `顾问余额 ${valueText}`),
        open ? (createPortal ? createPortal(panelBody, document.body) : panelBody) : null
      );
    }

    function apply(ctx) {
      ensureStyles();
      // 可选依赖：拿不到 modelDirectories 时仍按原投影逻辑工作（只是新会话可能不显示）。
      if (ctx && typeof ctx.inject === "function") {
        ctx.inject(["modelDirectories"], (scope) => { bindModelCatalogStore(scope); });
      }
      ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
        name: "conversation.input.right",
        id: "dsh-provider-balance-composer-pill",
        order: 6,
      }, ProviderBalancePill));

      ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
        name: "conversation.session.header.actions",
        id: "dsh-provider-balance-advisor",
        order: 0.5,
        inject: (sessionId) => ({ sessionId }),
      }, AdvisorBalancePill));
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.name = "dsh-provider-balance-client";
    return module.exports;
  },
});