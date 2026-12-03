import { extractDomain } from '../utils/url-parser.js';
import { 
  transitionToDomain, 
  pauseTracking, 
  flushCurrentSession, 
  getCurrentSession, 
  resetCurrentSessionTimer, 
  isCurrentTab,
  setLastWorkTabId,
  getLastWorkTabId,
  setLastDistractingTabId,
  getLastDistractingTabId,
  updateCurrentTabTitle,
  rehydrateTrackerSession
} from './tracker.js';
import { 
  recordDomainUsage, 
  getTodayUsage, 
  clearTodayUsage, 
  setCutoffHour, 
  mergeEarlyMorningData, 
  logTimelineChunk, 
  getRecentTimelineChunks, 
  clearTimeline,
  startFocusSession,
  getActiveFocusSession,
  endFocusSession,
  getLastDebrief,
  clearLastDebrief,
  getAIConfig,
  setAIConfig,
  clearAIConfig,
  getSiteCategory,
  getNudgeDeliveryMode,
  setNudgeDeliveryMode,
  getGoalFeedbackMemory,
  saveGoalFeedback,
  recordFocusNudgeEvent,
  computeNudgeEscalationLevel,
  computeAdaptiveStrikeStage,
  activateDomainCooldown,
  getActiveDomainCooldown,
  clearDomainCooldown
} from './storage.js';
import {
  testAIConnection,
  evaluateTimelineSession,
  resolveAlignedCategories,
  isContentAlignedWithGoal,
  extractSubjectKeywords,
  cleanContentTitle,
  generateEmpatheticNudgeMessage,
  selectAntiHabituationNudge
} from '../utils/ai-client.js';
import { lookupCuratedCategory } from '../utils/categories.js';

console.log('[NudgeThrough] Background service worker initialized with Timeline & Focus Engine (V1).');

const FOCUS_ALARM_NAME = 'focus-eval-alarm';
const SESSION_END_ALARM_NAME = 'focus-session-completed-alarm';
const REACTIVE_DRIFT_ALARM_NAME = 'focus-reactive-drift-alarm';
const USAGE_CHECKPOINT_ALARM_NAME = 'nudgethrough-usage-checkpoint';
const EVALUATION_INTERVAL_MINUTES = 1; // 1-minute responsive evaluation cycle
const NUDGE_COOLDOWN_MS = 60 * 1000; // 1-minute cooldown between desktop notifications
let lastNudgeTime = 0;
const NOTIF_ID_PREFIX = 'nudgethrough_nudge_';
const DEBRIEF_NOTIF_PREFIX = 'nudgethrough_debrief_';
let lastCompletedSessionForRepeat = null;

const ICON_128_URL = chrome.runtime.getURL('icons/icon-128.png');
const ICON_48_URL = chrome.runtime.getURL('icons/icon-48.png');

// Expose helpers to DevTools console for debugging
globalThis.getRecentTimelineChunks = getRecentTimelineChunks;
globalThis.clearTimeline = clearTimeline;
globalThis.startFocusSession = startFocusSession;
globalThis.getActiveFocusSession = getActiveFocusSession;
globalThis.endFocusSession = endFocusSession;
globalThis.startHeartbeatAlarm = startHeartbeatAlarm;
globalThis.stopHeartbeatAlarm = stopHeartbeatAlarm;
globalThis.triggerHeartbeatEvaluation = () => evaluateHeartbeat(true);
globalThis.getAIConfig = getAIConfig;
globalThis.setAIConfig = setAIConfig;
globalThis.testAIConnection = testAIConnection;
globalThis.evaluateTimelineSession = evaluateTimelineSession;
globalThis.deliverFocusNudge = deliverFocusNudge;
globalThis.deliverSessionStartBanner = (session) => deliverSessionStartBanner(session);
globalThis.deliverSessionEndDebrief = (debrief) => deliverSessionEndDebrief(debrief);
globalThis.getLastDebrief = getLastDebrief;
globalThis.clearLastDebrief = clearLastDebrief;
globalThis.testNotification = () => {
  chrome.notifications.create('test_nudge_' + Date.now(), {
    type: 'basic',
    iconUrl: ICON_128_URL,
    title: 'NudgeThrough • Test Nudge',
    message: 'Can you see this notification on your Mac screen?',
    priority: 2,
    requireInteraction: true,
    buttons: [
      { title: 'Back to Work' },
      { title: 'Take 5m Break' }
    ]
  }, (id) => {
    if (chrome.runtime.lastError) {
      console.warn('[NudgeThrough] Notification 128px icon failed, trying 48px:', chrome.runtime.lastError.message);
      chrome.notifications.create('test_nudge_retry_' + Date.now(), {
        type: 'basic',
        iconUrl: ICON_48_URL,
        title: 'NudgeThrough • Test Nudge',
        message: 'Can you see this notification on your Mac screen?',
        priority: 2,
        requireInteraction: true
      }, (retryId) => {
        if (chrome.runtime.lastError) {
          console.error('[NudgeThrough] Notification retry error:', chrome.runtime.lastError.message);
        } else {
          console.log('[NudgeThrough] Notification created with ID:', retryId);
        }
      });
    } else {
      console.log('[NudgeThrough] Notification created with ID:', id);
    }
  });
};

// 60 seconds detection interval supported by Chrome
chrome.idle.setDetectionInterval(60);

/**
 * Shared helper to record a validated browsing stretch into storage & timeline.
 */
async function persistCompletedStretch(stretch) {
  if (!stretch) return;
  await recordDomainUsage(stretch.domain, stretch.durationSeconds, stretch.start);
  await logTimelineChunk(stretch);
  await updateToolbarBadge();
}

/**
 * Single startup rehydration gate so listeners cannot read or flush pre-sleep stale state.
 */
