import { HOT_INDEX_LIMIT } from '../shared/constants';
import { matchDomainPattern } from '../shared/site-rules';
import type {
  DomainProfile,
  QueryFeedback,
  TransitionEdge,
  UrlProfile,
  UserSettings,
} from '../shared/types';
import {
  getAllDomainProfiles,
  getAllQueryFeedback,
  getAllTransitions,
  getAllUrlProfiles,
} from '../storage/db';

export interface IndexedEntry {
  profile: UrlProfile;
  domainLower: string;
  domainNoWww: string;
  urlLower: string;
  urlNoProto: string;
  isDomainRoot: boolean;
  titleLower: string;
  aliasLower: string;
  bookmarkPathLower: string;
  bookmarkTitleLower: string;
  paramTokensLower: string;
  pinyinFullLower: string;
  pinyinAbbrLower: string;
  fuzzyTarget: string;
}

export function buildIndexedEntry(profile: UrlProfile): IndexedEntry {
  const domainLower = profile.domain.toLowerCase();
  const urlLower = profile.normalizedUrl.toLowerCase();
  const urlNoProto = urlLower.replace(/^https?:\/\//, '');
  const isDomainRoot =
    urlNoProto === domainLower || urlNoProto === `${domainLower}/`;
  const titleLower = (profile.title || '').toLowerCase();
  const aliasLower = (profile.alias || '').toLowerCase();
  const bookmarkPathLower = (profile.bookmarkPath || '').toLowerCase();
  const bookmarkTitleLower = (profile.bookmarkTitle || '').toLowerCase();
  const paramTokensLower = (profile.paramTokens || '').toLowerCase();
  const fuzzyParts = [
    aliasLower,
    bookmarkPathLower,
    bookmarkTitleLower,
    urlNoProto,
    titleLower,
  ].filter(Boolean);
  return {
    profile,
    domainLower,
    domainNoWww: domainLower.startsWith('www.') ? domainLower.slice(4) : domainLower,
    urlLower,
    urlNoProto,
    isDomainRoot,
    titleLower,
    aliasLower,
    bookmarkPathLower,
    bookmarkTitleLower,
    paramTokensLower,
    pinyinFullLower: (profile.pinyinFull || '').toLowerCase(),
    pinyinAbbrLower: (profile.pinyinAbbr || '').toLowerCase(),
    fuzzyTarget: fuzzyParts.join(' '),
  };
}

export class HotIndexCache {
  private entries: IndexedEntry[] = [];
  private byUrl = new Map<string, IndexedEntry>();
  private transitionsByFromKey = new Map<string, TransitionEdge[]>();
  private queryFeedbackByPrefix = new Map<string, Map<string, QueryFeedback>>();
  private domainAppKeys = new Map<string, Set<string>>();
  private domainProfiles = new Map<string, DomainProfile>();
  private maxDecayedFreq = 1;
  private hydrated = false;
  private hydratingPromise: Promise<void> | null = null;

  public isHydrated(): boolean {
    return this.hydrated;
  }

  public getEntries(): readonly IndexedEntry[] {
    return this.entries;
  }

  public getEntry(normalizedUrl: string): IndexedEntry | undefined {
    return this.byUrl.get(normalizedUrl);
  }

  public getMaxDecayedFreq(): number {
    return this.maxDecayedFreq;
  }

  public getTransitions(fromKey: string): TransitionEdge[] {
    return this.transitionsByFromKey.get(fromKey) ?? [];
  }

  public getQueryFeedbackMap(queryPrefix: string): Map<string, QueryFeedback> | undefined {
    return this.queryFeedbackByPrefix.get(queryPrefix.trim().toLowerCase());
  }

  public getDomainAppKeyCount(domain: string): number {
    return this.domainAppKeys.get(domain.toLowerCase())?.size ?? 0;
  }

  public getDomainProfile(domain: string): DomainProfile | undefined {
    return this.domainProfiles.get(domain.toLowerCase());
  }

  public clear(): void {
    this.entries = [];
    this.byUrl.clear();
    this.transitionsByFromKey.clear();
    this.queryFeedbackByPrefix.clear();
    this.domainAppKeys.clear();
    this.domainProfiles.clear();
    this.maxDecayedFreq = 1;
    this.hydrated = false;
    this.hydratingPromise = null;
  }

  public loadDirect(
    profiles: UrlProfile[],
    transitions: TransitionEdge[],
    queryFeedback: QueryFeedback[],
    blockedDomains: string[] = [],
    domainProfiles: DomainProfile[] = [],
  ): void {
    this.entries = [];
    this.byUrl.clear();
    this.transitionsByFromKey.clear();
    this.queryFeedbackByPrefix.clear();
    this.domainAppKeys.clear();
    this.domainProfiles.clear();
    this.maxDecayedFreq = 1;

    for (const dp of domainProfiles) {
      this.domainProfiles.set(dp.domain.toLowerCase(), dp);
    }

    const activeProfiles = profiles.filter((p) => {
      if (p.isBlocked) return false;
      if (
        blockedDomains.length > 0 &&
        blockedDomains.some((pat) => matchDomainPattern(p.domain, pat))
      ) {
        return false;
      }
      return true;
    });

    // Keep pinned + highest decayedFreq/recency up to HOT_INDEX_LIMIT
    if (activeProfiles.length > HOT_INDEX_LIMIT) {
      activeProfiles.sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        if (a.decayedFreq !== b.decayedFreq) return b.decayedFreq - a.decayedFreq;
        return b.lastVisitAt - a.lastVisitAt;
      });
      activeProfiles.length = HOT_INDEX_LIMIT;
    }

    for (const p of activeProfiles) {
      const entry = buildIndexedEntry(p);
      this.entries.push(entry);
      this.byUrl.set(p.normalizedUrl, entry);
      if (p.decayedFreq > this.maxDecayedFreq) {
        this.maxDecayedFreq = p.decayedFreq;
      }
      this.trackDomainAppKey(p);
    }

    for (const edge of transitions) {
      let list = this.transitionsByFromKey.get(edge.fromKey);
      if (!list) {
        list = [];
        this.transitionsByFromKey.set(edge.fromKey, list);
      }
      list.push(edge);
    }

    for (const fb of queryFeedback) {
      const key = fb.queryPrefix.toLowerCase();
      let map = this.queryFeedbackByPrefix.get(key);
      if (!map) {
        map = new Map();
        this.queryFeedbackByPrefix.set(key, map);
      }
      map.set(fb.normalizedUrl, fb);
    }

    this.hydrated = true;
  }

  public async ensureHydrated(settings: UserSettings): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydratingPromise) {
      this.hydratingPromise = this.hydrateFromDb(settings).finally(() => {
        this.hydratingPromise = null;
      });
    }
    await this.hydratingPromise;
  }

  public async hydrateFromDb(settings: UserSettings): Promise<void> {
    const [profiles, transitions, queryFeedback, domains] = await Promise.all([
      getAllUrlProfiles(),
      getAllTransitions(),
      getAllQueryFeedback(),
      getAllDomainProfiles(),
    ]);
    this.loadDirect(
      profiles,
      transitions,
      queryFeedback,
      settings.blockedDomains,
      domains,
    );
  }

  public upsertDomainProfile(dp: DomainProfile): void {
    this.domainProfiles.set(dp.domain.toLowerCase(), dp);
  }

  public upsertProfile(
    profile: UrlProfile,
    blockedDomains: string[] = [],
  ): void {
    const isDomainBlocked = blockedDomains.some((pat) =>
      matchDomainPattern(profile.domain, pat),
    );
    if (profile.isBlocked || isDomainBlocked) {
      this.removeProfile(profile.normalizedUrl);
      return;
    }

    const entry = buildIndexedEntry(profile);
    const existing = this.byUrl.get(profile.normalizedUrl);
    if (existing) {
      const idx = this.entries.indexOf(existing);
      if (idx !== -1) {
        this.entries[idx] = entry;
      }
    } else {
      this.entries.push(entry);
    }
    this.byUrl.set(profile.normalizedUrl, entry);
    if (profile.decayedFreq > this.maxDecayedFreq) {
      this.maxDecayedFreq = profile.decayedFreq;
    }
    this.trackDomainAppKey(profile);
  }

  public removeProfile(normalizedUrl: string): void {
    const existing = this.byUrl.get(normalizedUrl);
    if (!existing) return;
    this.byUrl.delete(normalizedUrl);
    const idx = this.entries.indexOf(existing);
    if (idx !== -1) {
      this.entries.splice(idx, 1);
    }
  }

  public upsertTransition(edge: TransitionEdge): void {
    let list = this.transitionsByFromKey.get(edge.fromKey);
    if (!list) {
      list = [edge];
      this.transitionsByFromKey.set(edge.fromKey, list);
      return;
    }
    const idx = list.findIndex((e) => e.id === edge.id);
    if (idx !== -1) {
      list[idx] = edge;
    } else {
      list.push(edge);
    }
  }

  public upsertQueryFeedback(fb: QueryFeedback): void {
    const key = fb.queryPrefix.toLowerCase();
    let map = this.queryFeedbackByPrefix.get(key);
    if (!map) {
      map = new Map();
      this.queryFeedbackByPrefix.set(key, map);
    }
    map.set(fb.normalizedUrl, fb);
  }

  private trackDomainAppKey(profile: UrlProfile): void {
    const d = profile.domain.toLowerCase();
    // Only count distinct sub-app keys (different from bare domain) with meaningful usage
    if (profile.appKey !== d && (profile.visitCount >= 2 || profile.isPinned)) {
      let set = this.domainAppKeys.get(d);
      if (!set) {
        set = new Set();
        this.domainAppKeys.set(d, set);
      }
      set.add(profile.appKey);
    }
  }
}
