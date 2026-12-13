# Chrome 智能网址推荐插件设计方案（Smart URL Recommender）

## 1. 项目概述

### 1.1 背景与痛点
Chrome 原生地址栏（Omnibox）补全主要依赖简单的前缀匹配与历史频率，在日常高频使用中存在以下不足：
- **缺乏习惯感知**：不区分工作日/周末与具体时段（例如工作日上午高频访问飞书、Jira、GitHub，晚上高频访问视频或社区）。
- **噪声干扰严重**：误点页面、登录中转页、短暂打开后秒关的链接仍会占据推荐位。
- **中文检索体验弱**：不支持中文标题的拼音全拼与首字母缩写匹配（如输入 `fs` 匹配飞书、`bz` 匹配 B 站）。
- **无上下文关联**：无法感知“刚看了 A 网站，接下来通常要打开 B 网站”的操作习惯。
- **同域工作台/多标签页混淆**：企业控制台、云平台、SaaS 工作空间下不同应用或标签页共享同一域名与 URL 前缀，仅靠路径、Query 参数或 Hash 区分且页面标题常雷同，原生补全既容易因临时参数（分页/时间戳）分裂权重，又难以直观分辨不同标签页。
- **历史保留期受限**：Chrome 本地历史默认仅保留最近 90 天，长期习惯会随时间丢失。

### 1.2 项目目标
构建一款基于 **Manifest V3**、**完全本地运行**的 Chrome 插件，通过学习用户的历史记录与日常访问习惯，在用户输入网址（或直接呼出推荐面板）时，毫秒级返回最贴合当前场景的推荐网址。

核心设计原则：
1. **隐私优先**：零后端、零网络上报、不采集无痕模式数据，所有特征与模型均在本地存储与计算。
2. **开箱即用**：首次安装自动从浏览器历史与书签完成冷启动建模，无需漫长积累即可使用。
3. **极速响应**：搜索与排序在内存轻量索引中完成，单次推荐耗时控制在 **< 15ms**。
4. **可解释、可干预、越用越准**：支持查看推荐原因（如“工作日 10 点高频”）、差异化展示同域参数，允许置顶、屏蔽、自定义别名与工作台参数规则，并通过点击/跳过反馈持续优化排序。

---

## 2. 平台能力边界与交互方案

### 2.1 Chrome 扩展平台约束
Chrome 不允许插件直接拦截或改写原生地址栏的默认补全下拉框，官方提供的扩展能力与边界如下：

| 机制 | 能力说明 | 平台限制 |
| :--- | :--- | :--- |
| `chrome.omnibox` | 在地址栏输入**自定义关键字 + 空格/Tab** 后，由插件实时接管输入并返回候选网址 | 需多敲关键字与空格；下拉列表最多显示约 5~6 条；仅支持纯文本及 `<match>` / `<dim>` / `<url>` 简单样式 |
| `chrome.commands` + Action Popup | 通过全局快捷键（如 `Alt+K`）在任意页面（含 `chrome://` 页面）打开插件浮窗 | 不在地址栏内部，交互形态类似 Raycast / Spotlight |
| `chrome.history` / `tabs` / `webNavigation` | 读取历史访问记录、监听页面访问、活跃时长与跳转上下文 | Manifest V3 Service Worker 会在空闲 ~30 秒后休眠，需做好状态持久化 |

### 2.2 双入口交互设计（共享同一套推荐引擎）

为兼顾“地址栏直觉”与“无限制智能推荐体验”，插件提供两个核心入口，共用同一套本地推荐引擎：

1. **入口 A：地址栏 Omnibox 模式（极速键盘流）**
   - 触发关键字默认设为中文句号 `。`（可在 `manifest.json` 调整为 `.` 或其他短字符）。
   - 使用流：`Cmd/Ctrl+L` → 输入 `。` + 空格 → 输入任意片段（英文、域名、路径/参数关键词、中文、拼音首字母、自定义别名）→ 回车直达。
   - 展示格式：`<url>别名/页面标题</url> <dim>· 域名[差异路径/关键参数] · 推荐理由</dim>`，关键词命中部分以 `<match>` 高亮。当候选列表中存在多条同域名或同标题的网址（如同空间下的不同应用/标签页）时，自动展示并高亮它们的差异路径或参数片段，避免视觉雷同。
   - 支持 Chrome 原生打开方式：`Enter` 当前页打开、`Alt/Cmd+Enter` 新标签页打开。

