/**
 * Popup UI Logic for NudgeThrough.
 * Fetches today's usage from chrome.storage.local and renders dynamic stats.
 */

document.addEventListener('DOMContentLoaded', async () => {
  await renderDashboard();
});

/**
 * Returns today's storage key in local YYYY-MM-DD format
 */
function getTodayKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `usage_${year}-${month}-${day}`;
}

/**
 * Main render function
 */
async function renderDashboard() {
  const totalTimeEl = document.getElementById('total-time');
  const todayDateEl = document.getElementById('today-date');
  const siteCountEl = document.getElementById('site-count');
  const usageListEl = document.getElementById('usage-list');
  const emptyStateEl = document.getElementById('empty-state');

  // Set today's date formatted nicely
  const today = new Date();
  todayDateEl.textContent = today.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });

  const key = getTodayKey();
  const result = await chrome.storage.local.get(key);
  /** @type {Record<string, number>} */
  const todayData = result[key] || {};

  // Filter out internal chrome pages if there are web domains present
  const domainEntries = Object.entries(todayData).filter(([domain]) => {
    return !domain.startsWith('chrome://') && !domain.startsWith('chrome-extension://');
  });

  // Calculate total seconds across all valid websites
  const totalSeconds = domainEntries.reduce((sum, [, seconds]) => sum + seconds, 0);

  // If no tracked web activity yet
  if (domainEntries.length === 0 || totalSeconds === 0) {
    emptyStateEl.style.display = 'flex';
    usageListEl.style.display = 'none';
    siteCountEl.textContent = '0 sites';
    totalTimeEl.textContent = '0s';
    return;
  }

  // Hide empty state and show list
  emptyStateEl.style.display = 'none';
  usageListEl.style.display = 'flex';

  // Update total header and count
  totalTimeEl.textContent = formatDuration(totalSeconds);
  siteCountEl.textContent = `${domainEntries.length} ${domainEntries.length === 1 ? 'site' : 'sites'}`;

  // Sort domains descending by time spent
  domainEntries.sort((a, b) => b[1] - a[1]);

  // Clear existing items
  usageListEl.innerHTML = '';

  // Render each domain item
  domainEntries.forEach(([domain, seconds]) => {
    const percentage = totalSeconds > 0 ? Math.round((seconds / totalSeconds) * 100) : 0;

    const item = document.createElement('div');
    item.className = 'usage-item';
    item.innerHTML = `
      <div class="item-top">
        <span class="item-domain" title="${escapeHtml(domain)}">${escapeHtml(domain)}</span>
        <span class="item-time">${formatDuration(seconds)}</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width: ${percentage}%"></div>
      </div>
    `;

    usageListEl.appendChild(item);
  });
}

/**
 * Format total seconds into human-readable strings (e.g. "1h 24m", "4m 12s", "45s")
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatDuration(totalSeconds) {
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m ${seconds}s`;
}

/**
 * Prevent XSS injection when rendering dynamic domain strings
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
