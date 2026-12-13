export type MatchType =
  | 'query_binding'
  | 'alias_prefix'
  | 'domain_prefix'
  | 'title_substring'
  | 'url_substring'
  | 'param_token'
  | 'pinyin_abbr'
  | 'pinyin_full'
  | 'fuzzy'
  | 'none';

export type TransitionLevel = 'url' | 'app' | 'domain';

export interface UrlProfile {
  normalizedUrl: string;
  rawUrl: string;
  domain: string;
  appKey: string;
  title: string;
  alias?: string;
  bookmarkPath?: string; // Folder hierarchy, e.g. "ops/shop-prod"
  bookmarkTitle?: string; // Custom bookmark name if different from page title
  paramTokens: string;
  pinyinFull: string;
  pinyinAbbr: string;

  // Frequency & recency features
  visitCount: number;
  decayedFreq: number;
  lastVisitAt: number;
  firstVisitAt: number;

  // Hourly habit distribution (length 24 each)
  weekdayHours: number[];
  weekendHours: number[];

  // Dwell quality features
  totalDwellMs: number;
  avgDwellMs: number;
  bounceCount: number;

  // Explicit signals & feedback state
  isBookmarked: boolean;
  isPinned: boolean;
  isBlocked: boolean;
  selectedCount: number;
  skipDecay: number;
  lastShownAt?: number;
}

export interface TransitionEdge {
  id: string; // `${fromLevel}:${fromKey}::${toNormalizedUrl}`
  fromLevel: TransitionLevel;
  fromKey: string;
  toUrl: string;
  weight: number;
  lastTransitionAt: number;
}

export interface QueryFeedback {
  id: string; // `${queryPrefix}::${normalizedUrl}`
  queryPrefix: string;
  normalizedUrl: string;
  selectWeight: number;
  lastSelectedAt: number;
}

export interface ParamStat {
  totalSeen: number;
  uniqueValues: string[];
  overflowed: boolean;
  lastUpdatedAt: number;
}

export interface DomainProfile {
  domain: string;
  visitCount: number;
  decayedFreq: number;
  lastVisitAt: number;
  mainUrl?: string;
  paramStats: Record<string, ParamStat>;
}

export interface SiteRule {
  domainPattern: string;
  keepParams: string[];
  dropParams: string[];
  keepHashPatterns?: string[];
  appKeyParams?: string[];
  exemptDomainCap?: boolean;
}

export interface ScoreWeights {
  match: number;
  frecency: number;
  time: number;
  dwell: number;
  transition: number;
  feedback: number;
}

export interface WeightLearningSnapshot {
  ts: number;
  mode: 'query' | 'zero';
  weights: ScoreWeights;
}

export interface WeightLearningState {
  querySteps: number;
  zeroInputSteps: number;
  lastUpdatedAt?: number;
  history: WeightLearningSnapshot[];
}

export interface WorkTimeRange {
  start: string; // "HH:mm"
  end: string; // "HH:mm"
}

export interface WorkModeSettings {
  enabled: boolean;
  days: number[]; // 0=Sun ... 6=Sat
  ranges: WorkTimeRange[];
  whitelistDomains: string[];
  includeBookmarks: boolean;
  autoMaintainWhitelist: boolean;
  dismissedWhitelistDomains: string[];
  autoAddedWhitelistDomains: string[];
}

export interface WorkWhitelistSuggestion {
  domain: string;
  totalVisits: number;
  decayedFreq: number;
  pageCount: number;
  workHourRatio: number; // 0..1 fraction of visits during work hours
  avgDwellMs: number;
  workScore: number;
  isHighConfidence: boolean;
  reason: string;
}

export interface UserSettings {
  blockedDomains: string[];
  siteRules: SiteRule[];
  queryWeights: ScoreWeights;
  zeroInputWeights: ScoreWeights;
  autoAdaptWeights: boolean;
  weightLearning: WeightLearningState;
  workMode: WorkModeSettings;
  maxProfiles: number;
  retentionDays: number;
  idleTimeoutSec: number;
  includeFileUrls: boolean;
  bootstrappedAt?: number;
  lastHistorySyncAt?: number;
  lastBookmarkSyncAt?: number;
}

