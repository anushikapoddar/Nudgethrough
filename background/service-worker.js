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
  updateCurrentTabTitle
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
  clearAIConfig
} from './storage.js';
import { testAIConnection, evaluateTimelineSession } from '../utils/ai-client.js';

console.log('[NudgeThrough] Background service worker initialized with Timeline & Focus Engine (V1).');

const FOCUS_ALARM_NAME = 'focus-eval-alarm';
const SESSION_END_ALARM_NAME = 'focus-session-completed-alarm';
const REACTIVE_DRIFT_ALARM_NAME = 'focus-reactive-drift-alarm';
const EVALUATION_INTERVAL_MINUTES = 1; // 1-minute responsive evaluation cycle
const NUDGE_COOLDOWN_MS = 60 * 1000; // 1-minute cooldown between desktop notifications
let lastNudgeTime = 0;
const NOTIF_ID_PREFIX = 'nudgethrough_nudge_';

// Embedded base64 icon data URL to guarantee instant loading without filesystem/download failures
const ICON_DATA_URL = 'data:image/png;base64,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';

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
globalThis.getLastDebrief = getLastDebrief;
globalThis.clearLastDebrief = clearLastDebrief;
globalThis.testNotification = () => {
  chrome.notifications.create('test_nudge_' + Date.now(), {
    type: 'basic',
    iconUrl: ICON_DATA_URL,
    title: 'NudgeThrough • Test Nudge',
    message: 'Can you see this notification on your Mac screen?',
    priority: 2,
    requireInteraction: true,
    buttons: [
      { title: '🚀 Back to Work' },
      { title: '☕ Take 5m Break' }
    ]
  }, (id) => {
    if (chrome.runtime.lastError) {
      console.error('[NudgeThrough] Notification Error:', chrome.runtime.lastError.message);
    } else {
      console.log('[NudgeThrough] Notification created with ID:', id);
    }
  });
};

// 60 seconds detection interval supported by Chrome
chrome.idle.setDetectionInterval(60);

// Initialize badge on startup
updateToolbarBadge();

// Ensure alarm exists if a session is currently active across worker restarts
(async () => {
  try {
    const active = await getActiveFocusSession();
    if (active && Date.now() < active.endTime) {
      const existingAlarm = await chrome.alarms.get(FOCUS_ALARM_NAME);
      if (!existingAlarm) {
        await startHeartbeatAlarm();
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
    await endFocusSession('completed');
    await stopHeartbeatAlarm();
    return null;
  }

  // Flush in-flight time for current tab so latest seconds are accounted for
  const inFlight = flushCurrentSession();
  if (inFlight) {
    await recordDomainUsage(inFlight.domain, inFlight.durationSeconds);
    await logTimelineChunk(inFlight);
  }

  const lookbackMs = EVALUATION_INTERVAL_MINUTES * 60 * 1000;
  const timelineChunks = await getRecentTimelineChunks(lookbackMs);
  const remainingMinutes = Math.max(0, Math.round((session.endTime - now) / 60000));
  const elapsedMinutes = Math.round((now - session.startTime) / 60000);

  const payload = {
    sessionId: session.sessionId,
    intention: session.intention,
    targetDurationMinutes: session.targetDurationMinutes,
    elapsedMinutes,
    remainingMinutes,
    timelineWindowMinutes: EVALUATION_INTERVAL_MINUTES,
    timelineChunks,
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
 * Delivers a rich, actionable native Chrome notification to guide the user back on track.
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
    console.log('[NudgeThrough] ⏳ Desktop notification suppressed by 2-minute cooldown.');
    return false;
  }

  lastNudgeTime = now;
  const notifId = `${NOTIF_ID_PREFIX}${now}`;

  const options = {
    type: 'basic',
    iconUrl: ICON_DATA_URL,
    title: 'NudgeThrough • Focus Coach',
    message: aiDecision.nudge_message || 'Ready to refocus on your goal?',
    priority: 2,
    requireInteraction: true,
    buttons: [
      { title: '🚀 Back to Work & Close Tab' },
      { title: '☕ Take 5m Break' }
    ]
  };

  // 1. Deliver Native Desktop Notification with requireInteraction
  const notifPromise = new Promise((resolve) => {
    chrome.notifications.create(notifId, options, (createdId) => {
      if (chrome.runtime.lastError) {
        console.error('[NudgeThrough] Notification failed:', chrome.runtime.lastError.message);
        resolve(false);
      } else {
        console.log(`[NudgeThrough] 🔔 Focus Nudge Delivered to Desktop! (ID: ${createdId})`);
        resolve(true);
      }
    });
  });

  // 2. Also inject an unmissable In-Tab Floating Nudge Toast directly on the distracting web page!
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTab && activeTab.id && activeTab.url && !activeTab.url.startsWith('chrome://') && !activeTab.url.startsWith('chrome-extension://')) {
      await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        func: (nudgeMsg) => {
          const existing = document.getElementById('nudgethrough-floating-nudge');
          if (existing) existing.remove();

          const toast = document.createElement('div');
          toast.id = 'nudgethrough-floating-nudge';
          toast.innerHTML = `
            <div style="
              position: fixed;
              top: 24px;
              left: 50%;
              transform: translateX(-50%);
              z-index: 2147483647;
              background: #0d1117;
              border: 1px solid #6366f1;
              border-radius: 12px;
              box-shadow: 0 10px 40px rgba(0,0,0,0.85), 0 0 24px rgba(99,102,241,0.5);
              padding: 12px 18px;
              display: flex;
              align-items: center;
              gap: 14px;
              color: #f0f6fc;
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
              font-size: 13px;
              animation: slideDown 0.3s ease;
            ">
              <span style="font-size: 22px;">⚡</span>
              <div>
                <div style="font-size: 10px; font-weight: 700; color: #a5b4fc; text-transform: uppercase; letter-spacing: 0.5px;">NudgeThrough • Focus Coach</div>
                <div style="margin-top: 2px; font-weight: 600; font-size: 13px;">${nudgeMsg}</div>
              </div>
              <button id="nudgethrough-toast-refocus" style="
                background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                border: none;
                border-radius: 6px;
                color: #ffffff;
                font-size: 12px;
                font-weight: 600;
                padding: 6px 14px;
                cursor: pointer;
                white-space: nowrap;
                box-shadow: 0 2px 8px rgba(99,102,241,0.4);
              ">🚀 Back to Work & Close Tab</button>
              <button id="nudgethrough-toast-dismiss" style="
                background: none;
                border: none;
                color: #8b949e;
                font-size: 20px;
                cursor: pointer;
                padding: 0 4px;
                line-height: 1;
              ">&times;</button>
            </div>
          `;
          document.body.appendChild(toast);

          document.getElementById('nudgethrough-toast-refocus')?.addEventListener('click', () => {
            chrome.runtime.sendMessage({ type: 'NUDGE_ACTION_BACK_TO_WORK' });
            toast.remove();
          });
          document.getElementById('nudgethrough-toast-dismiss')?.addEventListener('click', () => {
            toast.remove();
          });
        },
        args: [aiDecision.nudge_message || 'Ready to refocus on your goal?']
      }).catch(err => console.debug('[NudgeThrough] Script injection notice:', err.message));
    }
  } catch (injectErr) {
    console.debug('[NudgeThrough] In-tab nudge injection error:', injectErr);
  }

  return notifPromise;
}

