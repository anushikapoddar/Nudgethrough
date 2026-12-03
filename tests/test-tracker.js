import assert from 'node:assert';

const mockStorage = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        if (typeof keys === 'string') return { [keys]: mockStorage[keys] };
        if (Array.isArray(keys)) {
          const res = {};
          keys.forEach(k => { res[k] = mockStorage[k]; });
          return res;
        }
        return { ...mockStorage };
      },
      set: async (items) => { Object.assign(mockStorage, items); },
      remove: async (keys) => {
        const arr = Array.isArray(keys) ? keys : [keys];
        arr.forEach(k => delete mockStorage[k]);
      }
    }
  }
};

const {
  MAX_UNFLUSHED_SESSION_SECONDS,
  rehydrateTrackerSession,
  transitionToDomain,
  flushCurrentSession,
  getCurrentSession,
  pauseTracking
} = await import('../background/tracker.js');

const {
  setCutoffHour,
  recordDomainUsage,
  getLogicalDateKeyForTimestamp
} = await import('../background/storage.js');

async function runTests() {
  console.log('🧪 Starting Tracker Sleep-Gap & Cutoff Rollover Tests...\n');

  // Test 1: Discard overnight / multi-hour sleep session on rehydrate
  console.log('Test 1: Rehydrate discards 20h overnight stale session');
  const twentyHoursAgo = Date.now() - (20 * 60 * 60 * 1000);
  mockStorage['active_tracker_session'] = {
    domain: 'chatgpt.com',
    startTime: twentyHoursAgo,
    lastActiveAt: twentyHoursAgo,
    tabId: 101,
    title: 'ChatGPT'
  };

  await rehydrateTrackerSession();
  assert.strictEqual(getCurrentSession(), null, '20h stale session MUST be discarded');
  assert.strictEqual(mockStorage['active_tracker_session'], undefined, 'Stale session key MUST be removed from storage');
  console.log('  ✅ Passed!');

  // Test 2: Rehydrate preserves recent active session (within 5m window)
  console.log('Test 2: Rehydrate preserves recent active session (60s old)');
  const oneMinuteAgo = Date.now() - (60 * 1000);
  mockStorage['active_tracker_session'] = {
    domain: 'github.com',
    startTime: oneMinuteAgo,
    lastActiveAt: oneMinuteAgo,
    tabId: 102,
    title: 'Nudgethrough'
  };

  await rehydrateTrackerSession();
  const active = getCurrentSession();
  assert(active !== null, 'Recent session should be restored');
  assert.strictEqual(active.domain, 'github.com');

  const completed = transitionToDomain('docs.google.com', 103, 'Spec');
  assert(completed !== null && completed.durationSeconds >= 59 && completed.durationSeconds <= 65);
  pauseTracking();
  console.log('  ✅ Passed!');

  // Test 3: Transition/flush discards abnormal >5m sleep gap in memory
  console.log('Test 3: Transition discards abnormal >5m suspend gap');
  const sixHoursAgo = Date.now() - (6 * 60 * 60 * 1000);
  mockStorage['active_tracker_session'] = {
    domain: 'chatgpt.com',
    startTime: sixHoursAgo,
    lastActiveAt: Date.now() - 10000, // simulate Edge case where lastActiveAt was recent but startTime wasn't flushed
    tabId: 104,
    title: 'ChatGPT'
  };
  await rehydrateTrackerSession();
  const sleepFlushed = flushCurrentSession();
  assert.strictEqual(sleepFlushed, null, 'Flush exceeding MAX_UNFLUSHED_SESSION_SECONDS MUST be rejected');
  assert(MAX_UNFLUSHED_SESSION_SECONDS === 300);
  pauseTracking();
  console.log('  ✅ Passed!');

  // Test 4: Cross-3AM boundary stretch splits accurately between yesterday & today
  console.log('Test 4: Cross-3AM stretch splits cleanly into yesterday and today buckets');
  await setCutoffHour(3);
  const dec3At258Am = new Date(2026, 11, 3, 2, 58, 0, 0).getTime(); // Dec 3 02:58:00 AM
  await recordDomainUsage('chatgpt.com', 180, dec3At258Am); // 180s -> ends at 03:01:00 AM

  const yesterdayKey = getLogicalDateKeyForTimestamp(dec3At258Am, 3); // usage_2026-12-02
  const todayKey = getLogicalDateKeyForTimestamp(dec3At258Am + 180 * 1000, 3); // usage_2026-12-03
  assert.strictEqual(yesterdayKey, 'usage_2026-12-02');
  assert.strictEqual(todayKey, 'usage_2026-12-03');
  assert.strictEqual(mockStorage[yesterdayKey]['chatgpt.com'], 120, '2m before 3 AM goes to yesterday');
  assert.strictEqual(mockStorage[todayKey]['chatgpt.com'], 60, '1m after 3 AM goes to today');
  console.log('  ✅ Passed!');

  console.log('\n🎉 ALL TRACKER SLEEP-GAP & ROLLOVER TESTS PASSED SUCCESSFULLY!');
}

runTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
