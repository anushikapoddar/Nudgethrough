import assert from 'node:assert';
import { STANDARD_CATEGORIES, CURATED_CATEGORIES, lookupCuratedCategory } from '../utils/categories.js';

// Setup minimal chrome mock for storage.js
const mockStorage = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        if (typeof keys === 'string') {
          return { [keys]: mockStorage[keys] };
        }
        if (Array.isArray(keys)) {
          const res = {};
          keys.forEach(k => { res[k] = mockStorage[k]; });
          return res;
        }
        return { ...mockStorage };
      },
      set: async (items) => {
        Object.assign(mockStorage, items);
      },
      remove: async (keys) => {
        const arr = Array.isArray(keys) ? keys : [keys];
        arr.forEach(k => delete mockStorage[k]);
      }
    }
  }
};

const {
  getUserCategoryOverrides,
  setUserCategoryOverride,
  removeUserCategoryOverride,
  getCachedSiteCategories,
  saveCachedSiteCategory,
  getSiteCategory,
  getNudgeDeliveryMode,
  setNudgeDeliveryMode
} = await import('../background/storage.js');

const {
  normalizeCategory,
  classifyUnknownSite
} = await import('../utils/ai-client.js');

async function runTests() {
  console.log('🧪 Starting Milestone 26 Taxonomy & Classifier Tests...\n');

  // Test 1: Taxonomy definitions
  console.log('Test 1: STANDARD_CATEGORIES contains core taxonomy');
  assert(STANDARD_CATEGORIES.includes('Video'));
  assert(STANDARD_CATEGORIES.includes('Social'));
  assert(STANDARD_CATEGORIES.includes('Docs'));
  assert(STANDARD_CATEGORIES.includes('Coding'));
  assert(STANDARD_CATEGORIES.includes('Email'));
  assert(STANDARD_CATEGORIES.includes('Shopping'));
  assert(STANDARD_CATEGORIES.includes('Reference'));
  console.log('  ✅ Passed!');

  // Test 2: Curated offline lookups
  console.log('Test 2: Curated offline dictionary lookups');
  assert.strictEqual(lookupCuratedCategory('youtube.com'), 'Video');
  assert.strictEqual(lookupCuratedCategory('instagram.com'), 'Social');
  assert.strictEqual(lookupCuratedCategory('Google Docs'), 'Docs');
  assert.strictEqual(lookupCuratedCategory('docs.google.com'), 'Docs');
  assert.strictEqual(lookupCuratedCategory('github.com'), 'Coding');
  assert.strictEqual(lookupCuratedCategory('Gmail'), 'Email');
  assert.strictEqual(lookupCuratedCategory('mail.google.com'), 'Email');
  assert.strictEqual(lookupCuratedCategory('slack.com'), 'Communication');
  assert.strictEqual(lookupCuratedCategory('amazon.com'), 'Shopping');
  assert.strictEqual(lookupCuratedCategory('wikipedia.org'), 'Reference');
  assert.strictEqual(lookupCuratedCategory('unknown-obscure-site.xyz'), null);
  console.log('  ✅ Passed!');

  // Test 3: 3-Tier Precedence in getSiteCategory
  console.log('Test 3: 3-Tier Precedence Hierarchy');
  // (a) Curated default
  assert.strictEqual(await getSiteCategory('youtube.com'), 'Video');

  // (b) User override takes precedence over curated
  await setUserCategoryOverride('youtube.com', 'Docs');
  assert.strictEqual(await getSiteCategory('youtube.com'), 'Docs');

  // (c) User override removed reverts back to curated
  await removeUserCategoryOverride('youtube.com');
  assert.strictEqual(await getSiteCategory('youtube.com'), 'Video');

  // (d) Cached model result for unknown site
  assert.strictEqual(await getSiteCategory('custom-forum.net'), null);
  await saveCachedSiteCategory('custom-forum.net', 'Social');
  assert.strictEqual(await getSiteCategory('custom-forum.net'), 'Social');

  // (e) User override beats cached model result
  await setUserCategoryOverride('custom-forum.net', 'Coding');
  assert.strictEqual(await getSiteCategory('custom-forum.net'), 'Coding');
  console.log('  ✅ Passed!');

  // Test 4: Category normalization & alias mapping
  console.log('Test 4: Category Normalization');
  assert.strictEqual(normalizeCategory('video'), 'Video');
  assert.strictEqual(normalizeCategory('streaming video'), 'Video');
  assert.strictEqual(normalizeCategory('social media'), 'Social');
  assert.strictEqual(normalizeCategory('software development'), 'Coding');
  assert.strictEqual(normalizeCategory('online store'), 'Shopping');
  assert.strictEqual(normalizeCategory('completely bizarre unknown label'), 'Other');
  console.log('  ✅ Passed!');

  // Test 5: Single-shot classification & permanent cache for unknown site
  console.log('Test 5: Single-shot classifier for unknown site');
  const classified = await classifyUnknownSite('learn-rust.org', 'Rust Programming Course');
  assert.strictEqual(classified, 'Other'); // No AI API keys in test environment -> falls back safely to 'Other'
  
  // Verify it got cached in storage
  const cachedMap = await getCachedSiteCategories();
  assert.strictEqual(cachedMap['learn-rust.org'], 'Other');
  console.log('  ✅ Passed!');

  // Test 6: Milestone 32 Nudge Delivery Mode Storage Preference
  console.log('Test 6: Milestone 32 Nudge Delivery Mode storage preference');
  const defaultMode = await getNudgeDeliveryMode();
  assert.strictEqual(defaultMode, 'in_page', 'Default delivery mode must be in_page (floating banner)');

  await setNudgeDeliveryMode('desktop');
  const desktopMode = await getNudgeDeliveryMode();
  assert.strictEqual(desktopMode, 'desktop', 'Must persist desktop mode');

  await setNudgeDeliveryMode('both');
  const bothMode = await getNudgeDeliveryMode();
  assert.strictEqual(bothMode, 'both', 'Must persist both mode');

  await setNudgeDeliveryMode('invalid_mode');
  const fallbackMode = await getNudgeDeliveryMode();
  assert.strictEqual(fallbackMode, 'in_page', 'Invalid mode must safely fallback to in_page');
  console.log('  ✅ Passed!');

  console.log('\n🎉 ALL TESTS (INCLUDING MILESTONE 32 DELIVERY MODE) PASSED SUCCESSFULLY!');
}

runTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
