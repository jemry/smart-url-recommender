import { HotIndexCache } from '../engine/index-cache';
import { matchPreparedQuery, prepareQuery } from '../engine/matcher';
import {
  countSwitchableOpenTabs,
  recommendOpenTabs,
  recommendUrls,
} from '../engine/recommender';
import {
  computeDecayedValue,
  explainCandidate,
  prepareScoringContext,
} from '../engine/scorer';
import {
  adaptWeightsPairwise,
  appendLearningSnapshot,
} from '../engine/weight-learner';
import {
  AUTO_SYNC_INTERVAL_MS,
  DEFAULT_QUERY_WEIGHTS,
  DEFAULT_ZERO_INPUT_WEIGHTS,
} from '../shared/constants';
import { computePinyinFields } from '../shared/pinyin';
import {
  classifyParamHeuristically,
  findMatchingSiteRule,
  normalizeDomainPatternInput,
} from '../shared/site-rules';
import type {
  OpenTabInfo,
  RecommendContext,
  RuntimeRequest,
  SiteRule,
  UrlProfile,
  UserSettings,
} from '../shared/types';
import { normalizeUrl } from '../shared/url-normalizer';
import {
  autoMaintainWorkWhitelist,
  isWithinWorkHours,
  suggestWorkWhitelistFromHistory,
} from '../shared/work-mode';
import {
  bulkPutUrlProfiles,
  deleteUrlProfiles,
  exportAllData,
  getAllDomainProfiles,
  getAllQueryFeedback,
  getAllTransitions,
  getAllUrlProfiles,
  getUrlProfile,
  importAllData,
  putUrlProfile,
  runRetentionCleanup,
  validateExportPayload,
} from '../storage/db';
import {
  getActiveTabSession,
  getSettings,
  saveSettings,
} from '../storage/settings';
import {
  reimportDomainsFromChrome,
  runBootstrap,
  syncBookmarksFromChrome,
  syncHistoryIncrementalFromChrome,
} from './bootstrap';
import { BehaviorCollector } from './collector';
import { attachOmniboxListeners } from './omnibox';

const cache = new HotIndexCache();
let cachedSettings: UserSettings | null = null;
let bootstrapInFlight: Promise<unknown> | null = null;

export function resetBackgroundStateForTest(): void {
  cache.clear();
  cachedSettings = null;
  bootstrapInFlight = null;
  collector.clearTabAccessHistory();
}

function mergeTwoProfiles(base: UrlProfile, incoming: UrlProfile): UrlProfile {
  const newer = incoming.lastVisitAt >= base.lastVisitAt ? incoming : base;
  const weekdayHours = base.weekdayHours.map(
    (v, i) => v + (incoming.weekdayHours[i] ?? 0),
  );
  const weekendHours = base.weekendHours.map(
    (v, i) => v + (incoming.weekendHours[i] ?? 0),
  );
  const totalVisits = base.visitCount + incoming.visitCount;
  const totalDwellMs = base.totalDwellMs + incoming.totalDwellMs;
  const avgDwellMs =
    totalVisits > 0
      ? Math.round(
          (base.avgDwellMs * Math.max(1, base.visitCount) +
            incoming.avgDwellMs * Math.max(1, incoming.visitCount)) /
            totalVisits,
        )
      : Math.max(base.avgDwellMs, incoming.avgDwellMs);

  const alias = base.alias || incoming.alias;
  const title = newer.title || base.title || incoming.title;
  const bookmarkPath = base.bookmarkPath || incoming.bookmarkPath;
  const bookmarkTitle = base.bookmarkTitle || incoming.bookmarkTitle;
  const py = computePinyinFields(title, alias, bookmarkPath, bookmarkTitle);

  return {
    ...newer,
    normalizedUrl: base.normalizedUrl,
    appKey: base.appKey,
    paramTokens: base.paramTokens,
    title,
    alias,
    bookmarkPath,
    bookmarkTitle,
    pinyinFull: py.pinyinFull,
    pinyinAbbr: py.pinyinAbbr,
    visitCount: totalVisits,
    decayedFreq: base.decayedFreq + incoming.decayedFreq,
    lastVisitAt: Math.max(base.lastVisitAt, incoming.lastVisitAt),
    firstVisitAt: Math.min(base.firstVisitAt, incoming.firstVisitAt),
    weekdayHours,
    weekendHours,
    totalDwellMs,
    avgDwellMs,
    bounceCount: base.bounceCount + incoming.bounceCount,
    isBookmarked: base.isBookmarked || incoming.isBookmarked,
    isPinned: base.isPinned || incoming.isPinned,
    isBlocked: base.isBlocked && incoming.isBlocked,
    selectedCount: base.selectedCount + incoming.selectedCount,
    skipDecay: Math.min(base.skipDecay, incoming.skipDecay),
  };
}

