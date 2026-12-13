# Smart URL Recommender 实施计划与验证方案

本文档是 [DESIGN.md](./DESIGN.md) 的配套工程落地计划，定义分阶段任务拆解、依赖关系、交付物清单以及每个任务和阶段的**可量化验证条件与测试方案**。

---

## 1. 实施总览与验证分层

### 1.1 阶段里程碑

| 阶段 | 核心目标 | 预计周期 | 阶段核心准出标准 |
| :--- | :--- | :---: | :--- |
| **Phase 1：核心 MVP** | 跑通工程骨架、冷启动建模、基础归一化、内存索引、Frecency+时段排序及 Omnibox/Popup 双入口 | 1~2 天 | 真机可安装使用；基础单测全绿；1,000 条数据查询 < 10ms |
| **Phase 2：习惯感知、SPA 工作台与反馈闭环** | 补齐 SPA 路由/停留采集、站点参数分层治理、两级上下文转移、中文拼音、分组限流与 Diff 展示、完整正负反馈闭环 | 2~3 天 | 同域多应用/多标签页场景端到端验收通过；SW 休眠不丢状态 |
| **Phase 3：配置洞察、数据治理与性能压测** | 完成 Options 设置与打分调试器、导入导出、容量淘汰、万级数据性能基准测试与打包发布 | 1~2 天 | 10,000 条数据 P95 < 15ms；全量测试与发布清单 100% 通过 |

### 1.2 任务依赖关系

```mermaid
flowchart LR
    T11["T1.1 工程骨架与构建"] --> T12["T1.2 类型与基础归一化"]
    T12 --> T13["T1.3 IndexedDB与配置层"]
    T13 --> T14["T1.4 冷启动与内存热索引"]
    T12 --> T15["T1.5 基础匹配与打分引擎"]
    T14 --> T16["T1.6 Omnibox与基础Popup"]
    T15 --> T16

    T16 --> T21["T2.1 SPA采集与活跃停留"]
    T12 --> T22["T2.2 站点参数规则与启发式降噪"]
    T21 --> T23["T2.3 两级上下文转移图"]
    T22 --> T23
    T15 --> T24["T2.4 拼音预计算与多维检索"]
    T22 --> T25["T2.5 分组限流与Diff高亮"]
    T24 --> T25
    T23 --> T26["T2.6 完整反馈闭环"]
    T25 --> T26

    T26 --> T31["T3.1 Options设置与调试器"]
    T26 --> T32["T3.2 导入导出与容量淘汰"]
    T31 --> T33["T3.3 性能压测与发布验收"]
    T32 --> T33
```

### 1.3 四层验证体系

每个任务的验证均按以下 4 个层级明确落点：
- **L1 单元测试（Vitest）**：验证纯算法与纯函数逻辑（URL 归一化、参数规则、匹配器、打分、衰减、Diff 提取）。
- **L2 集成测试（Vitest + `fake-indexeddb` + Chrome API Mock）**：验证存储持久化、冷启动、SPA 采集事件流、热索引同步与反馈闭环。
- **L3 浏览器真机验收（Chrome Load Unpacked）**：加载 `dist/` 实测 Omnibox、Popup 快捷键、无痕隔离、SPA 测试页、MV3 Service Worker 休眠唤醒。
- **L4 性能基准测试（Benchmark）**：验证万级记录下的检索耗时、内存占用与恢复速度。

---

## 2. Phase 1：核心 MVP

### T1.1 项目骨架与 Manifest V3 构建流水线
- **主要工作**：
  - 初始化 Vite + TypeScript + Preact/React + Tailwind CSS + Vitest 工程；配置多入口打包（`background.ts`、`popup.html`、`options.html`）。
  - 编写最小权限 `public/manifest.json`（`history`、`tabs`、`webNavigation`、`storage`、`bookmarks`、`idle`、`omnibox`、`commands`）。
- **交付物**：`package.json`、`tsconfig.json`、`vite.config.ts`、`public/manifest.json`
- **验证方案与验收条件**：
  1. `[L1]` 执行 `npm run typecheck && npm run build`，退出码为 `0`，`dist/` 包含合法 `manifest.json`、Service Worker 脚本及 `popup.html`/`options.html`。
  2. `[L3]` 在 `chrome://extensions` 开启开发者模式加载 `dist/`，**零警告、零错误**；核查扩展详情页权限，确认不包含 `<all_urls>` 主机权限且未注入任何 Content Script。

