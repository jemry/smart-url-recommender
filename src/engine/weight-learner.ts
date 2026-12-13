import {
  DEFAULT_QUERY_WEIGHTS,
  DEFAULT_ZERO_INPUT_WEIGHTS,
} from '../shared/constants';
import type {
  ScoreBreakdown,
  ScoreWeights,
  WeightLearningState,
} from '../shared/types';

export interface WeightBounds {
  min: number;
  max: number;
}

export const QUERY_WEIGHT_BOUNDS: Record<keyof ScoreWeights, WeightBounds> = {
  match: { min: 0.25, max: 0.6 },
  frecency: { min: 0.05, max: 0.35 },
  time: { min: 0.03, max: 0.3 },
  dwell: { min: 0.02, max: 0.2 },
  transition: { min: 0.02, max: 0.22 },
  feedback: { min: 0.04, max: 0.28 },
};

export const ZERO_INPUT_WEIGHT_BOUNDS: Record<keyof ScoreWeights, WeightBounds> = {
  match: { min: 0, max: 0 },
  frecency: { min: 0.1, max: 0.48 },
  time: { min: 0.08, max: 0.45 },
  dwell: { min: 0.03, max: 0.25 },
  transition: { min: 0.04, max: 0.35 },
  feedback: { min: 0.04, max: 0.25 },
};

const WEIGHT_KEYS: Array<keyof ScoreWeights> = [
  'match',
  'frecency',
  'time',
  'dwell',
  'transition',
  'feedback',
];

const BASE_LR = 0.035;
const MIN_LR = 0.008;
const LR_DECAY_STEPS = 80;
const PAIRWISE_BETA = 6;
const L2_PRIOR_LAMBDA = 0.06;
const MAX_HISTORY_SNAPSHOTS = 40;

/**
 * Projects a weight vector onto the bounded simplex { w : min_k <= w_k <= max_k, sum(w) = 1 }
 * using iterative clip-and-redistribute projection (guaranteed to converge in a few iterations).
 */
export function projectBoundedSimplex(
  raw: ScoreWeights,
  bounds: Record<keyof ScoreWeights, WeightBounds>,
  hasQuery: boolean,
): ScoreWeights {
  const activeKeys = hasQuery
    ? WEIGHT_KEYS
    : WEIGHT_KEYS.filter((k) => k !== 'match');

  const w: ScoreWeights = { ...raw };
  if (!hasQuery) w.match = 0;

  // Initial clamp
  for (const k of activeKeys) {
    w[k] = Math.min(bounds[k].max, Math.max(bounds[k].min, w[k]));
  }

  for (let iter = 0; iter < 12; iter++) {
    let sum = 0;
    for (const k of activeKeys) sum += w[k];
    const diff = 1 - sum;
    if (Math.abs(diff) < 1e-6) break;

    const freeKeys = activeKeys.filter((k) =>
      diff > 0 ? w[k] < bounds[k].max - 1e-6 : w[k] > bounds[k].min + 1e-6,
    );
    if (freeKeys.length === 0) break;

    const delta = diff / freeKeys.length;
    for (const k of freeKeys) {
      w[k] = Math.min(bounds[k].max, Math.max(bounds[k].min, w[k] + delta));
    }
  }

  // Round to 4 decimal places while preserving exact sum = 1.0
  let roundedSum = 0;
  let maxKey = activeKeys[0];
  for (const k of activeKeys) {
    w[k] = Math.round(w[k] * 10000) / 10000;
    roundedSum += w[k];
    if (w[k] > w[maxKey]) maxKey = k;
  }
  const residual = Math.round((1 - roundedSum) * 10000) / 10000;
  if (residual !== 0) {
    w[maxKey] = Math.round((w[maxKey] + residual) * 10000) / 10000;
  }

  return w;
}

export interface PairwiseAdaptInput {
  currentWeights: ScoreWeights;
  mode: 'query' | 'zero';
  clicked: ScoreBreakdown;
  skippedAbove: ScoreBreakdown[];
  stepCount: number;
}

export interface PairwiseAdaptResult {
  updated: boolean;
  nextWeights: ScoreWeights;
}

/**
 * Bounded L2-regularized pairwise online logistic update.
 * Updates weights only when at least one skipped candidate was ranked ahead of the clicked item.
 */
export function adaptWeightsPairwise(
  input: PairwiseAdaptInput,
): PairwiseAdaptResult {
  const { currentWeights, mode, clicked, skippedAbove, stepCount } = input;
  if (skippedAbove.length === 0) {
    return { updated: false, nextWeights: { ...currentWeights } };
  }

  const hasQuery = mode === 'query';
  const prior = hasQuery ? DEFAULT_QUERY_WEIGHTS : DEFAULT_ZERO_INPUT_WEIGHTS;
  const bounds = hasQuery ? QUERY_WEIGHT_BOUNDS : ZERO_INPUT_WEIGHT_BOUNDS;
  const activeKeys = hasQuery
    ? WEIGHT_KEYS
    : WEIGHT_KEYS.filter((k) => k !== 'match');

  const lr = Math.max(MIN_LR, BASE_LR / (1 + stepCount / LR_DECAY_STEPS));

  // Average gradient across all skipped items ranked above the clicked item
  const gradAccum: ScoreWeights = {
    match: 0,
    frecency: 0,
    time: 0,
    dwell: 0,
    transition: 0,
    feedback: 0,
  };

  for (const skipped of skippedAbove) {
    const scoreDiff = clicked.total - skipped.total;
    const logisticWeight = 1 / (1 + Math.exp(PAIRWISE_BETA * scoreDiff));

    for (const k of activeKeys) {
      const clickedFeat = clicked[k];
      const skippedFeat = skipped[k];
      gradAccum[k] += logisticWeight * (clickedFeat - skippedFeat);
    }
  }

  const invCount = 1 / skippedAbove.length;
  const rawNext: ScoreWeights = { ...currentWeights };

  for (const k of activeKeys) {
    const avgGrad = gradAccum[k] * invCount;
    const l2Pull = L2_PRIOR_LAMBDA * (currentWeights[k] - prior[k]);
    rawNext[k] = currentWeights[k] + lr * (avgGrad - l2Pull);
  }

  const nextWeights = projectBoundedSimplex(rawNext, bounds, hasQuery);
  return { updated: true, nextWeights };
}

export function appendLearningSnapshot(
  state: WeightLearningState,
  mode: 'query' | 'zero',
  weights: ScoreWeights,
  now: number,
): WeightLearningState {
  const nextHistory = [
    ...state.history,
    { ts: now, mode, weights: { ...weights } },
  ];
  if (nextHistory.length > MAX_HISTORY_SNAPSHOTS) {
    nextHistory.splice(0, nextHistory.length - MAX_HISTORY_SNAPSHOTS);
  }
  return {
    querySteps: state.querySteps + (mode === 'query' ? 1 : 0),
    zeroInputSteps: state.zeroInputSteps + (mode === 'zero' ? 1 : 0),
    lastUpdatedAt: now,
    history: nextHistory,
  };
}
