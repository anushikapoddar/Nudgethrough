/**
 * Lightweight client for Google Gemini & OpenAI API integration (Milestones 18 & 19).
 * Zero external dependencies — uses native fetch() inside the Manifest V3 Service Worker.
 */

import { STANDARD_CATEGORIES, lookupCuratedCategory } from './categories.js';
import { getSiteCategory, saveCachedSiteCategory, getAIConfig, getGoalFeedbackMemory } from '../background/storage.js';

const GEMINI_DEFAULT_MODEL = 'gemini-1.5-flash';
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

/**
 * Evaluates a focus session's browsing timeline using our Hybrid AI Architecture (Milestone 19 & 35).
 * 
 * Evaluation Waterfall:
 * 1. Cloud LLM (Google Gemini or OpenAI) if user configured custom BYOK key
 * 2. On-Device Chrome Built-in AI (Gemini Nano) if available
 * 3. Local Semantic Classifier (100% offline, zero-latency, zero-cost fallback)
 * 
 * @param {Object} payload - Session intention, remaining minutes, timeline chunks
 * @param {Object} aiConfig - Saved provider config
 * @returns {Promise<Object>} Standardized decision object
 */
export async function evaluateTimelineSession(payload, aiConfig = {}) {
  const provider = aiConfig.provider || 'local';
  const apiKey = (aiConfig.apiKey || '').trim();

  // Load goal-scoped feedback memory once to adapt both LLM prompts and local rules (Milestone 35)
  let feedbackMemory = Array.isArray(payload.feedbackMemory) ? payload.feedbackMemory : [];
  if (!feedbackMemory.length) {
    try {
      feedbackMemory = await getGoalFeedbackMemory();
    } catch {}
  }

  const enrichedPayload = {
    ...payload,
    feedbackMemory,
    feedbackExamples: formatFeedbackExamplesForPrompt(feedbackMemory, payload.intention, Boolean(aiConfig.shareTitles))
  };

  // Tier 1 & 2: Cloud BYOK if explicitly configured with an active key
  if ((provider === 'gemini' || provider === 'openai') && apiKey) {
    const cloudPayload = sanitizeCloudPayload(enrichedPayload, Boolean(aiConfig.shareTitles));

    if (provider === 'gemini') {
      try {
        const decision = await evaluateWithCloudGemini(cloudPayload, apiKey, aiConfig.model);
        if (decision) return { ...decision, engine_used: 'gemini-cloud' };
      } catch (error) {
        console.warn('[NudgeThrough] Cloud Gemini failed, falling back to local engine:', error);
      }
    }

    if (provider === 'openai') {
      try {
        const decision = await evaluateWithCloudOpenAI(cloudPayload, apiKey, aiConfig.model);
        if (decision) return { ...decision, engine_used: 'openai-cloud' };
      } catch (error) {
        console.warn('[NudgeThrough] Cloud OpenAI failed, falling back to local engine:', error);
      }
    }
  }

  // Tier 2: Try Chrome's Built-in On-Device AI (Gemini Nano via Prompt API)
  try {
    const nanoDecision = await evaluateWithChromeNano({
      ...enrichedPayload,
      feedbackExamples: formatFeedbackExamplesForPrompt(feedbackMemory, payload.intention, true)
    });
    if (nanoDecision) {
      return { ...nanoDecision, engine_used: 'on-device-nano' };
    }
  } catch (error) {
    console.debug('[NudgeThrough] Chrome Nano not available on this browser:', error.message);
  }

  // Tier 3: Local Semantic Classifier (100% Offline, Zero-Cost, Instant Fallback)
  const localDecision = await evaluateWithLocalSemantic(enrichedPayload);
  return { ...localDecision, engine_used: 'local-semantic' };
}

/**
 * Sanitizes timeline payload before sending to external cloud LLMs (Milestone 33 / Issue #2).
 * - If shareTitles is false: strips all page titles except for explicit distraction sites (e.g. YouTube).
 *   Ensures private document names (Google Docs, Notion, GitHub PRs, emails) are never transmitted to cloud servers.
 * - If shareTitles is true: clamps titles to max 40 chars using cleanContentTitle to strip query params & SEO bloat.
 * 
 * @param {Object} payload 
 * @param {boolean} [shareTitles=false] 
 * @returns {Object} Sanitized payload
 */
export function sanitizeCloudPayload(payload, shareTitles = false) {
  if (!payload || !Array.isArray(payload.timelineChunks)) return payload;

  const sanitizedChunks = payload.timelineChunks.map(chunk => {
    const domain = (chunk.domain || '').toLowerCase();
    const isVideoOrDistraction = domain === 'youtube.com' || domain === 'netflix.com' || domain === 'twitch.tv';
    
    let title = undefined;
    if (shareTitles) {
      title = chunk.title ? cleanContentTitle(chunk.title, domain) : undefined;
    } else if (isVideoOrDistraction) {
      title = chunk.title ? cleanContentTitle(chunk.title, domain) : undefined;
    } else {
      // Scrub private work titles (Docs, Notion, GitHub, Email, etc.)
      title = undefined;
    }

    const res = {
      domain: chunk.domain,
      durationSeconds: chunk.durationSeconds
    };
    if (title) {
      res.title = title;
    }
    return res;
  });

  return {
    ...payload,
    timelineChunks: sanitizedChunks
  };
}

/**
 * Builds the structured prompt for LLM evaluation.
 */
function buildEvaluationPrompt(payload) {
  const feedbackSection = Array.isArray(payload.feedbackExamples) && payload.feedbackExamples.length > 0
    ? `\nUser's Past Feedback Corrections (respect for matching goal contexts only):\n${payload.feedbackExamples.map(ex => `- ${ex}`).join('\n')}\n`
    : '';
  const escalationSection = payload.strikeStage >= 2
    ? `\nEscalation Context: Strike Stage ${payload.strikeStage}/20 (already nudged earlier in this session). Avoid repeating previous tones (${(payload.usedNudgeStyles || []).join(', ') || 'none'}). Be sharper and more direct.\n`
    : '';

  return `You are NudgeThrough, a context-aware, empathetic AI Focus Coach.
Evaluate whether the user's browsing activity over their active focus session aligns with their stated goal.

User Goal: "${payload.intention}"
Time Remaining: ${payload.remainingMinutes} minutes (out of ${payload.targetDurationMinutes}m total)
Recent Timeline Chunks (with page/video titles):
${JSON.stringify(payload.timelineChunks, null, 2)}${feedbackSection}${escalationSection}

Instructions:
1. Understand the user's deeper intent across domains and titles:
   - Unfamiliar SaaS tools, AI agents/assistants, startup websites, job portals, and login/OAuth screens ("Sign in to...") are ON-TASK when exploring tools, researching, or applying/reaching out. Do NOT treat an unfamiliar domain as a distraction without leisure/shopping/gaming evidence.
   - Professional networks (e.g. LinkedIn) and relevant X/social threads are ON-TASK if the goal involves job hunting, reaching founders, networking, or outreach. However, leisure social feeds/stories like Instagram, TikTok, Netflix, or Twitch are HARD distractions unless the goal explicitly names that platform.
2. CRITICAL VIDEO RELEVANCE RULE:
   - Do NOT mark YouTube videos as aligned merely because the goal mentions "video" or "watch". The video title must relate to the actual subject topic.
3. Severity Tiers:
   - "hard": Pure distractions with zero goal overlap (Instagram/TikTok doomscrolling, unrelated cooking/gaming YouTube, shopping, memes) -> nudge_warranted: true after ~15-60s.
   - "gentle": Knowledge tangents that feel adjacent (reading Wikipedia, Medium, Hacker News, essays) when the goal is execution/outreach -> only nudge gently after sustained 2+ minutes off-target, or stay silent for quick lookups.
4. Output STRICT JSON only matching this schema:
{
  "status": "focused" | "drifting" | "distracted",
  "severity": "hard" | "gentle",
  "alignment_score": number (0 to 100),
  "nudge_warranted": boolean,
  "reasoning": "Brief explanation noting what aligns or what drifted",
  "nudge_message": "Warm, natural 1-sentence nudge (max 80 chars, no robotic [Tags] or raw URLs). Calm reflective tone for gentle drift; direct encouraging tone for hard distraction."
}`;
}

