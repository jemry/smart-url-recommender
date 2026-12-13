import {
  createEmptyHours,
  DEFAULT_APP_CAP,
  DEFAULT_DOMAIN_CAP,
} from '../shared/constants';
import { computePinyinFields } from '../shared/pinyin';
import { findMatchingSiteRule } from '../shared/site-rules';
import type {
  MatchType,
  OpenTabInfo,
  RecommendContext,
  RecommendItem,
  UrlProfile,
  UserSettings,
} from '../shared/types';
import { normalizeUrl } from '../shared/url-normalizer';
import {
  isProfileAllowedInWorkMode,
  isWithinWorkHours,
} from '../shared/work-mode';
import { applyDiffBadges } from './diff-formatter';
import {
  buildIndexedEntry,
  type HotIndexCache,
  type IndexedEntry,
} from './index-cache';
import { matchPreparedQuery, prepareQuery } from './matcher';
import {
  computeDecayedValue,
  explainCandidate,
  prepareScoringContext,
  scoreCandidateFast,
} from './scorer';

const DEFAULT_LIMIT = 8;
const DEFAULT_OPEN_TABS_LIMIT = 50;
const OPEN_TAB_QUERY_BOOST = 0.16;

// Lightweight bounded cache for transient open-tab title pinyin so fast keystrokes stay < 1ms
const openTabPinyinCache = new Map<string, { pinyinFull: string; pinyinAbbr: string }>();

function getCachedOpenTabPinyin(title: string): {
  pinyinFull: string;
  pinyinAbbr: string;
} {
  const key = title.trim();
  if (!key) return { pinyinFull: '', pinyinAbbr: '' };
  const hit = openTabPinyinCache.get(key);
  if (hit) return hit;
  const computed = computePinyinFields(key);
  if (openTabPinyinCache.size > 300) {
    openTabPinyinCache.clear();
  }
  openTabPinyinCache.set(key, computed);
  return computed;
}

interface ScoredCandidate {
  entry: IndexedEntry;
  score: number;
  matchScore: number;
  matchType: MatchType;
  queryBindingWeight: number;
  domainBoostFreq: number;
  openTab?: OpenTabInfo;
}

