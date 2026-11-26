/**
 * Persistence layer for NudgeThrough with Customizable Day Boundary (Milestone 10).
 * Wraps chrome.storage.local with daily buckets and clean async methods.
 */

const DEFAULT_CUTOFF_HOUR = 4; // 4:00 AM default for night owls

/**
 * Retrieves user's chosen day cutoff hour (0-5, where 0 is midnight).
 * @returns {Promise<number>}
 */
export async function getCutoffHour() {
  try {
    const result = await chrome.storage.local.get('settings_cutoffHour');
    return typeof result.settings_cutoffHour === 'number'
      ? result.settings_cutoffHour
      : DEFAULT_CUTOFF_HOUR;
  } catch {
    return DEFAULT_CUTOFF_HOUR;
  }
}

/**
 * Sets user's chosen day cutoff hour.
 * @param {number} hour 
 */
export async function setCutoffHour(hour) {
  try {
    await chrome.storage.local.set({ settings_cutoffHour: hour });
    console.log(`[NudgeThrough] ⚙️ Updated day cutoff hour to: ${hour}:00`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to save cutoff hour:', error);
    return false;
  }
}

/**
 * Returns the logical date key in YYYY-MM-DD format based on user's cutoff hour.
 * (e.g. at 2:00 AM with a 4 AM cutoff, date is still yesterday's date).
 * @returns {Promise<string>}
 */
export async function getTodayKey() {
  const cutoff = await getCutoffHour();
  const now = new Date();

  // If local time is before the cutoff hour, treat it as yesterday's session!
  if (now.getHours() < cutoff) {
    now.setDate(now.getDate() - 1);
  }

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `usage_${year}-${month}-${day}`;
}

/**
 * Retrieves today's domain usage map from storage.
 * @returns {Promise<Record<string, number>>}
 */
export async function getTodayUsage() {
  const key = await getTodayKey();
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
 * @returns {Promise<number>}
 */
export async function recordDomainUsage(domain, durationSeconds) {
  if (!domain || durationSeconds <= 0) return 0;

  const key = await getTodayKey();

  try {
    const currentData = await getTodayUsage();
    const updatedTotal = (currentData[domain] || 0) + durationSeconds;
    currentData[domain] = updatedTotal;

    await chrome.storage.local.set({ [key]: currentData });

    console.log(
      `[NudgeThrough] 💾 Saved +${durationSeconds}s to "${domain}". Total today (${key}): ${updatedTotal}s (${formatDuration(updatedTotal)})`
    );

    return updatedTotal;
  } catch (error) {
    console.error('[NudgeThrough] Failed to record domain usage:', error);
    return 0;
  }
}

/**
 * Clears today's usage dictionary from storage
 * @returns {Promise<boolean>}
 */
export async function clearTodayUsage() {
  const key = await getTodayKey();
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
