import { describe, expect, it, vi } from 'vitest';
import * as pinyinMod from '../src/shared/pinyin';
import { createEmptyHours, DEFAULT_SETTINGS } from '../src/shared/constants';
import { buildIndexedEntry, HotIndexCache } from '../src/engine/index-cache';
import { matchEntry } from '../src/engine/matcher';
import { recommendUrls } from '../src/engine/recommender';
import type { UrlProfile } from '../src/shared/types';

function makeProfile(overrides: Partial<UrlProfile>): UrlProfile {
  const title = overrides.title ?? 'Default Title';
  const py = pinyinMod.computePinyinFields(
    title,
    overrides.alias,
    overrides.bookmarkPath,
    overrides.bookmarkTitle,
  );
  return {
    normalizedUrl: overrides.normalizedUrl ?? 'https://example.com',
    rawUrl: overrides.rawUrl ?? overrides.normalizedUrl ?? 'https://example.com',
    domain: overrides.domain ?? 'example.com',
    appKey: overrides.appKey ?? overrides.domain ?? 'example.com',
    title,
    alias: overrides.alias,
    bookmarkPath: overrides.bookmarkPath,
    bookmarkTitle: overrides.bookmarkTitle,
    paramTokens: overrides.paramTokens ?? '',
    pinyinFull: overrides.pinyinFull ?? py.pinyinFull,
    pinyinAbbr: overrides.pinyinAbbr ?? py.pinyinAbbr,
    visitCount: overrides.visitCount ?? 10,
    decayedFreq: overrides.decayedFreq ?? 10,
    lastVisitAt: overrides.lastVisitAt ?? Date.now(),
    firstVisitAt: overrides.firstVisitAt ?? Date.now() - 86400000,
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

describe('matcher & pinyin search', () => {
  it('enforces monotonic match scores: domain prefix > title substring > fuzzy', () => {
    const prefixEntry = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://github.com/org/repo',
        domain: 'github.com',
        title: 'Repository',
      }),
    );
    const titleEntry = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://notes.dev/article',
        domain: 'notes.dev',
        title: 'My GitHub workflow notes',
      }),
    );
    const fuzzyEntry = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://code.dev/go/init/tool/hub',
        domain: 'code.dev',
        title: 'Tooling',
      }),
    );

    const mPrefix = matchEntry(prefixEntry, 'github');
    const mTitle = matchEntry(titleEntry, 'github');
    const mFuzzy = matchEntry(fuzzyEntry, 'github');

    expect(mPrefix.matched).toBe(true);
    expect(mTitle.matched).toBe(true);
    expect(mFuzzy.matched).toBe(true);
    expect(mPrefix.score).toBeGreaterThan(mTitle.score);
    expect(mTitle.score).toBeGreaterThan(mFuzzy.score);
  });

  it('matches Chinese pinyin abbreviations, full pinyin, aliases, and paramTokens', () => {
    const feishu = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://docs.feishu.cn/drive/home',
        domain: 'docs.feishu.cn',
        title: '飞书文档工作台',
      }),
    );
    const bili = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://www.bilibili.com',
        domain: 'www.bilibili.com',
        title: '哔哩哔哩弹幕视频网',
      }),
    );
    const consoleTab = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://console.corp.com/?app=order&tab=deploy',
        domain: 'console.corp.com',
        title: '运维控制台',
        alias: '订单监控',
        paramTokens: 'app order tab deploy',
      }),
    );
    const ghPr = buildIndexedEntry(
      makeProfile({
        normalizedUrl: 'https://github.com/acme/web/pulls',
        domain: 'github.com',
        title: 'Pull Requests',
      }),
    );

    expect(matchEntry(feishu, 'fs').matched).toBe(true);
    expect(matchEntry(feishu, 'feishu').matched).toBe(true);
    expect(matchEntry(bili, 'blbl').matched).toBe(true);
    expect(matchEntry(consoleTab, 'ddjk').matched).toBe(true);
    expect(matchEntry(consoleTab, '订单').matched).toBe(true);
    expect(matchEntry(consoleTab, 'deploy').matched).toBe(true);
    expect(matchEntry(consoleTab, 'order deploy').matched).toBe(true);
    expect(matchEntry(ghPr, 'ghpr').matched).toBe(true);
  });

  it('never calls computePinyinFields at query time', () => {
    const p1 = makeProfile({
      normalizedUrl: 'https://docs.feishu.cn',
      domain: 'docs.feishu.cn',
      title: '飞书文档',
    });
    const cache = new HotIndexCache();
    cache.loadDirect([p1], [], []);

    const spy = vi.spyOn(pinyinMod, 'computePinyinFields');
    const results = recommendUrls(
      cache,
      'fs',
      { now: Date.now() },
      DEFAULT_SETTINGS,
    );
    expect(results.length).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('matches hyphen-joined bookmark folder + title queries like "shop-prod-rabbitmq" precisely', () => {
    const prodMq1 = makeProfile({
      normalizedUrl: 'http://10.1.2.10:15672',
      domain: '10.1.2.10',
      title: 'RabbitMQ Management',
      bookmarkPath: 'ops/shop-prod',
      bookmarkTitle: 'rabbitmq-1',
      isBookmarked: true,
    });
    const prodMq2 = makeProfile({
      normalizedUrl: 'http://10.1.2.11:15672',
      domain: '10.1.2.11',
      title: 'RabbitMQ',
      bookmarkPath: 'ops/shop-prod',
      isBookmarked: true,
    });
    const preMq = makeProfile({
      normalizedUrl: 'http://10.9.9.10:15672',
      domain: '10.9.9.10',
      title: 'RabbitMQ Management',
      bookmarkPath: 'ops/shop-staging',
      bookmarkTitle: 'rabbitmq',
      isBookmarked: true,
    });

    const cache = new HotIndexCache();
    cache.loadDirect([prodMq1, prodMq2, preMq], [], []);

    const prodResults = recommendUrls(
      cache,
      'shop-prod-rabbitmq',
      { now: Date.now(), limit: 8 },
      DEFAULT_SETTINGS,
    );
    expect(prodResults.map((r) => r.profile.normalizedUrl).sort()).toEqual([
      'http://10.1.2.10:15672',
      'http://10.1.2.11:15672',
    ]);

    const preResults = recommendUrls(
      cache,
      'shop-staging-rabbitmq',
      { now: Date.now(), limit: 8 },
      DEFAULT_SETTINGS,
    );
    expect(preResults.map((r) => r.profile.normalizedUrl)).toEqual([
      'http://10.9.9.10:15672',
    ]);
  });
});
