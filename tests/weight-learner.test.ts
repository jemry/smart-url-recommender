import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  handleRuntimeRequest,
  resetBackgroundStateForTest,
} from '../src/background/index';
import {
  adaptWeightsPairwise,
  QUERY_WEIGHT_BOUNDS,
  ZERO_INPUT_WEIGHT_BOUNDS,
} from '../src/engine/weight-learner';
import {
  createEmptyHours,
  DEFAULT_QUERY_WEIGHTS,
  DEFAULT_SETTINGS,
  DEFAULT_ZERO_INPUT_WEIGHTS,
} from '../src/shared/constants';
import type {
  ScoreBreakdown,
  ScoreWeights,
  UrlProfile,
  UserSettings,
} from '../src/shared/types';
import {
  bulkPutUrlProfiles,
  closeDb,
  setDbNameForTest,
} from '../src/storage/db';
import {
  getSettings,
  resetMemoryStorageForTest,
  saveSettings,
} from '../src/storage/settings';

function makeBreakdown(partial: Partial<ScoreBreakdown>): ScoreBreakdown {
  return {
    match: partial.match ?? 0.8,
    frecency: partial.frecency ?? 0.5,
    time: partial.time ?? 0.5,
    dwell: partial.dwell ?? 0.5,
    transition: partial.transition ?? 0.1,
    bookmark: partial.bookmark ?? 0,
    feedback: partial.feedback ?? 0,
    weightedMatch: 0,
    weightedFrecency: 0,
    weightedTime: 0,
    weightedDwell: 0,
    weightedTransition: 0,
    weightedFeedback: 0,
    total: partial.total ?? 0.5,
    matchType: 'title_substring',
  };
}

function sumWeights(w: ScoreWeights): number {
  return w.match + w.frecency + w.time + w.dwell + w.transition + w.feedback;
}

