import {
  BOUNCE_THRESHOLD_MS,
  DECAY_LAMBDA,
  DWELL_SATURATION_SEC,
  FINE_TRANSITION_CONFIDENCE_K,
  GAUSSIAN_SIGMA_HOURS,
  LAPLACE_HOUR_ALPHA,
  MS_PER_DAY,
  TRANSITION_ALPHA,
} from '../shared/constants';
import type {
  MatchType,
  RecommendContext,
  ScoreBreakdown,
  ScoreWeights,
  TransitionEdge,
  UrlProfile,
} from '../shared/types';

const TWO_SIGMA_SQ = 2 * GAUSSIAN_SIGMA_HOURS * GAUSSIAN_SIGMA_HOURS;
const LOG1P_DWELL_SAT = Math.log1p(DWELL_SATURATION_SEC);
const LOG1P_10 = Math.log1p(10);
const LOG1P_4 = Math.log1p(4);

export function computeDecayedValue(value: number, deltaMs: number): number {
  if (value <= 0) return 0;
  if (deltaMs <= 0) return value;
  const deltaDays = deltaMs / MS_PER_DAY;
  return value * Math.exp(-DECAY_LAMBDA * deltaDays);
}

export function computeFrecencyScore(
  profile: UrlProfile,
  now: number,
  maxDecayedFreq: number,
  precomputedLogDenom?: number,
  domainBoostFreq = 0,
): number {
  const decayedNow = computeDecayedValue(
    profile.decayedFreq,
    Math.max(0, now - profile.lastVisitAt),
  );
  const effectiveFreq = decayedNow + domainBoostFreq;
  if (effectiveFreq <= 0) return 0;
  const denom = precomputedLogDenom ?? Math.log1p(Math.max(1, maxDecayedFreq));
  return Math.min(1, Math.log1p(effectiveFreq) / denom);
}

export function computeCircularHourDistance(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 24;
  return Math.min(diff, 24 - diff);
}

export function isWeekendTimestamp(timestampMs: number): boolean {
  const day = new Date(timestampMs).getDay();
  return day === 0 || day === 6;
}

export interface PrecomputedTimeKernel {
  hour: number;
  isWeekend: boolean;
  kernel: Float64Array;
  kernelAvgRatio: number; // kernelTotal / 24
}

export function buildTimeKernel(now: number): PrecomputedTimeKernel {
  const date = new Date(now);
  const hour = date.getHours();
  const isWeekend = date.getDay() === 0 || date.getDay() === 6;
  const currentHour = hour + date.getMinutes() / 60;
  const kernel = new Float64Array(24);
  let kernelTotal = 0;

  for (let k = 0; k < 24; k++) {
    const dist = computeCircularHourDistance(currentHour, k);
    const val = Math.exp(-(dist * dist) / TWO_SIGMA_SQ);
    kernel[k] = val;
    kernelTotal += val;
  }

  return {
    hour,
    isWeekend,
    kernel,
    kernelAvgRatio: kernelTotal / 24,
  };
}

/**
 * Computes hourly habit score using a 24-hour circular Gaussian kernel
 * with Laplace confidence smoothing to avoid single-visit spikes.
 */
export function computeTimeHabitScore(
  profile: UrlProfile,
  now: number,
  precomputed?: PrecomputedTimeKernel,
): number {
  const tk = precomputed ?? buildTimeKernel(now);
  const hours = tk.isWeekend ? profile.weekendHours : profile.weekdayHours;
  if (!hours || hours.length !== 24) return 0;

  let totalWeight = 0;
  let weightedSum = 0;
  const kernel = tk.kernel;

  for (let k = 0; k < 24; k++) {
    const hVal = hours[k];
    if (hVal > 0) {
      totalWeight += hVal;
      weightedSum += hVal * kernel[k];
    }
  }

  if (totalWeight <= 0 || weightedSum <= 0) return 0;

  const expectedUniform = totalWeight * tk.kernelAvgRatio;
  const ratio = weightedSum / Math.max(0.0001, expectedUniform);
  const relativePref = ratio / (ratio + 1.5);
  const confidence = totalWeight / (totalWeight + LAPLACE_HOUR_ALPHA);

  return Math.min(1, relativePref * confidence);
}

