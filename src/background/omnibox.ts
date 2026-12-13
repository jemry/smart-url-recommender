import type { HotIndexCache } from '../engine/index-cache';
import { recommendUrls } from '../engine/recommender';
import type { OpenTabInfo, RecommendItem, UserSettings } from '../shared/types';
import { formatSmartUrlDisplay } from '../shared/url-display';
import { isWithinWorkHours } from '../shared/work-mode';
import { getActiveTabSession } from '../storage/settings';
import type { BehaviorCollector } from './collector';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightMatch(text: string, query: string): string {
  const escapedText = escapeXml(text);
  const q = query.trim();
  if (!q) return escapedText;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return escapedText;
  const before = escapeXml(text.slice(0, idx));
  const hit = escapeXml(text.slice(idx, idx + q.length));
  const after = escapeXml(text.slice(idx + q.length));
  return `${before}<match>${hit}</match>${after}`;
}

export function formatOmniboxDescription(
  item: RecommendItem,
  query: string,
): string {
  const baseTitle =
    item.profile.bookmarkTitle && item.profile.bookmarkTitle !== item.profile.title
      ? `${item.profile.bookmarkTitle} · ${item.profile.title}`
      : item.profile.title || item.profile.domain;
  const displayTitle = item.profile.alias
    ? `${item.profile.alias} (${baseTitle})`
    : baseTitle;

  const titleMarkup = highlightMatch(displayTitle, query);
  const tabTag = item.openTab
    ? item.openTab.isCurrentTab
      ? '[当前标签] '
      : '[已打开] '
    : '';
  const folderPrefix = item.profile.bookmarkPath
    ? `[${highlightMatch(item.profile.bookmarkPath, query)}] `
    : '';
  const urlDisplay = item.diffBadge
    ? `${item.profile.domain}${item.diffBadge}`
    : formatSmartUrlDisplay(
        item.openTab?.url || item.profile.normalizedUrl,
        query,
        64,
      );
  const domainMarkup = highlightMatch(urlDisplay, query);
  const reasonMarkup = escapeXml(item.reason);

  return `<url>${tabTag}${titleMarkup}</url> <dim>· ${folderPrefix}${domainMarkup} · ${reasonMarkup}</dim>`;
}

