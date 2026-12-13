import {
  BOUNCE_THRESHOLD_MS,
  createEmptyHours,
  DWELL_EMA_ALPHA,
  MAX_SINGLE_DWELL_MS,
  SPA_TITLE_DEBOUNCE_MS,
  TRANSITION_WINDOW_MS,
} from '../shared/constants';
import { computePinyinFields } from '../shared/pinyin';
import { updateDomainParamStats } from '../shared/site-rules';
import type {
  ActiveTabSession,
  DomainProfile,
  LastVisitedNode,
  QueryFeedback,
  TransitionEdge,
  TransitionLevel,
  UrlProfile,
  UserSettings,
} from '../shared/types';
import { normalizeUrl } from '../shared/url-normalizer';
import type { HotIndexCache } from '../engine/index-cache';
import { computeDecayedValue } from '../engine/scorer';
import { syncBookmarksFromChrome } from './bootstrap';
import {
  getDomainProfile,
  getQueryFeedback,
  getTransition,
  getUrlProfile,
  putDomainProfile,
  putQueryFeedback,
  putTransition,
  putUrlProfile,
} from '../storage/db';
import {
  getActiveTabSession,
  getLastVisitedNode,
  setActiveTabSession,
  setLastVisitedNode,
} from '../storage/settings';

export interface NavigationEventInput {
  tabId: number;
  windowId?: number;
  url: string;
  title?: string;
  incognito?: boolean;
  frameId?: number;
  transitionType?: string;
  now?: number;
}

export class BehaviorCollector {
  private readonly cache: HotIndexCache;
  private readonly getSettingsFn: () => Promise<UserSettings>;
  private titleDebounceTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private tabLastAccessed = new Map<number, number>();

  constructor(cache: HotIndexCache, getSettingsFn: () => Promise<UserSettings>) {
    this.cache = cache;
    this.getSettingsFn = getSettingsFn;
  }

  public getTabLastAccessed(tabId: number): number | undefined {
    return this.tabLastAccessed.get(tabId);
  }

  public clearTabAccessHistory(): void {
    this.tabLastAccessed.clear();
  }