export interface ActiveTabSession {
  tabId: number;
  windowId: number;
  normalizedUrl: string;
  rawUrl: string;
  domain: string;
  appKey: string;
  startedAt: number;
  accumulatedMs: number;
  isPaused: boolean;
  lastResumeAt: number;
  titleWaitUntil?: number;
}

export interface LastVisitedNode {
  normalizedUrl: string;
  appKey: string;
  domain: string;
  visitedAt: number;
}

export type RecommendMode = 'recommend' | 'tabs';

export interface OpenTabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  isCurrentTab?: boolean;
  isCurrentWindow?: boolean;
  lastAccessed?: number;
  index?: number;
  pinned?: boolean;
  audible?: boolean;
}

export interface RecommendContext {
  now: number;
  activeUrl?: string;
  activeAppKey?: string;
  activeDomain?: string;
  openTabs?: OpenTabInfo[];
  limit?: number;
  includeDebug?: boolean;
}

export interface ScoreBreakdown {
  match: number;
  frecency: number;
  time: number;
  dwell: number;
  transition: number;
  bookmark: number;
  feedback: number;
  weightedMatch: number;
  weightedFrecency: number;
  weightedTime: number;
  weightedDwell: number;
  weightedTransition: number;
  weightedFeedback: number;
  total: number;
  matchType: MatchType;
}

export interface RecommendItem {
  profile: UrlProfile;
  score: number;
  reason: string;
  diffBadge?: string;
  openTab?: OpenTabInfo;
  matchType: MatchType;
  breakdown?: ScoreBreakdown;
}

export interface NormalizedUrlResult {
  normalizedUrl: string;
  rawUrl: string;
  domain: string;
  appKey: string;
  paramTokens: string;
  rawQueryEntries: Array<[string, string]>;
}

export interface ExportPayload {
  schemaVersion: number;
  exportedAt: number;
  settings: UserSettings;
  urlProfiles: UrlProfile[];
  domainProfiles: DomainProfile[];
  transitions: TransitionEdge[];
  queryFeedback: QueryFeedback[];
}

export type RuntimeRequest =
  | {
      type: 'RECOMMEND';
      query: string;
      mode?: RecommendMode;
      limit?: number;
      includeDebug?: boolean;
      overrideNow?: number;
      overrideActiveUrl?: string;
    }
  | {
      type: 'RECORD_SELECTION';
      query: string;
      selectedUrl: string;
      shownTopUrls: string[];
      openInNewTab?: boolean;
    }
  | { type: 'TOGGLE_PIN'; normalizedUrl: string }
  | { type: 'SET_ALIAS'; normalizedUrl: string; alias: string }
  | { type: 'BLOCK_URL'; normalizedUrl: string }
  | { type: 'BLOCK_DOMAIN'; domain: string }
  | { type: 'UNBLOCK_URL'; normalizedUrl: string }
  | { type: 'ADD_WORK_WHITELIST_DOMAIN'; domain: string }
  | { type: 'DISMISS_WORK_WHITELIST_DOMAIN'; domain: string }
  | { type: 'GET_WORK_WHITELIST_SUGGESTIONS' }
  | { type: 'SYNC_WORK_WHITELIST_FROM_HISTORY' }
  | { type: 'MARK_WORKSPACE_DOMAIN'; domain: string; sampleUrl?: string }
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; settings: UserSettings }
  | { type: 'GET_OVERVIEW_STATS' }
  | { type: 'LIST_SPECIAL_PROFILES' }
  | { type: 'LIST_DOMAIN_PARAM_INSIGHTS' }
  | { type: 'EXPORT_DATA' }
  | { type: 'IMPORT_DATA'; payload: ExportPayload; mode: 'replace' | 'merge' }
  | { type: 'RUN_RETENTION' }
  | { type: 'RESET_WEIGHT_LEARNING' }
  | { type: 'REBOOTSTRAP' };
