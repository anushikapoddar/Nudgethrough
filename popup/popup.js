/**
 * Popup UI Logic for NudgeThrough (Milestone 16: Focus Session UI & State Machine).
 */

import { getAppName, extractDomain } from '../utils/url-parser.js';
import { 
  getUserCategoryOverrides, 
  setUserCategoryOverride, 
  removeUserCategoryOverride 
} from '../background/storage.js';

let refreshInterval = null;
let currentCutoff = 4;
let selectedDurationMinutes = 25;

document.addEventListener('DOMContentLoaded', async () => {
  // Wire up AI Settings Drawer (Milestone 18)
  await initSettingsUI();

  // Wire up Focus Session controls (Milestone 16)
  initFocusSessionUI();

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
  await updateFocusUI();
  await updateDashboard();

  // Tick live every 1 second while popup is open
  refreshInterval = setInterval(async () => {
    await updateFocusUI();
    await updateDashboard();
  }, 1000);
});

// Clean up timer when window unloads
window.addEventListener('unload', () => {
  if (refreshInterval) {
    clearInterval(refreshInterval);
  }
});

/**
 * Initializes listeners and state for AI Settings Drawer (Milestone 18)
 */
async function initSettingsUI() {
  const settingsBtn = document.getElementById('settings-btn');
  const drawerEl = document.getElementById('settings-drawer');
  const closeBtn = document.getElementById('close-settings-btn');
  const providerSelect = document.getElementById('ai-provider-select');
  const keyInput = document.getElementById('ai-key-input');
  const toggleEyeBtn = document.getElementById('toggle-eye-btn');
  const testKeyBtn = document.getElementById('test-key-btn');
  const saveBtn = document.getElementById('save-settings-btn');
  const feedbackEl = document.getElementById('test-feedback');
  const getKeyLink = document.getElementById('get-key-link');
  const settingsDot = document.getElementById('settings-dot');
  const localBanner = document.getElementById('local-engine-banner');
  const cloudKeySection = document.getElementById('cloud-key-section');

  if (!settingsBtn || !drawerEl) return;

  // Helper to update UI based on selected engine
  const applyProviderVisibility = (provider) => {
    if (provider === 'local') {
      if (localBanner) localBanner.style.display = 'flex';
      if (cloudKeySection) cloudKeySection.style.display = 'none';
      if (testKeyBtn) testKeyBtn.style.display = 'none';
      if (settingsDot) settingsDot.style.display = 'block';
    } else {
      if (localBanner) localBanner.style.display = 'none';
      if (cloudKeySection) cloudKeySection.style.display = 'flex';
      if (testKeyBtn) testKeyBtn.style.display = 'inline-block';
      if (settingsDot) {
        settingsDot.style.display = (keyInput && keyInput.value.trim()) ? 'block' : 'none';
      }

      if (getKeyLink) {
        if (provider === 'gemini') {
          getKeyLink.href = 'https://aistudio.google.com/app/apikey';
          getKeyLink.textContent = 'Get Free Gemini Key ↗';
        } else {
          getKeyLink.href = 'https://platform.openai.com/api-keys';
          getKeyLink.textContent = 'Get OpenAI Key ↗';
        }
      }
    }
  };

  // Helper to show feedback banner
  const showFeedback = (text, type = 'info') => {
    if (!feedbackEl) return;
    feedbackEl.textContent = text;
    feedbackEl.className = `test-feedback is-${type}`;
    feedbackEl.style.display = 'block';
  };

  // 1. Load initial saved config
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_AI_CONFIG' });
    const config = response && response.config ? response.config : null;

    if (config) {
      const activeProvider = config.provider || 'local';
      if (providerSelect) {
        providerSelect.value = activeProvider;
      }
      if (keyInput && config.apiKey) {
        keyInput.value = config.apiKey;
      }
      applyProviderVisibility(activeProvider);
    } else {
      applyProviderVisibility('local');
    }
  } catch (error) {
    console.debug('[NudgeThrough] Loading initial AI config:', error);
    applyProviderVisibility('local');
  }

  // 2. Toggle drawer open/close
  settingsBtn.addEventListener('click', () => {
    const isClosed = drawerEl.style.display === 'none' || drawerEl.style.display === '';
    drawerEl.style.display = isClosed ? 'flex' : 'none';
    if (feedbackEl) feedbackEl.style.display = 'none';
    if (isClosed) {
      renderOverridesList();
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      drawerEl.style.display = 'none';
    });
  }

  // 3. Provider changed
  if (providerSelect) {
    providerSelect.addEventListener('change', (e) => {
      applyProviderVisibility(e.target.value);
      if (feedbackEl) feedbackEl.style.display = 'none';
    });
  }

  // 4. Toggle password visibility
  if (toggleEyeBtn && keyInput) {
    toggleEyeBtn.addEventListener('click', () => {
      const isPassword = keyInput.type === 'password';
      keyInput.type = isPassword ? 'text' : 'password';
      toggleEyeBtn.textContent = isPassword ? 'Hide' : 'Show';
    });
  }

  // 5. Test Key Connection
  if (testKeyBtn) {
    testKeyBtn.addEventListener('click', async () => {
      const provider = providerSelect ? providerSelect.value : 'gemini';
      const apiKey = keyInput ? keyInput.value.trim() : '';

      if (!apiKey) {
        showFeedback('Please enter an API key first.', 'error');
        keyInput?.focus();
        return;
      }

      showFeedback(`Testing connection to ${provider}...`, 'loading');
      testKeyBtn.disabled = true;

      try {
        const result = await chrome.runtime.sendMessage({
          type: 'TEST_AI_KEY',
          provider,
          apiKey
        });

        if (result && result.success) {
          showFeedback(result.message || 'Connected successfully!', 'success');
          if (settingsDot) settingsDot.style.display = 'block';
        } else {
          showFeedback(result?.message || 'Connection failed. Check your key.', 'error');
        }
      } catch (err) {
        showFeedback(`Error: ${err.message}`, 'error');
      } finally {
        testKeyBtn.disabled = false;
      }
    });
  }

  // 6. Save Settings
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const provider = providerSelect ? providerSelect.value : 'local';
      const apiKey = keyInput ? keyInput.value.trim() : '';

      try {
        await chrome.runtime.sendMessage({
          type: 'SAVE_AI_CONFIG',
          config: {
            provider,
            apiKey: provider === 'local' ? '' : apiKey,
            isValidated: provider === 'local' ? true : false
          }
        });

        showFeedback(provider === 'local' ? 'On-Device AI active!' : 'Settings saved successfully!', 'success');
        if (settingsDot) {
          settingsDot.style.display = 'block';
        }

        setTimeout(() => {
          drawerEl.style.display = 'none';
        }, 600);
      } catch (err) {
        showFeedback(`Failed to save: ${err.message}`, 'error');
      }
    });
  }

  // 7. Initialize Custom Site Category Overrides Manager (Milestone 28)
  initCategoryOverridesUI();
}

