import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import {
  DB_NAME,
  DB_VERSION,
  MS_PER_DAY,
  SCHEMA_VERSION,
} from '../shared/constants';
import type {
  DomainProfile,
  ExportPayload,
  QueryFeedback,
  TransitionEdge,
  UrlProfile,
  UserSettings,
} from '../shared/types';

export interface RecommenderDBSchema extends DBSchema {
  url_profiles: {
    key: string;
    value: UrlProfile;
    indexes: {
      'by-domain': string;
      'by-appKey': string;
      'by-lastVisitAt': number;
    };
  };
  domain_profiles: {
    key: string;
    value: DomainProfile;
  };
  transitions: {
    key: string;
    value: TransitionEdge;
    indexes: {
      'by-fromKey': string;
      'by-toUrl': string;
    };
  };
  query_feedback: {
    key: string;
    value: QueryFeedback;
    indexes: {
      'by-queryPrefix': string;
      'by-normalizedUrl': string;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<RecommenderDBSchema>> | null = null;
let activeDbName = DB_NAME;

export function setDbNameForTest(name: string): void {
  activeDbName = name;
  dbPromise = null;
}

export async function closeDb(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

export function getDb(): Promise<IDBPDatabase<RecommenderDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<RecommenderDBSchema>(activeDbName, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('url_profiles')) {
          const urlStore = db.createObjectStore('url_profiles', {
            keyPath: 'normalizedUrl',
          });
          urlStore.createIndex('by-domain', 'domain');
          urlStore.createIndex('by-appKey', 'appKey');
          urlStore.createIndex('by-lastVisitAt', 'lastVisitAt');
        }
        if (!db.objectStoreNames.contains('domain_profiles')) {
          db.createObjectStore('domain_profiles', { keyPath: 'domain' });
        }
        if (!db.objectStoreNames.contains('transitions')) {
          const transStore = db.createObjectStore('transitions', {
            keyPath: 'id',
          });
          transStore.createIndex('by-fromKey', 'fromKey');
          transStore.createIndex('by-toUrl', 'toUrl');
        }
        if (!db.objectStoreNames.contains('query_feedback')) {
          const qfStore = db.createObjectStore('query_feedback', {
            keyPath: 'id',
          });
          qfStore.createIndex('by-queryPrefix', 'queryPrefix');
          qfStore.createIndex('by-normalizedUrl', 'normalizedUrl');
        }
      },
    });
  }
  return dbPromise;
}

// --- UrlProfiles ---

export async function getUrlProfile(
  normalizedUrl: string,
): Promise<UrlProfile | undefined> {
  const db = await getDb();
  return db.get('url_profiles', normalizedUrl);
}

export async function putUrlProfile(profile: UrlProfile): Promise<void> {
  const db = await getDb();
  await db.put('url_profiles', profile);
}

