import { createEmptyHours } from '../shared/constants';
import { computePinyinFields } from '../shared/pinyin';
import {
  getEffectivePort,
  matchDomainPattern,
  parseDomainPattern,
  updateDomainParamStats,
} from '../shared/site-rules';
import type { DomainProfile, UrlProfile, UserSettings } from '../shared/types';
import { normalizeUrl } from '../shared/url-normalizer';
import { computeDecayedValue } from '../engine/scorer';
import type { HotIndexCache } from '../engine/index-cache';
import {
  bulkPutDomainProfiles,
  bulkPutUrlProfiles,
  getAllDomainProfiles,
  getAllUrlProfiles,
} from '../storage/db';
import { saveSettings } from '../storage/settings';

export interface BootstrapStats {
  importedUrls: number;
  bookmarkedUrls: number;
  skipped: boolean;
}

export interface BookmarkEntry {
  url: string;
  title: string;
  folderPath: string;
}

const ROOT_BOOKMARK_FOLDERS = new Set([
  '',
  '书签栏',
  '其他书签',
  '移动设备书签',
  '阅读清单',
  'bookmarks bar',
  'other bookmarks',
  'mobile bookmarks',
  'reading list',
]);

export function collectBookmarkEntries(
  nodes: chrome.bookmarks.BookmarkTreeNode[],
  out: Map<string, BookmarkEntry>,
  ancestors: string[] = [],
): void {
  for (const node of nodes) {
    const cleanTitle = (node.title || '').trim();
    if (node.url) {
      const folderPath = ancestors.join('/');
      const existing = out.get(node.url);
      if (!existing) {
        out.set(node.url, {
          url: node.url,
          title: cleanTitle,
          folderPath,
        });
      } else {
        // Merge if same URL appears in multiple bookmark folders
        const nextFolder =
          folderPath && !existing.folderPath.includes(folderPath)
            ? [existing.folderPath, folderPath].filter(Boolean).join(' ')
            : existing.folderPath;
        out.set(node.url, {
          url: node.url,
          title: existing.title || cleanTitle,
          folderPath: nextFolder,
        });
      }
    } else if (node.children) {
      const isRootContainer =
        ROOT_BOOKMARK_FOLDERS.has(cleanTitle.toLowerCase()) ||
        node.id === '0' ||
        node.id === '1' ||
        node.id === '2' ||
        node.id === '3';
      const nextAncestors =
        cleanTitle && !isRootContainer ? [...ancestors, cleanTitle] : ancestors;
      collectBookmarkEntries(node.children, out, nextAncestors);
    }
  }
}

function applyBookmarkMetadata(
  profile: UrlProfile,
  bmTitle: string,
  folderPath: string,
): void {
  profile.isBookmarked = true;
  profile.bookmarkPath = folderPath || undefined;
  const cleanBmTitle = bmTitle.trim();
  if (!profile.title && cleanBmTitle) {
    profile.title = cleanBmTitle;
  }
  profile.bookmarkTitle =
    cleanBmTitle && cleanBmTitle !== profile.title ? cleanBmTitle : undefined;
  const py = computePinyinFields(
    profile.title,
    profile.alias,
    profile.bookmarkPath,
    profile.bookmarkTitle,
  );
  profile.pinyinFull = py.pinyinFull;
  profile.pinyinAbbr = py.pinyinAbbr;
}

/**
 * Lightweight bookmark sync that refreshes bookmark folder paths (`bookmarkPath`)
 * and custom bookmark names (`bookmarkTitle`) without overwriting history or feedback.
 */
