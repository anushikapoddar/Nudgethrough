/**
 * Safely extracts a clean domain name from a raw URL.
 * 
 * Examples:
 * - "https://www.youtube.com/watch?v=123" -> "youtube.com"
 * - "https://docs.google.com/document/d/xyz" -> "docs.google.com"
 * - "chrome://extensions" -> "chrome://extensions"
 * - "about:blank" -> null
 * 
 * @param {string | undefined | null} rawUrl
 * @returns {string | null}
 */
export function extractDomain(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  // Handle browser internal protocols
  if (rawUrl.startsWith('chrome://') || rawUrl.startsWith('chrome-extension://')) {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.protocol}//${parsed.hostname || parsed.pathname.replace(/^\//, '')}`;
    } catch {
      return null;
    }
  }

  if (rawUrl.startsWith('about:') || rawUrl.startsWith('data:')) {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    
    // Only track standard web protocols
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    let hostname = parsed.hostname.toLowerCase();

    // Strip leading "www." for cleaner, unified domain grouping
    if (hostname.startsWith('www.')) {
      hostname = hostname.slice(4);
    }

    return hostname || null;
  } catch {
    // Malformed URL
    return null;
  }
}