const startupReady = (async () => {
  try {
    await rehydrateTrackerSession();

    // Ensure 1-minute usage checkpoint alarm is registered
    try {
      const existingCheckpoint = await chrome.alarms.get(USAGE_CHECKPOINT_ALARM_NAME);
      if (!existingCheckpoint) {
        chrome.alarms.create(USAGE_CHECKPOINT_ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
      }
    } catch {}

    // Re-synchronize with live active tab only if Chrome is awake & active
    try {
      const idleState = await chrome.idle.queryState(60);
      if (idleState === 'active') {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (activeTab && activeTab.url) {
          await handleTab(activeTab);
        }
      }
    } catch {}

    await updateToolbarBadge();

    const active = await getActiveFocusSession();
    if (active) {
      if (Date.now() >= active.endTime) {
        console.log('[NudgeThrough] 🏁 Active focus session expired across sleep. Concluding & showing debrief.');
        await endFocusSession('completed').then(async (completed) => {
          await stopHeartbeatAlarm();
          if (completed) await deliverSessionEndDebrief(completed);
        });
      } else {
        const existingAlarm = await chrome.alarms.get(FOCUS_ALARM_NAME);
        if (!existingAlarm) {
          await startHeartbeatAlarm();
        }
        const existingEndAlarm = await chrome.alarms.get(SESSION_END_ALARM_NAME);
        if (!existingEndAlarm && active.endTime) {
          chrome.alarms.create(SESSION_END_ALARM_NAME, { when: active.endTime });
        }
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] Startup session check:', err);
  }
})();

/**
 * Starts the periodic heartbeat alarm for active focus session evaluation.
 * Fires every 10 minutes (or on interval).
 */
export async function startHeartbeatAlarm() {
  await chrome.alarms.clear(FOCUS_ALARM_NAME);
  chrome.alarms.create(FOCUS_ALARM_NAME, {
    delayInMinutes: EVALUATION_INTERVAL_MINUTES,
    periodInMinutes: EVALUATION_INTERVAL_MINUTES
  });
  console.log(`[NudgeThrough] ⏰ Heartbeat alarm registered: fires every ${EVALUATION_INTERVAL_MINUTES}m`);
}

/**
 * Clears the heartbeat alarm when a focus session concludes.
 */
export async function stopHeartbeatAlarm() {
  await chrome.alarms.clear(FOCUS_ALARM_NAME);
  await chrome.alarms.clear(SESSION_END_ALARM_NAME);
  await chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
  console.log('[NudgeThrough] ⏰ Focus session alarms cleared.');
}

/**
 * Evaluates the current focus session's recent browsing window.
 * Gathers intention, remaining time, and recent 10-minute timeline chunks into an AI payload.
 * 
 * @param {boolean} isManualTrigger - True if invoked via DevTools fast-test helper
 * @returns {Promise<Object | null>}
 */
export async function evaluateHeartbeat(isManualTrigger = false) {
  const session = await getActiveFocusSession();
  if (!session) {
    console.log('[NudgeThrough] ⏰ Heartbeat skipped: No active focus session.');
    await stopHeartbeatAlarm();
    return null;
  }

  const now = Date.now();
  if (now >= session.endTime) {
    console.log(`[NudgeThrough] 🏁 Focus session goal reached ("${session.intention}"). Ending session.`);
    await completeFocusSessionLifecycle('completed');
    return null;
  }

  await startupReady;

  // Inspect live active tab
  let activeTab = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeTab = tab;
  } catch (tabErr) {
    console.debug('[NudgeThrough] Active tab query error:', tabErr);
  }

  const activeDomain = activeTab && activeTab.url ? extractDomain(activeTab.url) : null;
  const activeTitle = activeTab && activeTab.title ? activeTab.title : '';

  // Flush in-flight time for current tab so latest seconds are accounted for
  const inFlight = flushCurrentSession();
  if (inFlight) {
    await recordDomainUsage(inFlight.domain, inFlight.durationSeconds, inFlight.start);
    await logTimelineChunk(inFlight);
  }

  const sessionElapsedMs = Math.max(0, now - session.startTime);
  // Keep evaluation window scoped to recent 3 minutes (never diluted by 20-200m of prior focus work)
  const lookbackMs = Math.max(1000, Math.min(sessionElapsedMs, 3 * 60 * 1000));
  let timelineChunks = await getRecentTimelineChunks(lookbackMs);

  // Live Alignment Check: Inspect the foreground active tab
  let isCurrentlyAligned = false;
  if (activeDomain && !activeDomain.startsWith('chrome://') && !activeDomain.startsWith('chrome-extension://')) {
    let currentCategory = 'Other';
    try {
      currentCategory = (await getSiteCategory(activeDomain)) || lookupCuratedCategory(activeDomain) || 'Other';
    } catch {
      currentCategory = lookupCuratedCategory(activeDomain) || 'Other';
    }

    let feedbackMemory = [];
    try {
      feedbackMemory = await getGoalFeedbackMemory();
    } catch {}

    const alignment = isContentAlignedWithGoal(
      activeTitle,
      activeDomain,
      currentCategory,
      session.intention,
      activeTab?.url || '',
      { feedbackMemory, sessionId: session.sessionId }
    );
    isCurrentlyAligned = alignment.aligned;

    if (!alignment.aligned) {
      setLastDistractingTabId(activeTab.id);
      const fallbackSecs = alignment.driftType === 'gentle'
        ? Math.max(30, Math.round(sessionElapsedMs / 1000))
        : Math.max(60, Math.round(sessionElapsedMs / 1000));
      const existingDistraction = timelineChunks.find(c => c.domain === activeDomain);
      if (!existingDistraction) {
        timelineChunks.push({
          domain: activeDomain,
          title: activeTitle || activeDomain,
          url: activeTab?.url || '',
          durationSeconds: fallbackSecs,
          category: currentCategory,
          timestamp: now
        });
      }
    } else {
      setLastWorkTabId(activeTab.id);
      setLastDistractingTabId(null);
      try {
        await chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
      } catch {}
    }
  }

  const remainingMinutes = Math.max(0, Math.round((session.endTime - now) / 60000));
  const elapsedMinutes = Math.round(sessionElapsedMs / 60000);
  const strikeStage = computeAdaptiveStrikeStage(
    session,
    activeDomain || '',
    isCurrentlyAligned ? 'gentle' : 'hard'
  );

  const payload = {
    sessionId: session.sessionId,
    intention: session.intention,
    targetDurationMinutes: session.targetDurationMinutes,
    elapsedMinutes,
    remainingMinutes,
    timelineWindowMinutes: EVALUATION_INTERVAL_MINUTES,
    timelineChunks,
    strikeStage,
    usedNudgeStyles: session.usedNudgeStyles || [],
    isManualTrigger,
    timestamp: now
  };

  console.log(
    `[NudgeThrough] 💓 Focus Heartbeat Evaluated (${isManualTrigger ? 'Manual' : 'Scheduled'})!\n` +
    `🎯 Goal: "${session.intention}" | ⏳ Remaining: ${remainingMinutes}m | 📦 Chunks in Window: ${timelineChunks.length}`
  );
  if (timelineChunks.length > 0) {
    console.table(timelineChunks);
  } else {
    console.log('[NudgeThrough] (No external websites visited in this window)');
  }

  // Evaluate with Hybrid AI Engine (Milestone 19)
  const aiConfig = await getAIConfig();
  const aiDecision = await evaluateTimelineSession(payload, aiConfig);

  console.log(
    `[NudgeThrough] 🤖 AI Coach Decision [${aiDecision.engine_used}]:\n` +
    `   • Status: ${aiDecision.status.toUpperCase()} (Score: ${aiDecision.alignment_score}%)\n` +
    `   • Nudge Warranted: ${aiDecision.nudge_warranted ? 'YES 🔔' : 'NO 🟢'}\n` +
    `   • Reasoning: ${aiDecision.reasoning}\n` +
    `   • Message: "${aiDecision.nudge_message}"`
  );

  // Active Alignment Guard (Milestone 30):
  // If the user's foreground tab is ALREADY on-task right now, suppress stale nudges!
  if (isCurrentlyAligned && !isManualTrigger) {
    console.log(`[NudgeThrough] 🛡️ Active Alignment Guard: User is currently on-task ("${activeTitle || activeDomain}"). Suppressing stale nudge.`);
    try {
      await chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
    } catch {}
    return {
      ...payload,
      aiDecision: {
        ...aiDecision,
        status: 'focused',
        nudge_warranted: false,
        reasoning: `User is currently on-task with "${activeTitle || activeDomain}". Stale nudge suppressed.`
      }
    };
  }

  // Deliver native Chrome Desktop Nudge if warranted (Milestone 20)
  if (aiDecision.nudge_warranted) {
    await deliverFocusNudge(aiDecision, isManualTrigger);
  }

  return {
    ...payload,
    aiDecision
  };
}

/**
 * Delivers a rich, actionable focus nudge based on user's chosen delivery preference (Milestone 32).
 * Supports In-Page Floating Banner (default), Desktop OS Notification, or Both.
 * 
 * @param {Object} aiDecision - Output from evaluateTimelineSession
 * @param {boolean} isManualTrigger - True if invoked via console test (bypasses cooldown)
 * @returns {Promise<boolean>}
 */
export async function deliverFocusNudge(aiDecision, isManualTrigger = false) {
  if (!aiDecision || !aiDecision.nudge_warranted) {
    return false;
  }

  const now = Date.now();
  if (!isManualTrigger && (now - lastNudgeTime) < NUDGE_COOLDOWN_MS) {
    console.log('[NudgeThrough] ⏳ Nudge suppressed by 1-minute cooldown.');
    return false;
  }

  lastNudgeTime = now;
  let deliveryMode = 'in_page';
  try {
    deliveryMode = await getNudgeDeliveryMode();
  } catch {}

  const session = await getActiveFocusSession();
  const severity = aiDecision.severity || (aiDecision.status === 'drifting' ? 'gentle' : 'hard');

  let activeTab = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeTab = tab || null;
  } catch {}
  const distractingTabId = getLastDistractingTabId();
  if ((!activeTab || !activeTab.url || activeTab.url.startsWith('chrome://')) && distractingTabId) {
    try {
      const fallbackTab = await chrome.tabs.get(distractingTabId);
      if (fallbackTab && fallbackTab.active) {
        activeTab = fallbackTab;
      }
    } catch {}
  }

  const targetDomain = aiDecision.flagged_domain || (activeTab && activeTab.url ? extractDomain(activeTab.url) : '') || '';
  const targetTitle = aiDecision.flagged_title || (activeTab ? activeTab.title : '') || '';
  const escalationLevel = computeNudgeEscalationLevel(session, targetDomain, severity);
  const strikeStage = computeAdaptiveStrikeStage(session, targetDomain, severity);
  const remainingMinutes = session ? Math.max(0, Math.round((session.endTime - now) / 60000)) : 0;
  const domLower = (targetDomain || '').toLowerCase();

  const deck = selectAntiHabituationNudge({
    stage: strikeStage,
    usedStyles: session?.usedNudgeStyles || [],
    goal: session?.intention || '',
    cleanTitle: targetTitle,
    domain: targetDomain,
    category: aiDecision.flagged_category || '',
    severity,
    remainingMinutes,
    timeLostSeconds: aiDecision.flagged_seconds || 0,
    domainStrikes: (session?.domainNudgeCounts && domLower) ? (session.domainNudgeCounts[domLower] || 0) : 0,
    totalClosures: session?.closedDistractionCount || 0,
    baseMessage: aiDecision.nudge_message || ''
  });

  const nudgeMessage = deck.message || aiDecision.nudge_message || 'Ready to refocus on your goal?';

  let inPageDelivered = false;

  // 1. In-Page Floating Focus Banner / Reality Mirror / Escalated Focus Shield (Milestones 32, 36, 39)
  if (deliveryMode === 'in_page' || deliveryMode === 'both') {
    try {
      const distractingTabId = getLastDistractingTabId();
      // Security & accuracy: Only inject into the tab if it matches the distracting tab
      const isTargetTab = activeTab && (activeTab.id === distractingTabId || !distractingTabId);
      if (isTargetTab && activeTab.id && activeTab.url && !activeTab.url.startsWith('chrome://') && !activeTab.url.startsWith('chrome-extension://')) {
        await chrome.scripting.executeScript({
          target: { tabId: activeTab.id },
          func: (nudgeDeck, nudgeSeverity, level, flaggedDomain, flaggedTitle) => {
            const existing = document.getElementById('nudgethrough-floating-nudge');
            if (existing) existing.remove();

            const stage = Number(nudgeDeck?.stage || 0);
            const visualMode = nudgeDeck?.visualMode || (level >= 2 ? 'shield' : 'top_bar');
            const frictionMode = nudgeDeck?.frictionMode || (level >= 3 ? 'wait_10s' : 'none');
            const isGentle = nudgeSeverity === 'gentle' && stage === 0;
            const isShield = visualMode === 'shield';
            const isMirrorCard = visualMode === 'mirror_card';
            const isHighStage = stage >= 11;
            const isCrimsonTier = stage >= 16;

            const borderColor = isGentle
              ? 'rgba(245, 158, 11, 0.45)'
              : isCrimsonTier
                ? 'rgba(220, 38, 38, 0.92)'
                : isHighStage
                  ? 'rgba(239, 68, 68, 0.85)'
                  : isShield
                    ? 'rgba(239, 68, 68, 0.7)'
                    : isMirrorCard
                      ? 'rgba(245, 158, 11, 0.65)'
                      : 'rgba(239, 68, 68, 0.45)';
            const glowColor = isGentle
              ? 'rgba(245, 158, 11, 0.22)'
              : isCrimsonTier
                ? 'rgba(220, 38, 38, 0.55)'
                : isShield
                  ? 'rgba(239, 68, 68, 0.4)'
                  : isMirrorCard
                    ? 'rgba(245, 158, 11, 0.28)'
                    : 'rgba(239, 68, 68, 0.25)';
            const badgeBg = isGentle
              ? 'rgba(245, 158, 11, 0.14)'
              : isMirrorCard
                ? 'rgba(245, 158, 11, 0.16)'
                : isCrimsonTier
                  ? 'rgba(220, 38, 38, 0.26)'
                  : 'rgba(239, 68, 68, 0.18)';
            const badgeBorder = isGentle || isMirrorCard
              ? 'rgba(245, 158, 11, 0.4)'
              : 'rgba(239, 68, 68, 0.48)';
            const badgeColor = isGentle || isMirrorCard ? '#fbbf24' : '#fca5a5';
            const dotColor = isGentle || isMirrorCard ? '#f59e0b' : (isCrimsonTier ? '#dc2626' : '#ef4444');

            const actionLabel = isGentle ? 'Refocus & Close Tab' : 'Back to Work & Close Tab';
            const cardBg = isCrimsonTier ? '#160b0e' : '#0d1117';
            const backdropBg = isCrimsonTier
              ? 'rgba(22, 6, 10, 0.92)'
              : isHighStage
                ? 'rgba(12, 8, 12, 0.86)'
                : 'rgba(7, 10, 15, 0.76)';
            const backdropBlur = isCrimsonTier ? '18px' : (isHighStage ? '14px' : '10px');

            const toast = document.createElement('div');
            toast.id = 'nudgethrough-floating-nudge';

            if (isShield) {
              // Stages 6-20: Centered Blurred Focus Shield Overlay
              toast.innerHTML = `
                <div style="
                  position: fixed;
                  inset: 0;
                  z-index: 2147483647;
                  background: ${backdropBg};
                  backdrop-filter: blur(${backdropBlur});
                  display: flex;
                  align-items: center;
                  justify-content: center;
                  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                  animation: nudgeFadeIn 0.22s ease;
                ">
                  <style>
                    @keyframes nudgeFadeIn {
                      from { opacity: 0; transform: scale(0.97); }
                      to { opacity: 1; transform: scale(1); }
                    }
                    @keyframes pulseDot {
                      0%, 100% { opacity: 1; transform: scale(1); }
                      50% { opacity: 0.45; transform: scale(0.85); }
                    }
                  </style>
                  <div style="
                    width: 92%;
                    max-width: 500px;
                    background: ${cardBg};
                    border: 1.5px solid ${borderColor};
                    border-radius: 18px;
                    box-shadow: 0 24px 72px rgba(0,0,0,0.92), 0 0 44px ${glowColor};
                    padding: 26px 28px;
                    color: #f0f6fc;
                    display: flex;
                    flex-direction: column;
                    gap: 14px;
                  ">
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px;">
                      <span style="
                        background: ${badgeBg};
                        border: 1px solid ${badgeBorder};
                        color: ${badgeColor};
                        font-size: 11px;
                        font-weight: 800;
                        text-transform: uppercase;
                        letter-spacing: 0.7px;
                        padding: 4px 10px;
                        border-radius: 9999px;
                        display: inline-flex;
                        align-items: center;
                        gap: 6px;
                      ">
                        <span style="width: 7px; height: 7px; border-radius: 50%; background: ${dotColor}; box-shadow: 0 0 10px ${dotColor}; animation: pulseDot 1.4s infinite;"></span>
                        <span id="nudgethrough-toast-badge-text"></span>
                      </span>
                      <span style="font-size: 11px; color: #8b949e; font-weight: 600;">NudgeThrough</span>
                    </div>

                    <div id="nudgethrough-toast-mirror" style="
                      display: none;
                      font-size: 11px;
                      font-weight: 600;
                      color: #fbbf24;
                      background: rgba(245, 158, 11, 0.1);
                      border: 1px solid rgba(245, 158, 11, 0.25);
                      border-radius: 8px;
                      padding: 6px 10px;
                    "></div>

                    <div id="nudgethrough-toast-headline" style="
                      display: none;
                      font-size: 18px;
                      font-weight: 800;
                      color: #ffffff;
                      line-height: 1.3;
                      letter-spacing: -0.2px;
                    "></div>

                    <div id="nudgethrough-toast-message" style="font-size: 15px; font-weight: 500; color: #e2e8f0; line-height: 1.5;"></div>

                    <div id="nudgethrough-toast-quote" style="
                      display: none;
                      font-size: 12px;
                      font-style: italic;
                      color: #cbd5e1;
                      border-left: 2.5px solid #6366f1;
                      padding: 6px 12px;
                      background: rgba(99, 102, 241, 0.08);
                      border-radius: 0 8px 8px 0;
                    "></div>

                    <div id="nudgethrough-typing-gate" style="
                      display: none;
                      flex-direction: column;
                      gap: 8px;
                      background: rgba(0, 0, 0, 0.35);
                      border: 1px solid rgba(239, 68, 68, 0.38);
                      border-radius: 10px;
                      padding: 12px;
                    ">
                      <label id="nudgethrough-typing-label" for="nudgethrough-typing-input" style="font-size: 12px; color: #fca5a5; font-weight: 600;"></label>
                      <input id="nudgethrough-typing-input" type="text" autocomplete="off" spellcheck="false" placeholder="back to work" style="
                        width: 100%;
                        box-sizing: border-box;
                        background: rgba(15, 23, 42, 0.9);
                        border: 1px solid rgba(255, 255, 255, 0.2);
                        border-radius: 8px;
                        color: #ffffff;
                        font-size: 13px;
                        font-weight: 600;
                        padding: 9px 12px;
                        outline: none;
                      " />
                    </div>

                    <button id="nudgethrough-toast-refocus" style="
                      width: 100%;
                      background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                      border: none;
                      border-radius: 10px;
                      color: #ffffff;
                      font-size: 13px;
                      font-weight: 700;
                      padding: 12px 18px;
                      cursor: pointer;
                      box-shadow: 0 4px 16px rgba(99,102,241,0.5);
                    ">${actionLabel}</button>

                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px;">
                      <button id="nudgethrough-toast-ontask" style="
                        flex: 1;
                        background: rgba(16, 185, 129, 0.12);
                        border: 1px solid rgba(16, 185, 129, 0.32);
                        border-radius: 8px;
                        color: #34d399;
                        font-size: 12px;
                        font-weight: 600;
                        padding: 8px 10px;
                        cursor: pointer;
                      ">On-Task</button>
                      <button id="nudgethrough-toast-break" style="
                        flex: 1;
                        background: rgba(255, 255, 255, 0.06);
                        border: 1px solid rgba(255, 255, 255, 0.14);
                        border-radius: 8px;
                        color: #c9d1d9;
                        font-size: 12px;
                        font-weight: 500;
                        padding: 8px 10px;
                        cursor: pointer;
                      ">Take 5m Break</button>
                      <button id="nudgethrough-toast-dismiss" style="
                        flex: 1;
                        background: rgba(255, 255, 255, 0.04);
                        border: 1px solid rgba(255, 255, 255, 0.1);
                        border-radius: 8px;
                        color: #8b949e;
                        font-size: 12px;
                        font-weight: 500;
                        padding: 8px 10px;
                        cursor: pointer;
                      ">Dismiss</button>
                    </div>
                  </div>
                </div>
              `;
            } else if (isMirrorCard) {
              // Stages 3-5: Reality Mirror & Curated Principle Floating Card
              toast.innerHTML = `
                <div style="
                  position: fixed;
                  top: 24px;
                  left: 50%;
                  transform: translateX(-50%);
                  z-index: 2147483647;
                  width: 92%;
                  max-width: 560px;
                  background: rgba(13, 17, 23, 0.98);
                  backdrop-filter: blur(16px);
                  border: 1.5px solid ${borderColor};
                  border-radius: 16px;
                  box-shadow: 0 20px 56px rgba(0,0,0,0.88), 0 0 28px ${glowColor};
                  padding: 18px 22px;
                  display: flex;
                  flex-direction: column;
                  gap: 12px;
                  color: #f0f6fc;
                  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                  animation: nudgeSlideDown 0.3s cubic-bezier(0.16, 1, 0.3, 1);
                ">
                  <style>
                    @keyframes nudgeSlideDown {
                      from { transform: translate(-50%, -24px); opacity: 0; }
                      to { transform: translate(-50%, 0); opacity: 1; }
                    }
                    @keyframes pulseDot {
                      0%, 100% { opacity: 1; transform: scale(1); }
                      50% { opacity: 0.5; transform: scale(0.85); }
                    }
                  </style>
                  <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px;">
                    <span style="
                      background: ${badgeBg};
                      border: 1px solid ${badgeBorder};
                      color: ${badgeColor};
                      font-size: 10px;
                      font-weight: 800;
                      text-transform: uppercase;
                      letter-spacing: 0.65px;
                      padding: 3px 9px;
                      border-radius: 9999px;
                      display: inline-flex;
                      align-items: center;
                      gap: 5px;
                    ">
                      <span style="width: 6px; height: 6px; border-radius: 50%; background: ${dotColor}; box-shadow: 0 0 8px ${dotColor}; animation: pulseDot 1.8s infinite;"></span>
                      <span id="nudgethrough-toast-badge-text"></span>
                    </span>
                    <span id="nudgethrough-toast-mirror" style="display: none; font-size: 11px; color: #fbbf24; font-weight: 600;"></span>
                  </div>

                  <div id="nudgethrough-toast-headline" style="display: none; font-size: 15px; font-weight: 700; color: #ffffff; line-height: 1.35;"></div>
                  <div id="nudgethrough-toast-message" style="font-size: 13px; font-weight: 500; color: #e2e8f0; line-height: 1.45;"></div>
                  <div id="nudgethrough-toast-quote" style="
                    display: none;
                    font-size: 12px;
                    font-style: italic;
                    color: #cbd5e1;
                    border-left: 2.5px solid #f59e0b;
                    padding: 5px 10px;
                    background: rgba(245, 158, 11, 0.08);
                    border-radius: 0 6px 6px 0;
                  "></div>

                  <div style="display: flex; align-items: center; gap: 8px; padding-top: 2px;">
                    <button id="nudgethrough-toast-refocus" style="
                      flex: 1.5;
                      background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                      border: none;
                      border-radius: 8px;
                      color: #ffffff;
                      font-size: 12px;
                      font-weight: 700;
                      padding: 9px 14px;
                      cursor: pointer;
                      white-space: nowrap;
                      box-shadow: 0 2px 12px rgba(99,102,241,0.45);
                    ">${actionLabel}</button>
                    <button id="nudgethrough-toast-ontask" style="
                      background: rgba(16, 185, 129, 0.14);
                      border: 1px solid rgba(16, 185, 129, 0.35);
                      border-radius: 8px;
                      color: #34d399;
                      font-size: 12px;
                      font-weight: 600;
                      padding: 9px 12px;
                      cursor: pointer;
                      white-space: nowrap;
                    ">On-Task</button>
                    <button id="nudgethrough-toast-break" style="
                      background: rgba(255, 255, 255, 0.08);
                      border: 1px solid rgba(255, 255, 255, 0.14);
                      border-radius: 8px;
                      color: #c9d1d9;
                      font-size: 12px;
                      font-weight: 500;
                      padding: 9px 12px;
                      cursor: pointer;
                      white-space: nowrap;
                    ">Take 5m Break</button>
                    <button id="nudgethrough-toast-dismiss" style="
                      background: none;
                      border: none;
                      color: #8b949e;
                      font-size: 18px;
                      cursor: pointer;
                      padding: 0 6px;
                      line-height: 1;
                    ">&times;</button>
                  </div>
                </div>
              `;
            } else {
              // Stage 0 & 1-2: Sleek Top Floating Bar
              toast.innerHTML = `
                <div style="
                  position: fixed;
                  top: 24px;
                  left: 50%;
                  transform: translateX(-50%);
                  z-index: 2147483647;
                  background: rgba(13, 17, 23, 0.96);
                  backdrop-filter: blur(16px);
                  border: 1px solid ${borderColor};
                  border-radius: 14px;
                  box-shadow: 0 16px 48px rgba(0,0,0,0.85), 0 0 24px ${glowColor};
                  padding: 14px 20px;
                  display: flex;
                  align-items: center;
                  gap: 16px;
                  color: #f0f6fc;
                  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                  font-size: 13px;
                  max-width: 780px;
                  animation: nudgeSlideDown 0.3s cubic-bezier(0.16, 1, 0.3, 1);
                ">
                  <style>
                    @keyframes nudgeSlideDown {
                      from { transform: translate(-50%, -24px); opacity: 0; }
                      to { transform: translate(-50%, 0); opacity: 1; }
                    }
                    @keyframes pulseDot {
                      0%, 100% { opacity: 1; transform: scale(1); }
                      50% { opacity: 0.5; transform: scale(0.85); }
                    }
                  </style>
                  <div style="display: flex; flex-direction: column; gap: 4px; min-width: 280px;">
                    <div style="display: flex; align-items: center; gap: 8px;">
                      <span style="
                        background: ${badgeBg};
                        border: 1px solid ${badgeBorder};
                        color: ${badgeColor};
                        font-size: 10px;
                        font-weight: 700;
                        text-transform: uppercase;
                        letter-spacing: 0.6px;
                        padding: 2px 8px;
                        border-radius: 9999px;
                        display: inline-flex;
                        align-items: center;
                        gap: 5px;
                      ">
                        <span style="width: 6px; height: 6px; border-radius: 50%; background: ${dotColor}; box-shadow: 0 0 8px ${dotColor}; animation: pulseDot 2s infinite;"></span>
                        <span id="nudgethrough-toast-badge-text"></span>
                      </span>
                      <span style="font-size: 11px; color: #8b949e; font-weight: 500;">NudgeThrough</span>
                    </div>
                    <div id="nudgethrough-toast-message" style="font-size: 13px; font-weight: 600; color: #f0f6fc; line-height: 1.4;"></div>
                  </div>

                  <div style="display: flex; align-items: center; gap: 8px; margin-left: auto;">
                    <button id="nudgethrough-toast-refocus" style="
                      background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                      border: none;
                      border-radius: 8px;
                      color: #ffffff;
                      font-size: 12px;
                      font-weight: 600;
                      padding: 8px 14px;
                      cursor: pointer;
                      white-space: nowrap;
                      box-shadow: 0 2px 10px rgba(99,102,241,0.45);
                    ">${actionLabel}</button>
                    <button id="nudgethrough-toast-ontask" style="
                      background: rgba(16, 185, 129, 0.14);
                      border: 1px solid rgba(16, 185, 129, 0.35);
                      border-radius: 8px;
                      color: #34d399;
                      font-size: 12px;
                      font-weight: 600;
                      padding: 8px 12px;
                      cursor: pointer;
                      white-space: nowrap;
                    " title="Teach NudgeThrough this site supports your current goal">On-Task</button>
                    <button id="nudgethrough-toast-break" style="
                      background: rgba(255, 255, 255, 0.08);
                      border: 1px solid rgba(255, 255, 255, 0.14);
                      border-radius: 8px;
                      color: #c9d1d9;
                      font-size: 12px;
                      font-weight: 500;
                      padding: 8px 12px;
                      cursor: pointer;
                      white-space: nowrap;
                    ">Take 5m Break</button>
                    <button id="nudgethrough-toast-dismiss" style="
                      background: none;
                      border: none;
                      color: #8b949e;
                      font-size: 18px;
                      cursor: pointer;
                      padding: 0 6px;
                      line-height: 1;
                    ">&times;</button>
                  </div>
                </div>
              `;
            }

            // Securely populate all dynamic copy via textContent to prevent XSS (GitHub Issue #3)
            const badgeTextEl = toast.querySelector('#nudgethrough-toast-badge-text');
            if (badgeTextEl) {
              badgeTextEl.textContent = nudgeDeck?.badgeLabel || (isGentle ? 'Gentle Check-In' : 'Focus Drift Detected');
            }
            const msgEl = toast.querySelector('#nudgethrough-toast-message');
            if (msgEl) {
              msgEl.textContent = nudgeDeck?.message || '';
            }
            const headlineEl = toast.querySelector('#nudgethrough-toast-headline');
            if (headlineEl && nudgeDeck?.headline) {
              headlineEl.textContent = nudgeDeck.headline;
              headlineEl.style.display = 'block';
            }
            const mirrorEl = toast.querySelector('#nudgethrough-toast-mirror');
            if (mirrorEl && nudgeDeck?.mirrorStat) {
              mirrorEl.textContent = nudgeDeck.mirrorStat;
              mirrorEl.style.display = 'block';
            }
            const quoteEl = toast.querySelector('#nudgethrough-toast-quote');
            if (quoteEl && nudgeDeck?.quoteText) {
              quoteEl.textContent = nudgeDeck.quoteText;
              quoteEl.style.display = 'block';
            }

            document.body.appendChild(toast);

            document.getElementById('nudgethrough-toast-refocus')?.addEventListener('click', () => {
              chrome.runtime.sendMessage({ type: 'NUDGE_ACTION_BACK_TO_WORK' });
              toast.remove();
            });
            document.getElementById('nudgethrough-toast-ontask')?.addEventListener('click', () => {
              chrome.runtime.sendMessage({
                type: 'NUDGE_ACTION_MARK_ON_TASK',
                domain: flaggedDomain,
                title: flaggedTitle
              });
              toast.remove();
            });

            const breakBtn = document.getElementById('nudgethrough-toast-break');
            const dismissBtn = document.getElementById('nudgethrough-toast-dismiss');

            breakBtn?.addEventListener('click', () => {
              if (breakBtn.disabled) return;
              chrome.runtime.sendMessage({ type: 'NUDGE_ACTION_TAKE_BREAK' });
              toast.remove();
            });
            dismissBtn?.addEventListener('click', () => {
              if (dismissBtn.disabled) return;
              toast.remove();
            });

            const setButtonsLocked = (locked, lockDismissText, lockBreakText, origBreakText) => {
              [breakBtn, dismissBtn].forEach(btn => {
                if (!btn) return;
                btn.disabled = locked;
                btn.style.opacity = locked ? '0.45' : '1';
                btn.style.cursor = locked ? 'not-allowed' : 'pointer';
              });
              if (dismissBtn) dismissBtn.textContent = locked ? lockDismissText : 'Dismiss';
              if (breakBtn) breakBtn.textContent = locked ? lockBreakText : origBreakText;
            };

            if ((frictionMode === 'confirm_check' || frictionMode === 'wait_10s') && dismissBtn && breakBtn) {
              let secsLeft = frictionMode === 'wait_10s' ? 10 : 4;
              const origBreak = breakBtn.textContent;
              setButtonsLocked(true, `Dismiss (${secsLeft}s)`, `Break (${secsLeft}s)`, origBreak);
              const timer = setInterval(() => {
                secsLeft -= 1;
                if (secsLeft <= 0) {
                  clearInterval(timer);
                  setButtonsLocked(false, 'Dismiss', origBreak, origBreak);
                } else {
                  setButtonsLocked(true, `Dismiss (${secsLeft}s)`, `Break (${secsLeft}s)`, origBreak);
                }
              }, 1000);
            } else if (frictionMode === 'typing_gate' && dismissBtn && breakBtn) {
              const gateBox = document.getElementById('nudgethrough-typing-gate');
              const gateLabel = document.getElementById('nudgethrough-typing-label');
              const gateInput = document.getElementById('nudgethrough-typing-input');
              const requiredPhrase = String(nudgeDeck?.typingPhrase || 'back to work').trim().toLowerCase();
              const origBreak = breakBtn.textContent;

              if (gateBox && gateLabel && gateInput) {
                gateBox.style.display = 'flex';
                gateLabel.textContent = `Type "${requiredPhrase}" to unlock Dismiss / Break (or close tab above):`;
                setButtonsLocked(true, 'Locked', 'Locked', origBreak);

                gateInput.addEventListener('input', () => {
                  const typed = String(gateInput.value || '').trim().toLowerCase();
                  const unlocked = typed === requiredPhrase;
                  setButtonsLocked(!unlocked, 'Locked', 'Locked', origBreak);
                  gateInput.style.borderColor = unlocked
                    ? 'rgba(16, 185, 129, 0.7)'
                    : 'rgba(255, 255, 255, 0.2)';
                });
              }
            }

            // Auto-dismiss only for sleek top bars (Stages 0-2); Reality Mirror cards and Shields await action
            if (visualMode === 'top_bar') {
              setTimeout(() => {
                if (document.getElementById('nudgethrough-floating-nudge')) {
                  toast.remove();
                }
              }, 40000);
            }
          },
          args: [deck, severity, escalationLevel, targetDomain, targetTitle]
        });
        inPageDelivered = true;
        console.log(`[NudgeThrough] 🎯 In-Page Focus Alert (Stage ${deck.stage}/20 • ${deck.styleId}) delivered onto Tab ID: ${activeTab.id}`);
      }
    } catch (injectErr) {
      console.warn('[NudgeThrough] In-tab nudge injection failed, falling back to desktop alert:', injectErr.message);
    }
  }

  // Record strike and anti-habituation style immediately once delivered (in-page or desktop)
  await recordFocusNudgeEvent({ domain: targetDomain, action: 'nudge', style: deck.styleId });

  // 2. Deliver Desktop Notification if mode is 'desktop', 'both', or as fallback if in-page injection failed
  const needsDesktop = deliveryMode === 'desktop' || deliveryMode === 'both' || !inPageDelivered;
  if (!needsDesktop) {
    return inPageDelivered;
  }

  const notifTitle = deck.stage >= 16
    ? `Stage ${deck.stage}/20 Guard • NudgeThrough`
    : deck.stage >= 6
      ? `Stage ${deck.stage}/20 Shield • NudgeThrough`
      : 'NudgeThrough • Focus Coach';

  const notifId = `${NOTIF_ID_PREFIX}${now}`;
  const options = {
    type: 'basic',
    iconUrl: ICON_128_URL,
    title: notifTitle,
    message: nudgeMessage,
    priority: 2,
    requireInteraction: true,
    buttons: [
      { title: 'Back to Work & Close Tab' },
      { title: 'Take 5m Break' }
    ]
  };

  return new Promise((resolve) => {
    chrome.notifications.create(notifId, options, (createdId) => {
      if (chrome.runtime.lastError) {
        console.warn('[NudgeThrough] Notification 128px icon failed, retrying with 48px:', chrome.runtime.lastError.message);
        chrome.notifications.create(notifId, { ...options, iconUrl: ICON_48_URL }, (retryId) => {
          if (chrome.runtime.lastError) {
            console.error('[NudgeThrough] Notification retry failed:', chrome.runtime.lastError.message);
            resolve(false);
          } else {
            console.log(`[NudgeThrough] 🔔 Focus Nudge Delivered to Desktop (fallback)! (ID: ${retryId})`);
            resolve(true);
          }
        });
      } else {
        console.log(`[NudgeThrough] 🔔 Focus Nudge Delivered to Desktop! (ID: ${createdId})`);
        resolve(true);
      }
    });
  });
}