export function computeDwellScore(profile: UrlProfile): number {
  if (profile.totalDwellMs <= 0 && profile.bounceCount === 0) {
    return 0.5;
  }

  const avgSec = Math.max(0, profile.avgDwellMs / 1000);
  const baseScore = Math.min(1, Math.log1p(avgSec) / LOG1P_DWELL_SAT);

  const visits = Math.max(1, profile.visitCount);
  const bounceRate = profile.bounceCount / visits;

  if (profile.avgDwellMs < BOUNCE_THRESHOLD_MS && profile.bounceCount > 0) {
    const penaltyFactor = Math.max(0.2, 1 - bounceRate * 0.8);
    return Math.min(0.2, Math.max(0.05, baseScore * penaltyFactor));
  }

  if (bounceRate >= 0.5 && profile.bounceCount >= 2) {
    return Math.max(0.2, baseScore * (1 - bounceRate * 0.5));
  }

  return baseScore;
}

export interface TransitionLookup {
  getTransitions(fromKey: string): TransitionEdge[];
}

export interface PrecomputedTransitionScores {
  scores: Map<string, { score: number; usedFine: boolean }>;
}

/**
 * Precomputes all outgoing transition scores for the active context in O(E) once per query,
 * avoiding O(N * E) re-scans across thousands of candidates.
 */
export function buildTransitionScoreMap(
  ctx: RecommendContext,
  lookup: TransitionLookup,
): PrecomputedTransitionScores {
  const scores = new Map<string, { score: number; usedFine: boolean }>();
  if (!ctx.activeDomain && !ctx.activeUrl && !ctx.activeAppKey) {
    return { scores };
  }

  const fineByTarget = new Map<string, number>();
  let fineTotal = 0;

  const accumulateFine = (key: string | undefined, expectedLevel: 'url' | 'app') => {
    if (!key) return;
    for (const edge of lookup.getTransitions(key)) {
      if (edge.fromLevel !== expectedLevel) continue;
      if (ctx.activeUrl && edge.toUrl === ctx.activeUrl) continue;
      const w = computeDecayedValue(
        edge.weight,
        Math.max(0, ctx.now - edge.lastTransitionAt),
      );
      if (w <= 0) continue;
      fineTotal += w;
      fineByTarget.set(edge.toUrl, (fineByTarget.get(edge.toUrl) ?? 0) + w);
    }
  };

  accumulateFine(ctx.activeUrl, 'url');
  if (ctx.activeAppKey && ctx.activeAppKey !== ctx.activeDomain) {
    accumulateFine(ctx.activeAppKey, 'app');
  }

  const domByTarget = new Map<string, number>();
  let domTotal = 0;
  if (ctx.activeDomain) {
    for (const edge of lookup.getTransitions(ctx.activeDomain)) {
      if (edge.fromLevel !== 'domain') continue;
      if (ctx.activeUrl && edge.toUrl === ctx.activeUrl) continue;
      const w = computeDecayedValue(
        edge.weight,
        Math.max(0, ctx.now - edge.lastTransitionAt),
      );
      if (w <= 0) continue;
      domTotal += w;
      domByTarget.set(edge.toUrl, (domByTarget.get(edge.toUrl) ?? 0) + w);
    }
  }

  if (fineTotal <= 0 && domTotal <= 0) {
    return { scores };
  }

  const gamma =
    fineTotal > 0 ? fineTotal / (fineTotal + FINE_TRANSITION_CONFIDENCE_K) : 0;

  const allTargets = new Set<string>([
    ...fineByTarget.keys(),
    ...domByTarget.keys(),
  ]);

  for (const targetUrl of allTargets) {
    const fineW = fineByTarget.get(targetUrl) ?? 0;
    const domW = domByTarget.get(targetUrl) ?? 0;
    const fineProb = fineW > 0 ? fineW / (fineTotal + TRANSITION_ALPHA) : 0;
    const domProb = domW > 0 ? domW / (domTotal + TRANSITION_ALPHA) : 0;
    const score = Math.min(1, gamma * fineProb + (1 - gamma) * domProb);
    if (score > 0) {
      scores.set(targetUrl, {
        score,
        usedFine: fineProb > 0 && gamma >= 0.25,
      });
    }
  }

  return { scores };
}

/**
 * Single-target convenience API (used by unit tests & isolated calls).
 */
export function computeTransitionScore(
  targetUrl: string,
  ctx: RecommendContext,
  lookup: TransitionLookup,
): { score: number; usedFine: boolean } {
  const pre = buildTransitionScoreMap(ctx, lookup);
  return pre.scores.get(targetUrl) ?? { score: 0, usedFine: false };
}

