import type { DomainProfile, ParamStat, SiteRule } from './types';

const MAX_TRACKED_PARAMS_PER_DOMAIN = 40;
const MAX_UNIQUE_VALUES_PER_PARAM = 25;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_RE = /^[0-9a-f]{24,}$/i;
const EPOCH_MS_RE = /^1[6-9]\d{11}$/;
const OCTET_RE = /^\d{1,3}$/;
const PREFIX_LEN_RE = /^\d{1,2}$/;

// Semantic identity parameter names that should never be heuristically dropped even with >25 apps/services
const PROTECTED_IDENTITY_PARAMS = new Set([
  'app',
  'appid',
  'app_id',
  'appname',
  'app_name',
  'appcode',
  'app_code',
  'service',
  'serviceid',
  'servicename',
  'service_name',
  'project',
  'projectid',
  'project_id',
  'projectname',
  'project_name',
  'space',
  'spaceid',
  'space_id',
  'workspace',
  'workspaceid',
  'tenant',
  'namespace',
  'ns',
  'env',
  'cluster',
  'tab',
  'module',
  'view',
  'table',
  'sheet',
  'board',
  'repo',
  'branch',
]);

export function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (let i = 0; i < 4; i++) {
    const part = parts[i];
    if (!OCTET_RE.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function matchIpv4Cidr(ipNum: number, pattern: string): boolean {
  const slashIdx = pattern.indexOf('/');
  if (slashIdx === -1) return false;
  const baseIp = parseIpv4(pattern.slice(0, slashIdx));
  const prefixStr = pattern.slice(slashIdx + 1);
  if (baseIp === null || !PREFIX_LEN_RE.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipNum & mask) >>> 0) === ((baseIp & mask) >>> 0);
}

function matchIpv4Wildcard(domain: string, pattern: string): boolean {
  const trimmed = pattern.endsWith('.') ? `${pattern}*` : pattern;
  const patParts = trimmed.split('.');
  if (patParts.length < 2 || patParts.length > 4) return false;
  if (!patParts.some((p) => p === '*')) return false;

  const ipParts = domain.split('.');
  if (ipParts.length !== 4) return false;

  for (let i = 0; i < patParts.length; i++) {
    const p = patParts[i];
    if (p === '*') {
      if (i === patParts.length - 1) return true;
      continue;
    }
    if (!OCTET_RE.test(p) || Number(p) !== Number(ipParts[i])) {
      return false;
    }
  }
  return patParts.length === 4;
}

/**
 * Matches a hostname or IPv4 address against a rule pattern.
 * Supports:
 * - Exact domain or IP: "github.com", "10.0.0.1"
 * - Subdomain wildcard: "*.feishu.cn"
 * - IPv4 CIDR subnet: "10.0.0.0/8", "192.168.0.0/16", "172.16.0.0/12"
 * - IPv4 prefix wildcard: "10.*", "192.168.*", "10.20.30.*", "192.168."
 */
export function matchDomainPattern(domain: string, pattern: string): boolean {
  const normDomain = domain.trim().toLowerCase();
  const normPattern = pattern.trim().toLowerCase();
  if (!normPattern || !normDomain) return false;
  if (normPattern === normDomain) return true;
  if (normPattern.startsWith('*.')) {
    const suffix = normPattern.slice(2);
    return normDomain === suffix || normDomain.endsWith(`.${suffix}`);
  }
  const ipNum = parseIpv4(normDomain);
  if (ipNum !== null) {
    if (normPattern.includes('/') && matchIpv4Cidr(ipNum, normPattern)) {
      return true;
    }
    if (
      (normPattern.includes('*') || normPattern.endsWith('.')) &&
      matchIpv4Wildcard(normDomain, normPattern)
    ) {
      return true;
    }
  }
  return false;
}

export function findMatchingSiteRule(
  domain: string,
  rules: SiteRule[],
): SiteRule | undefined {
  // Exact matches take priority over wildcard patterns
  let wildcardMatch: SiteRule | undefined;
  for (const rule of rules) {
    if (rule.domainPattern.trim().toLowerCase() === domain.toLowerCase()) {
      return rule;
    }
    if (!wildcardMatch && matchDomainPattern(domain, rule.domainPattern)) {
      wildcardMatch = rule;
    }
  }
  return wildcardMatch;
}

export function isLikelyEphemeralValue(value: string): boolean {
  if (!value) return false;
  if (UUID_RE.test(value) || LONG_HEX_RE.test(value) || EPOCH_MS_RE.test(value)) {
    return true;
  }
  return false;
}

export type HeuristicParamClass = 'identity' | 'ephemeral' | 'unknown';

/**
 * Classifies a query parameter for a domain based on observed cardinality and recurrence.
 * - Low cardinality & high recurrence (e.g. `tab=deploy|monitor|logs`) -> 'identity'
 * - Almost always unique values (e.g. `cursor=...`, `t=...`, UUIDs) -> 'ephemeral'
 */
export function classifyParamHeuristically(
  paramKey: string,
  domainProfile?: DomainProfile,
): HeuristicParamClass {
  const lowerKey = paramKey.toLowerCase();
  if (PROTECTED_IDENTITY_PARAMS.has(lowerKey)) {
    return 'identity';
  }
  const stat = domainProfile?.paramStats?.[lowerKey];
  if (!stat || stat.totalSeen < 5) {
    return 'unknown';
  }
  const uniqueCount = stat.uniqueValues.length;
  const uniqueRatio = uniqueCount / stat.totalSeen;

  if (!stat.overflowed && uniqueCount <= 12 && uniqueRatio <= 0.45) {
    return 'identity';
  }
  if (stat.overflowed || (stat.totalSeen >= 6 && uniqueRatio >= 0.85)) {
    return 'ephemeral';
  }
  return 'unknown';
}

export function updateDomainParamStats(
  domainProfile: DomainProfile,
  rawQueryEntries: Array<[string, string]>,
  now: number,
): void {
  if (!domainProfile.paramStats) {
    domainProfile.paramStats = {};
  }
  const stats = domainProfile.paramStats;
  for (const [rawKey, rawVal] of rawQueryEntries) {
    const key = rawKey.toLowerCase();
    if (!key) continue;
    let stat: ParamStat | undefined = stats[key];
    if (!stat) {
      if (Object.keys(stats).length >= MAX_TRACKED_PARAMS_PER_DOMAIN) {
        continue;
      }
      stat = {
        totalSeen: 0,
        uniqueValues: [],
        overflowed: false,
        lastUpdatedAt: now,
      };
      stats[key] = stat;
    }
    stat.totalSeen += 1;
    stat.lastUpdatedAt = now;
    const val = rawVal.slice(0, 64);
    if (!stat.overflowed && !stat.uniqueValues.includes(val)) {
      if (stat.uniqueValues.length >= MAX_UNIQUE_VALUES_PER_PARAM) {
        stat.overflowed = true;
      } else {
        stat.uniqueValues.push(val);
      }
    }
  }
}

export function computeAppKey(
  domain: string,
  pathname: string,
  keptParams: Array<[string, string]>,
  rule?: SiteRule,
): string {
  const normDomain = domain.toLowerCase();
  if (rule?.appKeyParams && rule.appKeyParams.length > 0) {
    const paramMap = new Map(keptParams.map(([k, v]) => [k.toLowerCase(), v]));
    const parts: string[] = [];
    for (const key of [...rule.appKeyParams].sort()) {
      const val = paramMap.get(key.toLowerCase());
      if (val !== undefined && val !== '') {
        parts.push(`${key.toLowerCase()}=${val}`);
      }
    }
    if (parts.length > 0) {
      return `${normDomain}::${parts.join('&')}`;
    }
  }

  // Fallback for multi-app workspace paths (e.g. /org/repo or /space/123)
  const segments = pathname.split('/').filter(Boolean);
  if (rule?.exemptDomainCap && segments.length >= 2) {
    return `${normDomain}/${segments[0]}/${segments[1]}`;
  }
  if (rule?.exemptDomainCap && segments.length === 1) {
    return `${normDomain}/${segments[0]}`;
  }

  // Fallback: if identity params like app/appId/appName/spaceId/module exist
  const identityKeys = [
    'spaceid',
    'space',
    'appid',
    'app_id',
    'appname',
    'app_name',
    'app',
    'service',
    'servicename',
    'module',
    'project',
  ];
  const found: string[] = [];
  for (const [k, v] of keptParams) {
    if (identityKeys.includes(k.toLowerCase()) && v) {
      found.push(`${k.toLowerCase()}=${v}`);
    }
  }
  if (found.length > 0) {
    return `${normDomain}::${found.sort().join('&')}`;
  }

  return normDomain;
}

export function extractParamTokens(
  pathname: string,
  keptParams: Array<[string, string]>,
  keptHash: string,
): string {
  const tokens = new Set<string>();
  const addSplit = (str: string) => {
    const cleaned = decodeSafe(str)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
      .trim();
    if (!cleaned) return;
    for (const part of cleaned.split(/\s+/)) {
      if (part.length >= 2 && part.length <= 40) {
        tokens.add(part);
      }
    }
  };

  for (const seg of pathname.split('/').filter(Boolean)) {
    if (!UUID_RE.test(seg) && !LONG_HEX_RE.test(seg)) {
      addSplit(seg);
    }
  }
  for (const [k, v] of keptParams) {
    addSplit(k);
    addSplit(v);
  }
  if (keptHash) {
    addSplit(keptHash.replace(/^#\/?/, ''));
  }

  return Array.from(tokens).join(' ');
}

function decodeSafe(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}
