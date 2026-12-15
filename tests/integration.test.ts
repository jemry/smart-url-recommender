import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runBootstrap,
  syncBookmarksFromChrome,
  syncHistoryIncrementalFromChrome,
} from '../src/background/bootstrap';
import { BehaviorCollector } from '../src/background/collector';
import { HotIndexCache } from '../src/engine/index-cache';
import { recommendUrls } from '../src/engine/recommender';
import { createEmptyHours, DEFAULT_SETTINGS, MS_PER_DAY } from '../src/shared/constants';
import type { SiteRule, UrlProfile, UserSettings } from '../src/shared/types';
import {
  bulkPutUrlProfiles,
  closeDb,
  exportAllData,
  getAllTransitions,
  getAllUrlProfiles,
  getUrlProfile,
  importAllData,
  runRetentionCleanup,
  setDbNameForTest,
  validateExportPayload,
} from '../src/storage/db';
import {
  getSettings,
  resetMemoryStorageForTest,
  saveSettings,
} from '../src/storage/settings';

let dbCounter = 0;

function makeWorkspaceSettings(): UserSettings {
  const rule: SiteRule = {
    domainPattern: 'console.corp.com',
    keepParams: ['app', 'tab'],
    dropParams: ['page', 't'],
    appKeyParams: ['app'],
    exemptDomainCap: true,
  };
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    siteRules: [...DEFAULT_SETTINGS.siteRules, rule],
  };
}

