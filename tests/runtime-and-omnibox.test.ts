import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  handleRuntimeRequest,
  reapplySiteRules,
  resetBackgroundStateForTest,
} from '../src/background/index';
import { formatOmniboxDescription } from '../src/background/omnibox';
import { createEmptyHours, DEFAULT_SETTINGS } from '../src/shared/constants';
import { formatSmartUrlDisplay } from '../src/shared/url-display';
import type { RecommendItem, UrlProfile, UserSettings } from '../src/shared/types';
import {
  bulkPutDomainProfiles,
  bulkPutUrlProfiles,
  closeDb,
  getAllUrlProfiles,
  setDbNameForTest,
} from '../src/storage/db';
import { resetMemoryStorageForTest, saveSettings } from '../src/storage/settings';

let testSeq = 0;

function makeRawProfile(overrides: Partial<UrlProfile>): UrlProfile {
  return {
    normalizedUrl: overrides.normalizedUrl ?? 'https://console.corp.com/?app=order&tab=deploy',
    rawUrl: overrides.rawUrl ?? overrides.normalizedUrl ?? 'https://console.corp.com/?app=order&tab=deploy',
    domain: overrides.domain ?? 'console.corp.com',
    appKey: overrides.appKey ?? overrides.domain ?? 'console.corp.com',
    title: overrides.title ?? '运维控制台',
    alias: overrides.alias,
    paramTokens: overrides.paramTokens ?? 'app order tab deploy',
    pinyinFull: overrides.pinyinFull ?? 'yunweikongzhitai',
    pinyinAbbr: overrides.pinyinAbbr ?? 'ywkzt',
    visitCount: overrides.visitCount ?? 5,
    decayedFreq: overrides.decayedFreq ?? 5,
    lastVisitAt: overrides.lastVisitAt ?? Date.now(),
    firstVisitAt: overrides.firstVisitAt ?? Date.now() - 86_400_000,
    weekdayHours: overrides.weekdayHours ?? createEmptyHours(),
    weekendHours: overrides.weekendHours ?? createEmptyHours(),
    totalDwellMs: overrides.totalDwellMs ?? 60_000,
    avgDwellMs: overrides.avgDwellMs ?? 60_000,
    bounceCount: overrides.bounceCount ?? 0,
    isBookmarked: overrides.isBookmarked ?? false,
    isPinned: overrides.isPinned ?? false,
    isBlocked: overrides.isBlocked ?? false,
    selectedCount: overrides.selectedCount ?? 0,
    skipDecay: overrides.skipDecay ?? 0,
  };
}

