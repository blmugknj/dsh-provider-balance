> 顾问余额只在 DSH 已加载顾问插件时显示；普通余额不依赖顾问。

# @bmgn/dsh-provider-balance · 各服务商余额

在 DSH 做两件事：

1. **输入栏余额胶囊**（`conversation.input.right` 插槽，豆包/WorkBuddy 积分胶囊旁边）：显示**当前会话所选模型服务商**的账户余额，切换服务商时自动换成对应平台的余额，点击胶囊可看明细、说明或手动记录余额。
2. **顾问余额胶囊**（`conversation.session.header.actions` 插槽，`order: 0.5`，排在「顾问」和「费用明细」之间）：显示顾问模型（`dsh-advisor` 的生效模型：本会话审阅模型覆盖优先，否则全局配置的 provider/model）所在服务商的余额，在顾问面板切换本会话模型后自动跟随刷新，点击可看明细或强制刷新。

## 显示效果

| 服务商（provider id） | 胶囊显示 | 查询方式（2026-12-28 实测） |
| --- | --- | --- |
| DeepSeek（`deepseek-official` / `deepseek-account`） | `DeepSeek · ¥17.30` | `GET https://api.deepseek.com/user/balance`；DSH 桌面端「DeepSeek 账号」与 DeepSeek API 共用同一个查询；`deepseek-account` 浮层注明「余额来源：已配置的 DeepSeek API Key」，避免切换登录账号时误认余额 |
| Kimi（`kimi`） | `Kimi · ¥13.25` | `GET https://api.moonshot.cn/v1/users/me/balance` |
| 智谱 GLM（`zhipu`） | `GLM · ¥0.00` | `GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report` |
| 阶跃星辰（`stepfun`） | `阶跃 · ¥14.99` | `GET https://api.stepfun.com/v1/accounts` |
| MiniMax（`minimax`） | `MiniMax · ¥15.00` | `GET https://api.minimaxi.com/account/query_balance` |
| PanghuAI（`panghu`） | `PanghuAI · $12.35` | `GET https://api.v7cn.cn/v1/account`（钱包以美元计价）；接口不返回套餐余额（`subscriptions` 为空数组），浮层注明仅显示钱包余额 |
| 胖虎 DeepSeek（`panghu-deepseek`） | `胖虎 DeepSeek · $x.xx` | 与 `panghu` 同网关同余额接口，使用独立凭据 `PANGHU_DEEPSEEK_API_KEY`；同样只显示钱包余额 |
| 雨云（`rainyun`） | `雨云 · ¥5.00` | `GET https://ai.rainyun.com/api/usage/token/`（Bearer API Key）取 `user_quota.total_available` 账户剩余额度，再按公开 `GET https://ai.rainyun.com/api/status` 的 `quota_per_unit` / `usd_exchange_rate` 换算人民币（`342466 ÷ 500000 × 7.3 = ¥5.00`）；同时显示当前 Key 已用额度 |
| 阿里云百炼（`aliyun`） | `百炼 · 待配置` → 配置后正常显示 | 需阿里云 RAM AccessKey 调 BSS OpenAPI（`GetFundAccountAvailableAmount` + `QueryCashCoupons`，ACS3-HMAC-SHA256 签名）；代金券按券面适用产品/场景筛选后才计入 |
| 讯飞星火（`xfyun`） | `星火 · 待配置` → 配置后正常显示 | 需讯飞云 CLI 登录令牌，宿主自动执行 `xfyun maas account balance --json` |
| 硅基流动（`siliconflow`） | `硅基流动 · 暂无查询` | 平台 2026-08-14 已下线 `/v1/user/info`（410），官方文档已移除、替代接口未上线；2026-12-28 实测 `/v1/user/balance` 等路径均 404 |
| 商汤（`sensenova`） | `商汤 · 暂无查询` | API Key 无余额接口；控制台积分接口只认网页登录态，不是面向用户的官方授权方式，本插件不接入（2026-12-28 实测） |
| 天翼（`teleai`） | `天翼 · 暂无查询` | API Key 无余额接口；控制台接口要求登录令牌且请求加密签名（2026-12-28 实测用 API Key 返回 401） |
| 蚂蚁数科（`ant-maas`） | `蚂蚁数科 · 暂无查询` | API Key 无余额接口；控制台余额接口只认网页登录 Cookie，不是面向用户的官方授权方式，本插件不接入（2026-12-28 实测） |

### 百炼 / 星火怎么启用自动查询

