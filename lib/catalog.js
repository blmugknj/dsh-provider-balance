/**
 * dsh-provider-balance — 服务商目录。
 *
 * 每个条目：
 *   label        输入栏胶囊里的短名
 *   title        浮层标题
 *   env          默认读取 API Key 的凭据名（DSH 凭据库里的变量名）
 *   envAliases   备选凭据名（兼容其他常见命名）
 *   adapter      余额查询适配器（见 balance.js）；没有 adapter 表示平台未开放 API 查询
 *   credentialMode  adapter 需要什么凭据：
 *                   'api-key'（默认）→ 用服务商 API Key（env/apiKeyEnv）
 *                   'extra'          → 用 extraCreds 里列的额外凭据（如阿里云 RAM AccessKey）
 *                   'cli'            → 用本机 CLI 的登录态（如讯飞云 CLI）
 *   extraCreds   额外凭据的变量名列表（读 DSH 凭据库 / 环境变量）
 *   setupMessage 凭据/CLI 未配置时给用户的配置指引
 *   setupUrl     配置指引对应的入口链接
 *   reason       没有 adapter 时展示给用户的说明
 *   note         浮层里的补充说明（查询成功时显示）
 *   consoleUrl   平台控制台地址（浮层里的「打开控制台」链接）
 */