/**
 * Evaluates with Google Gemini Cloud API.
 */
async function evaluateWithCloudGemini(payload, apiKey, model = GEMINI_DEFAULT_MODEL) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt = buildEvaluationPrompt(payload);

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2
      }
    })
  });

  if (!response.ok) {
    throw new Error(`Gemini API returned ${response.status}: ${response.statusText}`);
  }

  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

/**
 * Evaluates with OpenAI Chat Completions API.
 */
async function evaluateWithCloudOpenAI(payload, apiKey, model = OPENAI_DEFAULT_MODEL) {
  const url = 'https://api.openai.com/v1/chat/completions';
  const prompt = buildEvaluationPrompt(payload);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You are NudgeThrough, a proactive AI focus coach. Output strict JSON only.' },
        { role: 'user', content: prompt }
      ],
      temperature: 0.2
    })
  });

  if (!response.ok) {
    throw new Error(`OpenAI API returned ${response.status}: ${response.statusText}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  return content ? JSON.parse(content) : null;
}

/**
 * Evaluates with Chrome's Built-in Prompt API (Gemini Nano) if enabled in browser.
 */
async function evaluateWithChromeNano(payload) {
  const prompt = buildEvaluationPrompt(payload);
  const rawText = await promptOnDeviceNano(prompt, 'You are NudgeThrough, an AI focus coach. Output strict JSON only.');
  if (!rawText) return null;

  // Extract JSON from response
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  return jsonMatch ? JSON.parse(jsonMatch[0]) : null;
}

const CAREER_OUTREACH_KEYWORDS = [
  'job', 'jobs', 'career', 'careers', 'founder', 'founders', 'reach', 'outreach',
  'network', 'networking', 'hire', 'hiring', 'apply', 'applying', 'resume', 'cv',
  'recruit', 'recruiting', 'investor', 'vc', 'yc'
];

const REFERENCE_INTENT_KEYWORDS = [
  'write', 'writing', 'thesis', 'research', 'study', 'studying', 'learn', 'learning',
  'read', 'reading', 'explore', 'exploring', 'understand', 'docs', 'documentation',
  'paper', 'essay', 'article', 'review', 'plan', 'debug', 'code', 'coding', 'build',
  'programming', 'algorithm', 'algorithms', 'architecture', 'design', 'assistant', 'assistants', 'agent', 'agents'
];

const EXPLICIT_SOCIAL_KEYWORDS = [
  'social', 'marketing', 'post', 'tweet', 'x', 'twitter', 'reddit',
  'linkedin', 'community', 'campaign', 'outreach', 'branding', 'audience', 'growth'
];

function matchesAnyKeyword(words, list) {
  return words.some(w => list.includes(w));
}

export function hasCareerOutreachIntent(intention = '') {
  const words = (intention || '').toLowerCase().split(/[\s,._-]+/).filter(Boolean);
  return matchesAnyKeyword(words, CAREER_OUTREACH_KEYWORDS);
}

/**
 * Resolves which categories are considered aligned (productive) for a given user goal (Milestone 27 & 34).
 * Maps intent keywords and context to allowed taxonomy categories.
 * 
 * @param {string} intention - User's stated focus intention
 * @returns {Set<string>} Set of aligned category names
 */
export function resolveAlignedCategories(intention = '') {
  const text = (intention || '').toLowerCase();
  const words = text.split(/[\s,._-]+/).filter(Boolean);

  // Core execution & productivity categories are aligned by default in any focus block
  const aligned = new Set(['Docs', 'Coding', 'Productivity']);

  // Reference (Wikipedia, Medium, documentation) aligns when researching, writing, learning, or building
  if (matchesAnyKeyword(words, REFERENCE_INTENT_KEYWORDS)) {
    aligned.add('Reference');
  }

  // Communication & Email
  const allowsComms = matchesAnyKeyword(words, [
    'email', 'inbox', 'mail', 'slack', 'message', 'meeting', 'client',
    'team', 'chat', 'sync', 'call', 'reply', 'respond', 'communication',
    'reach', 'outreach', 'founders', 'founder'
  ]);
  if (allowsComms) {
    aligned.add('Email');
    aligned.add('Communication');
  }

  // Video
  const allowsVideo = matchesAnyKeyword(words, [
    'video', 'youtube', 'tutorial', 'watch', 'lecture', 'course',
    'learn', 'class', 'study', 'stream', 'explanation', 'guide'
  ]);
  if (allowsVideo) {
    aligned.add('Video');
  }

  // Social
  if (matchesAnyKeyword(words, EXPLICIT_SOCIAL_KEYWORDS)) {
    aligned.add('Social');
  }

  // Shopping
  const allowsShopping = matchesAnyKeyword(words, [
    'shop', 'shopping', 'buy', 'order', 'purchase', 'gift', 'amazon', 'store', 'cart', 'supplies'
  ]);
  if (allowsShopping) {
    aligned.add('Shopping');
  }

  // Entertainment / Music
  const allowsEntertainment = matchesAnyKeyword(words, [
    'music', 'podcast', 'lofi', 'listen', 'audio', 'relax', 'sound'
  ]);
  if (allowsEntertainment) {
    aligned.add('Entertainment');
  }

  // News
  const allowsNews = matchesAnyKeyword(words, [
    'news', 'article', 'journal', 'paper', 'current', 'events', 'reading'
  ]);
  if (allowsNews) {
    aligned.add('News');
  }

  return aligned;
}

/**
 * Common stop-words to filter out when extracting core subject topics from user goals.
 */
const GOAL_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'up', 'about', 'into', 'over', 'after', 'beneath', 'under',
  'watch', 'watching', 'video', 'videos', 'youtube', 'view', 'stream',
  'study', 'studying', 'learn', 'learning', 'read', 'reading', 'check',
  'work', 'working', 'do', 'doing', 'finish', 'complete', 'look', 'find',
  'goal', 'session', 'explore', 'exploring', 'reach', 'reaching', 'using', 'use',
  'want', 'need', 'trying', 'focus', 'my', 'me', 'i', 'is', 'it', 'some', 'any', 'how'
]);

/**
 * Extracts core subject matter keywords from a user intention string (Milestone 29).
 * e.g. "WATCH VIDEO EDITING PRODUCT videos" -> ['editing', 'product']
 * e.g. "Watch the post training video" -> ['post', 'training']
 * 
 * @param {string} intention
 * @returns {string[]} Array of non-filler keywords
 */
export function extractSubjectKeywords(intention = '') {
  const words = (intention || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  return words.filter(w => w.length >= 3 && !GOAL_STOP_WORDS.has(w));
}

/**
 * Strips creator SEO spam, secondary languages, pipe delimiters, and uppercase screaming.
 * Returns a clean, human-readable title clamped to ~40 characters (Milestone 31).
 * 
 * @param {string} rawTitle 
 * @param {string} [domain='']
 * @returns {string}
 */
export function cleanContentTitle(rawTitle = '', domain = '') {
  if (!rawTitle) return '';
  let title = rawTitle.trim();

  // 0. Security (Issue #3): Strip any HTML markup from titles
  title = title.replace(/<[^>]*>/g, '').trim();

  // 1. Remove common site suffixes (- YouTube, • Instagram, - Reddit, | Netflix)
  title = title
    .replace(/\s*[-•|]\s*(YouTube|Instagram|Reddit|Netflix|X|Twitter|Twitch|TikTok)$/i, '')
    .trim();

  // 2. If title contains pipe or dash separators (| or — or //), take the main first segment
  if (title.includes('|')) {
    title = title.split('|')[0].trim();
  } else if (title.includes('—')) {
    title = title.split('—')[0].trim();
  } else if (title.includes('//')) {
    title = title.split('//')[0].trim();
  } else if (title.includes(' - ') && !title.toLowerCase().startsWith('the ')) {
    const parts = title.split(' - ');
    if (parts[0].length >= 5) {
      title = parts[0].trim();
    }
  }

  // 3. Remove hashtags and generic bracket tags (e.g. #shorts, #viral, [Official Video], (4K))
  title = title
    .replace(/#\w+/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\((official|4k|hd|lyrics|video|audio|mv)[^)]*\)/gi, '')
    .trim();

  // 4. Remove secondary non-Latin script blocks if Latin text is present (e.g. Devanagari/Hindi translations)
  const hasLatin = /[a-zA-Z]/.test(title);
  if (hasLatin) {
    title = title.replace(/[\u0900-\u097F\u4E00-\u9FFF\u0600-\u06FF]+/g, '').trim();
  }

  // 5. De-shout individual all-caps words (e.g. "WHITE SAUCE" -> "White Sauce", keeping short acronyms like "AI", "API")
  title = title.split(' ').map(word => {
    if (word.length > 3 && word === word.toUpperCase() && /[A-Z]/.test(word)) {
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    }
    return word;
  }).join(' ');

  // 6. Clamp to max 42 characters at word boundary
  if (title.length > 42) {
    const truncated = title.slice(0, 40);
    const lastSpace = truncated.lastIndexOf(' ');
    title = (lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated).trim() + '...';
  }

  return title;
}

/**
 * Strips leading conversational prefixes and clamps long multi-clause goals so banner copy reads naturally.
 * @param {string} rawGoal 
 * @returns {string}
 */
export function cleanGoalForCopy(rawGoal = '') {
  let goalClean = (rawGoal || '').trim();
  // Strip repeated conversational framing prefixes
  goalClean = goalClean
    .replace(/^(?:the\s+goal\s+is\s+to|my\s+goal\s+is\s+to|my\s+goal\s+is|goal\s+is\s+to|goal\s*:|i\s+want\s+to|i\s+need\s+to|i['’]?m\s+trying\s+to|trying\s+to|focus\s+on|learn|to)\s+/i, '')
    .trim();

  if (goalClean.length > 44) {
    const commaIdx = goalClean.indexOf(',');
    if (commaIdx >= 12 && commaIdx <= 44) {
      goalClean = goalClean.slice(0, commaIdx).trim();
    } else {
      const slice = goalClean.slice(0, 42);
      const lastSpace = slice.lastIndexOf(' ');
      goalClean = (lastSpace > 18 ? slice.slice(0, lastSpace) : slice).trim() + '...';
    }
  }

  return goalClean || rawGoal.trim() || 'your goal';
}

/**
 * Generates an empathetic, creative, context-aware coaching nudge (Milestone 31 & 34).
 * Supports both urgent 'hard' distractions and calm 'gentle' tangent drift check-ins.
 * 
 * @param {Object} options
 * @param {string} options.goal - User's focus intention
 * @param {string} options.cleanTitle - Sanitized page/video title
 * @param {string} options.domain - Visited domain (e.g. youtube.com)
 * @param {string} options.category - Category ('Video', 'Social', etc.)
 * @param {'hard' | 'gentle'} [options.severity='hard'] - Severity tier
 * @param {number} [options.remainingMinutes=0]
 * @returns {string} Punchy, motivating nudge copy
 */
export function generateEmpatheticNudgeMessage({
  goal = '',
  cleanTitle = '',
  domain = '',
  category = '',
  severity = 'hard',
  escalationLevel = 1,
  remainingMinutes = 0
}) {
  const goalDisplay = cleanGoalForCopy(goal);
  const titleLower = (cleanTitle || '').toLowerCase();
  const siteLabel = domain || 'this site';
  const timeLeftNote = remainingMinutes > 0 ? ` — ${remainingMinutes}m left` : '';

  // Escalation Level 3+: Persistent repeated drift in the same focus session
  if (severity !== 'gentle' && escalationLevel >= 3) {
    return `Back on ${siteLabel} again${timeLeftNote}! Close this tab right now and lock back in on "${goalDisplay}".`;
  }

  // Escalation Level 2: Second strike / reopened distraction after stepping away once
  if (severity !== 'gentle' && escalationLevel === 2) {
    return `Second strike on ${siteLabel}${timeLeftNote}. You already pulled away once — close it and finish "${goalDisplay}"!`;
  }

  // Gentle check-in tier: adjacent knowledge reading / slow tangent drift
  if (severity === 'gentle') {
    const topicHint = cleanTitle && cleanTitle !== 'YouTube' ? `"${cleanTitle}"` : (domain || 'that');
    if (category === 'Reference' || category === 'News') {
      return `Interesting read on ${topicHint} — just checking if it moves "${goalDisplay}" forward.`;
    }
    return `Good tangent on ${topicHint}, though let's steer back to "${goalDisplay}" for now.`;
  }

  // 1. Food / Cooking Detours
  const foodWords = ['recipe', 'cooking', 'pasta', 'salad', 'food', 'snack', 'bake', 'chef', 'kitchen', 'cook', 'meal', 'dessert', 'curry', 'sauce'];
  if (foodWords.some(w => titleLower.includes(w))) {
    return `Save the recipe for dinner! Let's get back to "${goalDisplay}".`;
  }

  // 2. Shopping Detours
  if (category === 'Shopping' || domain === 'amazon.com' || domain === 'ebay.com') {
    return `Quick shopping pause on ${domain || 'shopping'} — let's keep your focus on ${goalDisplay}!`;
  }

  // 3. Social Media & Infinite Feeds
  const isSocial = ['instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com', 'facebook.com', 'linkedin.com'].includes(domain);
  if (isSocial) {
    return `Easy to get lost scrolling! Ready to jump back to "${goalDisplay}"?`;
  }

  // 4. Entertainment, Gaming, Shows, Detours
  if (category === 'Entertainment' || category === 'Video' || domain === 'youtube.com' || domain === 'netflix.com') {
    return `Caught you on a detour! Ready to dive back into "${goalDisplay}"?`;
  }

  // 5. General Detours
  return `Quick check-in: ready to refocus on "${goalDisplay}"?`;
}