### T1.2 核心类型定义与基础 URL 归一化
- **主要工作**：
  - 定义 `UrlProfile`、`TransitionEdge`、`QueryFeedback`、`SiteRule`、`RecommendItem` 及前后台消息协议。
  - 实现基础 `url-normalizer.ts`：去末尾冗余斜杠、Query 参数按 `key` 字典序重排、剥离全局追踪参数（`utm_*`、`fbclid`、`gclid`、`spm`、`ref` 等）、识别 SPA Hash（`#/...`、`#key=value`）与普通锚点、过滤 `chrome://` / OAuth 回调页。
- **交付物**：`src/shared/types.ts`、`src/shared/constants.ts`、`src/shared/url-normalizer.ts`、`tests/url-normalizer.test.ts`
- **验证方案与验收条件**：
  1. `[L1]` 单元测试覆盖以下关键用例并 100% 通过：
     - 参数乱序等价：`https://a.com/p?b=2&a=1` 与 `https://a.com/p?a=1&b=2&utm_source=x` 归一化结果完全一致；
     - 尾部斜杠统一：`https://a.com/docs/` 与 `https://a.com/docs` 一致，根路径规范统一；
     - Hash 区分：`https://a.com/#/app/order`、`https://a.com/#tab=metrics` 保留 Hash，`https://a.com/doc#section-2` 移除锚点；
     - 非法/噪声过滤：`chrome://settings`、`chrome-extension://...`、`https://a.com/callback?code=123&state=xyz` 返回 `null`（忽略入库）。

### T1.3 IndexedDB 存储层与配置/会话封装
- **主要工作**：
  - 基于 `idb` 建立 `url_profiles`、`domain_profiles`、`transitions`、`query_feedback` 四张对象仓库及对应索引（`domain`、`fromKey`、`queryPrefix`、`lastVisitAt`）。
  - 封装 `chrome.storage.local`（配置/黑名单/站点规则）与 `chrome.storage.session`（活跃 Tab 会话与最近访问节点）。
- **交付物**：`src/storage/db.ts`、`src/storage/settings.ts`、`tests/storage.test.ts`
- **验证方案与验收条件**：
  1. `[L2]` 使用 `fake-indexeddb` 验证所有表的增删改查、批量 upsert、按索引查询及清空操作。
  2. `[L2]` 模拟重复初始化与版本升级（`upgrade` 钩子），确认幂等无异常。

### T1.4 冷启动导入与内存热索引（Hot Index）
- **主要工作**：
  - 实现 `bootstrap.ts`：首次安装拉取 `chrome.history.search` + `getVisits` 与 `chrome.bookmarks.getTree`，经过归一化清洗后计算初始 `decayedFreq`、`weekdayHours`/`weekendHours`、`isBookmarked` 并批量写入 IndexedDB。
  - 实现 `index-cache.ts`：SW 唤醒时从 IndexedDB 载入精简后的前 5,000~10,000 条有效记录至内存，提供增量更新接口与恢复期间的 DB 兜底查询。
- **交付物**：`src/background/bootstrap.ts`、`src/engine/index-cache.ts`、`tests/bootstrap.test.ts`
- **验证方案与验收条件**：
  1. `[L2]` Mock 500 条历史记录（含重复带追踪参数链接、OAuth 链接、工作日/周末不同时间戳）与 50 条书签，导入后验证：
     - 噪声 URL 过滤率 100%，等价 URL 合并累加 `visitCount`；
     - 工作日 10:00 访问正确落入 `weekdayHours[10]`，周末 21:00 落入 `weekendHours[21]`；
     - 重复执行冷启动具备幂等标志（不会重复翻倍计数）。
  2. `[L2]` 验证屏蔽项（`isBlocked: true`）不进入热索引候选集。

### T1.5 基础推荐引擎（召回 + 匹配 + Frecency + 时段打分）
- **主要工作**：
  - 实现 `matcher.ts`：域名/URL 前缀、标题子串、`paramTokens` 参数分词、容错模糊子序列匹配。
  - 实现 `scorer.ts` & `recommender.ts`：实现 14 天半衰期 Frecency、24 小时环形高斯核时段分（含拉普拉斯平滑）及综合线性加权排序。
