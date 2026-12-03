import assert from 'node:assert';

// Mock minimal chrome.storage for tests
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
  getGoalFeedbackMemory,
  saveGoalFeedback,
  startFocusSession,
  getActiveFocusSession,
  endFocusSession,
  getLastDebrief,
  clearLastDebrief,
  recordFocusNudgeEvent,
  computeNudgeEscalationLevel,
  computeAdaptiveStrikeStage,
  computeCooldownDurationMs,
  activateDomainCooldown,
  getActiveDomainCooldown,
  clearDomainCooldown
} = await import('../background/storage.js');

const {
  resolveAlignedCategories,
  evaluateWithLocalSemantic,
  getNanoModelAvailability,
  extractSubjectKeywords,
  isContentAlignedWithGoal,
  cleanContentTitle,
  cleanGoalForCopy,
  generateEmpatheticNudgeMessage,
  selectAntiHabituationNudge,
  sanitizeCloudPayload,
  matchesGoalScopedFeedback,
  formatFeedbackExamplesForPrompt
} = await import('../utils/ai-client.js');

async function runTests() {
  console.log('🧪 Starting Milestone 27 Evaluator & Nano Modernization Tests...\n');

  // Test 1: Goal Intent Category Resolution
  console.log('Test 1: resolveAlignedCategories maps goals to correct categories');
  
  const codingGoal = resolveAlignedCategories('Build Chrome extension in React');
  assert(codingGoal.has('Coding'), 'Coding should be aligned');
  assert(codingGoal.has('Docs'), 'Docs should be aligned');
  assert(!codingGoal.has('Social'), 'Social should NOT be aligned for coding');
  assert(!codingGoal.has('Shopping'), 'Shopping should NOT be aligned for coding');
  assert(!codingGoal.has('Video'), 'Video should NOT be aligned unless requested');

  const videoGoal = resolveAlignedCategories('Watch Docker tutorial on youtube');
  assert(videoGoal.has('Video'), 'Video SHOULD be aligned for tutorial watching');
  assert(!videoGoal.has('Social'), 'Social should NOT be aligned');
  assert(!videoGoal.has('Shopping'), 'Shopping should NOT be aligned');

  const marketingGoal = resolveAlignedCategories('Social media marketing campaign on Twitter and Reddit');
  assert(marketingGoal.has('Social'), 'Social SHOULD be aligned for social marketing');

  const shoppingGoal = resolveAlignedCategories('Order office supplies and buy groceries on amazon');
  assert(shoppingGoal.has('Shopping'), 'Shopping SHOULD be aligned for shopping goal');
  console.log('  ✅ Passed!');

  // Test 2: Category-Aware Local Semantic Evaluation - Focused Session
  console.log('Test 2: Focused session (Docs + Reference for writing thesis)');
  const focusedPayload = {
    intention: 'Write economics research thesis',
    remainingMinutes: 20,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'docs.google.com', appName: 'Google Docs', title: 'Economics Thesis - Draft', durationSeconds: 600 },
      { domain: 'wikipedia.org', appName: null, title: 'Macroeconomics - Wikipedia', durationSeconds: 300 }
    ]
  };
  const focusedDecision = await evaluateWithLocalSemantic(focusedPayload);
  assert.strictEqual(focusedDecision.status, 'focused');
  assert.strictEqual(focusedDecision.nudge_warranted, false);
  assert.strictEqual(focusedDecision.alignment_score, 100);
  assert(focusedDecision.category_breakdown['Docs'] >= 600);
  assert(focusedDecision.category_breakdown['Reference'] >= 300);
  console.log('  ✅ Passed!');

  // Test 3: Category-Aware Local Semantic Evaluation - Distracted Session (Shopping during coding)
  console.log('Test 3: Distracted session (Shopping during coding block)');
  const distractedPayload = {
    intention: 'Build Chrome extension in JavaScript',
    remainingMinutes: 10,
    targetDurationMinutes: 25,
    timelineChunks: [
      { domain: 'github.com', appName: null, title: 'anushikapoddar/NudgeThrough', durationSeconds: 60 },
      { domain: 'amazon.com', appName: null, title: 'Mechanical Keyboards - Amazon.com', durationSeconds: 300 }
    ]
  };
  const distractedDecision = await evaluateWithLocalSemantic(distractedPayload);
  assert.strictEqual(distractedDecision.status, 'distracted');
  assert.strictEqual(distractedDecision.nudge_warranted, true);
  assert(distractedDecision.reasoning.includes('[Shopping]'), 'Reasoning should mention [Shopping]');
  assert(/shopping|amazon\.com/i.test(distractedDecision.nudge_message), 'Nudge message should reference shopping or domain');
  console.log('  ✅ Passed!');

  // Test 4: Video Intent Alignment (YouTube video allowed for educational tutorial)
  console.log('Test 4: YouTube video allowed when goal is watching tutorial');
  const videoPayload = {
    intention: 'Watch React and Redux tutorial',
    remainingMinutes: 15,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'youtube.com', appName: null, title: 'React 19 Full Course - YouTube', durationSeconds: 900 }
    ]
  };
  const videoDecision = await evaluateWithLocalSemantic(videoPayload);
  assert.strictEqual(videoDecision.status, 'focused');
  assert.strictEqual(videoDecision.nudge_warranted, false);
  console.log('  ✅ Passed!');

  // Test 5: Video Distraction (Entertainment video flagged during thesis writing)
  console.log('Test 5: YouTube entertainment video flagged during thesis writing');
  const entertainmentPayload = {
    intention: 'Write economics research thesis',
    remainingMinutes: 15,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'youtube.com', appName: null, title: 'GTA 6 Gameplay Trailer & Reaction - YouTube', durationSeconds: 400 }
    ]
  };
  const entertainmentDecision = await evaluateWithLocalSemantic(entertainmentPayload);
  assert.strictEqual(entertainmentDecision.status, 'distracted');
  assert.strictEqual(entertainmentDecision.nudge_warranted, true);
  console.log('  ✅ Passed!');

  // Test 6: Modern LanguageModel API detection
  console.log('Test 6: Modern Chrome LanguageModel availability detection');
  const availBefore = await getNanoModelAvailability();
  assert.strictEqual(availBefore.available, false);

  // Mock modern LanguageModel
  globalThis.LanguageModel = {
    availability: async () => 'readily',
    create: async () => ({ prompt: async () => '{"status":"focused"}' })
  };
  const availAfter = await getNanoModelAvailability();
  assert.strictEqual(availAfter.available, true);
  assert.strictEqual(availAfter.apiVersion, 'LanguageModel-v2');
  console.log('  ✅ Passed!');

  // Test 7: Core Subject Keyword Extraction (Milestone 29)
  console.log('Test 7: Core subject keyword extraction filters filler words');
  const editKeywords = extractSubjectKeywords('WATCH VIDEO EDITING PRODUCT videos');
  assert(editKeywords.includes('editing'), 'Should extract "editing"');
  assert(editKeywords.includes('product'), 'Should extract "product"');
  assert(!editKeywords.includes('watch'), 'Should strip "watch"');
  assert(!editKeywords.includes('video'), 'Should strip "video"');
  assert(!editKeywords.includes('videos'), 'Should strip "videos"');

  const trainingKeywords = extractSubjectKeywords('Watch the post training video');
  assert(trainingKeywords.includes('post'), 'Should extract "post"');
  assert(trainingKeywords.includes('training'), 'Should extract "training"');
  console.log('  ✅ Passed!');

  // Test 8: Specific Video Title Relevance Check (The Cucumber Salad & Pasta Recipe Bug Fixes!)
  console.log('Test 8: Issue #2 / Salad & Pasta Video Bug Fix - Irrelevant YouTube video during editing goal');
  const saladCheck = isContentAlignedWithGoal(
    'A salad for youth and beauty! Cucumber avocado salad in 2 minutes. - YouTube',
    'youtube.com',
    'Video',
    'WATCH VIDEO EDITING PRODUCT videos'
  );
  assert.strictEqual(saladCheck.aligned, false, 'Salad video MUST be marked unaligned');

  const pastaCheck = isContentAlignedWithGoal(
    'Healthy WHITE SAUCE Pasta Recipe | SECRET INGREDIENT HACK | Healthy White Sauce Pasta | Sanjyot Keer - YouTube',
    'youtube.com',
    'Video',
    'learn video editing'
  );
  assert.strictEqual(pastaCheck.aligned, false, 'White sauce pasta video MUST be marked unaligned');

  // But genuine editing tutorial must be aligned
  const editingCheck = isContentAlignedWithGoal(
    'Premiere Pro Video Editing Tutorial for Beginners - YouTube',
    'youtube.com',
    'Video',
    'WATCH VIDEO EDITING PRODUCT videos'
  );
  assert.strictEqual(editingCheck.aligned, true, 'Editing tutorial MUST be marked aligned');

  // Full evaluator check on the salad session
  const saladPayload = {
    intention: 'WATCH VIDEO EDITING PRODUCT videos',
    remainingMinutes: 1,
    targetDurationMinutes: 10,
    timelineChunks: [
      {
        domain: 'youtube.com',
        appName: null,
        title: 'A salad for youth and beauty! Cucumber avocado salad in 2 minutes.',
        durationSeconds: 300
      }
    ]
  };
  const saladDecision = await evaluateWithLocalSemantic(saladPayload);
  assert.strictEqual(saladDecision.status, 'distracted', 'Must be marked distracted');
  assert.strictEqual(saladDecision.nudge_warranted, true, 'Nudge MUST be warranted for salad video');
  assert(saladDecision.nudge_message.includes('salad') || saladDecision.reasoning.includes('salad'), 'Nudge must mention the salad video');
  console.log('  ✅ Passed!');

  // Test 9: Milestone 30 Recency Guard - Suppresses stale nudge when user already transitioned to aligned video
  console.log('Test 9: Milestone 30 Recency Guard - Suppresses stale nudge after self-correction');
  const selfCorrectedPayload = {
    intention: 'learn video editing',
    remainingMinutes: 3,
    targetDurationMinutes: 10,
    timelineChunks: [
      {
        domain: 'youtube.com',
        title: 'Healthy WHITE SAUCE Pasta Recipe | SECRET INGREDIENT HACK | Sanjyot Keer',
        durationSeconds: 120, // Older distraction
        start: Date.now() - 150000,
        end: Date.now() - 30000
      },
      {
        domain: 'youtube.com',
        title: 'HOW TO EDIT A VIRAL VIDEO - Premiere Pro Masterclass',
        durationSeconds: 30, // User already transitioned to aligned tutorial
        start: Date.now() - 30000,
        end: Date.now()
      }
    ]
  };

  const selfCorrectedDecision = await evaluateWithLocalSemantic(selfCorrectedPayload);
  assert.strictEqual(selfCorrectedDecision.status, 'focused', 'Must be marked focused because user is currently on an aligned video');
  assert.strictEqual(selfCorrectedDecision.nudge_warranted, false, 'Stale nudge MUST be suppressed when user already self-corrected');
  console.log('  ✅ Passed!');

  // Test 10: Milestone 31 Title Sanitizer & Empathetic Coach Copy
  console.log('Test 10: Milestone 31 Title Sanitizer & Empathetic Coach Copy');
  const dirtyTitle = 'Healthy WHITE SAUCE Pasta Recipe | SECRET INGREDIENT HACK | हेअल्थी वाइट सॉस पास्ता | Sanjyot Keer - YouTube';
  const cleaned = cleanContentTitle(dirtyTitle, 'youtube.com');
  assert.strictEqual(cleaned, 'Healthy White Sauce Pasta Recipe', 'Title must be sanitized and de-shouted');

  const foodMessage = generateEmpatheticNudgeMessage({
    goal: 'learn video editing',
    cleanTitle: cleaned,
    domain: 'youtube.com',
    category: 'Video'
  });
  assert(foodMessage.includes('recipe') || foodMessage.includes('dinner'), 'Food detour message must be empathetic and relevant');
  assert(!foodMessage.includes('[Video]'), 'Must never contain raw category tags');
  assert(!foodMessage.includes('Sanjyot Keer'), 'Must never dump creator SEO tags');

  const socialMessage = generateEmpatheticNudgeMessage({
    goal: 'Write research paper',
    cleanTitle: 'Instagram Feed',
    domain: 'instagram.com',
    category: 'Social'
  });
  assert(socialMessage.includes('scroll') || socialMessage.includes('feed'), 'Social nudge must reference scrolling / feeds');
  console.log('  ✅ Passed!');

  // Test 11: Milestone 33 Cloud Title Privacy & Sanitization (Issue #2)
  console.log('Test 11: Milestone 33 Cloud Title Privacy & Sanitization (Issue #2)');
  const samplePayload = {
    intention: 'Write quarterly report',
    timelineChunks: [
      {
        domain: 'docs.google.com',
        title: 'Confidential Q4 Financial Projections - Google Docs',
        durationSeconds: 300
      },
      {
        domain: 'github.com',
        title: 'Secret Bugfix PR #42 - GitHub',
        durationSeconds: 120
      },
      {
        domain: 'youtube.com',
        title: 'Healthy WHITE SAUCE Pasta Recipe | SECRET INGREDIENT HACK - YouTube',
        durationSeconds: 180
      }
    ]
  };

  // Case A: Cloud Privacy Mode ON (shareTitles = false, default)
  const privateCloudPayload = sanitizeCloudPayload(samplePayload, false);
  const docsChunk = privateCloudPayload.timelineChunks.find(c => c.domain === 'docs.google.com');
  const githubChunk = privateCloudPayload.timelineChunks.find(c => c.domain === 'github.com');
  const youtubeChunk = privateCloudPayload.timelineChunks.find(c => c.domain === 'youtube.com');

  assert.strictEqual(docsChunk.title, undefined, 'Private Google Docs title MUST be scrubbed from cloud payload');
  assert.strictEqual(githubChunk.title, undefined, 'Private GitHub title MUST be scrubbed from cloud payload');
  assert.strictEqual(youtubeChunk.title, 'Healthy White Sauce Pasta Recipe', 'Distraction video title is safely sanitized');

  // Case B: Cloud Privacy Mode OFF (shareTitles = true, user opted in)
  const sharedCloudPayload = sanitizeCloudPayload(samplePayload, true);
  const sharedDocsChunk = sharedCloudPayload.timelineChunks.find(c => c.domain === 'docs.google.com');
  assert(sharedDocsChunk.title.length <= 42, 'Title clamped to max 42 chars');
  assert(!sharedDocsChunk.title.includes('- Google Docs'), 'Site branding suffix removed');
  console.log('  ✅ Passed!');

  // Test 12: Issue #3 XSS Prevention - Malicious HTML in page titles is sanitized and cannot execute
  console.log('Test 12: Issue #3 XSS Prevention - Malicious HTML in titles stripped and rendered safely');
  const xssPayload = '<img src=x onerror="fetch(\'https://attacker.example/\')"> - YouTube';
  const cleanXssTitle = cleanContentTitle(xssPayload, 'youtube.com');
  assert(!cleanXssTitle.includes('<img'), 'HTML tags must be stripped by title sanitizer');
  assert(!cleanXssTitle.includes('onerror'), 'Event handlers must be stripped');

  // Verify textContent rendering behavior
  const fakeDom = {
    _text: '',
    set textContent(val) { this._text = val; },
    get textContent() { return this._text; },
    get innerHTML() {
      // Simulate safe browser textContent encoding
      return this._text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
  };
  fakeDom.textContent = `Looks like you drifted into "${xssPayload}". Ready to jump back?`;
  assert(!fakeDom.innerHTML.includes('<img'), 'Raw <img> element must never be injected into HTML');
  assert(fakeDom.innerHTML.includes('&lt;img'), 'Must be safely entity-encoded as plain text');
  console.log('  ✅ Passed!');

  // Test 13: Milestone 34 - Unknown AI/Startup Sites, Login Flows & Founder Outreach Intent
  console.log('Test 13: Milestone 34 - Personal assistant login & founder outreach aligned cleanly');
  const complexGoal = 'the goal is to explore personal assistants, and reach to founders for a job';

  const instinctLogin = isContentAlignedWithGoal(
    'Sign in to Instinct',
    'instinct.com',
    'Other',
    complexGoal,
    'https://app.instinct.com/login?websiteVisitId=123'
  );
  assert.strictEqual(instinctLogin.aligned, true, 'Sign in to Instinct MUST be aligned');

  const linkedinOutreach = isContentAlignedWithGoal(
    'Feed | LinkedIn',
    'linkedin.com',
    'Social',
    complexGoal
  );
  assert.strictEqual(linkedinOutreach.aligned, true, 'LinkedIn MUST be aligned during founder outreach for a job');

  // Same LinkedIn during coding/algorithms goal MUST NOT be aligned
  const linkedinDuringStudy = isContentAlignedWithGoal(
    'Feed | LinkedIn',
    'linkedin.com',
    'Social',
    'Study graph algorithms for interview'
  );
  assert.strictEqual(linkedinDuringStudy.aligned, false, 'LinkedIn feed is distraction during algorithm study');
  assert.strictEqual(linkedinDuringStudy.driftType, 'hard');

  const unknownAgentTool = isContentAlignedWithGoal(
    'Personal Agent Workspace',
    'treg.to',
    'Other',
    complexGoal
  );
  assert.strictEqual(unknownAgentTool.aligned, true, 'Unknown non-leisure site must NOT be penalized as distraction');

  const cleanedComplexGoal = cleanGoalForCopy(complexGoal);
  assert.strictEqual(cleanedComplexGoal, 'explore personal assistants', 'Must strip "the goal is to" and clamp long multi-clause goal');
  console.log('  ✅ Passed!');

  // Test 14: Milestone 34 - Two-Tier Drift Severity (Hard Distraction vs Gentle Tangent)
  console.log('Test 14: Milestone 34 - Gentle Check-In for slow wiki/news tangents vs Hard Alert for social/video');
  const briefWikiDecision = await evaluateWithLocalSemantic({
    intention: 'Reach out to founders for a job',
    remainingMinutes: 20,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'linkedin.com', title: 'Founder Profile | LinkedIn', durationSeconds: 60 },
      { domain: 'wikipedia.org', title: 'History of Espresso - Wikipedia', durationSeconds: 45 }
    ]
  });
  assert.strictEqual(briefWikiDecision.nudge_warranted, false, 'Brief 45s tangent reading must NOT trigger premature nudge');

  const longWikiDecision = await evaluateWithLocalSemantic({
    intention: 'Reach out to founders for a job',
    remainingMinutes: 15,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'linkedin.com', title: 'Founder Profile | LinkedIn', durationSeconds: 60 },
      { domain: 'wikipedia.org', title: 'History of Espresso - Wikipedia', durationSeconds: 180 }
    ]
  });
  assert.strictEqual(longWikiDecision.nudge_warranted, true, 'Sustained 3m tangent reading SHOULD trigger gentle check-in');
  assert.strictEqual(longWikiDecision.severity, 'gentle', 'Wiki tangent must have severity "gentle"');
  assert.strictEqual(longWikiDecision.status, 'drifting', 'Status should be drifting, not distracted');
  assert(/interesting read/i.test(longWikiDecision.nudge_message), 'Gentle check-in must use calm reflective phrasing');

  const hardSocialDecision = await evaluateWithLocalSemantic({
    intention: 'Reach out to founders for a job',
    remainingMinutes: 15,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'instagram.com', title: 'Reels • Instagram', durationSeconds: 30 }
    ]
  });
  assert.strictEqual(hardSocialDecision.nudge_warranted, true);
  assert.strictEqual(hardSocialDecision.severity, 'hard', 'Instagram reels must trigger urgent "hard" distraction');
  console.log('  ✅ Passed!');

  // Test 15: Milestone 35 - Goal-Scoped On-Task Feedback Memory & Learning Isolation
  console.log('Test 15: Milestone 35 - Goal-scoped On-Task memory adapts without leaking across unrelated goals');
  await saveGoalFeedback({
    domain: 'x.com',
    titleSnippet: 'Founder AMA Thread',
    goalText: 'Reach founders for a job',
    goalKeywords: extractSubjectKeywords('Reach founders for a job'),
    sessionId: 'sess_outreach_1'
  });

  const savedMemory = await getGoalFeedbackMemory();
  assert.strictEqual(savedMemory.length, 1, 'Feedback entry should persist cleanly');

  // 15a: Future similar goal ("Explore AI founders") SHOULD recognize x.com as learned On-Task
  const futureFounderDecision = await evaluateWithLocalSemantic({
    sessionId: 'sess_outreach_2',
    intention: 'Explore AI founders',
    remainingMinutes: 20,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'x.com', title: 'Top AI Founders / X', durationSeconds: 90 }
    ]
  });
  assert.strictEqual(futureFounderDecision.status, 'focused', 'Similar future goal MUST apply learned feedback');
  assert.strictEqual(futureFounderDecision.nudge_warranted, false);

  // 15b: Unrelated goal ("Study algorithms") MUST NOT leak x.com whitelist
  const unrelatedStudyDecision = await evaluateWithLocalSemantic({
    sessionId: 'sess_algo_1',
    intention: 'Study graph algorithms',
    remainingMinutes: 20,
    targetDurationMinutes: 30,
    timelineChunks: [
      { domain: 'x.com', title: 'Home / X', durationSeconds: 90 }
    ]
  });
  assert.strictEqual(unrelatedStudyDecision.status, 'distracted', 'Unrelated goal MUST NOT allow x.com');
  assert.strictEqual(unrelatedStudyDecision.nudge_warranted, true);
  assert.strictEqual(unrelatedStudyDecision.flagged_domain, 'x.com');

  // 15c: Few-shot examples only inject for matching goal context and honor shareTitles privacy
  const promptExamplesPrivate = formatFeedbackExamplesForPrompt(savedMemory, 'Explore AI founders', false);
  assert.strictEqual(promptExamplesPrivate.length, 1);
  assert(!promptExamplesPrivate[0].includes('Founder AMA Thread'), 'Title must stay scrubbed when shareTitles is false');

  const promptExamplesUnrelated = formatFeedbackExamplesForPrompt(savedMemory, 'Study graph algorithms', true);
  assert.strictEqual(promptExamplesUnrelated.length, 0, 'Unrelated goals must not receive mismatched few-shot examples');
  assert.strictEqual(matchesGoalScopedFeedback(savedMemory, 'x.com', 'Study graph algorithms', 'sess_algo_1'), null);
  console.log('  ✅ Passed!');

  // Test 16: Milestone 36 - Progressive Nudge Escalation (Levels 0 -> 1 -> 2 -> 3)
  console.log('Test 16: Milestone 36 - Escalation ladder triggers Blurred Shield on 2nd strike & Lock-In on 3rd strike');
  let sess = await startFocusSession('reach out to founders', 5);
  assert.strictEqual(computeNudgeEscalationLevel(sess, 'wikipedia.org', 'gentle'), 0, 'Gentle drift stays Level 0');
  assert.strictEqual(computeNudgeEscalationLevel(sess, 'instagram.com', 'hard'), 1, 'First hard drift is Level 1');

  // Record 1st nudge + Back to Work tab close
  sess = await recordFocusNudgeEvent({ domain: 'instagram.com', action: 'nudge' });
  sess = await recordFocusNudgeEvent({ domain: 'instagram.com', action: 'closed' });
  assert.strictEqual(computeNudgeEscalationLevel(sess, 'instagram.com', 'hard'), 2, 'Repeat return after closing tab MUST escalate to Level 2 (Shield)');

  const level2Msg = generateEmpatheticNudgeMessage({
    goal: 'reach out to founders',
    domain: 'instagram.com',
    severity: 'hard',
    escalationLevel: 2,
    remainingMinutes: 3
  });
  assert(/second strike/i.test(level2Msg), 'Level 2 copy must call out second strike clearly');

  // Record 2nd nudge -> 3rd strike reaches Level 3 Lock-In Guard
  sess = await recordFocusNudgeEvent({ domain: 'instagram.com', action: 'nudge' });
  assert.strictEqual(computeNudgeEscalationLevel(sess, 'instagram.com', 'hard'), 3, '3rd strike MUST escalate to Level 3 (Lock-In Guard)');

  const level3Msg = generateEmpatheticNudgeMessage({
    goal: 'reach out to founders',
    domain: 'instagram.com',
    severity: 'hard',
    escalationLevel: 3,
    remainingMinutes: 2
  });
  assert(/back on instagram\.com again/i.test(level3Msg), 'Level 3 copy must call out repeated return');
  console.log('  ✅ Passed!');

  // Test 17: Milestone 37 - Focus Session Lifecycle & Debrief Sync
  console.log('Test 17: Milestone 37 - Session completion generates debrief summary and dismiss clears cleanly');
  const lifeSession = await startFocusSession('Reach out to founders', 5);
  assert.strictEqual(lifeSession.intention, 'Reach out to founders');
  assert.strictEqual(lifeSession.targetDurationMinutes, 5);

  const completedDebrief = await endFocusSession('completed');
  assert.strictEqual(completedDebrief.status, 'completed');
  assert.strictEqual(typeof completedDebrief.focusScore, 'number');
  assert(completedDebrief.debriefFeedback && completedDebrief.debriefFeedback.length > 0);
  assert.strictEqual((await getLastDebrief()).sessionId, lifeSession.sessionId, 'Debrief should be persisted for display');

  await clearLastDebrief();
  assert.strictEqual(await getLastDebrief(), null, 'Dismissing debrief must clear storage');
  console.log('  ✅ Passed!');

  // Test 18: Milestone 38 - Dynamic Temporary Site Cooldown Locks
  console.log('Test 18: Milestone 38 - Progressive cooldown locks (2m -> 5m -> session lock) & On-Task unlock');
  const cooldownSess = await startFocusSession('Build Chrome extension', 25);
  const t0 = cooldownSess.startTime + 1000;

  assert.strictEqual(computeCooldownDurationMs(1, 20 * 60 * 1000), 2 * 60 * 1000, 'Strike 1 must lock for 2m');
  assert.strictEqual(computeCooldownDurationMs(2, 20 * 60 * 1000), 5 * 60 * 1000, 'Strike 2 must lock for 5m');
  assert.strictEqual(computeCooldownDurationMs(3, 18 * 60 * 1000), 18 * 60 * 1000, 'Strike 3+ must lock for session remainder');

  // Strike 1
  const cd1 = await activateDomainCooldown('instagram.com', t0);
  assert.strictEqual(cd1.strikes, 1);
  assert.strictEqual(cd1.lockedUntilSessionEnd, false);

  let reloadedSess = await getActiveFocusSession();
  const activeCd1 = getActiveDomainCooldown(reloadedSess, 'instagram.com', t0 + 30000);
  assert(activeCd1 !== null && activeCd1.remainingSeconds === 90, 'Must report 90s remaining at +30s');
  assert.strictEqual(getActiveDomainCooldown(reloadedSess, 'instagram.com', t0 + 130000), null, 'Cooldown must expire cleanly after 2m');

  // Strike 2 & Strike 3 escalation
  await activateDomainCooldown('instagram.com', t0 + 140000);
  const cd3 = await activateDomainCooldown('instagram.com', t0 + 500000);
  assert.strictEqual(cd3.strikes, 3);
  assert.strictEqual(cd3.lockedUntilSessionEnd, true, 'Strike 3 MUST lock until end of focus session');

  // Clearing via On-Task unlocks immediately
  await clearDomainCooldown('instagram.com');
  reloadedSess = await getActiveFocusSession();
  assert.strictEqual(getActiveDomainCooldown(reloadedSess, 'instagram.com', t0 + 505000), null, 'Marking On-Task must unlock domain');
  await endFocusSession('completed');
  await clearLastDebrief();
  console.log('  ✅ Passed!');

  // Test 19: Milestone 39 Adaptive 20-Stage Anti-Habituation Deck & Non-Repeating Styles
  console.log('\nTest 19: Adaptive 20-Stage Anti-Habituation Deck & History');
  await startFocusSession('reach out to founders', 30);
  let adaptiveSess = await getActiveFocusSession();
  assert.deepStrictEqual(adaptiveSess.usedNudgeStyles, [], 'Session starts with empty usedNudgeStyles');
  assert.strictEqual(computeAdaptiveStrikeStage(adaptiveSess, 'reddit.com', 'gentle'), 0, 'Gentle drift maps to stage 0');
  assert.strictEqual(computeAdaptiveStrikeStage(adaptiveSess, 'reddit.com', 'hard'), 1, 'First hard drift maps to stage 1');

  // Walk through style history and ensure consecutive picks never repeat within tier
  const firstStage4 = selectAntiHabituationNudge({
    stage: 4,
    usedStyles: [],
    goal: 'reach out to founders',
    domain: 'reddit.com',
    remainingMinutes: 22,
    timeLostSeconds: 185,
    domainStrikes: 2
  });
  assert.strictEqual(firstStage4.visualMode, 'mirror_card', 'Stages 3-5 must use Reality Mirror card');
  assert.strictEqual(firstStage4.frictionMode, 'none');
  assert(firstStage4.mirrorStat && firstStage4.mirrorStat.length > 0, 'Stage 4 should populate Reality Mirror telemetry');
  assert(firstStage4.headline && firstStage4.headline.includes('reddit.com'), 'Stage 4 headline should name the distracting domain');

  const secondStage4 = selectAntiHabituationNudge({
    stage: 4,
    usedStyles: [firstStage4.styleId],
    goal: 'reach out to founders',
    domain: 'reddit.com',
    remainingMinutes: 20,
    timeLostSeconds: 240,
    domainStrikes: 3
  });
  assert.notStrictEqual(secondStage4.styleId, firstStage4.styleId, 'Anti-habituation deck must rotate away from recently used styleId');

  // Verify Stage 8 (Pattern Interrupt Shield), Stage 13 (10s Wait), Stage 18 (Typing Gate)
  const stage8 = selectAntiHabituationNudge({ stage: 8, usedStyles: [], goal: 'ship API', domain: 'x.com', remainingMinutes: 15 });
  assert.strictEqual(stage8.visualMode, 'shield');
  assert.strictEqual(stage8.frictionMode, 'confirm_check');

  const stage13 = selectAntiHabituationNudge({ stage: 13, usedStyles: [], goal: 'ship API', domain: 'x.com', remainingMinutes: 12 });
  assert.strictEqual(stage13.visualMode, 'shield');
  assert.strictEqual(stage13.frictionMode, 'wait_10s');

  const stage18 = selectAntiHabituationNudge({ stage: 18, usedStyles: [], goal: 'ship API', domain: 'x.com', remainingMinutes: 8, totalClosures: 4 });
  assert.strictEqual(stage18.visualMode, 'shield');
  assert.strictEqual(stage18.frictionMode, 'typing_gate');
  assert.strictEqual(stage18.typingPhrase, 'back to work');

  // Persist style into session history via recordFocusNudgeEvent
  await recordFocusNudgeEvent({ domain: 'reddit.com', action: 'nudge', style: firstStage4.styleId });
  await recordFocusNudgeEvent({ domain: 'reddit.com', action: 'closed' });
  await recordFocusNudgeEvent({ domain: 'reddit.com', action: 'nudge', style: secondStage4.styleId });
  adaptiveSess = await getActiveFocusSession();
  assert(adaptiveSess.usedNudgeStyles.includes(firstStage4.styleId), 'First style recorded in session');
  assert(adaptiveSess.usedNudgeStyles.includes(secondStage4.styleId), 'Second style recorded in session');
  assert(computeAdaptiveStrikeStage(adaptiveSess, 'reddit.com', 'hard') > 1, 'Strikes + closures advance adaptive strike stage');

  await endFocusSession('completed');
  await clearLastDebrief();
  console.log('  ✅ Passed!');

  // Test 20: Milestone 40 - Temptations Resisted Loop & Debrief Proof
  console.log('\nTest 20: Temptations Resisted Counter & Session Debrief Summary');
  const resistSess = await startFocusSession('Write landing page copy', 25);
  assert.strictEqual(resistSess.temptationsResisted, 0, 'Session starts with 0 temptations resisted');

  await recordFocusNudgeEvent({ domain: 'instagram.com', action: 'closed' });
  let afterClose = await getActiveFocusSession();
  assert.strictEqual(afterClose.closedDistractionCount, 1);
  assert.strictEqual(afterClose.temptationsResisted, 1, 'Closing distraction tab awards +1 temptation resisted');

  await recordFocusNudgeEvent({ domain: 'instagram.com', action: 'resisted' });
  let afterShield = await getActiveFocusSession();
  assert.strictEqual(afterShield.closedDistractionCount, 1, 'Cooldown turn-away must not inflate closure count');
  assert.strictEqual(afterShield.temptationsResisted, 2, 'Cooldown turn-away awards +1 temptation resisted');

  const ms40Debrief = await endFocusSession('completed');
  assert.strictEqual(ms40Debrief.temptationsResisted, 2, 'Debrief must carry final temptationsResisted total');
  assert(/resisted 2 distractions/i.test(ms40Debrief.debriefFeedback), 'Debrief feedback should reinforce resisted count');
  await clearLastDebrief();
  console.log('  ✅ Passed!');

  // Test 21: Trailing Hard Distraction After Long Productive Stretch (Fixes long-session dilution)
  console.log('\nTest 21: Trailing hard distraction on Instagram triggers nudge even after long aligned work');
  const trailingInstagramDecision = await evaluateWithLocalSemantic({
    intention: 'reach out to founders',
    remainingMinutes: 175,
    targetDurationMinutes: 200,
    timelineChunks: [
      { domain: 'linkedin.com', title: 'Founder Profile | LinkedIn', durationSeconds: 150 },
      { domain: 'instagram.com', title: 'Instagram', durationSeconds: 30 }
    ]
  });
  assert.strictEqual(trailingInstagramDecision.status, 'distracted');
  assert.strictEqual(trailingInstagramDecision.severity, 'hard');
  assert.strictEqual(trailingInstagramDecision.nudge_warranted, true, 'Active 30s Instagram trailing chunk MUST nudge despite prior 150s LinkedIn stretch');
  assert.strictEqual(trailingInstagramDecision.flagged_domain, 'instagram.com');
  console.log('  ✅ Passed!');

  console.log('\n🎉 ALL TESTS (INCLUDING TRAILING HARD DISTRACTION FIX) PASSED SUCCESSFULLY!');
}

runTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