describe('omnibox formatting, runtime handlers, site-rule re-application & manifest audit', () => {
  beforeEach(() => {
    testSeq += 1;
    setDbNameForTest(`runtime_test_db_${testSeq}_${Date.now()}`);
    resetMemoryStorageForTest();
    resetBackgroundStateForTest();
  });

  afterEach(async () => {
    await closeDb();
    if ('chrome' in globalThis) {
      delete (globalThis as Record<string, unknown>).chrome;
    }
  });

  it('formats omnibox descriptions with XML escaping, match highlight, alias, and diffBadge', () => {
    const item: RecommendItem = {
      profile: makeRawProfile({
        title: 'R&D <Console> "Prod"',
        alias: '订单监控',
      }),
      score: 0.92,
      reason: '工作日 10 点高频',
      diffBadge: '?app=order&tab=deploy',
      matchType: 'param_token',
    };

    const desc = formatOmniboxDescription(item, 'deploy');
    expect(desc).toContain('&amp;');
    expect(desc).toContain('&lt;Console&gt;');
    expect(desc).toContain('&quot;Prod&quot;');
    expect(desc).toContain('订单监控');
    expect(desc).toContain('<match>deploy</match>');
    expect(desc).toContain('工作日 10 点高频');
  });

  it('reapplies updated siteRules to merge fragmented profiles and recompute appKey', async () => {
    const now = Date.now();
    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: 'https://paas.corp.com/?app=order&tab=deploy&page=1',
        rawUrl: 'https://paas.corp.com/?app=order&tab=deploy&page=1',
        domain: 'paas.corp.com',
        appKey: 'paas.corp.com',
        visitCount: 4,
        decayedFreq: 4,
        lastVisitAt: now - 10_000,
      }),
      makeRawProfile({
        normalizedUrl: 'https://paas.corp.com/?app=order&tab=deploy&page=2',
        rawUrl: 'https://paas.corp.com/?app=order&tab=deploy&page=2',
        domain: 'paas.corp.com',
        appKey: 'paas.corp.com',
        visitCount: 6,
        decayedFreq: 6,
        lastVisitAt: now,
        alias: '订单发布',
      }),
    ]);

    const nextSettings: UserSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      siteRules: [
        ...DEFAULT_SETTINGS.siteRules,
        {
          domainPattern: 'paas.corp.com',
          keepParams: ['app', 'tab'],
          dropParams: ['page'],
          appKeyParams: ['app'],
          exemptDomainCap: true,
        },
      ],
    };

    const result = await reapplySiteRules(nextSettings);
    expect(result.merged).toBe(1);

    const profiles = await getAllUrlProfiles();
    expect(profiles.length).toBe(1);
    expect(profiles[0].normalizedUrl).toBe('https://paas.corp.com/?app=order&tab=deploy');
    expect(profiles[0].appKey).toBe('paas.corp.com::app=order');
    expect(profiles[0].visitCount).toBe(10);
    expect(profiles[0].alias).toBe('订单发布');
  });

  it('routes runtime messages for pin, alias, block/unblock, workspace marking, and debug scoring', async () => {
    await saveSettings(structuredClone(DEFAULT_SETTINGS));
    const url = 'https://console.corp.com/?app=order&tab=deploy';
    await bulkPutUrlProfiles([makeRawProfile({ normalizedUrl: url, rawUrl: url })]);

    // Pin & Alias
    const pinRes = (await handleRuntimeRequest({
      type: 'TOGGLE_PIN',
      normalizedUrl: url,
    })) as { ok: boolean; isPinned: boolean };
    expect(pinRes.ok).toBe(true);
    expect(pinRes.isPinned).toBe(true);

    const aliasRes = (await handleRuntimeRequest({
      type: 'SET_ALIAS',
      normalizedUrl: url,
      alias: '订单发布',
    })) as { ok: boolean; alias: string };
    expect(aliasRes.ok).toBe(true);

    // Search via alias pinyin with debug breakdown
    const recRes = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'ddfb',
      includeDebug: true,
    })) as { items: RecommendItem[] };
    expect(recRes.items.length).toBe(1);
    expect(recRes.items[0].profile.alias).toBe('订单发布');
    expect(recRes.items[0].breakdown).toBeDefined();

    // Mark workspace domain
    await handleRuntimeRequest({
      type: 'MARK_WORKSPACE_DOMAIN',
      domain: 'console.corp.com',
      sampleUrl: url,
    });
    const settingsRes = (await handleRuntimeRequest({
      type: 'GET_SETTINGS',
    })) as { settings: UserSettings };
    expect(
      settingsRes.settings.siteRules.some(
        (r) => r.domainPattern === 'console.corp.com' && r.exemptDomainCap,
      ),
    ).toBe(true);

    // Block -> invisible -> Unblock -> visible again
    await handleRuntimeRequest({ type: 'BLOCK_URL', normalizedUrl: url });
    const afterBlock = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'ddfb',
    })) as { items: RecommendItem[] };
    expect(afterBlock.items.length).toBe(0);

    await handleRuntimeRequest({ type: 'UNBLOCK_URL', normalizedUrl: url });
    const afterUnblock = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'ddfb',
    })) as { items: RecommendItem[] };
    expect(afterUnblock.items.length).toBe(1);
  });

  it('audits manifest.json for minimal permissions, MV3 compliance, and zero host/content script injection', () => {
    const manifestPath = path.resolve(process.cwd(), 'public/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<
      string,
      unknown
    >;

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.content_scripts).toBeUndefined();

    const perms = manifest.permissions as string[];
    expect(perms).not.toContain('<all_urls>');
    expect(perms).toEqual(
      expect.arrayContaining([
        'history',
        'tabs',
        'webNavigation',
        'storage',
        'bookmarks',
        'idle',
      ]),
    );
  });

  it('boosts domain root main-site entry using domain_profiles and exposes heuristic param insights', async () => {
    const now = Date.now();
    await saveSettings(structuredClone(DEFAULT_SETTINGS));

    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: 'https://portal.corp.com',
        rawUrl: 'https://portal.corp.com/',
        domain: 'portal.corp.com',
        appKey: 'portal.corp.com',
        title: 'Portal Home',
        visitCount: 2,
        decayedFreq: 2,
        lastVisitAt: now,
      }),
      makeRawProfile({
        normalizedUrl: 'https://other.corp.com',
        rawUrl: 'https://other.corp.com/',
        domain: 'other.corp.com',
        appKey: 'other.corp.com',
        title: 'Other Home',
        visitCount: 2,
        decayedFreq: 2,
        lastVisitAt: now,
      }),
    ]);

    await bulkPutDomainProfiles([
      {
        domain: 'portal.corp.com',
        visitCount: 80,
        decayedFreq: 60,
        lastVisitAt: now,
        paramStats: {
          tab: {
            totalSeen: 20,
            uniqueValues: ['overview', 'deploy', 'logs'],
            overflowed: false,
            lastUpdatedAt: now,
          },
          cursor: {
            totalSeen: 12,
            uniqueValues: Array.from({ length: 12 }, (_, i) => `c${i}`),
            overflowed: false,
            lastUpdatedAt: now,
          },
        },
      },
    ]);

    const rec = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: '',
      limit: 5,
    })) as { items: RecommendItem[] };

    expect(rec.items[0].profile.normalizedUrl).toBe('https://portal.corp.com');
    expect(rec.items[0].score).toBeGreaterThan(rec.items[1].score);

    const insRes = (await handleRuntimeRequest({
      type: 'LIST_DOMAIN_PARAM_INSIGHTS',
    })) as {
      insights: Array<{
        domain: string;
        params: Array<{ key: string; classification: string }>;
      }>;
    };
    expect(insRes.insights.length).toBe(1);
    expect(insRes.insights[0].domain).toBe('portal.corp.com');
    const tabParam = insRes.insights[0].params.find((p) => p.key === 'tab');
    const cursorParam = insRes.insights[0].params.find((p) => p.key === 'cursor');
    expect(tabParam?.classification).toBe('identity');
    expect(cursorParam?.classification).toBe('ephemeral');
  });

  it('never records selection, query feedback, or weight adaptation from incognito windows', async () => {
    await saveSettings(structuredClone(DEFAULT_SETTINGS));
    const url = 'https://console.corp.com/?app=order&tab=deploy';
    await bulkPutUrlProfiles([makeRawProfile({ normalizedUrl: url, rawUrl: url })]);

    const res = (await handleRuntimeRequest(
      {
        type: 'RECORD_SELECTION',
        query: 'deploy',
        selectedUrl: url,
        shownTopUrls: [url],
      },
      { incognito: true },
    )) as { ok: boolean; skippedIncognito?: boolean };

    expect(res.ok).toBe(true);
    expect(res.skippedIncognito).toBe(true);

    const profiles = await getAllUrlProfiles();
    expect(profiles[0].selectedCount).toBe(0);
  });

  it('searches open tabs (including un-cached ephemeral tabs & pinyin), prioritizes them, isolates incognito tabs, and tags omnibox description', async () => {
    await saveSettings(structuredClone(DEFAULT_SETTINGS));
    const existingUrl = 'https://console.corp.com/?app=order&tab=deploy';
    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: existingUrl,
        rawUrl: existingUrl,
        title: '订单发布台',
      }),
    ]);

    // Mock Chrome tabs: 1 matching cached profile, 1 brand-new ephemeral open tab (not in DB), 1 incognito tab
    (globalThis as Record<string, unknown>).chrome = {
      tabs: {
        query: async (q: { active?: boolean; currentWindow?: boolean }) => {
          if (q.active && q.currentWindow) {
            return [
              {
                id: 1,
                windowId: 100,
                url: 'https://github.com',
                title: 'GitHub',
                incognito: false,
              },
            ];
          }
          return [
            {
              id: 1,
              windowId: 100,
              url: 'https://github.com',
              title: 'GitHub',
              incognito: false,
            },
            {
              id: 42,
              windowId: 100,
              url: existingUrl,
              title: '订单发布台',
              incognito: false,
            },
            {
              id: 77,
              windowId: 101,
              url: 'http://10.8.8.8:8080/live-metrics',
              title: '实时集群监控面板',
              incognito: false,
            },
            {
              id: 99,
              windowId: 200,
              url: 'https://secret.incognito.dev/live-metrics',
              title: '私密实时集群监控面板',
              incognito: true,
            },
          ];
        },
      },
    };

    // 1. Search cached open tab -> carries openTab metadata (tabId=42) without duplicating entry
    const cachedHit = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'deploy',
    })) as { items: RecommendItem[] };
    expect(cachedHit.items.length).toBe(1);
    expect(cachedHit.items[0].openTab?.tabId).toBe(42);
    expect(cachedHit.items[0].openTab?.windowId).toBe(100);
    expect(cachedHit.items[0].reason).toBe('已打开标签');

    const omniDesc = formatOmniboxDescription(cachedHit.items[0], 'deploy');
    expect(omniDesc).toContain('[已打开]');

    // 2. Search ephemeral un-cached open tab via Chinese pinyin ("ssjq") -> found, while incognito tab is strictly excluded!
    const ephemeralHit = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'ssjq',
    })) as { items: RecommendItem[] };
    expect(ephemeralHit.items.length).toBe(1);
    expect(ephemeralHit.items[0].openTab?.tabId).toBe(77);
    expect(ephemeralHit.items[0].openTab?.windowId).toBe(101);
    expect(ephemeralHit.items[0].profile.normalizedUrl).toBe(
      'http://10.8.8.8:8080/live-metrics',
    );
  });

  it('keeps matched URL path/query segments visible even in long URLs (e.g. portal.example.com/.../analytics)', () => {
    const longUrl =
      'https://portal.example.com/workspace/portal/v2/apps/redirect/section/analytics/dashboard?env=prod';
    const formatted = formatSmartUrlDisplay(longUrl, 'analytics', 58);

    expect(formatted.startsWith('portal.example.com/')).toBe(true);
    expect(formatted).toContain('analytics');
    expect(formatted.length).toBeLessThanOrEqual(62);

    const shortUrl = 'https://portal.example.com/app/analytics';
    expect(formatSmartUrlDisplay(shortUrl, 'analytics', 68)).toBe(
      'portal.example.com/app/analytics',
    );

    const omni = formatOmniboxDescription(
      {
        profile: makeRawProfile({
          normalizedUrl: longUrl,
          rawUrl: longUrl,
          domain: 'portal.example.com',
          title: 'Workspace Portal',
        }),
        score: 0.9,
        reason: '已打开标签',
        matchType: 'url_substring',
      },
      'analytics',
    );
    expect(omni).toContain('<match>analytics</match>');
  });

  it('immediately re-imports affected domain history when saving a new SiteRule so appName becomes searchable right away', async () => {
    const now = Date.now();
    await saveSettings(structuredClone(DEFAULT_SETTINGS));

    // Suppose before adding the rule, console.example.com had been collapsed into a single profile without appName
    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: 'https://console.example.com/console',
        rawUrl: 'https://console.example.com/console',
        domain: 'console.example.com',
        title: 'Cloud Console',
        paramTokens: 'console',
      }),
    ]);

    // Chrome history still holds all raw URLs with distinct appName values (both query and hash-query)
    (globalThis as Record<string, unknown>).chrome = {
      history: {
        search: async () => [
          {
            id: 'h1',
            url: 'https://console.example.com/console?appName=shop-order&page=2',
            title: 'Cloud Console',
            visitCount: 8,
            lastVisitTime: now - 10_000,
          },
          {
            id: 'h2',
            url: 'https://console.example.com/#/portal?appName=shop-billing&t=999',
            title: 'Cloud Console',
            visitCount: 6,
            lastVisitTime: now,
          },
        ],
      },
      bookmarks: {
        getTree: async () => [],
      },
    };

    const nextSettings: UserSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      siteRules: [
        ...DEFAULT_SETTINGS.siteRules,
        {
          domainPattern: 'console.example.com',
          keepParams: ['appName'],
          dropParams: ['page', 't'],
          appKeyParams: ['appName'],
          exemptDomainCap: true,
        },
      ],
    };

    await handleRuntimeRequest({ type: 'SAVE_SETTINGS', settings: nextSettings });

    // Immediately searchable by appName values without needing manual re-bootstrap!
    const orderHits = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'shop-order',
    })) as { items: RecommendItem[] };
    expect(orderHits.items.length).toBe(1);
    expect(orderHits.items[0].profile.normalizedUrl).toBe(
      'https://console.example.com/console?appName=shop-order',
    );

    const billingHits = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'shop-billing',
    })) as { items: RecommendItem[] };
    expect(billingHits.items.length).toBe(1);
    expect(billingHits.items[0].profile.normalizedUrl).toBe(
      'https://console.example.com/#/portal?appName=shop-billing',
    );
  });

  it('finds open tabs by live tab title ("部署详情" / "bsxq") even when cached title is stale, multiple tabs normalize identically, or URL carries SSO params, and reports Work Mode hidden domains', async () => {
    const monday10 = new Date(2026, 11, 7, 10, 0).getTime();
    await saveSettings(structuredClone(DEFAULT_SETTINGS));

    // Cached profile has stale generic title "运维控制台", NOT "部署详情"!
    const sharedUrl = 'https://devops.example.com/deploy';
    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: sharedUrl,
        rawUrl: sharedUrl,
        domain: 'devops.example.com',
        title: '运维控制台',
        pinyinFull: 'yunweikongzhitai',
        pinyinAbbr: 'ywkzt',
      }),
    ]);

    (globalThis as Record<string, unknown>).chrome = {
      tabs: {
        query: async (q: { active?: boolean; currentWindow?: boolean }) => {
          if (q.active && q.currentWindow) {
            return [
              {
                id: 1,
                windowId: 1,
                url: 'https://devops.example.com/deploy?t=111',
                title: '应用列表',
                incognito: false,
              },
            ];
          }
          return [
            {
              id: 1,
              windowId: 1,
              url: 'https://devops.example.com/deploy?t=111',
              title: '应用列表',
              incognito: false,
            },
            {
              id: 2,
              windowId: 1,
              url: 'https://devops.example.com/deploy?t=222',
              title: '部署详情',
              incognito: false,
            },
            {
              id: 3,
              windowId: 1,
              url: 'https://sso-app.example.com/release?code=abc&state=xyz',
              title: '灰度部署详情',
              incognito: false,
            },
          ];
        },
      },
    };

    // 1. Search "部署详情" -> finds BOTH tab 2 (despite stale cached title & duplicate normalizedUrl) and tab 3 (despite post-SSO params)
    const cnHits = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: '部署详情',
      overrideNow: monday10,
    })) as { items: RecommendItem[] };
    expect(cnHits.items.map((x) => x.openTab?.tabId).sort()).toEqual([2, 3]);

    // 2. Search pinyin "bsxq" -> also finds live title "部署详情"
    const pyHits = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: 'bsxq',
      overrideNow: monday10,
    })) as { items: RecommendItem[] };
    expect(pyHits.items.some((x) => x.openTab?.tabId === 2)).toBe(true);

    // 3. With Work Mode enabled excluding devops.example.com, workModeHiddenDomains reports it cleanly
    await handleRuntimeRequest({
      type: 'SAVE_SETTINGS',
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        workMode: {
          ...structuredClone(DEFAULT_SETTINGS.workMode),
          enabled: true,
          whitelistDomains: ['github.com'],
          includeBookmarks: false,
        },
      },
    });
    const workHiddenRes = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: '部署详情',
      overrideNow: monday10,
    })) as {
      items: RecommendItem[];
      workModeActive: boolean;
      workModeHiddenDomains: string[];
    };
    expect(workHiddenRes.workModeActive).toBe(true);
    expect(workHiddenRes.items.length).toBe(0);
    expect(workHiddenRes.workModeHiddenDomains).toContain('devops.example.com');
  });

  it('supports dedicated "tabs" mode with MRU ordering, current-tab-last, pure open-tab filtering, internal chrome:// tabs, and Work Mode bypass', async () => {
    const monday10 = new Date(2026, 11, 7, 10, 0).getTime();
    await saveSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      workMode: {
        ...structuredClone(DEFAULT_SETTINGS.workMode),
        enabled: true,
        whitelistDomains: ['github.com'],
        includeBookmarks: false,
      },
    });

    // High-frequency closed history page that must NOT appear in "tabs" mode
    await bulkPutUrlProfiles([
      makeRawProfile({
        normalizedUrl: 'https://github.com/org/closed-deploy-repo',
        rawUrl: 'https://github.com/org/closed-deploy-repo',
        domain: 'github.com',
        title: '历史已关闭部署仓库',
        pinyinFull: 'lishiyiguanbibushucangku',
        pinyinAbbr: 'lsygbbsck',
        visitCount: 200,
        decayedFreq: 180,
      }),
    ]);

    (globalThis as Record<string, unknown>).chrome = {
      tabs: {
        query: async (q: {
          active?: boolean;
          currentWindow?: boolean;
          lastFocusedWindow?: boolean;
        }) => {
          const currentTab = {
            id: 10,
            windowId: 1,
            index: 0,
            url: 'https://github.com/current',
            title: 'Current Repo',
            incognito: false,
            lastAccessed: monday10,
          };
          if (q.active && (q.lastFocusedWindow || q.currentWindow)) {
            return [currentTab];
          }
          return [
            currentTab,
            {
              id: 11,
              windowId: 1,
              index: 1,
              url: 'https://news.example.com/article',
              title: '非白名单资讯页',
              incognito: false,
              lastAccessed: monday10 - 5_000, // Most recently accessed non-current tab!
            },
            {
              id: 12,
              windowId: 2,
              index: 0,
              url: 'https://devops.corp.com/deploy',
              title: '生产部署监控',
              incognito: false,
              lastAccessed: monday10 - 20_000,
            },
            {
              id: 13,
              windowId: 1,
              index: 2,
              url: 'https://music.example.com/live',
              title: '背景音乐',
              incognito: false,
              audible: true,
              lastAccessed: monday10 - 40_000,
            },
            {
              id: 14,
              windowId: 1,
              index: 3,
              url: 'chrome://extensions',
              title: '扩展程序',
              incognito: false,
              pinned: true,
              lastAccessed: monday10 - 60_000,
            },
            {
              id: 15,
              windowId: 1,
              index: 4,
              url: 'about:blank',
              title: '',
              incognito: false,
              lastAccessed: monday10 - 1_000,
            },
            {
              id: 99,
              windowId: 9,
              index: 0,
              url: 'https://secret.incognito.dev/deploy',
              title: '无痕部署页',
              incognito: true,
              lastAccessed: monday10 - 500,
            },
          ];
        },
      },
    };

    // 1. Default "recommend" mode still reports openTabCount (5 switchable tabs, excluding about:blank & incognito)
    const defaultRec = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      query: '',
      overrideNow: monday10,
    })) as { items: RecommendItem[]; mode: string; openTabCount: number };
    expect(defaultRec.mode).toBe('recommend');
    expect(defaultRec.openTabCount).toBe(5);

    // 2. "tabs" mode zero-input: MRU order with previous tab #1, current tab LAST, Work Mode does not hide open tabs
    const tabList = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      mode: 'tabs',
      query: '',
      overrideNow: monday10,
    })) as { items: RecommendItem[]; mode: string; openTabCount: number };
    expect(tabList.mode).toBe('tabs');
    expect(tabList.openTabCount).toBe(5);
    expect(tabList.items.map((x) => x.openTab?.tabId)).toEqual([11, 12, 13, 14, 10]);
    expect(tabList.items[0].reason).toBe('上次访问');
    expect(tabList.items[1].reason).toBe('其他窗口');
    expect(tabList.items[1].openTab?.isCurrentWindow).toBe(false);
    expect(tabList.items[2].reason).toBe('播放中');
    expect(tabList.items[3].reason).toBe('固定标签');
    expect(tabList.items[4].reason).toBe('当前标签页');

    // 3. "tabs" mode search ("deploy" / pinyin "scbs"): ONLY open tabs match, closed history & incognito excluded
    const tabSearch = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      mode: 'tabs',
      query: 'deploy',
      overrideNow: monday10,
    })) as { items: RecommendItem[] };
    expect(tabSearch.items.map((x) => x.openTab?.tabId)).toEqual([12]);

    const tabPinyinSearch = (await handleRuntimeRequest({
      type: 'RECOMMEND',
      mode: 'tabs',
      query: 'scbs',
      overrideNow: monday10,
    })) as { items: RecommendItem[] };
    expect(tabPinyinSearch.items.map((x) => x.openTab?.tabId)).toEqual([12]);
  });
});