/**
 * Re-normalizes and merges existing IndexedDB profiles whenever siteRules change,
 * so newly configured keepParams/dropParams/appKeyParams take effect immediately.
 */
export async function reapplySiteRules(settings: UserSettings): Promise<{
  updated: number;
  merged: number;
}> {
  const [profiles, domains] = await Promise.all([
    getAllUrlProfiles(),
    getAllDomainProfiles(),
  ]);
  const domainMap = new Map(domains.map((d) => [d.domain, d]));

  const nextMap = new Map<string, UrlProfile>();
  const obsoleteKeys: string[] = [];
  let updated = 0;
  let merged = 0;

  for (const p of profiles) {
    const norm = normalizeUrl(p.rawUrl || p.normalizedUrl, {
      siteRules: settings.siteRules,
      domainProfile: domainMap.get(p.domain),
      includeFileUrls: settings.includeFileUrls,
    });

    if (!norm) {
      // Keep original unless explicitly removed
      nextMap.set(p.normalizedUrl, p);
      continue;
    }

    const changed =
      norm.normalizedUrl !== p.normalizedUrl ||
      norm.appKey !== p.appKey ||
      norm.paramTokens !== p.paramTokens;

    if (norm.normalizedUrl !== p.normalizedUrl) {
      obsoleteKeys.push(p.normalizedUrl);
    }

    const candidate: UrlProfile = changed
      ? {
          ...p,
          normalizedUrl: norm.normalizedUrl,
          appKey: norm.appKey,
          paramTokens: norm.paramTokens,
        }
      : p;

    const existing = nextMap.get(candidate.normalizedUrl);
    if (existing) {
      nextMap.set(candidate.normalizedUrl, mergeTwoProfiles(existing, candidate));
      merged += 1;
      updated += 1;
    } else {
      nextMap.set(candidate.normalizedUrl, candidate);
      if (changed) updated += 1;
    }
  }

  if (updated > 0 || obsoleteKeys.length > 0) {
    if (obsoleteKeys.length > 0) {
      await deleteUrlProfiles(obsoleteKeys);
    }
    await bulkPutUrlProfiles(Array.from(nextMap.values()));
  }

  return { updated, merged };
}

async function loadSettings(): Promise<UserSettings> {
  if (!cachedSettings) {
    cachedSettings = await getSettings();
  }
  return cachedSettings;
}

function diffChangedSiteRulePatterns(
  prevRules: SiteRule[],
  nextRules: SiteRule[],
): string[] {
  const prevByPattern = new Map(
    prevRules.map((r) => [r.domainPattern.trim().toLowerCase(), JSON.stringify(r)]),
  );
  const changed = new Set<string>();
  for (const r of nextRules) {
    const key = r.domainPattern.trim().toLowerCase();
    if (!key) continue;
    if (prevByPattern.get(key) !== JSON.stringify(r)) {
      changed.add(key);
    }
  }
  return Array.from(changed);
}