describe('pairwise online feature weight adaptation', () => {
  let dbIdx = 0;

  beforeEach(() => {
    dbIdx += 1;
    setDbNameForTest(`weight_learner_db_${dbIdx}_${Date.now()}`);
    resetMemoryStorageForTest();
    resetBackgroundStateForTest();
  });

  afterEach(async () => {
    await closeDb();
  });

  it('shifts weight toward time-habit when user consistently prefers time-relevant items over globally frequent ones', () => {
    let weights = { ...DEFAULT_QUERY_WEIGHTS };
    const skippedFreqItem = makeBreakdown({
      match: 0.85,
      frecency: 0.95,
      time: 0.1,
      dwell: 0.5,
      transition: 0,
      feedback: 0,
      total: 0.62,
    });
    const clickedTimeItem = makeBreakdown({
      match: 0.85,
      frecency: 0.25,
      time: 0.92,
      dwell: 0.5,
      transition: 0,
      feedback: 0,
      total: 0.54,
    });

    for (let step = 0; step < 15; step++) {
      const res = adaptWeightsPairwise({
        currentWeights: weights,
        mode: 'query',
        clicked: clickedTimeItem,
        skippedAbove: [skippedFreqItem],
        stepCount: step,
      });
      expect(res.updated).toBe(true);
      weights = res.nextWeights;
    }

    expect(weights.time).toBeGreaterThan(DEFAULT_QUERY_WEIGHTS.time + 0.06);
    expect(weights.frecency).toBeLessThan(DEFAULT_QUERY_WEIGHTS.frecency - 0.05);
    expect(sumWeights(weights)).toBeCloseTo(1.0, 3);
  });

  it('maintains strict safety bounds and simplex sum=1 under 200 extreme adversarial updates', () => {
    let qWeights = { ...DEFAULT_QUERY_WEIGHTS };
    let zWeights = { ...DEFAULT_ZERO_INPUT_WEIGHTS };

    const extremeClicked = makeBreakdown({
      match: 0.3,
      frecency: 0.0,
      time: 1.0,
      dwell: 1.0,
      transition: 1.0,
      feedback: 1.0,
      total: 0.2,
    });
    const extremeSkipped = makeBreakdown({
      match: 1.0,
      frecency: 1.0,
      time: 0.0,
      dwell: 0.0,
      transition: 0.0,
      feedback: 0.0,
      total: 0.9,
    });

    for (let i = 0; i < 200; i++) {
      qWeights = adaptWeightsPairwise({
        currentWeights: qWeights,
        mode: 'query',
        clicked: extremeClicked,
        skippedAbove: [extremeSkipped],
        stepCount: i,
      }).nextWeights;

      zWeights = adaptWeightsPairwise({
        currentWeights: zWeights,
        mode: 'zero',
        clicked: extremeClicked,
        skippedAbove: [extremeSkipped],
        stepCount: i,
      }).nextWeights;
    }

    for (const k of Object.keys(QUERY_WEIGHT_BOUNDS) as Array<keyof ScoreWeights>) {
      expect(qWeights[k]).toBeGreaterThanOrEqual(QUERY_WEIGHT_BOUNDS[k].min - 0.001);
      expect(qWeights[k]).toBeLessThanOrEqual(QUERY_WEIGHT_BOUNDS[k].max + 0.001);
      expect(zWeights[k]).toBeGreaterThanOrEqual(ZERO_INPUT_WEIGHT_BOUNDS[k].min - 0.001);
      expect(zWeights[k]).toBeLessThanOrEqual(ZERO_INPUT_WEIGHT_BOUNDS[k].max + 0.001);
    }

    expect(zWeights.match).toBe(0);
    expect(sumWeights(qWeights)).toBeCloseTo(1.0, 3);
    expect(sumWeights(zWeights)).toBeCloseTo(1.0, 3);
  });

  it('does not modify weights when clicking #1 (no skipped items above)', () => {
    const res = adaptWeightsPairwise({
      currentWeights: DEFAULT_QUERY_WEIGHTS,
      mode: 'query',
      clicked: makeBreakdown({ total: 0.9 }),
      skippedAbove: [],
      stepCount: 0,
    });
    expect(res.updated).toBe(false);
    expect(res.nextWeights).toEqual(DEFAULT_QUERY_WEIGHTS);
  });

  it('integrates end-to-end with RECORD_SELECTION, respects autoAdaptWeights toggle, and resets cleanly', async () => {
    const now = Date.now();
    const hour = new Date(now).getHours();
    const isWeekend = new Date(now).getDay() === 0 || new Date(now).getDay() === 6;

    const makeProfile = (
      url: string,
      domain: string,
      freq: number,
      hourWeight: number,
    ): UrlProfile => {
      const weekdayHours = createEmptyHours();
      const weekendHours = createEmptyHours();
      if (isWeekend) weekendHours[hour] = hourWeight;
      else weekdayHours[hour] = hourWeight;
      return {
        normalizedUrl: url,
        rawUrl: url,
        domain,
        appKey: domain,
        title: 'Work Portal',
        paramTokens: 'work',
        pinyinFull: 'workportal',
        pinyinAbbr: 'wp',
        visitCount: freq,
        decayedFreq: freq,
        lastVisitAt: now,
        firstVisitAt: now - 86_400_000,
        weekdayHours,
        weekendHours,
        totalDwellMs: 120_000,
        avgDwellMs: 120_000,
        bounceCount: 0,
        isBookmarked: false,
        isPinned: false,
        isBlocked: false,
        selectedCount: 0,
        skipDecay: 0,
      };
    };

    const urlHighFreq = 'https://freq.corp.com/home';
    const urlHighTime = 'https://time.corp.com/home';
    await bulkPutUrlProfiles([
      makeProfile(urlHighFreq, 'freq.corp.com', 50, 0),
      makeProfile(urlHighTime, 'time.corp.com', 5, 30),
    ]);

    // 1. With autoAdaptWeights = false, weights stay untouched
    const disabledSettings: UserSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      autoAdaptWeights: false,
    };
    await saveSettings(disabledSettings);

    const rDisabled = (await handleRuntimeRequest({
      type: 'RECORD_SELECTION',
      query: '',
      selectedUrl: urlHighTime,
      shownTopUrls: [urlHighFreq, urlHighTime],
    })) as { ok: boolean; adapted: boolean };
    expect(rDisabled.adapted).toBe(false);
    expect((await getSettings()).weightLearning.zeroInputSteps).toBe(0);

    // 2. Enable autoAdaptWeights -> clicking #2 triggers weight adaptation
    await handleRuntimeRequest({
      type: 'SAVE_SETTINGS',
      settings: { ...(await getSettings()), autoAdaptWeights: true },
    });

    const rEnabled = (await handleRuntimeRequest({
      type: 'RECORD_SELECTION',
      query: '',
      selectedUrl: urlHighTime,
      shownTopUrls: [urlHighFreq, urlHighTime],
    })) as { ok: boolean; adapted: boolean };
    expect(rEnabled.adapted).toBe(true);

    const afterLearn = await getSettings();
    expect(afterLearn.weightLearning.zeroInputSteps).toBe(1);
    expect(afterLearn.weightLearning.history.length).toBe(1);
    expect(afterLearn.zeroInputWeights.time).toBeGreaterThan(
      DEFAULT_ZERO_INPUT_WEIGHTS.time,
    );

    // 3. RESET_WEIGHT_LEARNING restores default weights and clears history
    await handleRuntimeRequest({ type: 'RESET_WEIGHT_LEARNING' });
    const afterReset = await getSettings();
    expect(afterReset.weightLearning.zeroInputSteps).toBe(0);
    expect(afterReset.weightLearning.history.length).toBe(0);
    expect(afterReset.zeroInputWeights).toEqual(DEFAULT_ZERO_INPUT_WEIGHTS);
  });
});