function buildOpenTabEntry(
  tab: OpenTabInfo,
  cache: HotIndexCache,
  settings: UserSettings,
  now: number,
  options: { includeInternalUrls?: boolean; ignoreBlockedDomains?: boolean } = {},
): { entry: IndexedEntry; normalizedUrl: string; matchedCachedUrl?: string } | null {
  if (!tab.url) return null;

  let parsed: URL;
  try {
    parsed = new URL(tab.url);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (options.includeInternalUrls) {
    if (
      protocol === 'about:' &&
      parsed.href.toLowerCase() === 'about:blank'
    ) {
      return null;
    }
    if (
      protocol !== 'http:' &&
      protocol !== 'https:' &&
      protocol !== 'file:' &&
      protocol !== 'chrome:' &&
      protocol !== 'chrome-extension:' &&
      protocol !== 'edge:' &&
      protocol !== 'devtools:'
    ) {
      return null;
    }
  } else if (
    protocol !== 'http:' &&
    protocol !== 'https:' &&
    !(protocol === 'file:' && settings.includeFileUrls)
  ) {
    return null;
  }

  const domain =
    parsed.hostname.toLowerCase() ||
    (protocol === 'file:' ? 'local-file' : protocol.replace(/:$/, ''));
  if (
    !options.ignoreBlockedDomains &&
    settings.blockedDomains.some((pat) =>
      findMatchingSiteRule(domain, [{ domainPattern: pat, keepParams: [], dropParams: [] }]),
    )
  ) {
    return null;
  }

  const norm = normalizeUrl(tab.url, {
    siteRules: settings.siteRules,
    domainProfile: cache.getDomainProfile(domain),
    blockedDomains: options.ignoreBlockedDomains ? [] : settings.blockedDomains,
    includeFileUrls: options.includeInternalUrls ? true : settings.includeFileUrls,
  });

  // Fallback for open tabs that still carry post-SSO query params (e.g. code=&state=) or internal chrome:// URLs
  const normalizedUrl =
    norm?.normalizedUrl ??
    `${protocol}//${domain}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  const appKey = norm?.appKey ?? domain;
  const paramTokens = norm?.paramTokens ?? '';

  const liveTitle = (tab.title || '').trim();
  const cached = cache.getEntry(normalizedUrl);

  if (cached) {
    const base = cached.profile;
    // Always surface live Chrome tab title (e.g. "部署详情") while keeping cached title/bookmark metadata searchable
    const effectiveTitle = liveTitle || base.title;
    const titleChanged = Boolean(liveTitle && liveTitle !== base.title);
    if (!titleChanged) {
      return {
        entry: cached,
        normalizedUrl,
        matchedCachedUrl: base.normalizedUrl,
      };
    }

    const livePy = getCachedOpenTabPinyin(
      [base.alias, base.bookmarkPath, base.bookmarkTitle, effectiveTitle, base.title]
        .filter(Boolean)
        .join(' '),
    );
    const mergedProfile: UrlProfile = {
      ...base,
      rawUrl: tab.url,
      title: effectiveTitle,
      // Keep previous page title searchable in paramTokens if live SPA title changed
      paramTokens: [base.paramTokens, base.title.toLowerCase()]
        .filter(Boolean)
        .join(' '),
      pinyinFull: livePy.pinyinFull,
      pinyinAbbr: livePy.pinyinAbbr,
    };
    return {
      entry: buildIndexedEntry(mergedProfile),
      normalizedUrl,
      matchedCachedUrl: base.normalizedUrl,
    };
  }

  const py = getCachedOpenTabPinyin(liveTitle);
  const transientProfile: UrlProfile = {
    normalizedUrl,
    rawUrl: tab.url,
    domain,
    appKey,
    title: liveTitle,
    paramTokens,
    pinyinFull: py.pinyinFull,
    pinyinAbbr: py.pinyinAbbr,
    visitCount: 1,
    decayedFreq: 1,
    lastVisitAt: now,
    firstVisitAt: now,
    weekdayHours: createEmptyHours(),
    weekendHours: createEmptyHours(),
    totalDwellMs: 0,
    avgDwellMs: 0,
    bounceCount: 0,
    isBookmarked: false,
    isPinned: false,
    isBlocked: false,
    selectedCount: 0,
    skipDecay: 0,
  };
  return {
    entry: buildIndexedEntry(transientProfile),
    normalizedUrl,
  };
}

function collectZeroInputCandidates(
  cache: HotIndexCache,
  ctx: RecommendContext,
  settings: UserSettings,
  workModeActive: boolean,
): IndexedEntry[] {
  const rawEntries = cache.getEntries();
  const entries = workModeActive
    ? rawEntries.filter((e) =>
        isProfileAllowedInWorkMode(e.profile, settings.workMode),
      )
    : rawEntries;

  if (entries.length <= 220) {
    return entries as IndexedEntry[];
  }

  const candidateMap = new Map<string, IndexedEntry>();

  // 1. All pinned URLs
  for (const entry of entries) {
    if (entry.profile.isPinned) {
      candidateMap.set(entry.profile.normalizedUrl, entry);
    }
  }

  // 2. Context transitions (fine first, then domain) Top 30
  const addTransFrom = (key?: string) => {
    if (!key) return;
    const edges = cache.getTransitions(key);
    if (edges.length === 0) return;
    const top =
      edges.length > 30
        ? [...edges].sort((a, b) => b.weight - a.weight).slice(0, 30)
        : edges;
    for (const e of top) {
      const entry = cache.getEntry(e.toUrl);
      if (
        entry &&
        (!workModeActive ||
          isProfileAllowedInWorkMode(entry.profile, settings.workMode))
      ) {
        candidateMap.set(e.toUrl, entry);
      }
    }
  };
  addTransFrom(ctx.activeUrl);
  if (ctx.activeAppKey && ctx.activeAppKey !== ctx.activeDomain) {
    addTransFrom(ctx.activeAppKey);
  }
  addTransFrom(ctx.activeDomain);

  // 3. Current hour +/- 1 top 80 (single linear scan tracking threshold)
  const date = new Date(ctx.now);
  const weekend = date.getDay() === 0 || date.getDay() === 6;
  const h = date.getHours();
  const hPrev = (h + 23) % 24;
  const hNext = (h + 1) % 24;

  const topTime: Array<{ entry: IndexedEntry; val: number }> = [];
  const topFreq: Array<{ entry: IndexedEntry; val: number }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const p = entry.profile;

    const arr = weekend ? p.weekendHours : p.weekdayHours;
    const tVal = (arr[h] ?? 0) + 0.6 * ((arr[hPrev] ?? 0) + (arr[hNext] ?? 0));
    if (tVal > 0) {
      if (topTime.length < 80) {
        topTime.push({ entry, val: tVal });
        if (topTime.length === 80) {
          let minIdx = 0;
          for (let j = 1; j < 80; j++) {
            if (topTime[j].val < topTime[minIdx].val) minIdx = j;
          }
          if (minIdx !== 0) {
            const tmp = topTime[0];
            topTime[0] = topTime[minIdx];
            topTime[minIdx] = tmp;
          }
        }
      } else if (tVal > topTime[0].val) {
        topTime[0] = { entry, val: tVal };
        let minIdx = 0;
        for (let j = 1; j < 80; j++) {
          if (topTime[j].val < topTime[minIdx].val) minIdx = j;
        }
        if (minIdx !== 0) {
          const tmp = topTime[0];
          topTime[0] = topTime[minIdx];
          topTime[minIdx] = tmp;
        }
      }
    }

    const fVal = p.decayedFreq;
    if (topFreq.length < 100) {
      topFreq.push({ entry, val: fVal });
      if (topFreq.length === 100) {
        let minIdx = 0;
        for (let j = 1; j < 100; j++) {
          if (topFreq[j].val < topFreq[minIdx].val) minIdx = j;
        }
        if (minIdx !== 0) {
          const tmp = topFreq[0];
          topFreq[0] = topFreq[minIdx];
          topFreq[minIdx] = tmp;
        }
      }
    } else if (fVal > topFreq[0].val) {
      topFreq[0] = { entry, val: fVal };
      let minIdx = 0;
      for (let j = 1; j < 100; j++) {
        if (topFreq[j].val < topFreq[minIdx].val) minIdx = j;
      }
      if (minIdx !== 0) {
        const tmp = topFreq[0];
        topFreq[0] = topFreq[minIdx];
        topFreq[minIdx] = tmp;
      }
    }
  }

  for (const x of topTime) {
    candidateMap.set(x.entry.profile.normalizedUrl, x.entry);
  }
  for (const x of topFreq) {
    candidateMap.set(x.entry.profile.normalizedUrl, x.entry);
  }

  return Array.from(candidateMap.values());
}

function isExplicitDomainQuery(queryLower: string, domainLower: string): boolean {
  if (!queryLower || queryLower.length < 3) return false;
  const noWww = domainLower.startsWith('www.') ? domainLower.slice(4) : domainLower;
  const primaryLabel = noWww.split('.')[0] || noWww;
  return (
    noWww.startsWith(queryLower) ||
    domainLower.startsWith(queryLower) ||
    (primaryLabel.length >= 3 && queryLower.includes(primaryLabel))
  );
}

export function recommendUrls(
  cache: HotIndexCache,
  query: string,
  ctx: RecommendContext,
  settings: UserSettings,
): RecommendItem[] {
  const preparedQuery = prepareQuery(query);
  const queryLower = preparedQuery.rawLower;
  const hasQuery = queryLower.length > 0;
  const limit = ctx.limit ?? DEFAULT_LIMIT;
  const weights = hasQuery ? settings.queryWeights : settings.zeroInputWeights;

  const prepared = prepareScoringContext({
    ctx,
    weights,
    hasQuery,
    maxDecayedFreq: cache.getMaxDecayedFreq(),
    transitionLookup: cache,
  });

  const workModeActive = isWithinWorkHours(settings.workMode, ctx.now);
  const feedbackMap = hasQuery ? cache.getQueryFeedbackMap(queryLower) : undefined;

  // Build per-tab candidates (preserving live tab title & supporting multiple tabs per normalizedUrl)
  const openTabCandidates: Array<{ entry: IndexedEntry; openTab: OpenTabInfo }> = [];
  const openTabCoveredUrls = new Set<string>();

  if (ctx.openTabs && ctx.openTabs.length > 0) {
    for (const tab of ctx.openTabs) {
      const built = buildOpenTabEntry(tab, cache, settings, ctx.now);
      if (!built) continue;
      if (built.matchedCachedUrl) {
        openTabCoveredUrls.add(built.matchedCachedUrl);
      }
      openTabCandidates.push({ entry: built.entry, openTab: tab });
    }
  }

  const baseCandidates = hasQuery
    ? cache.getEntries()
    : collectZeroInputCandidates(cache, ctx, settings, workModeActive);

  const scored: ScoredCandidate[] = [];

  const evaluateCandidate = (entry: IndexedEntry, openTab?: OpenTabInfo) => {
    if (
      workModeActive &&
      !isProfileAllowedInWorkMode(entry.profile, settings.workMode)
    ) {
      return;
    }

    // In zero-input mode, skip suggesting ephemeral current tab you're already looking at
    if (!hasQuery && openTab?.isCurrentTab && !cache.getEntry(entry.profile.normalizedUrl)) {
      return;
    }

    const fb = feedbackMap?.get(entry.profile.normalizedUrl);
    const queryBindingWeight = fb
      ? computeDecayedValue(fb.selectWeight, Math.max(0, ctx.now - fb.lastSelectedAt))
      : 0;

    let matchScore = 0;
    let matchType: MatchType = 'none';

    if (hasQuery) {
      const m = matchPreparedQuery(entry, preparedQuery, queryBindingWeight > 0.25);
      if (!m.matched) return;
      matchScore = m.score;
      matchType = m.matchType;
    }

    // Main-site entry boost from domain_profiles when many subpages share a domain
    let domainBoostFreq = 0;
    if (entry.isDomainRoot) {
      const dp = cache.getDomainProfile(entry.domainLower);
      if (dp && dp.decayedFreq > entry.profile.decayedFreq) {
        const decayedDom = computeDecayedValue(
          dp.decayedFreq,
          Math.max(0, ctx.now - dp.lastVisitAt),
        );
        domainBoostFreq = 0.25 * Math.sqrt(Math.max(0, decayedDom));
      }
    }

    // Open tabs receive a priority boost during search so switching to an already-open tab is effortless
    const openTabBoost =
      hasQuery && openTab
        ? openTab.isCurrentTab
          ? OPEN_TAB_QUERY_BOOST * 0.4
          : OPEN_TAB_QUERY_BOOST
        : 0;

    const score =
      scoreCandidateFast(
        prepared,
        entry.profile,
        matchScore,
        queryBindingWeight,
        domainBoostFreq,
      ) + openTabBoost;

    scored.push({
      entry,
      score,
      matchScore,
      matchType,
      queryBindingWeight,
      domainBoostFreq,
      openTab,
    });
  };

  // 1. Evaluate every open tab with its live title & URL
  for (let i = 0; i < openTabCandidates.length; i++) {
    evaluateCandidate(openTabCandidates[i].entry, openTabCandidates[i].openTab);
  }

  // 2. Evaluate remaining cached profiles not already represented by an open tab
  for (let i = 0; i < baseCandidates.length; i++) {
    const entry = baseCandidates[i];
    if (openTabCoveredUrls.has(entry.profile.normalizedUrl)) continue;
    evaluateCandidate(entry);
  }

  // Sort: Pinned items first, then matched open tabs (when searching), then remaining by score descending
  scored.sort((a, b) => {
    if (a.entry.profile.isPinned !== b.entry.profile.isPinned) {
      return a.entry.profile.isPinned ? -1 : 1;
    }
    if (hasQuery) {
      const aOpen = Boolean(a.openTab);
      const bOpen = Boolean(b.openTab);
      if (aOpen !== bOpen) {
        // Keep a strongly matched open tab ahead of closed history pages so old deploy/detail pages never push it off Top 8
        const aStrong = a.matchScore >= 0.65;
        const bStrong = b.matchScore >= 0.65;
        if (aOpen && aStrong) return -1;
        if (bOpen && bStrong) return 1;
      }
    }
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.profile.lastVisitAt - a.entry.profile.lastVisitAt;
  });

  // Diversity capping: domain-level by default, appKey-level for workspace domains
  const domainCounts = new Map<string, number>();
  const appKeyCounts = new Map<string, number>();
  const results: RecommendItem[] = [];

  for (const item of scored) {
    if (results.length >= limit) break;
    const p = item.entry.profile;

    // Do not let domain capping hide pinned items or matching open tabs
    if (!p.isPinned && !(hasQuery && item.openTab)) {
      const rule = findMatchingSiteRule(p.domain, settings.siteRules);
      const explicitDomain =
        hasQuery && isExplicitDomainQuery(queryLower, item.entry.domainLower);
      const isWorkspace =
        Boolean(rule?.exemptDomainCap) || cache.getDomainAppKeyCount(p.domain) >= 2;

      if (!explicitDomain) {
        if (isWorkspace) {
          const appCount = appKeyCounts.get(p.appKey) ?? 0;
          if (appCount >= DEFAULT_APP_CAP) continue;
          appKeyCounts.set(p.appKey, appCount + 1);
        } else {
          const domCount = domainCounts.get(item.entry.domainLower) ?? 0;
          if (domCount >= DEFAULT_DOMAIN_CAP) continue;
          domainCounts.set(item.entry.domainLower, domCount + 1);
        }
      }
    }

    // Compute explanation & breakdown only for the final selected top-K items
    const explained = explainCandidate(
      prepared,
      p,
      item.matchScore,
      item.matchType,
      item.queryBindingWeight,
      item.domainBoostFreq,
    );

    results.push({
      profile: p,
      score: item.score,
      reason: item.openTab
        ? item.openTab.isCurrentTab
          ? '当前标签页'
          : '已打开标签'
        : explained.reason,
      openTab: item.openTab,
      matchType: item.matchType,
      breakdown: ctx.includeDebug ? explained.breakdown : undefined,
    });
  }

  return applyDiffBadges(results);
}

function compareOpenTabsMru(a: OpenTabInfo, b: OpenTabInfo): number {
  const aCurr = Boolean(a.isCurrentTab);
  const bCurr = Boolean(b.isCurrentTab);
  if (aCurr !== bCurr) return aCurr ? 1 : -1;

  const aAcc = a.lastAccessed ?? 0;
  const bAcc = b.lastAccessed ?? 0;
  if (bAcc !== aAcc) return bAcc - aAcc;

  const aWin = a.isCurrentWindow !== false;
  const bWin = b.isCurrentWindow !== false;
  if (aWin !== bWin) return aWin ? -1 : 1;

  const aIdx = a.index ?? a.tabId;
  const bIdx = b.index ?? b.tabId;
  return aIdx - bIdx;
}

export function countSwitchableOpenTabs(
  cache: HotIndexCache,
  openTabs: OpenTabInfo[] | undefined,
  settings: UserSettings,
  now: number,
): number {
  if (!openTabs || openTabs.length === 0) return 0;
  let count = 0;
  for (const tab of openTabs) {
    if (
      buildOpenTabEntry(tab, cache, settings, now, {
        includeInternalUrls: true,
        ignoreBlockedDomains: true,
      })
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Dedicated open-tab switcher mode ("tabs" view):
 * - Zero-input: MRU ordering (most recently accessed non-current tab first, current tab last)
 * - With query: strict open-tab-only filtering supporting live titles, URLs, aliases, bookmark metadata & Chinese pinyin
 * - Never mutates or interferes with recommendation weights/feedback, and never hides already-open tabs behind Work Mode or domain caps.
 */
export function recommendOpenTabs(
  cache: HotIndexCache,
  query: string,
  ctx: RecommendContext,
  settings: UserSettings,
): RecommendItem[] {
  const openTabs = ctx.openTabs;
  if (!openTabs || openTabs.length === 0) return [];

  const preparedQuery = prepareQuery(query);
  const hasQuery = preparedQuery.rawLower.length > 0;
  const limit = ctx.limit ?? DEFAULT_OPEN_TABS_LIMIT;

  const matched: Array<{
    entry: IndexedEntry;
    openTab: OpenTabInfo;
    matchScore: number;
    matchType: MatchType;
  }> = [];

  for (const tab of openTabs) {
    const built = buildOpenTabEntry(tab, cache, settings, ctx.now, {
      includeInternalUrls: true,
      ignoreBlockedDomains: true,
    });
    if (!built) continue;

    if (hasQuery) {
      const m = matchPreparedQuery(built.entry, preparedQuery, false);
      if (!m.matched) continue;
      matched.push({
        entry: built.entry,
        openTab: tab,
        matchScore: m.score,
        matchType: m.matchType,
      });
    } else {
      matched.push({
        entry: built.entry,
        openTab: tab,
        matchScore: 0,
        matchType: 'none',
      });
    }
  }

  matched.sort((a, b) => {
    if (hasQuery && Math.abs(b.matchScore - a.matchScore) > 0.02) {
      return b.matchScore - a.matchScore;
    }
    return compareOpenTabsMru(a.openTab, b.openTab);
  });

  const sliced = matched.slice(0, limit);
  const results: RecommendItem[] = sliced.map((item, idx) => {
    const t = item.openTab;
    let reason: string;
    if (t.isCurrentTab) {
      reason = '当前标签页';
    } else if (!hasQuery && idx === 0) {
      reason = t.isCurrentWindow === false ? '上次访问 · 他窗' : '上次访问';
    } else if (t.audible) {
      reason = '播放中';
    } else if (t.isCurrentWindow === false) {
      reason = '其他窗口';
    } else if (t.pinned) {
      reason = '固定标签';
    } else {
      reason = '已打开';
    }

    return {
      profile: item.entry.profile,
      score: hasQuery ? item.matchScore : Math.max(0.01, 1 - idx * 0.01),
      reason,
      openTab: t,
      matchType: item.matchType,
    };
  });

  return applyDiffBadges(results);
}
