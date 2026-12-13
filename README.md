<div align="center">
  <img src="./public/icons/icon128.png" alt="Smart URL Recommender Logo" width="80" height="80" />
  <h1>Smart URL Recommender</h1>
  <p><strong>本地优先、零网络上报的 Chrome 智能网址推荐与标签页速切扩展（Manifest V3）</strong></p>

  <p>
    <a href="https://github.com/jemry/smart-url-recommender/actions/workflows/ci.yml"><img src="https://github.com/jemry/smart-url-recommender/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white" alt="Chrome Manifest V3" />
    <img src="https://img.shields.io/badge/Privacy-100%25%20Local--First-2ea44f" alt="100% Local-First" />
    <a href="https://github.com/jemry/smart-url-recommender/releases"><img src="https://img.shields.io/github/v/release/jemry/smart-url-recommender?include_prereleases&label=Release" alt="GitHub Release" /></a>
  </p>
</div>

---

## 简介

Chrome 原生地址栏补全主要依赖简单的前缀匹配，往往不区分工作日/周末时段习惯、不支持中文拼音检索，也难以处理同域名多应用 / SPA 工作台的参数噪音。

**Smart URL Recommender** 是一款完全在浏览器本地运行的 Chrome MV3 扩展。它通过学习你的历史访问、时段习惯、有效停留质量、上下文跳转路径以及点击反馈，在 **15ms 内**（万级记录实测 P95）为你精准推荐当下最可能访问的网址，并内置一键切换已打开标签页与工作时间专注白名单模式。

> 详细架构与算法设计见 [DESIGN.md](./DESIGN.md)，实施计划与验收标准见 [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)。

---

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <strong>智能推荐与同域工作台 Diff 高亮</strong><br />
      <sub>零输入「猜你想去」、推荐理由标签、快捷操作与工作模式状态</sub><br /><br />
      <img src="./docs/assets/popup-recommend.png" alt="Smart URL Recommender 智能推荐浮窗" width="380" />
    </td>
    <td align="center" width="50%">
      <strong><code>Tab</code> 键一键切换「已打开标签（MRU）」</strong><br />
      <sub>按最近访问排序、跨窗口检索、固定标签识别与一键关闭</sub><br /><br />
      <img src="./docs/assets/popup-tabs.png" alt="Smart URL Recommender 已打开标签切换视图" width="380" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>工作时间专注模式与历史站点自动挖掘（Options 设置页）</strong><br />
  <sub>支持多时间段、通配符域名与内网 CIDR 网段白名单，自动从历史访问中发现常用工作站点</sub><br /><br />
  <img src="./docs/assets/options-work-mode.png" alt="Smart URL Recommender 工作时间与白名单设置页" width="780" />
</p>

---

## 核心特性

- **双入口极速访问**
  - **快捷键浮窗（Action Popup）**：`Command+Shift+K`（macOS）/ `Alt+K`（Windows/Linux），零输入直接展示当前场景 Top 8「猜你想去」。
  - **一键切标签视图**：在浮窗中随时按 **`Tab`** 键，可在「智能推荐」与「已打开标签」间无缝切换——按最近访问（MRU）排序列出所有已开标签，支持 `Cmd+Shift+K` → `Tab` → `Enter` 极速回切上一个标签、跨窗口拼音检索以及 `Cmd/Ctrl+Backspace` 快速关闭标签（切标签不影响推荐权重学习）。
  - **地址栏 Omnibox 模式**：`Cmd/Ctrl+L` → 输入中文句号 `。` + 空格 → 实时检索（支持域名、标题、路径/参数词、中文全拼与首字母缩写、自定义别名与模糊子序列）。
- **同域名工作台 / SPA 多标签页专项优化**
  - 监听 `onCommitted` + `onHistoryStateUpdated` + `onReferenceFragmentUpdated` 与延迟标题回写，完整捕获 SPA 内部路由切换。
  - **三层参数治理**：Query 字典序规范化 + 域名级站点规则（`keepParams` / `dropParams` / `appKeyParams`）+ 基于复现率的零配置启发式降噪，规则修改后自动合并历史碎片记录。
  - **分组限流与 Diff 高亮**：工作台域名自动按逻辑应用 `appKey` 限流，并在同域/同标题候选旁自动高亮差异路径与关键参数（如 `?view=kanban&team=product`）。
- **多特征融合与反馈闭环**
  - 14 天半衰期 Frecency + 24 小时环形高斯核时段习惯 + 活跃停留时长与秒关降权 + `url/app -> domain` 两级平滑上下文转移。
  - 支持置顶（Pin）、自定义别名（Alias）、屏蔽 URL/域名、查询词前缀强绑定，以及 Top 3 曝光未点温和软降权与在线权重自适应。
- **工作时间专注白名单**
  - 支持按星期与多时间段配置工作时间，工作时段内严格仅搜索与推荐白名单规则（支持精确域名 `github.com`、通配符域名 `*.notion.so` / `*.feishu.cn`、IPv4 CIDR 网段 `10.0.0.0/8` / `192.168.0.0/16` / `172.16.0.0/12` 及简写网段 `10.*` / `192.168.*`），并可按需放行书签网站。
  - 支持根据历史工作时段访问占比与停留质量自动挖掘并持续维护工作站点白名单（手动移除后永久忽略）。