const CURATED_FOCUS_PRINCIPLES = [
  'You don\'t need more time—you need fewer tabs stealing your attention.',
  'How you spend the next 5 minutes is how you build your day.',
  'Distraction is a reflex. Refocusing right now rewires it.',
  'What looks urgent on a feed will never build what matters to you.',
  'Amateurs wait for motivation; builders close the detour tab and begin.',
  'Protecting a 5-minute promise to yourself builds unstoppable self-trust.',
  'Half-focus gets half-results. Give this block 100% of your mind.',
  'You are always one closed tab away from momentum.'
];

/**
 * Selects a non-repeating visual + psychological nudge style across Stages 0..20 (Milestone 39).
 * Rotates formats (mirror stats, builder quotes, breath resets, 10s wait, typing lock)
 * so the user never habituates to static pop-ups.
 *
 * @param {Object} params
 * @returns {{
 *   stage: number,
 *   styleId: string,
 *   badgeLabel: string,
 *   headline: string,
 *   message: string,
 *   quoteText: string,
 *   mirrorStat: string,
 *   frictionMode: 'none' | 'confirm_check' | 'wait_10s' | 'typing_gate',
 *   typingPhrase: string,
 *   visualMode: 'top_bar' | 'mirror_card' | 'shield'
 * }}
 */
