import { extractDomain } from '../utils/url-parser.js';
import { transitionToDomain, pauseTracking } from './tracker.js';

console.log('[NudgeThrough] Background service worker initialized with Time Tracking Engine.');

/**
 * Handle Tab Activation (User clicks on a different tab in the current window)
 */
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    handleTab(tab);
  } catch (error) {
    console.error('[NudgeThrough] Error handling tab activation:', error);
  }
});

/**
 * Handle URL Navigation within the active tab
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Only process if the tab is active in its window and its URL has finished changing
  if (tab.active && changeInfo.url) {
    handleTab(tab);
  }
});

/**
 * Handle Window Focus Changes
 * (User switches to another Chrome window, or clicks away from Chrome entirely)
 */
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // User left Chrome (switched to Slack, VS Code, Desktop, etc.)
    console.log('[NudgeThrough] 🪟 Chrome window lost focus (user left browser).');
    pauseTracking();
  } else {
    // User returned to a Chrome window -> find its currently active tab
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, windowId });
      if (activeTab) {
        console.log('[NudgeThrough] 🪟 Chrome window gained focus.');
        handleTab(activeTab);
      }
    } catch (error) {
      console.error('[NudgeThrough] Error on window focus change:', error);
    }
  }
});

/**
 * Process active tab and notify the tracker
 * @param {chrome.tabs.Tab} tab
 */
function handleTab(tab) {
  if (!tab || !tab.url) {
    transitionToDomain(null);
    return;
  }

  const domain = extractDomain(tab.url);
  transitionToDomain(domain);
}
