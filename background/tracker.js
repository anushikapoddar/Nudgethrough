/**
 * Core state machine for active time tracking.
 * Computes exact duration between domain switches, window focus changes, and tab closures.
 */

/**
 * @typedef {Object} ActiveSession
 * @property {string} domain
 * @property {number} startTime - Unix timestamp in ms (Date.now())
 * @property {number} lastActiveAt - Last verified active timestamp in ms
 * @property {number | null} tabId - Chrome Tab ID being tracked
 * @property {string} title - Page or video title (e.g. "Bridgerton | Official Trailer - YouTube")
 */

/** Maximum valid un-flushed stretch (5 minutes). Anything larger indicates OS sleep or browser suspension. */
export const MAX_UNFLUSHED_SESSION_SECONDS = 300;

/** @type {ActiveSession | null} */
let currentSession = null;

const TRACKER_SESSION_STORAGE_KEY = 'active_tracker_session';

/**
 * Computes a validated completed stretch, rejecting overnight sleep or browser suspension gaps.
 */
function buildValidatedStretch(session, endMs) {
  if (!session || !session.domain) return null;
  const elapsedMs = endMs - session.startTime;
  const durationSeconds = Math.round(elapsedMs / 1000);
  if (durationSeconds < 1) return null;

  if (durationSeconds > MAX_UNFLUSHED_SESSION_SECONDS) {
    console.warn(
      `[NudgeThrough] Discarded stale sleep/suspend gap (${durationSeconds}s) for "${session.domain}".`
    );
    return null;
  }

  return {
    domain: session.domain,
    title: session.title || '',
    durationSeconds,
    start: session.startTime,
    end: endMs
  };
}

/**
 * Persists active session state to storage to survive Service Worker terminations.
 */
function persistTrackerSession() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      if (currentSession) {
        chrome.storage.local.set({ [TRACKER_SESSION_STORAGE_KEY]: currentSession });
      } else {
        chrome.storage.local.remove(TRACKER_SESSION_STORAGE_KEY);
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] Error persisting tracker session:', err);
  }
}

/**
 * Rehydrates tracker session from storage when Service Worker wakes up.
 * Automatically discards stale sessions left behind after OS sleep or overnight browser close.
 */
export async function rehydrateTrackerSession(nowMs = Date.now()) {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const res = await chrome.storage.local.get(TRACKER_SESSION_STORAGE_KEY);
      const stored = res && res[TRACKER_SESSION_STORAGE_KEY];
      if (stored && stored.domain) {
        const lastVerified = stored.lastActiveAt || stored.startTime;
        const gapSeconds = Math.round((nowMs - lastVerified) / 1000);
        if (gapSeconds > MAX_UNFLUSHED_SESSION_SECONDS) {
          console.warn(
            `[NudgeThrough] Discarded stale pre-sleep tracker session for "${stored.domain}" (${gapSeconds}s old).`
          );
          currentSession = null;
          await chrome.storage.local.remove(TRACKER_SESSION_STORAGE_KEY);
        } else {
          currentSession = stored;
        }
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] Error rehydrating tracker session:', err);
  }
}

/** @type {number | null} */
let lastWorkTabId = null;

/** @type {number | null} */
let lastDistractingTabId = null;

/**
 * Stores the tab ID of the most recent productive/work tab.
 * @param {number | null} tabId 
 */
export function setLastWorkTabId(tabId) {
  if (typeof tabId === 'number') {
    lastWorkTabId = tabId;
  }
}

/**
 * Retrieves the tab ID of the most recent productive/work tab.
 * @returns {number | null}
 */
export function getLastWorkTabId() {
  return lastWorkTabId;
}

/**
 * Stores the tab ID of the current distracting tab.
 * @param {number | null} tabId 
 */
export function setLastDistractingTabId(tabId) {
  if (typeof tabId === 'number' || tabId === null) {
    lastDistractingTabId = tabId;
  }
}

/**
 * Retrieves the tab ID of the current distracting tab.
 * @returns {number | null}
 */
export function getLastDistractingTabId() {
  return lastDistractingTabId;
}

/**
 * Updates the title of the currently tracked tab (e.g. when YouTube loads a new video title dynamically).
 * If the title changes from a previous specific title, flushes the prior stretch and starts a new one.
 * @param {number} tabId 
 * @param {string} title 
 * @returns {{ domain: string, title: string, durationSeconds: number, start: number, end: number } | null}
 */