export function selectAntiHabituationNudge({
  stage = 1,
  usedStyles = [],
  goal = '',
  cleanTitle = '',
  domain = '',
  category = '',
  severity = 'hard',
  remainingMinutes = 0,
  timeLostSeconds = 0,
  domainStrikes = 0,
  totalClosures = 0,
  baseMessage = ''
}) {
  const goalDisplay = cleanGoalForCopy(goal);
  const siteLabel = domain || 'this detour';
  const timeLeftNote = remainingMinutes > 0 ? `${remainingMinutes}m left` : 'block ending soon';
  const lostLabel = formatDurationHelper(Math.max(15, timeLostSeconds || 0));
  const recentUsed = new Set(Array.isArray(usedStyles) ? usedStyles.slice(-2) : []);

  const pickNonRepeating = (candidates) => {
    const fresh = candidates.filter(c => !recentUsed.has(c.styleId));
    const pool = fresh.length > 0 ? fresh : candidates;
    // Rotate deterministically using stage + strikes so progression feels distinct
    const idx = Math.abs((stage || 0) + (domainStrikes || 0) + (totalClosures || 0)) % pool.length;
    return pool[idx];
  };

  if (severity === 'gentle' || stage === 0) {
    return {
      stage: 0,
      styleId: 'gentle_checkin',
      badgeLabel: 'Gentle Check-In',
      headline: '',
      message: baseMessage || generateEmpatheticNudgeMessage({ goal, cleanTitle, domain, category, severity: 'gentle', remainingMinutes }),
      quoteText: '',
      mirrorStat: '',
      frictionMode: 'none',
      typingPhrase: '',
      visualMode: 'top_bar'
    };
  }

  // Tier A: Stages 1–2 (Awareness & Time Framing)
  if (stage <= 2) {
    const picked = pickNonRepeating([
      {
        styleId: 'light_detour',
        badgeLabel: 'Focus Drift Detected',
        message: baseMessage || generateEmpatheticNudgeMessage({ goal, cleanTitle, domain, category, severity: 'hard', escalationLevel: 1, remainingMinutes })
      },
      {
        styleId: 'time_urgency',
        badgeLabel: `Focus Check • ${timeLeftNote}`,
        message: `You set aside this block for "${goalDisplay}" (${timeLeftNote}). Ready to jump back in?`
      }
    ]);
    return {
      stage,
      ...picked,
      headline: '',
      quoteText: '',
      mirrorStat: '',
      frictionMode: 'none',
      typingPhrase: '',
      visualMode: 'top_bar'
    };
  }

  // Tier B: Stages 3–5 (Reality Mirror & Sharp Builder Quotes)
  if (stage <= 5) {
    const quoteIdx = Math.abs(stage + domainStrikes) % CURATED_FOCUS_PRINCIPLES.length;
    const picked = pickNonRepeating([
      {
        styleId: 'reality_mirror',
        badgeLabel: `Stage ${stage}/20 • Reality Check`,
        headline: `Back on ${siteLabel} again`,
        mirrorStat: `Return #${Math.max(2, domainStrikes + 1)} • ${lostLabel} spent off-task (${timeLeftNote})`,
        quoteText: '',
        message: `You pulled away before, then bounced right back. Reclaim this block for "${goalDisplay}".`
      },
      {
        styleId: 'maker_quote',
        badgeLabel: `Stage ${stage}/20 • Refocus`,
        headline: `Don't trade your block for a feed`,
        mirrorStat: `${timeLeftNote} on "${goalDisplay}"`,
        quoteText: CURATED_FOCUS_PRINCIPLES[quoteIdx],
        message: `Close ${siteLabel} now and put the next few minutes back into "${goalDisplay}".`
      },
      {
        styleId: 'opportunity_cost',
        badgeLabel: `Stage ${stage}/20 • Pattern Break`,
        headline: `Break the loop on ${siteLabel}`,
        mirrorStat: `${totalClosures} tab closes this session • ${lostLabel} drifted`,
        quoteText: '',
        message: `One click moves you back to "${goalDisplay}". Don't let muscle memory run this block.`
      }
    ]);
    return {
      stage,
      ...picked,
      frictionMode: 'none',
      typingPhrase: '',
      visualMode: 'mirror_card'
    };
  }

  // Tier C: Stages 6–10 (Centered Blurred Focus Shield + Pattern Interrupt Check)
  if (stage <= 10) {
    const quoteIdx = Math.abs(stage + 3) % CURATED_FOCUS_PRINCIPLES.length;
    const picked = pickNonRepeating([
      {
        styleId: 'future_self',
        badgeLabel: `Stage ${stage}/20 • Focus Shield`,
        headline: `Check in with yourself`,
        mirrorStat: `${lostLabel} off-task • Return #${Math.max(2, domainStrikes + 1)} to ${siteLabel}`,
        quoteText: '',
        message: `10 minutes from now, will finishing "${goalDisplay}" feel better than scrolling ${siteLabel}?`
      },
      {
        styleId: 'breath_reset',
        badgeLabel: `Stage ${stage}/20 • Urge Reset`,
        headline: `Pause the impulse`,
        mirrorStat: `Closed ${totalClosures}x earlier • ${timeLeftNote}`,
        quoteText: CURATED_FOCUS_PRINCIPLES[quoteIdx],
        message: `Take one slow breath, let the itch pass, and step straight back into "${goalDisplay}".`
      },
      {
        styleId: 'micro_step',
        badgeLabel: `Stage ${stage}/20 • 2-Minute Rule`,
        headline: `Commit to just 2 focused minutes`,
        mirrorStat: `Repeat visit to ${siteLabel}`,
        quoteText: '',
        message: `Close ${siteLabel} and work on "${goalDisplay}" for 120 seconds—momentum does the rest.`
      }
    ]);
    return {
      stage,
      ...picked,
      frictionMode: 'confirm_check',
      typingPhrase: '',
      visualMode: 'shield'
    };
  }

  // Tier D: Stages 11–15 (Strict Shield + 10-Second Wait Gate)
  if (stage <= 15) {
    const picked = pickNonRepeating([
      {
        styleId: 'friction_wait',
        badgeLabel: `Stage ${stage}/20 • High-Friction Lock`,
        headline: `Autopilot Blocked`,
        mirrorStat: `Stage ${stage} Escalation • ${lostLabel} drifted on ${siteLabel}`,
        quoteText: CURATED_FOCUS_PRINCIPLES[stage % CURATED_FOCUS_PRINCIPLES.length],
        message: `Your focus guard is holding ${siteLabel} back. Close it immediately—or wait 10s to override.`
      },
      {
        styleId: 'promise_check',
        badgeLabel: `Stage ${stage}/20 • Commitment Guard`,
        headline: `Protect your block`,
        mirrorStat: `${timeLeftNote} left for "${goalDisplay}"`,
        quoteText: '',
        message: `You chose this focus session on purpose. Don't let a habit loop steal the finish.`
      }
    ]);
    return {
      stage,
      ...picked,
      frictionMode: 'wait_10s',
      typingPhrase: '',
      visualMode: 'shield'
    };
  }

  // Tier E: Stages 16–20 (Maximum Lock-In + Intentional Typing Gate)
  const typingPhrase = 'back to work';
  const picked = pickNonRepeating([
    {
      styleId: 'typing_lock',
      badgeLabel: `Stage ${stage}/20 • Strict Typing Lock`,
      headline: `Intentional Override Required`,
      mirrorStat: `${lostLabel} lost • ${domainStrikes + 1} strikes on ${siteLabel}`,
      quoteText: '',
      message: `Mindless clicks won't dismiss this shield. Close ${siteLabel} now, or type "${typingPhrase}" to override.`
    },
    {
      styleId: 'deep_guard',
      badgeLabel: `Stage ${stage}/20 • Lock-In Guard`,
      headline: `No More Habit Reopens`,
      mirrorStat: `${timeLeftNote} remaining • "${goalDisplay}"`,
      quoteText: 'Discipline is closing the tab the moment you catch yourself drifting.',
      message: `Take back your focus on "${goalDisplay}" right now, or type "${typingPhrase}" below.`
    }
  ]);

  return {
    stage,
    ...picked,
    frictionMode: 'typing_gate',
    typingPhrase,
    visualMode: 'shield'
  };
}