/**
 * Closes the distracting tab and refocuses the user's primary work tab (Milestone 24)
 * @param {string} notifId 
 */
async function executeBackToWorkAndCloseDistraction(notifId) {
  console.log('[NudgeThrough] 🚀 Action triggered: Back to Work & Close Distraction');
  await chrome.notifications.clear(notifId);

  const DISTRACTION_SET = new Set(['youtube.com', 'instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com', 'facebook.com', 'netflix.com']);
  const distractingTabId = getLastDistractingTabId();
  const workTabId = getLastWorkTabId();

  // 1. Physically close the offending tab
  try {
    if (distractingTabId && distractingTabId !== workTabId) {
      await chrome.tabs.remove(distractingTabId);
      console.log(`[NudgeThrough] 🛑 Closed distracting tab (Tab ID: ${distractingTabId})`);
    } else {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTab && activeTab.id !== workTabId) {
        const dom = extractDomain(activeTab.url || '');
        if (DISTRACTION_SET.has(dom)) {
          await chrome.tabs.remove(activeTab.id);
          console.log(`[NudgeThrough] 🛑 Closed active distraction tab: ${dom} (Tab ID: ${activeTab.id})`);
        }
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] Distracting tab close notice:', err.message);
  }

  // 2. Focus and switch back to the work tab
  if (workTabId) {
    try {
      const tab = await chrome.tabs.get(workTabId);
      if (tab) {
        await chrome.tabs.update(workTabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        console.log(`[NudgeThrough] 🎯 Refocused back to work tab: ${tab.url}`);
        return;
      }
    } catch {
      console.debug('[NudgeThrough] Previous work tab was closed or invalid.');
    }
  }

  // 3. Fallback: Focus first non-distraction tab in current window
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const nonDistraction = tabs.find(t => {
      const d = extractDomain(t.url || '');
      return d && !DISTRACTION_SET.has(d) && !d.startsWith('chrome://');
    });
    if (nonDistraction) {
      await chrome.tabs.update(nonDistraction.id, { active: true });
      console.log(`[NudgeThrough] 🎯 Switched back to open work tab: ${nonDistraction.url}`);
    }
  } catch (err) {
    console.debug('[NudgeThrough] Tab refocus fallback error:', err);
  }
}