export async function syncBookmarksFromChrome(
  cache: HotIndexCache,
  settings: UserSettings,
  now = Date.now(),
): Promise<{ syncedCount: number }> {
  if (typeof chrome === 'undefined' || !chrome.bookmarks?.getTree) {
    return { syncedCount: 0 };
  }

  let tree: chrome.bookmarks.BookmarkTreeNode[] = [];
  try {
    tree = await chrome.bookmarks.getTree();
  } catch {
    return { syncedCount: 0 };
  }

  const rawBookmarks = new Map<string, BookmarkEntry>();
  collectBookmarkEntries(tree, rawBookmarks);

  const existingProfiles = await getAllUrlProfiles();
  const profileMap = new Map<string, UrlProfile>(
    existingProfiles.map((p) => [p.normalizedUrl, p]),
  );

  const existingDomains = await getAllDomainProfiles();
  const domainMap = new Map<string, DomainProfile>(
    existingDomains.map((d) => [d.domain, d]),
  );

  const activeBookmarkedUrls = new Set<string>();
  const changedProfiles: UrlProfile[] = [];

  for (const bm of rawBookmarks.values()) {
    let domainHint: DomainProfile | undefined;
    try {
      domainHint = domainMap.get(new URL(bm.url).hostname.toLowerCase());
    } catch {
      continue;
    }

    const norm = normalizeUrl(bm.url, {
      siteRules: settings.siteRules,
      domainProfile: domainHint,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!norm) continue;

    activeBookmarkedUrls.add(norm.normalizedUrl);
    let profile = profileMap.get(norm.normalizedUrl);
    if (!profile) {
      const title = bm.title;
      const py = computePinyinFields(title, undefined, bm.folderPath || undefined);
      profile = {
        normalizedUrl: norm.normalizedUrl,
        rawUrl: bm.url,
        domain: norm.domain,
        appKey: norm.appKey,
        title,
        bookmarkPath: bm.folderPath || undefined,
        paramTokens: norm.paramTokens,
        pinyinFull: py.pinyinFull,
        pinyinAbbr: py.pinyinAbbr,
        visitCount: 0,
        decayedFreq: 0.5,
        lastVisitAt: now,
        firstVisitAt: now,
        weekdayHours: createEmptyHours(),
        weekendHours: createEmptyHours(),
        totalDwellMs: 0,
        avgDwellMs: 0,
        bounceCount: 0,
        isBookmarked: true,
        isPinned: false,
        isBlocked: false,
        selectedCount: 0,
        skipDecay: 0,
      };
      profileMap.set(norm.normalizedUrl, profile);
      changedProfiles.push(profile);
    } else {
      const prevPath = profile.bookmarkPath;
      const prevBmTitle = profile.bookmarkTitle;
      const prevFlag = profile.isBookmarked;
      applyBookmarkMetadata(profile, bm.title, bm.folderPath);
      if (
        prevPath !== profile.bookmarkPath ||
        prevBmTitle !== profile.bookmarkTitle ||
        !prevFlag
      ) {
        changedProfiles.push(profile);
      }
    }
  }

  // Clear bookmark flag on profiles whose bookmarks were deleted
  for (const profile of profileMap.values()) {
    if (profile.isBookmarked && !activeBookmarkedUrls.has(profile.normalizedUrl)) {
      profile.isBookmarked = false;
      profile.bookmarkPath = undefined;
      profile.bookmarkTitle = undefined;
      const py = computePinyinFields(profile.title, profile.alias);
      profile.pinyinFull = py.pinyinFull;
      profile.pinyinAbbr = py.pinyinAbbr;
      changedProfiles.push(profile);
    }
  }

  if (changedProfiles.length > 0) {
    await bulkPutUrlProfiles(changedProfiles);
    for (const p of changedProfiles) {
      cache.upsertProfile(p, settings.blockedDomains);
    }
  }

  await saveSettings({
    ...settings,
    lastBookmarkSyncAt: now,
  });

  return { syncedCount: activeBookmarkedUrls.size };
}

function addVisitHour(profile: UrlProfile, timestampMs: number, weight: number): void {
  const date = new Date(timestampMs);
  const hour = date.getHours();
  const weekend = date.getDay() === 0 || date.getDay() === 6;
  const arr = weekend ? profile.weekendHours : profile.weekdayHours;
  arr[hour] = (arr[hour] ?? 0) + weight;
}

export async function runBootstrap(
  cache: HotIndexCache,
  settings: UserSettings,
  options: { force?: boolean; now?: number } = {},
): Promise<BootstrapStats> {
  const now = options.now ?? Date.now();
  if (settings.bootstrappedAt && !options.force) {
    await cache.ensureHydrated(settings);
    return { importedUrls: 0, bookmarkedUrls: 0, skipped: true };
  }

  const existingProfiles = await getAllUrlProfiles();
  const profileMap = new Map<string, UrlProfile>(
    existingProfiles.map((p) => [p.normalizedUrl, p]),
  );

  const existingDomains = await getAllDomainProfiles();
  const domainMap = new Map<string, DomainProfile>(
    existingDomains.map((d) => [d.domain, d]),
  );

  const getOrCreateDomain = (domain: string, ts: number): DomainProfile => {
    let dp = domainMap.get(domain);
    if (!dp) {
      dp = {
        domain,
        visitCount: 0,
        decayedFreq: 0,
        lastVisitAt: ts,
        paramStats: {},
      };
      domainMap.set(domain, dp);
    }
    return dp;
  };

  // 1. Collect bookmarks (including folder paths)
  const rawBookmarks = new Map<string, BookmarkEntry>();
  if (typeof chrome !== 'undefined' && chrome.bookmarks?.getTree) {
    try {
      const tree = await chrome.bookmarks.getTree();
      collectBookmarkEntries(tree, rawBookmarks);
    } catch {
      // Ignore if bookmarks permission unavailable
    }
  }

  // 2. Collect history items
  let historyItems: chrome.history.HistoryItem[] = [];
  if (typeof chrome !== 'undefined' && chrome.history?.search) {
    try {
      historyItems = await chrome.history.search({
        text: '',
        startTime: 0,
        maxResults: 10_000,
      });
    } catch {
      historyItems = [];
    }
  }

  // First pass: gather domain param stats from all history items so heuristics can work during bootstrap
  for (const item of historyItems) {
    if (!item.url) continue;
    const pre = normalizeUrl(item.url, {
      siteRules: settings.siteRules,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!pre) continue;
    const ts = item.lastVisitTime ?? now;
    const dp = getOrCreateDomain(pre.domain, ts);
    if (pre.rawQueryEntries.length > 0) {
      updateDomainParamStats(dp, pre.rawQueryEntries, ts);
    }
  }

  // Fetch detailed visit timestamps for top 250 most visited URLs for accurate hourly habits
  const sortedByVisits = [...historyItems]
    .filter((h) => Boolean(h.url))
    .sort((a, b) => (b.visitCount ?? 0) - (a.visitCount ?? 0));
  const detailUrls = new Set(
    sortedByVisits.slice(0, 250).map((h) => h.url as string),
  );

  let importedUrls = 0;

  for (const item of historyItems) {
    if (!item.url) continue;
    let domainHint: DomainProfile | undefined;
    try {
      const parsed = new URL(item.url);
      domainHint = domainMap.get(parsed.hostname.toLowerCase());
    } catch {
      continue;
    }

    const norm = normalizeUrl(item.url, {
      siteRules: settings.siteRules,
      domainProfile: domainHint,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!norm) continue;

    const lastVisitAt = item.lastVisitTime ?? now;
    const visitCount = Math.max(1, item.visitCount ?? 1);
    const dp = getOrCreateDomain(norm.domain, lastVisitAt);
    dp.visitCount += visitCount;
    dp.decayedFreq += computeDecayedValue(visitCount, Math.max(0, now - lastVisitAt));
    if (lastVisitAt > dp.lastVisitAt) dp.lastVisitAt = lastVisitAt;

    let visits: chrome.history.VisitItem[] = [];
    if (
      detailUrls.has(item.url) &&
      typeof chrome !== 'undefined' &&
      chrome.history?.getVisits
    ) {
      try {
        visits = await chrome.history.getVisits({ url: item.url });
      } catch {
        visits = [];
      }
    }

    let profile = profileMap.get(norm.normalizedUrl);
    if (!profile) {
      const title = (item.title || '').trim();
      const py = computePinyinFields(title);
      profile = {
        normalizedUrl: norm.normalizedUrl,
        rawUrl: item.url,
        domain: norm.domain,
        appKey: norm.appKey,
        title,
        paramTokens: norm.paramTokens,
        pinyinFull: py.pinyinFull,
        pinyinAbbr: py.pinyinAbbr,
        visitCount: 0,
        decayedFreq: 0,
        lastVisitAt,
        firstVisitAt: lastVisitAt,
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
      profileMap.set(norm.normalizedUrl, profile);
      importedUrls += 1;
    } else if (!profile.title && item.title) {
      profile.title = item.title.trim();
      const py = computePinyinFields(profile.title, profile.alias);
      profile.pinyinFull = py.pinyinFull;
      profile.pinyinAbbr = py.pinyinAbbr;
    }

    if (visits.length > 0) {
      profile.visitCount += visits.length;
      for (const v of visits) {
        const ts = v.visitTime ?? lastVisitAt;
        const decayed = computeDecayedValue(1, Math.max(0, now - ts));
        profile.decayedFreq += decayed;
        addVisitHour(profile, ts, Math.max(0.1, decayed));
        if (ts < profile.firstVisitAt) profile.firstVisitAt = ts;
        if (ts > profile.lastVisitAt) {
          profile.lastVisitAt = ts;
          profile.rawUrl = item.url;
        }
      }
    } else {
      profile.visitCount += visitCount;
      const decayed = computeDecayedValue(visitCount, Math.max(0, now - lastVisitAt));
      profile.decayedFreq += decayed;
      addVisitHour(profile, lastVisitAt, Math.max(0.2, Math.min(decayed, 5)));
      if (lastVisitAt < profile.firstVisitAt) profile.firstVisitAt = lastVisitAt;
      if (lastVisitAt > profile.lastVisitAt) {
        profile.lastVisitAt = lastVisitAt;
        profile.rawUrl = item.url;
      }
    }
  }

  // 3. Merge bookmarks (including folder paths & custom bookmark names)
  let bookmarkedUrls = 0;
  for (const bm of rawBookmarks.values()) {
    let domainHint: DomainProfile | undefined;
    try {
      domainHint = domainMap.get(new URL(bm.url).hostname.toLowerCase());
    } catch {
      continue;
    }

    const norm = normalizeUrl(bm.url, {
      siteRules: settings.siteRules,
      domainProfile: domainHint,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!norm) continue;

    let profile = profileMap.get(norm.normalizedUrl);
    if (!profile) {
      const title = bm.title;
      const py = computePinyinFields(title, undefined, bm.folderPath || undefined);
      profile = {
        normalizedUrl: norm.normalizedUrl,
        rawUrl: bm.url,
        domain: norm.domain,
        appKey: norm.appKey,
        title,
        bookmarkPath: bm.folderPath || undefined,
        paramTokens: norm.paramTokens,
        pinyinFull: py.pinyinFull,
        pinyinAbbr: py.pinyinAbbr,
        visitCount: 0,
        decayedFreq: 0.5,
        lastVisitAt: now,
        firstVisitAt: now,
        weekdayHours: createEmptyHours(),
        weekendHours: createEmptyHours(),
        totalDwellMs: 0,
        avgDwellMs: 0,
        bounceCount: 0,
        isBookmarked: true,
        isPinned: false,
        isBlocked: false,
        selectedCount: 0,
        skipDecay: 0,
      };
      profileMap.set(norm.normalizedUrl, profile);
      importedUrls += 1;
    } else {
      applyBookmarkMetadata(profile, bm.title, bm.folderPath);
    }
    bookmarkedUrls += 1;
  }

  // Normalize stored decayedFreq to the anchor timestamp `lastVisitAt`
  const finalProfiles = Array.from(profileMap.values());
  const finalDomains = Array.from(domainMap.values());

  await Promise.all([
    bulkPutUrlProfiles(finalProfiles),
    bulkPutDomainProfiles(finalDomains),
  ]);

  const updatedSettings: UserSettings = {
    ...settings,
    bootstrappedAt: now,
    lastHistorySyncAt: now,
    lastBookmarkSyncAt: now,
  };
  await saveSettings(updatedSettings);
  await cache.hydrateFromDb(updatedSettings);

  return { importedUrls, bookmarkedUrls, skipped: false };
}

export interface IncrementalHistorySyncStats {
  addedProfiles: number;
  updatedProfiles: number;
  addedVisits: number;
}

/**
 * Incrementally imports newly added Chrome history entries (e.g., synced from other devices
 * or visited while the extension was disabled) without double-counting already recorded local visits.
 */
export async function syncHistoryIncrementalFromChrome(
  cache: HotIndexCache,
  settings: UserSettings,
  options: { now?: number } = {},
): Promise<IncrementalHistorySyncStats> {
  const now = options.now ?? Date.now();
  if (typeof chrome === 'undefined' || !chrome.history?.search) {
    return { addedProfiles: 0, updatedProfiles: 0, addedVisits: 0 };
  }

  const baseCursor =
    settings.lastHistorySyncAt ??
    settings.bootstrappedAt ??
    now - 7 * 24 * 60 * 60 * 1000;
  // 60s lookback handles cross-device sync clock skew; per-URL timestamp comparison prevents double counting
  const queryStartTime = Math.max(0, baseCursor - 60_000);

  let historyItems: chrome.history.HistoryItem[] = [];
  try {
    historyItems = await chrome.history.search({
      text: '',
      startTime: queryStartTime,
      maxResults: 2_000,
    });
  } catch {
    return { addedProfiles: 0, updatedProfiles: 0, addedVisits: 0 };
  }

  const existingProfiles = await getAllUrlProfiles();
  const profileMap = new Map<string, UrlProfile>(
    existingProfiles.map((p) => [p.normalizedUrl, p]),
  );

  const existingDomains = await getAllDomainProfiles();
  const domainMap = new Map<string, DomainProfile>(
    existingDomains.map((d) => [d.domain, d]),
  );

  const changedProfiles = new Map<string, UrlProfile>();
  const changedDomains = new Map<string, DomainProfile>();
  let addedProfiles = 0;
  let updatedProfiles = 0;
  let addedVisits = 0;

  for (const item of historyItems) {
    if (!item.url) continue;
    const itemLastVisit = item.lastVisitTime ?? now;

    let domainHint: DomainProfile | undefined;
    try {
      domainHint = domainMap.get(new URL(item.url).hostname.toLowerCase());
    } catch {
      continue;
    }

    const norm = normalizeUrl(item.url, {
      siteRules: settings.siteRules,
      domainProfile: domainHint,
      blockedDomains: settings.blockedDomains,
      includeFileUrls: settings.includeFileUrls,
    });
    if (!norm) continue;

    let dp = domainMap.get(norm.domain);
    if (!dp) {
      dp = {
        domain: norm.domain,
        visitCount: 0,
        decayedFreq: 0,
        lastVisitAt: itemLastVisit,
        paramStats: {},
      };
      domainMap.set(norm.domain, dp);
    }

    let profile = profileMap.get(norm.normalizedUrl);
    if (!profile) {
      const title = (item.title || '').trim();
      const py = computePinyinFields(title);
      profile = {
        normalizedUrl: norm.normalizedUrl,
        rawUrl: item.url,
        domain: norm.domain,
        appKey: norm.appKey,
        title,
        paramTokens: norm.paramTokens,
        pinyinFull: py.pinyinFull,
        pinyinAbbr: py.pinyinAbbr,
        visitCount: 0,
        decayedFreq: 0,
        lastVisitAt: 0,
        firstVisitAt: itemLastVisit,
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
      profileMap.set(norm.normalizedUrl, profile);
      addedProfiles += 1;
    } else if (profile.lastVisitAt >= itemLastVisit - 1_500) {
      // Already captured by live collector or earlier sync -> skip to avoid double-counting
      if (!profile.title && item.title?.trim()) {
        profile.title = item.title.trim();
        const py = computePinyinFields(
          profile.title,
          profile.alias,
          profile.bookmarkPath,
          profile.bookmarkTitle,
        );
        profile.pinyinFull = py.pinyinFull;
        profile.pinyinAbbr = py.pinyinAbbr;
        changedProfiles.set(profile.normalizedUrl, profile);
      }
      continue;
    }

    // Fetch exact visits newer than the profile's last recorded timestamp when available
    const minNewTs = Math.max(profile.lastVisitAt + 1_500, queryStartTime);
    let newVisitTimes: number[] = [];
    if (chrome.history?.getVisits) {
      try {
        const visits = await chrome.history.getVisits({ url: item.url });
        newVisitTimes = visits
          .map((v) => v.visitTime ?? 0)
          .filter((ts) => ts > minNewTs)
          .sort((a, b) => a - b);
      } catch {
        newVisitTimes = [];
      }
    }

    if (newVisitTimes.length === 0 && itemLastVisit > profile.lastVisitAt + 1_500) {
      newVisitTimes = [itemLastVisit];
    }

    if (newVisitTimes.length === 0) continue;

    for (const ts of newVisitTimes) {
      if (profile.lastVisitAt > 0) {
        const deltaMs = Math.max(0, ts - profile.lastVisitAt);
        profile.decayedFreq = computeDecayedValue(profile.decayedFreq, deltaMs) + 1;
      } else {
        profile.decayedFreq += computeDecayedValue(1, Math.max(0, now - ts));
      }
      profile.visitCount += 1;
      if (ts < profile.firstVisitAt) profile.firstVisitAt = ts;
      if (ts > profile.lastVisitAt) {
        profile.lastVisitAt = ts;
        profile.rawUrl = item.url;
      }
      addVisitHour(profile, ts, 1);

      dp.decayedFreq =
        computeDecayedValue(dp.decayedFreq, Math.max(0, ts - dp.lastVisitAt)) + 1;
      dp.visitCount += 1;
      if (ts > dp.lastVisitAt) dp.lastVisitAt = ts;
      addedVisits += 1;
    }

    if (item.title?.trim() && item.title.trim() !== profile.title) {
      profile.title = item.title.trim();
      const py = computePinyinFields(
        profile.title,
        profile.alias,
        profile.bookmarkPath,
        profile.bookmarkTitle,
      );
      profile.pinyinFull = py.pinyinFull;
      profile.pinyinAbbr = py.pinyinAbbr;
    }

    if (norm.rawQueryEntries.length > 0) {
      updateDomainParamStats(dp, norm.rawQueryEntries, profile.lastVisitAt);
    }

    changedProfiles.set(profile.normalizedUrl, profile);
    changedDomains.set(dp.domain, dp);
    if (profile.visitCount > newVisitTimes.length) {
      updatedProfiles += 1;
    }
  }

  if (changedProfiles.size > 0) {
    const list = Array.from(changedProfiles.values());
    await bulkPutUrlProfiles(list);
    for (const p of list) {
      cache.upsertProfile(p, settings.blockedDomains);
    }
  }
  if (changedDomains.size > 0) {
    const dList = Array.from(changedDomains.values());
    await bulkPutDomainProfiles(dList);
    for (const dp of dList) {
      cache.upsertDomainProfile(dp);
    }
  }

  await saveSettings({
    ...settings,
    lastHistorySyncAt: now,
  });

  return { addedProfiles, updatedProfiles, addedVisits };
}

/**
 * Re-imports Chrome history & bookmarks for domains whose SiteRule was just added/updated,
 * restoring previously collapsed identity params (e.g. `appName`) immediately.
 */
export async function reimportDomainsFromChrome(
  cache: HotIndexCache,
  settings: UserSettings,
  domainPatterns: string[],
  now = Date.now(),
): Promise<{ importedCount: number }> {
  if (domainPatterns.length === 0) return { importedCount: 0 };

  const existingProfiles = await getAllUrlProfiles();
  const profileMap = new Map<string, UrlProfile>(
    existingProfiles.map((p) => [p.normalizedUrl, p]),
  );

  const existingDomains = await getAllDomainProfiles();
  const domainMap = new Map<string, DomainProfile>(
    existingDomains.map((d) => [d.domain, d]),
  );

  let importedCount = 0;

  if (typeof chrome !== 'undefined' && chrome.history?.search) {
    const seenRawUrls = new Set<string>();
    const matchedItems: chrome.history.HistoryItem[] = [];

    for (const pattern of domainPatterns) {
      const hostPattern = parseDomainPattern(pattern)?.hostPattern ?? pattern;
      const searchText =
        hostPattern.includes('/') || hostPattern.includes('*')
          ? hostPattern.replace(/^\*\./, '').replace(/\*/g, '').split('/')[0]
          : hostPattern;
      try {
        const items = await chrome.history.search({
          text: searchText,
          startTime: 0,
          maxResults: 5_000,
        });
        for (const item of items) {
          if (!item.url || seenRawUrls.has(item.url)) continue;
          try {
            const parsedUrl = new URL(item.url);
            const host = parsedUrl.hostname.toLowerCase();
            const port = getEffectivePort(parsedUrl);
            if (!domainPatterns.some((pat) => matchDomainPattern(host, pat, port))) {
              continue;
            }
          } catch {
            continue;
          }
          seenRawUrls.add(item.url);
          matchedItems.push(item);
        }
      } catch {
        // Ignore history query failure
      }
    }

    const updatedProfiles = new Map<string, UrlProfile>();
    const updatedDomains = new Map<string, DomainProfile>();

    for (const item of matchedItems) {
      if (!item.url) continue;
      let domainHint: DomainProfile | undefined;
      try {
        domainHint = domainMap.get(new URL(item.url).hostname.toLowerCase());
      } catch {
        continue;
      }

      const norm = normalizeUrl(item.url, {
        siteRules: settings.siteRules,
        domainProfile: domainHint,
        blockedDomains: settings.blockedDomains,
        includeFileUrls: settings.includeFileUrls,
      });
      if (!norm) continue;

      const lastVisitAt = item.lastVisitTime ?? now;
      const visitCount = Math.max(1, item.visitCount ?? 1);
      const decayed = computeDecayedValue(
        visitCount,
        Math.max(0, now - lastVisitAt),
      );

      let dp = domainMap.get(norm.domain);
      if (!dp) {
        dp = {
          domain: norm.domain,
          visitCount: 0,
          decayedFreq: 0,
          lastVisitAt,
          paramStats: {},
        };
        domainMap.set(norm.domain, dp);
      }
      if (norm.rawQueryEntries.length > 0) {
        updateDomainParamStats(dp, norm.rawQueryEntries, lastVisitAt);
        updatedDomains.set(dp.domain, dp);
      }

      let profile = profileMap.get(norm.normalizedUrl);
      if (!profile) {
        const title = (item.title || '').trim();
        const py = computePinyinFields(title);
        profile = {
          normalizedUrl: norm.normalizedUrl,
          rawUrl: item.url,
          domain: norm.domain,
          appKey: norm.appKey,
          title,
          paramTokens: norm.paramTokens,
          pinyinFull: py.pinyinFull,
          pinyinAbbr: py.pinyinAbbr,
          visitCount,
          decayedFreq: decayed,
          lastVisitAt,
          firstVisitAt: lastVisitAt,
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
        addVisitHour(profile, lastVisitAt, Math.max(0.2, Math.min(decayed, 5)));
        profileMap.set(norm.normalizedUrl, profile);
        updatedProfiles.set(profile.normalizedUrl, profile);
        importedCount += 1;
      } else {
        // Ensure existing profile reflects the new appKey/paramTokens and merges any newly uncovered visits
        const prevAppKey = profile.appKey;
        const prevTokens = profile.paramTokens;
        profile.appKey = norm.appKey;
        profile.paramTokens = norm.paramTokens;
        if (lastVisitAt > profile.lastVisitAt) {
          profile.lastVisitAt = lastVisitAt;
          profile.rawUrl = item.url;
        }
        if (visitCount > profile.visitCount) {
          profile.visitCount = visitCount;
          profile.decayedFreq = Math.max(profile.decayedFreq, decayed);
        }
        if (
          prevAppKey !== profile.appKey ||
          prevTokens !== profile.paramTokens ||
          updatedProfiles.has(profile.normalizedUrl)
        ) {
          updatedProfiles.set(profile.normalizedUrl, profile);
        }
      }
    }

    if (updatedProfiles.size > 0) {
      await bulkPutUrlProfiles(Array.from(updatedProfiles.values()));
    }
    if (updatedDomains.size > 0) {
      await bulkPutDomainProfiles(Array.from(updatedDomains.values()));
    }
  }

  await syncBookmarksFromChrome(cache, settings, now);
  return { importedCount };
}
