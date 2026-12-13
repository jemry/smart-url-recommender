import { describe, expect, it } from 'vitest';
import { createEmptyHours, DEFAULT_SETTINGS } from '../src/shared/constants';
import { applyDiffBadges } from '../src/engine/diff-formatter';
import { HotIndexCache } from '../src/engine/index-cache';
import { recommendUrls } from '../src/engine/recommender';
import type { RecommendItem, UrlProfile, UserSettings } from '../src/shared/types';

function makeProfile(overrides: Partial<UrlProfile>): UrlProfile {
  return {
    normalizedUrl: overrides.normalizedUrl ?? 'https://example.com',
    rawUrl: overrides.rawUrl ?? overrides.normalizedUrl ?? 'https://example.com',
    domain: overrides.domain ?? 'example.com',
    appKey: overrides.appKey ?? overrides.domain ?? 'example.com',
    title: overrides.title ?? '控制台',
    paramTokens: overrides.paramTokens ?? '',
    pinyinFull: overrides.pinyinFull ?? '',
    pinyinAbbr: overrides.pinyinAbbr ?? '',
    visitCount: overrides.visitCount ?? 20,
    decayedFreq: overrides.decayedFreq ?? 20,
    lastVisitAt: overrides.lastVisitAt ?? Date.now(),
    firstVisitAt: overrides.firstVisitAt ?? Date.now() - 86400000,
    weekdayHours: overrides.weekdayHours ?? createEmptyHours(),
    weekendHours: overrides.weekendHours ?? createEmptyHours(),
    totalDwellMs: overrides.totalDwellMs ?? 120_000,
    avgDwellMs: overrides.avgDwellMs ?? 120_000,
    bounceCount: 0,
    isBookmarked: false,
    isPinned: false,
    isBlocked: false,
    selectedCount: 0,
    skipDecay: 0,
    ...overrides,
  };
}

describe('diff-formatter & workspace diversity capping', () => {
  it('highlights differing query params for same-domain same-title tabs only', () => {
    const items: RecommendItem[] = [
      {
        profile: makeProfile({
          normalizedUrl: 'https://console.corp.com/?app=order&space=prod&tab=deploy',
          domain: 'console.corp.com',
          title: '运维控制台',
        }),
        score: 0.9,
        reason: '近期高频',
        matchType: 'none',
      },
      {
        profile: makeProfile({
          normalizedUrl: 'https://console.corp.com/?app=order&space=prod&tab=monitor',
          domain: 'console.corp.com',
          title: '运维控制台',
        }),
        score: 0.85,
        reason: '近期高频',
        matchType: 'none',
      },
      {
        profile: makeProfile({
          normalizedUrl: 'https://github.com/org/repo',
          domain: 'github.com',
          title: 'GitHub Repo',
        }),
        score: 0.8,
        reason: '近期高频',
        matchType: 'none',
      },
    ];

    const formatted = applyDiffBadges(items);
    // `app=order` and `space=prod` are shared across the two console items -> only `tab=...` differs
    expect(formatted[0].diffBadge).toBe('?tab=deploy');
    expect(formatted[1].diffBadge).toBe('?tab=monitor');
    // Unique domain + unique title should have no redundant diff badge
    expect(formatted[2].diffBadge).toBeUndefined();
  });

  it('caps ordinary domains at 2 in Top 6 but exempts workspace domains by appKey', () => {
    const now = Date.now();
    const blogPosts = [1, 2, 3, 4, 5].map((i) =>
      makeProfile({
        normalizedUrl: `https://blog.example.com/post/${i}`,
        domain: 'blog.example.com',
        appKey: 'blog.example.com',
        title: `Blog Post ${i}`,
        decayedFreq: 50 - i,
        lastVisitAt: now,
      }),
    );

    const workspaceApps = ['order', 'billing', 'user', 'alert'].map((app, i) =>
      makeProfile({
        normalizedUrl: `https://console.corp.com/?app=${app}&tab=home`,
        domain: 'console.corp.com',
        appKey: `console.corp.com::app=${app}`,
        title: '企业控制台',
        decayedFreq: 40 - i,
        lastVisitAt: now,
      }),
    );

    const settings: UserSettings = {
      ...DEFAULT_SETTINGS,
      siteRules: [
        {
          domainPattern: 'console.corp.com',
          keepParams: ['app', 'tab'],
          dropParams: ['page'],
          appKeyParams: ['app'],
          exemptDomainCap: true,
        },
      ],
    };

    const cache = new HotIndexCache();
    cache.loadDirect([...blogPosts, ...workspaceApps], [], []);

    const zeroInputResults = recommendUrls(
      cache,
      '',
      { now, limit: 6 },
      settings,
    );

    const blogCount = zeroInputResults.filter(
      (r) => r.profile.domain === 'blog.example.com',
    ).length;
    const workspaceCount = zeroInputResults.filter(
      (r) => r.profile.domain === 'console.corp.com',
    ).length;

    expect(blogCount).toBe(2);
    expect(workspaceCount).toBe(4);
    // All 4 workspace items should have distinguishing diff badges
    for (const item of zeroInputResults.filter(
      (r) => r.profile.domain === 'console.corp.com',
    )) {
      expect(item.diffBadge).toBeTruthy();
    }

    // Explicitly typing the blog domain lifts the cap
    const explicitBlog = recommendUrls(
      cache,
      'blog.example',
      { now, limit: 6 },
      settings,
    );
    expect(explicitBlog.length).toBe(5);
  });
});
