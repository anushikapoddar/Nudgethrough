import { extractDomain } from '../utils/url-parser.js';
import { transitionToDomain, pauseTracking } from './tracker.js';
import { recordDomainUsage } from './storage.js';

console.log('[NudgeThrough] Background service worker initialized with Persistence Layer.');

/**
 * Handle Tab Activation (User clicks on a different tab in the current window)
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
 * Handle URL Navigation within the active tab
 */
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab.active && changeInfo.url) {
    await handleTab(tab);
  }
});

/**
 * Handle Window Focus Changes
 * (User switches to another Chrome window, or clicks away from Chrome entirely)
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
 * Process active tab, notify the tracker, and persist any completed session
 * @param {chrome.tabs.Tab} tab
 */
async function handleTab(tab) {
  const domain = tab && tab.url ? extractDomain(tab.url) : null;
  const completedSession = transitionToDomain(domain);

  if (completedSession) {
    await recordDomainUsage(completedSession.domain, completedSession.durationSeconds);
  }
}