2. **入口 B：全局快捷键推荐面板（Action Popup）**
   - 默认快捷键：`Alt+K`（macOS 可绑定 `Command+Shift+K`，用户可在 `chrome://extensions/shortcuts` 自由修改）。
   - **零输入态（猜你想去）**：呼出即刻展示当前时刻最可能访问的 Top 8 网址，附带推荐理由标签（如 `10:00 高频`、`接续 GitHub`、`已置顶`）及同域差异参数标签（如 `?app=order&tab=deploy`）。
   - **输入搜索态**：实时模糊搜索 + 拼音/首字母 + 参数分词 + 别名匹配，支持：
     - `↑` / `↓` 选择；对**已打开标签页**（标记 `已打开标签`）按 `Enter` 直接跳转并聚焦对应标签页，按 `Shift + Enter` 新开一个相同 URL 的标签页；对普通历史/书签按 `Enter` 当前页打开、`Shift + Enter` 新标签页打开、`Cmd/Ctrl + Enter` 后台新标签打开；
     - 快捷操作按钮：置顶（Pin）、设别名（Alias）、屏蔽 URL / 屏蔽域名（Block）、设为工作台域名（配置参数规则）。

---

## 3. 系统架构设计

### 3.1 总体架构

```mermaid
flowchart TB
    subgraph Triggers["用户交互层"]
        OM["Omnibox 地址栏<br/>(chrome.omnibox)"]
        POP["快捷键浮窗<br/>(Action Popup)"]
        OPT["设置与洞察页<br/>(Options Page)"]
    end

    subgraph SW["后台引擎 (MV3 Service Worker)"]
        COL["行为采集器 Collector<br/>(history / tabs / webNavigation / SPA / idle)"]
        NORM["URL 归一化与参数分层治理<br/>(Site Rules + 启发式降噪)"]
        RANK["推荐与排序引擎 Ranking Engine<br/>(召回 + 多特征融合 + 分组重排 + Diff 展示)"]
        MEM["内存轻量索引缓存<br/>(Hot Index)"]
    end

    subgraph Storage["本地存储层"]
        IDB[("IndexedDB<br/>url_profiles / domain_profiles / transitions / query_feedback")]
        SESS[("chrome.storage.session<br/>当前活跃 Tab 会话状态")]
        CONF[("chrome.storage.local<br/>用户配置 / 黑名单 / 置顶 / 站点参数规则")]
    end

    OM -->|"onInputChanged / onInputEntered"| RANK
    POP -->|"chrome.runtime.sendMessage"| RANK
    OPT -->|"读取统计 / 修改规则"| CONF
    OPT --> IDB

    COL --> NORM --> IDB
    COL <--> SESS
    IDB -->|"冷启动预热 / 增量更新"| MEM
    CONF --> RANK
    MEM --> RANK
```

### 3.2 模块职责

1. **行为采集层（Collector）**
   - **冷启动导入**：首次安装时读取 `chrome.history.search`（全量可用历史）并按需拉取 `getVisits` 的访问时间戳，结合 `chrome.bookmarks.getTree` 一次性构建初始画像。
   - **实时访问与 SPA 路由追踪**：
     - 监听 `chrome.webNavigation.onCommitted`（主框架 `frameId === 0`）记录传统页面跳转，过滤 `auto_subframe` 与重定向噪声。
     - **SPA 内切应用/标签页采集**：同步监听 `chrome.webNavigation.onHistoryStateUpdated`（`pushState` / `replaceState`）与 `chrome.webNavigation.onReferenceFragmentUpdated`（`hashchange`），确保单页应用内仅变化路径、Query 参数或 Hash 时的页面切换同样被记录为独立访问并切分停留会话。
     - **延迟标题回写**：监听 `chrome.tabs.onUpdated` 的 `title` 变化（带 1~2 秒防抖窗口），解决 SPA 路由切换后标题异步更新导致记成旧页面标题的问题。
     - 监听 `chrome.tabs.onActivated`、`chrome.tabs.onUpdated`、`chrome.tabs.onRemoved`、`chrome.windows.onFocusChanged`、`chrome.idle.onStateChanged`，精确累计每个逻辑页面的**有效活跃停留时长**（锁屏、失焦、空闲 > 60 秒时暂停计时）。
   - **两级跳转序列记录**：当用户在较短窗口内（如 5 分钟内）从活跃页面 A 主动导航、SPA 切换或新建标签访问页面 B 时，同时记录精细级（`fromUrl` / `fromAppKey -> toUrl`）与域名级（`fromDomain -> toUrl`）两级转移边，既支持跨站点跳转学习，也支持同一空间下“应用 A → 应用 B”或“标签页 1 → 标签页 2”的细粒度上下文预测。

