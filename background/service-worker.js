import { extractDomain } from '../utils/url-parser.js';
import { transitionToDomain, pauseTracking, flushCurrentSession, getCurrentSession, resetCurrentSessionTimer, isCurrentTab } from './tracker.js';
import { recordDomainUsage, getTodayUsage, clearTodayUsage, setCutoffHour, mergeEarlyMorningData } from './storage.js';

console.log('[NudgeThrough] Background service worker initialized with Session Re-unification.');

// 60 seconds detection interval supported by Chrome
chrome.idle.setDetectionInterval(60);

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

  if (message.type === 'RESET_TODAY') {
    (async () => {
      try {
        await clearTodayUsage();
        resetCurrentSessionTimer();
        sendResponse({ success: true });
      } catch (error) {
        console.error('[NudgeThrough] Error resetting today data:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  // Handle Cutoff Change with Session Re-unification (Milestone 11)
  if (message.type === 'UPDATE_CUTOFF') {
    (async () => {
      try {
        const { oldCutoff, newCutoff } = message;
        await mergeEarlyMorningData(oldCutoff, newCutoff);
        await setCutoffHour(newCutoff);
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
  }
}