/**
 * Handles clicks on Notification Action Buttons (Milestones 20 & 24)
 */
chrome.notifications.onButtonClicked.addListener(async (notifId, buttonIndex) => {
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
  if (alarm.name === FOCUS_ALARM_NAME || alarm.name === REACTIVE_DRIFT_ALARM_NAME) {
    console.log(`[NudgeThrough] ⏰ Focus evaluation alarm triggered (${alarm.name}).`);
    await evaluateHeartbeat(false);
  } else if (alarm.name === SESSION_END_ALARM_NAME) {
    console.log('[NudgeThrough] 🏁 Focus session goal time reached via alarm. Concluding session & archiving debrief.');
    await endFocusSession('completed');
    await stopHeartbeatAlarm();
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
  if (tab.active) {
    if (changeInfo.title) {
      updateCurrentTabTitle(tabId, changeInfo.title);
    }
    if (changeInfo.url) {
      await handleTab(tab);
    }
  }
});

/**
 * Handle Tab Closure
 */
chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  if (isCurrentTab(tabId) || removeInfo.isWindowClosing) {
    console.log(`[NudgeThrough] ❌ Active tab closed (Tab ID: ${tabId}). Finalizing session.`);
    const completedSession = pauseTracking();
    if (completedSession) {
      await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
      await logTimelineChunk(completedSession);
      await updateToolbarBadge();
    }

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
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    console.log('[NudgeThrough] 🪟 Chrome window lost focus (user left browser).');
    const completedSession = pauseTracking();
    if (completedSession) {
      await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
      await logTimelineChunk(completedSession);
      await updateToolbarBadge();
    }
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
  console.log(`[NudgeThrough] 🕒 Idle state changed to: "${newState}"`);

  if (newState === 'idle' || newState === 'locked') {
    console.log('[NudgeThrough] 💤 User is idle or screen locked. Pausing tracking.');
    const completedSession = pauseTracking();
    if (completedSession) {
      await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
      await logTimelineChunk(completedSession);
      await updateToolbarBadge();
    }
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
  if (inFlight) {
    await recordDomainUsage(inFlight.domain, inFlight.durationSeconds);
    await logTimelineChunk(inFlight);
  }
});

/**
 * Message Passing Listener
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_LIVE_USAGE') {
    (async () => {
      try {
        const inFlight = flushCurrentSession();
        if (inFlight) {
          await recordDomainUsage(inFlight.domain, inFlight.durationSeconds);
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
        await executeBackToWorkAndCloseDistraction('toast_action');
        sendResponse({ success: true });
      } catch (err) {
        console.error('[NudgeThrough] Error executing in-tab back to work:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'START_FOCUS_SESSION') {
    (async () => {
      try {
        const session = await startFocusSession(message.intention, message.durationMinutes);
        await startHeartbeatAlarm();
        if (session && session.endTime) {
          chrome.alarms.create(SESSION_END_ALARM_NAME, { when: session.endTime });
        }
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

  // Track work tab vs distracting tab (Milestone 24)
  const DISTRACTION_SET = new Set(['youtube.com', 'instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com', 'facebook.com', 'netflix.com']);
  if (domain && !domain.startsWith('chrome://') && !domain.startsWith('chrome-extension://')) {
    if (DISTRACTION_SET.has(domain)) {
      setLastDistractingTabId(tabId);
    } else {
      setLastWorkTabId(tabId);
    }
  }

  const title = tab && tab.title ? tab.title : '';
  const completedSession = transitionToDomain(domain, tabId, title);

  if (completedSession) {
    await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
    await logTimelineChunk(completedSession);
    await updateToolbarBadge();
  }

  // Reactive drift watchdog & in-flight trigger during active focus sessions
  try {
    const activeSession = await getActiveFocusSession();
    if (activeSession && activeSession.status === 'active') {
      if (domain && DISTRACTION_SET.has(domain)) {
        // 1. Arm the reactive alarm only if not already ticking (avoids reset on URL change)
        const existingAlarm = await chrome.alarms.get(REACTIVE_DRIFT_ALARM_NAME);
        if (!existingAlarm) {
          chrome.alarms.create(REACTIVE_DRIFT_ALARM_NAME, { delayInMinutes: 1 });
          console.log(`[NudgeThrough] ⚠️ Distraction tab active (${domain}). Reactive drift watchdog armed (1m).`);
        }

        // 2. Immediate in-flight check: If already on a distraction for >= 60s, evaluate immediately!
        const inFlight = getCurrentSession();
        if (inFlight && inFlight.domain && DISTRACTION_SET.has(inFlight.domain)) {
          const inFlightSecs = Math.round((Date.now() - inFlight.startTime) / 1000);
          if (inFlightSecs >= 60) {
            console.log(`[NudgeThrough] 🚨 Distraction sustained for ${inFlightSecs}s. Triggering immediate evaluation!`);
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
