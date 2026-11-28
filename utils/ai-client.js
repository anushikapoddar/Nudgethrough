/**
 * Lightweight client for Google Gemini & OpenAI API integration (Milestones 18 & 19).
 * Zero external dependencies — uses native fetch() inside the Manifest V3 Service Worker.
 */

const GEMINI_DEFAULT_MODEL = 'gemini-1.5-flash';
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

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
