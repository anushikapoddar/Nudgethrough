/**
 * Persistence layer for NudgeThrough.
 * Wraps chrome.storage.local with daily buckets and clean async methods.
 */

/**
 * Returns today's date formatted as YYYY-MM-DD in the user's local timezone.
 * @returns {string}
 */
export function getTodayKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `usage_${year}-${month}-${day}`;
}

/**
 * Retrieves today's domain usage map from storage.
 * @returns {Promise<Record<string, number>>} e.g. { "youtube.com": 340, "chatgpt.com": 120 }
 */
export async function getTodayUsage() {
  const key = getTodayKey();
  try {
    const result = await chrome.storage.local.get(key);
    return result[key] || {};
  } catch (error) {
    console.error('[NudgeThrough] Error reading today usage:', error);
    return {};
  }
}

/**
 * Atomically increments the active duration for a given domain today.
 * 
 * @param {string} domain 
 * @param {number} durationSeconds 
 * @returns {Promise<number>} New cumulative total seconds for this domain today
 */
export async function recordDomainUsage(domain, durationSeconds) {
  if (!domain || durationSeconds <= 0) return 0;

  const key = getTodayKey();

  try {
    const currentData = await getTodayUsage();
    const updatedTotal = (currentData[domain] || 0) + durationSeconds;
    currentData[domain] = updatedTotal;

    await chrome.storage.local.set({ [key]: currentData });

    console.log(
      `[NudgeThrough] 💾 Saved +${durationSeconds}s to "${domain}". Total today: ${updatedTotal}s (${formatDuration(updatedTotal)})`
    );

    return updatedTotal;
  } catch (error) {
    console.error('[NudgeThrough] Failed to record domain usage:', error);
    return 0;
  }
}

/**
 * Clears today's usage dictionary from storage (Milestone 8)
 * @returns {Promise<boolean>}
 */
export async function clearTodayUsage() {
  const key = getTodayKey();
  try {
    await chrome.storage.local.remove(key);
    console.log(`[NudgeThrough] 🗑️ Cleared today's usage data (${key})`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to clear today usage:', error);
    return false;
  }
}

/**
 * Helper to format seconds into readable text for logs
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