/**
 * Checks whether two words share a common linguistic stem (e.g. "edit" vs "editing", "code" vs "coding").
 * Prevents false distractions when video titles use "edit" but user goal says "editing".
 */
export function stemsMatch(wordA = '', wordB = '') {
  if (!wordA || !wordB) return false;
  const a = wordA.toLowerCase();
  const b = wordB.toLowerCase();
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const stripSuffix = (w) => w.replace(/(ing|ed|s|es|er|tion|ment)$/i, '');
  const stemA = stripSuffix(a);
  const stemB = stripSuffix(b);
  if (stemA.length >= 3 && stemB.length >= 3 && (stemA === stemB || stemA.startsWith(stemB) || stemB.startsWith(stemA))) {
    return true;
  }
  return false;
}

const HARD_DISTRACTION_CLUES = [
  'trailer', 'gameplay', 'gaming', 'playthrough', 'walkthrough',
  'reaction', 'prank', 'shorts', 'funny', 'music video', 'vlog',
  'recipe', 'cooking', 'mukbang', 'salad', 'food', 'snack', 'asmr',
  'minecraft', 'gta', 'roblox', 'fortnite', 'podcast', 'highlights'
];

const OTHER_SITE_DISTRACTION_CLUES = [
  'arcade', 'casino', 'poker', 'betting', 'slot', 'anime', 'manga',
  'webtoon', 'meme', 'gossip', 'celebrity', 'dating', 'tinder', 'bumble',
  'shopping', 'checkout', 'cart', 'add to bag', 'buy now', 'coupon'
];

/**
 * Detects whether the current page represents an auth/login/SSO transition rather than leisurely browsing.
 */
function isLoginOrAuthFlow(titleClean = '', url = '') {
  const titleMatch = /^(sign in|log in|login|sign up|authenticate|verify|passkey)\b|\b(sign in to|log in to)\b/i.test(titleClean);
  const urlLower = (url || '').toLowerCase();
  const pathMatch = /\/(login|signin|sign-in|auth|oauth|sso|verify)\b/.test(urlLower);
  return titleMatch || pathMatch;
}

/**
 * Checks whether any extracted goal keyword matches words in the page title or domain.
 */
function matchesGoalTopics(titleClean = '', domain = '', subjectKeywords = []) {
  if (!subjectKeywords.length) return false;
  const combined = `${titleClean} ${domain}`.toLowerCase();
  const tokens = combined.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  return subjectKeywords.some(keyword => {
    if (combined.includes(keyword)) return true;
    return tokens.some(tw => stemsMatch(tw, keyword));
  });
}

/**
 * Resolves effective category via user override -> curated dict -> storage cache -> 'Other'.
 */
async function resolveEffectiveCategory(domain, appName = null) {
  try {
    return (await getSiteCategory(appName || domain)) || lookupCuratedCategory(domain) || 'Other';
  } catch {
    return lookupCuratedCategory(domain) || 'Other';
  }
}

/**
 * Evaluates a YouTube/video page against the user's goal keywords and entertainment traps.
 */
function evaluateVideoAlignment(titleClean, subjectKeywords) {
  const goalMentionsLeisure = subjectKeywords.some(k =>
    ['food', 'cooking', 'recipe', 'cook', 'bake', 'salad', 'kitchen', 'meal', 'game', 'gaming', 'music'].includes(k)
  );
  if (!goalMentionsLeisure && HARD_DISTRACTION_CLUES.some(clue => titleClean.includes(clue))) {
    return { aligned: false, driftType: 'hard', reason: `Entertainment or leisure video detected ("${titleClean}")` };
  }

  if (subjectKeywords.length > 0) {
    if (matchesGoalTopics(titleClean, '', subjectKeywords)) {
      return { aligned: true, driftType: null, reason: `Video matches goal topic: "${subjectKeywords.join(', ')}"` };
    }
    if (!titleClean || titleClean === 'youtube') {
      return { aligned: false, driftType: 'hard', reason: 'Browsing YouTube feed without specific video' };
    }
    return {
      aligned: false,
      driftType: 'hard',
      reason: `Video "${titleClean}" does not match goal subject ("${subjectKeywords.join(', ')}")`
    };
  }

  const educationalWords = ['tutorial', 'course', 'how to', 'explained', 'lecture', 'guide', 'programming', 'code', 'lesson'];
  if (educationalWords.some(w => titleClean.includes(w))) {
    return { aligned: true, driftType: null, reason: 'Educational video detected' };
  }

  return { aligned: false, driftType: 'hard', reason: `Non-educational video on generic goal ("${titleClean}")` };
}

/**
 * Checks whether two goal keyword arrays have strong semantic overlap (with stem matching).
 */
function hasKeywordOverlap(currKeywords = [], savedKeywords = []) {
  if (!currKeywords.length || !savedKeywords.length) return false;
  let overlapCount = 0;
  for (const cw of currKeywords) {
    if (savedKeywords.some(sw => stemsMatch(cw, sw))) {
      overlapCount += 1;
    }
  }
  const minLen = Math.min(currKeywords.length, savedKeywords.length);
  return overlapCount >= 2 || (overlapCount >= 1 && overlapCount / minLen >= 0.5);
}

/**
 * Checks if the user previously taught NudgeThrough that `domain` is On-Task for a matching goal or session (Milestone 35).
 * Scoped strictly to matching goal contexts so marking x.com On-Task for founder outreach NEVER leaks into algorithm study.
 *
 * @param {Array} feedbackEntries
 * @param {string} domain
 * @param {string} intention
 * @param {string|null} [currentSessionId=null]
 * @returns {Object|null} Matching feedback record or null
 */
export function matchesGoalScopedFeedback(feedbackEntries = [], domain = '', intention = '', currentSessionId = null) {
  const domLower = (domain || '').toLowerCase();
  if (!domLower || !Array.isArray(feedbackEntries) || feedbackEntries.length === 0) {
    return null;
  }

  const currKeywords = extractSubjectKeywords(intention);

  for (const entry of feedbackEntries) {
    if ((entry.domain || '').toLowerCase() !== domLower || entry.verdict !== 'aligned') {
      continue;
    }
    if (currentSessionId && entry.sessionId && entry.sessionId === currentSessionId) {
      return entry;
    }
    if (hasKeywordOverlap(currKeywords, entry.goalKeywords || [])) {
      return entry;
    }
  }
  return null;
}

/**
 * Formats relevant past goal-scoped feedback entries as concise few-shot hints for Gemini Nano / Cloud prompts.
 */
export function formatFeedbackExamplesForPrompt(feedbackEntries = [], intention = '', includeTitles = false) {
  if (!Array.isArray(feedbackEntries) || feedbackEntries.length === 0) return [];
  const currKeywords = extractSubjectKeywords(intention);

  const relevant = feedbackEntries.filter(entry =>
    hasKeywordOverlap(currKeywords, entry.goalKeywords || [])
  );
  const chosen = relevant.slice(0, 5);

  return chosen.map(entry => {
    const titlePart = includeTitles && entry.titleSnippet ? ` ("${cleanContentTitle(entry.titleSnippet, entry.domain)}")` : '';
    const goalPart = entry.goalText || (entry.goalKeywords || []).join(', ');
    return `For goal "${goalPart}", user confirmed "${entry.domain}"${titlePart} is ON-TASK.`;
  });
}

/**
 * Determines whether a specific page/video matches the user's goal and classifies any drift severity (Milestone 29, 34, 35).
 * 
 * @param {string} title - Page or video title
 * @param {string} domain - Visited domain
 * @param {string} category - Category name ('Video', 'Social', 'Reference', 'Other', etc.)
 * @param {string} intention - User's stated focus intention
 * @param {string} [url=''] - Optional full page URL for login/path disambiguation
 * @param {{ feedbackMemory?: Array, sessionId?: string|null } | null} [feedbackContext=null]
 * @returns {{ aligned: boolean, driftType: 'hard' | 'gentle' | null, reason: string }}
 */