- **百炼**：在 DSH 凭据库（`~/.dsh/.credentials.yaml` 的 `refs`，或环境变量）添加 `ALIBABA_CLOUD_ACCESS_KEY_ID` 和 `ALIBABA_CLOUD_ACCESS_KEY_SECRET`。RAM 用户授予只读权限 `AliyunBSSReadOnlyAccess` 即可，代金券还需 `bss:DescribeCoupons`；可选 `ALIBABA_CLOUD_SECURITY_TOKEN`。配置入口：<https://ram.console.aliyun.com/users>。
  - 代金券筛选规则：只计入 `Status` 为可用、在有效期内、`ApplicableProducts`（适用产品）包含通用/百炼/DashScope/Model Studio 且 `ApplicableScenarios`（适用场景）包含通用/按量付费的券；不匹配的券在明细里单列「其他代金券（不适用于百炼）」、不计入余额，缺少适用信息或时间信息的券计入「信息不完整（未计入）」。实际能否抵扣以阿里云控制台「费用与成本 → 卡券」为准。
- **星火**：安装讯飞云 CLI（二选一：`npm i -g @xfyun/cli`，或装到独立目录 `npm install --prefix ~/.dsh/tools/xfyun-cli @xfyun/cli`），到 <https://console.xfyun.cn/xfyun-cli/tokens> 创建 CLI 令牌，执行 `xfyun console login "<令牌>"`（也可 `--token-stdin` 从标准输入传入）；之后插件会自动调用 CLI（令牌配置文件在 `%APPDATA%\xfyun-console\config.json`）。插件查找顺序：环境变量 `XFYUN_CLI_PATH` → `~/.dsh/tools/xfyun-cli/node_modules/.bin` → `%APPDATA%\npm` / `%LOCALAPPDATA%\npm` → `PATH`。

### 手动记录余额

硅基流动 / 商汤 / 天翼 / 蚂蚁数科没有可用的自动查询通道：仍可在输入栏胶囊浮层里手动记录余额兜底（也可直接看控制台）。手动余额存在 `~/.dsh/provider-balance-manual.json`（`{ "providers": { "<id>": { "balance": number, "currency": "CNY|USD|EUR", "updatedAt": ms } } }`），浮层里也可以清除。

以下服务商由已有插件负责显示，本插件**不重复画胶囊**（见 `HIDDEN_PROVIDERS`）：

- `ark`、`doubao-cloud` → `dsh-doubao-console` 的「豆包 · 积分」胶囊
- `workbuddy`、`workbuddy-global` → `dsh-connect-workbuddy` 的「WB CN · 积分」胶囊

遇到目录里没有的新服务商：胶囊显示 `<id> · 未适配`，点开提示尚未内置查询规则。

## 工作方式

- **宿主**（`lib/index.js`）：注册本机回环路由（前缀 `/plugins/dsh-provider-balance`，只接受 127.0.0.1 / localhost 同源请求，校验 `Host` 与 `Origin`）：
  - `GET /balance?provider=<id>[&refresh=1]`
  - `GET /advisor[?refresh=1][&sessionId=<id>]`：读取该会话生效的顾问模型（`dsh-advisor` 的会话覆盖优先，否则全局配置）并返回对应服务商余额
  - `GET /advisor-target[?sessionId=<id>]`：轻量只读，仅返回当前生效的顾问 `provider`/`model` 及来源（`session`/`global`），供前端比对是否切换模型，不触发外部余额查询
  - `GET /catalog`
  - `POST /manual`：JSON `{ provider, balance, currency }` 保存手动余额，或 `{ provider, clear: true }` 清除
  余额只在本机进程内查询和缓存（默认 30 秒），不经过第三方。
- **服务商与凭据**（`lib/balance-service.js`）：从 DSH 的 `configEditor` 活跃条目读取服务商配置：
  - `llm-pi-ai` 的 `providers[providerId].apiKeyEnv`（优先）→ `llm-deepseek` 的 `apiKeyEnv`（`deepseek-official` / `deepseek-account`）→ `lib/catalog.js` 里的默认凭据名兜底。
  - 顾问模型优先调用宿主可选服务 `advisor.getSession(sessionId)` 读取该会话的 `effectiveModel`（包含「本会话的审阅模型」覆盖，会话销毁/重置后由 dsh-advisor 自动回退全局默认）；服务不可用、会话不在线或未传 `sessionId` 时回退到 `id: advisor` 条目的 `provider`/`model`。这两个字段是 schema `.volatile()` 字段，运行时是 `{ get() }` 引用对象，需先解包（`unwrapConfigValue`）。
  - API Key 通过 DSH 的 `credentials.resolve(name)` 解析（与 `dsh-cost-meter` 相同），取不到时退回 `process.env[name]`。**Key 只在宿主进程内用于请求对应平台自己的余额接口，不会返回给浏览器。**