export async function bulkPutUrlProfiles(profiles: UrlProfile[]): Promise<void> {
  if (profiles.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('url_profiles', 'readwrite');
  for (const p of profiles) {
    void tx.store.put(p);
  }
  await tx.done;
}

export async function getAllUrlProfiles(): Promise<UrlProfile[]> {
  const db = await getDb();
  return db.getAll('url_profiles');
}

export async function getUrlProfilesByDomain(
  domain: string,
): Promise<UrlProfile[]> {
  const db = await getDb();
  return db.getAllFromIndex('url_profiles', 'by-domain', domain);
}

export async function deleteUrlProfiles(urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('url_profiles', 'readwrite');
  for (const url of urls) {
    void tx.store.delete(url);
  }
  await tx.done;
}

// --- DomainProfiles ---

export async function getDomainProfile(
  domain: string,
): Promise<DomainProfile | undefined> {
  const db = await getDb();
  return db.get('domain_profiles', domain);
}

export async function putDomainProfile(profile: DomainProfile): Promise<void> {
  const db = await getDb();
  await db.put('domain_profiles', profile);
}

export async function bulkPutDomainProfiles(
  profiles: DomainProfile[],
): Promise<void> {
  if (profiles.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('domain_profiles', 'readwrite');
  for (const p of profiles) {
    void tx.store.put(p);
  }
  await tx.done;
}

export async function getAllDomainProfiles(): Promise<DomainProfile[]> {
  const db = await getDb();
  return db.getAll('domain_profiles');
}

// --- Transitions ---

export async function getTransition(
  id: string,
): Promise<TransitionEdge | undefined> {
  const db = await getDb();
  return db.get('transitions', id);
}

export async function putTransition(edge: TransitionEdge): Promise<void> {
  const db = await getDb();
  await db.put('transitions', edge);
}

export async function bulkPutTransitions(edges: TransitionEdge[]): Promise<void> {
  if (edges.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('transitions', 'readwrite');
  for (const e of edges) {
    void tx.store.put(e);
  }
  await tx.done;
}

export async function getTransitionsByFromKey(
  fromKey: string,
): Promise<TransitionEdge[]> {
  const db = await getDb();
  return db.getAllFromIndex('transitions', 'by-fromKey', fromKey);
}

export async function getAllTransitions(): Promise<TransitionEdge[]> {
  const db = await getDb();
  return db.getAll('transitions');
}

// --- QueryFeedback ---

export async function getQueryFeedback(
  id: string,
): Promise<QueryFeedback | undefined> {
  const db = await getDb();
  return db.get('query_feedback', id);
}

export async function putQueryFeedback(entry: QueryFeedback): Promise<void> {
  const db = await getDb();
  await db.put('query_feedback', entry);
}

export async function bulkPutQueryFeedback(
  entries: QueryFeedback[],
): Promise<void> {
  if (entries.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('query_feedback', 'readwrite');
  for (const e of entries) {
    void tx.store.put(e);
  }
  await tx.done;
}

export async function getQueryFeedbackByPrefix(
  prefix: string,
): Promise<QueryFeedback[]> {
  const db = await getDb();
  return db.getAllFromIndex('query_feedback', 'by-queryPrefix', prefix);
}

export async function getAllQueryFeedback(): Promise<QueryFeedback[]> {
  const db = await getDb();
  return db.getAll('query_feedback');
}

// --- Maintenance, Backup & Retention ---

export async function clearAllStores(): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(
    ['url_profiles', 'domain_profiles', 'transitions', 'query_feedback'],
    'readwrite',
  );
  await Promise.all([
    tx.objectStore('url_profiles').clear(),
    tx.objectStore('domain_profiles').clear(),
    tx.objectStore('transitions').clear(),
    tx.objectStore('query_feedback').clear(),
    tx.done,
  ]);
}

export async function exportAllData(
  settings: UserSettings,
  now = Date.now(),
): Promise<ExportPayload> {
  const [urlProfiles, domainProfiles, transitions, queryFeedback] =
    await Promise.all([
      getAllUrlProfiles(),
      getAllDomainProfiles(),
      getAllTransitions(),
      getAllQueryFeedback(),
    ]);

  return {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: now,
    settings,
    urlProfiles,
    domainProfiles,
    transitions,
    queryFeedback,
  };
}

export function validateExportPayload(input: unknown): ExportPayload {
  if (!input || typeof input !== 'object') {
    throw new Error('无效的备份文件：根节点必须为 JSON 对象');
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.schemaVersion !== 'number' || obj.schemaVersion < 1) {
    throw new Error('无效的备份文件：缺少合法的 schemaVersion');
  }
  if (!Array.isArray(obj.urlProfiles)) {
    throw new Error('无效的备份文件：urlProfiles 必须为数组');
  }
  if (!Array.isArray(obj.domainProfiles)) {
    throw new Error('无效的备份文件：domainProfiles 必须为数组');
  }
  if (!Array.isArray(obj.transitions)) {
    throw new Error('无效的备份文件：transitions 必须为数组');
  }
  if (!Array.isArray(obj.queryFeedback)) {
    throw new Error('无效的备份文件：queryFeedback 必须为数组');
  }
  if (!obj.settings || typeof obj.settings !== 'object') {
    throw new Error('无效的备份文件：缺少 settings 字段');
  }
  return obj as unknown as ExportPayload;
}

export async function importAllData(
  payload: ExportPayload,
  mode: 'replace' | 'merge',
): Promise<void> {
  validateExportPayload(payload);
  if (mode === 'replace') {
    await clearAllStores();
  }
  await Promise.all([
    bulkPutUrlProfiles(payload.urlProfiles),
    bulkPutDomainProfiles(payload.domainProfiles),
    bulkPutTransitions(payload.transitions),
    bulkPutQueryFeedback(payload.queryFeedback),
  ]);
}

export interface RetentionResult {
  totalBefore: number;
  deletedProfiles: number;
  deletedTransitions: number;
  deletedFeedback: number;
  totalAfter: number;
}

function isProtectedProfile(p: UrlProfile): boolean {
  return p.isPinned || p.isBookmarked || Boolean(p.alias && p.alias.trim());
}

/**
 * Enforces profile capacity limit:
 * - Always preserves pinned, bookmarked, and aliased profiles.
 * - First removes stale one-off profiles older than retentionDays (visitCount <= 1).
 * - If still above maxProfiles, evicts lowest-value unprotected profiles.
 * - Cascades cleanup to dangling transitions and query_feedback records.
 */
export async function runRetentionCleanup(
  maxProfiles: number,
  retentionDays: number,
  now = Date.now(),
): Promise<RetentionResult> {
  const all = await getAllUrlProfiles();
  const totalBefore = all.length;
  if (totalBefore <= maxProfiles) {
    return {
      totalBefore,
      deletedProfiles: 0,
      deletedTransitions: 0,
      deletedFeedback: 0,
      totalAfter: totalBefore,
    };
  }

  const cutoff = now - retentionDays * MS_PER_DAY;
  const unprotected = all.filter((p) => !isProtectedProfile(p));

  const staleOneOffs: UrlProfile[] = [];
  const others: UrlProfile[] = [];

  for (const p of unprotected) {
    if (p.lastVisitAt < cutoff && p.visitCount <= 1) {
      staleOneOffs.push(p);
    } else {
      others.push(p);
    }
  }

  // Sort stale one-offs oldest first
  staleOneOffs.sort((a, b) => a.lastVisitAt - b.lastVisitAt);

  const toDeleteSet = new Set<string>();
  const excessCount = totalBefore - maxProfiles;

  for (const p of staleOneOffs) {
    toDeleteSet.add(p.normalizedUrl);
  }

  if (toDeleteSet.size < excessCount) {
    // Still above cap: sort remaining unprotected by (decayedFreq + recency + low bounce)
    others.sort((a, b) => {
      const scoreA = a.decayedFreq + (a.lastVisitAt - cutoff) / (30 * MS_PER_DAY) - a.bounceCount * 0.5;
      const scoreB = b.decayedFreq + (b.lastVisitAt - cutoff) / (30 * MS_PER_DAY) - b.bounceCount * 0.5;
      return scoreA - scoreB;
    });
    const remaining = excessCount - toDeleteSet.size;
    for (let i = 0; i < Math.min(remaining, others.length); i++) {
      toDeleteSet.add(others[i].normalizedUrl);
    }
  }

  if (toDeleteSet.size === 0) {
    return {
      totalBefore,
      deletedProfiles: 0,
      deletedTransitions: 0,
      deletedFeedback: 0,
      totalAfter: totalBefore,
    };
  }

  const db = await getDb();

  // 1. Delete selected url_profiles
  await deleteUrlProfiles(Array.from(toDeleteSet));

  // 2. Cascade delete dangling transitions (either toUrl deleted or url-level fromKey deleted)
  const allTransitions = await getAllTransitions();
  const danglingTransIds: string[] = [];
  for (const edge of allTransitions) {
    if (
      toDeleteSet.has(edge.toUrl) ||
      (edge.fromLevel === 'url' && toDeleteSet.has(edge.fromKey))
    ) {
      danglingTransIds.push(edge.id);
    }
  }
  if (danglingTransIds.length > 0) {
    const tx = db.transaction('transitions', 'readwrite');
    for (const id of danglingTransIds) {
      void tx.store.delete(id);
    }
    await tx.done;
  }

  // 3. Cascade delete dangling query_feedback
  const allFeedback = await getAllQueryFeedback();
  const danglingFeedbackIds: string[] = [];
  for (const fb of allFeedback) {
    if (toDeleteSet.has(fb.normalizedUrl)) {
      danglingFeedbackIds.push(fb.id);
    }
  }
  if (danglingFeedbackIds.length > 0) {
    const tx = db.transaction('query_feedback', 'readwrite');
    for (const id of danglingFeedbackIds) {
      void tx.store.delete(id);
    }
    await tx.done;
  }

  return {
    totalBefore,
    deletedProfiles: toDeleteSet.size,
    deletedTransitions: danglingTransIds.length,
    deletedFeedback: danglingFeedbackIds.length,
    totalAfter: totalBefore - toDeleteSet.size,
  };
}