2. **URL 归一化与参数分层治理层（Normalizer）**
   - **基础规范化**：统一去除末尾冗余斜杠；所有保留的 Query 参数按 `key` 字典序规范化重排，消除 `?a=1&b=2` 与 `?b=2&a=1` 导致的权重分裂。
   - **三层参数治理（解决同域多应用/多标签页的核心）**：
     1. **全局噪声参数剥离**：默认移除追踪与鉴权参数（`utm_*`、`fbclid`、`gclid`、`spm`、`from`、`ref`、`t`、`timestamp`、`traceId` 等）。
     2. **域名级站点规则（Site Rules）**：内置常见工作台/SaaS 规则并支持用户按域名自定义：
        - **身份参数（`keepParams`）**：标识不同空间/应用/标签页的参数（如 `spaceId`、`appId`、`tab`、`module`、`view`），强制保留并提取为可检索分词；
        - **易变状态参数（`dropParams`）**：分页、排序、筛选项、时间范围、弹窗状态等临时参数（如 `page`、`pageSize`、`sort`、`timeRange`、`cursor`），统一剥离防止同一标签页裂变为几十条低频记录；
        - **逻辑应用分组键（`appKey`）**：由 `domain + 核心路径段/身份参数前缀` 组成（如 `console.xxx.com::space=prod&app=order`），用于工作台内的多样性分组与转移学习。
     3. **零配置自动启发式识别**：针对未手工配置规则的域名，本地按域名统计各 Query 参数的**取值基数与复现率**——取值集合收敛且高频复现的参数（如 `tab=deploy`、`app=billing`）自动视为身份参数保留；几乎每次访问都是唯一值的参数（随机游标、时间戳、临时搜索词）自动归为易变参数剥离。
   - **语义 Hash 保留**：除 `#/...` 形式的 SPA 路由外，兼容 `#key=value`（如 `#tab=metrics`）及站点规则配置的语义 Hash；普通文档段落锚点予以移除。
   - **非推荐目标过滤**：自动过滤 `chrome://`、`chrome-extension://`、`about:`、`file://`（可选）、OAuth 登录回调页（含 `code=`、`state=`、`sso` 跳转页）以及自定义黑名单；完全跳过无痕窗口（`tab.incognito === true`）。

3. **本地索引与存储层（Storage）**
   - **IndexedDB** 负责持久化全量画像数据（不受 Chrome 90 天历史清除影响）。
   - **内存轻量索引（Hot Index）**：Service Worker 唤醒时从 IndexedDB 载入精简后的前 5,000~10,000 条有效候选项（仅保留检索与打分必需字段，约占 2~5MB 内存），保障检索与排序纯内存同步执行。
   - **`chrome.storage.session`**：保存当前正在计时的 `activeTabSession` 与最近一次访问的 `lastVisitedNode`，防止 MV3 Service Worker 休眠回收后丢失停留计时与上下文。

---

## 4. 数据模型设计（IndexedDB）

### 4.1 `url_profiles`（URL 习惯画像表，主键 `normalizedUrl`）

```ts
interface UrlProfile {
  normalizedUrl: string;       // 主键：经参数排序与分层治理后的归一化 URL
  rawUrl: string;              // 最近一次实际打开的原始 URL
  domain: string;              // 域名（含索引）
  appKey: string;              // 逻辑应用分组键（如 domain + 核心路径/身份参数前缀，默认回退为 domain）
  title: string;               // 最新页面标题（含 SPA 延迟回写）
  alias?: string;              // 用户自定义短别名（如“订单监控”）
  paramTokens: string;         // 预提取的关键路径段与身份参数分词（如 "app order tab deploy"）
  pinyinFull: string;          // 基于 alias + title 预计算的全拼（用于快速检索）
  pinyinAbbr: string;          // 基于 alias + title 预计算的首字母缩写

  // 频率与时间特征
  visitCount: number;          // 累计有效访问次数
  decayedFreq: number;         // 时间衰减后的频率累加值（每次访问按间隔衰减更新）
  lastVisitAt: number;         // 最近访问时间戳 (ms)
  firstVisitAt: number;        // 首次访问时间戳 (ms)

  // 时段习惯分布（压缩存储，零额外表关联）
  weekdayHours: number[];      // 长度 24：工作日各小时访问热度（带衰减）
  weekendHours: number[];      // 长度 24：周末各小时访问热度（带衰减）

  // 停留质量特征
  totalDwellMs: number;        // 累计有效停留时长
  avgDwellMs: number;          // 指数移动平均停留时长（EMA）
  bounceCount: number;         // 秒关次数（停留 < 3 秒）

  // 显式信号与反馈状态
  isBookmarked: boolean;       // 是否存在于书签
  isPinned: boolean;           // 用户手动置顶
  isBlocked: boolean;          // 用户手动屏蔽
  selectedCount: number;       // 在本插件中被主动点击选择的次数
  skipDecay: number;           // 曝光在 Top 3 但未被点击的衰减计数（用于温和负反馈，点击后重置）
  lastShownAt?: number;        // 最近一次进入推荐 Top 3 的时间戳
}
```

