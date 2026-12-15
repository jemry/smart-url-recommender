import { type ComponentChildren, render } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type {
  RecommendItem,
  RecommendMode,
  RuntimeRequest,
} from '../shared/types';
import { formatSmartUrlDisplay } from '../shared/url-display';
import './styles.css';

const AVATAR_PALETTE = [
  '#2563eb',
  '#7c3aed',
  '#0891b2',
  '#059669',
  '#d97706',
  '#dc2626',
  '#4f46e5',
  '#0d9488',
];

function getDomainAvatar(domain: string): { letter: string; color: string } {
  const clean = domain.replace(/^www\./i, '');
  const letter = (clean[0] || '?').toUpperCase();
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) | 0;
  }
  const color = AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
  return { letter, color };
}

function renderHighlighted(text: string, query: string): ComponentChildren {
  const q = query.trim();
  if (!q) return text;
  const rawTokens = q.split(/\s+/).filter(Boolean);
  const subTokens = q.split(/[\s\-_/\\:]+/).filter((t) => t.length >= 2);
  const tokens = Array.from(new Set([...rawTokens, ...subTokens])).sort(
    (a, b) => b.length - a.length,
  );
  const lower = text.toLowerCase();
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1) {
      return (
        <>
          {text.slice(0, idx)}
          <mark class="match-hl">{text.slice(idx, idx + token.length)}</mark>
          {text.slice(idx + token.length)}
        </>
      );
    }
  }
  return text;
}

function sendMessage<T>(req: RuntimeRequest): Promise<T> {
  return chrome.runtime.sendMessage(req) as Promise<T>;
}

function extractExplicitPort(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).port;
  } catch {
    return '';
  }
}

