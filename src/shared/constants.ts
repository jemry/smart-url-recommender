import type {
  ScoreWeights,
  SiteRule,
  UserSettings,
  WorkModeSettings,
} from './types';

export const SCHEMA_VERSION = 1;
export const DB_NAME = 'smart_url_recommender_db';
export const DB_VERSION = 1;

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const HALF_LIFE_DAYS = 14;
export const DECAY_LAMBDA = Math.LN2 / HALF_LIFE_DAYS;

export const GAUSSIAN_SIGMA_HOURS = 1.2;
export const LAPLACE_HOUR_ALPHA = 2.0;

export const MAX_SINGLE_DWELL_MS = 30 * 60 * 1000; // 30 minutes cap per session
export const BOUNCE_THRESHOLD_MS = 3_000;
export const DWELL_SATURATION_SEC = 300; // 5 minutes reaches full score
export const DWELL_EMA_ALPHA = 0.3;

export const TRANSITION_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const TRANSITION_ALPHA = 3;
export const FINE_TRANSITION_CONFIDENCE_K = 5;

export const SPA_TITLE_DEBOUNCE_MS = 1_500;
export const AUTO_SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes throttle for idle auto-sync
export const HOT_INDEX_LIMIT = 10_000;
export const DEFAULT_MAX_PROFILES = 15_000;
export const DEFAULT_RETENTION_DAYS = 180;
export const DEFAULT_IDLE_TIMEOUT_SEC = 60;

export const DEFAULT_DOMAIN_CAP = 2;
export const DEFAULT_APP_CAP = 2;

export const GLOBAL_DROP_PARAMS = new Set<string>([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'yclid',
  'spm',
  'from',
  'ref',
  'referrer',
  'source',
  'src',
  't',
  'ts',
  'timestamp',
  '_t',
  '_ts',
  'traceid',
  'trace_id',
  'requestid',
  'request_id',
  'sessionid',
  'session_id',
  'nonce',
  'vd_source',
  'share_token',
  'share_source',
  'is_story_h5',
  'mid',
  'pvid',
  'scm',
]);

export const GLOBAL_DROP_PARAM_PREFIXES = ['utm_', 'spm_', 'hsa_', 'mc_', '_ga'];

export const OAUTH_PATH_PATTERNS = [
  /\/oauth\d*\/(callback|authorize|token)/i,
  /\/sso\/(login|callback|redirect)/i,
  /\/auth\/(callback|redirect)/i,
  /\/login\/callback/i,
];

export const DEFAULT_QUERY_WEIGHTS: ScoreWeights = {
  match: 0.4,
  frecency: 0.2,
  time: 0.13,
  dwell: 0.07,
  transition: 0.06,
  feedback: 0.14,
};

export const DEFAULT_ZERO_INPUT_WEIGHTS: ScoreWeights = {
  match: 0.0,
  frecency: 0.33,
  time: 0.28,
  dwell: 0.11,
  transition: 0.16,
  feedback: 0.12,
};

export const DEFAULT_SITE_RULES: SiteRule[] = [
  {
    domainPattern: 'github.com',
    keepParams: ['tab', 'q'],
    dropParams: ['page', 'sort', 'direction'],
    appKeyParams: [],
    exemptDomainCap: true,
  },
  {
    domainPattern: '*.feishu.cn',
    keepParams: ['table', 'view', 'sheet', 'tab', 'app'],
    dropParams: ['from', 'fromScene', 'doc_from', 'version'],
    appKeyParams: ['table', 'app'],
    exemptDomainCap: true,
  },
  {
    domainPattern: '*.larksuite.com',
    keepParams: ['table', 'view', 'sheet', 'tab', 'app'],
    dropParams: ['from', 'fromScene', 'doc_from', 'version'],
    appKeyParams: ['table', 'app'],
    exemptDomainCap: true,
  },
];

export const DEFAULT_WORK_MODE: WorkModeSettings = {
  enabled: false,
  days: [1, 2, 3, 4, 5],
  ranges: [{ start: '09:00', end: '18:00' }],
  whitelistDomains: [],
  includeBookmarks: true,
  autoMaintainWhitelist: true,
  dismissedWhitelistDomains: [],
  autoAddedWhitelistDomains: [],
};

export const DEFAULT_SETTINGS: UserSettings = {
  blockedDomains: [],
  siteRules: DEFAULT_SITE_RULES,
  queryWeights: { ...DEFAULT_QUERY_WEIGHTS },
  zeroInputWeights: { ...DEFAULT_ZERO_INPUT_WEIGHTS },
  autoAdaptWeights: true,
  weightLearning: {
    querySteps: 0,
    zeroInputSteps: 0,
    history: [],
  },
  workMode: structuredClone(DEFAULT_WORK_MODE),
  maxProfiles: DEFAULT_MAX_PROFILES,
  retentionDays: DEFAULT_RETENTION_DAYS,
  idleTimeoutSec: DEFAULT_IDLE_TIMEOUT_SEC,
  includeFileUrls: false,
};

export function createEmptyHours(): number[] {
  return new Array<number>(24).fill(0);
}