async function updateSettings(next: UserSettings): Promise<UserSettings> {
  const prevSettings = cachedSettings ?? (await getSettings());
  const prevRulesJson = JSON.stringify(prevSettings.siteRules);
  const nextRulesJson = JSON.stringify(next.siteRules);

  cachedSettings = next;
  await saveSettings(next);

  if (prevRulesJson !== nextRulesJson) {
    await reapplySiteRules(next);
    const changedPatterns = diffChangedSiteRulePatterns(
      prevSettings.siteRules,
      next.siteRules,
    );
    if (changedPatterns.length > 0) {
      await reimportDomainsFromChrome(cache, next, changedPatterns);
    }
  }

  await cache.hydrateFromDb(next);
  if (typeof chrome !== 'undefined' && chrome.idle?.setDetectionInterval) {
    chrome.idle.setDetectionInterval(Math.max(15, next.idleTimeoutSec));
  }
  return next;
}

async function syncWorkWhitelistIfNeeded(
  settings: UserSettings,
  force = false,
): Promise<{ addedDomains: string[]; settings: UserSettings }> {
  if (!force && !settings.workMode.autoMaintainWhitelist) {
    return { addedDomains: [], settings };
  }
  const allProfiles = await getAllUrlProfiles();
  const { nextWorkMode, addedDomains } = autoMaintainWorkWhitelist(
    allProfiles,
    settings.workMode,
    settings.blockedDomains,
  );
  if (addedDomains.length === 0) {
    return { addedDomains: [], settings };
  }
  const updated: UserSettings = {
    ...settings,
    workMode: nextWorkMode,
  };
  cachedSettings = updated;
  await saveSettings(updated);
  return { addedDomains, settings: updated };
}

async function runAutoSync(options: { force?: boolean; now?: number } = {}): Promise<void> {
  const now = options.now ?? Date.now();
  const settings = await loadSettings();
  await cache.ensureHydrated(settings);

  const lastSync = Math.max(
    settings.lastHistorySyncAt ?? 0,
    settings.lastBookmarkSyncAt ?? 0,
  );
  if (!options.force && lastSync > 0 && now - lastSync < AUTO_SYNC_INTERVAL_MS) {
    return;
  }

  await syncHistoryIncrementalFromChrome(cache, settings, { now });
  const afterHistory = await getSettings();
  cachedSettings = afterHistory;

  await syncBookmarksFromChrome(cache, afterHistory, now);
  const afterBookmarks = await getSettings();
  cachedSettings = afterBookmarks;

  await syncWorkWhitelistIfNeeded(afterBookmarks);
}

async function isCurrentWindowIncognito(
  senderIncognito?: boolean,
): Promise<boolean> {
  if (senderIncognito) return true;
  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    try {
      let [activeTab] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      if (!activeTab) {
        [activeTab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
      }
      return Boolean(activeTab?.incognito);
    } catch {
      return false;
    }
  }
  return false;
}

async function queryOpenTabs(
  senderIncognito?: boolean,
): Promise<OpenTabInfo[]> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
    return [];
  }
  try {
    const [lastFocusedActive, currentActive, allTabs] = await Promise.all([
      chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.tabs.query({}),
    ]);
    const currentTab = lastFocusedActive[0] ?? currentActive[0];
    const isIncognitoContext = Boolean(senderIncognito ?? currentTab?.incognito);
    const currentTabId = currentTab?.id;
    const currentWindowId = currentTab?.windowId;

    const result: OpenTabInfo[] = [];
    for (const tab of allTabs) {
      const tabUrl = tab.url || tab.pendingUrl;
      if (tab.id === undefined || tab.windowId === undefined || !tabUrl) continue;
      // Strict incognito boundary: normal windows never see incognito tabs
      if (Boolean(tab.incognito) !== isIncognitoContext) continue;
      const tabWithAccess = tab as chrome.tabs.Tab & { lastAccessed?: number };
      const lastAccessed =
        typeof tabWithAccess.lastAccessed === 'number'
          ? tabWithAccess.lastAccessed
          : collector.getTabLastAccessed(tab.id);
      result.push({
        tabId: tab.id,
        windowId: tab.windowId,
        url: tabUrl,
        title: tab.title ?? '',
        isCurrentTab: tab.id === currentTabId,
        isCurrentWindow:
          currentWindowId !== undefined ? tab.windowId === currentWindowId : true,
        lastAccessed,
        index: tab.index,
        pinned: Boolean(tab.pinned),
        audible: Boolean(tab.audible),
      });
    }
    return result;
  } catch {
    return [];
  }
}