/**
 * Shared helper to show a lightweight desktop Chrome notification with 48px icon fallback.
 */
function createDesktopNotification(notifId, options) {
  return new Promise((resolve) => {
    chrome.notifications.create(notifId, options, (createdId) => {
      if (chrome.runtime.lastError) {
        chrome.notifications.create(notifId, { ...options, iconUrl: ICON_48_URL }, (retryId) => {
          resolve(chrome.runtime.lastError ? false : Boolean(retryId));
        });
      } else {
        resolve(Boolean(createdId));
      }
    });
  });
}

/**
 * Delivers an immediate on-page confirmation pill when a focus session starts (Milestone 37).
 * Falls back cleanly to a desktop notification when on protected chrome:// pages or desktop-only mode.
 */
export async function deliverSessionStartBanner(session) {
  if (!session) return false;

  let deliveryMode = 'in_page';
  try {
    deliveryMode = await getNudgeDeliveryMode();
  } catch {}

  let inPageShown = false;
  if (deliveryMode === 'in_page' || deliveryMode === 'both') {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab && activeTab.id && activeTab.url && !activeTab.url.startsWith('chrome://') && !activeTab.url.startsWith('chrome-extension://')) {
        await chrome.scripting.executeScript({
          target: { tabId: activeTab.id },
          func: (goalText, mins) => {
            const existing = document.getElementById('nudgethrough-lifecycle-banner');
            if (existing) existing.remove();

            const el = document.createElement('div');
            el.id = 'nudgethrough-lifecycle-banner';
            el.innerHTML = `
              <div style="
                position: fixed;
                top: 20px;
                right: 24px;
                z-index: 2147483647;
                background: rgba(13, 17, 23, 0.96);
                backdrop-filter: blur(14px);
                border: 1px solid rgba(99, 102, 241, 0.5);
                border-radius: 12px;
                box-shadow: 0 12px 36px rgba(0,0,0,0.8), 0 0 18px rgba(99, 102, 241, 0.25);
                padding: 12px 16px;
                display: flex;
                align-items: center;
                gap: 12px;
                color: #f0f6fc;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                max-width: 360px;
                animation: nudgeStartSlide 0.25s cubic-bezier(0.16, 1, 0.3, 1);
              ">
                <style>
                  @keyframes nudgeStartSlide {
                    from { transform: translateY(-16px); opacity: 0; }
                    to { transform: translateY(0); opacity: 1; }
                  }
                </style>
                <span style="width: 8px; height: 8px; border-radius: 50%; background: #34d399; box-shadow: 0 0 8px #34d399; flex-shrink: 0;"></span>
                <div style="display: flex; flex-direction: column; gap: 2px; min-width: 0;">
                  <div id="nudgethrough-start-title" style="font-size: 11px; font-weight: 700; color: #a5b4fc; text-transform: uppercase; letter-spacing: 0.5px;"></div>
                  <div id="nudgethrough-start-goal" style="font-size: 13px; font-weight: 600; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"></div>
                </div>
              </div>
            `;

            el.querySelector('#nudgethrough-start-title').textContent = `Focus Active • ${mins}m`;
            el.querySelector('#nudgethrough-start-goal').textContent = goalText || 'Stay locked in!';
            document.body.appendChild(el);

            setTimeout(() => {
              const target = document.getElementById('nudgethrough-lifecycle-banner');
              if (target) {
                target.style.transition = 'opacity 0.3s ease';
                target.style.opacity = '0';
                setTimeout(() => target.remove(), 320);
              }
            }, 3500);
          },
          args: [session.intention || 'Focused Work', session.targetDurationMinutes || 25]
        });
        inPageShown = true;
      }
    } catch (err) {
      console.debug('[NudgeThrough] Start banner injection notice:', err.message);
    }
  }

  if (deliveryMode === 'desktop' || deliveryMode === 'both' || !inPageShown) {
    await createDesktopNotification(`nudgethrough_start_${Date.now()}`, {
      type: 'basic',
      iconUrl: ICON_128_URL,
      title: `Focus Active (${session.targetDurationMinutes || 25}m) • NudgeThrough`,
      message: `Locked in on: "${session.intention}". Stay focused!`,
      priority: 1
    });
  }

  return true;
}

