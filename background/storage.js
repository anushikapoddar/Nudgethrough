/**
 * Persistence layer for NudgeThrough with Timeline Logging (Milestone 15).
 * Wraps chrome.storage.local with daily buckets and rolling chronological session chunks.
 */

import { lookupCuratedCategory, STANDARD_CATEGORIES } from '../utils/categories.js';

const DEFAULT_CUTOFF_HOUR = 4; // 4:00 AM default for night owls
const TIMELINE_STORAGE_KEY = 'timeline_recent_chunks';
const MAX_TIMELINE_AGE_MS = 48 * 60 * 60 * 1000; // Keep last 48 hours of rolling chunks
const USER_CATEGORY_OVERRIDES_KEY = 'user_category_overrides';
const CACHED_SITE_CATEGORIES_KEY = 'cached_site_categories';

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
 */
export async function mergeEarlyMorningData(oldCutoff, newCutoff) {
  if (newCutoff <= oldCutoff) return false;

  const now = new Date();
  const currentHour = now.getHours();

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
        for (const [domain, seconds] of Object.entries(earlyMorningData)) {
          eveningSessionData[domain] = (eveningSessionData[domain] || 0) + seconds;
        }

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
 * Returns the logical date key for any timestamp based on the user's cutoff hour.
 * @param {number} timestampMs
 * @param {number} cutoff
 * @returns {string}
 */
export function getLogicalDateKeyForTimestamp(timestampMs, cutoff) {
  const d = new Date(timestampMs);
  if (d.getHours() < cutoff) {
    d.setDate(d.getDate() - 1);
  }
  return getCalendarDateKey(d);
}

/**
 * Returns the logical date key based on user's cutoff hour.
 * @returns {Promise<string>}
 */
export async function getTodayKey() {
  const cutoff = await getCutoffHour();
  return getLogicalDateKeyForTimestamp(Date.now(), cutoff);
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
 * Increments a specific daily bucket key atomically.
 */
async function incrementUsageBucket(key, domain, seconds) {
  if (!key || !domain || seconds <= 0) return 0;
  const result = await chrome.storage.local.get(key);
  const bucket = result[key] || {};
  const updatedTotal = (bucket[domain] || 0) + seconds;
  bucket[domain] = updatedTotal;
  await chrome.storage.local.set({ [key]: bucket });
  console.log(
    `[NudgeThrough] 💾 Saved +${seconds}s to "${domain}". Total today (${key}): ${updatedTotal}s (${formatDuration(updatedTotal)})`
  );
  return updatedTotal;
}

/**
 * Atomically increments active duration for a domain, splitting across the cutoff hour
 * boundary when a stretch spans from before cutoff (e.g. 2:59 AM) into after cutoff (3:01 AM).
 * 
 * @param {string} domain 
 * @param {number} durationSeconds 
 * @param {number | null} [startTimestamp=null]
 * @returns {Promise<number>}
 */
export async function recordDomainUsage(domain, durationSeconds, startTimestamp = null) {
  if (!domain || durationSeconds <= 0) return 0;

  try {
    const cutoff = await getCutoffHour();
    const endMs = startTimestamp ? (startTimestamp + durationSeconds * 1000) : Date.now();
    const endKey = getLogicalDateKeyForTimestamp(endMs, cutoff);

    if (startTimestamp && startTimestamp < endMs) {
      const startKey = getLogicalDateKeyForTimestamp(startTimestamp, cutoff);
      if (startKey !== endKey) {
        const boundary = new Date(endMs);
        boundary.setHours(cutoff, 0, 0, 0);
        if (boundary.getTime() > endMs) {
          boundary.setDate(boundary.getDate() - 1);
        }
        const boundaryMs = boundary.getTime();
        const beforeSeconds = Math.max(0, Math.min(durationSeconds, Math.round((boundaryMs - startTimestamp) / 1000)));
        const afterSeconds = Math.max(0, durationSeconds - beforeSeconds);

        if (beforeSeconds > 0) {
          await incrementUsageBucket(startKey, domain, beforeSeconds);
        }
        if (afterSeconds > 0) {
          return await incrementUsageBucket(endKey, domain, afterSeconds);
        }
        return 0;
      }
    }

    return await incrementUsageBucket(endKey, domain, durationSeconds);
  } catch (error) {
    console.error('[NudgeThrough] Failed to record domain usage:', error);
    return 0;
  }
}

/**
 * Logs a discrete chronological session chunk to the rolling timeline buffer (Milestone 15).
 * Automatically prunes chunks older than 48 hours to maintain a lightweight storage footprint.
 * 
 * @param {{ domain: string, start?: number, end?: number, durationSeconds: number }} chunk 
 */
export async function logTimelineChunk(chunk) {
  if (!chunk || !chunk.domain || !chunk.durationSeconds || chunk.durationSeconds <= 0) {
    return;
  }

  // Filter out internal browser pages from the AI timeline
  if (chunk.domain.startsWith('chrome://') || chunk.domain.startsWith('chrome-extension://')) {
    return;
  }

  const now = Date.now();
  const start = chunk.start || (now - (chunk.durationSeconds * 1000));
  const end = chunk.end || now;

  const newEntry = {
    domain: chunk.domain,
    title: chunk.title || '',
    start,
    end,
    durationSeconds: chunk.durationSeconds
  };

  try {
    const result = await chrome.storage.local.get(TIMELINE_STORAGE_KEY);
    const timeline = Array.isArray(result[TIMELINE_STORAGE_KEY]) ? result[TIMELINE_STORAGE_KEY] : [];

    // Coalesce: If the last entry is for the same domain and adjacent in time, merge them!
    const lastEntry = timeline.length > 0 ? timeline[timeline.length - 1] : null;
    if (
      lastEntry &&
      lastEntry.domain === newEntry.domain &&
      Math.abs(newEntry.start - lastEntry.end) <= 10000 &&
      (!newEntry.title || !lastEntry.title || lastEntry.title === newEntry.title || lastEntry.title === 'YouTube')
    ) {
      lastEntry.end = Math.max(lastEntry.end, newEntry.end);
      lastEntry.durationSeconds += newEntry.durationSeconds;
      if (newEntry.title && (!lastEntry.title || lastEntry.title === 'YouTube')) {
        lastEntry.title = newEntry.title;
      }
    } else {
      timeline.push(newEntry);
    }

    // Prune entries older than MAX_TIMELINE_AGE_MS (48 hours)
    const purgeCutoff = now - MAX_TIMELINE_AGE_MS;
    const prunedTimeline = timeline.filter(item => item.end >= purgeCutoff);

    await chrome.storage.local.set({ [TIMELINE_STORAGE_KEY]: prunedTimeline });

    console.log(
      `[NudgeThrough] 📜 Timeline logged: ${chunk.domain}${chunk.title ? ` ("${chunk.title}")` : ''} (+${chunk.durationSeconds}s). Total chunks: ${prunedTimeline.length}`
    );
  } catch (error) {
    console.error('[NudgeThrough] Failed to log timeline chunk:', error);
  }
}

/**
 * Retrieves timeline chunks within a given lookback window (default: last 10 minutes).
 * Coalesces any contiguous fragments of the same domain into clean continuous blocks.
 * This is the exact dataset fed into the V1 AI Focus Coach!
 * 
 * @param {number} lookbackMs - Milliseconds to look back from now (e.g. 10 * 60 * 1000)
 * @returns {Promise<Array<{ domain: string, start: number, end: number, durationSeconds: number }>>}
 */
export async function getRecentTimelineChunks(lookbackMs = 10 * 60 * 1000) {
  try {
    const result = await chrome.storage.local.get(TIMELINE_STORAGE_KEY);
    const timeline = Array.isArray(result[TIMELINE_STORAGE_KEY]) ? result[TIMELINE_STORAGE_KEY] : [];
    const sinceTimestamp = Date.now() - lookbackMs;

    const filtered = timeline.filter(item => item.end >= sinceTimestamp);

    // Coalesce adjacent fragments of the same website
    const consolidated = [];
    for (const chunk of filtered) {
      const prev = consolidated.length > 0 ? consolidated[consolidated.length - 1] : null;
      if (
        prev &&
        prev.domain === chunk.domain &&
        Math.abs(chunk.start - prev.end) <= 10000 &&
        (!chunk.title || !prev.title || prev.title === chunk.title || prev.title === 'YouTube')
      ) {
        prev.end = Math.max(prev.end, chunk.end);
        prev.durationSeconds += chunk.durationSeconds;
        if (chunk.title && (!prev.title || prev.title === 'YouTube')) {
          prev.title = chunk.title;
        }
      } else {
        consolidated.push({ ...chunk });
      }
    }

    return consolidated;
  } catch (error) {
    console.error('[NudgeThrough] Failed to read recent timeline chunks:', error);
    return [];
  }
}

/**
 * Wipes the timeline chunk buffer completely (useful for fresh testing)
 */
export async function clearTimeline() {
  await chrome.storage.local.remove(TIMELINE_STORAGE_KEY);
  console.log('[NudgeThrough] 🗑️ Timeline buffer cleared!');
  return [];
}

const FOCUS_SESSION_KEY = 'active_focus_session';
const FOCUS_HISTORY_KEY = 'focus_sessions_history';
const LAST_DEBRIEF_KEY = 'last_completed_debrief';

/**
 * Starts a new intentional focus session (Milestone 16).
 * 
 * @param {string} intention - What the user aims to accomplish
 * @param {number} durationMinutes - Intended duration (e.g. 25, 45, 60)
 * @returns {Promise<Object>}
 */
export async function startFocusSession(intention, durationMinutes = 25) {
  const now = Date.now();
  const safeDuration = Math.max(1, parseInt(durationMinutes, 10) || 25);
  const endTime = now + (safeDuration * 60 * 1000);

  const session = {
    sessionId: `session_${now}`,
    intention: (intention || 'Focused Work').trim(),
    targetDurationMinutes: safeDuration,
    startTime: now,
    endTime,
    status: 'active',
    nudgeCount: 0,
    closedDistractionCount: 0,
    temptationsResisted: 0,
    domainNudgeCounts: {},
    domainCooldowns: {},
    usedNudgeStyles: [],
    lastNudgedDomain: null
  };

  try {
    await chrome.storage.local.set({ [FOCUS_SESSION_KEY]: session });
    console.log(`[NudgeThrough] 🎯 Focus Session started: "${session.intention}" for ${safeDuration}m`);
    return session;
  } catch (error) {
    console.error('[NudgeThrough] Failed to start focus session:', error);
    return null;
  }
}

/**
 * Computes progressive nudge escalation level for an active session (Milestone 36).
 * Level 0: Gentle Check-In (slow tangent reading)
 * Level 1: First hard drift (top banner)
 * Level 2: Repeat drift / returned after closing tab (centered blurred Focus Shield)
 * Level 3: 3rd+ strike Lock-In Guard (centered shield + 5s dismiss friction)
 *
 * @param {Object | null} session
 * @param {string} [domain='']
 * @param {'hard' | 'gentle'} [severity='hard']
 * @returns {0 | 1 | 2 | 3}
 */
export function computeNudgeEscalationLevel(session, domain = '', severity = 'hard') {
  if (severity === 'gentle') return 0;
  if (!session) return 1;

  const domLower = (domain || '').toLowerCase();
  const priorNudges = session.nudgeCount || 0;
  const domainStrikes = (session.domainNudgeCounts && domLower) ? (session.domainNudgeCounts[domLower] || 0) : 0;
  const priorCloses = session.closedDistractionCount || 0;

  if (priorNudges >= 2 || domainStrikes >= 2 || (priorNudges >= 1 && priorCloses >= 2)) {
    return 3;
  }
  if (priorNudges >= 1 || domainStrikes >= 1 || priorCloses >= 1) {
    return 2;
  }
  return 1;
}

/**
 * Computes progressive 20-stage strike level for anti-habituation rotation (Milestone 39).
 * Stage 0: Gentle Check-In | Stages 1-20: Escalating adaptive stages.
 *
 * @param {Object | null} session
 * @param {string} [domain='']
 * @param {'hard' | 'gentle'} [severity='hard']
 * @returns {number} Integer 0..20
 */
export function computeAdaptiveStrikeStage(session, domain = '', severity = 'hard') {
  if (severity === 'gentle') return 0;
  if (!session) return 1;

  const domLower = (domain || '').toLowerCase();
  const priorNudges = session.nudgeCount || 0;
  const domainStrikes = (session.domainNudgeCounts && domLower) ? (session.domainNudgeCounts[domLower] || 0) : 0;
  const priorCloses = session.closedDistractionCount || 0;

  const rawStage = 1 + priorNudges + priorCloses + domainStrikes;
  return Math.max(1, Math.min(20, rawStage));
}

/**
 * Records nudge delivery, tab-closure strikes, or shield turn-aways on the active focus session (Milestones 36, 39, 40).
 * @param {{ domain?: string, action?: 'nudge' | 'closed' | 'resisted', style?: string }} params
 * @returns {Promise<Object | null>}
 */
export async function recordFocusNudgeEvent({ domain = '', action = 'nudge', style = '' } = {}) {
  try {
    const result = await chrome.storage.local.get(FOCUS_SESSION_KEY);
    const session = result[FOCUS_SESSION_KEY];
    if (!session || session.status !== 'active') return null;

    const domLower = (domain || '').toLowerCase();
    if (action === 'nudge') {
      session.nudgeCount = (session.nudgeCount || 0) + 1;
      session.domainNudgeCounts = session.domainNudgeCounts || {};
      if (domLower) {
        session.domainNudgeCounts[domLower] = (session.domainNudgeCounts[domLower] || 0) + 1;
        session.lastNudgedDomain = domLower;
      }
      if (style) {
        const used = Array.isArray(session.usedNudgeStyles) ? session.usedNudgeStyles : [];
        session.usedNudgeStyles = [...used, style].slice(-20);
      }
    } else if (action === 'closed') {
      session.closedDistractionCount = (session.closedDistractionCount || 0) + 1;
      session.temptationsResisted = (session.temptationsResisted || 0) + 1;
    } else if (action === 'resisted') {
      session.temptationsResisted = (session.temptationsResisted || 0) + 1;
    }

    await chrome.storage.local.set({ [FOCUS_SESSION_KEY]: session });
    return session;
  } catch (error) {
    console.debug('[NudgeThrough] Error recording focus nudge event:', error);
    return null;
  }
}

/**
 * Computes progressive cooldown duration for a domain returned to during an active focus block (Milestone 38).
 * Strike 1: 2m | Strike 2: 5m | Strike 3+: remainder of the focus session.
 *
 * @param {number} strikes
 * @param {number} sessionRemainingMs
 * @returns {number} Cooldown duration in ms
 */
export function computeCooldownDurationMs(strikes = 1, sessionRemainingMs = 25 * 60 * 1000) {
  const safeRemaining = Math.max(60 * 1000, sessionRemainingMs || 0);
  if (strikes >= 3) {
    return safeRemaining;
  }
  const desiredMs = strikes === 2 ? (5 * 60 * 1000) : (2 * 60 * 1000);
  return Math.min(desiredMs, safeRemaining);
}

/**
 * Activates or escalates a temporary cooldown lock on a distracting domain for the current focus session (Milestone 38).
 *
 * @param {string} domain
 * @param {number} [nowMs=Date.now()]
 * @returns {Promise<Object | null>}
 */
export async function activateDomainCooldown(domain, nowMs = Date.now()) {
  try {
    const domLower = (domain || '').trim().toLowerCase();
    if (!domLower) return null;

    const result = await chrome.storage.local.get(FOCUS_SESSION_KEY);
    const session = result[FOCUS_SESSION_KEY];
    if (!session || session.status !== 'active' || nowMs >= session.endTime) {
      return null;
    }

    session.domainCooldowns = session.domainCooldowns || {};
    const prev = session.domainCooldowns[domLower];
    const strikes = (prev?.strikes || 0) + 1;
    const durationMs = computeCooldownDurationMs(strikes, session.endTime - nowMs);
    const until = Math.min(session.endTime, nowMs + durationMs);

    const cooldownEntry = {
      until,
      strikes,
      lockedUntilSessionEnd: strikes >= 3 || until >= session.endTime,
      activatedAt: nowMs
    };

    session.domainCooldowns[domLower] = cooldownEntry;
    await chrome.storage.local.set({ [FOCUS_SESSION_KEY]: session });
    console.log(
      `[NudgeThrough] Cooldown lock activated on "${domLower}" (Strike #${strikes}, ${Math.round((until - nowMs) / 1000)}s)`
    );
    return { domain: domLower, ...cooldownEntry };
  } catch (error) {
    console.debug('[NudgeThrough] Error activating domain cooldown:', error);
    return null;
  }
}

/**
 * Checks whether a domain is currently locked by an active session cooldown (Milestone 38).
 *
 * @param {Object | null} session
 * @param {string} domain
 * @param {number} [nowMs=Date.now()]
 * @returns {{ until: number, strikes: number, lockedUntilSessionEnd: boolean, remainingSeconds: number } | null}
 */
export function getActiveDomainCooldown(session, domain, nowMs = Date.now()) {
  const domLower = (domain || '').trim().toLowerCase();
  if (!session || session.status !== 'active' || !domLower || nowMs >= session.endTime) {
    return null;
  }
  const entry = session.domainCooldowns && session.domainCooldowns[domLower];
  if (!entry || entry.until <= nowMs) {
    return null;
  }
  return {
    ...entry,
    remainingSeconds: Math.max(1, Math.ceil((entry.until - nowMs) / 1000))
  };
}

/**
 * Clears an active cooldown for a domain (used when user marks that site On-Task).
 */
export async function clearDomainCooldown(domain) {
  try {
    const domLower = (domain || '').trim().toLowerCase();
    if (!domLower) return false;
    const result = await chrome.storage.local.get(FOCUS_SESSION_KEY);
    const session = result[FOCUS_SESSION_KEY];
    if (!session || !session.domainCooldowns || !session.domainCooldowns[domLower]) {
      return false;
    }
    delete session.domainCooldowns[domLower];
    await chrome.storage.local.set({ [FOCUS_SESSION_KEY]: session });
    return true;
  } catch {
    return false;
  }
}

/**
 * Retrieves the currently active focus session if one exists.
 * @returns {Promise<Object | null>}
 */
export async function getActiveFocusSession() {
  try {
    const result = await chrome.storage.local.get(FOCUS_SESSION_KEY);
    const session = result[FOCUS_SESSION_KEY];
    if (session && session.status === 'active') {
      return session;
    }
    return null;
  } catch (error) {
    console.error('[NudgeThrough] Error reading active focus session:', error);
    return null;
  }
}

/**
 * Concludes or cancels the active focus session.
 * Compiles rich performance metrics and debrief data (Milestone 21).
 * 
 * @param {'completed' | 'cancelled'} status
 * @returns {Promise<Object | null>}
 */
export async function endFocusSession(status = 'completed') {
  try {
    const result = await chrome.storage.local.get([FOCUS_SESSION_KEY, FOCUS_HISTORY_KEY]);
    const current = result[FOCUS_SESSION_KEY];

    if (!current) {
      return null;
    }

    const now = Date.now();
    const actualDurationMinutes = Math.max(1, Math.round((now - current.startTime) / 60000));
    
    // Analyze timeline chunks recorded during this specific session
    const sessionElapsedMs = Math.max(1000, now - current.startTime);
    const timelineChunks = await getRecentTimelineChunks(sessionElapsedMs);

    const DISTRACTION_SET = new Set([
      'youtube.com', 'instagram.com', 'x.com', 'twitter.com', 'tiktok.com',
      'reddit.com', 'netflix.com', 'facebook.com', 'twitch.tv', 'pinterest.com'
    ]);

    const intentionLower = (current.intention || '').toLowerCase();
    const allowsVideo = intentionLower.includes('video') || intentionLower.includes('youtube') || intentionLower.includes('tutorial');

    let distractionSeconds = 0;
    for (const chunk of timelineChunks) {
      const dom = (chunk.domain || '').toLowerCase();
      const titleLower = (chunk.title || '').toLowerCase();

      if (DISTRACTION_SET.has(dom)) {
        let isExempt = false;
        if (dom === 'youtube.com') {
          const educationalWords = ['tutorial', 'course', 'learn', 'how to', 'explained', 'guide', 'programming', 'lecture', 'doc'];
          const isEducational = educationalWords.some(w => titleLower.includes(w));
          const matchesIntention = intentionLower.split(/\s+/).some(w => w.length > 2 && titleLower.includes(w));
          const isEntertainment = ['trailer', 'gameplay', 'gaming', 'series', 'netflix', 'bridgerton', 'highlights', 'prank', 'shorts', 'funny', 'music video'].some(w => titleLower.includes(w));

          if ((allowsVideo || isEducational || matchesIntention) && !isEntertainment) {
            isExempt = true;
          }
        }
        if (!isExempt) {
          distractionSeconds += chunk.durationSeconds || 0;
        }
      }
    }

    const totalSessionSeconds = actualDurationMinutes * 60;
    const focusedSeconds = Math.max(0, totalSessionSeconds - distractionSeconds);
    const focusScore = Math.max(10, Math.min(100, Math.round((focusedSeconds / totalSessionSeconds) * 100)));

    const temptationsResisted = current.temptationsResisted ?? current.closedDistractionCount ?? 0;
    let debriefFeedback = 'Outstanding focus! You stayed locked in and crushed your goal.';
    if (focusScore < 60) {
      debriefFeedback = 'Challenging session with some drift. Take a quick breather and reset for your next block!';
    } else if (focusScore < 85) {
      debriefFeedback = 'Solid effort! You had a few quick detours but maintained good forward momentum.';
    }
    if (temptationsResisted > 0) {
      debriefFeedback += ` You caught and resisted ${temptationsResisted} distraction${temptationsResisted === 1 ? '' : 's'} to stay on track.`;
    }

    const completed = {
      ...current,
      status,
      completedAt: now,
      actualDurationMinutes,
      focusedMinutes: Math.max(0, Math.round(focusedSeconds / 60)),
      distractedMinutes: Math.round(distractionSeconds / 60),
      temptationsResisted,
      focusScore,
      debriefFeedback
    };

    const history = Array.isArray(result[FOCUS_HISTORY_KEY]) ? result[FOCUS_HISTORY_KEY] : [];
    history.push(completed);

    // Keep up to 50 historical focus sessions
    if (history.length > 50) {
      history.splice(0, history.length - 50);
    }

    await chrome.storage.local.set({ 
      [FOCUS_HISTORY_KEY]: history,
      [LAST_DEBRIEF_KEY]: completed 
    });
    await chrome.storage.local.remove(FOCUS_SESSION_KEY);

    console.log(`[NudgeThrough] 🏁 Focus Session ended (${status}): "${current.intention}" (Score: ${focusScore}%)`);
    return completed;
  } catch (error) {
    console.error('[NudgeThrough] Error ending focus session:', error);
    return null;
  }
}

/**
 * Retrieves the most recent completed session debrief if available.
 * @returns {Promise<Object | null>}
 */
export async function getLastDebrief() {
  try {
    const result = await chrome.storage.local.get(LAST_DEBRIEF_KEY);
    return result[LAST_DEBRIEF_KEY] || null;
  } catch (error) {
    console.error('[NudgeThrough] Error reading last debrief:', error);
    return null;
  }
}

/**
 * Clears the last debrief card state after the user dismisses it.
 */
export async function clearLastDebrief() {
  await chrome.storage.local.remove(LAST_DEBRIEF_KEY);
}

const AI_CONFIG_KEY = 'settings_aiConfig';
const DEFAULT_AI_CONFIG = {
  provider: 'local',
  apiKey: '',
  model: 'local-hybrid',
  isValidated: true,
  shareTitles: false // Privacy (Issue #2): default off for cloud AI
};

/**
 * Retrieves the current AI provider configuration.
 * @returns {Promise<{ provider: 'gemini' | 'openai', apiKey: string, model: string, isValidated: boolean }>}
 */
export async function getAIConfig() {
  try {
    const result = await chrome.storage.local.get(AI_CONFIG_KEY);
    return result[AI_CONFIG_KEY] ? { ...DEFAULT_AI_CONFIG, ...result[AI_CONFIG_KEY] } : { ...DEFAULT_AI_CONFIG };
  } catch (error) {
    console.error('[NudgeThrough] Error loading AI config:', error);
    return { ...DEFAULT_AI_CONFIG };
  }
}

/**
 * Persists the AI configuration securely in local storage.
 * @param {{ provider: string, apiKey: string, model?: string, isValidated?: boolean }} config 
 * @returns {Promise<boolean>}
 */
export async function setAIConfig(config) {
  try {
    const current = await getAIConfig();
    const updated = {
      ...current,
      ...config,
      apiKey: (config.apiKey || '').trim()
    };
    await chrome.storage.local.set({ [AI_CONFIG_KEY]: updated });
    console.log(`[NudgeThrough] 🤖 AI Configuration saved for provider: ${updated.provider} (Validated: ${updated.isValidated})`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Error saving AI config:', error);
    return false;
  }
}

/**
 * Clears the stored AI configuration.
 * @returns {Promise<boolean>}
 */
export async function clearAIConfig() {
  try {
    await chrome.storage.local.remove(AI_CONFIG_KEY);
    console.log('[NudgeThrough] 🗑️ AI configuration cleared.');
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Error clearing AI config:', error);
    return false;
  }
}

/**
 * Clears today's usage dictionary from storage
 * @returns {Promise<boolean>}
 */
export async function clearTodayUsage() {
  const key = await getTodayKey();
  try {
    await chrome.storage.local.remove([key, TIMELINE_STORAGE_KEY]);
    console.log(`[NudgeThrough] 🗑️ Cleared today's usage and timeline buffer`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to clear today usage:', error);
    return false;
  }
}

// -------------------------------------------------------------
// Site Categories & Taxonomy Management (Milestone 26)
// -------------------------------------------------------------

/**
 * Retrieves all user-defined category overrides.
 * @returns {Promise<Record<string, string>>}
 */
export async function getUserCategoryOverrides() {
  try {
    const res = await chrome.storage.local.get(USER_CATEGORY_OVERRIDES_KEY);
    return res[USER_CATEGORY_OVERRIDES_KEY] || {};
  } catch (error) {
    console.error('[NudgeThrough] Error fetching user category overrides:', error);
    return {};
  }
}

/**
 * Sets a custom category override for a domain or app name.
 * User choices take precedence over curated lists and AI classifications.
 * 
 * @param {string} domainOrApp 
 * @param {string} category 
 * @returns {Promise<boolean>}
 */
export async function setUserCategoryOverride(domainOrApp, category) {
  if (!domainOrApp || !category) return false;
  try {
    const overrides = await getUserCategoryOverrides();
    overrides[domainOrApp] = category;
    await chrome.storage.local.set({ [USER_CATEGORY_OVERRIDES_KEY]: overrides });
    console.log(`[NudgeThrough] 🏷️ User override set: "${domainOrApp}" -> [${category}]`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to set category override:', error);
    return false;
  }
}

/**
 * Removes a user category override, reverting the site to curated or AI classification.
 * 
 * @param {string} domainOrApp 
 * @returns {Promise<boolean>}
 */
export async function removeUserCategoryOverride(domainOrApp) {
  if (!domainOrApp) return false;
  try {
    const overrides = await getUserCategoryOverrides();
    if (domainOrApp in overrides) {
      delete overrides[domainOrApp];
      await chrome.storage.local.set({ [USER_CATEGORY_OVERRIDES_KEY]: overrides });
      console.log(`[NudgeThrough] 🏷️ User override removed for: "${domainOrApp}"`);
    }
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to remove category override:', error);
    return false;
  }
}

/**
 * Retrieves the dictionary of AI-classified and cached site categories.
 * @returns {Promise<Record<string, string>>}
 */
export async function getCachedSiteCategories() {
  try {
    const res = await chrome.storage.local.get(CACHED_SITE_CATEGORIES_KEY);
    return res[CACHED_SITE_CATEGORIES_KEY] || {};
  } catch (error) {
    console.error('[NudgeThrough] Error fetching cached site categories:', error);
    return {};
  }
}

/**
 * Saves an AI-classified category for an unknown domain or app into local cache.
 * 
 * @param {string} domainOrApp 
 * @param {string} category 
 * @returns {Promise<boolean>}
 */
export async function saveCachedSiteCategory(domainOrApp, category) {
  if (!domainOrApp || !category) return false;
  try {
    const cached = await getCachedSiteCategories();
    cached[domainOrApp] = category;
    await chrome.storage.local.set({ [CACHED_SITE_CATEGORIES_KEY]: cached });
    console.log(`[NudgeThrough] 💾 Cached site category: "${domainOrApp}" -> [${category}]`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Failed to cache site category:', error);
    return false;
  }
}

/**
 * Resolves the effective category for a domain or app name using the 3-tier hierarchy:
 * 1. User manual override (highest priority)
 * 2. Curated offline dictionary (~200 top sites)
 * 3. Model-inferred cache in storage
 * 
 * @param {string} domainOrApp 
 * @returns {Promise<string|null>} Category string or null if unknown
 */
export async function getSiteCategory(domainOrApp) {
  if (!domainOrApp || typeof domainOrApp !== 'string') return null;
  const key = domainOrApp.trim();

  // Tier 1: User override
  const userOverrides = await getUserCategoryOverrides();
  if (userOverrides[key]) return userOverrides[key];
  if (userOverrides[key.toLowerCase()]) return userOverrides[key.toLowerCase()];

  // Tier 2: Curated dictionary lookup
  const curated = lookupCuratedCategory(key);
  if (curated) return curated;

  // Tier 3: Cached AI category from storage
  const cached = await getCachedSiteCategories();
  if (cached[key]) return cached[key];
  if (cached[key.toLowerCase()]) return cached[key.toLowerCase()];

  return null;
}

export const NUDGE_DELIVERY_MODE_KEY = 'settings_nudge_delivery_mode';
export const DEFAULT_NUDGE_DELIVERY_MODE = 'in_page'; // 'in_page' | 'desktop' | 'both'

/**
 * Retrieves user's chosen nudge delivery mode. Defaults to in_page.
 * @returns {Promise<'in_page' | 'desktop' | 'both'>}
 */
export async function getNudgeDeliveryMode() {
  try {
    const result = await chrome.storage.local.get(NUDGE_DELIVERY_MODE_KEY);
    return result[NUDGE_DELIVERY_MODE_KEY] || DEFAULT_NUDGE_DELIVERY_MODE;
  } catch (error) {
    console.error('[NudgeThrough] Error loading nudge delivery mode:', error);
    return DEFAULT_NUDGE_DELIVERY_MODE;
  }
}

/**
 * Persists user's chosen nudge delivery mode.
 * @param {'in_page' | 'desktop' | 'both'} mode 
 * @returns {Promise<boolean>}
 */
export async function setNudgeDeliveryMode(mode) {
  try {
    const validModes = ['in_page', 'desktop', 'both'];
    const chosen = validModes.includes(mode) ? mode : DEFAULT_NUDGE_DELIVERY_MODE;
    await chrome.storage.local.set({ [NUDGE_DELIVERY_MODE_KEY]: chosen });
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Error saving nudge delivery mode:', error);
    return false;
  }
}

export const GOAL_FEEDBACK_MEMORY_KEY = 'goal_feedback_memory';
const MAX_GOAL_FEEDBACK_ENTRIES = 100;

/**
 * Retrieves goal-scoped user feedback entries (Milestone 35).
 * @returns {Promise<Array<{ domain: string, titleSnippet: string, goalText: string, goalKeywords: string[], sessionId?: string, verdict: 'aligned', timestamp: number }>>}
 */
export async function getGoalFeedbackMemory() {
  try {
    const result = await chrome.storage.local.get(GOAL_FEEDBACK_MEMORY_KEY);
    return Array.isArray(result[GOAL_FEEDBACK_MEMORY_KEY]) ? result[GOAL_FEEDBACK_MEMORY_KEY] : [];
  } catch (error) {
    console.error('[NudgeThrough] Error loading goal feedback memory:', error);
    return [];
  }
}

/**
 * Saves a goal-scoped "On-Task" correction so future similar goals and LLM prompts adapt without
 * globally whitelisting distraction sites across unrelated sessions (Milestone 35).
 *
 * @param {Object} entry
 * @param {string} entry.domain
 * @param {string} [entry.titleSnippet]
 * @param {string} [entry.goalText]
 * @param {string[]} [entry.goalKeywords]
 * @param {string} [entry.sessionId]
 * @returns {Promise<boolean>}
 */
export async function saveGoalFeedback(entry) {
  try {
    const domain = (entry?.domain || '').trim().toLowerCase();
    if (!domain) return false;

    const goalKeywords = Array.isArray(entry.goalKeywords)
      ? [...new Set(entry.goalKeywords.map(k => String(k).toLowerCase()).filter(Boolean))]
      : [];
    const signature = `${domain}::${[...goalKeywords].sort().join(',')}`;

    const existing = await getGoalFeedbackMemory();
    const filtered = existing.filter(item => {
      const itemSig = `${item.domain}::${[...(item.goalKeywords || [])].sort().join(',')}`;
      return itemSig !== signature;
    });

    const record = {
      domain,
      titleSnippet: (entry.titleSnippet || '').trim().slice(0, 60),
      goalText: (entry.goalText || '').trim().slice(0, 100),
      goalKeywords,
      sessionId: entry.sessionId || null,
      verdict: 'aligned',
      timestamp: Date.now()
    };

    const updated = [record, ...filtered].slice(0, MAX_GOAL_FEEDBACK_ENTRIES);
    await chrome.storage.local.set({ [GOAL_FEEDBACK_MEMORY_KEY]: updated });
    console.log(`[NudgeThrough] Saved goal-scoped On-Task feedback: "${domain}" for keywords [${goalKeywords.join(', ')}]`);
    return true;
  } catch (error) {
    console.error('[NudgeThrough] Error saving goal feedback:', error);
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