const collector = new BehaviorCollector(cache, loadSettings);

async function maybeAdaptWeightsOnSelection(params: {
  query: string;
  selectedUrl: string;
  shownUrls: string[];
  ctx: RecommendContext;
  settings: UserSettings;
}): Promise<boolean> {
  const { query, selectedUrl, shownUrls, ctx, settings } = params;
  if (!settings.autoAdaptWeights) return false;

  const selectedIdx = shownUrls.indexOf(selectedUrl);
  if (selectedIdx <= 0) return false;

  const selectedEntry = cache.getEntry(selectedUrl);
  if (!selectedEntry || selectedEntry.profile.isPinned) return false;

  const skippedUrls = shownUrls.slice(0, Math.min(selectedIdx, 3));
  const preparedQuery = prepareQuery(query);
  const queryLower = preparedQuery.rawLower;
  const hasQuery = queryLower.length > 0;
  const mode: 'query' | 'zero' = hasQuery ? 'query' : 'zero';
  const currentWeights = hasQuery
    ? settings.queryWeights
    : settings.zeroInputWeights;

  const prepared = prepareScoringContext({
    ctx,
    weights: currentWeights,
    hasQuery,
    maxDecayedFreq: cache.getMaxDecayedFreq(),
    transitionLookup: cache,
  });
  const feedbackMap = hasQuery ? cache.getQueryFeedbackMap(queryLower) : undefined;

  const explainUrl = (url: string) => {
    const entry = cache.getEntry(url);
    if (!entry) return null;
    const fb = feedbackMap?.get(url);
    const queryBindingWeight = fb
      ? computeDecayedValue(fb.selectWeight, Math.max(0, ctx.now - fb.lastSelectedAt))
      : 0;
    const m = hasQuery
      ? matchPreparedQuery(entry, preparedQuery, queryBindingWeight > 0.25)
      : { matched: true, score: 0, matchType: 'none' as const };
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
    return explainCandidate(
      prepared,
      entry.profile,
      m.score,
      m.matchType,
      queryBindingWeight,
      domainBoostFreq,
    ).breakdown;
  };

  const clickedBreakdown = explainUrl(selectedUrl);
  if (!clickedBreakdown) return false;

  const skippedBreakdowns = skippedUrls
    .map((u) => {
      const entry = cache.getEntry(u);
      // Do not treat pinned entries above clicked item as weight ranking errors
      if (!entry || entry.profile.isPinned) return null;
      return explainUrl(u);
    })
    .filter((b): b is NonNullable<typeof b> => b !== null);

  if (skippedBreakdowns.length === 0) return false;

  const stepCount = hasQuery
    ? settings.weightLearning.querySteps
    : settings.weightLearning.zeroInputSteps;

  const res = adaptWeightsPairwise({
    currentWeights,
    mode,
    clicked: clickedBreakdown,
    skippedAbove: skippedBreakdowns,
    stepCount,
  });
  if (!res.updated) return false;

  const nextSettings: UserSettings = {
    ...settings,
    queryWeights: hasQuery ? res.nextWeights : settings.queryWeights,
    zeroInputWeights: hasQuery ? settings.zeroInputWeights : res.nextWeights,
    weightLearning: appendLearningSnapshot(
      settings.weightLearning,
      mode,
      res.nextWeights,
      ctx.now,
    ),
  };

  cachedSettings = nextSettings;
  await saveSettings(nextSettings);
  return true;
}

