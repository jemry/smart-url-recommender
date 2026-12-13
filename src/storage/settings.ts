import { DEFAULT_SETTINGS, DEFAULT_WORK_MODE } from '../shared/constants';
import type {
  ActiveTabSession,
  LastVisitedNode,
  UserSettings,
} from '../shared/types';

const SETTINGS_KEY = 'smart_url_settings';
const ACTIVE_SESSION_KEY = 'smart_url_active_session';
const LAST_VISITED_KEY = 'smart_url_last_visited';

// Fallback in-memory stores when running in non-Chrome test environments
const memLocal = new Map<string, unknown>();
const memSession = new Map<string, unknown>();

function hasChromeLocal(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

function hasChromeSession(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.session);
}

export function resetMemoryStorageForTest(): void {
  memLocal.clear();
  memSession.clear();
}

export async function getSettings(): Promise<UserSettings> {
  let stored: Partial<UserSettings> | undefined;
  if (hasChromeLocal()) {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    stored = result[SETTINGS_KEY] as Partial<UserSettings> | undefined;
  } else {
    stored = memLocal.get(SETTINGS_KEY) as Partial<UserSettings> | undefined;
  }

  if (!stored) {
    return structuredClone(DEFAULT_SETTINGS);
  }

  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...stored,
    queryWeights: {
      ...DEFAULT_SETTINGS.queryWeights,
      ...(stored.queryWeights ?? {}),
    },
    zeroInputWeights: {
      ...DEFAULT_SETTINGS.zeroInputWeights,
      ...(stored.zeroInputWeights ?? {}),
    },
    autoAdaptWeights:
      stored.autoAdaptWeights ?? DEFAULT_SETTINGS.autoAdaptWeights,
    weightLearning: {
      querySteps: stored.weightLearning?.querySteps ?? 0,
      zeroInputSteps: stored.weightLearning?.zeroInputSteps ?? 0,
      lastUpdatedAt: stored.weightLearning?.lastUpdatedAt,
      history: stored.weightLearning?.history ?? [],
    },
    workMode: {
      enabled: stored.workMode?.enabled ?? DEFAULT_WORK_MODE.enabled,
      days: stored.workMode?.days ?? [...DEFAULT_WORK_MODE.days],
      ranges:
        stored.workMode?.ranges && stored.workMode.ranges.length > 0
          ? stored.workMode.ranges
          : structuredClone(DEFAULT_WORK_MODE.ranges),
      whitelistDomains: stored.workMode?.whitelistDomains ?? [],
      includeBookmarks:
        stored.workMode?.includeBookmarks ?? DEFAULT_WORK_MODE.includeBookmarks,
      autoMaintainWhitelist:
        stored.workMode?.autoMaintainWhitelist ??
        DEFAULT_WORK_MODE.autoMaintainWhitelist,
      dismissedWhitelistDomains:
        stored.workMode?.dismissedWhitelistDomains ?? [],
      autoAddedWhitelistDomains:
        stored.workMode?.autoAddedWhitelistDomains ?? [],
    },
    siteRules: stored.siteRules ?? structuredClone(DEFAULT_SETTINGS.siteRules),
    blockedDomains: stored.blockedDomains ?? [],
  };
}

export async function saveSettings(settings: UserSettings): Promise<void> {
  if (hasChromeLocal()) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  } else {
    memLocal.set(SETTINGS_KEY, structuredClone(settings));
  }
}

export async function getActiveTabSession(): Promise<ActiveTabSession | null> {
  if (hasChromeSession()) {
    const result = await chrome.storage.session.get(ACTIVE_SESSION_KEY);
    return (result[ACTIVE_SESSION_KEY] as ActiveTabSession | undefined) ?? null;
  }
  return (memSession.get(ACTIVE_SESSION_KEY) as ActiveTabSession | undefined) ?? null;
}

export async function setActiveTabSession(
  session: ActiveTabSession | null,
): Promise<void> {
  if (hasChromeSession()) {
    if (session === null) {
      await chrome.storage.session.remove(ACTIVE_SESSION_KEY);
    } else {
      await chrome.storage.session.set({ [ACTIVE_SESSION_KEY]: session });
    }
  } else {
    if (session === null) {
      memSession.delete(ACTIVE_SESSION_KEY);
    } else {
      memSession.set(ACTIVE_SESSION_KEY, structuredClone(session));
    }
  }
}

export async function getLastVisitedNode(): Promise<LastVisitedNode | null> {
  if (hasChromeSession()) {
    const result = await chrome.storage.session.get(LAST_VISITED_KEY);
    return (result[LAST_VISITED_KEY] as LastVisitedNode | undefined) ?? null;
  }
  return (memSession.get(LAST_VISITED_KEY) as LastVisitedNode | undefined) ?? null;
}

export async function setLastVisitedNode(
  node: LastVisitedNode | null,
): Promise<void> {
  if (hasChromeSession()) {
    if (node === null) {
      await chrome.storage.session.remove(LAST_VISITED_KEY);
    } else {
      await chrome.storage.session.set({ [LAST_VISITED_KEY]: node });
    }
  } else {
    if (node === null) {
      memSession.delete(LAST_VISITED_KEY);
    } else {
      memSession.set(LAST_VISITED_KEY, structuredClone(node));
    }
  }
}
