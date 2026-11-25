/**
 * Core state machine for active time tracking.
 * Computes exact duration between domain switches and focus changes.
 */

/**
 * @typedef {Object} ActiveSession
 * @property {string} domain
 * @property {number} startTime - Unix timestamp in ms (Date.now())
 */

/** @type {ActiveSession | null} */
let currentSession = null;

/**
 * Transitions tracking from the current domain to a new domain.
 * If there was an ongoing session, computes and logs elapsed time.
 * 
 * @param {string | null} newDomain - The new domain to start tracking, or null if pausing
 * @returns {{ domain: string, durationSeconds: number, start: number, end: number } | null} Completed session record if any
 */
export function transitionToDomain(newDomain) {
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
        durationSeconds,
        start: currentSession.startTime,
        end: now
      };

      console.log(
        `[NudgeThrough] ⏱️ Left ${currentSession.domain} — Active Duration: ${durationSeconds}s (${formatDuration(durationSeconds)})`
      );
    }
  }

  // 2. Start the new session if a valid domain is provided
  if (newDomain) {
    currentSession = {
      domain: newDomain,
      startTime: now
    };
    console.log(`[NudgeThrough] ▶️ Started tracking: ${newDomain}`);
  } else {
    currentSession = null;
    console.log(`[NudgeThrough] ⏸️ Tracking paused (No active tracked domain)`);
  }

  return completedSession;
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
      durationSeconds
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
 * Explicitly pause tracking (e.g. Chrome minimized or window blurred)
 */
export function pauseTracking() {
  return transitionToDomain(null);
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
