import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  handleRuntimeRequest,
  resetBackgroundStateForTest,
} from '../src/background/index';
import { HotIndexCache } from '../src/engine/index-cache';
import { recommendUrls } from '../src/engine/recommender';
import {
  createEmptyHours,
  DEFAULT_SETTINGS,
  DEFAULT_WORK_MODE,
} from '../src/shared/constants';
import type {
  RecommendItem,
  UrlProfile,
  UserSettings,
  WorkModeSettings,
  WorkWhitelistSuggestion,
} from '../src/shared/types';
import { matchDomainPattern } from '../src/shared/site-rules';
import {
  isWithinWorkHours,
  suggestWorkWhitelistFromHistory,
} from '../src/shared/work-mode';
import {
  bulkPutUrlProfiles,
  closeDb,
  setDbNameForTest,
} from '../src/storage/db';
import {
  resetMemoryStorageForTest,
  saveSettings,
} from '../src/storage/settings';

function makeProfile(overrides: Partial<UrlProfile>): UrlProfile {
  return {
    normalizedUrl: overrides.normalizedUrl ?? 'https://example.com',
    rawUrl: overrides.rawUrl ?? overrides.normalizedUrl ?? 'https://example.com',
    domain: overrides.domain ?? 'example.com',
    appKey: overrides.appKey ?? overrides.domain ?? 'example.com',
    title: overrides.title ?? 'Example',
    paramTokens: overrides.paramTokens ?? '',
    pinyinFull: overrides.pinyinFull ?? 'example',
    pinyinAbbr: overrides.pinyinAbbr ?? 'e',
    visitCount: overrides.visitCount ?? 20,
    decayedFreq: overrides.decayedFreq ?? 20,
    lastVisitAt: overrides.lastVisitAt ?? Date.now(),
    firstVisitAt: overrides.firstVisitAt ?? Date.now() - 86_400_000,
    weekdayHours: overrides.weekdayHours ?? createEmptyHours(),
    weekendHours: overrides.weekendHours ?? createEmptyHours(),
    totalDwellMs: 120_000,
    avgDwellMs: 120_000,
    bounceCount: 0,
    isBookmarked: overrides.isBookmarked ?? false,
    isPinned: overrides.isPinned ?? false,
    isBlocked: false,
    selectedCount: 0,
    skipDecay: 0,
    ...overrides,
  };
}