/**
 * Renders the active custom category overrides in the settings drawer.
 */
async function renderOverridesList() {
  const listEl = document.getElementById('overrides-list');
  if (!listEl) return;

  const overrides = await getUserCategoryOverrides();
  const entries = Object.entries(overrides);

  if (entries.length === 0) {
    listEl.innerHTML = '<span class="overrides-empty">No custom overrides yet. Default taxonomy active.</span>';
    return;
  }

  listEl.innerHTML = '';
  entries.forEach(([dom, cat]) => {
    const item = document.createElement('div');
    item.className = 'override-item';
    item.innerHTML = `
      <div class="override-item-left">
        <span class="override-domain-name" title="${escapeHtml(dom)}">${escapeHtml(dom)}</span>
        <span class="override-cat-tag">${escapeHtml(cat)}</span>
      </div>
      <button type="button" class="remove-override-btn" data-domain="${escapeHtml(dom)}" title="Reset to default">&times;</button>
    `;

    const removeBtn = item.querySelector('.remove-override-btn');
    if (removeBtn) {
      removeBtn.addEventListener('click', async () => {
        await removeUserCategoryOverride(dom);
        await renderOverridesList();
      });
    }

    listEl.appendChild(item);
  });
}

/**
 * Initializes listeners for adding and removing category overrides in settings drawer.
 */
function initCategoryOverridesUI() {
  const addBtn = document.getElementById('add-override-btn');
  const domainInput = document.getElementById('override-domain-input');
  const catSelect = document.getElementById('override-category-select');

  if (!addBtn || !domainInput || !catSelect) return;

  const handleAdd = async () => {
    let raw = domainInput.value.trim().toLowerCase();
    if (!raw) return;

    // Clean if URL was pasted
    if (raw.includes('://')) {
      raw = extractDomain(raw) || raw;
    }
    raw = raw.replace(/^www\./, '');

    const cat = catSelect.value;
    await setUserCategoryOverride(raw, cat);
    domainInput.value = '';
    await renderOverridesList();
  };

  addBtn.addEventListener('click', handleAdd);
  domainInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAdd();
    }
  });

  renderOverridesList();
}