export const CATALOG = {
  'deepseek-official': {
    label: 'DeepSeek',
    title: 'DeepSeek',
    env: 'DEEPSEEK_API_KEY',
    adapter: 'deepseek',
    consoleUrl: 'https://platform.deepseek.com/usage',
  },
  // DSH 桌面端自带的「DeepSeek 账号」登录通道：和 DeepSeek API 是同一个平台账户、同一笔余额，
  // 共用 /user/balance 接口与 DEEPSEEK_API_KEY 凭据，避免在模型菜单选它时显示「未适配」。
  'deepseek-account': {
    label: 'DeepSeek',
    title: 'DeepSeek（账号）',
    env: 'DEEPSEEK_API_KEY',
    adapter: 'deepseek',
    note: '余额来源：已配置的 DeepSeek API Key；若切换登录账号，余额仍按该 Key 所属账户显示',
    consoleUrl: 'https://platform.deepseek.com/usage',
  },
  kimi: {
    label: 'Kimi',
    title: 'Kimi（月之暗面）',
    env: 'KIMI_API_KEY',
    envAliases: ['MOONSHOT_API_KEY'],
    adapter: 'moonshot',
    consoleUrl: 'https://platform.moonshot.cn/console/account',
  },
  zhipu: {
    label: 'GLM',
    title: '智谱 GLM',
    env: 'ZHIPU_API_KEY',
    envAliases: ['GLM_API_KEY'],
    adapter: 'zhipu',
    consoleUrl: 'https://open.bigmodel.cn/overview',
  },
  minimax: {
    label: 'MiniMax',
    title: 'MiniMax',
    env: 'MINIMAX_API_KEY',
    envAliases: ['MINIMAX_CN_API_KEY'],
    adapter: 'minimax',
    consoleUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  },
  stepfun: {
    label: '阶跃',
    title: '阶跃星辰 StepFun',
    env: 'STEPFUN_API_KEY',
    envAliases: ['STEP_API_KEY'],
    adapter: 'stepfun',
    consoleUrl: 'https://platform.stepfun.com/account-overview',
  },
  panghu: {
    label: 'PanghuAI',
    title: 'PanghuAI（胖虎AI）',
    env: 'PANGHU_API_KEY',
    adapter: 'panghu',
    note: '这里显示的是钱包余额；套餐余额（如「套餐今日剩」）仅在网页控制台显示，官方 API Key 接口暂未返回',
    consoleUrl: 'https://chaxun.fusrx.cn/keys',
  },
  // 胖虎 DeepSeek 通道：与 panghu 同网关（api.v7cn.cn），使用独立 API Key，余额同样走 GET /v1/account。
  'panghu-deepseek': {
    label: '胖虎 DeepSeek',
    title: '胖虎 DeepSeek（PanghuAI）',
    env: 'PANGHU_DEEPSEEK_API_KEY',
    adapter: 'panghu',
    note: '这里显示的是钱包余额；套餐余额（如「套餐今日剩」）仅在网页控制台显示，官方 API Key 接口暂未返回',
    consoleUrl: 'https://chaxun.fusrx.cn/keys',
  },
  // 雨云 AI 大模型（New API 网关）：令牌用量接口返回账户可用额度，按站点公开的 quota_per_unit / 汇率折算为人民币。
  rainyun: {
    label: '雨云',
    title: '雨云 AI 大模型',
    env: 'RAINYUN_API_KEY',
    adapter: 'rainyun',
    note: '显示的是雨云 AI 大模型账户（当前 API Key 所属账户）的剩余可用额度，按站点公开额度配置折算为人民币',
    consoleUrl: 'https://app.rainyun.com/apps/ai/models',
  },

  // —— 以下是有真实查询通道、但需要额外凭据/CLI 的服务商 ——
  aliyun: {
    label: '百炼',
    title: '阿里云百炼（千问）',
    env: 'DASHSCOPE_API_KEY',
    adapter: 'aliyun',
    credentialMode: 'extra',
    extraCreds: [
      'ALIBABA_CLOUD_ACCESS_KEY_ID',
      'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
      'ALIBABA_CLOUD_SECURITY_TOKEN',
    ],
    setupMessage: '百炼的 sk- API Key 只能调模型、查不了余额。请在 DSH 凭据库添加阿里云 RAM AccessKey：ALIBABA_CLOUD_ACCESS_KEY_ID 和 ALIBABA_CLOUD_ACCESS_KEY_SECRET（RAM 用户授予只读权限 AliyunBSSReadOnlyAccess 即可，代金券还需 bss:DescribeCoupons）。',
    setupUrl: 'https://ram.console.aliyun.com/users',
    consoleUrl: 'https://billing-cost.console.aliyun.com/home',
  },
  xfyun: {
    label: '星火',
    title: '讯飞星辰 MaaS',
    env: 'XFYUN_API_KEY',
    adapter: 'xfyun',
    credentialMode: 'cli',
    setupMessage: '讯飞的 API Key 不能查余额。请安装讯飞云 CLI（npm i -g @xfyun/cli，或装到独立目录 ~/.dsh/tools/xfyun-cli），到 console.xfyun.cn/xfyun-cli/tokens 创建 CLI 令牌后执行 xfyun console login "<令牌>"，本插件会自动调用 xfyun maas account balance --json 查询。',
    setupUrl: 'https://console.xfyun.cn/xfyun-cli/tokens',
    consoleUrl: 'https://maas.xfyun.cn/',
  },

  // —— 以下是平台未开放可用余额查询接口的服务商（2026-12-28 核实）——
  sensenova: {
    label: '商汤',
    title: '商汤 SenseNova',
    env: 'SENSENOVA_API_KEY',
    reason: '商汤的 API Key 查不了余额；其控制台积分接口只认网页登录态，不是面向用户的官方授权方式，本插件不接入，暂时无法自动查询。',
    consoleUrl: 'https://platform.sensenova.cn/console',
  },
  'ant-maas': {
    label: '蚂蚁数科',
    title: '蚂蚁数科 MaaS',
    env: 'ANT_MAAS_API_KEY',
    reason: '蚂蚁数科 MaaS 的 API Key 查不了余额；其控制台余额接口只认网页登录 Cookie，不是面向用户的官方授权方式，本插件不接入，暂时无法自动查询。',
    consoleUrl: 'https://maas.antdigital.com/',
  },
  siliconflow: {
    label: '硅基流动',
    title: '硅基流动 SiliconFlow',
    env: 'SILICONFLOW_API_KEY',
    envAliases: ['SILICONFLOW_CN_API_KEY'],
    reason: '硅基流动已于 2026-08-14 下线 /v1/user/info 余额接口（现在返回 410），官方文档也已移除该接口、替代接口尚未上线（2026-12-28 实测 /v1/user/balance 等路径均为 404），用 API Key 查不到余额，暂时无法自动查询。',
    consoleUrl: 'https://cloud.siliconflow.cn/',
  },
  teleai: {
    label: '天翼',
    title: '天翼 AI 开放平台',
    env: 'TELEAI_API_KEY',
    reason: '天翼 AI 开放平台的 API Key 没有余额查询接口；控制台余额接口（consoleDashboard/getBalance 等）要求登录令牌且请求做了加密签名（2026-12-28 实测用 API Key 调用返回 401），暂时无法自动查询。',
    consoleUrl: 'https://www.teleai.com.cn/',
  },
};

/**
 * 这些服务商的输入栏余额由已有插件负责，本插件不重复显示：
 *   ark / doubao-cloud  → dsh-doubao-console（豆包积分胶囊）
 *   workbuddy / workbuddy-global → dsh-connect-workbuddy（WB 积分胶囊）
 */
export const HIDDEN_PROVIDERS = ['ark', 'doubao-cloud', 'workbuddy', 'workbuddy-global'];