export function computeFeedbackScores(
  profile: UrlProfile,
  queryBindingWeight: number,
  now: number,
): { bookmark: number; feedback: number; hasStrongBinding: boolean } {
  const bookmark = profile.isBookmarked ? 0.3 : 0;
  const clickBoost =
    profile.selectedCount > 0
      ? Math.min(0.45, (Math.log1p(profile.selectedCount) / LOG1P_10) * 0.45)
      : 0;

  const bindingBoost =
    queryBindingWeight > 0
      ? Math.min(0.95, (Math.log1p(queryBindingWeight) / LOG1P_4) * 0.95)
      : 0;

  const decayedSkip =
    profile.skipDecay > 0 && profile.lastShownAt
      ? computeDecayedValue(
          profile.skipDecay,
          Math.max(0, now - profile.lastShownAt),
        )
      : profile.skipDecay;

  const skipPenalty = decayedSkip > 0 ? Math.min(0.9, decayedSkip * 0.18) : 0;

  const combined = Math.max(
    -0.85,
    Math.min(1.0, bookmark + clickBoost + bindingBoost - skipPenalty),
  );

  return {
    bookmark,
    feedback: combined,
    hasStrongBinding: queryBindingWeight >= 1.5,
  };
}

export function normalizeWeights(weights: ScoreWeights, hasQuery: boolean): ScoreWeights {
  const effective: ScoreWeights = {
    match: hasQuery ? Math.max(0, weights.match) : 0,
    frecency: Math.max(0, weights.frecency),
    time: Math.max(0, weights.time),
    dwell: Math.max(0, weights.dwell),
    transition: Math.max(0, weights.transition),
    feedback: Math.max(0, weights.feedback),
  };

  const sum =
    effective.match +
    effective.frecency +
    effective.time +
    effective.dwell +
    effective.transition +
    effective.feedback;

  if (sum <= 0) {
    return {
      match: hasQuery ? 0.4 : 0,
      frecency: hasQuery ? 0.2 : 0.35,
      time: hasQuery ? 0.14 : 0.28,
      dwell: hasQuery ? 0.08 : 0.11,
      transition: hasQuery ? 0.06 : 0.15,
      feedback: hasQuery ? 0.12 : 0.11,
    };
  }

  return {
    match: effective.match / sum,
    frecency: effective.frecency / sum,
    time: effective.time / sum,
    dwell: effective.dwell / sum,
    transition: effective.transition / sum,
    feedback: effective.feedback / sum,
  };
}

export interface ScoringPreparedContext {
  ctx: RecommendContext;
  weights: ScoreWeights;
  hasQuery: boolean;
  maxDecayedFreq: number;
  logMaxFreq: number;
  timeKernel: PrecomputedTimeKernel;
  transitionScores: Map<string, { score: number; usedFine: boolean }>;
}

export function prepareScoringContext(params: {
  ctx: RecommendContext;
  weights: ScoreWeights;
  hasQuery: boolean;
  maxDecayedFreq: number;
  transitionLookup: TransitionLookup;
}): ScoringPreparedContext {
  return {
    ctx: params.ctx,
    weights: normalizeWeights(params.weights, params.hasQuery),
    hasQuery: params.hasQuery,
    maxDecayedFreq: params.maxDecayedFreq,
    logMaxFreq: Math.log1p(Math.max(1, params.maxDecayedFreq)),
    timeKernel: buildTimeKernel(params.ctx.now),
    transitionScores: buildTransitionScoreMap(params.ctx, params.transitionLookup)
      .scores,
  };
}

export function scoreCandidateFast(
  prepared: ScoringPreparedContext,
  profile: UrlProfile,
  matchScore: number,
  queryBindingWeight: number,
  domainBoostFreq = 0,
): number {
  const w = prepared.weights;
  const now = prepared.ctx.now;

  const frecency = computeFrecencyScore(
    profile,
    now,
    prepared.maxDecayedFreq,
    prepared.logMaxFreq,
    domainBoostFreq,
  );
  const time = computeTimeHabitScore(profile, now, prepared.timeKernel);
  const dwell = computeDwellScore(profile);
  const trans = prepared.transitionScores.get(profile.normalizedUrl);
  const transScore = trans ? trans.score : 0;
  const fb = computeFeedbackScores(profile, queryBindingWeight, now);

  const queryBindingLift =
    prepared.hasQuery && fb.hasStrongBinding
      ? Math.min(0.28, Math.log1p(queryBindingWeight) * 0.16)
      : 0;

  return (
    w.match * matchScore +
    w.frecency * frecency +
    w.time * time +
    w.dwell * dwell +
    w.transition * transScore +
    w.feedback * fb.feedback +
    queryBindingLift
  );
}