describe('work hours & whitelist focus mode', () => {
  let dbIdx = 0;

  beforeEach(() => {
    dbIdx += 1;
    setDbNameForTest(`work_mode_db_${dbIdx}_${Date.now()}`);
    resetMemoryStorageForTest();
    resetBackgroundStateForTest();
  });

  afterEach(async () => {
    await closeDb();
  });

  it('evaluates multi-range work hours, day-of-week boundaries, and overnight ranges accurately', () => {
    const workMode: WorkModeSettings = {
      ...structuredClone(DEFAULT_WORK_MODE),
      enabled: true,
      days: [1, 2, 3, 4, 5],
      ranges: [
        { start: '09:00', end: '12:00' },
        { start: '13:30', end: '18:00' },
      ],
      whitelistDomains: ['github.com'],
      includeBookmarks: false,
    };

    // 2026-12-07 is Monday
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 8, 59).getTime())).toBe(false);
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 9, 0).getTime())).toBe(true);
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 11, 59).getTime())).toBe(true);
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 12, 0).getTime())).toBe(false);
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 13, 30).getTime())).toBe(true);
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 7, 18, 0).getTime())).toBe(false);
    // 2026-12-06 is Sunday
    expect(isWithinWorkHours(workMode, new Date(2026, 11, 6, 10, 0).getTime())).toBe(false);

    // Disabled mode always false
    expect(
      isWithinWorkHours({ ...workMode, enabled: false }, new Date(2026, 11, 7, 10, 0).getTime()),
    ).toBe(false);

    // Overnight shift (Friday 22:00 - 06:00)
    const overnight: WorkModeSettings = {
      ...structuredClone(DEFAULT_WORK_MODE),
      enabled: true,
      days: [5], // Friday
      ranges: [{ start: '22:00', end: '06:00' }],
      whitelistDomains: ['github.com'],
      includeBookmarks: false,
    };
    // 2026-12-11 is Friday, 2026-12-12 is Saturday
    expect(isWithinWorkHours(overnight, new Date(2026, 11, 11, 23, 0).getTime())).toBe(true);
    expect(isWithinWorkHours(overnight, new Date(2026, 11, 12, 2, 0).getTime())).toBe(true);
    expect(isWithinWorkHours(overnight, new Date(2026, 11, 12, 7, 0).getTime())).toBe(false);
  });

  it('strictly restricts both search and zero-input recommendations during work hours and honors includeBookmarks', () => {
    const monday10 = new Date(2026, 11, 7, 10, 0).getTime();
    const monday20 = new Date(2026, 11, 7, 20, 0).getTime();

    const gh = makeProfile({
      normalizedUrl: 'https://github.com/org/repo',
      domain: 'github.com',
      title: 'GitHub Repo',
      decayedFreq: 15,
      lastVisitAt: monday10,
    });
    const feishu = makeProfile({
      normalizedUrl: 'https://docs.feishu.cn/home',
      domain: 'docs.feishu.cn',
      title: '飞书文档',
      decayedFreq: 12,
      lastVisitAt: monday10,
    });
    const bookmarkedBlog = makeProfile({
      normalizedUrl: 'https://techblog.dev/post',
      domain: 'techblog.dev',
      title: 'Tech Blog Post',
      isBookmarked: true,
      decayedFreq: 30,
      lastVisitAt: monday10,
    });
    const biliPinned = makeProfile({
      normalizedUrl: 'https://www.bilibili.com',
      domain: 'www.bilibili.com',
      title: 'Bilibili Video',
      isPinned: true,
      isBookmarked: false,
      decayedFreq: 80,
      lastVisitAt: monday10,
    });

    const cache = new HotIndexCache();
    cache.loadDirect(
      [gh, feishu, bookmarkedBlog, biliPinned],
      [
        {
          id: 'domain:github.com::https://www.bilibili.com',
          fromLevel: 'domain',
          fromKey: 'github.com',
          toUrl: 'https://www.bilibili.com',
          weight: 20,
          lastTransitionAt: monday10,
        },
      ],
      [
        {
          id: 'b::https://www.bilibili.com',
          queryPrefix: 'b',
          normalizedUrl: 'https://www.bilibili.com',
          selectWeight: 10,
          lastSelectedAt: monday10,
        },
      ],
    );

    const strictSettings: UserSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      workMode: {
        ...structuredClone(DEFAULT_WORK_MODE),
        enabled: true,
        days: [1, 2, 3, 4, 5],
        ranges: [{ start: '09:00', end: '18:00' }],
        whitelistDomains: ['github.com', '*.feishu.cn'],
        includeBookmarks: false,
      },
    };

    // 1. During work hours (includeBookmarks = false): zero-input returns ONLY github & feishu
    const zeroWork = recommendUrls(
      cache,
      '',
      { now: monday10, activeDomain: 'github.com', limit: 8 },
      strictSettings,
    );
    expect(zeroWork.map((r) => r.profile.domain).sort()).toEqual([
      'docs.feishu.cn',
      'github.com',
    ]);

    // 2. Searching directly for "bilibili" or "b" (even with query_feedback & pin!) returns 0 results
    const searchBili = recommendUrls(
      cache,
      'bilibili',
      { now: monday10, limit: 8 },
      strictSettings,
    );
    expect(searchBili.length).toBe(0);

    const searchBlog = recommendUrls(
      cache,
      'techblog',
      { now: monday10, limit: 8 },
      strictSettings,
    );
    expect(searchBlog.length).toBe(0);

    // 3. With includeBookmarks = true: bookmarked techblog.dev is allowed, non-bookmarked bilibili still blocked
    const withBookmarks: UserSettings = {
      ...strictSettings,
      workMode: { ...strictSettings.workMode, includeBookmarks: true },
    };
    const zeroWithBm = recommendUrls(
      cache,
      '',
      { now: monday10, limit: 8 },
      withBookmarks,
    );
    expect(zeroWithBm.map((r) => r.profile.domain).sort()).toEqual([
      'docs.feishu.cn',
      'github.com',
      'techblog.dev',
    ]);
    expect(
      recommendUrls(cache, 'techblog', { now: monday10, limit: 8 }, withBookmarks).length,
    ).toBe(1);
    expect(
      recommendUrls(cache, 'bilibili', { now: monday10, limit: 8 }, withBookmarks).length,
    ).toBe(0);

    // 4. Outside work hours (Monday 20:00): all 4 sites return normally including bilibili
    const zeroAfterWork = recommendUrls(
      cache,
      '',
      { now: monday20, limit: 8 },
      strictSettings,
    );
    expect(zeroAfterWork.length).toBe(4);
    expect(zeroAfterWork[0].profile.domain).toBe('www.bilibili.com');
  });

  it('exposes workModeActive via RECOMMEND runtime message and supports ADD_WORK_WHITELIST_DOMAIN', async () => {
    const monday10 = new Date(2026, 11, 7, 10, 0).getTime();
    const monday20 = new Date(2026, 11, 7, 20, 0).getTime();

    await saveSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      workMode: {
        ...structuredClone(DEFAULT_WORK_MODE),
        enabled: true,
        days: [1, 2, 3, 4, 5],
        ranges: [{ start: '09:00', end: '18:00' }],
        whitelistDomains: ['github.com'],
        includeBookmarks: false,
      },
    });

    await bulkPutUrlProfiles([
      makeProfile({
        normalizedUrl: 'https://github.com/org/app',
        domain: 'github.com',
        title: 'GitHub',
        lastVisitAt: monday10,
      }),
      makeProfile({
        normalizedUrl: 'https://jira.corp.com/board',
        domain: 'jira.corp.com',
        title: 'Jira Board',
        lastVisitAt: monday10,
      }),
    ]);

    const resWork = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'jira',
      overrideNow: monday10,
    })) as { items: RecommendItem[]; workModeActive: boolean };
    expect(resWork.workModeActive).toBe(true);
    expect(resWork.items.length).toBe(0);

    // Add jira.corp.com to work whitelist -> immediately searchable during work hours
    await handleRuntimeRequest({
      type: 'ADD_WORK_WHITELIST_DOMAIN',
      domain: 'jira.corp.com',
    });

    const resAfterAdd = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'jira',
      overrideNow: monday10,
    })) as { items: RecommendItem[]; workModeActive: boolean };
    expect(resAfterAdd.workModeActive).toBe(true);
    expect(resAfterAdd.items.length).toBe(1);

    const resOffWork = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: '',
      overrideNow: monday20,
    })) as { items: RecommendItem[]; workModeActive: boolean };
    expect(resOffWork.workModeActive).toBe(false);
    expect(resOffWork.items.length).toBe(2);
  });

  it('mines high-confidence work domains from history, excludes leisure/bounce sites, and respects user dismissals', async () => {
    const now = new Date(2026, 11, 7, 10, 0).getTime();

    const makeTimedProfile = (params: {
      url: string;
      domain: string;
      visits: number;
      workHourVisits: number;
      offHourVisits: number;
      avgDwellMs?: number;
      bounceCount?: number;
    }): UrlProfile => {
      const weekdayHours = createEmptyHours();
      const weekendHours = createEmptyHours();
      weekdayHours[10] = params.workHourVisits;
      weekdayHours[22] = Math.floor(params.offHourVisits / 2);
      weekendHours[21] = Math.ceil(params.offHourVisits / 2);
      return makeProfile({
        normalizedUrl: params.url,
        domain: params.domain,
        visitCount: params.visits,
        decayedFreq: params.visits,
        weekdayHours,
        weekendHours,
        avgDwellMs: params.avgDwellMs ?? 90_000,
        totalDwellMs: (params.avgDwellMs ?? 90_000) * params.visits,
        bounceCount: params.bounceCount ?? 0,
        lastVisitAt: now,
      });
    };

    const profiles: UrlProfile[] = [
      // Strong work domain: 90% during work hours
      makeTimedProfile({
        url: 'https://jira.corp.com/sprint',
        domain: 'jira.corp.com',
        visits: 25,
        workHourVisits: 22,
        offHourVisits: 3,
      }),
      // Strong work domain #2
      makeTimedProfile({
        url: 'https://console.corp.com/?app=order',
        domain: 'console.corp.com',
        visits: 18,
        workHourVisits: 17,
        offHourVisits: 1,
      }),
      // Leisure domain: mostly night/weekend (15% work hours) -> must NOT be suggested
      makeTimedProfile({
        url: 'https://www.bilibili.com/video/1',
        domain: 'www.bilibili.com',
        visits: 40,
        workHourVisits: 4,
        offHourVisits: 36,
      }),
      // Bounce-only redirect site -> must NOT be suggested
      makeTimedProfile({
        url: 'https://jump.corp.com/go',
        domain: 'jump.corp.com',
        visits: 10,
        workHourVisits: 10,
        offHourVisits: 0,
        avgDwellMs: 1_200,
        bounceCount: 9,
      }),
    ];

    const initialWorkMode: WorkModeSettings = {
      ...structuredClone(DEFAULT_WORK_MODE),
      enabled: true,
      whitelistDomains: [],
      autoMaintainWhitelist: true,
    };

    // 1. Pure suggestion function
    const suggestions = suggestWorkWhitelistFromHistory(profiles, initialWorkMode);
    expect(suggestions.map((s) => s.domain).sort()).toEqual([
      'console.corp.com',
      'jira.corp.com',
    ]);
    expect(suggestions.every((s) => s.isHighConfidence)).toBe(true);

    // 2. End-to-end SYNC_WORK_WHITELIST_FROM_HISTORY
    await saveSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      workMode: initialWorkMode,
    });
    await bulkPutUrlProfiles(profiles);

    const syncRes = (await handleRuntimeRequest({
      type: 'SYNC_WORK_WHITELIST_FROM_HISTORY',
    })) as { ok: boolean; addedDomains: string[]; settings: UserSettings };
    expect(syncRes.ok).toBe(true);
    expect(syncRes.addedDomains.sort()).toEqual([
      'console.corp.com',
      'jira.corp.com',
    ]);
    expect(syncRes.settings.workMode.whitelistDomains).not.toContain(
      'www.bilibili.com',
    );
    expect(syncRes.settings.workMode.autoAddedWhitelistDomains.sort()).toEqual([
      'console.corp.com',
      'jira.corp.com',
    ]);

    // 3. Dismiss jira.corp.com -> subsequent sync must NEVER re-add it
    await handleRuntimeRequest({
      type: 'DISMISS_WORK_WHITELIST_DOMAIN',
      domain: 'jira.corp.com',
    });

    const syncAfterDismiss = (await handleRuntimeRequest({
      type: 'SYNC_WORK_WHITELIST_FROM_HISTORY',
    })) as { ok: boolean; addedDomains: string[]; settings: UserSettings };
    expect(syncAfterDismiss.addedDomains).toEqual([]);
    expect(syncAfterDismiss.settings.workMode.whitelistDomains).not.toContain(
      'jira.corp.com',
    );

    const suggAfterDismiss = (await handleRuntimeRequest({
      type: 'GET_WORK_WHITELIST_SUGGESTIONS',
    })) as { suggestions: WorkWhitelistSuggestion[] };
    expect(
      suggAfterDismiss.suggestions.some((s) => s.domain === 'jira.corp.com'),
    ).toBe(false);

    // 4. Re-adding manually clears dismissal
    const reAddRes = (await handleRuntimeRequest({
      type: 'ADD_WORK_WHITELIST_DOMAIN',
      domain: 'jira.corp.com',
    })) as { ok: boolean; settings: UserSettings };
    expect(reAddRes.settings.workMode.whitelistDomains).toContain('jira.corp.com');
    expect(
      reAddRes.settings.workMode.dismissedWhitelistDomains,
    ).not.toContain('jira.corp.com');
  });

  it('supports IPv4 CIDR subnets (10.0.0.0/8, 192.168.0.0/16, 172.16.0.0/12) and wildcard shorthands (10.*, 192.168.*) in work whitelist & history dedup', () => {
    // CIDR exact boundary checks
    expect(matchDomainPattern('10.23.45.67', '10.0.0.0/8')).toBe(true);
    expect(matchDomainPattern('11.23.45.67', '10.0.0.0/8')).toBe(false);
    expect(matchDomainPattern('100.64.1.1', '10.0.0.0/8')).toBe(false);

    expect(matchDomainPattern('192.168.10.5', '192.168.0.0/16')).toBe(true);
    expect(matchDomainPattern('192.169.10.5', '192.168.0.0/16')).toBe(false);

    expect(matchDomainPattern('172.16.0.1', '172.16.0.0/12')).toBe(true);
    expect(matchDomainPattern('172.31.255.254', '172.16.0.0/12')).toBe(true);
    expect(matchDomainPattern('172.32.0.1', '172.16.0.0/12')).toBe(false);

    expect(matchDomainPattern('10.20.30.40', '10.20.30.0/24')).toBe(true);
    expect(matchDomainPattern('10.20.31.40', '10.20.30.0/24')).toBe(false);

    // Wildcard shorthand checks
    expect(matchDomainPattern('10.1.2.3', '10.*')).toBe(true);
    expect(matchDomainPattern('100.1.2.3', '10.*')).toBe(false);
    expect(matchDomainPattern('192.168.1.99', '192.168.*')).toBe(true);
    expect(matchDomainPattern('192.168.1.99', '192.168.')).toBe(true);
    expect(matchDomainPattern('10.2.3.4', '10.2.3.*')).toBe(true);
    expect(matchDomainPattern('10.2.4.4', '10.2.3.*')).toBe(false);

    // Work mode recommendation + history suggestion dedup with subnet rules
    const monday10 = new Date(2026, 11, 7, 10, 0).getTime();
    const wdHours = createEmptyHours();
    wdHours[10] = 20;

    const internal10 = makeProfile({
      normalizedUrl: 'http://10.20.30.40:8080/dashboard',
      domain: '10.20.30.40',
      title: '内网监控 10段',
      weekdayHours: wdHours,
      visitCount: 20,
      decayedFreq: 20,
      lastVisitAt: monday10,
    });
    const internal192 = makeProfile({
      normalizedUrl: 'http://192.168.1.50/admin',
      domain: '192.168.1.50',
      title: '测试环境 192.168段',
      weekdayHours: wdHours,
      visitCount: 15,
      decayedFreq: 15,
      lastVisitAt: monday10,
    });
    const externalSite = makeProfile({
      normalizedUrl: 'https://www.bilibili.com',
      domain: 'www.bilibili.com',
      title: 'Bilibili',
      weekdayHours: wdHours,
      visitCount: 30,
      decayedFreq: 30,
      lastVisitAt: monday10,
    });

    const settings: UserSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      workMode: {
        ...structuredClone(DEFAULT_WORK_MODE),
        enabled: true,
        whitelistDomains: ['10.0.0.0/8', '192.168.*'],
        includeBookmarks: false,
      },
    };

    const cache = new HotIndexCache();
    cache.loadDirect([internal10, internal192, externalSite], [], []);

    const results = recommendUrls(cache, '', { now: monday10, limit: 8 }, settings);
    expect(results.map((r) => r.profile.domain).sort()).toEqual([
      '10.20.30.40',
      '192.168.1.50',
    ]);

    // History suggestions should NOT redundantly suggest IPs already covered by 10.0.0.0/8 or 192.168.*
    const suggestions = suggestWorkWhitelistFromHistory(
      [internal10, internal192],
      settings.workMode,
    );
    expect(suggestions.length).toBe(0);
  });
});