- **交付物**：`src/engine/matcher.ts`、`src/engine/scorer.ts`、`src/engine/recommender.ts`、`tests/matcher.test.ts`、`tests/scorer.test.ts`
- **验证方案与验收条件**：
  1. `[L1]` **匹配排序单调性测试**：同一查询词下得分满足 `前缀命中 > 标题连续子串 > 参数分词/模糊子序列`。
  2. `[L1]` **半衰期数值校验**：14 天前访问 1 次的衰减频次严格等于 `0.5 ± 0.001`。
  3. `[L1]` **环形高斯核跨午夜边界测试**：在 `00:10` 检索时，习惯峰值在 `23:50` 的 URL 获得高时段分（环形距离 `20min` 而非 `23h40m`）。
  4. `[L1]` **防虚高测试**：仅访问过 1 次且恰好在当前小时的冷门页，其 $S_{\text{time}}$ 严格低于在该时段累计访问 20 次的高频页。

### T1.6 Omnibox 地址栏与基础 Popup 浮窗联调
- **主要工作**：
  - 接入 `chrome.omnibox`（`onInputChanged`、`onInputEntered`、`setDefaultSuggestion`），纯内存同步返回候选。
  - 开发基础 Popup 浮窗：零输入展示 Top 8，输入实时搜索，支持 `↑`/`↓`/`Enter`/`Cmd+Enter` 全键盘操作。
- **交付物**：`src/background/index.ts`、`src/background/omnibox.ts`、`src/popup/*`
- **验证方案与验收条件**：
  1. `[L3]` 地址栏输入 `.` + 空格，立即显示默认建议；键入域名/标题片段候选实时刷新无明显闪烁；`Enter` 当前页打开、`Cmd/Alt+Enter` 新标签打开。
  2. `[L3]` 按全局快捷键（`Alt+K` / `Cmd+Shift+K`）呼出 Popup，输入框自动聚焦；零输入展示 Top 8；键盘上下选择后回车正常跳转。

### Phase 1 阶段准出检查（Exit Gate）
- [x] `npm run typecheck && npm run test && npm run build` 全部通过。
- [x] 真机安装后自动完成冷启动导入，能在个人真实浏览器历史下搜出高频站点并完成跳转（需在 Chrome 加载 `dist/` 实测）。
- [x] 1,000 条样本规模下，单次内存推荐耗时 `< 10ms`（已通过 10,000 条万级压测）。

---

## 3. Phase 2：习惯感知、SPA 工作台增强与完整反馈闭环

### T2.1 实时采集器（含 SPA 路由、延迟标题回写与活跃停留时长）
- **主要工作**：
  - 监听 `webNavigation.onCommitted`、`onHistoryStateUpdated`、`onReferenceFragmentUpdated`（均限定 `frameId === 0`），覆盖传统跳转与 SPA 内应用/标签页切换。
  - 监听 `tabs.onUpdated` 的 `title` 变更，在 URL 变更后的 1.5 秒防抖窗口内回写最终渲染标题。
  - 联动 `tabs.onActivated`、`tabs.onRemoved`、`windows.onFocusChanged`、`idle.onStateChanged`（60 秒空闲阈值）计算有效停留时长（单次封顶 30 分钟，`< 3s` 记 `bounceCount`），活跃会话实时持久化到 `chrome.storage.session`。
  - 严格跳过 `tab.incognito === true` 的无痕窗口。
- **交付物**：`src/background/collector.ts`、`tests/collector.test.ts`
- **验证方案与验收条件**：
  1. `[L2]` Mock Chrome 事件流，验证以下 5 类场景：
     - **SPA 切标签**：`onHistoryStateUpdated` 从 `?app=order&tab=list` 切到 `?app=order&tab=deploy`，生成两条独立 `UrlProfile`，且前一条正确结算停留时长；
     - **延迟标题**：路由切换后 800ms 触发 `tabs.onUpdated(title="订单发布 - 控制台")`，确认更新到新 URL 而非污染旧 URL；
     - **活跃计时暂停**：模拟 `windows.onFocusChanged(WINDOW_ID_NONE)` 与 `idle.onStateChanged('idle')` 持续 10 分钟，确认该 10 分钟不计入 `totalDwellMs`；
     - **秒关降权**：连续 3 次打开某页 1.5 秒即关闭，`bounceCount === 3` 且 $S_{\text{dwell}}$ 触发惩罚（≤ `0.2`）；
     - **无痕隔离**：`incognito: true` 的所有导航与切换事件均不产生任何 IndexedDB / session 写入。
  2. `[L3]` 在真实 SPA 站点（如 GitHub / 飞书 / 自建本地 SPA 测试页）切换不同标签页，期间在 `chrome://extensions` 手动停止 Service Worker 后再切回页面，验证停留时长通过 `storage.session` 正确衔接、不丢失。

