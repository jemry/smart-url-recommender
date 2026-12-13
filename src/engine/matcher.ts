import type { MatchType } from '../shared/types';
import type { IndexedEntry } from './index-cache';

export interface MatchResult {
  matched: boolean;
  score: number;
  matchType: MatchType;
}

export interface PreparedQuery {
  rawLower: string;
  parts: string[];
  compactParts: string[];
  compoundParts: string[];
  compoundCompactParts: string[];
}

const NO_MATCH: MatchResult = { matched: false, score: 0, matchType: 'none' };

export function prepareQuery(rawQuery: string): PreparedQuery {
  const rawLower = rawQuery.trim().toLowerCase();
  if (!rawLower) {
    return {
      rawLower: '',
      parts: [],
      compactParts: [],
      compoundParts: [],
      compoundCompactParts: [],
    };
  }
  const parts = rawLower.split(/\s+/).filter(Boolean);
  const compactParts = parts.map((p) =>
    p.replace(/[^a-z0-9\u4e00-\u9fff]/g, ''),
  );
  // Pre-split hyphen/slash/underscore joined queries (e.g. "shop-prod-rabbitmq" -> ["shop", "prod", "rabbitmq"])
  const compoundParts = rawLower.split(/[\s\-_/\\:]+/).filter(Boolean);
  const compoundCompactParts =
    compoundParts.length > parts.length
      ? compoundParts.map((p) => p.replace(/[^a-z0-9\u4e00-\u9fff]/g, ''))
      : [];

  return {
    rawLower,
    parts,
    compactParts,
    compoundParts:
      compoundParts.length > parts.length ? compoundParts : [],
    compoundCompactParts,
  };
}

function isBoundaryChar(code: number): boolean {
  // / . - _ space ? & = #
  return (
    code === 47 ||
    code === 46 ||
    code === 45 ||
    code === 95 ||
    code === 32 ||
    code === 63 ||
    code === 38 ||
    code === 61 ||
    code === 35
  );
}

/**
 * Evaluates fuzzy subsequence match score in [0.30, 0.60] using native indexOf jumps.
 * Rewards consecutive character runs and word/segment boundary hits (e.g. "ghpr" -> "github.com/.../pulls").
 */
export function fuzzySubsequenceScore(query: string, target: string): number {
  const qLen = query.length;
  const tLen = target.length;
  if (qLen === 0 || tLen === 0 || qLen > tLen) return 0;

  let pos = target.indexOf(query[0]);
  if (pos === -1) return 0;

  const firstMatchIdx = pos;
  let lastMatchIdx = pos;
  let consecutive = 1;
  let maxConsecutive = 1;
  let boundaryHits = pos === 0 || isBoundaryChar(target.charCodeAt(pos - 1)) ? 1 : 0;

  for (let qi = 1; qi < qLen; qi++) {
    pos = target.indexOf(query[qi], lastMatchIdx + 1);
    if (pos === -1) return 0;
    if (pos === lastMatchIdx + 1) {
      consecutive += 1;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 1;
    }
    if (isBoundaryChar(target.charCodeAt(pos - 1))) {
      boundaryHits += 1;
    }
    lastMatchIdx = pos;
  }

  const span = Math.max(1, lastMatchIdx - firstMatchIdx + 1);
  const compactness = qLen / span;
  const boundaryRatio = boundaryHits / qLen;
  const consecutiveRatio = maxConsecutive / qLen;

  const raw = 0.3 + 0.14 * compactness + 0.1 * boundaryRatio + 0.06 * consecutiveRatio;
  return Math.min(0.6, Math.max(0.3, raw));
}