### 4.2 `transitions`（两级访问转移关联表，主键 `fromLevel:fromKey::toUrl`）

同时维护精细级（`url` / `app`）与域名级（`domain`）两级起点，以支持同域名工作台内不同应用/标签页的上下文跳转预测：

```ts
interface TransitionEdge {
  id: string;                  // `${fromLevel}:${fromKey}::${toNormalizedUrl}`
  fromLevel: 'url' | 'app' | 'domain'; // 起点粒度
  fromKey: string;             // 起点键（normalizedUrl / appKey / domain，含索引）
  toUrl: string;               // 终点归一化 URL
  weight: number;              // 时间衰减转移权重
  lastTransitionAt: number;    // 最近一次转移时间戳
}
```

### 4.3 `query_feedback`（查询词级反馈绑定表，主键 `queryPrefix::normalizedUrl`）

记录用户“每次输入某前缀时固定选择某个 URL”的强偏好（如输入 `dd` 总是选某订单监控标签页）：

```ts
interface QueryFeedback {
  id: string;                  // `${queryPrefix}::${normalizedUrl}`
  queryPrefix: string;         // 归一化后的输入前缀（含索引）
  normalizedUrl: string;       // 用户选中的目标 URL
  selectWeight: number;        // 时间衰减的选中权重
  lastSelectedAt: number;      // 最近一次选中时间戳
}
```

### 4.4 `domain_profiles` 与站点参数规则（`site_rules`）

- **`domain_profiles`（IndexedDB，主键 `domain`）**：用于冷门子页回退、域名级热度补充、主站入口推荐，以及记录各 Query 参数的取值基数/复现率统计（驱动自动启发式参数降噪）。
- **`site_rules`（`chrome.storage.local`）**：按域名配置多应用/工作台站点的参数治理与多样性策略：

```ts
interface SiteRule {
  domainPattern: string;       // 域名或通配符，如 "console.company.com"
  keepParams: string[];        // 显式保留的身份参数，如 ["spaceId", "appId", "tab"]
  dropParams: string[];        // 显式剥离的易变参数，如 ["page", "sort", "timeRange"]
  keepHashPatterns?: string[]; // 语义 Hash 规则，如 ["^#tab=", "^#/"]
  appKeyParams?: string[];     // 用于生成 appKey 分组键的核心参数，如 ["spaceId", "appId"]
  exemptDomainCap?: boolean;   // 是否对工作台域名豁免“同域名最多 2 条”限制
}
```

### 4.5 存储容量与淘汰策略
- 当 `url_profiles` 超过上限（默认 **15,000 条**）时，在浏览器空闲期触发清理任务：
  - 保留所有 `isPinned`、`isBookmarked` 及设置了 `alias` 的记录；
  - 删除 180 天未访问且 `visitCount <= 1` 的一次性长尾页面。

---

## 5. 推荐与排序算法设计

推荐流程分为 **三阶段**：`候选召回` → `多特征打分` → `多样性重排与理由生成`。

### 5.1 候选召回（Recall）
- **有输入查询 $q$ 时**：
  在内存索引中并行匹配以下字段，并记录最佳匹配类型：
  1. 查询词历史强绑定召回（命中 `query_feedback` 中当前输入前缀的高频选中目标）
  2. 自定义别名 / 域名 / URL 前缀匹配（最高匹配权重）
  3. 标题前缀或完整子串匹配
  4. 关键路径与身份参数分词匹配（`paramTokens`，例如输入 `deploy` 命中 `?app=order&tab=deploy`）
  5. 别名与标题的拼音首字母匹配（如 `fs` → `飞书`）或全拼匹配
  6. 容错模糊子序列匹配（如 `ghpr` → `github.com/.../pulls`）