async function resolveActiveContext(
  overrideNow?: number,
  overrideActiveUrl?: string,
): Promise<RecommendContext> {
  const now = overrideNow ?? Date.now();
  const settings = await loadSettings();

  if (overrideActiveUrl) {
    const norm = normalizeUrl(overrideActiveUrl, {
      siteRules: settings.siteRules,
      includeFileUrls: settings.includeFileUrls,
    });
    return {
      now,
      activeUrl: norm?.normalizedUrl,
      activeAppKey: norm?.appKey,
      activeDomain: norm?.domain,
    };
  }

  const session = await getActiveTabSession();
  if (session) {
    return {
      now,
      activeUrl: session.normalizedUrl,
      activeAppKey: session.appKey,
      activeDomain: session.domain,
    };
  }

  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    try {
      const [activeTab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (activeTab?.url && !activeTab.incognito) {
        const norm = normalizeUrl(activeTab.url, {
          siteRules: settings.siteRules,
          includeFileUrls: settings.includeFileUrls,
        });
        if (norm) {
          return {
            now,
            activeUrl: norm.normalizedUrl,
            activeAppKey: norm.appKey,
            activeDomain: norm.domain,
          };
        }
      }
    } catch {
      // Fallback to empty context
    }
  }

  return { now };
}

export async function handleRuntimeRequest(
  request: RuntimeRequest,
  meta: { incognito?: boolean } = {},
): Promise<unknown> {
  if (bootstrapInFlight) {
    await bootstrapInFlight;
  }
  const settings = await loadSettings();
  await cache.ensureHydrated(settings);

  switch (request.type) {
    case 'RECOMMEND': {
      const mode = request.mode ?? 'recommend';
      const ctx = await resolveActiveContext(
        request.overrideNow,
        request.overrideActiveUrl,
      );
      ctx.includeDebug = request.includeDebug;
      ctx.openTabs = await queryOpenTabs(meta.incognito);
      const openTabCount = countSwitchableOpenTabs(
        cache,
        ctx.openTabs,
        settings,
        ctx.now,
      );
      const workModeActive = isWithinWorkHours(settings.workMode, ctx.now);

      if (mode === 'tabs') {
        ctx.limit = request.limit ?? 50;
        const items = recommendOpenTabs(cache, request.query, ctx, settings);
        return {
          items,
          context: ctx,
          mode,
          openTabCount,
          workModeActive,
          workModeHiddenDomains: [],
        };
      }

      ctx.limit = request.limit ?? 8;
      const items = recommendUrls(cache, request.query, ctx, settings);

      // When Work Mode hides matching search hits (especially open tabs not yet whitelisted), always surface their domains
      let workModeHiddenDomains: string[] = [];
      if (workModeActive && request.query.trim()) {
        const unrestricted = recommendUrls(
          cache,
          request.query,
          { ...ctx, limit: 12 },
          {
            ...settings,
            workMode: { ...settings.workMode, enabled: false },
          },
        );
        const visibleKeys = new Set(
          items.map((x) =>
            x.openTab ? `tab:${x.openTab.tabId}` : x.profile.normalizedUrl,
          ),
        );
        const hiddenSet = new Set<string>();
        // Prioritize hidden open tabs first, then other hidden matches
        for (const u of unrestricted) {
          const k = u.openTab
            ? `tab:${u.openTab.tabId}`
            : u.profile.normalizedUrl;
          if (!visibleKeys.has(k) && u.openTab && u.profile.domain) {
            hiddenSet.add(u.profile.domain);
            if (hiddenSet.size >= 3) break;
          }
        }
        if (hiddenSet.size < 3 && items.length < 3) {
          for (const u of unrestricted) {
            const k = u.openTab
              ? `tab:${u.openTab.tabId}`
              : u.profile.normalizedUrl;
            if (!visibleKeys.has(k) && u.profile.domain) {
              hiddenSet.add(u.profile.domain);
              if (hiddenSet.size >= 3) break;
            }
          }
        }
        workModeHiddenDomains = Array.from(hiddenSet);
      }

      return {
        items,
        context: ctx,
        mode,
        openTabCount,
        workModeActive,
        workModeHiddenDomains,
      };
    }

    case 'RECORD_SELECTION': {
      // Never record selection, query feedback, or weight adaptation from incognito windows
      if (await isCurrentWindowIncognito(meta.incognito)) {
        return { ok: true, adapted: false, skippedIncognito: true };
      }
      const ctx = await resolveActiveContext();
      const adapted = await maybeAdaptWeightsOnSelection({
        query: request.query,
        selectedUrl: request.selectedUrl,
        shownUrls: request.shownTopUrls,
        ctx,
        settings,
      });
      await collector.recordSelection({
        query: request.query,
        selectedUrl: request.selectedUrl,
        shownTopUrls: request.shownTopUrls,
        now: ctx.now,
      });
      return { ok: true, adapted };
    }

    case 'TOGGLE_PIN': {
      const profile = await getUrlProfile(request.normalizedUrl);
      if (!profile) return { ok: false, error: 'Profile not found' };
      profile.isPinned = !profile.isPinned;
      await putUrlProfile(profile);
      cache.upsertProfile(profile, settings.blockedDomains);
      return { ok: true, isPinned: profile.isPinned };
    }

    case 'SET_ALIAS': {
      const profile = await getUrlProfile(request.normalizedUrl);
      if (!profile) return { ok: false, error: 'Profile not found' };
      const cleanAlias = request.alias.trim();
      profile.alias = cleanAlias || undefined;
      const py = computePinyinFields(
        profile.title,
        profile.alias,
        profile.bookmarkPath,
        profile.bookmarkTitle,
      );
      profile.pinyinFull = py.pinyinFull;
      profile.pinyinAbbr = py.pinyinAbbr;
      await putUrlProfile(profile);
      cache.upsertProfile(profile, settings.blockedDomains);
      return { ok: true, alias: profile.alias };
    }

    case 'BLOCK_URL': {
      const profile = await getUrlProfile(request.normalizedUrl);
      if (!profile) return { ok: false, error: 'Profile not found' };
      profile.isBlocked = true;
      profile.isPinned = false;
      await putUrlProfile(profile);
      cache.removeProfile(profile.normalizedUrl);
      return { ok: true };
    }

    case 'UNBLOCK_URL': {
      const profile = await getUrlProfile(request.normalizedUrl);
      if (!profile) return { ok: false, error: 'Profile not found' };
      profile.isBlocked = false;
      await putUrlProfile(profile);
      cache.upsertProfile(profile, settings.blockedDomains);
      return { ok: true };
    }

    case 'BLOCK_DOMAIN': {
      const domain = normalizeDomainPatternInput(request.domain);
      if (!domain) return { ok: false };
      if (!settings.blockedDomains.includes(domain)) {
        const next: UserSettings = {
          ...settings,
          blockedDomains: [...settings.blockedDomains, domain],
        };
        await updateSettings(next);
      }
      return { ok: true };
    }

    case 'ADD_WORK_WHITELIST_DOMAIN': {
      const domain = request.domain.trim().toLowerCase();
      if (!domain) return { ok: false };
      const nextWhitelist = settings.workMode.whitelistDomains.includes(domain)
        ? settings.workMode.whitelistDomains
        : [...settings.workMode.whitelistDomains, domain];
      const nextDismissed = settings.workMode.dismissedWhitelistDomains.filter(
        (d) => d !== domain,
      );
      const next: UserSettings = {
        ...settings,
        workMode: {
          ...settings.workMode,
          whitelistDomains: nextWhitelist,
          dismissedWhitelistDomains: nextDismissed,
        },
      };
      await updateSettings(next);
      return { ok: true, settings: next };
    }

    case 'DISMISS_WORK_WHITELIST_DOMAIN': {
      const domain = request.domain.trim().toLowerCase();
      if (!domain) return { ok: false };
      const nextDismissed = settings.workMode.dismissedWhitelistDomains.includes(
        domain,
      )
        ? settings.workMode.dismissedWhitelistDomains
        : [...settings.workMode.dismissedWhitelistDomains, domain];
      const next: UserSettings = {
        ...settings,
        workMode: {
          ...settings.workMode,
          whitelistDomains: settings.workMode.whitelistDomains.filter(
            (d) => d !== domain,
          ),
          autoAddedWhitelistDomains:
            settings.workMode.autoAddedWhitelistDomains.filter(
              (d) => d !== domain,
            ),
          dismissedWhitelistDomains: nextDismissed,
        },
      };
      await updateSettings(next);
      return { ok: true, settings: next };
    }

    case 'GET_WORK_WHITELIST_SUGGESTIONS': {
      const allProfiles = await getAllUrlProfiles();
      const suggestions = suggestWorkWhitelistFromHistory(
        allProfiles,
        settings.workMode,
        { blockedDomains: settings.blockedDomains, limit: 20 },
      );
      return { suggestions };
    }

    case 'SYNC_WORK_WHITELIST_FROM_HISTORY': {
      const result = await syncWorkWhitelistIfNeeded(settings, true);
      return {
        ok: true,
        addedDomains: result.addedDomains,
        settings: result.settings,
      };
    }

    case 'MARK_WORKSPACE_DOMAIN': {
      const domain = request.domain.trim().toLowerCase();
      if (!domain) return { ok: false };
      const existing = findMatchingSiteRule(domain, settings.siteRules);
      let nextRules: SiteRule[];
      if (existing && existing.domainPattern.toLowerCase() === domain) {
        nextRules = settings.siteRules.map((r) =>
          r.domainPattern.toLowerCase() === domain
            ? { ...r, exemptDomainCap: true }
            : r,
        );
      } else {
        // Infer initial keepParams from sampleUrl if provided
        const inferredKeep: string[] = [];
        if (request.sampleUrl) {
          try {
            const u = new URL(request.sampleUrl);
            for (const k of u.searchParams.keys()) {
              if (!inferredKeep.includes(k)) inferredKeep.push(k);
            }
          } catch {
            // ignore
          }
        }
        const newRule: SiteRule = {
          domainPattern: domain,
          keepParams: inferredKeep.slice(0, 5),
          dropParams: ['page', 'pageSize', 'sort', 'timeRange', 't'],
          appKeyParams: inferredKeep.slice(0, 2),
          exemptDomainCap: true,
        };
        nextRules = [...settings.siteRules, newRule];
      }
      await updateSettings({ ...settings, siteRules: nextRules });
      return { ok: true };
    }

    case 'GET_SETTINGS': {
      return { settings };
    }

    case 'SAVE_SETTINGS': {
      const saved = await updateSettings(request.settings);
      return { ok: true, settings: saved };
    }

    case 'GET_OVERVIEW_STATS': {
      const [urls, domains, transitions, feedback] = await Promise.all([
        getAllUrlProfiles(),
        getAllDomainProfiles(),
        getAllTransitions(),
        getAllQueryFeedback(),
      ]);
      const pinnedCount = urls.filter((u) => u.isPinned).length;
      const blockedCount = urls.filter((u) => u.isBlocked).length;
      const aliasedCount = urls.filter((u) => Boolean(u.alias)).length;
      return {
        totalProfiles: urls.length,
        hotIndexSize: cache.getEntries().length,
        domainCount: domains.length,
        transitionCount: transitions.length,
        queryFeedbackCount: feedback.length,
        pinnedCount,
        blockedCount,
        aliasedCount,
        bootstrappedAt: settings.bootstrappedAt,
        lastHistorySyncAt: settings.lastHistorySyncAt,
        lastBookmarkSyncAt: settings.lastBookmarkSyncAt,
      };
    }

    case 'LIST_SPECIAL_PROFILES': {
      const urls = await getAllUrlProfiles();
      const pinned: UrlProfile[] = [];
      const aliased: UrlProfile[] = [];
      const blocked: UrlProfile[] = [];
      for (const u of urls) {
        if (u.isPinned) pinned.push(u);
        if (u.alias) aliased.push(u);
        if (u.isBlocked) blocked.push(u);
      }
      return { pinned, aliased, blocked };
    }

    case 'LIST_DOMAIN_PARAM_INSIGHTS': {
      const domains = await getAllDomainProfiles();
      const insights = domains
        .map((dp) => {
          const params = Object.entries(dp.paramStats ?? {})
            .map(([key, stat]) => ({
              key,
              totalSeen: stat.totalSeen,
              uniqueCount: stat.uniqueValues.length,
              overflowed: stat.overflowed,
              sampleValues: stat.uniqueValues.slice(0, 5),
              classification: classifyParamHeuristically(key, dp),
            }))
            .filter((p) => p.totalSeen >= 2)
            .sort((a, b) => b.totalSeen - a.totalSeen);
          return {
            domain: dp.domain,
            visitCount: dp.visitCount,
            hasRule: Boolean(findMatchingSiteRule(dp.domain, settings.siteRules)),
            params,
          };
        })
        .filter((item) => item.params.length > 0)
        .sort((a, b) => b.visitCount - a.visitCount)
        .slice(0, 30);
      return { insights };
    }

    case 'EXPORT_DATA': {
      const payload = await exportAllData(settings);
      return { payload };
    }

    case 'IMPORT_DATA': {
      const valid = validateExportPayload(request.payload);
      await importAllData(valid, request.mode);
      await updateSettings({
        ...settings,
        ...valid.settings,
      });
      return { ok: true };
    }

    case 'RUN_RETENTION': {
      const result = await runRetentionCleanup(
        settings.maxProfiles,
        settings.retentionDays,
      );
      await cache.hydrateFromDb(settings);
      return { ok: true, result };
    }

    case 'RESET_WEIGHT_LEARNING': {
      const next: UserSettings = {
        ...settings,
        queryWeights: { ...DEFAULT_QUERY_WEIGHTS },
        zeroInputWeights: { ...DEFAULT_ZERO_INPUT_WEIGHTS },
        weightLearning: {
          querySteps: 0,
          zeroInputSteps: 0,
          history: [],
        },
      };
      cachedSettings = next;
      await saveSettings(next);
      return { ok: true, settings: next };
    }

    case 'REBOOTSTRAP': {
      const stats = await runBootstrap(cache, settings, { force: true });
      const freshSettings = await getSettings();
      cachedSettings = freshSettings;
      await syncWorkWhitelistIfNeeded(freshSettings);
      return { ok: true, stats };
    }
  }
}