export function explainCandidate(
  prepared: ScoringPreparedContext,
  profile: UrlProfile,
  matchScore: number,
  matchType: MatchType,
  queryBindingWeight: number,
  domainBoostFreq = 0,
): { score: number; breakdown: ScoreBreakdown; reason: string } {
  const w = prepared.weights;
  const now = prepared.ctx.now;

  const frecency = computeFrecencyScore(
    profile,
    now,
    prepared.maxDecayedFreq,
    prepared.logMaxFreq,
    domainBoostFreq,
  );
  const time = computeTimeHabitScore(profile, now, prepared.timeKernel);
  const dwell = computeDwellScore(profile);
  const trans = prepared.transitionScores.get(profile.normalizedUrl) ?? {
    score: 0,
    usedFine: false,
  };
  const fb = computeFeedbackScores(profile, queryBindingWeight, now);

  const weightedMatch = w.match * matchScore;
  const weightedFrecency = w.frecency * frecency;
  const weightedTime = w.time * time;
  const weightedDwell = w.dwell * dwell;
  const weightedTransition = w.transition * trans.score;
  const weightedFeedback = w.feedback * fb.feedback;

  const queryBindingLift =
    prepared.hasQuery && fb.hasStrongBinding
      ? Math.min(0.28, Math.log1p(queryBindingWeight) * 0.16)
      : 0;

  const total =
    weightedMatch +
    weightedFrecency +
    weightedTime +
    weightedDwell +
    weightedTransition +
    weightedFeedback +
    queryBindingLift;

  const breakdown: ScoreBreakdown = {
    match: round4(matchScore),
    frecency: round4(frecency),
    time: round4(time),
    dwell: round4(dwell),
    transition: round4(trans.score),
    bookmark: round4(fb.bookmark),
    feedback: round4(fb.feedback),
    weightedMatch: round4(weightedMatch),
    weightedFrecency: round4(weightedFrecency),
    weightedTime: round4(weightedTime),
    weightedDwell: round4(weightedDwell),
    weightedTransition: round4(weightedTransition),
    weightedFeedback: round4(weightedFeedback + queryBindingLift),
    total: round4(total),
    matchType,
  };

  const reason = buildReasonLabel({
    profile,
    breakdown,
    ctx: prepared.ctx,
    hour: prepared.timeKernel.hour,
    weekend: prepared.timeKernel.isWeekend,
    hasStrongBinding: prepared.hasQuery && fb.hasStrongBinding,
    usedFineTransition: trans.usedFine,
  });

  return { score: total, breakdown, reason };
}

function buildReasonLabel(params: {
  profile: UrlProfile;
  breakdown: ScoreBreakdown;
  ctx: RecommendContext;
  hour: number;
  weekend: boolean;
  hasStrongBinding: boolean;
  usedFineTransition: boolean;
}): string {
  const {
    profile,
    breakdown,
    ctx,
    hour,
    weekend,
    hasStrongBinding,
    usedFineTransition,
  } = params;

  if (profile.isPinned) return '已置顶';
  if (hasStrongBinding) return '常用快捷键直达';

  const candidates: Array<{ score: number; label: string }> = [
    {
      score: breakdown.weightedTime,
      label: weekend ? `周末 ${hour} 点常用` : `工作日 ${hour} 点高频`,
    },
    {
      score: breakdown.weightedTransition,
      label:
        usedFineTransition && ctx.activeAppKey && ctx.activeAppKey !== ctx.activeDomain
          ? '常在当前应用后打开'
          : `常在 ${ctx.activeDomain ?? '当前页'} 后打开`,
    },
    {
      score: breakdown.weightedFrecency,
      label: '近期高频',
    },
    {
      score: breakdown.dwell > 0.7 ? breakdown.weightedDwell : 0,
      label: '深度浏览',
    },
  ];

  candidates.sort((a, b) => b.score - a.score);
  if (candidates[0].score > 0.03) {
    return candidates[0].label;
  }
  if (profile.isBookmarked) return '书签';
  return '历史常访';
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