- **无输入查询（$q = \text{""}$，Popup 零输入“猜你想去”）时**：
  从以下集合取并集作为候选池（约 200 条）：
  1. 置顶网址（Pinned）
  2. 当前时段（`hour ± 1`）热度 Top 80
  3. 基于当前活跃页面上下文的下一跳转移 Top 30（优先 `activeUrl` / `activeAppKey` 精细转移，不足时由 `activeDomain` 转移补齐）
  4. 全局 Frecency Top 100

### 5.2 多特征融合打分模型

对每个候选 URL $u$、当前查询 $q$ 与当前上下文 $ctx = (\text{now}, \text{isWeekend}, \text{activeUrl}, \text{activeAppKey}, \text{activeDomain})$ 计算综合得分（各子特征归一化至 $[0, 1]$）：

$$\text{Score}(u, q, ctx) = w_m S_{\text{match}} + w_f S_{\text{frecency}} + w_t S_{\text{time}} + w_d S_{\text{dwell}} + w_s S_{\text{transition}} + w_b S_{\text{bookmark}} + w_p S_{\text{feedback}}$$

#### 各特征计算方式

1. **文本匹配分 $S_{\text{match}}$**（无输入时权重置 0，其余权重按比例归一化）
   - 自定义别名 / 域名完全前缀命中：`1.0`
   - 标题 / URL 连续子串命中：`0.75 ~ 0.90`（越靠前越高）
   - 关键路径 / 身份参数分词命中（`paramTokens`）：`0.70 ~ 0.85`（解决同标题多标签页靠参数词直达）
   - 拼音首字母 / 全拼连续命中：`0.65 ~ 0.80`
   - 模糊子序列命中：`0.30 ~ 0.60`（按字符连续度与边界命中加分）

2. **时间衰减频次分 $S_{\text{frecency}}$**
   - 每次访问时在线衰减更新（半衰期 $T_{1/2} = 14\text{ 天}$，$\lambda = \frac{\ln 2}{14}$）：
     $$\text{decayedFreq}_{\text{new}} = \text{decayedFreq}_{\text{old}} \cdot e^{-\lambda \Delta t_{\text{days}}} + 1$$
   - 排序时再次按距今间隔衰减，再经对数压缩归一化：
     $$S_{\text{frecency}} = \frac{\ln(1 + \text{decayedFreq}_{\text{now}})}{\ln(1 + \text{maxFreq})}$$

3. **时段习惯分 $S_{\text{time}}$**
   - 根据当前是否周末，选择 `weekdayHours` 或 `weekendHours` 数组。
   - 使用 **24 小时环形高斯核**（$\sigma = 1.2\text{ 小时}$）平滑当前小时 $h$ 及其相邻时段（例如 9:50 也能命中 10:00 的习惯峰值）：
     $$H(u, h) = \sum_{k=0}^{23} \text{hours}[k] \cdot \exp\left(-\frac{d_{\text{circ}}(h, k)^2}{2\sigma^2}\right)$$
     其中 $d_{\text{circ}}(h, k) = \min(|h - k|, 24 - |h - k|)$。
   - 归一化为该网址在当前时段相对于平均时段的偏好强度，结合绝对频次防止仅访问过 1 次的页面因 100% 集中于当前小时而虚高（采用拉普拉斯平滑）。

4. **有效停留质量分 $S_{\text{dwell}}$**
   - 过滤误点/跳转页：若平均停留 `< 3s` 且跳出率高，给予惩罚系数（最低降至 `0.2`）。
   - 正常页面按对数饱和映射（避免单次忘记关页面导致分数爆炸，单次有效统计上限封顶 30 分钟）：
     $$S_{\text{dwell}} = \min\left(1,\ \frac{\ln(1 + \text{avgDwellSec})}{\ln(1 + 300)}\right)$$

5. **两级上下文转移分 $S_{\text{transition}}$**
   - 分别计算精细起点（`activeUrl` / `activeAppKey`）与域名起点（`activeDomain`）的条件转移概率：
     $$P_{\text{level}}(A \to u) = \frac{\text{weight}_{\text{level}}(A \to u)}{\sum_v \text{weight}_{\text{level}}(A \to v) + \alpha}$$
     （平滑常数 $\alpha = 3$，避免偶然发生一次的转移得分过高）。
   - 优先信任精细级转移，按样本充足度自动与域名级平滑融合：
     $$S_{\text{transition}} = \gamma \cdot P_{\text{fine}}(u) + (1 - \gamma) \cdot P_{\text{domain}}(u)$$
     其中置信度 $\gamma = \frac{W_{\text{fine}}}{W_{\text{fine}} + 5}$。这样在同一工作台域名下，能精准学习“应用 A → 应用 B / 标签 1 → 标签 2”；新页面样本不足时自动回退到域名级转移。