/**
 * Initializes listeners for Focus Session Launcher and Active View
 */
function initFocusSessionUI() {
  const launcherEl = document.getElementById('focus-launcher');
  const inputEl = document.getElementById('focus-intention-input');
  const startBtn = document.getElementById('start-focus-btn');
  const endBtn = document.getElementById('end-focus-btn');
  const presetPills = document.querySelectorAll('.preset-pill[data-mins]');
  const customPill = document.getElementById('custom-pill');
  const customWrapper = document.getElementById('custom-input-wrapper');
  const customInput = document.getElementById('custom-duration-input');

  // Preset pills (25m, 45m, 60m)
  presetPills.forEach(pill => {
    pill.addEventListener('click', () => {
      presetPills.forEach(p => p.classList.remove('active'));
      if (customPill) customPill.classList.remove('active');
      if (customWrapper) customWrapper.style.display = 'none';
      if (customPill) customPill.style.display = 'inline-block';

      pill.classList.add('active');
      selectedDurationMinutes = parseInt(pill.dataset.mins, 10) || 25;
    });
  });

  // Custom Duration Pill
  if (customPill && customWrapper && customInput) {
    customPill.addEventListener('click', () => {
      presetPills.forEach(p => p.classList.remove('active'));
      customPill.style.display = 'none';
      customWrapper.style.display = 'inline-flex';
      customInput.focus();
      customInput.select();

      const val = parseInt(customInput.value, 10);
      selectedDurationMinutes = !isNaN(val) && val > 0 ? val : 30;
    });

    customInput.addEventListener('input', () => {
      const val = parseInt(customInput.value, 10);
      if (!isNaN(val) && val > 0) {
        selectedDurationMinutes = Math.min(300, val);
      }
    });

    customInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerStart();
      }
    });
  }

  // Start Session handler
  const triggerStart = async () => {
    const intention = (inputEl.value || '').trim();
    if (!intention) {
      inputEl.classList.add('input-error');
      inputEl.focus();
      setTimeout(() => inputEl.classList.remove('input-error'), 600);
      return;
    }

    try {
      await chrome.runtime.sendMessage({
        type: 'START_FOCUS_SESSION',
        intention,
        durationMinutes: selectedDurationMinutes
      });
      inputEl.value = '';
      await updateFocusUI();
    } catch (error) {
      console.error('[NudgeThrough] Failed to start focus session:', error);
    }
  };

  if (startBtn) {
    startBtn.addEventListener('click', triggerStart);
  }

  if (inputEl) {
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerStart();
      }
    });
  }

  const finishBtn = document.getElementById('finish-focus-btn');
  const dismissDebriefBtn = document.getElementById('dismiss-debrief-btn');
  const newSessionBtn = document.getElementById('new-session-btn');

  // Finish session handler -> Triggers debrief
  if (finishBtn) {
    finishBtn.addEventListener('click', async () => {
      try {
        console.log('[NudgeThrough] 🏁 Finishing focus session to view debrief...');
        const res = await chrome.runtime.sendMessage({
          type: 'END_FOCUS_SESSION',
          status: 'completed'
        });
        console.log('[NudgeThrough] Focus session ended:', res);
        await updateFocusUI();
      } catch (error) {
        console.error('[NudgeThrough] Failed to finish focus session:', error);
      }
    });
  }

  // Cancel / End early
  if (endBtn) {
    endBtn.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({
          type: 'END_FOCUS_SESSION',
          status: 'cancelled'
        });
        await updateFocusUI();
      } catch (error) {
        console.error('[NudgeThrough] Failed to end focus session:', error);
      }
    });
  }

  // Dismiss Debrief
  const dismissDebrief = async () => {
    try {
      await chrome.runtime.sendMessage({ type: 'CLEAR_LAST_DEBRIEF' });
      await updateFocusUI();
    } catch (err) {
      console.error('[NudgeThrough] Failed to clear debrief:', err);
    }
  };

  if (dismissDebriefBtn) dismissDebriefBtn.addEventListener('click', dismissDebrief);
  if (newSessionBtn) newSessionBtn.addEventListener('click', dismissDebrief);
}

/**
 * Syncs the Focus Session UI with background storage state.
 * Ticks live countdown when active or restores launcher when idle.
 */
