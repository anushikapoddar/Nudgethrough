import { extractDomain } from '../utils/url-parser.js';

console.log('[NudgeThrough] Background service worker initialized.');

/**
 * Handle Tab Activation (User clicks on a different tab in the current window)
 */
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    handleTabChange(tab);
  } catch (error) {
    console.error('[NudgeThrough] Error fetching active tab:', error);
  }
});

/**
 * Handle URL Navigation within the active tab
 * (e.g. user stays on tab 3, but types a new address and presses Enter)
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Only process if the tab is active in its window and its URL has changed
  if (tab.active && changeInfo.url) {
    handleTabChange(tab);
  }
});

/**
 * Common handler to process and log active tab changes
 * @param {chrome.tabs.Tab} tab
 */
function handleTabChange(tab) {
  if (!tab || !tab.url) return;

  const domain = extractDomain(tab.url);

  if (domain) {
    console.log(`[NudgeThrough] 🌐 Active Domain: ${domain} (Tab ID: ${tab.id})`);
  } else {
    console.log(`[NudgeThrough] ⚪ Non-tracked page: ${tab.url}`);
  }
}