6. **书签与闭环反馈分 $S_{\text{bookmark}}, S_{\text{feedback}}$**
   - **书签加分（$S_{\text{bookmark}}$）**：`isBookmarked` 提供温和基础加分。
   - **正向点击强化**：包含两层——① **查询词级强绑定**（命中 `query_feedback` 时给予高权重加分，实现“输 `dd` 永远第一条出订单监控”）；② **全局选中计数**（`selectedCount` 对数饱和加分）。
   - **曝光未点击软负反馈**：当某条网址在 Popup 中多次排进 Top 3 却始终未被选择时，累加带衰减的 `skipDecay`，对 $S_{\text{feedback}}$ 施加有下限的温和惩罚（防止僵尸高分项长期占坑）；一旦被重新点击立即清零惩罚。
   - **强显式干预**：`isPinned` 匹配通过或零输入时直接置前；`isBlocked` 召回阶段直接过滤。

#### 推荐初始权重建议（可在设置页调优）

| 特征 | 有查询词输入时权重 | 零输入“猜你想去”权重 |
| :--- | :---: | :---: |
| $S_{\text{match}}$（匹配度） | `0.40` | `0.00` |
| $S_{\text{frecency}}$（衰减频次） | `0.20` | `0.33` |
| $S_{\text{time}}$（时段习惯） | `0.13` | `0.28` |
| $S_{\text{dwell}}$（停留质量） | `0.07` | `0.11` |
| $S_{\text{transition}}$（两级上下文转移） | `0.06` | `0.16` |
| $S_{\text{bookmark}} + S_{\text{feedback}}$（书签与闭环反馈） | `0.14` | `0.12` |

#### 在线特征权重自适应学习（Pairwise Online Learning）
- 当用户在推荐列表中跳过排在前面的非置顶条目 $u^-$、主动点击靠后结果 $u^+$ 时，在状态更新前提取 $(u^+, u^-)$ 的原始特征向量，按**有界 L2 正则化 Pairwise Logistic 梯度**温和微调当前模式权重：
  $$w'_k = w_k + \eta_t \left(\frac{1}{1 + e^{\beta (\text{Score}(u^+) - \text{Score}(u^-))}}(\phi_k(u^+) - \phi_k(u^-)) - \lambda_{\text{reg}}(w_k - w_k^{(0)})\right)$$
- 每次更新后经有界单纯形投影确保各维度严格位于安全上下界内（例如查询态下 $w_m \in [0.25, 0.60]$，避免匹配权重塌陷）且 $\sum w'_k = 1$；支持在 Options 设置页一键开关、查看 SVG 权重演化曲线与一键重置。

### 5.3 多样性控制、差异化展示与推荐理由生成
- **按逻辑应用（`appKey`）分组限流**：
  - 普通域名默认在 Top 6 中最多占 2 条（除非用户显式输入了该域名本身），防止单一内容站的多篇历史文章刷屏。
  - **工作台/多应用域名豁免**：若域名配置了 `exemptDomainCap: true` 或识别出多个高频 `appKey`，则限流维度从 `domain` 自动切换为 `appKey`（每个逻辑应用最多占 2 条，同一空间下的不同应用/标签页可同时进入 Top 6）。
- **同域/同标题差异化展示（Diff Highlight）**：
  - 渲染前对候选列表按 `domain`（或相同 `title`）分组扫描；当发现多条结果共享同一域名或同一标题时，自动对比提取它们**差异化的路径段、身份参数键值或语义 Hash**（如 `?app=order&tab=deploy` vs `?app=order&tab=monitor`）作为副标题高亮展示；若设置了 `alias` 则优先突出显示别名。