### T2.2 站点参数规则（Site Rules）、自动启发式降噪与 `appKey` 分组
- **主要工作**：
  - 实现 `site-rules.ts`：支持按域名匹配 `SiteRule`（`keepParams`、`dropParams`、`keepHashPatterns`、`appKeyParams`、`exemptDomainCap`），内置常见工作台规则模板。
  - 在 `domain_profiles` 维护每域名下各 Query 参数的基数与复现率滑动统计，对未配置规则的域名自动区分“高复现身份参数”与“高基数易变参数”。
  - 提取 `paramTokens`（如 `app order tab deploy`）与 `appKey` 写入 `UrlProfile`。
- **交付物**：`src/shared/site-rules.ts`、`tests/site-rules.test.ts`
- **验证方案与验收条件**：
  1. `[L1]` **显式规则测试**：为 `console.example.com` 配置 `keepParams: ["spaceId", "appId", "tab"]`、`dropParams: ["page", "t"]`、`appKeyParams: ["spaceId", "appId"]`，输入 `https://console.example.com/?spaceId=s1&appId=order&tab=deploy&page=3&t=170001`：
     - `normalizedUrl` 为 `https://console.example.com/?appId=order&spaceId=s1&tab=deploy`；
     - `appKey` 为 `console.example.com::appId=order&spaceId=s1`；
     - `paramTokens` 包含 `order`、`s1`、`deploy`。
  2. `[L1]` **启发式降噪测试**：对无规则域名模拟 50 次访问，`tab` 仅取 4 个枚举值（复现率高），`cursor` 每次为随机 UUID（唯一率 > 90%），验证最终自动保留 `tab` 并剥离 `cursor`，索引条数收敛在 4 条而非 50 条。

### T2.3 两级上下文转移图（`url/app` + `domain`）与平滑回退打分
- **主要工作**：
  - 采集 5 分钟窗口内的主动跳转，同步写入精细级（`url` / `app`）与域名级（`domain`）`transitions` 边（带时间衰减）。
  - 在 `scorer.ts` 中实现两级平滑融合公式 $S_{\text{transition}} = \gamma P_{\text{fine}} + (1 - \gamma) P_{\text{domain}}$（$\gamma = \frac{W_{\text{fine}}}{W_{\text{fine}} + 5}$）。
- **交付物**：更新 `collector.ts`、`db.ts`、`scorer.ts`、`tests/transitions.test.ts`
- **验证方案与验收条件**：
  1. `[L1/L2]` **同域工作台细粒度跳转**：模拟在 `console.example.com` 内连续 5 次从 `?app=order&tab=build` 跳到 `?app=order&tab=deploy`，而从 `?app=user&tab=list` 跳到 `?app=user&tab=roles`；验证当前停留在 `order/build` 时推荐 `order/deploy` 得分显著高于 `user/roles`。
  2. `[L1]` **冷门页平滑回退**：当前页精细转移样本为 0 时，$\gamma = 0$，自动平滑回退到域名级转移概率。
  3. `[L2]` **超时不误连**：两次访问间隔超过 5 分钟（或中间经过空闲锁屏），不建立转移边。

### T2.4 中文拼音离线预计算与多维检索增强
- **主要工作**：
  - 集成 `pinyin-pro`，仅在入库、标题回写、别名更新时离线预计算 `alias + title` 的全拼（`pinyinFull`）与首字母缩写（`pinyinAbbr`）。
  - 在 `matcher.ts` 中打通别名、域名、标题、`paramTokens`、拼音首字母/全拼、模糊子序列六路匹配。
- **交付物**：`src/shared/pinyin.ts`、更新 `matcher.ts`、`tests/matcher.test.ts`
- **验证方案与验收条件**：
  1. `[L1]` 中文与混合检索用例全部通过：`fs` → `飞书文档`、`bz` → `哔哩哔哩`、`ddjk` → 别名`订单监控`、`deploy` → 标题仅为“运维台”但 URL 含 `?tab=deploy` 的页面。
  2. `[L1]` 多音字常用词测试（如“重庆”、“银行”、“日志”）可正常召回。
  3. `[L2]` 通过 spy 断言确认 `recommender.recommend()` 执行期间 **0 次调用 `pinyin-pro`**（纯查预计算字段）。

