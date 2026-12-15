import { matchesAnyDomainPattern } from './site-rules';
import type {
  UrlProfile,
  WorkModeSettings,
  WorkWhitelistSuggestion,
} from './types';

const TIME_RE = /^(\d{1,2}):(\d{2})$/;

export function parseTimeToMinutes(hhmm: string): number | null {
  const m = TIME_RE.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h === 24 && min === 0) return 24 * 60;
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Checks whether the given timestamp falls inside configured working hours.
 * Supports multiple daily intervals as well as overnight intervals (e.g. 22:00 -> 06:00).
 */
export function isWithinWorkHours(
  workMode: WorkModeSettings | undefined,
  now: number,
): boolean {
  if (!workMode || !workMode.enabled) return false;
  if (!workMode.days || workMode.days.length === 0) return false;
  if (!workMode.ranges || workMode.ranges.length === 0) return false;

  const date = new Date(now);
  const day = date.getDay();
  const prevDay = (day + 6) % 7;
  const currentMin = date.getHours() * 60 + date.getMinutes();

  for (const range of workMode.ranges) {
    const startMin = parseTimeToMinutes(range.start);
    const endMin = parseTimeToMinutes(range.end);
    if (startMin === null || endMin === null || startMin === endMin) continue;

    if (startMin < endMin) {
      if (
        workMode.days.includes(day) &&
        currentMin >= startMin &&
        currentMin < endMin
      ) {
        return true;
      }
    } else {
      // Overnight window: e.g., 22:00 - 06:00
      if (workMode.days.includes(day) && currentMin >= startMin) {
        return true;
      }
      if (workMode.days.includes(prevDay) && currentMin < endMin) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Determines whether a profile is allowed to be searched or recommended during active work hours.
 */
export function isProfileAllowedInWorkMode(
  profile: UrlProfile,
  workMode: WorkModeSettings,
): boolean {
  if (workMode.includeBookmarks && profile.isBookmarked) {
    return true;
  }
  return matchesAnyDomainPattern(
    profile.domain,
    profile.normalizedUrl,
    workMode.whitelistDomains,
  );
}

/**
 * Builds boolean masks (length 24) indicating which weekday/weekend hours fall inside configured work ranges.
 */
export function buildWorkHourMasks(workMode: WorkModeSettings): {
  weekdayMask: boolean[];
  weekendMask: boolean[];
} {
  const weekdayMask = new Array<boolean>(24).fill(false);
  const weekendMask = new Array<boolean>(24).fill(false);

  const hasWeekday = workMode.days.some((d) => d >= 1 && d <= 5);
  const hasWeekend = workMode.days.includes(0) || workMode.days.includes(6);

  for (const range of workMode.ranges) {
    const startMin = parseTimeToMinutes(range.start);
    const endMin = parseTimeToMinutes(range.end);
    if (startMin === null || endMin === null || startMin === endMin) continue;

    for (let h = 0; h < 24; h++) {
      const midMin = h * 60 + 30;
      const inRange =
        startMin < endMin
          ? midMin >= startMin && midMin < endMin
          : midMin >= startMin || midMin < endMin;
      if (!inRange) continue;
      if (hasWeekday) weekdayMask[h] = true;
      if (hasWeekend) weekendMask[h] = true;
    }
  }

  return { weekdayMask, weekendMask };
}

export interface SuggestWhitelistOptions {
  blockedDomains?: string[];
  limit?: number;
  minVisits?: number;
}

/**
 * Mines local browsing history profiles to discover frequently visited work-hour domains
 * that are not yet whitelisted, blocked, or explicitly dismissed by the user.
 */
export function suggestWorkWhitelistFromHistory(
  profiles: UrlProfile[],
  workMode: WorkModeSettings,
  options: SuggestWhitelistOptions = {},
): WorkWhitelistSuggestion[] {
  const blockedDomains = options.blockedDomains ?? [];
  const limit = options.limit ?? 20;
  const minVisits = options.minVisits ?? 3;
  const { weekdayMask, weekendMask } = buildWorkHourMasks(workMode);

  interface DomainAgg {
    domain: string;
    totalVisits: number;
    decayedFreq: number;
    pageCount: number;
    workWeight: number;
    offWeight: number;
    dwellWeightedSum: number;
    dwellVisits: number;
    bounceVisits: number;
  }

  const aggMap = new Map<string, DomainAgg>();

  for (const p of profiles) {
    if (p.isBlocked) continue;
    const domain = p.domain.toLowerCase();
    if (!domain || domain === 'local-file') continue;

    if (matchesAnyDomainPattern(domain, p.normalizedUrl, blockedDomains)) {
      continue;
    }
    if (matchesAnyDomainPattern(domain, p.normalizedUrl, workMode.whitelistDomains)) {
      continue;
    }
    if (
      matchesAnyDomainPattern(
        domain,
        p.normalizedUrl,
        workMode.dismissedWhitelistDomains,
      )
    ) {
      continue;
    }

    let agg = aggMap.get(domain);
    if (!agg) {
      agg = {
        domain,
        totalVisits: 0,
        decayedFreq: 0,
        pageCount: 0,
        workWeight: 0,
        offWeight: 0,
        dwellWeightedSum: 0,
        dwellVisits: 0,
        bounceVisits: 0,
      };
      aggMap.set(domain, agg);
    }

    agg.totalVisits += p.visitCount;
    agg.decayedFreq += p.decayedFreq;
    agg.pageCount += 1;
    agg.bounceVisits += p.bounceCount;

    if (p.avgDwellMs > 0) {
      const w = Math.max(1, p.visitCount);
      agg.dwellWeightedSum += p.avgDwellMs * w;
      agg.dwellVisits += w;
    }

    for (let h = 0; h < 24; h++) {
      const wd = p.weekdayHours[h] ?? 0;
      if (wd > 0) {
        if (weekdayMask[h]) agg.workWeight += wd;
        else agg.offWeight += wd;
      }
      const we = p.weekendHours[h] ?? 0;
      if (we > 0) {
        if (weekendMask[h]) agg.workWeight += we;
        else agg.offWeight += we;
      }
    }
  }

  let maxFreq = 1;
  for (const agg of aggMap.values()) {
    if (agg.decayedFreq > maxFreq) maxFreq = agg.decayedFreq;
  }
  const logMaxFreq = Math.log1p(maxFreq);

  const suggestions: WorkWhitelistSuggestion[] = [];

  for (const agg of aggMap.values()) {
    if (agg.totalVisits < minVisits) continue;
    const totalHourWeight = agg.workWeight + agg.offWeight;
    if (totalHourWeight <= 0 || agg.workWeight <= 0) continue;

    const avgDwellMs =
      agg.dwellVisits > 0 ? agg.dwellWeightedSum / agg.dwellVisits : 0;
    const bounceRate = agg.bounceVisits / Math.max(1, agg.totalVisits);

    // Exclude bounce-heavy / transient redirect domains
    if (avgDwellMs > 0 && avgDwellMs < 3_000 && bounceRate >= 0.6) {
      continue;
    }

    const workHourRatio = agg.workWeight / totalHourWeight;
    // Skip clearly off-hour / leisure-only domains (< 45% during work hours)
    if (workHourRatio < 0.45) continue;

    const freqNorm = Math.min(1, Math.log1p(agg.decayedFreq) / logMaxFreq);
    const dwellNorm =
      avgDwellMs > 0
        ? Math.min(1, Math.log1p(avgDwellMs / 1000) / Math.log1p(300))
        : 0.5;

    const workScore =
      0.55 * workHourRatio + 0.3 * freqNorm + 0.15 * dwellNorm;

    const isHighConfidence =
      agg.totalVisits >= 5 &&
      workHourRatio >= 0.65 &&
      (avgDwellMs === 0 || avgDwellMs >= 5_000);

    const pct = Math.round(workHourRatio * 100);
    const dwellLabel =
      avgDwellMs >= 60_000
        ? ` · 均停 ${(avgDwellMs / 60_000).toFixed(1)}m`
        : avgDwellMs >= 1_000
          ? ` · 均停 ${Math.round(avgDwellMs / 1000)}s`
          : '';

    suggestions.push({
      domain: agg.domain,
      totalVisits: agg.totalVisits,
      decayedFreq: Math.round(agg.decayedFreq * 100) / 100,
      pageCount: agg.pageCount,
      workHourRatio: Math.round(workHourRatio * 1000) / 1000,
      avgDwellMs: Math.round(avgDwellMs),
      workScore: Math.round(workScore * 10000) / 10000,
      isHighConfidence,
      reason: `工作时段占比 ${pct}% · 访问 ${agg.totalVisits} 次${dwellLabel}`,
    });
  }

  suggestions.sort((a, b) => {
    if (b.workScore !== a.workScore) return b.workScore - a.workScore;
    return b.totalVisits - a.totalVisits;
  });

  return suggestions.slice(0, limit);
}

/**
 * Computes an updated WorkModeSettings by automatically merging high-confidence
 * work domains mined from browsing history (capped per sync to keep whitelist clean).
 */
export function autoMaintainWorkWhitelist(
  profiles: UrlProfile[],
  workMode: WorkModeSettings,
  blockedDomains: string[] = [],
  maxAutoTotal = 30,
): { nextWorkMode: WorkModeSettings; addedDomains: string[] } {
  const existingAutoCount = workMode.autoAddedWhitelistDomains.length;
  const remainingSlots = Math.max(0, maxAutoTotal - existingAutoCount);
  if (remainingSlots === 0) {
    return { nextWorkMode: workMode, addedDomains: [] };
  }

  const candidates = suggestWorkWhitelistFromHistory(profiles, workMode, {
    blockedDomains,
    limit: remainingSlots,
    minVisits: 5,
  }).filter((s) => s.isHighConfidence);

  if (candidates.length === 0) {
    return { nextWorkMode: workMode, addedDomains: [] };
  }

  const addedDomains = candidates.map((c) => c.domain);
  const nextWorkMode: WorkModeSettings = {
    ...workMode,
    whitelistDomains: Array.from(
      new Set([...workMode.whitelistDomains, ...addedDomains]),
    ),
    autoAddedWhitelistDomains: Array.from(
      new Set([...workMode.autoAddedWhitelistDomains, ...addedDomains]),
    ),
  };

  return { nextWorkMode, addedDomains };
}