// Wire Chrome MV3 Service Worker lifecycle
if (typeof chrome !== 'undefined' && chrome.runtime) {
  collector.attachChromeListeners();
  attachOmniboxListeners({
    cache,
    collector,
    getSettings: loadSettings,
    onSelection: async ({ query, selectedUrl, shownUrls }) => {
      const [settings, ctx] = await Promise.all([
        loadSettings(),
        resolveActiveContext(),
      ]);
      await maybeAdaptWeightsOnSelection({
        query,
        selectedUrl,
        shownUrls,
        ctx,
        settings,
      });
    },
  });

  chrome.runtime.onInstalled.addListener(() => {
    bootstrapInFlight = loadSettings()
      .then(async (settings) => {
        if (chrome.idle?.setDetectionInterval) {
          chrome.idle.setDetectionInterval(Math.max(15, settings.idleTimeoutSec));
        }
        await runBootstrap(cache, settings);
        const freshSettings = await getSettings();
        cachedSettings = freshSettings;
        await runAutoSync({ force: true });
      })
      .finally(() => {
        bootstrapInFlight = null;
      });
  });

  chrome.runtime.onStartup.addListener(() => {
    void loadSettings().then(async (settings) => {
      if (chrome.idle?.setDetectionInterval) {
        chrome.idle.setDetectionInterval(Math.max(15, settings.idleTimeoutSec));
      }
      await cache.ensureHydrated(settings);
      await runAutoSync({ force: true });
    });
  });

  // Periodically run retention cleanup, incremental history/bookmark sync & smart whitelist maintenance on idle
  chrome.idle?.onStateChanged.addListener((state) => {
    if (state === 'idle' || state === 'locked') {
      void loadSettings().then(async (settings) => {
        await runRetentionCleanup(settings.maxProfiles, settings.retentionDays);
        await runAutoSync({ force: false });
      });
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void handleRuntimeRequest(message as RuntimeRequest, {
      incognito: sender?.tab?.incognito,
    })
      .then((res) => sendResponse(res))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error: msg });
      });
    return true;
  });
}
