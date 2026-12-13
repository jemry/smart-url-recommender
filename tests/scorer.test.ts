import { describe, expect, it } from 'vitest';
import { createEmptyHours, MS_PER_DAY } from '../src/shared/constants';
import {
  computeDecayedValue,
  computeDwellScore,
  computeTimeHabitScore,
  computeTransitionScore,
} from '../src/engine/scorer';
import type { TransitionEdge, UrlProfile } from '../src/shared/types';

function baseProfile(overrides: Partial<UrlProfile> = {}): UrlProfile {
  return {
    normalizedUrl: 'https://example.com',
    rawUrl: 'https://example.com',
    domain: 'example.com',
    appKey: 'example.com',
    title: 'Example',
    paramTokens: '',
    pinyinFull: 'example',
    pinyinAbbr: 'e',
    visitCount: 10,
    decayedFreq: 10,
    lastVisitAt: Date.now(),
    firstVisitAt: Date.now() - 10 * MS_PER_DAY,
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
    ...overrides,
  };
}

describe('scorer mathematical properties', () => {
  it('enforces exact 14-day half-life decay', () => {
    const decayed = computeDecayedValue(1.0, 14 * MS_PER_DAY);
    expect(decayed).toBeCloseTo(0.5, 4);
    const decayed28 = computeDecayedValue(1.0, 28 * MS_PER_DAY);
    expect(decayed28).toBeCloseTo(0.25, 4);
  });

  it('handles circular midnight wrap-around and prevents 1-visit spikes', () => {
    // Monday 00:10 local time
    const monday0010 = new Date(2026, 11, 7, 0, 10, 0).getTime();

    const lateNightHabit = baseProfile();
    lateNightHabit.weekdayHours[23] = 20;

    const noonHabit = baseProfile();
    noonHabit.weekdayHours[12] = 20;

    const oneVisitAtMidnight = baseProfile();
    oneVisitAtMidnight.weekdayHours[0] = 1;

    const twentyVisitsAtMidnight = baseProfile();
    twentyVisitsAtMidnight.weekdayHours[0] = 20;

    const lateScore = computeTimeHabitScore(lateNightHabit, monday0010);
    const noonScore = computeTimeHabitScore(noonHabit, monday0010);
    const oneScore = computeTimeHabitScore(oneVisitAtMidnight, monday0010);
    const twentyScore = computeTimeHabitScore(twentyVisitsAtMidnight, monday0010);

    // 23:50 habit still gets strong score at 00:10, far higher than 12:00 habit
    expect(lateScore).toBeGreaterThan(0.5);
    expect(lateScore).toBeGreaterThan(noonScore + 0.45);

    // Laplace confidence prevents single visit from beating established 20-visit habit
    expect(twentyScore).toBeGreaterThan(oneScore * 2);
  });

  it('rewards deep dwell and penalizes quick bounces <= 0.2', () => {
    const deep = baseProfile({
      visitCount: 5,
      totalDwellMs: 5 * 300_000,
      avgDwellMs: 300_000,
      bounceCount: 0,
    });
    const bounced = baseProfile({
      visitCount: 4,
      totalDwellMs: 4 * 1_500,
      avgDwellMs: 1_500,
      bounceCount: 4,
    });

    expect(computeDwellScore(deep)).toBeCloseTo(1.0, 2);
    expect(computeDwellScore(bounced)).toBeLessThanOrEqual(0.2);
  });

  it('prioritizes fine workspace transitions and smoothly falls back to domain transitions', () => {
    const now = Date.now();
    const edges = new Map<string, TransitionEdge[]>([
      [
        'https://console.corp.com/?app=order&tab=build',
        [
          {
            id: 'url:build::deploy',
            fromLevel: 'url',
            fromKey: 'https://console.corp.com/?app=order&tab=build',
            toUrl: 'https://console.corp.com/?app=order&tab=deploy',
            weight: 10,
            lastTransitionAt: now,
          },
        ],
      ],
      [
        'console.corp.com',
        [
          {
            id: 'domain:console::home',
            fromLevel: 'domain',
            fromKey: 'console.corp.com',
            toUrl: 'https://console.corp.com/?app=user&tab=roles',
            weight: 8,
            lastTransitionAt: now,
          },
        ],
      ],
    ]);

    const lookup = {
      getTransitions: (k: string) => edges.get(k) ?? [],
    };

    // Active on order/build -> order/deploy gets high fine transition score
    const fineCtx = {
      now,
      activeUrl: 'https://console.corp.com/?app=order&tab=build',
      activeAppKey: 'console.corp.com::app=order',
      activeDomain: 'console.corp.com',
    };
    const deployRes = computeTransitionScore(
      'https://console.corp.com/?app=order&tab=deploy',
      fineCtx,
      lookup,
    );
    const rolesRes = computeTransitionScore(
      'https://console.corp.com/?app=user&tab=roles',
      fineCtx,
      lookup,
    );

    expect(deployRes.usedFine).toBe(true);
    expect(deployRes.score).toBeGreaterThan(rolesRes.score);

    // Active on a brand new page with no fine edges -> falls back to domain transition
    const fallbackCtx = {
      now,
      activeUrl: 'https://console.corp.com/?app=new&tab=init',
      activeAppKey: 'console.corp.com::app=new',
      activeDomain: 'console.corp.com',
    };
    const fallbackRes = computeTransitionScore(
      'https://console.corp.com/?app=user&tab=roles',
      fallbackCtx,
      lookup,
    );
    expect(fallbackRes.usedFine).toBe(false);
    expect(fallbackRes.score).toBeGreaterThan(0.5);
  });
});