  public async handleNavigation(input: NavigationEventInput): Promise<UrlProfile | null> {
    if (input.incognito) return null;
    if (input.frameId !== undefined && input.frameId !== 0) return null;
    if (input.transitionType === 'auto_subframe') return null;

    const now = input.now ?? Date.now();
    this.tabLastAccessed.set(input.tabId, now);
    const settings = await this.getSettingsFn();
    await this.cache.ensureHydrated(settings);

    // Load domain profile first so heuristic param classification can apply
    let domainProfile: DomainProfile | undefined;
    try {
      const parsed = new URL(input.url);
      domainProfile = await getDomainProfile(parsed.hostname.toLowerCase());
    } catch {
      return null;
    }

    const norm = normalizeUrl(input.url, {
      siteRules: settings.siteRules,
      domainProfile,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!norm) return null;

    // Update domain profile & param stats
    const dp: DomainProfile = domainProfile ?? {
      domain: norm.domain,
      visitCount: 0,
      decayedFreq: 0,
      lastVisitAt: now,
      paramStats: {},
    };
    dp.decayedFreq =
      computeDecayedValue(dp.decayedFreq, Math.max(0, now - dp.lastVisitAt)) + 1;
    dp.visitCount += 1;
    dp.lastVisitAt = now;
    if (norm.rawQueryEntries.length > 0) {
      updateDomainParamStats(dp, norm.rawQueryEntries, now);
    }
    await putDomainProfile(dp);
    this.cache.upsertDomainProfile(dp);

    // Settle previous active session if switching away from a different URL
    const existingSession = await getActiveTabSession();
    if (
      existingSession &&
      existingSession.tabId === input.tabId &&
      existingSession.normalizedUrl !== norm.normalizedUrl
    ) {
      await this.settleSession(existingSession, now, settings);
    } else if (
      existingSession &&
      existingSession.tabId === input.tabId &&
      existingSession.normalizedUrl === norm.normalizedUrl
    ) {
      // Same normalized URL reloaded/replaced: refresh rawUrl and continue session
      return (await getUrlProfile(norm.normalizedUrl)) ?? null;
    }

    // Upsert UrlProfile
    let profile = await getUrlProfile(norm.normalizedUrl);
    const cleanTitle = (input.title || '').trim();
    if (!profile) {
      const py = computePinyinFields(cleanTitle);
      profile = {
        normalizedUrl: norm.normalizedUrl,
        rawUrl: input.url,
        domain: norm.domain,
        appKey: norm.appKey,
        title: cleanTitle,
        paramTokens: norm.paramTokens,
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
    } else {
      const deltaMs = Math.max(0, now - profile.lastVisitAt);
      profile.decayedFreq = computeDecayedValue(profile.decayedFreq, deltaMs) + 1;
      profile.visitCount += 1;
      profile.lastVisitAt = now;
      profile.rawUrl = input.url;
      profile.appKey = norm.appKey;
      profile.paramTokens = norm.paramTokens;
      if (cleanTitle && cleanTitle !== profile.title) {
        profile.title = cleanTitle;
        const py = computePinyinFields(
          profile.title,
          profile.alias,
          profile.bookmarkPath,
          profile.bookmarkTitle,
        );
        profile.pinyinFull = py.pinyinFull;
        profile.pinyinAbbr = py.pinyinAbbr;
      }
      // Decay existing hour buckets gently before incrementing current hour
      for (let i = 0; i < 24; i++) {
        if (profile.weekdayHours[i] > 0) {
          profile.weekdayHours[i] = computeDecayedValue(profile.weekdayHours[i], deltaMs);
        }
        if (profile.weekendHours[i] > 0) {
          profile.weekendHours[i] = computeDecayedValue(profile.weekendHours[i], deltaMs);
        }
      }
    }

    const date = new Date(now);
    const hour = date.getHours();
    const isWeekend = date.getDay() === 0 || date.getDay() === 6;
    if (isWeekend) {
      profile.weekendHours[hour] = (profile.weekendHours[hour] ?? 0) + 1;
    } else {
      profile.weekdayHours[hour] = (profile.weekdayHours[hour] ?? 0) + 1;
    }

    await putUrlProfile(profile);
    this.cache.upsertProfile(profile, settings.blockedDomains);

    // Record two-level transitions from lastVisitedNode within TRANSITION_WINDOW_MS
    const lastNode = await getLastVisitedNode();
    if (
      lastNode &&
      lastNode.normalizedUrl !== norm.normalizedUrl &&
      now - lastNode.visitedAt <= TRANSITION_WINDOW_MS
    ) {
      await this.recordTransitions(lastNode, norm.normalizedUrl, now);
    }

    const newNode: LastVisitedNode = {
      normalizedUrl: norm.normalizedUrl,
      appKey: norm.appKey,
      domain: norm.domain,
      visitedAt: now,
    };
    await setLastVisitedNode(newNode);

    const newSession: ActiveTabSession = {
      tabId: input.tabId,
      windowId: input.windowId ?? 0,
      normalizedUrl: norm.normalizedUrl,
      rawUrl: input.url,
      domain: norm.domain,
      appKey: norm.appKey,
      startedAt: now,
      accumulatedMs: 0,
      isPaused: false,
      lastResumeAt: now,
      titleWaitUntil: now + SPA_TITLE_DEBOUNCE_MS,
    };
    await setActiveTabSession(newSession);

    return profile;
  }

  public async handleTitleUpdate(
    tabId: number,
    newTitle: string,
    url?: string,
    incognito?: boolean,
  ): Promise<boolean> {
    if (incognito) return false;
    const cleanTitle = newTitle.trim();
    if (!cleanTitle) return false;

    const settings = await this.getSettingsFn();
    await this.cache.ensureHydrated(settings);

    const session = await getActiveTabSession();
    let targetUrl: string | null = null;

    if (session && session.tabId === tabId) {
      targetUrl = session.normalizedUrl;
    } else if (url) {
      let domainProfile: DomainProfile | undefined;
      try {
        domainProfile = await getDomainProfile(new URL(url).hostname.toLowerCase());
      } catch {
        return false;
      }
      const norm = normalizeUrl(url, {
        siteRules: settings.siteRules,
        domainProfile,
        blockedDomains: settings.blockedDomains,
        includeFileUrls: settings.includeFileUrls,
      });
      targetUrl = norm?.normalizedUrl ?? null;
    }

    if (!targetUrl) return false;

    const profile = await getUrlProfile(targetUrl);
    if (!profile || profile.title === cleanTitle) return false;

    profile.title = cleanTitle;
    const py = computePinyinFields(
      profile.title,
      profile.alias,
      profile.bookmarkPath,
      profile.bookmarkTitle,
    );
    profile.pinyinFull = py.pinyinFull;
    profile.pinyinAbbr = py.pinyinAbbr;

    await putUrlProfile(profile);
    this.cache.upsertProfile(profile, settings.blockedDomains);
    return true;
  }

  public async handleTabActivated(params: {
    tabId: number;
    windowId: number;
    url?: string;
    incognito?: boolean;
    now?: number;
  }): Promise<void> {
    const now = params.now ?? Date.now();
    this.tabLastAccessed.set(params.tabId, now);
    const settings = await this.getSettingsFn();
    const existing = await getActiveTabSession();
    if (existing && existing.tabId !== params.tabId) {
      await this.settleSession(existing, now, settings);
    }

    if (params.incognito || !params.url) {
      await setActiveTabSession(null);
      return;
    }

    let domainProfile: DomainProfile | undefined;
    try {
      domainProfile = await getDomainProfile(new URL(params.url).hostname.toLowerCase());
    } catch {
      await setActiveTabSession(null);
      return;
    }

    const norm = normalizeUrl(params.url, {
      siteRules: settings.siteRules,
      domainProfile,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });

    if (!norm) {
      await setActiveTabSession(null);
      return;
    }

    await setActiveTabSession({
      tabId: params.tabId,
      windowId: params.windowId,
      normalizedUrl: norm.normalizedUrl,
      rawUrl: params.url,
      domain: norm.domain,
      appKey: norm.appKey,
      startedAt: now,
      accumulatedMs: 0,
      isPaused: false,
      lastResumeAt: now,
    });

    await setLastVisitedNode({
      normalizedUrl: norm.normalizedUrl,
      appKey: norm.appKey,
      domain: norm.domain,
      visitedAt: now,
    });
  }

  public async handleTabRemoved(tabId: number, now = Date.now()): Promise<void> {
    this.tabLastAccessed.delete(tabId);
    const existing = await getActiveTabSession();
    if (!existing || existing.tabId !== tabId) return;
    const settings = await this.getSettingsFn();
    await this.settleSession(existing, now, settings);
    await setActiveTabSession(null);
  }

  public async pauseActiveSession(now = Date.now()): Promise<void> {
    const session = await getActiveTabSession();
    if (!session || session.isPaused) return;
    const elapsed = Math.max(0, now - session.lastResumeAt);
    session.accumulatedMs = Math.min(
      MAX_SINGLE_DWELL_MS,
      session.accumulatedMs + elapsed,
    );
    session.isPaused = true;
    await setActiveTabSession(session);
  }

  public async resumeActiveSession(now = Date.now()): Promise<void> {
    const session = await getActiveTabSession();
    if (!session || !session.isPaused) return;
    session.isPaused = false;
    session.lastResumeAt = now;
    await setActiveTabSession(session);
  }

  public async settleSession(
    session: ActiveTabSession,
    now: number,
    settings: UserSettings,
  ): Promise<number> {
    let totalMs = session.accumulatedMs;
    if (!session.isPaused) {
      totalMs += Math.max(0, now - session.lastResumeAt);
    }
    const cappedMs = Math.min(MAX_SINGLE_DWELL_MS, Math.max(0, totalMs));
    if (cappedMs <= 0) return 0;

    const profile = await getUrlProfile(session.normalizedUrl);
    if (!profile) return cappedMs;

    profile.totalDwellMs += cappedMs;
    if (profile.avgDwellMs <= 0) {
      profile.avgDwellMs = cappedMs;
    } else {
      profile.avgDwellMs =
        DWELL_EMA_ALPHA * cappedMs + (1 - DWELL_EMA_ALPHA) * profile.avgDwellMs;
    }

    if (cappedMs < BOUNCE_THRESHOLD_MS) {
      profile.bounceCount += 1;
    }

    await putUrlProfile(profile);
    this.cache.upsertProfile(profile, settings.blockedDomains);
    return cappedMs;
  }

  public async recordSelection(params: {
    query: string;
    selectedUrl: string;
    shownTopUrls: string[];
    now?: number;
  }): Promise<void> {
    const now = params.now ?? Date.now();
    const settings = await this.getSettingsFn();
    await this.cache.ensureHydrated(settings);

    // 1. Positive reinforcement on selectedUrl + reset skipDecay
    const selected = await getUrlProfile(params.selectedUrl);
    if (selected) {
      selected.selectedCount += 1;
      selected.skipDecay = 0;
      selected.lastShownAt = now;
      await putUrlProfile(selected);
      this.cache.upsertProfile(selected, settings.blockedDomains);
    }

    // 2. Query-prefix strong binding
    const queryPrefix = params.query.trim().toLowerCase();
    if (queryPrefix.length > 0) {
      const id = `${queryPrefix}::${params.selectedUrl}`;
      const existing = await getQueryFeedback(id);
      const updated: QueryFeedback = existing
        ? {
            ...existing,
            selectWeight:
              computeDecayedValue(
                existing.selectWeight,
                Math.max(0, now - existing.lastSelectedAt),
              ) + 1,
            lastSelectedAt: now,
          }
        : {
            id,
            queryPrefix,
            normalizedUrl: params.selectedUrl,
            selectWeight: 1,
            lastSelectedAt: now,
          };
      await putQueryFeedback(updated);
      this.cache.upsertQueryFeedback(updated);
    }

    // 3. Soft negative feedback (skipDecay) for top-3 shown candidates that were skipped
    const topShown = params.shownTopUrls.slice(0, 3);
    for (const url of topShown) {
      if (url === params.selectedUrl) continue;
      const skipped = await getUrlProfile(url);
      if (!skipped || skipped.isPinned) continue;
      const decayedPrev = skipped.lastShownAt
        ? computeDecayedValue(
            skipped.skipDecay,
            Math.max(0, now - skipped.lastShownAt),
          )
        : skipped.skipDecay;
      skipped.skipDecay = decayedPrev + 1;
      skipped.lastShownAt = now;
      await putUrlProfile(skipped);
      this.cache.upsertProfile(skipped, settings.blockedDomains);
    }
  }

  private async recordTransitions(
    from: LastVisitedNode,
    toUrl: string,
    now: number,
  ): Promise<void> {
    const levels: Array<{ level: TransitionLevel; key: string }> = [
      { level: 'url', key: from.normalizedUrl },
      { level: 'domain', key: from.domain },
    ];
    if (from.appKey && from.appKey !== from.domain) {
      levels.push({ level: 'app', key: from.appKey });
    }

    for (const { level, key } of levels) {
      const id = `${level}:${key}::${toUrl}`;
      const existing = await getTransition(id);
      const edge: TransitionEdge = existing
        ? {
            ...existing,
            weight:
              computeDecayedValue(
                existing.weight,
                Math.max(0, now - existing.lastTransitionAt),
              ) + 1,
            lastTransitionAt: now,
          }
        : {
            id,
            fromLevel: level,
            fromKey: key,
            toUrl,
            weight: 1,
            lastTransitionAt: now,
          };
      await putTransition(edge);
      this.cache.upsertTransition(edge);
    }
  }

  public attachChromeListeners(): void {
    if (typeof chrome === 'undefined') return;

    const handleWebNav = (
      details:
        | chrome.webNavigation.WebNavigationTransitionCallbackDetails
        | chrome.webNavigation.WebNavigationFramedCallbackDetails,
    ) => {
      if (details.frameId !== 0) return;
      const transitionType =
        'transitionType' in details ? details.transitionType : undefined;
      void chrome.tabs
        .get(details.tabId)
        .then((tab) =>
          this.handleNavigation({
            tabId: details.tabId,
            windowId: tab.windowId,
            url: details.url,
            title: tab.title,
            incognito: tab.incognito,
            frameId: details.frameId,
            transitionType,
          }),
        )
        .catch(() => {
          // Tab might have closed before query resolved
        });
    };

    chrome.webNavigation?.onCommitted.addListener(handleWebNav);
    chrome.webNavigation?.onHistoryStateUpdated.addListener(handleWebNav);
    chrome.webNavigation?.onReferenceFragmentUpdated.addListener(handleWebNav);

    chrome.tabs?.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (tab.incognito) return;
      if (changeInfo.title) {
        const existingTimer = this.titleDebounceTimers.get(tabId);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          this.titleDebounceTimers.delete(tabId);
          void this.handleTitleUpdate(tabId, changeInfo.title!, tab.url, tab.incognito);
        }, 400);
        this.titleDebounceTimers.set(tabId, timer);
      }
    });

    chrome.tabs?.onActivated.addListener(({ tabId, windowId }) => {
      void chrome.tabs
        .get(tabId)
        .then((tab) =>
          this.handleTabActivated({
            tabId,
            windowId,
            url: tab.url,
            incognito: tab.incognito,
          }),
        )
        .catch(() => {});
    });

    chrome.tabs?.onRemoved.addListener((tabId) => {
      const timer = this.titleDebounceTimers.get(tabId);
      if (timer) {
        clearTimeout(timer);
        this.titleDebounceTimers.delete(tabId);
      }
      void this.handleTabRemoved(tabId);
    });

    chrome.windows?.onFocusChanged.addListener((windowId) => {
      if (windowId === chrome.windows.WINDOW_ID_NONE) {
        void this.pauseActiveSession();
        return;
      }
      if (chrome.windows?.get) {
        void chrome.windows
          .get(windowId)
          .then((win) => {
            if (win.incognito) {
              // Focusing an incognito window pauses normal-window dwell timing & clears transition bridge
              void this.pauseActiveSession();
              void setLastVisitedNode(null);
            } else {
              void this.resumeActiveSession();
            }
          })
          .catch(() => {
            void this.resumeActiveSession();
          });
      } else {
        void this.resumeActiveSession();
      }
    });

    chrome.idle?.onStateChanged.addListener((state) => {
      if (state === 'active') {
        void this.resumeActiveSession();
      } else {
        void this.pauseActiveSession();
        // Reset lastVisitedNode across idle/lock so stale pre-idle pages don't form bogus transitions
        void setLastVisitedNode(null);
      }
    });

    const triggerBookmarkSync = () => {
      void this.getSettingsFn().then((settings) =>
        syncBookmarksFromChrome(this.cache, settings),
      );
    };

    chrome.bookmarks?.onCreated.addListener(triggerBookmarkSync);
    chrome.bookmarks?.onChanged.addListener(triggerBookmarkSync);
    chrome.bookmarks?.onMoved.addListener(triggerBookmarkSync);
    chrome.bookmarks?.onRemoved.addListener(triggerBookmarkSync);
    chrome.bookmarks?.onImportEnded?.addListener(triggerBookmarkSync);
  }
}