- **工作时间专注白名单（Work Mode）**：支持按星期与多时间段（含跨午夜）配置工作时间；处于工作时间段内时，召回阶段严格仅允许白名单规则（支持精确域名、通配符 `*.feishu.cn`、IPv4 CIDR 网段如 `10.0.0.0/8` / `192.168.0.0/16` / `172.16.0.0/12` 及简写网段如 `10.*` / `192.168.*`）以及可选勾选的书签收藏网站参与搜索与零输入推荐，非工作时间自动恢复全量推荐；同时支持基于历史工作时段访问占比（≥ 65%）与停留质量自动发现并持续维护常用工作网站白名单（手动移除的域名永久忽略不再自动加回）。
- **推荐理由标注**：取除匹配分外贡献最高的习惯特征，生成简洁标签展示在结果旁：
  - `工作日 10 点高频` / `周末常用`
  - `常在 {App/Domain} 后打开`
  - `常用快捷键直达`（命中 `query_feedback` 强绑定）
  - `近期高频` / `深度浏览` / `书签` / `已置顶`

---

## 6. 技术选型与工程结构

### 6.1 技术栈
- **规范**：Chrome Extension Manifest V3
- **语言**：TypeScript
- **构建**：Vite（多入口构建：`background.ts`、`popup.html`、`options.html`），零冗余运行时
- **UI 框架**：Preact 或轻量 React + Tailwind CSS（保持 Popup 打开渲染 < 30ms，首屏无白屏闪烁）
- **中文拼音**：`pinyin-pro`（仅在页面入库 / 标题更新时预计算并写入 IndexedDB，检索时不做拼音转换）
- **IndexedDB 封装**：`idb`（体积仅 ~1KB，TypeScript 类型友好）
- **测试**：Vitest（针对 URL 归一化、打分模型、模糊/拼音匹配、时间衰减编写纯函数单元测试）

### 6.2 权限清单（`manifest.json` 最小权限）
```json
{
  "manifest_version": 3,
  "permissions": [
    "history",
    "tabs",
    "webNavigation",
    "storage",
    "bookmarks",
    "idle"
  ],
  "omnibox": {
    "keyword": "。"
  },
  "commands": {
    "_execute_action": {
      "suggested_key": {
        "default": "Alt+K",
        "mac": "Command+Shift+K"
      },
      "description": "打开智能网址推荐面板"
    }
  }
}
```
> 注：不申请 `<all_urls>` 主机权限、不注入 Content Script，审核友好且零网页性能影响。

### 6.3 推荐目录结构

```text
chrome-recommend-url/
├── DESIGN.md                      # 本方案文档
├── package.json
├── tsconfig.json
├── vite.config.ts
├── public/
│   ├── manifest.json
│   └── icons/
├── src/
│   ├── shared/
│   │   ├── types.ts               # 核心数据结构与消息协议定义
│   │   ├── url-normalizer.ts      # URL 清洗、参数排序、分层治理与黑名单判定
│   │   ├── site-rules.ts          # 域名级参数规则、appKey 生成与自动启发式识别
│   │   ├── pinyin.ts              # 拼音全拼/首字母预计算
│   │   └── constants.ts           # 默认权重、衰减参数、内置站点/黑名单规则
│   ├── storage/
│   │   ├── db.ts                  # IndexedDB schema 与 CRUD
│   │   └── settings.ts            # chrome.storage.local/session 封装
│   ├── engine/
│   │   ├── index-cache.ts         # 内存轻量热索引管理
│   │   ├── matcher.ts             # 前缀/子串/参数分词/别名/拼音/模糊匹配器
│   │   ├── scorer.ts              # 多特征打分、两级转移与反馈融合、理由生成
│   │   ├── weight-learner.ts      # Pairwise 在线特征权重自适应学习与有界投影
│   │   ├── diff-formatter.ts      # 同域/同标题差异路径与参数高亮提取
│   │   └── recommender.ts         # 召回 + 打分 + 分组限流重排主入口
│   ├── background/
│   │   ├── index.ts               # SW 入口与消息路由
│   │   ├── bootstrap.ts           # 冷启动历史 & 书签全量导入
│   │   ├── collector.ts           # 实时访问、SPA 路由、停留时长与两级转移采集
│   │   └── omnibox.ts             # chrome.omnibox 适配层
│   ├── popup/
│   │   ├── index.html
│   │   ├── main.tsx               # 快捷键推荐浮窗 UI（键盘优先 + Diff 参数展示 + 别名/置顶）
│   │   └── styles.css
│   └── options/
│       ├── index.html
│       └── main.tsx               # 设置页：黑名单、站点参数规则、权重调优、调试视图、导入导出
└── tests/
    ├── url-normalizer.test.ts
    ├── site-rules.test.ts
    ├── matcher.test.ts
    └── scorer.test.ts
```

---

## 7. 分阶段实施计划

