/**
 * Persistence layer for NudgeThrough with Session Re-unification (Milestone 11).
 * Wraps chrome.storage.local with daily buckets and clean async methods.
 */

const DEFAULT_CUTOFF_HOUR = 4; // 4:00 AM default for night owls

/**
 * Formats any Date object into a pure calendar key (usage_YYYY-MM-DD)
 * @param {Date} date 
 * @returns {string}
 */
export function getCalendarDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `usage_${year}-${month}-${day}`;
}

/**
 * Retrieves user's chosen day cutoff hour (0-8, where 0 is midnight).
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
 * When the user extends their night cutoff on the fly (e.g. at 3:05 AM moving 3 AM -> 4 AM),
 * re-unifies any early-morning minutes from the new day's bucket back into the night's session!
 * 
 * @param {number} oldCutoff 
 * @param {number} newCutoff 
 */
export async function mergeEarlyMorningData(oldCutoff, newCutoff) {
  if (newCutoff <= oldCutoff) return false;

  const now = new Date();
  const currentHour = now.getHours();

  // Only merge if the user is currently in the extended early-morning window
  if (currentHour >= oldCutoff && currentHour < newCutoff) {
    const calendarTodayKey = getCalendarDateKey(now);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const calendarYesterdayKey = getCalendarDateKey(yesterday);

    try {
      const result = await chrome.storage.local.get([calendarTodayKey, calendarYesterdayKey]);
      const earlyMorningData = result[calendarTodayKey] || {};
      const eveningSessionData = result[calendarYesterdayKey] || {};

      const hasEarlyData = Object.keys(earlyMorningData).length > 0;

      if (hasEarlyData) {
        // Merge early morning minutes back into the evening session
        for (const [domain, seconds] of Object.entries(earlyMorningData)) {
          eveningSessionData[domain] = (eveningSessionData[domain] || 0) + seconds;
        }

        // Save re-unified evening session and remove the early morning bucket
        await chrome.storage.local.set({ [calendarYesterdayKey]: eveningSessionData });
        await chrome.storage.local.remove(calendarTodayKey);

        console.log(
          `[NudgeThrough] 🔄 Re-unified early morning minutes from ${calendarTodayKey} into ${calendarYesterdayKey}!`
        );
      }
      return true;
    } catch (error) {
      console.error('[NudgeThrough] Error during session re-unification merge:', error);
      return false;
    }
  }

  return false;
}

/**
 * Returns the logical date key based on user's cutoff hour.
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

  return getCalendarDateKey(now);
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