describe('end-to-end storage, bootstrap, SPA collector, feedback & retention', () => {
  beforeEach(async () => {
    dbCounter += 1;
    setDbNameForTest(`test_smart_url_db_${dbCounter}_${Date.now()}`);
    resetMemoryStorageForTest();
  });

  afterEach(async () => {
    await closeDb();
    // Clean up any mocked chrome global
    if ('chrome' in globalThis) {
      delete (globalThis as Record<string, unknown>).chrome;
    }
  });

  it('cold-starts from mocked Chrome history & bookmarks idempotently', async () => {
    const monday10 = new Date(2026, 11, 7, 10, 0, 0).getTime();
    const sunday21 = new Date(2026, 11, 6, 21, 0, 0).getTime();

    (globalThis as Record<string, unknown>).chrome = {
      history: {
        search: async () => [
          {
            id: '1',
            url: 'https://docs.feishu.cn/home?utm_source=mail',
            title: '飞书文档',
            visitCount: 15,
            lastVisitTime: monday10,
          },
          {
            id: '2',
            url: 'https://docs.feishu.cn/home',
            title: '飞书文档',
            visitCount: 5,
            lastVisitTime: monday10 + 60_000,
          },
          {
            id: '3',
            url: 'https://www.bilibili.com/',
            title: '哔哩哔哩',
            visitCount: 10,
            lastVisitTime: sunday21,
          },
          {
            id: '4',
            url: 'https://sso.corp.com/oauth2/callback?code=123&state=abc',
            title: 'SSO Redirect',
            visitCount: 20,
            lastVisitTime: monday10,
          },
        ],
        getVisits: async ({ url }: { url: string }) => {
          if (url.includes('feishu')) {
            return [{ id: 'v1', visitId: 'v1', visitTime: monday10 }];
          }
          if (url.includes('bilibili')) {
            return [{ id: 'v2', visitId: 'v2', visitTime: sunday21 }];
          }
          return [];
        },
      },
      bookmarks: {
        getTree: async () => [
          {
            id: '0',
            title: 'root',
            children: [
              {
                id: 'b1',
                title: '飞书文档',
                url: 'https://docs.feishu.cn/home',
              },
              {
                id: 'b2',
                title: '架构手册',
                url: 'https://wiki.internal.dev/arch',
              },
            ],
          },
        ],
      },
    };

    const cache = new HotIndexCache();
    const settings = await getSettings();
    const stats = await runBootstrap(cache, settings, { now: monday10 + 120_000 });

    expect(stats.skipped).toBe(false);
    const feishu = await getUrlProfile('https://docs.feishu.cn/home');
    const bili = await getUrlProfile('https://www.bilibili.com');
    const wiki = await getUrlProfile('https://wiki.internal.dev/arch');
    const all = await getAllUrlProfiles();

    // OAuth callback filtered; two feishu URLs merged into one
    expect(all.length).toBe(3);
    expect(feishu?.isBookmarked).toBe(true);
    expect(feishu?.weekdayHours[10]).toBeGreaterThan(0);
    expect(bili?.weekendHours[21]).toBeGreaterThan(0);
    expect(wiki?.isBookmarked).toBe(true);

    // Second run without force is strictly idempotent
    const updatedSettings = await getSettings();
    const secondRun = await runBootstrap(cache, updatedSettings, {
      now: monday10 + 180_000,
    });
    expect(secondRun.skipped).toBe(true);
  });

  it('tracks SPA tab switches, delayed title updates, dwell pauses, bounces, incognito isolation & two-level transitions', async () => {
    const settings = makeWorkspaceSettings();
    await saveSettings(settings);
    const cache = new HotIndexCache();
    const collector = new BehaviorCollector(cache, getSettings);

    const t0 = new Date(2026, 11, 7, 10, 0, 0).getTime();

    // 1. Navigate to SPA tab 1 (build)
    await collector.handleNavigation({
      tabId: 10,
      windowId: 1,
      url: 'https://console.corp.com/?app=order&tab=build&page=1',
      title: '运维控制台',
      frameId: 0,
      now: t0,
    });

    // Simulate 10 minutes paused (window blur / idle), then 45 seconds active
    await collector.pauseActiveSession(t0 + 15_000);
    await collector.resumeActiveSession(t0 + 615_000);

    // 2. SPA pushState switch to tab 2 (deploy) 30 seconds after resume -> total active dwell on tab 1 = 45s
    const tSwitch = t0 + 645_000;
    await collector.handleNavigation({
      tabId: 10,
      windowId: 1,
      url: 'https://console.corp.com/?app=order&tab=deploy&t=99999',
      title: '运维控制台', // old title before SPA updates it
      frameId: 0,
      now: tSwitch,
    });

    // Delayed title update 800ms later
    await collector.handleTitleUpdate(10, '订单发布 - 运维控制台');

    // Close tab quickly (1.5s dwell -> bounce!)
    await collector.handleTabRemoved(10, tSwitch + 1_500);

    // 3. Incognito visit must never be stored
    await collector.handleNavigation({
      tabId: 99,
      windowId: 2,
      url: 'https://secret.private.com/bank',
      title: 'Secret',
      incognito: true,
      frameId: 0,
      now: tSwitch + 2_000,
    });

    const buildProfile = await getUrlProfile(
      'https://console.corp.com/?app=order&tab=build',
    );
    const deployProfile = await getUrlProfile(
      'https://console.corp.com/?app=order&tab=deploy',
    );
    const secretProfile = await getUrlProfile('https://secret.private.com/bank');

    expect(buildProfile).toBeDefined();
    expect(buildProfile?.totalDwellMs).toBe(45_000);
    expect(buildProfile?.bounceCount).toBe(0);

    expect(deployProfile).toBeDefined();
    expect(deployProfile?.title).toBe('订单发布 - 运维控制台');
    expect(deployProfile?.pinyinAbbr).toContain('ddfb');
    expect(deployProfile?.bounceCount).toBe(1);

    expect(secretProfile).toBeUndefined();

    // 4. Repeat build -> deploy transition within 5 min window 4 times, verify transition edges created
    let ts = tSwitch + 20_000;
    for (let i = 0; i < 4; i++) {
      await collector.handleNavigation({
        tabId: 11,
        url: 'https://console.corp.com/?app=order&tab=build',
        title: '订单构建',
        now: ts,
      });
      await collector.handleNavigation({
        tabId: 11,
        url: 'https://console.corp.com/?app=order&tab=deploy',
        title: '订单发布 - 运维控制台',
        now: ts + 30_000,
      });
      ts += 60_000;
    }

    const edges = await getAllTransitions();
    expect(
      edges.some(
        (e) =>
          e.fromLevel === 'url' &&
          e.fromKey === 'https://console.corp.com/?app=order&tab=build' &&
          e.toUrl === 'https://console.corp.com/?app=order&tab=deploy',
      ),
    ).toBe(true);
  });

  it('closes the feedback loop: query_feedback lifts repeated choice to #1 & skipDecay demotes ignored top item until clicked', async () => {
    const settings = await getSettings();
    const cache = new HotIndexCache();
    const collector = new BehaviorCollector(cache, getSettings);
    const now = Date.now();

    const makeDoc = (
      domain: string,
      url: string,
      title: string,
      freq: number,
    ): UrlProfile => ({
      normalizedUrl: url,
      rawUrl: url,
      domain,
      appKey: domain,
      title,
      paramTokens: 'doc',
      pinyinFull: 'dingdanwendang',
      pinyinAbbr: 'ddwd',
      visitCount: freq,
      decayedFreq: freq,
      lastVisitAt: now,
      firstVisitAt: now - MS_PER_DAY,
      weekdayHours: createEmptyHours(),
      weekendHours: createEmptyHours(),
      totalDwellMs: 120_000,
      avgDwellMs: 120_000,
      bounceCount: 0,
      isBookmarked: false,
      isPinned: false,
      isBlocked: false,
      selectedCount: 0,
      skipDecay: 0,
    });

    const docA = makeDoc('a.corp.com', 'https://a.corp.com/overview', '订单总览', 25);
    const docB = makeDoc('b.corp.com', 'https://b.corp.com/monitor', '订单监控', 10);
    const docC = makeDoc('c.corp.com', 'https://c.corp.com/alert', '订单告警', 20);

    await bulkPutUrlProfiles([docA, docB, docC]);
    await cache.hydrateFromDb(settings);

    // Before feedback: docA (#1), docC (#2), docB (#3)
    const before = recommendUrls(cache, 'dd', { now, limit: 3 }, settings);
    expect(before[0].profile.normalizedUrl).toBe(docA.normalizedUrl);
    expect(before[2].profile.normalizedUrl).toBe(docB.normalizedUrl);

    // User selects docB 3 consecutive times for query "dd"
    for (let i = 0; i < 3; i++) {
      await collector.recordSelection({
        query: 'dd',
        selectedUrl: docB.normalizedUrl,
        shownTopUrls: [docA.normalizedUrl, docC.normalizedUrl, docB.normalizedUrl],
        now: now + (i + 1) * 1000,
      });
    }

    const afterQueryFeedback = recommendUrls(
      cache,
      'dd',
      { now: now + 5000, limit: 3 },
      settings,
    );
    expect(afterQueryFeedback[0].profile.normalizedUrl).toBe(docB.normalizedUrl);
    expect(afterQueryFeedback[0].reason).toBe('常用快捷键直达');

    // Verify skipDecay demoted docA in zero-input mode after 5 consecutive skips
    for (let i = 0; i < 3; i++) {
      await collector.recordSelection({
        query: '',
        selectedUrl: docC.normalizedUrl,
        shownTopUrls: [docA.normalizedUrl, docC.normalizedUrl],
        now: now + 10_000 + i * 1000,
      });
    }
    const afterSkips = recommendUrls(
      cache,
      '',
      { now: now + 20_000, limit: 3 },
      settings,
    );
    expect(afterSkips[0].profile.normalizedUrl).not.toBe(docA.normalizedUrl);

    // Clicking docA once resets skipDecay to 0
    await collector.recordSelection({
      query: '',
      selectedUrl: docA.normalizedUrl,
      shownTopUrls: [docC.normalizedUrl, docA.normalizedUrl],
      now: now + 25_000,
    });
    const refreshedA = await getUrlProfile(docA.normalizedUrl);
    expect(refreshedA?.skipDecay).toBe(0);
  });

  it('supports JSON export/import round-trip, validates bad payloads, and protects pinned/bookmarked/aliased records during retention cleanup', async () => {
    const settings = await getSettings();
    const now = Date.now();
    const profiles: UrlProfile[] = [];

    // 20 protected old records (pinned / bookmarked / aliased) + 180 stale one-offs
    for (let i = 0; i < 200; i++) {
      profiles.push({
        normalizedUrl: `https://site${i}.example.com/page`,
        rawUrl: `https://site${i}.example.com/page`,
        domain: `site${i}.example.com`,
        appKey: `site${i}.example.com`,
        title: `Page ${i}`,
        alias: i < 5 ? `别名${i}` : undefined,
        paramTokens: '',
        pinyinFull: `page${i}`,
        pinyinAbbr: `p${i}`,
        visitCount: 1,
        decayedFreq: 0.2,
        lastVisitAt: now - 200 * MS_PER_DAY - i * 1000,
        firstVisitAt: now - 200 * MS_PER_DAY - i * 1000,
        weekdayHours: createEmptyHours(),
        weekendHours: createEmptyHours(),
        totalDwellMs: 5_000,
        avgDwellMs: 5_000,
        bounceCount: 0,
        isBookmarked: i >= 5 && i < 12,
        isPinned: i >= 12 && i < 20,
        isBlocked: false,
        selectedCount: 0,
        skipDecay: 0,
      });
    }

    await bulkPutUrlProfiles(profiles);

    // Export -> validate -> clear/replace import round-trip
    const backup = await exportAllData(settings, now);
    expect(backup.urlProfiles.length).toBe(200);
    expect(() => validateExportPayload({ bad: true })).toThrow();

    await importAllData(backup, 'replace');
    expect((await getAllUrlProfiles()).length).toBe(200);

    // Trigger retention with maxProfiles = 50 -> all 20 protected records must survive
    const res = await runRetentionCleanup(50, 180, now);
    expect(res.totalAfter).toBeLessThanOrEqual(50);

    const remaining = await getAllUrlProfiles();
    for (let i = 0; i < 20; i++) {
      expect(
        remaining.some((p) => p.normalizedUrl === `https://site${i}.example.com/page`),
      ).toBe(true);
    }
  });

  it('syncs nested Chrome bookmark folders (ops/shop-prod) onto existing profiles and makes shop-prod-rabbitmq searchable', async () => {
    const now = Date.now();
    (globalThis as Record<string, unknown>).chrome = {
      bookmarks: {
        getTree: async () => [
          {
            id: '0',
            title: '',
            children: [
              {
                id: '1',
                title: '书签栏',
                children: [
                  {
                    id: '10',
                    title: 'ops',
                    children: [
                      {
                        id: '11',
                        title: 'shop-staging',
                        children: [
                          {
                            id: '111',
                            title: 'rabbitmq',
                            url: 'http://10.9.0.1:15672/',
                          },
                        ],
                      },
                      {
                        id: '12',
                        title: 'shop-prod',
                        children: [
                          {
                            id: '121',
                            title: 'rabbitmq-a',
                            url: 'http://10.1.0.1:15672/',
                          },
                          {
                            id: '122',
                            title: 'rabbitmq-b',
                            url: 'http://10.1.0.2:15672/',
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const settings = await getSettings();
    const cache = new HotIndexCache();
    const syncRes = await syncBookmarksFromChrome(cache, settings, now);
    expect(syncRes.syncedCount).toBe(3);

    const p1 = await getUrlProfile('http://10.1.0.1:15672');
    expect(p1?.bookmarkPath).toBe('ops/shop-prod');

    const hits = recommendUrls(cache, 'shop-prod-rabbitmq', { now, limit: 8 }, settings);
    expect(hits.map((h) => h.profile.normalizedUrl).sort()).toEqual([
      'http://10.1.0.1:15672',
      'http://10.1.0.2:15672',
    ]);
  });

  it('incrementally syncs new Chrome history without double-counting already recorded local visits', async () => {
    const t0 = new Date(2026, 11, 7, 10, 0, 0).getTime();
    const tNew = t0 + 10 * 60_000;

    // Seed one URL already captured locally at t0
    const settings = {
      ...(await getSettings()),
      bootstrappedAt: t0,
      lastHistorySyncAt: t0,
    };
    await saveSettings(settings);
    const cache = new HotIndexCache();
    const collector = new BehaviorCollector(cache, getSettings);
    await collector.handleNavigation({
      tabId: 1,
      url: 'https://local.corp.com/home',
      title: 'Local Page',
      now: t0,
    });

    // Mock chrome.history returning BOTH the already-recorded local visit AND a new synced visit from another device
    (globalThis as Record<string, unknown>).chrome = {
      history: {
        search: async () => [
          {
            id: 'h1',
            url: 'https://local.corp.com/home',
            title: 'Local Page',
            visitCount: 1,
            lastVisitTime: t0, // already captured locally -> must NOT double count!
          },
          {
            id: 'h2',
            url: 'https://synced.corp.com/dashboard',
            title: 'Synced Dashboard',
            visitCount: 2,
            lastVisitTime: tNew,
          },
        ],
        getVisits: async ({ url }: { url: string }) => {
          if (url.includes('synced.corp.com')) {
            return [
              { id: 'v1', visitId: 'v1', visitTime: tNew - 30_000 },
              { id: 'v2', visitId: 'v2', visitTime: tNew },
            ];
          }
          return [{ id: 'v0', visitId: 'v0', visitTime: t0 }];
        },
      },
    };

    const stats = await syncHistoryIncrementalFromChrome(cache, settings, {
      now: tNew + 5_000,
    });
    expect(stats.addedProfiles).toBe(1);
    expect(stats.addedVisits).toBe(2);

    const localProfile = await getUrlProfile('https://local.corp.com/home');
    const syncedProfile = await getUrlProfile('https://synced.corp.com/dashboard');
    expect(localProfile?.visitCount).toBe(1); // Not double-counted!
    expect(syncedProfile?.visitCount).toBe(2);
    expect((await getSettings()).lastHistorySyncAt).toBe(tNew + 5_000);
  });

  it('filters cache and open-tab recommendations by host:port without blocking other ports on the same host', async () => {
    const cache = new HotIndexCache();
    const baseSettings = await getSettings();
    const collector = new BehaviorCollector(cache, getSettings);
    const t0 = Date.now() - 10_000;

    await collector.handleNavigation({
      tabId: 1,
      url: 'http://127.0.0.1:3000/secret',
      title: 'Local Dev 3000',
      now: t0,
    });
    await collector.handleNavigation({
      tabId: 2,
      url: 'http://127.0.0.1:8080/console',
      title: 'Local Console 8080',
      now: t0 + 1_000,
    });

    // Block only 127.0.0.1:3000 and rehydrate cache
    const portBlockedSettings = {
      ...baseSettings,
      blockedDomains: ['127.0.0.1:3000'],
    };
    await cache.hydrateFromDb(portBlockedSettings);

    const recs = recommendUrls(
      cache,
      '127.0.0.1',
      {
        now: t0 + 5_000,
        openTabs: [
          {
            tabId: 1,
            windowId: 1,
            url: 'http://127.0.0.1:3000/secret',
            title: 'Local Dev 3000',
          },
          {
            tabId: 2,
            windowId: 1,
            url: 'http://127.0.0.1:8080/console',
            title: 'Local Console 8080',
          },
        ],
      },
      portBlockedSettings,
    );

    expect(recs.map((r) => r.profile.normalizedUrl)).toEqual([
      'http://127.0.0.1:8080/console',
    ]);

    // Switching to bare 127.0.0.1 blocks every port on that host
    const hostBlockedSettings = {
      ...baseSettings,
      blockedDomains: ['127.0.0.1'],
    };
    await cache.hydrateFromDb(hostBlockedSettings);

    const recsAfterHostBlock = recommendUrls(
      cache,
      '127.0.0.1',
      {
        now: t0 + 6_000,
        openTabs: [
          {
            tabId: 1,
            windowId: 1,
            url: 'http://127.0.0.1:3000/secret',
            title: 'Local Dev 3000',
          },
          {
            tabId: 2,
            windowId: 1,
            url: 'http://127.0.0.1:8080/console',
            title: 'Local Console 8080',
          },
        ],
      },
      hostBlockedSettings,
    );

    expect(recsAfterHostBlock).toEqual([]);
  });
});