> 详细的任务拆解、依赖关系及各阶段/任务的量化验证方案见 [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)。

### Phase 1：核心 MVP（预计 1~2 天）
- [x] 初始化 Vite + TypeScript + Manifest V3 项目骨架。
- [x] 实现 URL 归一化（含 Query 参数排序、基础追踪/易变参数剥离）与 IndexedDB 存储层。
- [x] 实现冷启动导入（`chrome.history` + `chrome.bookmarks`）与内存热索引。
- [x] 实现基础推荐引擎：前缀/子串/参数分词/模糊匹配 + Frecency + 时段打分。
- [x] 打通 **Omnibox 地址栏推荐** 与 **基础 Popup 面板**（支持键盘上下选择与回车跳转）。

### Phase 2：习惯感知、SPA 工作台增强与反馈闭环（预计 2~3 天）
- [x] 补齐 SPA 路由与标签页采集（`onHistoryStateUpdated`、`onReferenceFragmentUpdated` + 延迟标题回写）以及精确活跃停留时长统计（联动 `tabs`、`windows`、`idle` 及 `storage.session`）。
- [x] 实现两级上下文转移推荐（`url/appKey -> toUrl` 优先，平滑回退至 `domain -> toUrl`）。
- [x] 实现域名级站点参数规则（`site_rules`）、零配置参数启发式降噪与按 `appKey` 分组限流。
- [x] 集成 `pinyin-pro` 离线预计算，支持别名与中文全拼/首字母检索，以及同域/同标题差异参数 Diff 高亮展示。
- [x] 打通完整反馈闭环：支持置顶（Pin）、设别名（Alias）、屏蔽 URL / 域名、`query_feedback` 查询词绑定与 Top 3 曝光未点软降权。

### Phase 3：配置完善与性能打磨（预计 1~2 天）
- [x] 开发 Options 设置页：域名黑名单管理、工作台站点参数规则编辑器（保留/剥离参数、限流豁免）、特征权重滑块、打分拆解调试器。
- [x] 支持本地 JSON 数据导入/导出与定期长尾淘汰。
- [x] 基准性能压测（10,000 条记录下，查询与排序稳定 < 15ms）与打包发布准备。

---

## 8. 关键技术风险与应对

| 风险点 | 影响 | 应对措施 |
| :--- | :--- | :--- |
| **MV3 Service Worker 休眠回收** | 内存热索引清空；正在计时的页面停留时长丢失 | 当前活跃会话元数据实时写入 `chrome.storage.session`；SW 唤醒时在 50ms 内从 IndexedDB 异步恢复热索引，并在恢复期间提供直接 DB 兜底 |
| **SPA 内切标签页漏采与标题错位** | 单页应用通过 `pushState`/`hashchange` 切换应用或标签页时无法被 `onCommitted` 捕获，或记录到旧标题 | 同步监听 `onHistoryStateUpdated`、`onReferenceFragmentUpdated` 以及 `tabs.onUpdated` 标题变更（1~2 秒防抖回写） |
| **同域工作台参数爆炸或限流误杀** | 分页/筛选/时间戳参数把同一标签页拆成几十条低频记录；或同域名限流导致空间内其他高频应用被截断 | Query 参数字典序重排 + 站点参数规则 + 基于复现率的自动启发式降噪；工作台域名按 `appKey` 分组限流并支持豁免 |
| **同标题多标签页难以分辨** | 企业控制台不同应用/标签页 `<title>` 相同，推荐列表视觉雷同 | 渲染层自动提取并高亮同域/同标题项的差异路径与身份参数（Diff Highlight），并支持用户一键设置自定义别名 |
| **Omnibox 输入高频触发抖动** | 每次击键触发 `onInputChanged`，若耗时过长会导致候选闪烁或延迟 | 检索与打分完全基于内存数组同步执行（< 10ms）；避免在 `onInputChanged` 中做任何异步 DB 查询或拼音计算 |
| **无输入时 Omnibox 展现受限** | 部分 Chrome 版本在刚输入 `关键字 + 空格` 尚未打字时，不展开完整候选列表 | Omnibox 中设置 `setDefaultSuggestion` 展示当前最佳推荐；零输入“猜你想去”主推由快捷键 Popup 承接 |
| **隐私敏感网址泄露到推荐列表** | 局域网管理后台、银行页或私人页面出现在展示中 | 跳过无痕模式；内置敏感协议过滤；Popup 中支持一键屏蔽单条 URL 或整个域名 |