async function queryOmniboxOpenTabs(): Promise<OpenTabInfo[]> {
  if (!chrome.tabs?.query) return [];
  try {
    const [lastFocusedActive, currentActive, allTabs] = await Promise.all([
      chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.tabs.query({}),
    ]);
    const currentTab = lastFocusedActive[0] ?? currentActive[0];
    const isIncognitoContext = Boolean(currentTab?.incognito);
    const currentTabId = currentTab?.id;

    const result: OpenTabInfo[] = [];
    for (const tab of allTabs) {
      const tabUrl = tab.url || tab.pendingUrl;
      if (tab.id === undefined || tab.windowId === undefined || !tabUrl) continue;
      if (Boolean(tab.incognito) !== isIncognitoContext) continue;
      result.push({
        tabId: tab.id,
        windowId: tab.windowId,
        url: tabUrl,
        title: tab.title ?? '',
        isCurrentTab: tab.id === currentTabId,
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function attachOmniboxListeners(params: {
  cache: HotIndexCache;
  collector: BehaviorCollector;
  getSettings: () => Promise<UserSettings>;
  onSelection?: (info: {
    query: string;
    selectedUrl: string;
    shownUrls: string[];
  }) => Promise<void>;
}): void {
  if (typeof chrome === 'undefined' || !chrome.omnibox) return;

  const { cache, collector, getSettings, onSelection } = params;
  let lastQuery = '';
  let lastSuggestions: RecommendItem[] = [];
  let inputSeq = 0;

  chrome.omnibox.onInputStarted.addListener(() => {
    void getSettings().then((settings) => cache.ensureHydrated(settings));
  });

  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    const seq = ++inputSeq;
    lastQuery = text;
    void (async () => {
      const [settings, session, openTabs] = await Promise.all([
        getSettings(),
        getActiveTabSession(),
        queryOmniboxOpenTabs(),
      ]);
      await cache.ensureHydrated(settings);
      if (seq !== inputSeq) return;

      const now = Date.now();
      const items = recommendUrls(
        cache,
        text,
        {
          now,
          activeUrl: session?.normalizedUrl,
          activeAppKey: session?.appKey,
          activeDomain: session?.domain,
          openTabs,
          limit: 6,
        },
        settings,
      );

      if (seq !== inputSeq) return;
      lastSuggestions = items;
      const workModeActive = isWithinWorkHours(settings.workMode, now);

      if (items.length > 0) {
        chrome.omnibox.setDefaultSuggestion({
          description: formatOmniboxDescription(items[0], text),
        });
      } else if (workModeActive) {
        chrome.omnibox.setDefaultSuggestion({
          description: `<dim>[工作时间白名单模式] 未找到与 "${escapeXml(text)}" 匹配的白名单网站</dim>`,
        });
      } else {
        chrome.omnibox.setDefaultSuggestion({
          description: `<dim>未找到与 "${escapeXml(text)}" 匹配的常用网址，回车将直接尝试访问</dim>`,
        });
      }

      const suggestResults: chrome.omnibox.SuggestResult[] = items
        .slice(1)
        .map((item) => ({
          content: item.profile.rawUrl || item.profile.normalizedUrl,
          description: formatOmniboxDescription(item, text),
        }));

      suggest(suggestResults);
    })();
  });

  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    void (async () => {
      let targetUrl = text.trim();
      let matchedNormalizedUrl: string | undefined;
      let matchedOpenTab: OpenTabInfo | undefined;

      const hit = lastSuggestions.find(
        (s) =>
          s.profile.rawUrl === targetUrl ||
          s.profile.normalizedUrl === targetUrl ||
          s.openTab?.url === targetUrl,
      );

      if (hit) {
        targetUrl =
          hit.openTab?.url || hit.profile.rawUrl || hit.profile.normalizedUrl;
        matchedNormalizedUrl = hit.profile.normalizedUrl;
        matchedOpenTab = hit.openTab;
      } else if (lastSuggestions.length > 0 && !/^https?:\/\//i.test(targetUrl)) {
        // User pressed Enter on default suggestion
        const top = lastSuggestions[0];
        targetUrl =
          top.openTab?.url || top.profile.rawUrl || top.profile.normalizedUrl;
        matchedNormalizedUrl = top.profile.normalizedUrl;
        matchedOpenTab = top.openTab;
      } else if (!/^https?:\/\//i.test(targetUrl)) {
        targetUrl = `https://${targetUrl}`;
      }

      let isIncognito = false;
      if (chrome.tabs?.query) {
        try {
          const [activeTab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          isIncognito = Boolean(activeTab?.incognito);
        } catch {
          isIncognito = false;
        }
      }

      if (matchedNormalizedUrl && !isIncognito) {
        const shownUrls = lastSuggestions.map((s) => s.profile.normalizedUrl);
        if (onSelection) {
          await onSelection({
            query: lastQuery,
            selectedUrl: matchedNormalizedUrl,
            shownUrls,
          });
        }
        await collector.recordSelection({
          query: lastQuery,
          selectedUrl: matchedNormalizedUrl,
          shownTopUrls: shownUrls.slice(0, 3),
        });
      }

      if (disposition === 'currentTab') {
        if (matchedOpenTab) {
          try {
            await chrome.tabs.update(matchedOpenTab.tabId, { active: true });
            await chrome.windows.update(matchedOpenTab.windowId, { focused: true });
            return;
          } catch {
            // Tab closed right before switching -> fall back to navigating current tab
          }
        }
        await chrome.tabs.update({ url: targetUrl });
      } else if (disposition === 'newForegroundTab') {
        await chrome.tabs.create({ url: targetUrl, active: true });
      } else {
        await chrome.tabs.create({ url: targetUrl, active: false });
      }
    })();
  });
}
