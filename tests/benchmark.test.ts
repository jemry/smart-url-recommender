import { describe, expect, it } from 'vitest';
import { createEmptyHours, DEFAULT_SETTINGS, MS_PER_DAY } from '../src/shared/constants';
import { HotIndexCache } from '../src/engine/index-cache';
import { recommendUrls } from '../src/engine/recommender';
import type { TransitionEdge, UrlProfile } from '../src/shared/types';

function generateSyntheticDataset(count: number, now: number): {
  profiles: UrlProfile[];
  transitions: TransitionEdge[];
} {
  const domains = [
    'github.com',
    'docs.feishu.cn',
    'console.corp.com',
    'jira.internal.dev',
    'grafana.internal.dev',
    'www.bilibili.com',
    'developer.mozilla.org',
    'stackoverflow.com',
    'notion.so',
    'news.ycombinator.com',
  ];
  const tabs = ['overview', 'deploy', 'monitor', 'logs', 'settings', 'alerts'];

  const profiles: UrlProfile[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const domain = domains[i % domains.length];
    const app = `app${i % 40}`;
    const tab = tabs[i % tabs.length];
    const normalizedUrl =
      domain === 'console.corp.com'
        ? `https://${domain}/?app=${app}&tab=${tab}&id=${i}`
        : `https://${domain}/${app}/${tab}/${i}`;

    const weekdayHours = createEmptyHours();
    weekdayHours[(i * 7) % 24] = (i % 15) + 1;
    const weekendHours = createEmptyHours();
    weekendHours[(i * 5) % 24] = i % 6;

    profiles[i] = {
      normalizedUrl,
      rawUrl: normalizedUrl,
      domain,
      appKey: domain === 'console.corp.com' ? `${domain}::app=${app}` : domain,
      title:
        i % 3 === 0
          ? `飞书项目文档 ${app} ${tab} #${i}`
          : `Service ${app} ${tab} Console #${i}`,
      paramTokens: `${app} ${tab}`,
      pinyinFull: i % 3 === 0 ? `feishuxiangmuwendang${app}${tab}` : `service${app}${tab}`,
      pinyinAbbr: i % 3 === 0 ? `fsxmwd${app[0]}${tab[0]}` : `s${app[0]}${tab[0]}`,
      visitCount: (i % 50) + 1,
      decayedFreq: ((i % 50) + 1) * 0.8,
      lastVisitAt: now - (i % 60) * MS_PER_DAY,
      firstVisitAt: now - 90 * MS_PER_DAY,
      weekdayHours,
      weekendHours,
      totalDwellMs: ((i % 20) + 1) * 30_000,
      avgDwellMs: ((i % 20) + 1) * 15_000,
      bounceCount: i % 11 === 0 ? 2 : 0,
      isBookmarked: i % 25 === 0,
      isPinned: i < 2,
      isBlocked: false,
      selectedCount: i % 13 === 0 ? 3 : 0,
      skipDecay: 0,
    };
  }

  const transitions: TransitionEdge[] = [];
  for (let i = 0; i < 500; i++) {
    transitions.push({
      id: `domain:github.com::${profiles[i].normalizedUrl}`,
      fromLevel: 'domain',
      fromKey: 'github.com',
      toUrl: profiles[i].normalizedUrl,
      weight: (i % 10) + 1,
      lastTransitionAt: now - (i % 7) * MS_PER_DAY,
    });
  }

  return { profiles, transitions };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

describe('performance benchmark (10,000 profiles)', () => {
  it('meets latency budgets: query P95 < 15ms, zero-input P95 < 10ms, index load < 50ms', () => {
    const now = Date.now();
    const { profiles, transitions } = generateSyntheticDataset(10_000, now);

    const cache = new HotIndexCache();
    const loadStart = performance.now();
    cache.loadDirect(profiles, transitions, []);
    const loadMs = performance.now() - loadStart;

    expect(cache.getEntries().length).toBe(10_000);
    expect(loadMs).toBeLessThan(50);

    // Warm up JIT (ensure V8 TurboFan compiles hot matcher/scorer loops)
    for (let w = 0; w < 4; w++) {
      recommendUrls(cache, 'deploy', { now, activeDomain: 'github.com' }, DEFAULT_SETTINGS);
      recommendUrls(cache, '', { now, activeDomain: 'github.com' }, DEFAULT_SETTINGS);
    }

    const queries = ['deploy', 'fs', 'github', 'app12', 'monitor', 'console', 'feishu', 'gh'];
    const queryLatencies: number[] = [];
    for (let i = 0; i < 40; i++) {
      const q = queries[i % queries.length];
      const t0 = performance.now();
      const res = recommendUrls(
        cache,
        q,
        { now, activeDomain: 'github.com', limit: 8 },
        DEFAULT_SETTINGS,
      );
      queryLatencies.push(performance.now() - t0);
      expect(res.length).toBeGreaterThan(0);
    }

    const zeroLatencies: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const res = recommendUrls(
        cache,
        '',
        { now, activeDomain: 'github.com', limit: 8 },
        DEFAULT_SETTINGS,
      );
      zeroLatencies.push(performance.now() - t0);
      expect(res.length).toBeGreaterThan(0);
    }

    const queryP95 = percentile(queryLatencies, 95);
    const zeroP95 = percentile(zeroLatencies, 95);

    expect(queryP95).toBeLessThan(15);
    expect(zeroP95).toBeLessThan(10);
  });
});