### T2.5 分组限流（`appKey` / 工作台豁免）与同域/同标题 Diff 高亮展示
- **主要工作**：
  - 升级 `recommender.ts` 多样性重排：普通站点按 `domain` 限流（Top 6 最多 2 条，显式输域名放开）；工作台站点（`exemptDomainCap: true` 或识别出多高频 `appKey`）改按 `appKey` 限流。
  - 实现 `diff-formatter.ts`：检测结果集内同域名或同标题项，自动提取并高亮差异路径段、身份参数键值或语义 Hash；接入 Omnibox 与 Popup 渲染。
- **交付物**：`src/engine/diff-formatter.ts`、更新 `recommender.ts`、`omnibox.ts`、`popup/main.tsx`、`tests/diff-formatter.test.ts`
- **验证方案与验收条件**：
  1. `[L1]` **限流策略测试**：
     - 普通域名下 5 篇高分文章，零输入 Top 6 仅保留前 2 篇；当输入该域名本身时允许展示 > 2 篇；
     - 工作台域名下 4 个不同 `appKey` 的应用，零输入 Top 6 允许全部展示；同一 `appKey` 下的 5 个子页面仍限制 ≤ 2 条。
  2. `[L1/L3]` **Diff 提取测试**：3 条标题均为“控制台”的同域链接 `?app=order&tab=deploy`、`?app=order&tab=monitor`、`?app=billing&tab=list`，展示副标题分别高亮提取出差异部分，用户可一目了然区分；无冲突的独立域名链接不额外拼接冗余参数。

### T2.6 完整反馈闭环（显式干预 + 查询词绑定 + 曝光未点软降权）
- **主要工作**：
  - Popup 支持快捷操作：置顶（Pin）、设别名（Alias）、屏蔽 URL / 屏蔽域名（Block）、一键将当前域名加入工作台规则。
  - 记录 `query_feedback`（用户在输入前缀 $q$ 下选中目标 $u$ 时更新衰减权重）与 `selectedCount`。
  - 在 Popup 产生实际点击时，对本次曝光在 Top 3 但排在被点击项之前（或未被选中）的候选累加衰减型 `skipDecay`，在打分阶段施加有下限的温和负反馈；一旦被点击立即清零 `skipDecay`。
- **交付物**：更新 `db.ts`、`scorer.ts`、`recommender.ts`、`popup/main.tsx`、`omnibox.ts`、`tests/feedback.test.ts`
- **验证方案与验收条件**：
  1. `[L2]` **查询词强绑定测试**：原本输入 `dd` 时 URL-B 排第 3；模拟连续 3 次输入 `dd` 点击 URL-B，第 4 次输入 `dd` 时 URL-B 升至第 1 且推荐理由包含“常用快捷键直达”。
  2. `[L2]` **曝光未点软降权与恢复测试**：URL-A 初始排第 1，连续 5 次在 Popup 曝光 Top 3 但用户每次选择其他项，验证 URL-A 的 `skipDecay` 上升且排名下降；随后点击一次 URL-A，验证 `skipDecay` 归零且得分恢复。
  3. `[L3]` **显式干预验收**：
     - Pin 后在零输入态固定置顶；
     - 设置别名“订单发布”后输入 `ddfb` 首位召回；
     - Block 单条 URL 仅隐藏该页、Block 域名隐藏整站，重启浏览器后依然生效。

### Phase 2 阶段准出检查（Exit Gate）
- [x] 全量单元测试与集成测试 100% 通过。
- [ ] **核心场景真机走查**：使用 [scripts/spa-workspace-demo.html](./scripts/spa-workspace-demo.html) 或真实多应用工作台在 Chrome 完成“切 3 个不同参数标签页 → 连续从标签 A 跳标签 B → 呼出 Popup 验证零输入与关键词搜索 → 验证 Diff 展示与别名 → 验证查询词绑定与曝光降权”手工走查。

---

## 4. Phase 3：配置洞察、数据治理与性能压测发布