export function isContentAlignedWithGoal(title = '', domain = '', category = '', intention = '', url = '', feedbackContext = null) {
  const domLower = (domain || '').toLowerCase();
  const titleClean = (title || '').toLowerCase().replace(/\s*-\s*youtube$/i, '').trim();
  const subjectKeywords = extractSubjectKeywords(intention);
  const alignedCategories = resolveAlignedCategories(intention);

  // 0. Check goal-scoped learned feedback first (Milestone 35)
  if (feedbackContext && Array.isArray(feedbackContext.feedbackMemory)) {
    const learnedMatch = matchesGoalScopedFeedback(
      feedbackContext.feedbackMemory,
      domLower,
      intention,
      feedbackContext.sessionId || null
    );
    if (learnedMatch) {
      return {
        aligned: true,
        driftType: null,
        reason: `Learned from your feedback for similar goals ("${learnedMatch.goalText || domLower}")`
      };
    }
  }

  // 1. Video (YouTube, Netflix, etc.)
  if (category === 'Video' || domLower === 'youtube.com') {
    return evaluateVideoAlignment(titleClean, subjectKeywords);
  }

  // 2. Always treat transitional login/auth flows on non-pure-entertainment sites as aligned
  const pureLeisureDomains = new Set(['tiktok.com', 'instagram.com', 'netflix.com', 'twitch.tv', 'roblox.com']);
  if (!pureLeisureDomains.has(domLower) && isLoginOrAuthFlow(titleClean, url)) {
    return { aligned: true, driftType: null, reason: 'Authentication / sign-in flow' };
  }

  // 3. Direct topic match across title/domain for non-pure-leisure sites
  const topicMatched = matchesGoalTopics(titleClean, domLower, subjectKeywords);

  // 4. Shopping & Entertainment (hard distractions unless explicitly in goal)
  if (category === 'Shopping' || category === 'Entertainment') {
    if (alignedCategories.has(category)) {
      return { aligned: true, driftType: null, reason: `Category [${category}] is aligned with goal` };
    }
    return { aligned: false, driftType: 'hard', reason: `Category [${category}] is unrelated to goal` };
  }

  // 5. Social Media (distinguish career/outreach & on-topic threads from idle feeds)
  if (category === 'Social') {
    if (domLower === 'linkedin.com' && (hasCareerOutreachIntent(intention) || topicMatched)) {
      return { aligned: true, driftType: null, reason: 'Professional outreach / career work on LinkedIn' };
    }
    if (alignedCategories.has('Social')) {
      return { aligned: true, driftType: null, reason: 'Social platform aligns with outreach/marketing goal' };
    }
    if ((domLower === 'x.com' || domLower === 'twitter.com' || domLower === 'reddit.com') && topicMatched) {
      return { aligned: true, driftType: null, reason: `On-topic research on ${domLower}` };
    }
    return { aligned: false, driftType: 'hard', reason: `Social browsing on ${domLower || 'social'} is off-task` };
  }

  // 6. Reference & News: Allow if aligned by intent OR topic match; otherwise flag as GENTLE tangent drift
  if (category === 'Reference' || category === 'News') {
    if (alignedCategories.has(category) || topicMatched) {
      return { aligned: true, driftType: null, reason: `${category} reading supports goal` };
    }
    return {
      aligned: false,
      driftType: 'gentle',
      reason: `Adjacent [${category}] reading on "${cleanContentTitle(title, domLower) || domLower}" — check if still moving goal forward`
    };
  }

  // 7. Core Work Categories (Docs, Coding, Productivity, Email, Communication)
  if (alignedCategories.has(category) || category === 'Email' || category === 'Communication') {
    return { aligned: true, driftType: null, reason: `Category [${category}] is aligned` };
  }

  // 8. Unknown ('Other') domains: Innocent unless showing explicit distraction clues
  const combinedOtherText = `${titleClean} ${domLower}`;
  if (OTHER_SITE_DISTRACTION_CLUES.some(clue => combinedOtherText.includes(clue)) && !topicMatched) {
    return { aligned: false, driftType: 'hard', reason: `Leisure or shopping page detected on ${domLower}` };
  }

  return {
    aligned: true,
    driftType: null,
    reason: topicMatched ? `Matches goal keywords on ${domLower}` : `Active work or exploration on ${domLower}`
  };
}

/**
 * Selects the dominant distraction domain/title from an accumulated map.
 */
function pickTopCulprit(map) {
  let top = { domain: '', title: '', category: '', seconds: 0 };
  for (const [domain, data] of Object.entries(map)) {
    if (data.seconds > top.seconds) {
      top = { domain, title: data.title, category: data.category || 'Distraction', seconds: data.seconds };
    }
  }
  return top;
}

/**
 * Category & Severity-Aware Semantic Focus Classifier (Milestones 27, 29, 34).
 * Evaluates hard distractions vs gentle tangent drift against user intention.
 * 
 * @param {Object} payload - Session intention, remaining minutes, timeline chunks
 * @returns {Promise<Object>} Evaluated decision object with category breakdown and severity tier
 */
