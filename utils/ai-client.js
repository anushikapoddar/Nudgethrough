/**
 * Lightweight client for Google Gemini & OpenAI API integration (Milestones 18 & 19).
 * Zero external dependencies — uses native fetch() inside the Manifest V3 Service Worker.
 */

import { STANDARD_CATEGORIES, lookupCuratedCategory } from './categories.js';
import { getSiteCategory, saveCachedSiteCategory, getAIConfig } from '../background/storage.js';

const GEMINI_DEFAULT_MODEL = 'gemini-1.5-flash';
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

/**
 * Evaluates a focus session's browsing timeline using our Hybrid AI Architecture (Milestone 19).
 * 
 * Evaluation Waterfall:
 * 1. On-Device Chrome Built-in AI (Gemini Nano) if available
 * 2. Cloud LLM (Google Gemini or OpenAI) if user configured custom BYOK key
 * 3. Local Semantic Classifier (100% offline, zero-latency, zero-cost fallback)
 * 
 * @param {Object} payload - Session intention, remaining minutes, timeline chunks
 * @param {Object} aiConfig - Saved provider config
 * @returns {Promise<Object>} Standardized decision object
 */
export async function evaluateTimelineSession(payload, aiConfig = {}) {
  const provider = aiConfig.provider || 'local';
  const apiKey = (aiConfig.apiKey || '').trim();

  // Tier 1 & 2: Cloud BYOK if explicitly configured with an active key
  if ((provider === 'gemini' || provider === 'openai') && apiKey) {
    const cloudPayload = sanitizeCloudPayload(payload, Boolean(aiConfig.shareTitles));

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

  // Tier 1: Try Chrome's Built-in On-Device AI (Gemini Nano via Prompt API)
  try {
    const nanoDecision = await evaluateWithChromeNano(payload);
    if (nanoDecision) {
      return { ...nanoDecision, engine_used: 'on-device-nano' };
    }
  } catch (error) {
    console.debug('[NudgeThrough] Chrome Nano not available on this browser:', error.message);
  }

  // Tier 3: Local Semantic Classifier (100% Offline, Zero-Cost, Instant Fallback)
  const localDecision = await evaluateWithLocalSemantic(payload);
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
  return `You are NudgeThrough, an empathetic AI Focus Coach.
Evaluate whether the user's browsing activity over their active focus session aligns with their stated goal.

User Goal: "${payload.intention}"
Time Remaining: ${payload.remainingMinutes} minutes (out of ${payload.targetDurationMinutes}m total)
Recent Timeline Chunks (with page/video titles):
${JSON.stringify(payload.timelineChunks, null, 2)}

Instructions:
1. Examine BOTH the domain and the specific page/video title for each chunk.
2. CRITICAL VIDEO RELEVANCE RULE:
   - Do NOT mark YouTube videos as aligned merely because the user's goal contains words like "video", "watch", or "youtube".
   - The SPECIFIC video title must directly match the specific subject topic of the goal.
   - For example: if the goal is "Watch video editing tutorials", watching cooking/food recipes, gaming, or general science videos is an unrelated DISTRACTION.
3. If the user spent over 60 seconds on an unrelated video or distraction, set nudge_warranted to true.
4. Output STRICT JSON only matching this schema:
{
  "status": "focused" | "distracted" | "neutral",
  "alignment_score": number (0 to 100),
  "nudge_warranted": boolean,
  "reasoning": "Brief explanation noting the specific page/video title if distracted",
  "nudge_message": "Warm, encouraging 1-sentence coach nudge (creative, punchy, max 80 chars, e.g. 'Save the recipe for dinner! Let\\'s get back to video editing.'). Do not include robotic category tags like [Video] or raw URLs."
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

/**
 * Resolves which categories are considered aligned (productive) for a given user goal (Milestone 27).
 * Maps intent keywords and context to allowed taxonomy categories.
 * 
 * @param {string} intention - User's stated focus intention
 * @returns {Set<string>} Set of aligned category names
 */
export function resolveAlignedCategories(intention = '') {
  const text = (intention || '').toLowerCase();
  const words = text.split(/[\s,._-]+/).filter(Boolean);

  // Core work & productivity categories are aligned by default in any focus block
  const aligned = new Set(['Docs', 'Coding', 'Reference', 'Productivity']);

  // Communication & Email
  const allowsComms = words.some(w => [
    'email', 'inbox', 'mail', 'slack', 'message', 'meeting', 'client',
    'team', 'chat', 'sync', 'call', 'reply', 'respond', 'communication'
  ].includes(w));
  if (allowsComms) {
    aligned.add('Email');
    aligned.add('Communication');
  }

  // Video
  const allowsVideo = words.some(w => [
    'video', 'youtube', 'tutorial', 'watch', 'lecture', 'course',
    'learn', 'class', 'study', 'stream', 'explanation', 'guide'
  ].includes(w));
  if (allowsVideo) {
    aligned.add('Video');
  }

  // Social
  const allowsSocial = words.some(w => [
    'social', 'marketing', 'post', 'tweet', 'x', 'twitter', 'reddit',
    'linkedin', 'community', 'campaign', 'outreach', 'branding', 'audience', 'growth'
  ].includes(w));
  if (allowsSocial) {
    aligned.add('Social');
  }

  // Shopping
  const allowsShopping = words.some(w => [
    'shop', 'shopping', 'buy', 'order', 'purchase', 'gift', 'amazon', 'store', 'cart', 'supplies'
  ].includes(w));
  if (allowsShopping) {
    aligned.add('Shopping');
  }

  // Entertainment / Music
  const allowsEntertainment = words.some(w => [
    'music', 'podcast', 'lofi', 'listen', 'audio', 'relax', 'sound'
  ].includes(w));
  if (allowsEntertainment) {
    aligned.add('Entertainment');
  }

  // News
  const allowsNews = words.some(w => [
    'news', 'article', 'journal', 'paper', 'current', 'events', 'reading'
  ].includes(w));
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
  'my', 'me', 'i', 'is', 'it', 'some', 'any', 'how'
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
 * Generates an empathetic, creative, context-aware coaching nudge (Milestone 31).
 * Eliminates robotic brackets like "[Video]" and mechanical phrasing.
 * 
 * @param {Object} options
 * @param {string} options.goal - User's focus intention
 * @param {string} options.cleanTitle - Sanitized page/video title
 * @param {string} options.domain - Visited domain (e.g. youtube.com)
 * @param {string} options.category - Category ('Video', 'Social', etc.)
 * @param {number} [options.remainingMinutes=0]
 * @returns {string} Punchy, motivating nudge copy
 */
export function generateEmpatheticNudgeMessage({ goal = '', cleanTitle = '', domain = '', category = '', remainingMinutes = 0 }) {
  const goalClean = goal.replace(/^(to|i want to|i need to|learn)\s+/i, '').trim();
  const goalDisplay = goalClean || goal || 'your goal';
  const titleDisplay = cleanTitle ? `"${cleanTitle}"` : domain;
  const titleLower = (cleanTitle || '').toLowerCase();

  // 1. Food / Cooking Detours
  const foodWords = ['recipe', 'cooking', 'pasta', 'salad', 'food', 'snack', 'bake', 'chef', 'kitchen', 'cook', 'meal', 'dessert', 'curry', 'sauce'];
  const isFood = foodWords.some(w => titleLower.includes(w));
  if (isFood) {
    return `Save the recipe for dinner! Let's get back into ${goalDisplay}.`;
  }

  // 2. Shopping Detours
  if (category === 'Shopping' || domain === 'amazon.com' || domain === 'ebay.com') {
    return `Quick shopping pause on ${domain || 'shopping'} — let's keep your focus on ${goalDisplay}!`;
  }

  // 3. Social Media & Infinite Feeds
  const isSocial = ['instagram.com', 'x.com', 'twitter.com', 'tiktok.com', 'reddit.com', 'facebook.com'].includes(domain);
  if (isSocial) {
    return `Easy to get lost scrolling! Ready to jump back into ${goalDisplay}?`;
  }

  // 3. Entertainment, Gaming, Shows, Detours
  if (category === 'Entertainment' || category === 'Video' || domain === 'youtube.com' || domain === 'netflix.com') {
    return `Caught you on a detour! Ready to dive back into ${goalDisplay}?`;
  }

  // 4. General Detours
  return `Quick check-in: ready to refocus on ${goalDisplay}?`;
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

/**
 * Determines whether a specific page or video title matches the user's specific focus goal (Milestone 29).
 * Resolves the issue where watching random YouTube videos (e.g. food/salad, gaming) slipped through.
 * 
 * @param {string} title - Page or video title
 * @param {string} domain - Visited domain
 * @param {string} category - Category name ('Video', 'Social', etc.)
 * @param {string} intention - User's stated focus intention
 * @returns {{ aligned: boolean, reason: string }}
 */
export function isContentAlignedWithGoal(title = '', domain = '', category = '', intention = '') {
  const titleClean = (title || '').toLowerCase().replace(/\s*-\s*youtube$/i, '').trim();
  const subjectKeywords = extractSubjectKeywords(intention);

  // If visiting Video (e.g. YouTube):
  if (category === 'Video' || domain === 'youtube.com') {
    // 1. Hard entertainment & non-work clues
    const entertainmentClues = [
      'trailer', 'gameplay', 'gaming', 'playthrough', 'walkthrough',
      'reaction', 'prank', 'shorts', 'funny', 'music video', 'vlog',
      'recipe', 'cooking', 'mukbang', 'salad', 'food', 'snack', 'asmr',
      'minecraft', 'gta', 'roblox', 'fortnite', 'podcast', 'highlights'
    ];
    const isExplicitEntertainment = entertainmentClues.some(clue => titleClean.includes(clue));
    
    // Only allow food/cooking if user's goal was specifically about food/cooking
    const goalMentionsFood = subjectKeywords.some(k => ['food', 'cooking', 'recipe', 'cook', 'bake', 'salad', 'kitchen', 'meal'].includes(k));
    if (isExplicitEntertainment && !goalMentionsFood) {
      return { aligned: false, reason: `Entertainment or leisure video detected ("${titleClean}")` };
    }

    // 2. If the user specified core subject keywords (e.g. "editing", "post training", "docker")
    if (subjectKeywords.length > 0) {
      const titleWords = titleClean.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
      // Check if title matches ANY of the user's subject keywords (direct substring or stem match)
      const matchesSubject = subjectKeywords.some(keyword => {
        if (titleClean.includes(keyword)) return true;
        return titleWords.some(tw => stemsMatch(tw, keyword));
      });
      if (matchesSubject) {
        return { aligned: true, reason: `Video matches goal topic: "${subjectKeywords.join(', ')}"` };
      }

      // If user is on YouTube home or browse page with no specific video title
      if (!titleClean || titleClean === 'youtube') {
        return { aligned: false, reason: 'Browsing YouTube feed without specific video' };
      }

      // Subject was specified, but video title doesn't match! (e.g. cucumber salad video during editing goal)
      return { 
        aligned: false, 
        reason: `Video "${titleClean}" does not match goal subject ("${subjectKeywords.join(', ')}")` 
      };
    }

    // 3. If goal was purely generic (e.g. "Watch video" with zero subject keywords):
    // Only allow if title has clear educational indicators
    const educationalWords = ['tutorial', 'course', 'how to', 'explained', 'lecture', 'guide', 'programming', 'code', 'lesson'];
    const isEducational = educationalWords.some(w => titleClean.includes(w));
    if (isEducational) {
      return { aligned: true, reason: 'Educational video detected' };
    }

    return { aligned: false, reason: `Non-educational video on generic goal ("${titleClean}")` };
  }

  // Non-video: check general category alignment
  const alignedCategories = resolveAlignedCategories(intention);
  const isAligned = alignedCategories.has(category);
  return { 
    aligned: isAligned, 
    reason: isAligned ? `Category [${category}] is aligned` : `Category [${category}] is not aligned` 
  };
}

/**
 * Category-Aware Semantic Focus Classifier (Milestone 27 & 29).
 * Compares browsing time across category buckets against the user's focus goal.
 * Resolves each site/app via 3-tier taxonomy and validates specific video titles against goal subjects.
 * 
 * @param {Object} payload - Session intention, remaining minutes, timeline chunks
 * @returns {Promise<Object>} Evaluated decision object with category breakdown
 */
export async function evaluateWithLocalSemantic(payload) {
  const intention = (payload.intention || '').trim();
  const intentionLower = intention.toLowerCase();
  const chunks = Array.isArray(payload.timelineChunks) ? payload.timelineChunks : [];
  const remainingMinutes = payload.remainingMinutes || 0;

  let totalDuration = 0;
  let alignedDuration = 0;
  let distractionDuration = 0;

  const categoryDurations = {};
  const distractionMap = {};

  for (const chunk of chunks) {
    const domain = (chunk.domain || '').toLowerCase();
    const appName = chunk.appName || null;
    const title = (chunk.title || '').trim();
    const dur = chunk.durationSeconds || 0;
    totalDuration += dur;

    // 1. Resolve site/app category using 3-tier hierarchy (overrides -> curated -> cache)
    let category = null;
    try {
      category = (await getSiteCategory(appName || domain)) || lookupCuratedCategory(domain) || 'Other';
    } catch {
      category = lookupCuratedCategory(domain) || 'Other';
    }

    categoryDurations[category] = (categoryDurations[category] || 0) + dur;

    // 2. Content-Aware Alignment Check (Milestone 29: validates specific video titles against goal topics)
    const contentCheck = isContentAlignedWithGoal(title, domain, category, intention);
    let isChunkAligned = contentCheck.aligned;

    if (category === 'Email' || category === 'Communication') {
      // Brief email/comms during work is tolerated
      isChunkAligned = true;
    }

    // 3. Accumulate aligned vs distraction metrics
    if (!isChunkAligned) {
      distractionDuration += dur;
      if (!distractionMap[domain]) {
        distractionMap[domain] = { seconds: 0, title: '', category };
      }
      distractionMap[domain].seconds += dur;
      if (title && (!distractionMap[domain].title || distractionMap[domain].title === 'YouTube')) {
        distractionMap[domain].title = title;
      }
    } else {
      alignedDuration += dur;
    }
  }

  // Find the primary distraction culprit
  let topDistractionDomain = '';
  let topDistractionTitle = '';
  let topDistractionCategory = '';
  let topDistractionSeconds = 0;
  for (const [dom, data] of Object.entries(distractionMap)) {
    if (data.seconds > topDistractionSeconds) {
      topDistractionSeconds = data.seconds;
      topDistractionDomain = dom;
      topDistractionTitle = data.title;
      topDistractionCategory = data.category || 'Distraction';
    }
  }

  // If no browsing happened in window (user working in IDE/terminal/reading offline)
  if (totalDuration === 0) {
    return {
      status: 'focused',
      alignment_score: 95,
      nudge_warranted: false,
      reasoning: `Deep offline work detected for goal: "${payload.intention}".`,
      nudge_message: `Great focus! Keep building your momentum on "${payload.intention}".`,
      category_breakdown: categoryDurations
    };
  }

  const distractionRatio = distractionDuration / totalDuration;
  const alignmentScore = Math.max(5, Math.min(100, Math.round((alignedDuration / totalDuration) * 100)));

  // Recency Guard (Milestone 30): If the user already self-corrected to an aligned tab for >= 15s,
  // do not penalize them or fire a stale nudge for an older past distraction!
  const lastChunk = chunks.length > 0 ? chunks[chunks.length - 1] : null;
  let isRecentChunkAligned = false;
  if (lastChunk) {
    const lastCheck = isContentAlignedWithGoal(lastChunk.title || '', lastChunk.domain || '', '', intention);
    if (lastCheck.aligned && (lastChunk.durationSeconds || 0) >= 15) {
      isRecentChunkAligned = true;
    }
  }

  if (isRecentChunkAligned) {
    return {
      status: 'focused',
      alignment_score: Math.max(75, alignmentScore),
      nudge_warranted: false,
      reasoning: `User self-corrected and is currently engaged in aligned content ("${lastChunk.title || lastChunk.domain}").`,
      nudge_message: `Great focus! Keep building your momentum on "${payload.intention}".`,
      category_breakdown: categoryDurations
    };
  }

  // Nudge triggered if user spent >= 15 seconds on distraction AND distraction is >= 30% of window
  // (or >= 10s if >= 80% of window is distraction)
  const nudgeWarranted = (distractionDuration >= 15 && distractionRatio >= 0.3) || (distractionDuration >= 10 && distractionRatio >= 0.8);

  const sanitizedTitle = cleanContentTitle(topDistractionTitle, topDistractionDomain);
  const targetLabel = sanitizedTitle && sanitizedTitle !== 'YouTube'
    ? `"${sanitizedTitle}"`
    : topDistractionDomain;
  const categoryLabel = topDistractionCategory ? `[${topDistractionCategory}] ` : '';

  if (nudgeWarranted) {
    const empatheticMessage = generateEmpatheticNudgeMessage({
      goal: payload.intention,
      cleanTitle: sanitizedTitle,
      domain: topDistractionDomain,
      category: topDistractionCategory,
      remainingMinutes
    });

    return {
      status: 'distracted',
      alignment_score: alignmentScore,
      nudge_warranted: true,
      reasoning: `Goal is "${payload.intention}", but spent ${formatDurationHelper(topDistractionSeconds)} on ${categoryLabel}${targetLabel}.`,
      nudge_message: empatheticMessage,
      category_breakdown: categoryDurations
    };
  }

  // If there was noticeable distraction but under the trigger threshold, reflect drifting status
  if (distractionDuration > 5 && distractionRatio >= 0.3) {
    return {
      status: 'drifting',
      alignment_score: alignmentScore,
      nudge_warranted: false,
      reasoning: `Brief detour into ${targetLabel} (${distractionDuration}s). Monitoring focus.`,
      nudge_message: `Brief detour detected. Keep your momentum going on "${payload.intention}".`,
      category_breakdown: categoryDurations
    };
  }

  return {
    status: 'focused',
    alignment_score: alignmentScore,
    nudge_warranted: false,
    reasoning: `Browsing activity aligns with your focus categories for "${payload.intention}".`,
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

