import type { RecommendItem } from '../shared/types';

interface ParsedParts {
  pathname: string;
  segments: string[];
  params: Map<string, string>;
  hash: string;
}

const MAX_DIFF_BADGE_LEN = 48;

function parseUrlParts(normalizedUrl: string): ParsedParts {
  try {
    const u = new URL(normalizedUrl);
    const params = new Map<string, string>();
    for (const [k, v] of u.searchParams.entries()) {
      params.set(k, v);
    }
    const pathname = u.pathname || '/';
    return {
      pathname,
      segments: pathname.split('/').filter(Boolean),
      params,
      hash: u.hash || '',
    };
  } catch {
    return {
      pathname: '',
      segments: [],
      params: new Map(),
      hash: '',
    };
  }
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 1)}…`;
}

function formatGroupDiffs(groupItems: RecommendItem[]): void {
  const parsed = groupItems.map((item) => parseUrlParts(item.profile.normalizedUrl));

  // 1. Find common path segment prefix length across the group
  let commonSegCount = parsed[0].segments.length;
  for (let i = 1; i < parsed.length; i++) {
    const segs = parsed[i].segments;
    let k = 0;
    while (k < commonSegCount && k < segs.length && segs[k] === parsed[0].segments[k]) {
      k += 1;
    }
    commonSegCount = k;
  }

  // 2. Find query params that are identical (same key & same value) across every item in the group
  const commonParams = new Set<string>();
  for (const [k, v] of parsed[0].params.entries()) {
    if (parsed.every((p) => p.params.get(k) === v)) {
      commonParams.add(k);
    }
  }

  // 3. Check if hash is identical across the group
  const allSameHash = parsed.every((p) => p.hash === parsed[0].hash);

  for (let i = 0; i < groupItems.length; i++) {
    const p = parsed[i];
    const pieces: string[] = [];

    const diffSegs = p.segments.slice(commonSegCount);
    if (diffSegs.length > 0) {
      pieces.push(`/${diffSegs.join('/')}`);
    }

    const diffParams: string[] = [];
    for (const [k, v] of p.params.entries()) {
      if (!commonParams.has(k)) {
        diffParams.push(`${k}=${v}`);
      }
    }
    if (diffParams.length > 0) {
      pieces.push(`?${diffParams.join('&')}`);
    }

    if (p.hash && !allSameHash) {
      pieces.push(p.hash);
    }

    // Fallback when URLs differ only by trailing path depth vs root
    if (pieces.length === 0) {
      if (p.params.size > 0) {
        const allParams = Array.from(p.params.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join('&');
        pieces.push(`?${allParams}`);
      } else if (p.pathname && p.pathname !== '/') {
        pieces.push(p.pathname);
      } else {
        pieces.push('/');
      }
    }

    groupItems[i].diffBadge = truncate(pieces.join(''), MAX_DIFF_BADGE_LEN);
  }
}

/**
 * Extracts concise distinguishing path/param/hash badges whenever multiple items
 * in the result list share the same domain or identical title.
 */
export function applyDiffBadges(items: RecommendItem[]): RecommendItem[] {
  if (items.length <= 1) return items;

  const byDomain = new Map<string, RecommendItem[]>();
  const byTitle = new Map<string, RecommendItem[]>();

  for (const item of items) {
    const d = item.profile.domain.toLowerCase();
    let dList = byDomain.get(d);
    if (!dList) {
      dList = [];
      byDomain.set(d, dList);
    }
    dList.push(item);

    const t = (item.profile.alias || item.profile.title || '').trim().toLowerCase();
    if (t) {
      let tList = byTitle.get(t);
      if (!tList) {
        tList = [];
        byTitle.set(t, tList);
      }
      tList.push(item);
    }
  }

  for (const group of byDomain.values()) {
    if (group.length >= 2) {
      formatGroupDiffs(group);
    }
  }

  // Also cover edge cases where items share identical title across subdomains
  for (const group of byTitle.values()) {
    if (group.length >= 2 && group.some((item) => !item.diffBadge)) {
      formatGroupDiffs(group);
    }
  }

  return items;
}
