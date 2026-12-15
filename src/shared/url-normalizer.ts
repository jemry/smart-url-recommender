import {
  GLOBAL_DROP_PARAM_PREFIXES,
  GLOBAL_DROP_PARAMS,
  OAUTH_PATH_PATTERNS,
} from './constants';
import {
  classifyParamHeuristically,
  computeAppKey,
  extractParamTokens,
  findMatchingSiteRule,
  getEffectivePort,
  isLikelyEphemeralValue,
  matchDomainPattern,
} from './site-rules';
import type { DomainProfile, NormalizedUrlResult, SiteRule } from './types';

export interface NormalizeOptions {
  siteRules?: SiteRule[];
  domainProfile?: DomainProfile;
  blockedDomains?: string[];
  includeFileUrls?: boolean;
}

const IGNORED_PROTOCOLS = new Set([
  'chrome:',
  'chrome-extension:',
  'chrome-search:',
  'edge:',
  'about:',
  'devtools:',
  'view-source:',
  'javascript:',
  'data:',
  'blob:',
  'moz-extension:',
]);

const SEMANTIC_HASH_KV_RE = /^#[a-zA-Z0-9_-]+=[^&]+/;

function isGlobalDropParam(lowerKey: string): boolean {
  if (GLOBAL_DROP_PARAMS.has(lowerKey)) return true;
  return GLOBAL_DROP_PARAM_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
}

function isOAuthOrSsoUrl(url: URL): boolean {
  const path = url.pathname;
  if (OAUTH_PATH_PATTERNS.some((re) => re.test(path))) {
    return true;
  }
  const params = url.searchParams;
  if (params.has('code') && params.has('state')) {
    return true;
  }
  if (params.has('id_token') || params.has('access_token') || params.has('samlResponse')) {
    return true;
  }
  return false;
}

function shouldKeepHash(hash: string, rule?: SiteRule): boolean {
  if (!hash || hash === '#') return false;
  if (hash.startsWith('#/')) return true;
  if (SEMANTIC_HASH_KV_RE.test(hash)) return true;
  if (rule?.keepHashPatterns && rule.keepHashPatterns.length > 0) {
    for (const pattern of rule.keepHashPatterns) {
      try {
        if (new RegExp(pattern, 'i').test(hash)) {
          return true;
        }
      } catch {
        // Ignore malformed user regex
      }
    }
  }
  return false;
}

export function normalizeUrl(
  rawUrl: string,
  options: NormalizeOptions = {},
): NormalizedUrlResult | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (IGNORED_PROTOCOLS.has(protocol)) return null;
  if (protocol === 'file:' && !options.includeFileUrls) return null;
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'file:') {
    return null;
  }

  const domain = parsed.hostname.toLowerCase();
  if (protocol !== 'file:' && !domain) return null;

  const effectivePort = getEffectivePort(parsed);
  if (
    options.blockedDomains &&
    options.blockedDomains.some((pattern) =>
      matchDomainPattern(domain, pattern, effectivePort),
    )
  ) {
    return null;
  }

  if (isOAuthOrSsoUrl(parsed)) {
    return null;
  }

  const rule = findMatchingSiteRule(domain, options.siteRules ?? [], effectivePort);
  const keepSet = new Set((rule?.keepParams ?? []).map((p) => p.toLowerCase()));
  const dropSet = new Set((rule?.dropParams ?? []).map((p) => p.toLowerCase()));

  const filterAndSortParams = (
    entries: Iterable<[string, string]>,
  ): {
    raw: Array<[string, string]>;
    kept: Array<[string, string]>;
  } => {
    const raw: Array<[string, string]> = [];
    const kept: Array<[string, string]> = [];
    for (const [k, v] of entries) {
      const lowerKey = k.toLowerCase();
      raw.push([k, v]);

      // Layer 1: explicit SiteRule keepParams always wins
      if (keepSet.has(lowerKey)) {
        kept.push([k, v]);
        continue;
      }

      // Layer 2: explicit SiteRule dropParams or global tracking/noise params
      if (dropSet.has(lowerKey) || isGlobalDropParam(lowerKey)) {
        continue;
      }

      // Layer 3: automatic heuristic classification from domainProfile + value shape
      const heuristic = classifyParamHeuristically(lowerKey, options.domainProfile);
      if (heuristic === 'ephemeral') {
        continue;
      }
      if (heuristic === 'unknown' && isLikelyEphemeralValue(v)) {
        continue;
      }

      kept.push([k, v]);
    }

    kept.sort((a, b) => {
      const keyCmp = a[0].localeCompare(b[0]);
      return keyCmp !== 0 ? keyCmp : a[1].localeCompare(b[1]);
    });
    return { raw, kept };
  };

  const mainQuery = filterAndSortParams(parsed.searchParams.entries());
  const rawQueryEntries: Array<[string, string]> = [...mainQuery.raw];
  const keptParams: Array<[string, string]> = mainQuery.kept;

  // Normalize port & pathname
  let portPart = '';
  if (
    parsed.port &&
    !((protocol === 'http:' && parsed.port === '80') ||
      (protocol === 'https:' && parsed.port === '443'))
  ) {
    portPart = `:${parsed.port}`;
  }

  let pathname = parsed.pathname || '/';
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/, '');
  }

  const queryStr =
    keptParams.length > 0
      ? `?${keptParams
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join('&')}`
      : '';

  // Handle SPA hash routes & hash query parameters (e.g. #/app/detail?appName=shop&page=2)
  let keptHash = '';
  const allKeptParamsForKey: Array<[string, string]> = [...keptParams];
  if (shouldKeepHash(parsed.hash, rule)) {
    const qMark = parsed.hash.indexOf('?');
    if (qMark !== -1) {
      const hashPath = parsed.hash.slice(0, qMark);
      const hashSearch = new URLSearchParams(parsed.hash.slice(qMark + 1));
      const hashQuery = filterAndSortParams(hashSearch.entries());
      rawQueryEntries.push(...hashQuery.raw);
      allKeptParamsForKey.push(...hashQuery.kept);
      const hashQueryStr =
        hashQuery.kept.length > 0
          ? `?${hashQuery.kept
              .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
              .join('&')}`
          : '';
      keptHash = `${hashPath}${hashQueryStr}`;
    } else {
      keptHash = parsed.hash;
    }
  }

  const originPart =
    protocol === 'file:' ? 'file://' : `${protocol}//${domain}${portPart}`;
  const pathPart = pathname === '/' && !queryStr && !keptHash ? '' : pathname;
  const normalizedUrl = `${originPart}${pathPart}${queryStr}${keptHash}`;

  const appKey = computeAppKey(
    domain || 'local-file',
    pathname,
    allKeptParamsForKey,
    rule,
  );
  const paramTokens = extractParamTokens(pathname, allKeptParamsForKey, keptHash);

  return {
    normalizedUrl,
    rawUrl,
    domain: domain || 'local-file',
    appKey,
    paramTokens,
    rawQueryEntries,
  };
}