/**
 * Delivers an unmissable Session Complete Debrief Card directly on the user's active tab
 * with Flow Score, breakdown metrics, coach note, Repeat Session, and Dismiss (Milestone 37).
 */
export async function deliverSessionEndDebrief(debrief) {
  if (!debrief) return false;
  lastCompletedSessionForRepeat = {
    intention: debrief.intention,
    durationMinutes: debrief.targetDurationMinutes || debrief.actualDurationMinutes || 25
  };

  let deliveryMode = 'in_page';
  try {
    deliveryMode = await getNudgeDeliveryMode();
  } catch {}

  let inPageShown = false;
  if (deliveryMode === 'in_page' || deliveryMode === 'both') {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab && activeTab.id && activeTab.url && !activeTab.url.startsWith('chrome://') && !activeTab.url.startsWith('chrome-extension://')) {
        await chrome.scripting.executeScript({
          target: { tabId: activeTab.id },
          func: (summary) => {
            document.getElementById('nudgethrough-floating-nudge')?.remove();
            document.getElementById('nudgethrough-lifecycle-banner')?.remove();
            document.getElementById('nudgethrough-debrief-overlay')?.remove();

            const card = document.createElement('div');
            card.id = 'nudgethrough-debrief-overlay';
            card.innerHTML = `
              <div style="
                position: fixed;
                top: 24px;
                right: 24px;
                z-index: 2147483647;
                width: 390px;
                max-width: 92vw;
                background: rgba(13, 17, 23, 0.98);
                backdrop-filter: blur(16px);
                border: 1.5px solid rgba(16, 185, 129, 0.5);
                border-radius: 16px;
                box-shadow: 0 20px 60px rgba(0,0,0,0.88), 0 0 32px rgba(16, 185, 129, 0.22);
                padding: 20px 22px;
                color: #f0f6fc;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                display: flex;
                flex-direction: column;
                gap: 14px;
                animation: debriefSlide 0.28s cubic-bezier(0.16, 1, 0.3, 1);
              ">
                <style>
                  @keyframes debriefSlide {
                    from { transform: translateY(-20px); opacity: 0; }
                    to { transform: translateY(0); opacity: 1; }
                  }
                </style>
                <div style="display: flex; align-items: center; justify-content: space-between;">
                  <span style="
                    background: rgba(16, 185, 129, 0.14);
                    border: 1px solid rgba(16, 185, 129, 0.35);
                    color: #34d399;
                    font-size: 10px;
                    font-weight: 800;
                    text-transform: uppercase;
                    letter-spacing: 0.7px;
                    padding: 3px 9px;
                    border-radius: 9999px;
                  ">Session Complete</span>
                  <span id="nudgethrough-debrief-score-pill" style="
                    background: rgba(99, 102, 241, 0.18);
                    border: 1px solid rgba(99, 102, 241, 0.4);
                    color: #a5b4fc;
                    font-size: 11px;
                    font-weight: 700;
                    padding: 3px 10px;
                    border-radius: 9999px;
                  "></span>
                </div>

                <div>
                  <div id="nudgethrough-debrief-goal-el" style="font-size: 15px; font-weight: 700; color: #f8fafc; line-height: 1.35;"></div>
                  <div id="nudgethrough-debrief-feedback-el" style="font-size: 12px; color: #94a3b8; margin-top: 5px; line-height: 1.45;"></div>
                </div>

                <div style="
                  display: grid;
                  grid-template-columns: repeat(4, 1fr);
                  gap: 6px;
                  background: rgba(255, 255, 255, 0.04);
                  border: 1px solid rgba(255, 255, 255, 0.08);
                  border-radius: 10px;
                  padding: 10px 8px;
                  text-align: center;
                ">
                  <div>
                    <div id="nudgethrough-stat-duration" style="font-size: 14px; font-weight: 700; color: #f0f6fc;"></div>
                    <div style="font-size: 10px; color: #8b949e; margin-top: 2px;">Duration</div>
                  </div>
                  <div>
                    <div id="nudgethrough-stat-focused" style="font-size: 14px; font-weight: 700; color: #34d399;"></div>
                    <div style="font-size: 10px; color: #8b949e; margin-top: 2px;">Focused</div>
                  </div>
                  <div>
                    <div id="nudgethrough-stat-distracted" style="font-size: 14px; font-weight: 700; color: #f87171;"></div>
                    <div style="font-size: 10px; color: #8b949e; margin-top: 2px;">Detours</div>
                  </div>
                  <div>
                    <div id="nudgethrough-stat-resisted" style="font-size: 14px; font-weight: 700; color: #2dd4bf;"></div>
                    <div style="font-size: 10px; color: #8b949e; margin-top: 2px;">Resisted</div>
                  </div>
                </div>

                <div style="display: flex; align-items: center; gap: 8px;">
                  <button id="nudgethrough-debrief-repeat" style="
                    flex: 1;
                    background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                    border: none;
                    border-radius: 8px;
                    color: #ffffff;
                    font-size: 12px;
                    font-weight: 700;
                    padding: 9px 14px;
                    cursor: pointer;
                    box-shadow: 0 2px 10px rgba(99,102,241,0.4);
                  ">Repeat Block</button>
                  <button id="nudgethrough-debrief-dismiss" style="
                    background: rgba(255, 255, 255, 0.07);
                    border: 1px solid rgba(255, 255, 255, 0.14);
                    border-radius: 8px;
                    color: #c9d1d9;
                    font-size: 12px;
                    font-weight: 600;
                    padding: 9px 14px;
                    cursor: pointer;
                  ">Dismiss</button>
                </div>
              </div>
            `;

            // Strictly populate all dynamic values via textContent (XSS-safe)
            card.querySelector('#nudgethrough-debrief-score-pill').textContent = `${summary.focusScore}% Flow`;
            card.querySelector('#nudgethrough-debrief-goal-el').textContent = summary.intention;
            card.querySelector('#nudgethrough-debrief-feedback-el').textContent = summary.debriefFeedback;
            card.querySelector('#nudgethrough-stat-duration').textContent = `${summary.targetDurationMinutes}m`;
            card.querySelector('#nudgethrough-stat-focused').textContent = `${summary.focusedMinutes}m`;
            card.querySelector('#nudgethrough-stat-distracted').textContent = `${summary.distractedMinutes}m`;
            card.querySelector('#nudgethrough-stat-resisted').textContent = `${summary.temptationsResisted}`;

            document.body.appendChild(card);

            document.getElementById('nudgethrough-debrief-repeat')?.addEventListener('click', () => {
              chrome.runtime.sendMessage({
                type: 'NUDGE_ACTION_REPEAT_SESSION',
                intention: summary.intention,
                durationMinutes: summary.targetDurationMinutes
              });
              card.remove();
            });
            document.getElementById('nudgethrough-debrief-dismiss')?.addEventListener('click', () => {
              chrome.runtime.sendMessage({ type: 'CLEAR_LAST_DEBRIEF' });
              card.remove();
            });
          },
          args: [{
            intention: debrief.intention || 'Focus Session',
            focusScore: typeof debrief.focusScore === 'number' ? debrief.focusScore : 100,
            targetDurationMinutes: debrief.targetDurationMinutes || debrief.actualDurationMinutes || 25,
            focusedMinutes: debrief.focusedMinutes || 0,
            distractedMinutes: debrief.distractedMinutes || 0,
            temptationsResisted: debrief.temptationsResisted || 0,
            debriefFeedback: debrief.debriefFeedback || 'Great focus session!'
          }]
        });
        inPageShown = true;
        console.log(`[NudgeThrough] 🏁 On-page Debrief Card delivered onto Tab ID: ${activeTab.id}`);
      }
    } catch (err) {
      console.debug('[NudgeThrough] On-page debrief delivery notice:', err.message);
    }
  }

  if (deliveryMode === 'desktop' || deliveryMode === 'both' || !inPageShown) {
    const resistedNote = debrief.temptationsResisted > 0
      ? ` Resisted ${debrief.temptationsResisted} distraction${debrief.temptationsResisted === 1 ? '' : 's'}.`
      : '';
    await createDesktopNotification(`${DEBRIEF_NOTIF_PREFIX}${Date.now()}`, {
      type: 'basic',
      iconUrl: ICON_128_URL,
      title: `Session Complete (${debrief.focusScore || 100}% Flow) • NudgeThrough`,
      message: `"${debrief.intention}" finished! ${debrief.focusedMinutes || 0}m focused.${resistedNote} ${debrief.debriefFeedback || ''}`,
      priority: 2,
      requireInteraction: true,
      buttons: [{ title: 'Repeat Block' }]
    });
  }

  return true;
}

