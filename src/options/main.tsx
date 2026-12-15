import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  DEFAULT_QUERY_WEIGHTS,
  DEFAULT_ZERO_INPUT_WEIGHTS,
} from '../shared/constants';
import { normalizeDomainPatternInput } from '../shared/site-rules';
import type {
  ExportPayload,
  RecommendItem,
  RuntimeRequest,
  ScoreWeights,
  SiteRule,
  UrlProfile,
  UserSettings,
  WorkWhitelistSuggestion,
} from '../shared/types';
import { isWithinWorkHours } from '../shared/work-mode';
import './styles.css';

type TabKey =
  | 'overview'
  | 'workMode'
  | 'siteRules'
  | 'blacklist'
  | 'weights'
  | 'debugger';

const CIDR_PATTERN_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/;

function sanitizeWhitelistEntry(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (CIDR_PATTERN_RE.test(trimmed)) return trimmed;
  return trimmed
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

const PRESET_SUBNETS: Array<{ label: string; patterns: string[] }> = [
  { label: '+ 10段 (10.0.0.0/8)', patterns: ['10.0.0.0/8'] },
  { label: '+ 192.168段 (192.168.0.0/16)', patterns: ['192.168.0.0/16'] },
  { label: '+ 172.16段 (172.16.0.0/12)', patterns: ['172.16.0.0/12'] },
  { label: '+ 本机 (localhost / 127段)', patterns: ['localhost', '127.0.0.0/8'] },
];
const WEEKDAY_LABELS: Array<{ day: number; label: string }> = [
  { day: 1, label: '周一' },
  { day: 2, label: '周二' },
  { day: 3, label: '周三' },
  { day: 4, label: '周四' },
  { day: 5, label: '周五' },
  { day: 6, label: '周六' },
  { day: 0, label: '周日' },
];

interface OverviewStats {
  totalProfiles: number;
  hotIndexSize: number;
  domainCount: number;
  transitionCount: number;
  queryFeedbackCount: number;
  pinnedCount: number;
  blockedCount: number;
  aliasedCount: number;
  bootstrappedAt?: number;
  lastHistorySyncAt?: number;
  lastBookmarkSyncAt?: number;
}

interface SpecialProfiles {
  pinned: UrlProfile[];
  aliased: UrlProfile[];
  blocked: UrlProfile[];
}

interface DomainParamInsight {
  domain: string;
  visitCount: number;
  hasRule: boolean;
  params: Array<{
    key: string;
    totalSeen: number;
    uniqueCount: number;
    overflowed: boolean;
    sampleValues: string[];
    classification: 'identity' | 'ephemeral' | 'unknown';
  }>;
}

function sendMessage<T>(req: RuntimeRequest): Promise<T> {
  return chrome.runtime.sendMessage(req) as Promise<T>;
}

function parseCsv(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function OptionsApp() {
  const [tab, setTab] = useState<TabKey>('overview');
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [special, setSpecial] = useState<SpecialProfiles>({
    pinned: [],
    aliased: [],
    blocked: [],
  });
  const [paramInsights, setParamInsights] = useState<DomainParamInsight[]>([]);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(
    null,
  );

  // Site rule form
  const [ruleDomain, setRuleDomain] = useState('');
  const [ruleKeep, setRuleKeep] = useState('spaceId, appId, tab');
  const [ruleDrop, setRuleDrop] = useState('page, pageSize, sort, timeRange, t');
  const [ruleAppKey, setRuleAppKey] = useState('spaceId, appId');
  const [ruleHash, setRuleHash] = useState('^#tab=, ^#/');
  const [ruleExempt, setRuleExempt] = useState(true);
  const [ruleAlsoWhitelist, setRuleAlsoWhitelist] = useState(true);

  // Blacklist input
  const [blockDomainInput, setBlockDomainInput] = useState('');

  // Work mode whitelist input & history suggestions
  const [whitelistInput, setWhitelistInput] = useState('');
  const [workSuggestions, setWorkSuggestions] = useState<
    WorkWhitelistSuggestion[]
  >([]);

  // Debugger state
  const [debugQuery, setDebugQuery] = useState('');
  const [debugTime, setDebugTime] = useState('');
  const [debugActiveUrl, setDebugActiveUrl] = useState('');
  const [debugItems, setDebugItems] = useState<RecommendItem[]>([]);
  const [debugWorkModeActive, setDebugWorkModeActive] = useState(false);
  const [chartMode, setChartMode] = useState<'query' | 'zero'>('query');

  const showNotice = useCallback((text: string, error = false) => {
    setNotice({ text, error });
    setTimeout(() => setNotice(null), 3500);
  }, []);

  const refreshAll = useCallback(async () => {
    const [sRes, stRes, spRes, insRes, wlRes] = await Promise.all([
      sendMessage<{ settings: UserSettings }>({ type: 'GET_SETTINGS' }),
      sendMessage<OverviewStats>({ type: 'GET_OVERVIEW_STATS' }),
      sendMessage<SpecialProfiles>({ type: 'LIST_SPECIAL_PROFILES' }),
      sendMessage<{ insights?: DomainParamInsight[] }>({
        type: 'LIST_DOMAIN_PARAM_INSIGHTS',
      }),
      sendMessage<{ suggestions?: WorkWhitelistSuggestion[] }>({
        type: 'GET_WORK_WHITELIST_SUGGESTIONS',
      }),
    ]);
    if (sRes?.settings) setSettings(sRes.settings);
    if (stRes) setStats(stRes);
    if (spRes) setSpecial(spRes);
    if (insRes?.insights) setParamInsights(insRes.insights);
    if (wlRes?.suggestions) setWorkSuggestions(wlRes.suggestions);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const persistSettings = async (next: UserSettings, msg = '配置已保存并即时生效') => {
    const res = await sendMessage<{ ok: boolean; settings?: UserSettings }>({
      type: 'SAVE_SETTINGS',
      settings: next,
    });
    if (res?.settings) setSettings(res.settings);
    showNotice(msg);
    void refreshAll();
  };

  const handleAddSiteRule = async () => {
    if (!settings || !ruleDomain.trim()) return;
    const domainPattern = sanitizeWhitelistEntry(ruleDomain);
    if (!domainPattern) return;
    const newRule: SiteRule = {
      domainPattern,
      keepParams: parseCsv(ruleKeep),
      dropParams: parseCsv(ruleDrop),
      appKeyParams: parseCsv(ruleAppKey),
      keepHashPatterns: parseCsv(ruleHash),
      exemptDomainCap: ruleExempt,
    };
    const filtered = settings.siteRules.filter(
      (r) => r.domainPattern.toLowerCase() !== domainPattern,
    );
    const nextWhitelist =
      ruleAlsoWhitelist &&
      !settings.workMode.whitelistDomains.includes(domainPattern)
        ? [...settings.workMode.whitelistDomains, domainPattern]
        : settings.workMode.whitelistDomains;

    await persistSettings(
      {
        ...settings,
        siteRules: [...filtered, newRule],
        workMode: {
          ...settings.workMode,
          whitelistDomains: nextWhitelist,
          dismissedWhitelistDomains:
            settings.workMode.dismissedWhitelistDomains.filter(
              (d) => d !== domainPattern,
            ),
        },
      },
      `已保存站点规则「${domainPattern}」并已从历史重新索引`,
    );
    setRuleDomain('');
  };

  const handleEditSiteRule = (r: SiteRule) => {
    setRuleDomain(r.domainPattern);
    setRuleKeep(r.keepParams.join(', '));
    setRuleDrop(r.dropParams.join(', '));
    setRuleAppKey((r.appKeyParams ?? []).join(', '));
    setRuleHash((r.keepHashPatterns ?? []).join(', '));
    setRuleExempt(Boolean(r.exemptDomainCap));
    showNotice(`已载入规则「${r.domainPattern}」到表单，修改后保存即可更新`);
  };

  const handleAdoptInsightAsRule = (insight: DomainParamInsight) => {
    const identityKeys = insight.params
      .filter((p) => p.classification === 'identity')
      .map((p) => p.key);
    const ephemeralKeys = insight.params
      .filter((p) => p.classification === 'ephemeral')
      .map((p) => p.key);
    setRuleDomain(insight.domain);
    setRuleKeep(identityKeys.join(', '));
    setRuleDrop(ephemeralKeys.join(', '));
    setRuleAppKey(identityKeys.slice(0, 2).join(', '));
    setRuleHash('^#tab=, ^#/');
    setRuleExempt(true);
    showNotice(`已按统计结果预填「${insight.domain}」规则，确认后点击保存`);
  };

  const handleDeleteSiteRule = async (pattern: string) => {
    if (!settings) return;
    await persistSettings(
      {
        ...settings,
        siteRules: settings.siteRules.filter((r) => r.domainPattern !== pattern),
      },
      `已删除规则：${pattern}`,
    );
  };

  const handleAddBlockedDomain = async () => {
    if (!settings || !blockDomainInput.trim()) return;
    const d = normalizeDomainPatternInput(blockDomainInput);
    if (!d) {
      showNotice('请输入有效的域名、IP 或 host:port（端口范围 1-65535）', true);
      return;
    }
    if (settings.blockedDomains.includes(d)) {
      showNotice(`该规则已在黑名单中：${d}`);
      return;
    }
    await persistSettings(
      { ...settings, blockedDomains: [...settings.blockedDomains, d] },
      `已屏蔽：${d}`,
    );
    setBlockDomainInput('');
  };

  const handleRemoveBlockedDomain = async (domain: string) => {
    if (!settings) return;
    await persistSettings(
      {
        ...settings,
        blockedDomains: settings.blockedDomains.filter((d) => d !== domain),
      },
      `已移出黑名单：${domain}`,
    );
  };

  const handleExport = async () => {
    const res = await sendMessage<{ payload: ExportPayload }>({
      type: 'EXPORT_DATA',
    });
    const blob = new Blob([JSON.stringify(res.payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smart-url-recommender-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showNotice('已导出本地 JSON 备份');
  };

  const handleImport = async (e: Event, mode: 'replace' | 'merge') => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as ExportPayload;
      const res = await sendMessage<{ ok: boolean; error?: string }>({
        type: 'IMPORT_DATA',
        payload: parsed,
        mode,
      });
      if (!res?.ok) {
        showNotice(res?.error || '导入失败', true);
      } else {
        showNotice(`已成功${mode === 'replace' ? '覆盖' : '合并'}导入备份`);
        void refreshAll();
      }
    } catch (err) {
      showNotice(
        `JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    } finally {
      input.value = '';
    }
  };

  const handleRunDebug = async () => {
    const overrideNow = debugTime ? new Date(debugTime).getTime() : undefined;
    const res = await sendMessage<{
      items?: RecommendItem[];
      workModeActive?: boolean;
    }>({
      type: 'RECOMMEND',
      query: debugQuery,
      limit: 12,
      includeDebug: true,
      overrideNow: Number.isFinite(overrideNow) ? overrideNow : undefined,
      overrideActiveUrl: debugActiveUrl.trim() || undefined,
    });
    setDebugItems(res?.items ?? []);
    setDebugWorkModeActive(Boolean(res?.workModeActive));
  };

  const handleToggleWorkDay = (day: number) => {
    if (!settings) return;
    const exists = settings.workMode.days.includes(day);
    const nextDays = exists
      ? settings.workMode.days.filter((d) => d !== day)
      : [...settings.workMode.days, day];
    setSettings({
      ...settings,
      workMode: { ...settings.workMode, days: nextDays },
    });
  };

  const handleUpdateWorkRange = (
    idx: number,
    field: 'start' | 'end',
    value: string,
  ) => {
    if (!settings) return;
    const nextRanges = settings.workMode.ranges.map((r, i) =>
      i === idx ? { ...r, [field]: value } : r,
    );
    setSettings({
      ...settings,
      workMode: { ...settings.workMode, ranges: nextRanges },
    });
  };

  const handleAddWorkRange = () => {
    if (!settings) return;
    setSettings({
      ...settings,
      workMode: {
        ...settings.workMode,
        ranges: [
          ...settings.workMode.ranges,
          { start: '13:30', end: '18:30' },
        ],
      },
    });
  };

  const handleRemoveWorkRange = (idx: number) => {
    if (!settings || settings.workMode.ranges.length <= 1) return;
    setSettings({
      ...settings,
      workMode: {
        ...settings.workMode,
        ranges: settings.workMode.ranges.filter((_, i) => i !== idx),
      },
    });
  };

  const addWhitelistPatterns = async (patterns: string[], label?: string) => {
    if (!settings || patterns.length === 0) return;
    const cleaned = patterns.map(sanitizeWhitelistEntry).filter(Boolean);
    if (cleaned.length === 0) return;
    const incomingSet = new Set(cleaned);
    const merged = Array.from(
      new Set([...settings.workMode.whitelistDomains, ...cleaned]),
    );
    await persistSettings(
      {
        ...settings,
        workMode: {
          ...settings.workMode,
          whitelistDomains: merged,
          dismissedWhitelistDomains:
            settings.workMode.dismissedWhitelistDomains.filter(
              (d) => !incomingSet.has(d),
            ),
        },
      },
      label ?? `已添加 ${cleaned.length} 个白名单规则`,
    );
  };

  const handleAddWhitelistDomains = async () => {
    if (!settings || !whitelistInput.trim()) return;
    await addWhitelistPatterns(parseCsv(whitelistInput));
    setWhitelistInput('');
  };

  const handleRemoveWhitelistDomain = async (domain: string) => {
    await sendMessage({
      type: 'DISMISS_WORK_WHITELIST_DOMAIN',
      domain,
    });
    showNotice(`已移除白名单「${domain}」，后续不会再自动加入`);
    void refreshAll();
  };

  const handleSyncWhitelistFromHistory = async () => {
    const res = await sendMessage<{
      ok: boolean;
      addedDomains?: string[];
    }>({ type: 'SYNC_WORK_WHITELIST_FROM_HISTORY' });
    const added = res?.addedDomains ?? [];
    if (added.length > 0) {
      showNotice(
        `已根据历史自动补充 ${added.length} 个常用工作站点：${added.slice(0, 4).join(', ')}${added.length > 4 ? '…' : ''}`,
      );
    } else {
      showNotice('当前暂无新的高置信常用工作站点需要补充');
    }
    void refreshAll();
  };

  const handleImportWorkspaceRulesToWhitelist = async () => {
    if (!settings) return;
    const ruleDomains = settings.siteRules.map((r) =>
      r.domainPattern.trim().toLowerCase(),
    );
    const merged = Array.from(
      new Set([...settings.workMode.whitelistDomains, ...ruleDomains]),
    );
    await persistSettings(
      {
        ...settings,
        workMode: { ...settings.workMode, whitelistDomains: merged },
      },
      `已将 ${ruleDomains.length} 个工作台规则域名导入白名单`,
    );
  };

  const updateWeight = (
    group: 'queryWeights' | 'zeroInputWeights',
    key: keyof ScoreWeights,
    val: number,
  ) => {
    if (!settings) return;
    setSettings({
      ...settings,
      [group]: {
        ...settings[group],
        [key]: val,
      },
    });
  };

  const weightKeys: Array<{
    key: keyof ScoreWeights;
    label: string;
    color: string;
  }> = [
    { key: 'match', label: 'S_match（文本/拼音/参数匹配）', color: '#2563eb' },
    { key: 'frecency', label: 'S_frecency（14天衰减频次）', color: '#7c3aed' },
    { key: 'time', label: 'S_time（工作日/周末时段习惯）', color: '#059669' },
    { key: 'dwell', label: 'S_dwell（有效停留质量）', color: '#d97706' },
    { key: 'transition', label: 'S_transition（两级上下文转移）', color: '#0891b2' },
    { key: 'feedback', label: 'S_bookmark + S_feedback（反馈闭环）', color: '#dc2626' },
  ];

  const renderDeltaBadge = (val: number, base: number) => {
    const diff = val - base;
    if (Math.abs(diff) < 0.005) return null;
    const sign = diff > 0 ? '+' : '';
    return (
      <span class={`delta-tag ${diff > 0 ? 'pos' : 'neg'}`}>
        {sign}
        {diff.toFixed(2)}
      </span>
    );
  };

  const renderWeightChart = () => {
    if (!settings) return null;
    const base =
      chartMode === 'query'
        ? DEFAULT_QUERY_WEIGHTS
        : DEFAULT_ZERO_INPUT_WEIGHTS;
    const points = [
      { ts: 0, mode: chartMode, weights: base },
      ...settings.weightLearning.history.filter((h) => h.mode === chartMode),
    ];

    if (points.length <= 1) {
      return (
        <div class="subtitle" style={{ padding: '12px 0' }}>
          尚未产生该模式的排序反转学习记录（当你在列表中跳过前排条目并点击靠后结果时，系统会自动微调并记录权重演化轨迹）。
        </div>
      );
    }

    const width = 620;
    const height = 160;
    const padX = 28;
    const padY = 14;
    const maxY = 0.6;
    const keys = weightKeys.filter(
      (k) => chartMode === 'query' || k.key !== 'match',
    );

    const xAt = (idx: number) =>
      padX + (idx / Math.max(1, points.length - 1)) * (width - padX * 2);
    const yAt = (v: number) =>
      height - padY - (Math.min(maxY, Math.max(0, v)) / maxY) * (height - padY * 2);

    return (
      <div class="chart-wrap">
        <svg viewBox={`0 0 ${width} ${height}`} class="weight-svg">
          {[0, 0.2, 0.4, 0.6].map((tick) => (
            <g key={tick}>
              <line
                x1={padX}
                y1={yAt(tick)}
                x2={width - padX}
                y2={yAt(tick)}
                stroke="var(--border)"
                stroke-dasharray="3,3"
              />
              <text
                x={2}
                y={yAt(tick) + 4}
                font-size="10"
                fill="var(--muted)"
              >
                {tick.toFixed(1)}
              </text>
            </g>
          ))}
          {keys.map(({ key, color }) => {
            const poly = points
              .map((pt, i) => `${xAt(i).toFixed(1)},${yAt(pt.weights[key]).toFixed(1)}`)
              .join(' ');
            return (
              <polyline
                key={key}
                fill="none"
                stroke={color}
                stroke-width="2"
                points={poly}
              />
            );
          })}
        </svg>
        <div class="legend-row">
          {keys.map(({ key, color }) => (
            <span key={key} class="legend-item mono">
              <span class="legend-dot" style={{ background: color }} />
              {key}
            </span>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div class="container">
      <div class="header">
        <div>
          <h1>Smart URL Recommender</h1>
          <div class="subtitle">
            全本地智能网址推荐引擎 · 隐私零上报 · 工作台多标签精准识别
          </div>
        </div>
      </div>

      {notice && (
        <div class={`banner${notice.error ? ' error' : ''}`}>{notice.text}</div>
      )}

      <div class="tabs">
        {(
          [
            ['overview', '概览与数据维护'],
            ['workMode', '工作时间与白名单'],
            ['siteRules', '工作台站点参数规则'],
            ['blacklist', '黑名单与特殊项'],
            ['weights', '特征权重调优'],
            ['debugger', '打分拆解调试器'],
          ] as Array<[TabKey, string]>
        ).map(([k, label]) => (
          <button
            key={k}
            class={`tab-btn${tab === k ? ' active' : ''}`}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <>
          <div class="card">
            <h2>本地画像索引状态</h2>
            <div class="stats-grid">
              <div class="stat-box">
                <div class="stat-value">{stats?.totalProfiles ?? 0}</div>
                <div class="stat-label">URL 画像总数</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">{stats?.hotIndexSize ?? 0}</div>
                <div class="stat-label">内存热索引条数</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">{stats?.transitionCount ?? 0}</div>
                <div class="stat-label">上下文转移边</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">{stats?.queryFeedbackCount ?? 0}</div>
                <div class="stat-label">查询词绑定数</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">{stats?.pinnedCount ?? 0}</div>
                <div class="stat-label">已置顶网址</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">{stats?.aliasedCount ?? 0}</div>
                <div class="stat-label">已设别名</div>
              </div>
            </div>
          </div>

          <div class="card">
            <h2>数据备份与自动同步</h2>
            <p class="subtitle" style={{ marginBottom: '12px' }}>
              已启用全自动同步（浏览器启动、书签变更/导入及空闲期每 15 分钟自动增量同步历史与收藏夹）；隐身模式窗口全程零采集、零反馈写入。
              {stats?.lastHistorySyncAt && (
                <>
                  {' · '}最近历史同步：
                  {new Date(stats.lastHistorySyncAt).toLocaleString()}
                </>
              )}
              {stats?.lastBookmarkSyncAt && (
                <>
                  {' · '}最近书签同步：
                  {new Date(stats.lastBookmarkSyncAt).toLocaleString()}
                </>
              )}
            </p>
            <div class="row">
              <button class="btn primary" onClick={() => void handleExport()}>
                导出 JSON 备份
              </button>
              <label class="btn">
                覆盖导入 JSON
                <input
                  type="file"
                  accept="application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleImport(e, 'replace')}
                />
              </label>
              <label class="btn">
                合并导入 JSON
                <input
                  type="file"
                  accept="application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleImport(e, 'merge')}
                />
              </label>
              <button
                class="btn"
                onClick={async () => {
                  const res = await sendMessage<{
                    result?: { deletedProfiles: number };
                  }>({ type: 'RUN_RETENTION' });
                  showNotice(
                    `清理完成：淘汰 ${res?.result?.deletedProfiles ?? 0} 条长尾记录`,
                  );
                  void refreshAll();
                }}
              >
                立即执行容量清理
              </button>
              <button
                class="btn"
                onClick={async () => {
                  await sendMessage({ type: 'REBOOTSTRAP' });
                  showNotice('已重新从浏览器历史与书签同步');
                  void refreshAll();
                }}
              >
                重新同步历史与书签
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'workMode' && settings && (
        <>
          <div class="card">
            <div
              class="row"
              style={{ justifyContent: 'space-between', marginBottom: '12px' }}
            >
              <h2 style={{ margin: 0 }}>工作时间专注模式</h2>
              <span
                class={`status-chip ${
                  isWithinWorkHours(settings.workMode, Date.now())
                    ? 'active'
                    : 'idle'
                }`}
              >
                {!settings.workMode.enabled
                  ? '未启用'
                  : isWithinWorkHours(settings.workMode, Date.now())
                    ? '当前处于工作时间（白名单过滤生效中）'
                    : '已启用（当前为非工作时间）'}
              </span>
            </div>
            <p class="subtitle" style={{ marginBottom: '14px' }}>
              开启后，在设定的工作日期与时间段内，地址栏与快捷浮窗仅允许搜索和推荐白名单内的网站（可选同时放行收藏夹/书签网站）；非工作时间自动恢复全量推荐。
            </p>

            <div style={{ marginBottom: '14px' }}>
              <label
                style={{
                  display: 'block',
                  fontSize: '14px',
                  fontWeight: 500,
                  marginBottom: '8px',
                }}
              >
                <input
                  type="checkbox"
                  checked={settings.workMode.enabled}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      workMode: {
                        ...settings.workMode,
                        enabled: (e.target as HTMLInputElement).checked,
                      },
                    })
                  }
                />{' '}
                启用工作时间限制（工作时间仅搜索和推荐白名单网站）
              </label>

              <label
                style={{
                  display: 'block',
                  fontSize: '13.5px',
                  marginBottom: '8px',
                }}
              >
                <input
                  type="checkbox"
                  checked={settings.workMode.includeBookmarks}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      workMode: {
                        ...settings.workMode,
                        includeBookmarks: (e.target as HTMLInputElement).checked,
                      },
                    })
                  }
                />{' '}
                工作时间内同时包括「收藏夹（书签）」中的网站
              </label>

              <label style={{ display: 'block', fontSize: '13.5px' }}>
                <input
                  type="checkbox"
                  checked={settings.workMode.autoMaintainWhitelist}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      workMode: {
                        ...settings.workMode,
                        autoMaintainWhitelist: (e.target as HTMLInputElement)
                          .checked,
                      },
                    })
                  }
                />{' '}
                根据历史访问自动维护常用工作网站白名单（仅自动收录工作时段占比 ≥ 65% 且高频访问的域名，手动移除后不再自动加回）
              </label>
            </div>

            <div style={{ marginBottom: '16px' }}>
              <div class="subtitle" style={{ marginBottom: '6px' }}>
                生效星期
              </div>
              <div class="row">
                {WEEKDAY_LABELS.map(({ day, label }) => {
                  const selected = settings.workMode.days.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      class={`day-btn${selected ? ' selected' : ''}`}
                      onClick={() => handleToggleWorkDay(day)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ marginBottom: '16px' }}>
              <div class="subtitle" style={{ marginBottom: '6px' }}>
                工作时间段（支持多段，如上午 + 下午；跨午夜如 22:00 - 06:00 亦支持）
              </div>
              {settings.workMode.ranges.map((range, idx) => (
                <div
                  key={idx}
                  class="row"
                  style={{ marginBottom: '8px' }}
                >
                  <input
                    class="input mono"
                    type="time"
                    value={range.start}
                    onInput={(e) =>
                      handleUpdateWorkRange(
                        idx,
                        'start',
                        (e.target as HTMLInputElement).value,
                      )
                    }
                  />
                  <span>至</span>
                  <input
                    class="input mono"
                    type="time"
                    value={range.end}
                    onInput={(e) =>
                      handleUpdateWorkRange(
                        idx,
                        'end',
                        (e.target as HTMLInputElement).value,
                      )
                    }
                  />
                  {settings.workMode.ranges.length > 1 && (
                    <button
                      class="btn danger"
                      onClick={() => handleRemoveWorkRange(idx)}
                    >
                      删除
                    </button>
                  )}
                </div>
              ))}
              <div class="row" style={{ marginTop: '10px' }}>
                <button class="btn" onClick={handleAddWorkRange}>
                  + 添加时间段
                </button>
                <button
                  class="btn primary"
                  onClick={() =>
                    void persistSettings(settings, '工作时间配置已保存并生效')
                  }
                >
                  保存工作时间配置
                </button>
              </div>
            </div>
          </div>

          <div class="card">
            <h2>
              工作时间白名单域名与网段（{settings.workMode.whitelistDomains.length}）
            </h2>
            <p class="subtitle" style={{ marginBottom: '10px' }}>
              支持精确域名、通配符域名（如 <code class="mono">*.feishu.cn</code>）、IPv4 CIDR 网段（如{' '}
              <code class="mono">10.0.0.0/8</code>、<code class="mono">192.168.0.0/16</code>）或简写网段（如{' '}
              <code class="mono">10.*</code>、<code class="mono">192.168.*</code>），可逗号或空格批量添加。
            </p>
            <div class="row" style={{ marginBottom: '10px' }}>
              <input
                class="input"
                type="text"
                value={whitelistInput}
                onInput={(e) =>
                  setWhitelistInput((e.target as HTMLInputElement).value)
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddWhitelistDomains();
                }}
                placeholder="例如：github.com, *.feishu.cn, 10.0.0.0/8, 192.168.*"
                style={{ width: '380px' }}
              />
              <button
                class="btn primary"
                onClick={() => void handleAddWhitelistDomains()}
              >
                添加白名单
              </button>
              <button
                class="btn"
                onClick={() => void handleSyncWhitelistFromHistory()}
              >
                立即根据历史同步常用站点
              </button>
              <button
                class="btn"
                onClick={() => void handleImportWorkspaceRulesToWhitelist()}
              >
                从工作台规则导入域名
              </button>
            </div>
            <div class="row" style={{ marginBottom: '12px' }}>
              <span class="subtitle">常用内网网段快捷添加：</span>
              {PRESET_SUBNETS.map((preset) => (
                <button
                  key={preset.label}
                  class="btn"
                  onClick={() =>
                    void addWhitelistPatterns(
                      preset.patterns,
                      `已添加网段：${preset.patterns.join(', ')}`,
                    )
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div class="row">
              {settings.workMode.whitelistDomains.length === 0 ? (
                <span class="subtitle">
                  暂未配置白名单域名
                  {settings.workMode.includeBookmarks
                    ? '（当前工作时间仅允许书签网站）'
                    : '（警告：未配置白名单且未勾选书签时，工作时间将无推荐结果）'}
                </span>
              ) : (
                settings.workMode.whitelistDomains.map((d) => {
                  const isAuto =
                    settings.workMode.autoAddedWhitelistDomains.includes(d);
                  return (
                    <span key={d} class="pill mono">
                      {d}
                      {isAuto && (
                        <span
                          style={{
                            marginLeft: '4px',
                            fontSize: '10px',
                            opacity: 0.75,
                          }}
                        >
                          [历史]
                        </span>
                      )}{' '}
                      <button
                        style={{
                          border: 'none',
                          background: 'transparent',
                          cursor: 'pointer',
                          color: 'inherit',
                        }}
                        title="移出白名单且不再自动加入"
                        onClick={() => void handleRemoveWhitelistDomain(d)}
                      >
                        ×
                      </button>
                    </span>
                  );
                })
              )}
            </div>
            {settings.workMode.dismissedWhitelistDomains.length > 0 && (
              <div class="row" style={{ marginTop: '12px' }}>
                <span class="subtitle">
                  已忽略不再自动加入的域名：
                  {settings.workMode.dismissedWhitelistDomains.length} 个
                </span>
                <button
                  class="btn"
                  onClick={() =>
                    void persistSettings(
                      {
                        ...settings,
                        workMode: {
                          ...settings.workMode,
                          dismissedWhitelistDomains: [],
                        },
                      },
                      '已清空忽略列表',
                    )
                  }
                >
                  清空忽略记录
                </button>
              </div>
            )}
          </div>

          <div class="card">
            <h2>基于历史发现的常用工作网站候选（{workSuggestions.length}）</h2>
            <p class="subtitle" style={{ marginBottom: '12px' }}>
              根据你在上述工作时间段内的真实访问占比、频次与有效停留时长自动挖掘，过滤掉夜间/周末娱乐站点与秒关噪声站点。
            </p>
            {workSuggestions.length === 0 ? (
              <span class="subtitle">
                暂无待添加的候选站点（常用工作网站均已在白名单中，或尚待积累更多工作时段访问记录）。
              </span>
            ) : (
              <table class="table">
                <thead>
                  <tr>
                    <th>域名</th>
                    <th>历史画像依据</th>
                    <th>置信度</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {workSuggestions.map((s) => (
                    <tr key={s.domain}>
                      <td class="mono">{s.domain}</td>
                      <td>{s.reason}</td>
                      <td>
                        <span
                          class={`status-chip ${s.isHighConfidence ? 'active' : 'idle'}`}
                        >
                          {s.isHighConfidence ? '高置信工作站' : '候选'}
                        </span>
                      </td>
                      <td>
                        <div class="row">
                          <button
                            class="btn primary"
                            onClick={async () => {
                              await sendMessage({
                                type: 'ADD_WORK_WHITELIST_DOMAIN',
                                domain: s.domain,
                              });
                              showNotice(`已将 ${s.domain} 加入工作白名单`);
                              void refreshAll();
                            }}
                          >
                            加入白名单
                          </button>
                          <button
                            class="btn"
                            onClick={async () => {
                              await sendMessage({
                                type: 'DISMISS_WORK_WHITELIST_DOMAIN',
                                domain: s.domain,
                              });
                              showNotice(`已忽略 ${s.domain}`);
                              void refreshAll();
                            }}
                          >
                            忽略
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {tab === 'siteRules' && settings && (
        <>
          <div class="card">
            <h2>新增 / 更新工作台站点参数规则</h2>
            <div class="form-grid">
              <div class="field">
                <label>域名模式（支持 *.example.com）</label>
                <input
                  class="input"
                  type="text"
                  value={ruleDomain}
                  onInput={(e) =>
                    setRuleDomain((e.target as HTMLInputElement).value)
                  }
                  placeholder="console.company.com"
                />
              </div>
              <div class="field">
                <label>保留身份参数（逗号分隔）</label>
                <input
                  class="input"
                  type="text"
                  value={ruleKeep}
                  onInput={(e) =>
                    setRuleKeep((e.target as HTMLInputElement).value)
                  }
                />
              </div>
              <div class="field">
                <label>剥离易变参数（逗号分隔）</label>
                <input
                  class="input"
                  type="text"
                  value={ruleDrop}
                  onInput={(e) =>
                    setRuleDrop((e.target as HTMLInputElement).value)
                  }
                />
              </div>
              <div class="field">
                <label>应用分组键参数（appKeyParams）</label>
                <input
                  class="input"
                  type="text"
                  value={ruleAppKey}
                  onInput={(e) =>
                    setRuleAppKey((e.target as HTMLInputElement).value)
                  }
                />
              </div>
              <div class="field">
                <label>语义 Hash 正则（可选）</label>
                <input
                  class="input"
                  type="text"
                  value={ruleHash}
                  onInput={(e) =>
                    setRuleHash((e.target as HTMLInputElement).value)
                  }
                />
              </div>
            </div>
            <div class="row">
              <label style={{ fontSize: '13px' }}>
                <input
                  type="checkbox"
                  checked={ruleExempt}
                  onChange={(e) =>
                    setRuleExempt((e.target as HTMLInputElement).checked)
                  }
                />{' '}
                豁免“同域名最多 2 条”限流（按逻辑应用 appKey 分别限流）
              </label>
              <label style={{ fontSize: '13px' }}>
                <input
                  type="checkbox"
                  checked={ruleAlsoWhitelist}
                  onChange={(e) =>
                    setRuleAlsoWhitelist((e.target as HTMLInputElement).checked)
                  }
                />{' '}
                同时加入工作时间白名单
              </label>
              <button
                class="btn primary"
                onClick={() => void handleAddSiteRule()}
              >
                保存站点规则并立即重算
              </button>
            </div>
          </div>

          <div class="card">
            <h2>已配置的站点规则（{settings.siteRules.length}）</h2>
            <table class="table">
              <thead>
                <tr>
                  <th>域名模式</th>
                  <th>保留参数</th>
                  <th>剥离参数</th>
                  <th>appKey 参数</th>
                  <th>工作台豁免</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {settings.siteRules.map((r) => (
                  <tr key={r.domainPattern}>
                    <td class="mono">{r.domainPattern}</td>
                    <td class="mono">{r.keepParams.join(', ') || '-'}</td>
                    <td class="mono">{r.dropParams.join(', ') || '-'}</td>
                    <td class="mono">{r.appKeyParams?.join(', ') || '-'}</td>
                    <td>{r.exemptDomainCap ? '是' : '否'}</td>
                    <td>
                      <div class="row">
                        <button
                          class="btn"
                          onClick={() => handleEditSiteRule(r)}
                        >
                          编辑
                        </button>
                        <button
                          class="btn danger"
                          onClick={() => void handleDeleteSiteRule(r.domainPattern)}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div class="card">
            <h2>启发式参数自动发现（{paramInsights.length}）</h2>
            <p class="subtitle" style={{ marginBottom: '12px' }}>
              根据历史访问自动统计各域名下的 Query 参数复现率：低基数高复现参数自动判定为身份参数（保留），高基数唯一参数自动判定为易变噪声（剥离）。
            </p>
            {paramInsights.length === 0 ? (
              <span class="subtitle">暂无带参数域名的访问统计</span>
            ) : (
              <table class="table">
                <thead>
                  <tr>
                    <th>域名</th>
                    <th>访问次</th>
                    <th>发现的参数与自动分类</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {paramInsights.map((ins) => (
                    <tr key={ins.domain}>
                      <td class="mono">{ins.domain}</td>
                      <td>{ins.visitCount}</td>
                      <td>
                        {ins.params.slice(0, 6).map((p) => (
                          <span
                            key={p.key}
                            class={
                              p.classification === 'identity'
                                ? 'pill'
                                : p.classification === 'ephemeral'
                                  ? 'diff-pill mono'
                                  : 'mono'
                            }
                            style={{ marginRight: '6px' }}
                            title={`出现 ${p.totalSeen} 次 / ${p.uniqueCount}${p.overflowed ? '+' : ''} 个不同值；示例：${p.sampleValues.join(', ')}`}
                          >
                            {p.key} ({p.classification})
                          </span>
                        ))}
                      </td>
                      <td>
                        <button
                          class="btn"
                          onClick={() => handleAdoptInsightAsRule(ins)}
                        >
                          {ins.hasRule ? '更新规则' : '转为站点规则'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {tab === 'blacklist' && settings && (
        <>
          <div class="card">
            <h2>域名黑名单</h2>
            <p class="subtitle" style={{ marginBottom: '12px' }}>
              支持域名、通配符（*.bank.com）、IP/CIDR；带端口（如 127.0.0.1:3000）仅屏蔽该端口，不带端口则屏蔽全域。
            </p>
            <div class="row" style={{ marginBottom: '12px' }}>
              <input
                class="input"
                type="text"
                value={blockDomainInput}
                onInput={(e) =>
                  setBlockDomainInput((e.target as HTMLInputElement).value)
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleAddBlockedDomain();
                  }
                }}
                placeholder="输入域名、通配符或带端口规则（如 *.bank.com、127.0.0.1:3000）"
                style={{ width: '400px' }}
              />
              <button
                class="btn primary"
                onClick={() => void handleAddBlockedDomain()}
              >
                添加黑名单
              </button>
            </div>
            <div class="row">
              {settings.blockedDomains.length === 0 ? (
                <span class="subtitle">暂无屏蔽域名</span>
              ) : (
                settings.blockedDomains.map((d) => (
                  <span key={d} class="pill">
                    {d}{' '}
                    <button
                      style={{
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        color: 'inherit',
                      }}
                      onClick={() => void handleRemoveBlockedDomain(d)}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>

          <div class="card">
            <h2>已置顶与已设别名网址</h2>
            <table class="table">
              <thead>
                <tr>
                  <th>别名 / 标题</th>
                  <th>归一化网址</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {[...special.pinned, ...special.aliased.filter((a) => !a.isPinned)].map(
                  (u) => (
                    <tr key={u.normalizedUrl}>
                      <td>
                        {u.alias && <span class="pill">{u.alias}</span>}
                        {u.title || u.domain}
                      </td>
                      <td class="mono">{u.normalizedUrl}</td>
                      <td>{u.isPinned ? '已置顶' : '别名'}</td>
                      <td>
                        {u.isPinned && (
                          <button
                            class="btn"
                            onClick={async () => {
                              await sendMessage({
                                type: 'TOGGLE_PIN',
                                normalizedUrl: u.normalizedUrl,
                              });
                              void refreshAll();
                            }}
                          >
                            取消置顶
                          </button>
                        )}
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>

          <div class="card">
            <h2>已屏蔽单条网址（{special.blocked.length}）</h2>
            <table class="table">
              <thead>
                <tr>
                  <th>标题</th>
                  <th>网址</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {special.blocked.map((u) => (
                  <tr key={u.normalizedUrl}>
                    <td>{u.title || u.domain}</td>
                    <td class="mono">{u.normalizedUrl}</td>
                    <td>
                      <button
                        class="btn"
                        onClick={async () => {
                          await sendMessage({
                            type: 'UNBLOCK_URL',
                            normalizedUrl: u.normalizedUrl,
                          });
                          showNotice('已恢复该网址');
                          void refreshAll();
                        }}
                      >
                        恢复
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'weights' && settings && (
        <>
          <div class="card">
            <h2>在线特征权重自适应学习（Pairwise Online Learning）</h2>
            <p class="subtitle" style={{ marginBottom: '12px' }}>
              当你在推荐列表中跳过排在前面的条目、选择靠后的目标时，引擎会按有界 L2 正则化对各特征权重做温和微调，使排序逐步贴合你的个人偏好（支持随时关闭或一键重置）。
            </p>
            <div class="row" style={{ marginBottom: '14px', justifyContent: 'space-between' }}>
              <label style={{ fontSize: '13.5px', fontWeight: 500 }}>
                <input
                  type="checkbox"
                  checked={settings.autoAdaptWeights}
                  onChange={(e) =>
                    void persistSettings(
                      {
                        ...settings,
                        autoAdaptWeights: (e.target as HTMLInputElement).checked,
                      },
                      (e.target as HTMLInputElement).checked
                        ? '已启用在线权重自适应学习'
                        : '已暂停在线权重自适应学习',
                    )
                  }
                />{' '}
                启用在线特征权重自适应学习
              </label>

              <button
                class="btn danger"
                onClick={async () => {
                  const res = await sendMessage<{
                    ok: boolean;
                    settings?: UserSettings;
                  }>({ type: 'RESET_WEIGHT_LEARNING' });
                  if (res?.settings) setSettings(res.settings);
                  showNotice('已清空学习轨迹并恢复默认权重');
                }}
              >
                重置学习状态并恢复默认
              </button>
            </div>

            <div class="stats-grid" style={{ marginBottom: '14px' }}>
              <div class="stat-box">
                <div class="stat-value">{settings.weightLearning.querySteps}</div>
                <div class="stat-label">查询态自适应步数</div>
              </div>
              <div class="stat-box">
                <div class="stat-value">
                  {settings.weightLearning.zeroInputSteps}
                </div>
                <div class="stat-label">零输入态自适应步数</div>
              </div>
              <div class="stat-box">
                <div class="stat-value" style={{ fontSize: '14px', marginTop: '6px' }}>
                  {settings.weightLearning.lastUpdatedAt
                    ? new Date(
                        settings.weightLearning.lastUpdatedAt,
                      ).toLocaleString()
                    : '暂无更新'}
                </div>
                <div class="stat-label">最近自适应时间</div>
              </div>
            </div>

            <div class="row" style={{ marginBottom: '8px' }}>
              <strong style={{ fontSize: '13px' }}>权重演化轨迹：</strong>
              <button
                class={`btn${chartMode === 'query' ? ' primary' : ''}`}
                onClick={() => setChartMode('query')}
              >
                查询态
              </button>
              <button
                class={`btn${chartMode === 'zero' ? ' primary' : ''}`}
                onClick={() => setChartMode('zero')}
              >
                零输入态
              </button>
            </div>
            {renderWeightChart()}
          </div>

          <div class="card">
            <h2>手动特征权重微调（排序时自动归一化）</h2>
            <h3 style={{ fontSize: '14px', marginBottom: '10px' }}>
              有查询词输入模式
            </h3>
            {weightKeys.map(({ key, label }) => (
              <div class="slider-row" key={`q-${key}`}>
                <span>{label}</span>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={settings.queryWeights[key]}
                  onInput={(e) =>
                    updateWeight(
                      'queryWeights',
                      key,
                      Number((e.target as HTMLInputElement).value),
                    )
                  }
                />
                <span class="mono">
                  {settings.queryWeights[key].toFixed(2)}
                  {renderDeltaBadge(
                    settings.queryWeights[key],
                    DEFAULT_QUERY_WEIGHTS[key],
                  )}
                </span>
              </div>
            ))}

            <h3 style={{ fontSize: '14px', margin: '18px 0 10px' }}>
              零输入「猜你想去」模式
            </h3>
            {weightKeys
              .filter((x) => x.key !== 'match')
              .map(({ key, label }) => (
                <div class="slider-row" key={`z-${key}`}>
                  <span>{label}</span>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={settings.zeroInputWeights[key]}
                    onInput={(e) =>
                      updateWeight(
                        'zeroInputWeights',
                        key,
                        Number((e.target as HTMLInputElement).value),
                      )
                    }
                  />
                  <span class="mono">
                    {settings.zeroInputWeights[key].toFixed(2)}
                    {renderDeltaBadge(
                      settings.zeroInputWeights[key],
                      DEFAULT_ZERO_INPUT_WEIGHTS[key],
                    )}
                  </span>
                </div>
              ))}

            <div class="row" style={{ marginTop: '14px' }}>
              <button
                class="btn primary"
                onClick={() => void persistSettings(settings, '特征权重已保存')}
              >
                保存手动权重
              </button>
              <button
                class="btn"
                onClick={() =>
                  void persistSettings(
                    {
                      ...settings,
                      queryWeights: { ...DEFAULT_QUERY_WEIGHTS },
                      zeroInputWeights: { ...DEFAULT_ZERO_INPUT_WEIGHTS },
                    },
                    '已恢复默认权重',
                  )
                }
              >
                仅恢复默认权重
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'debugger' && (
        <div class="card">
          <h2>打分拆解调试器</h2>
          <div class="form-grid">
            <div class="field">
              <label>查询词（留空测试零输入模式）</label>
              <input
                class="input"
                type="text"
                value={debugQuery}
                onInput={(e) =>
                  setDebugQuery((e.target as HTMLInputElement).value)
                }
                placeholder="如 fs / deploy / 留空"
              />
            </div>
            <div class="field">
              <label>模拟时间（可选）</label>
              <input
                class="input"
                type="datetime-local"
                value={debugTime}
                onInput={(e) =>
                  setDebugTime((e.target as HTMLInputElement).value)
                }
              />
            </div>
            <div class="field">
              <label>模拟当前活跃 URL（测试上下文转移）</label>
              <input
                class="input"
                type="text"
                value={debugActiveUrl}
                onInput={(e) =>
                  setDebugActiveUrl((e.target as HTMLInputElement).value)
                }
                placeholder="https://console.company.com/?app=order&tab=build"
              />
            </div>
          </div>
          <div class="row" style={{ marginBottom: '14px' }}>
            <button
              class="btn primary"
              onClick={() => void handleRunDebug()}
            >
              运行打分拆解
            </button>
            {debugWorkModeActive && (
              <span class="status-chip active">
                该模拟时间触发工作时间白名单过滤
              </span>
            )}
          </div>

          {debugItems.length > 0 && (
            <table class="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>标题 / 网址</th>
                  <th>理由</th>
                  <th>Match</th>
                  <th>Frec</th>
                  <th>Time</th>
                  <th>Dwell</th>
                  <th>Trans</th>
                  <th>FB</th>
                  <th>总分</th>
                </tr>
              </thead>
              <tbody>
                {debugItems.map((item, idx) => (
                  <tr key={item.profile.normalizedUrl}>
                    <td>{idx + 1}</td>
                    <td>
                      <div>
                        {item.profile.alias && (
                          <span class="pill">{item.profile.alias}</span>
                        )}
                        <strong>{item.profile.title || item.profile.domain}</strong>
                        {item.diffBadge && (
                          <span class="diff-pill mono">{item.diffBadge}</span>
                        )}
                      </div>
                      <div class="mono subtitle">
                        {item.profile.normalizedUrl}
                      </div>
                    </td>
                    <td>{item.reason}</td>
                    <td class="mono">
                      {item.breakdown?.match.toFixed(2)} ({item.matchType})
                    </td>
                    <td class="mono">{item.breakdown?.frecency.toFixed(2)}</td>
                    <td class="mono">{item.breakdown?.time.toFixed(2)}</td>
                    <td class="mono">{item.breakdown?.dwell.toFixed(2)}</td>
                    <td class="mono">{item.breakdown?.transition.toFixed(2)}</td>
                    <td class="mono">{item.breakdown?.feedback.toFixed(2)}</td>
                    <td class="mono">
                      <strong>{item.score.toFixed(4)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('app');
if (root) {
  render(<OptionsApp />, root);
}