function matchSingleToken(
  entry: IndexedEntry,
  q: string,
  qCompact: string,
  allowFuzzy = true,
): MatchResult {
  let bestScore = 0;
  let bestType: MatchType = 'none';

  // Fast check: `fuzzyTarget` contains alias + bookmarkPath + bookmarkTitle + urlNoProto + title
  const inPrimaryText = entry.fuzzyTarget.indexOf(q) !== -1;

  if (inPrimaryText) {
    // 1. Fast path for highest possible score (1.0): alias prefix or domain/url prefix
    if (
      entry.aliasLower &&
      (entry.aliasLower === q || entry.aliasLower.startsWith(q))
    ) {
      return { matched: true, score: 1.0, matchType: 'alias_prefix' };
    }
    if (entry.domainNoWww.startsWith(q) || entry.urlNoProto.startsWith(q)) {
      return { matched: true, score: 1.0, matchType: 'domain_prefix' };
    }

    if (entry.aliasLower && entry.aliasLower.includes(q)) {
      bestScore = 0.92;
      bestType = 'alias_prefix';
    }

    // 3. Title & custom bookmark title substring match (0.75 ~ 0.90)
    if (bestScore < 0.9 && entry.titleLower) {
      const idx = entry.titleLower.indexOf(q);
      if (idx !== -1) {
        const posFactor = 1 - Math.min(idx, 30) / 30;
        const s = 0.75 + 0.15 * posFactor;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'title_substring';
        }
      }
    }
    if (bestScore < 0.9 && entry.bookmarkTitleLower) {
      const idx = entry.bookmarkTitleLower.indexOf(q);
      if (idx !== -1) {
        const posFactor = 1 - Math.min(idx, 30) / 30;
        const s = 0.76 + 0.14 * posFactor;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'title_substring';
        }
      }
    }

    // 4. Bookmark folder path match (e.g. "shop-prod" -> "ops/shop-prod")
    if (bestScore < 0.88 && entry.bookmarkPathLower) {
      const bIdx = entry.bookmarkPathLower.indexOf(q);
      if (bIdx !== -1) {
        const atBoundary =
          bIdx === 0 ||
          isBoundaryChar(entry.bookmarkPathLower.charCodeAt(bIdx - 1));
        const s = atBoundary ? 0.87 : 0.76;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'param_token';
        }
      }
    }

    // 5. URL substring match (0.75 ~ 0.88)
    if (bestScore < 0.88) {
      const urlIdx = entry.urlNoProto.indexOf(q);
      if (urlIdx !== -1) {
        const posFactor = 1 - Math.min(urlIdx, 40) / 40;
        const s = 0.75 + 0.13 * posFactor;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'url_substring';
        }
      }
    }
  } else if (q.startsWith('http') && entry.urlLower.startsWith(q)) {
    return { matched: true, score: 1.0, matchType: 'domain_prefix' };
  }

  // 6. Key path & identity param token match (0.70 ~ 0.85)
  if (bestScore < 0.84 && entry.paramTokensLower) {
    const pIdx = entry.paramTokensLower.indexOf(q);
    if (pIdx !== -1) {
      const atBoundary = pIdx === 0 || entry.paramTokensLower.charCodeAt(pIdx - 1) === 32;
      const s = atBoundary ? 0.84 : 0.72;
      if (s > bestScore) {
        bestScore = s;
        bestType = 'param_token';
      }
    }
  }

  // 7. Pinyin abbreviation & full pinyin match (0.65 ~ 0.80)
  if (bestScore < 0.8 && qCompact.length >= 1) {
    if (entry.pinyinAbbrLower) {
      const aIdx = entry.pinyinAbbrLower.indexOf(qCompact);
      if (aIdx !== -1) {
        const s = aIdx === 0 ? 0.8 : 0.72;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'pinyin_abbr';
        }
      }
    }
    if (bestScore < 0.78 && entry.pinyinFullLower) {
      const fIdx = entry.pinyinFullLower.indexOf(qCompact);
      if (fIdx !== -1) {
        const s = fIdx === 0 ? 0.78 : 0.68;
        if (s > bestScore) {
          bestScore = s;
          bestType = 'pinyin_full';
        }
      }
    }
  }

  // 8. Fuzzy subsequence fallback (0.30 ~ 0.60) only when no stronger match found
  if (allowFuzzy && bestScore === 0 && qCompact.length >= 2) {
    const fuzzy = fuzzySubsequenceScore(qCompact, entry.fuzzyTarget);
    if (fuzzy > 0) {
      return { matched: true, score: fuzzy, matchType: 'fuzzy' };
    }
  }

  if (bestScore === 0) return NO_MATCH;
  return { matched: true, score: bestScore, matchType: bestType };
}

function matchAllParts(
  entry: IndexedEntry,
  parts: string[],
  compactParts: string[],
  allowFuzzy: boolean,
): MatchResult {
  let totalScore = 0;
  let primaryType: MatchType = 'none';
  let maxTokenScore = 0;

  for (let i = 0; i < parts.length; i++) {
    const res = matchSingleToken(entry, parts[i], compactParts[i], allowFuzzy);
    if (!res.matched) {
      return NO_MATCH;
    }
    totalScore += res.score;
    if (res.score > maxTokenScore) {
      maxTokenScore = res.score;
      primaryType = res.matchType;
    }
  }

  return {
    matched: true,
    score: Math.min(1, totalScore / parts.length),
    matchType: primaryType,
  };
}

export function matchPreparedQuery(
  entry: IndexedEntry,
  prepared: PreparedQuery,
  hasQueryBinding = false,
): MatchResult {
  const { parts, compactParts, compoundParts, compoundCompactParts } = prepared;
  if (parts.length === 0) {
    return { matched: true, score: 0, matchType: 'none' };
  }

  if (parts.length === 1) {
    // Try direct match first (without fuzzy), then compound split (e.g. "shop-prod-rabbitmq"), then fuzzy
    const direct = matchSingleToken(entry, parts[0], compactParts[0], false);
    if (direct.matched) return direct;

    if (compoundParts.length >= 2) {
      const compoundRes = matchAllParts(
        entry,
        compoundParts,
        compoundCompactParts,
        false,
      );
      if (compoundRes.matched) {
        return {
          ...compoundRes,
          score: Math.min(0.95, compoundRes.score),
        };
      }
    }

    if (compactParts[0].length >= 2) {
      const fuzzy = fuzzySubsequenceScore(compactParts[0], entry.fuzzyTarget);
      if (fuzzy > 0) {
        return { matched: true, score: fuzzy, matchType: 'fuzzy' };
      }
    }

    if (hasQueryBinding) {
      return { matched: true, score: 0.85, matchType: 'query_binding' };
    }
    return NO_MATCH;
  }

  // Multi-word space-separated query
  const multi = matchAllParts(entry, parts, compactParts, true);
  if (multi.matched) return multi;

  // Fallback for multi-word queries that also include hyphenated compounds
  if (compoundParts.length > parts.length) {
    const compoundMulti = matchAllParts(
      entry,
      compoundParts,
      compoundCompactParts,
      true,
    );
    if (compoundMulti.matched) return compoundMulti;
  }

  if (hasQueryBinding) {
    return { matched: true, score: 0.85, matchType: 'query_binding' };
  }
  return NO_MATCH;
}

/**
 * Convenience wrapper for single-entry matching.
 */
export function matchEntry(
  entry: IndexedEntry,
  rawQuery: string,
  hasQueryBinding = false,
): MatchResult {
  return matchPreparedQuery(entry, prepareQuery(rawQuery), hasQueryBinding);
}