export async function evaluateWithLocalSemantic(payload) {
  const intention = (payload.intention || '').trim();
  const chunks = Array.isArray(payload.timelineChunks) ? payload.timelineChunks : [];
  const remainingMinutes = payload.remainingMinutes || 0;

  let feedbackMemory = Array.isArray(payload.feedbackMemory) ? payload.feedbackMemory : [];
  if (!feedbackMemory.length) {
    try {
      feedbackMemory = await getGoalFeedbackMemory();
    } catch {}
  }
  const feedbackContext = {
    feedbackMemory,
    sessionId: payload.sessionId || null
  };

  let totalDuration = 0;
  let alignedDuration = 0;
  let hardDuration = 0;
  let gentleDuration = 0;

  const categoryDurations = {};
  const hardMap = {};
  const gentleMap = {};

  const trackOffTask = (map, domain, title, category, dur) => {
    if (!map[domain]) {
      map[domain] = { seconds: 0, title: '', category };
    }
    map[domain].seconds += dur;
    if (title && (!map[domain].title || map[domain].title === 'YouTube')) {
      map[domain].title = title;
    }
  };

  for (const chunk of chunks) {
    const domain = (chunk.domain || '').toLowerCase();
    const appName = chunk.appName || null;
    const title = (chunk.title || '').trim();
    const url = chunk.url || '';
    const dur = chunk.durationSeconds || 0;
    totalDuration += dur;

    const category = await resolveEffectiveCategory(domain, appName);
    categoryDurations[category] = (categoryDurations[category] || 0) + dur;

    const contentCheck = isContentAlignedWithGoal(title, domain, category, intention, url, feedbackContext);
    if (contentCheck.aligned) {
      alignedDuration += dur;
    } else if (contentCheck.driftType === 'gentle') {
      gentleDuration += dur;
      trackOffTask(gentleMap, domain, title, category, dur);
    } else {
      hardDuration += dur;
      trackOffTask(hardMap, domain, title, category, dur);
    }
  }

  // If no browsing happened in window (user working in IDE/terminal/reading offline)
  if (totalDuration === 0) {
    return {
      status: 'focused',
      severity: 'gentle',
      alignment_score: 95,
      nudge_warranted: false,
      reasoning: `Deep offline work detected for goal: "${payload.intention}".`,
      nudge_message: `Great focus! Keep building your momentum on "${payload.intention}".`,
      category_breakdown: categoryDurations
    };
  }

  const offTaskDuration = hardDuration + gentleDuration;
  const hardRatio = hardDuration / totalDuration;
  const offTaskRatio = offTaskDuration / totalDuration;
  const alignmentScore = Math.max(5, Math.min(100, Math.round((alignedDuration / totalDuration) * 100)));

  // Recency Guard (Milestone 30): If the user already self-corrected to an aligned tab for >= 15s,
  // suppress stale alerts for an older distraction in the window.
  const lastChunk = chunks.length > 0 ? chunks[chunks.length - 1] : null;
  let lastChunkCheck = null;
  if (lastChunk) {
    const lastDom = (lastChunk.domain || '').toLowerCase();
    const lastCat = await resolveEffectiveCategory(lastDom, lastChunk.appName || null);
    lastChunkCheck = isContentAlignedWithGoal(lastChunk.title || '', lastDom, lastCat, intention, lastChunk.url || '', feedbackContext);
    if ((lastChunk.durationSeconds || 0) >= 15 && lastChunkCheck.aligned) {
      return {
        status: 'focused',
        severity: 'gentle',
        alignment_score: Math.max(75, alignmentScore),
        nudge_warranted: false,
        reasoning: `User self-corrected and is currently engaged in aligned content ("${lastChunk.title || lastChunk.domain}").`,
        nudge_message: `Great focus! Keep building your momentum on "${payload.intention}".`,
        category_breakdown: categoryDurations
      };
    }
  }

  // Tier 1: Hard Distraction Trigger (>= 15s & >= 30% of window, >= 10s & >= 80%, OR currently active hard distraction >= 25s)
  const isTrailingHardDistraction = Boolean(lastChunkCheck && !lastChunkCheck.aligned && lastChunkCheck.driftType !== 'gentle');
  const hardNudgeWarranted =
    (hardDuration >= 15 && hardRatio >= 0.3) ||
    (hardDuration >= 10 && hardRatio >= 0.8) ||
    (isTrailingHardDistraction && hardDuration >= 25);
  if (hardNudgeWarranted) {
    const culprit = pickTopCulprit(hardMap);
    const sanitizedTitle = cleanContentTitle(culprit.title, culprit.domain);
    const targetLabel = sanitizedTitle && sanitizedTitle !== 'YouTube' ? `"${sanitizedTitle}"` : culprit.domain;
    const categoryLabel = culprit.category ? `[${culprit.category}] ` : '';

    return {
      status: 'distracted',
      severity: 'hard',
      alignment_score: alignmentScore,
      nudge_warranted: true,
      flagged_domain: culprit.domain,
      flagged_title: sanitizedTitle,
      flagged_seconds: culprit.seconds,
      reasoning: `Goal is "${payload.intention}", but spent ${formatDurationHelper(culprit.seconds)} on ${categoryLabel}${targetLabel}.`,
      nudge_message: generateEmpatheticNudgeMessage({
        goal: payload.intention,
        cleanTitle: sanitizedTitle,
        domain: culprit.domain,
        category: culprit.category,
        severity: 'hard',
        remainingMinutes
      }),
      category_breakdown: categoryDurations
    };
  }

  // Tier 2: Gentle Tangent Drift Trigger (patient: waits >= 120s of tangent reading, or >= 90s if >= 80% tangent)
  const gentleNudgeWarranted = (gentleDuration >= 120 && offTaskRatio >= 0.4) || (gentleDuration >= 90 && offTaskRatio >= 0.8);
  if (gentleNudgeWarranted) {
    const culprit = pickTopCulprit(gentleMap);
    const sanitizedTitle = cleanContentTitle(culprit.title, culprit.domain);
    const targetLabel = sanitizedTitle || culprit.domain;

    return {
      status: 'drifting',
      severity: 'gentle',
      alignment_score: alignmentScore,
      nudge_warranted: true,
      flagged_domain: culprit.domain,
      flagged_title: sanitizedTitle,
      flagged_seconds: culprit.seconds,
      reasoning: `Slow tangent reading in [${culprit.category}] ${targetLabel} for ${formatDurationHelper(culprit.seconds)}.`,
      nudge_message: generateEmpatheticNudgeMessage({
        goal: payload.intention,
        cleanTitle: sanitizedTitle,
        domain: culprit.domain,
        category: culprit.category,
        severity: 'gentle',
        remainingMinutes
      }),
      category_breakdown: categoryDurations
    };
  }

  // Monitoring sub-threshold drift
  if (offTaskDuration > 5 && offTaskRatio >= 0.3) {
    const activeMap = hardDuration > 0 ? hardMap : gentleMap;
    const culprit = pickTopCulprit(activeMap);
    const targetLabel = cleanContentTitle(culprit.title, culprit.domain) || culprit.domain;
    return {
      status: 'drifting',
      severity: gentleDuration > hardDuration ? 'gentle' : 'hard',
      alignment_score: alignmentScore,
      nudge_warranted: false,
      reasoning: `Brief detour into ${targetLabel} (${offTaskDuration}s). Monitoring focus.`,
      nudge_message: `Brief detour detected. Keep your momentum going on "${payload.intention}".`,
      category_breakdown: categoryDurations
    };
  }

  return {
    status: 'focused',
    severity: 'gentle',
    alignment_score: alignmentScore,
    nudge_warranted: false,
    reasoning: `Browsing activity aligns with your focus goals for "${payload.intention}".`,
    nudge_message: `Solid focus! You're making steady progress on "${payload.intention}".`,
    category_breakdown: categoryDurations
  };
}

/**
 * Detects whether Chrome's Built-in On-Device AI (Gemini Nano) is available.
 * Checks modern globalThis.LanguageModel API first, then falls back to legacy globalThis.ai.languageModel.
 * 
 * @returns {Promise<{ available: boolean, status: string, apiVersion: string }>}
 */
export async function getNanoModelAvailability() {
  // 1. Current Chrome standard (LanguageModel)
  if (typeof globalThis.LanguageModel !== 'undefined' && typeof globalThis.LanguageModel.availability === 'function') {
    try {
      const avail = await globalThis.LanguageModel.availability();
      return {
        available: avail === 'readily' || avail === 'after-download',
        status: avail,
        apiVersion: 'LanguageModel-v2'
      };
    } catch (e) {
      console.debug('[NudgeThrough] LanguageModel.availability check error:', e.message);
    }
  }

  // 2. Legacy / Origin Trial (ai.languageModel)
  const aiHost = typeof ai !== 'undefined' ? ai : (globalThis.chrome?.aiOriginTrial || null);
  if (aiHost && aiHost.languageModel && typeof aiHost.languageModel.capabilities === 'function') {
    try {
      const caps = await aiHost.languageModel.capabilities();
      return {
        available: caps.available !== 'no',
        status: caps.available,
        apiVersion: 'ai.languageModel-v1'
      };
    } catch (e) {
      console.debug('[NudgeThrough] ai.languageModel.capabilities check error:', e.message);
    }
  }

  return {
    available: false,
    status: 'unavailable',
    apiVersion: 'none'
  };
}

