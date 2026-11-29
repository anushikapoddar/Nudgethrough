/**
 * Lightweight client for Google Gemini & OpenAI API integration (Milestones 18 & 19).
 * Zero external dependencies — uses native fetch() inside the Manifest V3 Service Worker.
 */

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
  if (provider === 'gemini' && apiKey) {
    try {
      const decision = await evaluateWithCloudGemini(payload, apiKey, aiConfig.model);
      if (decision) return { ...decision, engine_used: 'gemini-cloud' };
    } catch (error) {
      console.warn('[NudgeThrough] Cloud Gemini failed, falling back to local engine:', error);
    }
  }

  if (provider === 'openai' && apiKey) {
    try {
      const decision = await evaluateWithCloudOpenAI(payload, apiKey, aiConfig.model);
      if (decision) return { ...decision, engine_used: 'openai-cloud' };
    } catch (error) {
      console.warn('[NudgeThrough] Cloud OpenAI failed, falling back to local engine:', error);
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
  const localDecision = evaluateWithLocalSemantic(payload);
  return { ...localDecision, engine_used: 'local-semantic' };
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
1. Examine BOTH the domain and the page/video title for each chunk.
2. Differentiate educational vs entertainment content:
   - For YouTube or media sites: if the video title relates to work, coding, tutorials, or study (e.g. "React Tutorial", "Lofi focus music"), it is ALIGNED.
   - If the video or page title is purely entertainment, series, gaming, or trailers (e.g. "Bridgerton", "Gameplay", "Movie Trailer", "Comedy"), it is a DISTRACTION.
3. If the user spent over 60 seconds on an unrelated distraction, set nudge_warranted to true.
4. Output STRICT JSON only matching this schema:
{
  "status": "focused" | "distracted" | "neutral",
  "alignment_score": number (0 to 100),
  "nudge_warranted": boolean,
  "reasoning": "Brief explanation noting the specific page/video title if distracted",
  "nudge_message": "Friendly, encouraging 1-sentence nudge mentioning the video or page they drifted into"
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
  // Check if Chrome built-in languageModel API is exposed
  const aiHost = typeof ai !== 'undefined' ? ai : (globalThis.chrome?.aiOriginTrial || null);
  if (!aiHost || !aiHost.languageModel) return null;

  const capabilities = await aiHost.languageModel.capabilities();
  if (capabilities.available === 'no') return null;

  const session = await aiHost.languageModel.create({
    systemPrompt: 'You are NudgeThrough, an AI focus coach. Output strict JSON only.'
  });

  const prompt = buildEvaluationPrompt(payload);
  const rawText = await session.prompt(prompt);
  
  // Extract JSON from response
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  return jsonMatch ? JSON.parse(jsonMatch[0]) : null;
}

/**
 * High-performance, zero-latency Local Semantic Classifier (Offline Engine).
 * Categorizes visited domains against user intention semantics.
 */
export function evaluateWithLocalSemantic(payload) {
  const intention = (payload.intention || '').toLowerCase();
  const chunks = Array.isArray(payload.timelineChunks) ? payload.timelineChunks : [];
  const remainingMinutes = payload.remainingMinutes || 0;

  // Domain Category Taxonomy
  const DISTRACTION_DOMAINS = new Set([
    'youtube.com', 'instagram.com', 'x.com', 'twitter.com', 'tiktok.com',
    'reddit.com', 'netflix.com', 'facebook.com', 'twitch.tv', 'pinterest.com',
    'threads.net', 'disneyplus.com', 'hulu.com', 'primevideo.com'
  ]);

  const WORK_DEV_DOMAINS = new Set([
    'github.com', 'gitlab.com', 'stackoverflow.com', 'developer.mozilla.org',
    'npmjs.com', 'localhost', '127.0.0.1', 'codepen.io', 'replit.com',
    'leetcode.com', 'huggingface.co', 'claude.ai', 'chatgpt.com', 'google.com'
  ]);

  const PRODUCTIVITY_DOMAINS = new Set([
    'docs.google.com', 'drive.google.com', 'notion.so', 'figma.com',
    'linear.app', 'jira.com', 'trello.com', 'asana.com', 'miro.com',
    'coda.io', 'slack.com', 'canvas.instructure.com'
  ]);

  // Check if user intention explicitly legitimizes entertainment/video/music
  const intentionWords = intention.split(/\s+/);
  const allowsVideo = intentionWords.some(w => ['video', 'youtube', 'tutorial', 'watch', 'lecture', 'course'].includes(w));
  const allowsSocial = intentionWords.some(w => ['social', 'marketing', 'post', 'tweet', 'x', 'twitter'].includes(w));

  let totalDuration = 0;
  let alignedDuration = 0;
  let distractionDuration = 0;
  const distractionMap = {};

  for (const chunk of chunks) {
    const domain = (chunk.domain || '').toLowerCase();
    const title = (chunk.title || '').trim();
    const titleLower = title.toLowerCase();
    const dur = chunk.durationSeconds || 0;
    totalDuration += dur;

    const isDistraction = DISTRACTION_DOMAINS.has(domain);
    let isAllowed = false;

    if (domain === 'youtube.com') {
      const educationalWords = ['tutorial', 'course', 'learn', 'how to', 'explained', 'guide', 'programming', 'lecture', 'doc'];
      const isEducational = educationalWords.some(w => titleLower.includes(w));
      const matchesIntention = intentionWords.some(w => w.length > 2 && titleLower.includes(w));
      const isEntertainment = ['trailer', 'gameplay', 'gaming', 'series', 'netflix', 'bridgerton', 'highlights', 'prank', 'shorts', 'funny', 'music video'].some(w => titleLower.includes(w));

      if ((allowsVideo || isEducational || matchesIntention) && !isEntertainment) {
        isAllowed = true;
      }
    } else if (domain === 'x.com' || domain === 'twitter.com') {
      isAllowed = allowsSocial;
    }

    if (isDistraction && !isAllowed) {
      distractionDuration += dur;
      if (!distractionMap[domain]) {
        distractionMap[domain] = { seconds: 0, title: '' };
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
  let topDistractionSeconds = 0;
  for (const [dom, data] of Object.entries(distractionMap)) {
    if (data.seconds > topDistractionSeconds) {
      topDistractionSeconds = data.seconds;
      topDistractionDomain = dom;
      topDistractionTitle = data.title;
    }
  }

  // If no browsing happened in window (user working in IDE/terminal/reading)
  if (totalDuration === 0) {
    return {
      status: 'focused',
      alignment_score: 95,
      nudge_warranted: false,
      reasoning: `Deep offline work detected for goal: "${payload.intention}".`,
      nudge_message: `Great focus! Keep building your momentum on "${payload.intention}".`
    };
  }

  const distractionRatio = distractionDuration / totalDuration;
  const alignmentScore = Math.max(5, Math.min(100, Math.round((alignedDuration / totalDuration) * 100)));

  // Nudge triggered if user spent >= 30 seconds on distraction AND distraction is > 30% of window
  const nudgeWarranted = distractionDuration >= 30 && distractionRatio >= 0.3;

  if (nudgeWarranted) {
    const mins = Math.max(1, Math.round(topDistractionSeconds / 60));
    const cleanTitle = topDistractionTitle.replace(/\s*-\s*YouTube$/i, '').trim();
    const targetLabel = cleanTitle && cleanTitle !== 'YouTube'
      ? `"${cleanTitle}" on ${topDistractionDomain}`
      : topDistractionDomain;

    return {
      status: 'distracted',
      alignment_score: alignmentScore,
      nudge_warranted: true,
      reasoning: `Goal is "${payload.intention}", but spent ${formatDurationHelper(topDistractionSeconds)} on ${targetLabel}.`,
      nudge_message: `Looks like you drifted into ${targetLabel} for ${mins}m. Ready to jump back to "${payload.intention}"? (${remainingMinutes}m left)`
    };
  }

  return {
    status: 'focused',
    alignment_score: alignmentScore,
    nudge_warranted: false,
    reasoning: `Browsing activity aligns with your stated focus goal "${payload.intention}".`,
    nudge_message: `Solid focus! You're making steady progress on "${payload.intention}".`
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

