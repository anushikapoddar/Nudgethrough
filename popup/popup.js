/**
 * Popup UI Logic for NudgeThrough (Milestone 11: Real-Time Session Re-unification).
 */

let refreshInterval = null;
let currentCutoff = 4;
let isExpanded = false;

document.addEventListener('DOMContentLoaded', async () => {
  // Wire up the Reset Today button
  const resetBtn = document.getElementById('reset-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', handleResetToday);
  }

  // Initialize and wire up Cutoff Hour Select
  const cutoffSelect = document.getElementById('cutoff-select');
  if (cutoffSelect) {
    const saved = await chrome.storage.local.get('settings_cutoffHour');
    currentCutoff = typeof saved.settings_cutoffHour === 'number' ? saved.settings_cutoffHour : 4;
    cutoffSelect.value = String(currentCutoff);

    cutoffSelect.addEventListener('change', async (e) => {
      const newCutoff = parseInt(e.target.value, 10);
      const oldCutoff = currentCutoff;
      currentCutoff = newCutoff;

      // Ask background to re-unify sessions if extending night on the fly!
      try {
        await chrome.runtime.sendMessage({
          type: 'UPDATE_CUTOFF',
          oldCutoff,
          newCutoff
        });
      } catch {
        // Fallback save directly
        await chrome.storage.local.set({ settings_cutoffHour: newCutoff });
      }

      await updateDashboard();
    });
  }

  // Initial render immediately
  await updateDashboard();

  // Tick live every 1 second while popup is open
  refreshInterval = setInterval(updateDashboard, 1000);
});

// Clean up timer when window unloads
window.addEventListener('unload', () => {
  if (refreshInterval) {
    clearInterval(refreshInterval);
  }
});

/**
 * Handle Reset Today's Data
 */
async function handleResetToday() {
  const confirmed = confirm("Are you sure you want to reset today's browsing data?");
  if (!confirmed) return;

  try {
    const response = await chrome.runtime.sendMessage({ type: 'RESET_TODAY' });
    if (response && response.success) {
      await updateDashboard();
    }
  } catch (error) {
    console.error('[NudgeThrough] Failed to reset data:', error);
  }
}

/**
 * Returns today's storage key in local YYYY-MM-DD format respecting user's cutoff hour
 */
async function getLogicalDateKey() {
  const saved = await chrome.storage.local.get('settings_cutoffHour');
  const cutoff = typeof saved.settings_cutoffHour === 'number' ? saved.settings_cutoffHour : 4;
  const now = new Date();

  // If local time is before the cutoff hour, treat it as yesterday's session!
  if (now.getHours() < cutoff) {
    now.setDate(now.getDate() - 1);
  }

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return {
    key: `usage_${year}-${month}-${day}`,
    logicalDate: now
  };
}

/**
 * Fetches latest data via Message Passing (or fallback to storage) and updates DOM
 */
async function updateDashboard() {
  const totalTimeEl = document.getElementById('total-time');
  const todayDateEl = document.getElementById('today-date');
  const siteCountEl = document.getElementById('site-count');
  const usageListEl = document.getElementById('usage-list');
  const emptyStateEl = document.getElementById('empty-state');

  // Format logical date
  const { key, logicalDate } = await getLogicalDateKey();
  todayDateEl.textContent = logicalDate.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });

  let todayData = {};
  let activeDomain = null;

  try {
    // Ask background service worker for live in-flight data
    const response = await chrome.runtime.sendMessage({ type: 'GET_LIVE_USAGE' });
    if (response && response.success) {
      todayData = response.todayUsage || {};
      activeDomain = response.activeDomain || null;
    } else {
      throw new Error('Background response not successful');
    }
  } catch {
    // Fallback: Read directly from chrome.storage.local
    const result = await chrome.storage.local.get(key);
    todayData = result[key] || {};
  }

  // Filter out internal chrome pages
  const domainEntries = Object.entries(todayData).filter(([domain]) => {
    return !domain.startsWith('chrome://') && !domain.startsWith('chrome-extension://');
  });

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

  // Update hero total & site count
  totalTimeEl.textContent = formatDuration(totalSeconds);
  siteCountEl.textContent = `${domainEntries.length} ${domainEntries.length === 1 ? 'site' : 'sites'}`;

  // Sort domains descending by time spent
  domainEntries.sort((a, b) => b[1] - a[1]);

  // Determine visible entries based on expanded state
  const visibleEntries = isExpanded ? domainEntries : domainEntries.slice(0, 5);

  // Render list
  usageListEl.innerHTML = '';

  visibleEntries.forEach(([domain, seconds]) => {
    const percentage = totalSeconds > 0 ? Math.round((seconds / totalSeconds) * 100) : 0;
    const isCurrentlyActive = domain === activeDomain;
    const faviconUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`;

    const item = document.createElement('div');
    item.className = `usage-item ${isCurrentlyActive ? 'is-active' : ''}`;
    item.innerHTML = `
      <div class="item-top">
        <div class="item-left">
          <img class="site-favicon" src="${faviconUrl}" alt="" loading="lazy">
          <span class="item-domain" title="${escapeHtml(domain)}">${escapeHtml(domain)}</span>
          ${isCurrentlyActive ? '<span class="active-badge">Active</span>' : ''}
        </div>
        <div class="item-right">
          <span class="item-time ${isCurrentlyActive ? 'active-timer' : ''}">${formatDuration(seconds)}</span>
          <span class="item-percentage">${percentage}%</span>
        </div>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${isCurrentlyActive ? 'active-fill' : ''}" style="width: ${percentage}%"></div>
      </div>
    `;

    // Gracefully hide broken favicons without violating Chrome Content Security Policy
    const faviconImg = item.querySelector('.site-favicon');
    if (faviconImg) {
      faviconImg.addEventListener('error', () => {
        faviconImg.style.display = 'none';
      });
    }

    usageListEl.appendChild(item);
  });

  // Add "Show More / Show Less" toggle if more than 5 websites
  if (domainEntries.length > 5) {
    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'toggle-expand-btn';
    const remainingCount = domainEntries.length - 5;
    toggleBtn.textContent = isExpanded ? 'Show less ▴' : `Show ${remainingCount} more sites ▾`;
    toggleBtn.addEventListener('click', () => {
      isExpanded = !isExpanded;
      updateDashboard();
    });
    usageListEl.appendChild(toggleBtn);
  }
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