export function formatDurationHelper(totalSeconds) {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Tests connection to the chosen AI provider with the provided API key.
 * 
 * @param {'gemini' | 'openai'} provider
 * @param {string} apiKey
 * @param {string} [model]
 * @returns {Promise<{ success: boolean, message: string }>}
 */
export async function testAIConnection(provider, apiKey, model) {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) {
    return { success: false, message: 'API key cannot be empty.' };
  }

  try {
    if (provider === 'gemini') {
      const activeModel = model || GEMINI_DEFAULT_MODEL;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
      
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: 'Respond with OK' }]
            }
          ],
          generationConfig: {
            maxOutputTokens: 5
          }
        })
      });

      if (response.ok) {
        return { success: true, message: 'Google Gemini connected successfully!' };
      }

      const errorData = await response.json().catch(() => ({}));
      const errorMsg = errorData?.error?.message || `HTTP ${response.status} ${response.statusText}`;
      return { success: false, message: `Gemini Error: ${errorMsg}` };
    }

    if (provider === 'openai') {
      const url = 'https://api.openai.com/v1/models';
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${cleanKey}`
        }
      });

      if (response.ok) {
        return { success: true, message: 'OpenAI connected successfully!' };
      }

      const errorData = await response.json().catch(() => ({}));
      const errorMsg = errorData?.error?.message || `HTTP ${response.status} ${response.statusText}`;
      return { success: false, message: `OpenAI Error: ${errorMsg}` };
    }

    return { success: false, message: `Unsupported provider: "${provider}"` };
  } catch (error) {
    return { success: false, message: `Network/Fetch Error: ${error.message}` };
  }
}

// -------------------------------------------------------------
// Site Category Classifier & Single-Shot Cache Engine (Milestone 26)
// -------------------------------------------------------------

/**
 * Builds a constrained classification prompt for unknown sites and apps.
 */
function buildCategoryClassificationPrompt(domainOrApp, pageTitle = '') {
  const allowed = STANDARD_CATEGORIES.join(', ');
  return `You are a web classifier. Classify the website or web application into exactly ONE of these categories:
[${allowed}]

Website/App: "${domainOrApp}"${pageTitle ? `\nPage Title: "${pageTitle.slice(0, 100)}"` : ''}

Rules:
1. Return ONLY a strict JSON object: {"category": "<one of the exact categories listed above>"}
2. Do not invent new categories unless none of the categories remotely fit.
3. If unsure, choose "Other".`;
}

/**
 * Executes a prompt against Chrome's Built-in AI (Prompt API / Gemini Nano).
 * Supports both modern LanguageModel API and legacy ai.languageModel API.
 */
async function promptOnDeviceNano(prompt, systemPrompt = 'Output strict JSON only.') {
  try {
    // 1. Modern Chrome LanguageModel API
    if (typeof globalThis.LanguageModel !== 'undefined' && typeof globalThis.LanguageModel.availability === 'function') {
      const avail = await globalThis.LanguageModel.availability();
      if (avail === 'readily' || avail === 'after-download') {
        const session = await globalThis.LanguageModel.create({ systemPrompt });
        return await session.prompt(prompt);
      }
    }

    // 2. Legacy / Origin Trial ai.languageModel API
    const aiHost = typeof ai !== 'undefined' ? ai : (globalThis.chrome?.aiOriginTrial || null);
    if (aiHost && aiHost.languageModel) {
      const capabilities = await aiHost.languageModel.capabilities();
      if (capabilities.available !== 'no') {
        const session = await aiHost.languageModel.create({ systemPrompt });
        return await session.prompt(prompt);
      }
    }
  } catch (err) {
    console.debug('[NudgeThrough] On-Device Nano prompt failed:', err.message);
  }
  return null;
}

/**
 * Single-shot classification using Google Gemini Cloud.
 */
async function classifyWithCloudGemini(domainOrApp, pageTitle, apiKey, model = GEMINI_DEFAULT_MODEL) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt = buildCategoryClassificationPrompt(domainOrApp, pageTitle);

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1
      }
    })
  });

  if (!response.ok) throw new Error(`Gemini classification failed: ${response.status}`);
  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

/**
 * Single-shot classification using OpenAI Cloud.
 */
async function classifyWithCloudOpenAI(domainOrApp, pageTitle, apiKey, model = OPENAI_DEFAULT_MODEL) {
  const url = 'https://api.openai.com/v1/chat/completions';
  const prompt = buildCategoryClassificationPrompt(domainOrApp, pageTitle);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You are a web classifier. Output strict JSON only.' },
        { role: 'user', content: prompt }
      ],
      temperature: 0.1
    })
  });

  if (!response.ok) throw new Error(`OpenAI classification failed: ${response.status}`);
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  return content ? JSON.parse(content) : null;
}

/**
 * Normalizes raw category output into our standard taxonomy,
 * preventing duplicates or slight spelling variations.
 */
export function normalizeCategory(rawCategory) {
  if (!rawCategory || typeof rawCategory !== 'string') return 'Other';
  const trimmed = rawCategory.trim();

  // Exact case-insensitive match against standard taxonomy
  const directMatch = STANDARD_CATEGORIES.find(c => c.toLowerCase() === trimmed.toLowerCase());
  if (directMatch) return directMatch;

  // Semantic alias mappings
  const lower = trimmed.toLowerCase();
  if (lower.includes('video') || lower.includes('stream') || lower.includes('movie')) return 'Video';
  if (lower.includes('social') || lower.includes('community') || lower.includes('chat')) return 'Social';
  if (lower.includes('code') || lower.includes('dev') || lower.includes('program')) return 'Coding';
  if (lower.includes('doc') || lower.includes('note') || lower.includes('write')) return 'Docs';
  if (lower.includes('mail')) return 'Email';
  if (lower.includes('shop') || lower.includes('store') || lower.includes('buy') || lower.includes('commerce')) return 'Shopping';
  if (lower.includes('learn') || lower.includes('edu') || lower.includes('wiki') || lower.includes('reference')) return 'Reference';
  if (lower.includes('game') || lower.includes('music') || lower.includes('entertain')) return 'Entertainment';
  if (lower.includes('news') || lower.includes('press') || lower.includes('article') || lower.includes('journal')) return 'News';
  if (lower.includes('productivity') || lower.includes('task') || lower.includes('project') || lower.includes('manage')) return 'Productivity';
  if (lower.includes('meeting') || lower.includes('call') || lower.includes('conference')) return 'Communication';

  return 'Other';
}

/**
 * Classifies an unknown domain or app name using on-device Nano or Cloud AI,
 * and caches the result permanently in chrome.storage.local (Milestone 26).
 * 
 * @param {string} domainOrApp - The domain or app name to classify
 * @param {string} [pageTitle] - Optional page title for disambiguation
 * @param {Object} [aiConfig] - Optional provider config
 * @returns {Promise<string>} Validated category name
 */
export async function classifyUnknownSite(domainOrApp, pageTitle = '', aiConfig = null) {
  if (!domainOrApp) return 'Other';

  // 1. Fast path: check if already known in user overrides, curated list, or storage cache
  const existing = await getSiteCategory(domainOrApp);
  if (existing) return existing;

  if (!aiConfig) {
    try {
      aiConfig = await getAIConfig();
    } catch {
      aiConfig = {};
    }
  }

  let rawResult = null;

  // 2. Try Chrome Built-in Nano first (zero latency, offline, private)
  try {
    const prompt = buildCategoryClassificationPrompt(domainOrApp, pageTitle);
    const nanoRaw = await promptOnDeviceNano(prompt, 'You are a web classifier. Output strict JSON only.');
    if (nanoRaw) {
      const match = nanoRaw.match(/\{[\s\S]*\}/);
      if (match) rawResult = JSON.parse(match[0]);
    }
  } catch (err) {
    console.debug('[NudgeThrough] Nano classification unavailable:', err.message);
  }

  // 3. Try Cloud AI if user configured BYOK
  if (!rawResult && aiConfig?.apiKey) {
    try {
      if (aiConfig.provider === 'gemini') {
        rawResult = await classifyWithCloudGemini(domainOrApp, pageTitle, aiConfig.apiKey, aiConfig.model);
      } else if (aiConfig.provider === 'openai') {
        rawResult = await classifyWithCloudOpenAI(domainOrApp, pageTitle, aiConfig.apiKey, aiConfig.model);
      }
    } catch (err) {
      console.warn('[NudgeThrough] Cloud classification failed:', err.message);
    }
  }

  // 4. Normalize and validate result against standard taxonomy
  const category = normalizeCategory(rawResult?.category || 'Other');

  // 5. Cache the result in storage so this site is never queried again
  await saveCachedSiteCategory(domainOrApp, category);

  return category;
}

/**
 * Unified getter: returns site category from the 3-tier hierarchy,
 * or triggers a single-shot AI classification if not yet categorized.
 * 
 * @param {string} domainOrApp 
 * @param {string} [pageTitle] 
 * @returns {Promise<string>}
 */
export async function getOrClassifySiteCategory(domainOrApp, pageTitle = '') {
  const existing = await getSiteCategory(domainOrApp);
  if (existing) return existing;
  return await classifyUnknownSite(domainOrApp, pageTitle);
}