function PopupApp() {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<RecommendMode>('recommend');
  const [items, setItems] = useState<RecommendItem[]>([]);
  const [openTabCount, setOpenTabCount] = useState(0);
  const [workModeActive, setWorkModeActive] = useState(false);
  const [workModeHiddenDomains, setWorkModeHiddenDomains] = useState<string[]>(
    [],
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [editingAliasUrl, setEditingAliasUrl] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 1800);
  }, []);

  const fetchRecommendations = useCallback(
    async (
      q: string,
      targetMode: RecommendMode,
      preserveActiveIndex = false,
    ) => {
      const seq = ++reqSeqRef.current;
      try {
        const res = await sendMessage<{
          items?: RecommendItem[];
          openTabCount?: number;
          workModeActive?: boolean;
          workModeHiddenDomains?: string[];
        }>({
          type: 'RECOMMEND',
          query: q,
          mode: targetMode,
          limit: targetMode === 'tabs' ? 50 : 8,
        });
        if (seq !== reqSeqRef.current) return;
        const nextItems = res?.items ?? [];
        setItems(nextItems);
        if (typeof res?.openTabCount === 'number') {
          setOpenTabCount(res.openTabCount);
        }
        setWorkModeActive(Boolean(res?.workModeActive));
        setWorkModeHiddenDomains(res?.workModeHiddenDomains ?? []);
        setActiveIndex((prev) =>
          preserveActiveIndex
            ? Math.min(prev, Math.max(0, nextItems.length - 1))
            : 0,
        );
      } catch {
        if (seq !== reqSeqRef.current) return;
        setItems([]);
      }
    },
    [],
  );

  useEffect(() => {
    const activeEl = listRef.current?.querySelector('.result-item.active');
    if (activeEl && 'scrollIntoView' in activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, items]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    void fetchRecommendations(query, mode);
  }, [query, mode, fetchRecommendations]);

  const openItem = useCallback(
    async (
      item: RecommendItem,
      openMode: 'current' | 'newForeground' | 'newBackground',
    ) => {
      // Never pollute recommendation weights or skipDecay when switching tabs in dedicated "tabs" mode
      if (mode === 'recommend') {
        const shownTopUrls = items.map((x) => x.profile.normalizedUrl);
        await sendMessage({
          type: 'RECORD_SELECTION',
          query,
          selectedUrl: item.profile.normalizedUrl,
          shownTopUrls,
          openInNewTab: openMode !== 'current',
        });
      }
      const target =
        item.openTab?.url || item.profile.rawUrl || item.profile.normalizedUrl;
      if (openMode === 'newForeground') {
        await chrome.tabs.create({ url: target, active: true });
      } else if (openMode === 'newBackground') {
        await chrome.tabs.create({ url: target, active: false });
      } else if (item.openTab) {
        if (!item.openTab.isCurrentTab) {
          try {
            await chrome.tabs.update(item.openTab.tabId, { active: true });
            await chrome.windows.update(item.openTab.windowId, {
              focused: true,
            });
          } catch {
            await chrome.tabs.update({ url: target });
          }
        }
      } else {
        await chrome.tabs.update({ url: target });
      }
      window.close();
    },
    [items, mode, query],
  );

  const closeOpenTab = useCallback(
    async (item: RecommendItem) => {
      if (!item.openTab) return;
      const isClosingCurrent = Boolean(item.openTab.isCurrentTab);
      try {
        await chrome.tabs.remove(item.openTab.tabId);
      } catch {
        // Tab might already be closed
      }
      if (isClosingCurrent) {
        window.close();
        return;
      }
      showToast('已关闭标签页');
      void fetchRecommendations(query, mode, true);
      inputRef.current?.focus();
    },
    [fetchRecommendations, mode, query, showToast],
  );

  const switchMode = useCallback((nextMode: RecommendMode) => {
    setEditingAliasUrl(null);
    setMode(nextMode);
    inputRef.current?.focus();
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (editingAliasUrl) return;
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        switchMode(mode === 'recommend' ? 'tabs' : 'recommend');
      } else if (
        e.key === 'Backspace' &&
        (e.metaKey || e.ctrlKey) &&
        mode === 'tabs' &&
        items[activeIndex]?.openTab
      ) {
        e.preventDefault();
        void closeOpenTab(items[activeIndex]);
      } else if (
        e.key === 'Backspace' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        mode === 'tabs' &&
        query === ''
      ) {
        e.preventDefault();
        switchMode('recommend');
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((idx) => (items.length ? (idx + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((idx) =>
          items.length ? (idx - 1 + items.length) % items.length : 0,
        );
      } else if (e.key === 'Enter' && items[activeIndex]) {
        e.preventDefault();
        const openMode = e.shiftKey
          ? 'newForeground'
          : e.metaKey || e.ctrlKey
            ? 'newBackground'
            : 'current';
        void openItem(items[activeIndex], openMode);
      } else if ((e.metaKey || e.altKey) && e.key >= '1' && e.key <= '8') {
        const targetIdx = Number(e.key) - 1;
        if (items[targetIdx]) {
          e.preventDefault();
          void openItem(
            items[targetIdx],
            e.shiftKey ? 'newForeground' : 'current',
          );
        }
      } else if (e.key === 'Escape') {
        window.close();
      }
    },
    [
      activeIndex,
      closeOpenTab,
      editingAliasUrl,
      items,
      mode,
      openItem,
      query,
      switchMode,
    ],
  );

  const handleTogglePin = async (e: Event, item: RecommendItem) => {
    e.stopPropagation();
    await sendMessage({
      type: 'TOGGLE_PIN',
      normalizedUrl: item.profile.normalizedUrl,
    });
    showToast(item.profile.isPinned ? '已取消置顶' : '已置顶');
    void fetchRecommendations(query, mode);
  };

  const handleStartAlias = (e: Event, item: RecommendItem) => {
    e.stopPropagation();
    setEditingAliasUrl(item.profile.normalizedUrl);
    setAliasDraft(item.profile.alias ?? '');
  };

  const handleSaveAlias = async (e: Event, normalizedUrl: string) => {
    e.stopPropagation();
    await sendMessage({
      type: 'SET_ALIAS',
      normalizedUrl,
      alias: aliasDraft,
    });
    setEditingAliasUrl(null);
    showToast(aliasDraft.trim() ? `已设别名「${aliasDraft.trim()}」` : '已清除别名');
    void fetchRecommendations(query, mode);
    inputRef.current?.focus();
  };

  const handleBlockUrl = async (e: Event, item: RecommendItem) => {
    e.stopPropagation();
    await sendMessage({
      type: 'BLOCK_URL',
      normalizedUrl: item.profile.normalizedUrl,
    });
    showToast('已屏蔽该网址');
    void fetchRecommendations(query, mode);
  };

  const handleBlockDomain = async (
    e: Event,
    domainPattern: string,
    isPortOnly = false,
  ) => {
    e.stopPropagation();
    await sendMessage({
      type: 'BLOCK_DOMAIN',
      domain: domainPattern,
    });
    showToast(
      isPortOnly
        ? `已屏蔽端口 ${domainPattern}`
        : `已屏蔽域名 ${domainPattern}`,
    );
    void fetchRecommendations(query, mode);
  };

  const handleMarkWorkspace = async (e: Event, item: RecommendItem) => {
    e.stopPropagation();
    await sendMessage({
      type: 'MARK_WORKSPACE_DOMAIN',
      domain: item.profile.domain,
      sampleUrl: item.profile.rawUrl,
    });
    showToast(`已将 ${item.profile.domain} 设为工作台域名`);
    void fetchRecommendations(query, mode);
  };

  const handleQuickAddWhitelist = async (domain: string) => {
    await sendMessage({
      type: 'ADD_WORK_WHITELIST_DOMAIN',
      domain,
    });
    showToast(`已将 ${domain} 加入工作时间白名单`);
    void fetchRecommendations(query, mode);
    inputRef.current?.focus();
  };

  return (
    <div
      class={`popup-shell${mode === 'tabs' ? ' tabs-mode' : ''}`}
      onKeyDown={handleKeyDown}
    >
      <div class="search-bar">
        <span class="search-icon">{mode === 'tabs' ? '⇥' : '⌘'}</span>
        <input
          ref={inputRef}
          class="search-input"
          type="text"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          placeholder={
            mode === 'tabs'
              ? '筛选已打开标签（标题、网址、拼音）... Tab 回推荐'
              : '搜索网址、标题、拼音或别名... Tab 切已开标签'
          }
          autocomplete="off"
          spellcheck={false}
        />
        {mode === 'recommend' && workModeActive && (
          <span
            class="work-mode-badge"
            title="当前处于工作时间，仅搜索与推荐白名单网站"
          >
            工作模式
          </span>
        )}
        <div
          class="mode-switch"
          role="tablist"
          aria-label="切换智能推荐与已打开标签"
          title="按 Tab 键在「推荐」与「已打开标签」间快速切换"
        >
          <button
            type="button"
            role="tab"
            tabIndex={-1}
            aria-selected={mode === 'recommend'}
            class={`mode-tab${mode === 'recommend' ? ' active' : ''}`}
            onClick={() => switchMode('recommend')}
          >
            {mode === 'recommend' && query.trim() ? '检索' : '推荐'}
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={-1}
            aria-selected={mode === 'tabs'}
            class={`mode-tab${mode === 'tabs' ? ' active tabs-active' : ''}`}
            onClick={() => switchMode('tabs')}
          >
            标签
            {openTabCount > 0 && <span class="tab-count">{openTabCount}</span>}
          </button>
        </div>
      </div>

      {toast && <div class="toast">{toast}</div>}

      <div ref={listRef} class="results-list" role="listbox">
        {items.length === 0 ? (
          <div class="empty-state">
            {mode === 'tabs'
              ? query.trim()
                ? '没有匹配的已打开标签页'
                : '当前没有可切换的已打开标签页'
              : workModeActive
                ? '当前处于工作时间白名单模式，未找到匹配的白名单网站'
                : query.trim()
                  ? '未找到匹配的历史或常用网址'
                  : '正在积累或等待浏览习惯数据...'}
          </div>
        ) : (
          items.map((item, idx) => {
            const p = item.profile;
            const isEditing =
              mode === 'recommend' && editingAliasUrl === p.normalizedUrl;
            const avatar = getDomainAvatar(p.domain);
            const explicitPort = extractExplicitPort(
              item.openTab?.url || p.normalizedUrl,
            );
            return (
              <div
                key={
                  item.openTab
                    ? `tab:${item.openTab.tabId}`
                    : p.normalizedUrl
                }
                class={`result-item${idx === activeIndex ? ' active' : ''}${
                  item.openTab?.isCurrentTab && mode === 'tabs'
                    ? ' is-current-tab'
                    : ''
                }`}
                role="option"
                aria-selected={idx === activeIndex}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={(e) => {
                  if (!isEditing) {
                    const openMode = e.shiftKey
                      ? 'newForeground'
                      : e.metaKey || e.ctrlKey
                        ? 'newBackground'
                        : 'current';
                    void openItem(item, openMode);
                  }
                }}
              >
                <div class="result-top">
                  <div class="result-title-wrap">
                    <span
                      class={`index-badge${idx >= 8 ? ' muted' : ''}`}
                    >
                      {idx + 1}
                    </span>
                    <span
                      class="domain-avatar"
                      style={{ background: avatar.color }}
                      aria-hidden="true"
                    >
                      {avatar.letter}
                    </span>
                    {p.alias && (
                      <span class="alias-tag">
                        {renderHighlighted(p.alias, query)}
                      </span>
                    )}
                    <span class="result-title" title={p.title || p.normalizedUrl}>
                      {renderHighlighted(
                        p.bookmarkTitle && p.bookmarkTitle !== p.title
                          ? `${p.bookmarkTitle} · ${p.title}`
                          : p.title || p.domain,
                        query,
                      )}
                    </span>
                  </div>
                  <span
                    class={`reason-pill${
                      item.openTab
                        ? item.openTab.isCurrentTab
                          ? ' current-tab'
                          : ' open-tab'
                        : p.isPinned
                          ? ' pinned'
                          : ''
                    }`}
                  >
                    {item.reason}
                  </span>
                </div>

                <div class="result-bottom">
                  <div class="result-meta">
                    {p.bookmarkPath && (
                      <span
                        class="folder-badge"
                        title={`书签目录：${p.bookmarkPath}`}
                      >
                        {renderHighlighted(p.bookmarkPath, query)}
                      </span>
                    )}
                    <span
                      class="domain-text"
                      title={item.openTab?.url || p.rawUrl || p.normalizedUrl}
                    >
                      {renderHighlighted(
                        formatSmartUrlDisplay(
                          item.openTab?.url || p.normalizedUrl,
                          query,
                          68,
                        ),
                        query,
                      )}
                    </span>
                    {item.diffBadge && (
                      <span class="diff-badge" title={p.normalizedUrl}>
                        {renderHighlighted(item.diffBadge, query)}
                      </span>
                    )}
                  </div>
                </div>

                {idx === activeIndex &&
                  (mode === 'tabs' ? (
                    <div
                      class="item-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn"
                        title="跳转到该标签页 (Enter)"
                        onClick={() => void openItem(item, 'current')}
                      >
                        {item.openTab?.isCurrentTab ? '当前页' : '跳转'}
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn"
                        title="在新标签页打开同地址 (Shift+Enter)"
                        onClick={() => void openItem(item, 'newForeground')}
                      >
                        新开副本
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn danger"
                        title="关闭此标签页 (⌘/Ctrl+Backspace)"
                        onClick={() => void closeOpenTab(item)}
                      >
                        关闭标签
                      </button>
                    </div>
                  ) : (
                    <div
                      class="item-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn"
                        title={p.isPinned ? '取消置顶' : '置顶'}
                        onClick={(e) => void handleTogglePin(e, item)}
                      >
                        {p.isPinned ? '取消置顶' : '置顶'}
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn"
                        title="设置自定义别名"
                        onClick={(e) => handleStartAlias(e, item)}
                      >
                        别名
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn"
                        title="设为多应用工作台域名（豁免同域2条限流）"
                        onClick={(e) => void handleMarkWorkspace(e, item)}
                      >
                        工作台
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn danger"
                        title="屏蔽当前网址"
                        onClick={(e) => void handleBlockUrl(e, item)}
                      >
                        屏蔽
                      </button>
                      {explicitPort && (
                        <button
                          type="button"
                          tabIndex={-1}
                          class="action-btn danger"
                          title={`仅屏蔽 ${p.domain}:${explicitPort}（不影响该域名其他端口）`}
                          onClick={(e) =>
                            void handleBlockDomain(
                              e,
                              `${p.domain}:${explicitPort}`,
                              true,
                            )
                          }
                        >
                          屏域:{explicitPort}
                        </button>
                      )}
                      <button
                        type="button"
                        tabIndex={-1}
                        class="action-btn danger"
                        title={`屏蔽整个域名 ${p.domain}${explicitPort ? '（含所有端口）' : ''}`}
                        onClick={(e) => void handleBlockDomain(e, p.domain)}
                      >
                        {explicitPort ? '屏全域' : '屏域'}
                      </button>
                    </div>
                  ))}

                {isEditing && (
                  <div class="alias-editor" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="text"
                      value={aliasDraft}
                      placeholder="输入短别名（如：订单监控），留空可清除"
                      onInput={(e) =>
                        setAliasDraft((e.target as HTMLInputElement).value)
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void handleSaveAlias(e, p.normalizedUrl);
                        } else if (e.key === 'Escape') {
                          setEditingAliasUrl(null);
                          inputRef.current?.focus();
                        }
                      }}
                      autoFocus
                    />
                    <button
                      type="button"
                      class="action-btn"
                      onClick={(e) => void handleSaveAlias(e, p.normalizedUrl)}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      class="action-btn"
                      onClick={() => {
                        setEditingAliasUrl(null);
                        inputRef.current?.focus();
                      }}
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}

        {mode === 'recommend' &&
          workModeActive &&
          workModeHiddenDomains.length > 0 && (
            <div class="work-hidden-bar">
              <span>工作模式已隐藏非白名单匹配：</span>
              {workModeHiddenDomains.map((d) => (
                <button
                  type="button"
                  key={d}
                  tabIndex={-1}
                  class="action-btn"
                  onClick={() => void handleQuickAddWhitelist(d)}
                >
                  + 加入 {d} 到白名单
                </button>
              ))}
            </div>
          )}
      </div>

      <div class="footer">
        <span>
          {mode === 'tabs'
            ? '⇥ 回推荐 · ↑↓ 选择 · ⏎ 跳转 · ⌘/Ctrl+⌫ 关标签'
            : items[activeIndex]?.openTab
              ? '⇥ 已开标签 · ⏎ 跳转标签 · ⇧⏎ 新开同页 · ⌘/Ctrl+⏎ 后台'
              : '⇥ 已开标签 · ↑↓ 选择 · ⏎ 打开 · ⇧⏎ 新标签'}
        </span>
        <button
          type="button"
          tabIndex={-1}
          class="footer-link"
          onClick={() => void chrome.runtime.openOptionsPage()}
        >
          设置与调试
        </button>
      </div>
    </div>
  );
}

const root = document.getElementById('app');
if (root) {
  render(<PopupApp />, root);
}