- **适配器**（`lib/balance.js`）：纯逻辑，每家一个 `ADAPTERS.xxx(apiKey, fetchImpl, opts)`，单次请求 12 秒超时，统一把结果整理成
  `{ ok, provider, label, title, status, balance, currency, display, detail: [{label,value}], note, message, consoleUrl, setupUrl?, manual?, manualUpdatedAt?, fetchedAt, cached }`。
  `status` 取值：`ok` / `needs-setup` / `unsupported` / `no-key` / `error` / `unknown` / `skip`。手动余额存在时优先于 `needs-setup`/`unsupported` 显示为 `ok` + `manual: true`。
- **客户端**（`lib/client.js`）：
  - `conversation.input.right` 插槽（`id: dsh-provider-balance-composer-pill`，`order: 6`，排在 WorkBuddy=4、豆包=5 之后）；从 `useProjection("modelSelection")` 取当前服务商（去掉 `-vision` 后缀）；新会话投影为空时回退到宿主模型目录的默认模型（`ctx.modelDirectories.catalogState` 的 `catalog.value.default`）并订阅目录变化，避免新会话不显示胶囊；切换时立即重查，之后每 5 分钟自动刷新；浮层含「刷新」、控制台链接、手动余额表单。
  - `conversation.session.header.actions` 插槽（`id: dsh-provider-balance-advisor`，`order: 0.5`，排在顾问与费用明细之间，`inject: (sessionId) => ({ sessionId })` 传入当前会话 ID）；显示「顾问余额 <金额>」，浮层标题「顾问模型 · <服务商> 余额」，副标题显示当前生效的顾问模型。由于 dsh-advisor 切换本会话审阅模型不会广播前端事件，胶囊每 2 秒（以及窗口聚焦/打开浮层时）轻量请求本机 `/advisor-target?sessionId=…` 比对 `provider`/`model`，发现变化才重新请求 `/advisor?sessionId=…` 查新服务商余额；不增加外部余额接口的调用频率。浮层**从按钮下沿向下展开**（`anchorPosBelow`，`top = rect.bottom + 8`，最大高度按视口剩余空间计算并可滚动），避免在标题栏向上弹出时被窗口顶部裁掉；输入栏胶囊仍向上展开。

## 文件

```
dsh-provider-balance/
├── package.json            DSH 插件清单（bundle patch + client 入口）
├── cordis.patch.yml        - insert: id dsh-provider-balance
├── lib/
│   ├── index.js            宿主入口：回环 HTTP 路由
│   ├── balance-service.js  配置读取（含 volatile 解包）、凭据解析、缓存/并发去重、手动余额、顾问目标解析
│   ├── balance.js          余额查询适配器（含阿里云 BSS 签名、讯飞云 CLI）与格式化
│   ├── catalog.js          服务商目录（短名、凭据名、控制台链接、无接口原因、配置指引）
│   └── client.js           输入栏胶囊 + 顾问胶囊 + 浮层（window.__ModuleLoader__ 模块）
├── test/balance.test.mjs   单元测试（node --test，39 项）
└── README.md
```

## 测试

```powershell
cd dsh-provider-balance
node --test test/balance.test.mjs
```

## 安装

在 DSH desktop profile 的 `package.json` 中将本插件目录加入 `dependencies`（`link:` 或 `file:` 依赖），并把 `@bmgn/dsh-provider-balance` 追加到 `dsh.profile.bundles`。重新安装 profile 依赖并重启 DSH；修改前先备份 profile 配置。

重启后在当前模型服务商胶囊和顾问余额胶囊中查看余额。API Key 通过 DSH 凭据库或环境变量提供，不会写入插件目录。

## 新增一个可查询的服务商

1. 在 `lib/catalog.js` 加条目（`label/title/env/adapter/consoleUrl`）。
2. 在 `lib/balance.js` 的 `ADAPTERS` 里写对应 `async xxx(apiKey, fetchImpl, opts)`，返回 `{ balance, currency, detail, note }`。只有在返回字段、额度语义和币种换算规则都与雨云兼容时才可直接复用 `queryNewApiGateway(origin, apiKey, fetchImpl)`：`/api/usage/token/` 必须返回 `user_quota.total_available`（账户可用额度）且 `/api/status` 为 `quota_display_type=CNY`、`quota_per_unit` / `usd_exchange_rate` 换算一致；只返回令牌额度或非人民币展示的网关会报错提示不兼容，需要单独核对适配。
3. 在 `lib/client.js` 的 `LABELS` 补上短名（仅影响首次加载时的占位文字）。
4. 在 `test/balance.test.mjs` 补一条模拟返回的测试，跑 `node --test`。