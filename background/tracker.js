/**
 * Core state machine for active time tracking.
 * Computes exact duration between domain switches, window focus changes, and tab closures.
 */

/**
 * @typedef {Object} ActiveSession
 * @property {string} domain
 * @property {number} startTime - Unix timestamp in ms (Date.now())
 * @property {number | null} tabId - Chrome Tab ID being tracked
 * @property {string} title - Page or video title (e.g. "Bridgerton | Official Trailer - YouTube")
 */

/** @type {ActiveSession | null} */
let currentSession = null;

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
  if (typeof tabId === 'number') {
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
 * @param {number} tabId 
 * @param {string} title 
 */
export function updateCurrentTabTitle(tabId, title) {
  if (currentSession && currentSession.tabId === tabId && title) {
    currentSession.title = title;
  }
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

  // 1. If we were currently tracking a domain, finalize the session
  if (currentSession && currentSession.domain) {
    const elapsedMs = now - currentSession.startTime;
    const durationSeconds = Math.round(elapsedMs / 1000);

    // Only record sessions that lasted at least 1 second to eliminate switch noise
    if (durationSeconds >= 1) {
      completedSession = {
        domain: currentSession.domain,
        title: currentSession.title || '',
        durationSeconds,
        start: currentSession.startTime,
        end: now
      };

      console.log(
        `[NudgeThrough] ⏱️ Left ${currentSession.domain}${currentSession.title ? ` ("${currentSession.title}")` : ''} — Active Duration: ${durationSeconds}s (${formatDuration(durationSeconds)})`
      );
    }
  }

  // 2. Start the new session if a valid domain is provided
  if (newDomain) {
    currentSession = {
      domain: newDomain,
      startTime: now,
      tabId: tabId || null,
      title: title || ''
    };
    console.log(`[NudgeThrough] ▶️ Started tracking: ${newDomain}${title ? ` ("${title}")` : ''} (Tab ID: ${tabId})`);
  } else {
    currentSession = null;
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
  const elapsedMs = now - currentSession.startTime;
  const durationSeconds = Math.round(elapsedMs / 1000);

  if (durationSeconds >= 1) {
    const flushed = {
      domain: currentSession.domain,
      title: currentSession.title || '',
      durationSeconds,
      start: currentSession.startTime,
      end: now
    };
    currentSession.startTime = now;
    return flushed;
  }

  return null;
}

/**
 * Resets in-flight session start timestamp to now (used when data is reset)
 */
export function resetCurrentSessionTimer() {
  if (currentSession) {
    currentSession.startTime = Date.now();
  }
}

/**
 * Explicitly pause tracking (e.g. Chrome minimized, window blurred, or tab closed)
 */
export function pauseTracking() {
  return transitionToDomain(null, null);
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