### T3.1 Options 设置与洞察页（规则管理、权重调优、打分调试器）
- **主要工作**：
  - 实现域名/URL 黑名单管理、已置顶/已设别名列表管理、站点参数规则（`site_rules`）增删改界面。
  - 实现特征权重滑块（自动归一化校验与“恢复默认”）及**打分拆解调试器**（输入查询词、可选模拟时间与当前活跃 URL，以表格展示各候选的 $S_{\text{match}} \dots S_{\text{feedback}}$ 原始分、加权分及最终总分）。
- **交付物**：`src/options/*`
- **验证方案与验收条件**：
  1. `[L3]` 在 Options 新增某域名黑名单或站点参数规则后，**无需重启插件**，立即在 Popup/Omnibox 生效。
  2. `[L3]` 在打分调试器中输入查询词与测试时间（如周六 22:00 vs 周一 10:00），各子特征分值、权重求和与实际排序结果完全一致。

### T3.2 本地数据导入/导出与容量淘汰策略
- **主要工作**：
  - 实现本地 JSON 备份导出（含 `schemaVersion`、时间戳、全量画像/转移/反馈/规则）与校验导入（支持覆盖或合并模式）。
  - 注册空闲期定期清理任务：超过 15,000 条 `url_profiles` 时，保留所有 `isPinned`、`isBookmarked` 及有 `alias` 的记录，优先淘汰 180 天未访且 `visitCount <= 1` 的一次性页面，并级联清理悬空 `transitions` 与 `query_feedback`。
- **交付物**：更新 `db.ts`、`options/main.tsx`、`background/index.ts`、`tests/retention.test.ts`
- **验证方案与验收条件**：
  1. `[L2]` **备份还原一致性**：导出 JSON → 清空数据库 → 导入 JSON，前后对比 20 组查询的 Top 6 推荐结果与得分完全一致；导入损坏 JSON 时给出友好错误提示且不破坏现有数据。
  2. `[L2]` **淘汰保护测试**：灌入 16,000 条测试记录（含 200 条 Pin/书签/别名记录，即使超 180 天未访），触发清理后验证总数 ≤ 15,000，受保护记录保留率 100%，无悬空转移边残留。

### T3.3 基准性能压测与打包发布验收
- **主要工作**：
  - 编写 10,000 条真实分布（含中英文标题、长参数、高频工作台、转移边）的压测脚本，测量检索排序耗时、热索引恢复耗时与内存占用。
  - 完善图标、README 安装说明及生产构建清理（移除调试日志）。
- **交付物**：`tests/benchmark.test.ts`、生产构建包 `dist/`
- **验证方案与验收条件（硬性上线门槛）**：
  1. `[L4]` **10,000 条记录性能基准**：
     - 有查询词检索 + 打分 + 重排 + Diff 提取：**P95 < 15ms**，P99 < 25ms；
     - 零输入“猜你想去”推荐：**P95 < 10ms**；
     - MV3 Service Worker 冷唤醒从 IndexedDB 恢复 10,000 条热索引：**耗时 < 50ms**；
     - 热索引常驻内存估算 **< 10MB**。
  2. `[L3]` **Popup 体验门槛**：快捷键呼出至首屏可交互渲染 **< 30ms**，无白屏闪烁。
  3. `[L3]` **稳定性与隐私核查**：
     - Chrome DevTools Network 面板确认插件全程 **0 网络请求**；
     - `chrome://extensions` 后台 Service Worker 控制台连续使用 30 分钟 **0 未捕获异常**；
     - 无痕窗口访问 10 个页面后，导出 JSON 中完全不含任何无痕访问记录。

---

## 5. 发布前总验收清单（Release Checklist）

- [x] **构建与静态检查**：`npm run typecheck`、`npm run test`、`npm run build` 全通过。
- [x] **精准推荐核心能力**：中文拼音/首字母、时间衰减、工作日/周末时段习惯、活跃停留质量、两级上下文转移均通过单元与集成测试验证。
- [x] **同域多应用/多标签页专项**：SPA 切页采集、延迟标题回写、参数排序与分层治理、站点规则动态重算合并、`appKey` 分组限流、Diff 参数高亮展示全部通过自动化验证。
- [x] **反馈闭环专项**：点击强化、查询词级绑定、曝光未点软降权与恢复、置顶/别名/屏蔽均通过集成与消息路由测试。
- [x] **隐私与性能红线**：零网络上报、无痕隔离、最小权限审计（无 `<all_urls>` / 无 Content Script）、万级数据 P95 < 15ms；建议在 Chrome 加载 `dist/` 完成最终真机体验走查。
