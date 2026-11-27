import { extractDomain } from '../utils/url-parser.js';
import { transitionToDomain, pauseTracking, flushCurrentSession, getCurrentSession, resetCurrentSessionTimer, isCurrentTab } from './tracker.js';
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
  endFocusSession
} from './storage.js';

console.log('[NudgeThrough] Background service worker initialized with Timeline & Focus Engine (V1).');

// Expose helpers to DevTools console for debugging
globalThis.getRecentTimelineChunks = getRecentTimelineChunks;
globalThis.clearTimeline = clearTimeline;
globalThis.startFocusSession = startFocusSession;
globalThis.getActiveFocusSession = getActiveFocusSession;
globalThis.endFocusSession = endFocusSession;

// 60 seconds detection interval supported by Chrome
chrome.idle.setDetectionInterval(60);

// Initialize badge on startup
updateToolbarBadge();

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
  if (tab.active && changeInfo.url) {
    await handleTab(tab);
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

  if (message.type === 'START_FOCUS_SESSION') {
    (async () => {
      try {
        const session = await startFocusSession(message.intention, message.durationMinutes);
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
        sendResponse({ success: true, session });
      } catch (error) {
        console.error('[NudgeThrough] Error ending focus session:', error);
        sendResponse({ success: false, error: error.message });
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
  const completedSession = transitionToDomain(domain, tabId);

  if (completedSession) {
    await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
    await logTimelineChunk(completedSession);
    await updateToolbarBadge();
  }
}