- **隐私优先、极致轻量**
  - 零后端、零网络请求、不采集无痕模式、无 `<all_urls>` 权限、无 Content Script 注入；支持本地数据导入导出与一键清空。

---

## 安装指南

### 方式一：下载预编译包安装（推荐普通用户）

1. 前往 [GitHub Releases](https://github.com/jemry/smart-url-recommender/releases) 下载最新版本的 `smart-url-recommender-v*.zip` 并解压到本地文件夹。
2. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击左上角 **加载已解压的扩展程序**，选择刚刚解压出来的文件夹即可。

### 方式二：从源码构建安装（开发者）

前置要求：Node.js >= 20

```bash
# 1. 克隆仓库
git clone https://github.com/jemry/smart-url-recommender.git
cd smart-url-recommender

# 2. 安装依赖
npm install

# 3. 运行类型检查、自动化测试与万级性能基准
npm run typecheck
npm run test

# 4. 构建扩展产物至 dist/
npm run build
```

构建完成后，在 `chrome://extensions/` 开启 **开发者模式** → **加载已解压的扩展程序**，选择本项目的 `dist/` 目录即可。

> 可执行 `npm run pack` 生成可分发的 zip 压缩包，输出到 `release/` 目录。

---

## 使用说明与快捷键

### 快捷键一览（Action Popup）

| 快捷键 | 说明 |
| :--- | :--- |
| `Command+Shift+K`（macOS）<br>`Alt+K`（Win/Linux） | 呼出智能网址推荐面板（可在 `chrome://extensions/shortcuts` 自定义） |
| `Tab` | 在「智能推荐」与「已打开标签（MRU）」视图间一键切换 |
| `↑` / `↓` | 上下选择候选项 |
| `Enter` | 普通推荐：当前页打开；已打开标签：直接切换并聚焦到该标签页 |
| `Shift+Enter` | 新标签页打开（对已打开标签同样新开一个同页标签） |
| `Cmd/Ctrl+Enter` | 后台新标签页打开 |
| `Cmd/Ctrl+1~8` | 快速直达第 1~8 条推荐 |
| `Cmd/Ctrl+Backspace` | 在「已打开标签」模式下快速关闭当前选中的标签页 |

### 地址栏 Omnibox 触发词

在 Chrome 地址栏按 `Cmd/Ctrl+L` 后，输入中文句号 **`。`** + **空格** 即可唤醒推荐引擎（配合中文输入法可直接触发）。

> 如需修改为英文触发词（例如 `.`、`s` 或 `go`），可修改 [public/manifest.json](./public/manifest.json) 中 `omnibox.keyword` 后重新执行 `npm run build`。

---

## 权限与隐私声明

本扩展坚持 **100% 本地运行（Local-First）**，**不申请 `<all_urls>` 主机权限、不注入任何 Content Script、不向任何外部服务器发送任何数据**。所有特征数据与模型权重均存储在本地浏览器中（IndexedDB 与 `chrome.storage.local`），且自动跳过无痕模式（Incognito）窗口。

在 `manifest.json` 中申请的每项权限及最小用途如下：

| 权限 | 用途说明 |
| :--- | :--- |
| `history` | 首次安装时读取本地近期历史记录，用于冷启动构建初始习惯画像 |
| `tabs` | 感知标签页活跃切换与标题更新、提供「已打开标签」视图跳转与关闭功能、过滤无痕窗口 |
| `webNavigation` | 监听页面跳转与 SPA 路由更新（`pushState` / `hashchange`），精准区分同域工作台下的不同应用 |
| `storage` | 本地持久化用户配置、站点参数规则、工作模式白名单与自适应权重 |
| `bookmarks` | 将本地书签纳入冷启动候选索引，并支持工作模式下按需放行书签网站 |
| `idle` | 识别系统空闲/锁屏状态，避免错误累计页面有效停留时长，并在空闲时执行轻量索引同步 |

---

## 开发与本地验证

### 常用脚本

| 命令 | 说明 |
| :--- | :--- |
| `npm run dev` | 监听模式持续构建到 `dist/` |
| `npm run build` | 生产打包输出至 `dist/` |
| `npm run pack` | 构建并校验打包生成 `release/smart-url-recommender-v*.zip` |
| `npm run typecheck` | TypeScript 严格类型检查 |
| `npm run test` | 运行全部单元、集成与万级性能基准测试 |
| `npm run test:unit` | 运行单元与集成测试（不含性能基准） |
| `npm run test:bench` | 单独运行 10,000 条记录性能基准测试 |
| `npm run check:leaks` | 扫描密钥、个人路径/邮箱、图片元数据与私有源泄露（支持 `--git` 扫历史及本地 `.leak-denylist.local`） |

### 本地 SPA 工作台真机验证（可选）

项目中提供了 [scripts/spa-workspace-demo.html](./scripts/spa-workspace-demo.html)，可用本地静态服务快速模拟同一工作台域名下的多应用/多标签页 SPA 切换（含 `history.pushState`、`hashchange`、800ms 延迟标题更新和分页噪声参数）：

```bash
npx vite preview --port 4173
# 或使用任意静态服务器托管 scripts/ 目录后打开 spa-workspace-demo.html
```

---

## 文档导航

- [DESIGN.md](./DESIGN.md) — 系统架构、URL 规范化、特征工程、打分算法与反馈学习设计
- [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) — 分阶段工程落地计划与四层验证方案

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