/**
 * Starts a focus session, arms heartbeat/end alarms, and notifies the user cleanly on screen.
 */
async function beginFocusSessionLifecycle(intention, durationMinutes) {
  const session = await startFocusSession(intention, durationMinutes);
  await startHeartbeatAlarm();
  if (session && session.endTime) {
    chrome.alarms.create(SESSION_END_ALARM_NAME, { when: session.endTime });
  }
  await deliverSessionStartBanner(session);
  return session;
}

/**
 * Concludes the active focus session atomically, flushes in-flight time, and displays the debrief popup.
 */
async function completeFocusSessionLifecycle(status = 'completed') {
  const existing = await getActiveFocusSession();
  if (!existing) {
    await stopHeartbeatAlarm();
    return null;
  }

  const inFlight = flushCurrentSession();
  await persistCompletedStretch(inFlight);

  const completed = await endFocusSession(status);
  await stopHeartbeatAlarm();

  if (completed && status === 'completed') {
    await deliverSessionEndDebrief(completed);
  }
  return completed;
}

/**
 * Intercepts attempts to reopen a domain currently under temporary session cooldown (Milestone 38).
 * Injects a full-viewport frosted Cooldown Shield with live ticking countdown.
 */
export async function deliverCooldownShield(tabId, domain, cooldown, session) {
  if (!tabId || !domain || !cooldown) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (blockedDomain, untilMs, strikes, isSessionLock, goalText) => {
        document.getElementById('nudgethrough-floating-nudge')?.remove();
        document.getElementById('nudgethrough-cooldown-shield')?.remove();

        const overlay = document.createElement('div');
        overlay.id = 'nudgethrough-cooldown-shield';
        overlay.innerHTML = `
          <div style="
            position: fixed;
            inset: 0;
            z-index: 2147483647;
            background: rgba(7, 10, 15, 0.92);
            backdrop-filter: blur(18px);
            display: flex;
            align-items: center;
            justify-content: center;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            animation: cooldownFade 0.2s ease;
          ">
            <style>
              @keyframes cooldownFade {
                from { opacity: 0; transform: scale(0.98); }
                to { opacity: 1; transform: scale(1); }
              }
            </style>
            <div style="
              width: 92%;
              max-width: 460px;
              background: #0d1117;
              border: 1.5px solid rgba(239, 68, 68, 0.65);
              border-radius: 18px;
              box-shadow: 0 24px 72px rgba(0,0,0,0.95), 0 0 42px rgba(239, 68, 68, 0.3);
              padding: 28px;
              color: #f0f6fc;
              display: flex;
              flex-direction: column;
              gap: 16px;
              text-align: center;
            ">
              <div style="display: flex; justify-content: center;">
                <span id="nudgethrough-cooldown-badge" style="
                  background: rgba(239, 68, 68, 0.18);
                  border: 1px solid rgba(239, 68, 68, 0.45);
                  color: #fca5a5;
                  font-size: 11px;
                  font-weight: 800;
                  text-transform: uppercase;
                  letter-spacing: 0.7px;
                  padding: 4px 12px;
                  border-radius: 9999px;
                "></span>
              </div>

              <div>
                <div id="nudgethrough-cooldown-title" style="font-size: 18px; font-weight: 700; color: #f8fafc;"></div>
                <div id="nudgethrough-cooldown-subtitle" style="font-size: 13px; color: #94a3b8; margin-top: 6px; line-height: 1.45;"></div>
              </div>

              <div style="
                background: rgba(255, 255, 255, 0.04);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 12px;
                padding: 14px;
              ">
                <div id="nudgethrough-cooldown-timer" style="
                  font-size: 28px;
                  font-weight: 800;
                  font-variant-numeric: tabular-nums;
                  color: #f87171;
                  letter-spacing: 0.5px;
                "></div>
                <div id="nudgethrough-cooldown-goal" style="font-size: 11px; color: #8b949e; margin-top: 4px;"></div>
              </div>

              <button id="nudgethrough-cooldown-close" style="
                width: 100%;
                background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                border: none;
                border-radius: 10px;
                color: #ffffff;
                font-size: 13px;
                font-weight: 700;
                padding: 12px 18px;
                cursor: pointer;
                box-shadow: 0 4px 16px rgba(99,102,241,0.45);
              ">Jump Back to Work &amp; Close Tab</button>

              <button id="nudgethrough-cooldown-ontask" style="
                background: transparent;
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                color: #94a3b8;
                font-size: 12px;
                font-weight: 500;
                padding: 8px 12px;
                cursor: pointer;
              ">Actually Needed for This Goal (Mark On-Task)</button>
            </div>
          </div>
        `;

        // Populate all dynamic fields safely via textContent (XSS-safe)
        overlay.querySelector('#nudgethrough-cooldown-badge').textContent = isSessionLock
          ? `Session Lock • Strike #${strikes}`
          : `Cooldown Lock • Strike #${strikes}`;
        overlay.querySelector('#nudgethrough-cooldown-title').textContent = `${blockedDomain} is paused`;
        overlay.querySelector('#nudgethrough-cooldown-subtitle').textContent = isSessionLock
          ? 'Locked until this focus block finishes so you can protect your momentum.'
          : 'You closed this site to refocus. Stay out of the loop until the timer clears.';
        overlay.querySelector('#nudgethrough-cooldown-goal').textContent = `Active Goal: ${goalText}`;

        const timerEl = overlay.querySelector('#nudgethrough-cooldown-timer');
        const renderClock = () => {
          const secs = Math.max(0, Math.ceil((untilMs - Date.now()) / 1000));
          const mins = Math.floor(secs / 60);
          const rem = secs % 60;
          timerEl.textContent = `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
          return secs;
        };

        renderClock();
        const interval = setInterval(() => {
          const left = renderClock();
          if (left <= 0) {
            clearInterval(interval);
            document.getElementById('nudgethrough-cooldown-shield')?.remove();
          }
        }, 1000);

        document.body.appendChild(overlay);

        document.getElementById('nudgethrough-cooldown-close')?.addEventListener('click', () => {
          clearInterval(interval);
          chrome.runtime.sendMessage({ type: 'NUDGE_ACTION_BACK_TO_WORK', fromCooldownShield: true });
          overlay.remove();
        });
        document.getElementById('nudgethrough-cooldown-ontask')?.addEventListener('click', () => {
          clearInterval(interval);
          chrome.runtime.sendMessage({ type: 'NUDGE_ACTION_MARK_ON_TASK', domain: blockedDomain, title: document.title });
          overlay.remove();
        });
      },
      args: [
        domain,
        cooldown.until,
        cooldown.strikes || 1,
        Boolean(cooldown.lockedUntilSessionEnd),
        session?.intention || 'Focused Work'
      ]
    });
    console.log(`[NudgeThrough] 🛡️ Cooldown Shield active on "${domain}" (${cooldown.remainingSeconds}s left)`);
    return true;
  } catch (err) {
    console.debug('[NudgeThrough] Cooldown shield injection notice:', err.message);
    return false;
  }
}

/**
 * Closes the distracting tab and refocuses the user's primary work tab (Milestone 24)
 * @param {string} notifId 
 * @param {{ fromCooldownShield?: boolean }} [options]
 */
async function executeBackToWorkAndCloseDistraction(notifId, options = {}) {
  console.log('[NudgeThrough] 🚀 Action triggered: Back to Work & Close Distraction');
  await chrome.notifications.clear(notifId);

  const DISTRACTION_SET = new Set(['youtube.com', 'instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com', 'facebook.com', 'netflix.com']);
  const distractingTabId = getLastDistractingTabId();
  const workTabId = getLastWorkTabId();
  let closedDomain = '';

  // 1. Physically close the offending tab and capture its domain
  try {
    if (distractingTabId && distractingTabId !== workTabId) {
      try {
        const targetTab = await chrome.tabs.get(distractingTabId);
        if (targetTab && targetTab.url) {
          closedDomain = extractDomain(targetTab.url) || '';
        }
      } catch {}
      await chrome.tabs.remove(distractingTabId);
      console.log(`[NudgeThrough] 🛑 Closed distracting tab (Tab ID: ${distractingTabId})`);
    } else {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab && activeTab.id !== workTabId) {
        const dom = extractDomain(activeTab.url || '');
        if (DISTRACTION_SET.has(dom)) {
          closedDomain = dom;
          await chrome.tabs.remove(activeTab.id);
          console.log(`[NudgeThrough] 🛑 Closed active distraction tab: ${dom} (Tab ID: ${activeTab.id})`);
        }
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] Distracting tab close notice:', err.message);
  }

  // Record strike closure & cooldown or cooldown turn-away resistance (Milestones 36, 38, 40)
  let updatedSession = null;
  if (!options.fromCooldownShield) {
    lastNudgeTime = 0;
    updatedSession = await recordFocusNudgeEvent({ domain: closedDomain, action: 'closed' });
    if (closedDomain) {
      await activateDomainCooldown(closedDomain);
    }
  } else {
    updatedSession = await recordFocusNudgeEvent({ domain: closedDomain, action: 'resisted' });
  }

  // 2. Focus and switch back to the work tab, then show brief non-blocking Momentum Bridge
  let refocusedTab = null;
  if (workTabId) {
    try {
      const tab = await chrome.tabs.get(workTabId);
      if (tab) {
        await chrome.tabs.update(workTabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        refocusedTab = tab;
        console.log(`[NudgeThrough] 🎯 Refocused back to work tab: ${tab.url}`);
      }
    } catch {
      console.debug('[NudgeThrough] Previous work tab was closed or invalid.');
    }
  }

  // 3. Fallback: Focus first non-distraction tab in current window
  if (!refocusedTab) {
    try {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const nonDistraction = tabs.find(t => {
        const d = extractDomain(t.url || '');
        return d && !DISTRACTION_SET.has(d) && !d.startsWith('chrome://');
      });
      if (nonDistraction) {
        await chrome.tabs.update(nonDistraction.id, { active: true });
        refocusedTab = nonDistraction;
        console.log(`[NudgeThrough] 🎯 Switched back to open work tab: ${nonDistraction.url}`);
      }
    } catch (err) {
      console.debug('[NudgeThrough] Tab refocus fallback error:', err);
    }
  }

  if (refocusedTab && updatedSession) {
    await deliverMomentumBridgeBanner(refocusedTab, updatedSession);
  }
}

/**
 * Shows a subtle non-blocking Momentum Bridge toast on the work tab after resisting a distraction (Milestone 40).
 * Auto-dismisses in 5s and never intercepts clicks/typing underneath.
 */
async function deliverMomentumBridgeBanner(tab, session) {
  if (!tab?.id || !tab?.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
    return;
  }

  const deliveryMode = await getNudgeDeliveryMode().catch(() => 'in_page');
  if (deliveryMode === 'desktop') return;

  const resistedCount = session.temptationsResisted || 0;
  if (resistedCount <= 0) return;

  const stage = computeAdaptiveStrikeStage(session, session.lastNudgedDomain || '', 'hard');
  const showBreather = stage >= 6 || resistedCount >= 2;
  const badgeText = showBreather ? 'Reset & Back in Flow' : 'Momentum Saved';
  const countLabel = `${resistedCount} temptation${resistedCount === 1 ? '' : 's'} resisted`;
  const subLabel = showBreather
    ? `Inhale slowly for 3s, then dive back into "${session.intention || 'Focused Work'}".`
    : `Back on "${session.intention || 'Focused Work'}".`;

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (badge, count, detail, useBreather) => {
        document.getElementById('nudgethrough-momentum-bridge')?.remove();
        const bridge = document.createElement('div');
        bridge.id = 'nudgethrough-momentum-bridge';
        bridge.innerHTML = `
          <div style="
            position: fixed;
            bottom: 22px;
            right: 22px;
            z-index: 2147483646;
            pointer-events: none;
            width: 320px;
            background: rgba(13, 17, 23, 0.94);
            backdrop-filter: blur(12px);
            border: 1px solid rgba(45, 212, 191, 0.4);
            border-radius: 12px;
            box-shadow: 0 12px 32px rgba(0,0,0,0.65), 0 0 18px rgba(45, 212, 191, 0.16);
            padding: 12px 14px;
            color: #f0f6fc;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            animation: ntBridgeIn 0.25s ease;
          ">
            <style>
              @keyframes ntBridgeIn {
                from { opacity: 0; transform: translateY(10px); }
                to { opacity: 1; transform: translateY(0); }
              }
              @keyframes ntBreathBar {
                0% { width: 15%; }
                60% { width: 100%; }
                100% { width: 15%; }
              }
            </style>
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px;">
              <span id="nt-bridge-badge" style="font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #2dd4bf;"></span>
              <span id="nt-bridge-count" style="font-size: 11px; font-weight: 700; color: #34d399;"></span>
            </div>
            <div id="nt-bridge-detail" style="font-size: 12px; color: #cbd5e1; line-height: 1.4;"></div>
            <div id="nt-bridge-breath-wrap" style="display: none; height: 3px; background: rgba(255,255,255,0.08); border-radius: 999px; overflow: hidden; margin-top: 8px;">
              <div style="height: 100%; background: linear-gradient(90deg, #2dd4bf, #6366f1); animation: ntBreathBar 4.5s ease-in-out;"></div>
            </div>
          </div>
        `;
        bridge.querySelector('#nt-bridge-badge').textContent = badge;
        bridge.querySelector('#nt-bridge-count').textContent = count;
        bridge.querySelector('#nt-bridge-detail').textContent = detail;
        if (useBreather) {
          bridge.querySelector('#nt-bridge-breath-wrap').style.display = 'block';
        }
        document.body.appendChild(bridge);
        setTimeout(() => {
          document.getElementById('nudgethrough-momentum-bridge')?.remove();
        }, 5000);
      },
      args: [badgeText, countLabel, subLabel, showBreather]
    });
  } catch (err) {
    console.debug('[NudgeThrough] Momentum bridge toast notice:', err.message);
  }
}

/**
 * Handles clicks on Notification Action Buttons (Milestones 20 & 24)
 */
chrome.notifications.onButtonClicked.addListener(async (notifId, buttonIndex) => {
  if (notifId.startsWith(DEBRIEF_NOTIF_PREFIX)) {
    await chrome.notifications.clear(notifId);
    if (buttonIndex === 0 && lastCompletedSessionForRepeat) {
      await beginFocusSessionLifecycle(
        lastCompletedSessionForRepeat.intention,
        lastCompletedSessionForRepeat.durationMinutes
      );
    }
    return;
  }

  if (!notifId.startsWith(NOTIF_ID_PREFIX)) return;

  // Button 0: "🚀 Back to Work & Close Tab"
  if (buttonIndex === 0) {
    await executeBackToWorkAndCloseDistraction(notifId);
  }

  // Button 1: "☕ Take 5m Break"
  if (buttonIndex === 1) {
    console.log('[NudgeThrough] ☕ Action clicked: Take 5m Break');
    await chrome.notifications.clear(notifId);

    try {
      const session = await getActiveFocusSession();
      if (session) {
        const extendMs = 5 * 60 * 1000;
        session.endTime += extendMs;
        session.targetDurationMinutes += 5;
        await chrome.storage.local.set({ active_focus_session: session });
        await chrome.alarms.create(SESSION_END_ALARM_NAME, { when: session.endTime });
        console.log(`[NudgeThrough] ⏱️ Focus session extended by +5m for break (New end: ${new Date(session.endTime).toLocaleTimeString()})`);
      }
    } catch (err) {
      console.error('[NudgeThrough] Failed to extend session for break:', err);
    }
  }
});

/**
 * Handles click on the notification body itself (Milestone 24)
 */
chrome.notifications.onClicked.addListener(async (notifId) => {
  if (notifId.startsWith(NOTIF_ID_PREFIX)) {
    await executeBackToWorkAndCloseDistraction(notifId);
  }
});

/**
 * Listener for Chrome Alarms
 */
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await startupReady;

  if (alarm.name === USAGE_CHECKPOINT_ALARM_NAME) {
    try {
      const idleState = await chrome.idle.queryState(90);
      if (idleState !== 'active') {
        const paused = pauseTracking();
        await persistCompletedStretch(paused);
        return;
      }

      const lastWin = await chrome.windows.getLastFocused();
      if (!lastWin || !lastWin.focused) {
        const paused = pauseTracking();
        await persistCompletedStretch(paused);
        return;
      }

      const inFlight = flushCurrentSession();
      await persistCompletedStretch(inFlight);
    } catch (err) {
      console.debug('[NudgeThrough] Usage checkpoint notice:', err);
    }
    return;
  }

  if (alarm.name === FOCUS_ALARM_NAME || alarm.name === REACTIVE_DRIFT_ALARM_NAME) {
    console.log(`[NudgeThrough] ⏰ Focus evaluation alarm triggered (${alarm.name}).`);
    await evaluateHeartbeat(false);
  } else if (alarm.name === SESSION_END_ALARM_NAME) {
    console.log('[NudgeThrough] 🏁 Focus session goal time reached via alarm. Concluding session & showing debrief.');
    await completeFocusSessionLifecycle('completed');
  }
});

/**
 * Updates the extension toolbar badge with concise active time today
 */
export async function updateToolbarBadge() {
  try {
    const todayUsage = await getTodayUsage();
    
    const totalSeconds = Object.entries(todayUsage)
      .filter(([domain]) => !domain.startsWith('chrome://') && !domain.startsWith('chrome-extension://'))
      .reduce((sum, [, sec]) => sum + sec, 0);

    let badgeText = '';

    if (totalSeconds >= 3600) {
      const hours = (totalSeconds / 3600).toFixed(1);
      badgeText = hours.endsWith('.0') ? `${Math.floor(totalSeconds / 3600)}h` : `${hours}h`;
    } else if (totalSeconds >= 60) {
      badgeText = `${Math.floor(totalSeconds / 60)}m`;
    }

    await chrome.action.setBadgeText({ text: badgeText });
    await chrome.action.setBadgeBackgroundColor({ color: '#6366f1' });
    await chrome.action.setBadgeTextColor({ color: '#ffffff' });
  } catch (error) {
    console.error('[NudgeThrough] Error updating toolbar badge:', error);
  }
}

/**
 * Handle Tab Activation
 */
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await startupReady;
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    await handleTab(tab);
  } catch (error) {
    console.error('[NudgeThrough] Error handling tab activation:', error);
  }
});

/**
 * Handle URL Navigation within active tab
 */
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await startupReady;
  if (tab.active) {
    if (changeInfo.title) {
      const completed = updateCurrentTabTitle(tabId, changeInfo.title);
      await persistCompletedStretch(completed);
      await handleTab(tab);
    } else if (changeInfo.url || changeInfo.status === 'complete') {
      await handleTab(tab);
    }
  }
});

/**
 * Handle Tab Closure
 */
chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  await startupReady;
  if (isCurrentTab(tabId) || removeInfo.isWindowClosing) {
    console.log(`[NudgeThrough] ❌ Active tab closed (Tab ID: ${tabId}). Finalizing session.`);
    const completedSession = pauseTracking();
    await persistCompletedStretch(completedSession);

    if (!removeInfo.isWindowClosing) {
      try {
        const [newActiveTab] = await chrome.tabs.query({ active: true, windowId: removeInfo.windowId });
        if (newActiveTab) {
          await handleTab(newActiveTab);
        }
      } catch (error) {
        console.error('[NudgeThrough] Error finding new active tab after closure:', error);
      }
    }
  }
});

/**
 * Handle Window Focus Changes
 */
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  await startupReady;
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    console.log('[NudgeThrough] 🪟 Chrome window lost focus (user left browser).');
    const completedSession = pauseTracking();
    await persistCompletedStretch(completedSession);
  } else {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, windowId });
      if (activeTab) {
        console.log('[NudgeThrough] 🪟 Chrome window gained focus.');
        await handleTab(activeTab);
      }
    } catch (error) {
      console.error('[NudgeThrough] Error on window focus change:', error);
    }
  }
});

/**
 * Handle Idle State Changes
 */
chrome.idle.onStateChanged.addListener(async (newState) => {
  await startupReady;
  console.log(`[NudgeThrough] 🕒 Idle state changed to: "${newState}"`);

  if (newState === 'idle' || newState === 'locked') {
    console.log('[NudgeThrough] 💤 User is idle or screen locked. Pausing tracking.');
    const completedSession = pauseTracking();
    await persistCompletedStretch(completedSession);
  } else if (newState === 'active') {
    console.log('[NudgeThrough] ⚡️ User active again. Resuming tracking on current tab.');
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab) {
        await handleTab(activeTab);
      }
    } catch (error) {
      console.error('[NudgeThrough] Error resuming tracking after idle:', error);
    }
  }
});

/**
 * Handle Service Worker Suspension
 */
chrome.runtime.onSuspend.addListener(async () => {
  console.log('[NudgeThrough] 🛑 Service worker suspending / browser quitting. Flushing in-flight session.');
  const inFlight = flushCurrentSession();
  await persistCompletedStretch(inFlight);
});

/**
 * Message Passing Listener
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_LIVE_USAGE') {
    (async () => {
      try {
        await startupReady;
        const inFlight = flushCurrentSession();
        if (inFlight) {
          await recordDomainUsage(inFlight.domain, inFlight.durationSeconds, inFlight.start);
        }

        await updateToolbarBadge();

        const todayUsage = await getTodayUsage();
        const current = getCurrentSession();

        sendResponse({
          success: true,
          todayUsage,
          activeDomain: current ? current.domain : null
        });
      } catch (error) {
        console.error('[NudgeThrough] Error handling GET_LIVE_USAGE:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  // Get Recent Timeline Chunks for AI Evaluation (Milestone 15)
  if (message.type === 'GET_RECENT_TIMELINE') {
    (async () => {
      try {
        const lookbackMs = typeof message.lookbackMs === 'number' ? message.lookbackMs : (10 * 60 * 1000);
        const chunks = await getRecentTimelineChunks(lookbackMs);
        sendResponse({ success: true, chunks });
      } catch (error) {
        console.error('[NudgeThrough] Error getting recent timeline:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'RESET_TODAY') {
    (async () => {
      try {
        await clearTodayUsage();
        resetCurrentSessionTimer();
        await chrome.action.setBadgeText({ text: '' });
        sendResponse({ success: true });
      } catch (error) {
        console.error('[NudgeThrough] Error resetting today data:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'NUDGE_ACTION_BACK_TO_WORK') {
    (async () => {
      try {
        await executeBackToWorkAndCloseDistraction('toast_action', {
          fromCooldownShield: Boolean(message.fromCooldownShield)
        });
        sendResponse({ success: true });
      } catch (err) {
        console.error('[NudgeThrough] Error executing in-tab back to work:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'NUDGE_ACTION_MARK_ON_TASK') {
    (async () => {
      try {
        const session = await getActiveFocusSession();
        let domain = (message.domain || '').toLowerCase();
        let title = message.title || '';
        const senderTab = sender && sender.tab ? sender.tab : null;

        if (!domain && senderTab && senderTab.url) {
          domain = extractDomain(senderTab.url) || '';
          title = title || senderTab.title || '';
        }

        if (session && domain) {
          await saveGoalFeedback({
            domain,
            titleSnippet: cleanContentTitle(title, domain),
            goalText: session.intention,
            goalKeywords: extractSubjectKeywords(session.intention),
            sessionId: session.sessionId
          });
          await clearDomainCooldown(domain);
          console.log(`[NudgeThrough] Learned goal-scoped exception: "${domain}" is ON-TASK for "${session.intention}"`);
        }

        if (senderTab && senderTab.id) {
          setLastWorkTabId(senderTab.id);
        }
        setLastDistractingTabId(null);
        await chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
        sendResponse({ success: true });
      } catch (err) {
        console.error('[NudgeThrough] Error saving On-Task feedback:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'NUDGE_ACTION_TAKE_BREAK') {
    (async () => {
      try {
        const session = await getActiveFocusSession();
        if (session) {
          const extendMs = 5 * 60 * 1000;
          session.endTime += extendMs;
          session.targetDurationMinutes += 5;
          await chrome.storage.local.set({ active_focus_session: session });
          await chrome.alarms.create(SESSION_END_ALARM_NAME, { when: session.endTime });
          console.log(`[NudgeThrough] ⏱️ Focus session extended by +5m for break (via toast)`);
        }
        sendResponse({ success: true });
      } catch (err) {
        console.error('[NudgeThrough] Error extending session for break:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'GET_NUDGE_DELIVERY_MODE') {
    (async () => {
      try {
        const mode = await getNudgeDeliveryMode();
        sendResponse({ success: true, mode });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'SET_NUDGE_DELIVERY_MODE') {
    (async () => {
      try {
        await setNudgeDeliveryMode(message.mode);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'NUDGE_ACTION_REPEAT_SESSION') {
    (async () => {
      try {
        await clearLastDebrief();
        const session = await beginFocusSessionLifecycle(message.intention, message.durationMinutes);
        sendResponse({ success: true, session });
      } catch (err) {
        console.error('[NudgeThrough] Error repeating focus session:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'START_FOCUS_SESSION') {
    (async () => {
      try {
        const session = await beginFocusSessionLifecycle(message.intention, message.durationMinutes);
        sendResponse({ success: true, session });
      } catch (error) {
        console.error('[NudgeThrough] Error starting focus session:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'GET_FOCUS_SESSION') {
    (async () => {
      try {
        const session = await getActiveFocusSession();
        sendResponse({ success: true, session });
      } catch (error) {
        console.error('[NudgeThrough] Error getting active focus session:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'END_FOCUS_SESSION') {
    (async () => {
      try {
        const session = await endFocusSession(message.status || 'completed');
        await stopHeartbeatAlarm();
        sendResponse({ success: true, session });
      } catch (error) {
        console.error('[NudgeThrough] Error ending focus session:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  // Session Debrief (Milestone 21)
  if (message.type === 'GET_LAST_DEBRIEF') {
    (async () => {
      try {
        const debrief = await getLastDebrief();
        sendResponse({ success: true, debrief });
      } catch (error) {
        console.error('[NudgeThrough] Error getting last debrief:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'CLEAR_LAST_DEBRIEF') {
    (async () => {
      try {
        await clearLastDebrief();
        sendResponse({ success: true });
      } catch (error) {
        console.error('[NudgeThrough] Error clearing last debrief:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  // AI Configuration & Key Testing (Milestone 18)
  if (message.type === 'GET_AI_CONFIG') {
    (async () => {
      try {
        const config = await getAIConfig();
        sendResponse({ success: true, config });
      } catch (error) {
        console.error('[NudgeThrough] Error getting AI config:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'SAVE_AI_CONFIG') {
    (async () => {
      try {
        const success = await setAIConfig(message.config);
        sendResponse({ success });
      } catch (error) {
        console.error('[NudgeThrough] Error saving AI config:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'TEST_AI_KEY') {
    (async () => {
      try {
        const result = await testAIConnection(message.provider, message.apiKey, message.model);
        if (result.success) {
          // If connection was successful, automatically flag isValidated in storage
          await setAIConfig({
            provider: message.provider,
            apiKey: message.apiKey,
            model: message.model,
            isValidated: true
          });
        }
        sendResponse(result);
      } catch (error) {
        console.error('[NudgeThrough] Error testing AI connection:', error);
        sendResponse({ success: false, message: error.message });
      }
    })();
    return true;
  }

  if (message.type === 'UPDATE_CUTOFF') {
    (async () => {
      try {
        const { oldCutoff, newCutoff } = message;
        await mergeEarlyMorningData(oldCutoff, newCutoff);
        await setCutoffHour(newCutoff);
        await updateToolbarBadge();
        sendResponse({ success: true });
      } catch (error) {
        console.error('[NudgeThrough] Error updating cutoff:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }
});

/**
 * Process active tab, notify the tracker, and persist any completed session
 * @param {chrome.tabs.Tab} tab
 */
async function handleTab(tab) {
  const domain = tab && tab.url ? extractDomain(tab.url) : null;
  const tabId = tab ? tab.id : null;

  // Dynamic Category & Goal-Aware Distraction Detection (Milestone 27 & 34)
  let isDistraction = false;
  let driftType = null;
  let activeSession = null;
  let currentCategory = 'Other';
  try {
    activeSession = await getActiveFocusSession();
  } catch {}

  if (domain && !domain.startsWith('chrome://') && !domain.startsWith('chrome-extension://')) {
    try {
      currentCategory = (await getSiteCategory(domain)) || lookupCuratedCategory(domain) || 'Other';
    } catch {
      currentCategory = lookupCuratedCategory(domain) || 'Other';
    }

    if (activeSession && activeSession.status === 'active') {
      let feedbackMemory = [];
      try {
        feedbackMemory = await getGoalFeedbackMemory();
      } catch {}

      const alignment = isContentAlignedWithGoal(
        tab?.title || '',
        domain,
        currentCategory,
        activeSession.intention,
        tab?.url || '',
        { feedbackMemory, sessionId: activeSession.sessionId }
      );
      isDistraction = !alignment.aligned;
      driftType = alignment.driftType || null;
    } else {
      // Outside active focus session, treat leisure sites normally
      isDistraction = ['Social', 'Shopping', 'Entertainment'].includes(currentCategory);
    }

    if (isDistraction) {
      setLastDistractingTabId(tabId);
    } else {
      setLastWorkTabId(tabId);
      setLastDistractingTabId(null);
    }
  }

  const title = tab && tab.title ? tab.title : '';
  const completedSession = transitionToDomain(domain, tabId, title);
  await persistCompletedStretch(completedSession);

  // Reactive drift watchdog & instant cooldown interception during active focus sessions
  try {
    if (activeSession && activeSession.status === 'active') {
      if (domain && isDistraction) {
        // 0. Check if domain is under an active temporary Cooldown Lock (Milestone 38)
        const activeCooldown = getActiveDomainCooldown(activeSession, domain);
        if (activeCooldown && tabId) {
          await chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
          await deliverCooldownShield(tabId, domain, activeCooldown, activeSession);
          return;
        }

        const isRepeatStrike = (activeSession.closedDistractionCount || 0) >= 1 || (activeSession.nudgeCount || 0) >= 1;
        const delayMins = driftType === 'gentle' ? 2 : (isRepeatStrike ? 0.5 : 1);
        const triggerSecs = driftType === 'gentle' ? 120 : (isRepeatStrike ? 20 : 60);

        // 1. Arm the reactive alarm only if not already ticking (avoids reset on URL change)
        const existingAlarm = await chrome.alarms.get(REACTIVE_DRIFT_ALARM_NAME);
        if (!existingAlarm) {
          chrome.alarms.create(REACTIVE_DRIFT_ALARM_NAME, { delayInMinutes: delayMins });
          console.log(`[NudgeThrough] ⚠️ ${driftType === 'gentle' ? 'Tangent' : 'Distraction'} tab active (${domain} [${currentCategory}]). Reactive watchdog armed (${delayMins}m).`);
        }

        // 2. Immediate in-flight check: Evaluate once sustained past severity threshold
        const inFlight = getCurrentSession();
        if (inFlight && inFlight.domain) {
          const inFlightSecs = Math.round((Date.now() - inFlight.startTime) / 1000);
          if (inFlightSecs >= triggerSecs) {
            console.log(`[NudgeThrough] 🚨 ${driftType === 'gentle' ? 'Tangent' : 'Distraction'} sustained for ${inFlightSecs}s. Triggering immediate evaluation!`);
            await evaluateHeartbeat(false);
          }
        }
      } else {
        chrome.alarms.clear(REACTIVE_DRIFT_ALARM_NAME);
      }
    }
  } catch (watchdogErr) {
    console.debug('[NudgeThrough] Drift watchdog check error:', watchdogErr);
  }
}