async function updateFocusUI() {
  const launcherEl = document.getElementById('focus-launcher');
  const activeCardEl = document.getElementById('focus-active-card');
  const debriefCardEl = document.getElementById('focus-debrief-card');
  const activeIntentionEl = document.getElementById('focus-active-intention');
  const countdownEl = document.getElementById('focus-countdown');
  const durationTagEl = document.getElementById('focus-duration-tag');
  const progressFillEl = document.getElementById('focus-progress-fill');

  // Debrief elements
  const debriefIntentionEl = document.getElementById('debrief-intention');
  const debriefScoreEl = document.getElementById('debrief-score-value');
  const debriefFocusedEl = document.getElementById('debrief-focused-time');
  const debriefDistractedEl = document.getElementById('debrief-distracted-time');
  const debriefDurationEl = document.getElementById('debrief-duration');
  const debriefFeedbackEl = document.getElementById('debrief-feedback');

  if (!launcherEl || !activeCardEl || !debriefCardEl) return;

  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_FOCUS_SESSION' });
    const session = response && response.session;

    if (session && session.status === 'active') {
      launcherEl.style.display = 'none';
      debriefCardEl.style.display = 'none';
      activeCardEl.style.display = 'flex';

      activeIntentionEl.textContent = session.intention;
      durationTagEl.textContent = `${session.targetDurationMinutes}m goal`;

      const now = Date.now();
      const remainingMs = session.endTime - now;
      const totalMs = session.endTime - session.startTime;
      const elapsedMs = Math.max(0, now - session.startTime);
      const progressPct = Math.min(100, Math.max(0, (elapsedMs / totalMs) * 100));

      progressFillEl.style.width = `${progressPct}%`;

      if (remainingMs <= 0) {
        countdownEl.textContent = 'Goal Reached!';
        countdownEl.classList.add('is-expired');
        progressFillEl.style.width = '100%';

        // Automatically complete the session and transition to the debrief card!
        try {
          await chrome.runtime.sendMessage({
            type: 'END_FOCUS_SESSION',
            status: 'completed'
          });
          await updateFocusUI();
        } catch (autoErr) {
          console.debug('[NudgeThrough] Auto-completing session error:', autoErr);
        }
        return;
      } else {
        countdownEl.classList.remove('is-expired');
        const remainingSecs = Math.ceil(remainingMs / 1000);
        const mins = Math.floor(remainingSecs / 60);
        const secs = remainingSecs % 60;
        countdownEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      }
      return;
    }

    // No active session: Check if a completed debrief is waiting
    const debriefResponse = await chrome.runtime.sendMessage({ type: 'GET_LAST_DEBRIEF' });
    const debrief = debriefResponse && debriefResponse.debrief;

    if (debrief) {
      launcherEl.style.display = 'none';
      activeCardEl.style.display = 'none';
      debriefCardEl.style.display = 'flex';

      if (debriefIntentionEl) debriefIntentionEl.textContent = `Session Complete: "${debrief.intention}"`;
      if (debriefScoreEl) debriefScoreEl.textContent = `${debrief.focusScore}% FLOW`;
      if (debriefFocusedEl) debriefFocusedEl.textContent = `${debrief.focusedMinutes || 0}m`;
      if (debriefDistractedEl) debriefDistractedEl.textContent = `${debrief.distractedMinutes || 0}m`;
      if (debriefDurationEl) debriefDurationEl.textContent = `${debrief.actualDurationMinutes || 1}m`;
      if (debriefFeedbackEl) debriefFeedbackEl.textContent = debrief.debriefFeedback || 'Great work!';
      console.log('[NudgeThrough] 📊 Displaying Session Debrief Card:', debrief);
      return;
    }

    // Default: Show Launcher
    launcherEl.style.display = 'flex';
    activeCardEl.style.display = 'none';
    debriefCardEl.style.display = 'none';
  } catch (error) {
    console.debug('[NudgeThrough] Syncing focus session state:', error);
  }
}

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

  // Render list
  usageListEl.innerHTML = '';

  domainEntries.forEach(([domain, seconds]) => {
    const percentage = totalSeconds > 0 ? Math.round((seconds / totalSeconds) * 100) : 0;
    const isCurrentlyActive = domain === activeDomain;
    const faviconUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`;
    const appName = getAppName(domain);
    const displayName = appName !== domain ? appName : domain;
    const subHint = appName !== domain ? ` <span class="item-subhint">(${escapeHtml(domain)})</span>` : '';

    const item = document.createElement('div');
    item.className = `usage-item ${isCurrentlyActive ? 'is-active' : ''}`;
    item.innerHTML = `
      <div class="item-top">
        <div class="item-left">
          <img class="site-favicon" src="${faviconUrl}" alt="" loading="lazy">
          <span class="item-domain" title="${escapeHtml(domain)}">${escapeHtml(displayName)}${subHint}</span>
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