export function updateCurrentTabTitle(tabId, title) {
  if (!currentSession || currentSession.tabId !== tabId || !title) {
    return null;
  }
  const now = Date.now();
  let completedSession = null;
  const isGeneric = (t) => !t || t === 'YouTube' || t === 'Instagram' || t === 'Reddit' || t === 'X';

  // If title changed meaningfully from an existing specific title to a new title:
  if (currentSession.title && currentSession.title !== title && !isGeneric(currentSession.title)) {
    completedSession = buildValidatedStretch(currentSession, now);
    currentSession.startTime = now;
  }

  currentSession.lastActiveAt = now;
  currentSession.title = title;
  persistTrackerSession();
  return completedSession;
}

/**
 * Transitions tracking from the current domain to a new domain or new page.
 * If there was an ongoing session, computes and logs elapsed time with its page title.
 * 
 * @param {string | null} newDomain - The new domain to start tracking, or null if pausing
 * @param {number | null} tabId - The Chrome Tab ID associated with this session
 * @param {string} [title=''] - The page or video title (Milestone 22)
 * @returns {{ domain: string, title: string, durationSeconds: number, start: number, end: number } | null} Completed session record if any
 */
export function transitionToDomain(newDomain, tabId = null, title = '') {
  const now = Date.now();
  let completedSession = null;

  // Check if remaining on the same tab and domain
  if (currentSession && currentSession.domain === newDomain && currentSession.tabId === tabId) {
    const isGeneric = (t) => !t || t === 'YouTube' || t === 'Instagram' || t === 'Reddit' || t === 'X';
    if (title && currentSession.title && currentSession.title !== title && !isGeneric(currentSession.title)) {
      completedSession = buildValidatedStretch(currentSession, now);
      currentSession.startTime = now;
      currentSession.lastActiveAt = now;
      currentSession.title = title;
      persistTrackerSession();
      return completedSession;
    }

    // Also guard against a stale un-flushed startTime even when returning to same tab
    if (Math.round((now - currentSession.startTime) / 1000) > MAX_UNFLUSHED_SESSION_SECONDS) {
      currentSession.startTime = now;
    }
    currentSession.lastActiveAt = now;
    if (title) {
      currentSession.title = title;
    }
    persistTrackerSession();
    return null;
  }

  // 1. If we were currently tracking a domain, finalize the session
  if (currentSession && currentSession.domain) {
    completedSession = buildValidatedStretch(currentSession, now);
    if (completedSession) {
      console.log(
        `[NudgeThrough] ⏱️ Left ${completedSession.domain}${completedSession.title ? ` ("${completedSession.title}")` : ''} — Active Duration: ${completedSession.durationSeconds}s (${formatDuration(completedSession.durationSeconds)})`
      );
    }
  }

  // 2. Start the new session if a valid domain is provided
  if (newDomain) {
    currentSession = {
      domain: newDomain,
      startTime: now,
      lastActiveAt: now,
      tabId: tabId || null,
      title: title || ''
    };
    persistTrackerSession();
    console.log(`[NudgeThrough] ▶️ Started tracking: ${newDomain}${title ? ` ("${title}")` : ''} (Tab ID: ${tabId})`);
  } else {
    currentSession = null;
    persistTrackerSession();
    console.log(`[NudgeThrough] ⏸️ Tracking paused (No active tracked domain)`);
  }

  return completedSession;
}

/**
 * Checks if the given tabId is the one currently being tracked.
 * @param {number} tabId
 * @returns {boolean}
 */
export function isCurrentTab(tabId) {
  return currentSession !== null && currentSession.tabId === tabId;
}

/**
 * Flushes elapsed in-flight time for the active session without ending it.
 * Resets startTime to now so seconds are never double-counted.
 * 
 * @returns {{ domain: string, durationSeconds: number } | null}
 */
export function flushCurrentSession() {
  if (!currentSession || !currentSession.domain) {
    return null;
  }

  const now = Date.now();
  const flushed = buildValidatedStretch(currentSession, now);

  currentSession.startTime = now;
  currentSession.lastActiveAt = now;
  persistTrackerSession();

  return flushed;
}

/**
 * Resets in-flight session start timestamp to now (used when data is reset)
 */
export function resetCurrentSessionTimer() {
  if (currentSession) {
    const now = Date.now();
    currentSession.startTime = now;
    currentSession.lastActiveAt = now;
    persistTrackerSession();
  }
}

/**
 * Explicitly pause tracking (e.g. Chrome minimized, window blurred, or tab closed)
 */
export function pauseTracking() {
  const completed = transitionToDomain(null, null);
  currentSession = null;
  persistTrackerSession();
  return completed;
}

/**
 * Inspect the currently active session
 */
export function getCurrentSession() {
  return currentSession ? { ...currentSession } : null;
}

/**
 * Helper to format seconds into a friendly string (e.g. "1m 12s")
 * @param {number} totalSeconds 
 * @returns {string}
 */
function formatDuration(totalSeconds) {
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}m ${secs}s`;
}
