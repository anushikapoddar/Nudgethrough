import { getDomain } from './tldts.esm.js';

/**
 * Hand-written App Exceptions for companies that run several distinct applications on subdomains.
 * Every other site's app is its main eTLD+1 domain (Milestone 25).
 */
export const APP_EXCEPTIONS = {
  // Google Suite apps
  'docs.google.com': { name: 'Google Docs', key: 'docs.google.com' },
  'sheets.google.com': { name: 'Google Sheets', key: 'sheets.google.com' },
  'slides.google.com': { name: 'Google Slides', key: 'slides.google.com' },
  'drive.google.com': { name: 'Google Drive', key: 'drive.google.com' },
  'mail.google.com': { name: 'Gmail', key: 'mail.google.com' },
  'meet.google.com': { name: 'Google Meet', key: 'meet.google.com' },
  'calendar.google.com': { name: 'Google Calendar', key: 'calendar.google.com' },
  'keep.google.com': { name: 'Google Keep', key: 'keep.google.com' },
  'console.cloud.google.com': { name: 'Google Cloud', key: 'console.cloud.google.com' },
  'aistudio.google.com': { name: 'Google AI Studio', key: 'aistudio.google.com' },

  // Microsoft Suite
  'outlook.live.com': { name: 'Outlook', key: 'outlook.live.com' },
  'outlook.office.com': { name: 'Outlook', key: 'outlook.office.com' },
  'teams.microsoft.com': { name: 'Microsoft Teams', key: 'teams.microsoft.com' },

  // Communication / Workspace Suites with distinct subdomains
  'web.whatsapp.com': { name: 'WhatsApp Web', key: 'web.whatsapp.com' },
  'web.telegram.org': { name: 'Telegram Web', key: 'web.telegram.org' }
};

/**
 * Returns the friendly application display name for a tracked domain.
 * E.g. "docs.google.com" -> "Google Docs", "mail.google.com" -> "Gmail"
 * Every other site returns its domain name.
 * 
 * @param {string} domain 
 * @returns {string}
 */
export function getAppName(domain) {
  if (!domain) return '';
  const domLower = domain.toLowerCase();
  if (APP_EXCEPTIONS[domLower]) {
    return APP_EXCEPTIONS[domLower].name;
  }
  return domain;
}

/**
 * Safely extracts a clean domain name from a raw URL using the Public Suffix List (eTLD+1).
 * Respects app-level exceptions (e.g. docs.google.com stays distinct from google.com).
 * 
 * Examples:
 * - "https://m.youtube.com/watch?v=123" -> "youtube.com"
 * - "https://music.youtube.com/..." -> "youtube.com"
 * - "https://app.slack.com/client/..." -> "slack.com"
 * - "https://old.reddit.com/r/..." -> "reddit.com"
 * - "https://bbc.co.uk/news" -> "bbc.co.uk"
 * - "https://alice.github.io/blog" -> "alice.github.io"
 * - "https://docs.google.com/document/d/..." -> "docs.google.com"
 * - "https://mail.google.com/mail/..." -> "mail.google.com"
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

    // 1. Check if the exact hostname is in the App Exceptions table
    if (APP_EXCEPTIONS[hostname]) {
      return APP_EXCEPTIONS[hostname].key;
    }

    // 2. Extract the canonical main domain via Public Suffix List (eTLD+1)
    // allowPrivateDomains: true ensures multi-tenant subdomains (e.g. alice.github.io) stay separate
    const mainDomain = getDomain(hostname, { allowPrivateDomains: true });
    if (mainDomain) {
      return mainDomain;
    }

    // Fallback: strip leading www.
    if (hostname.startsWith('www.')) {
      hostname = hostname.slice(4);
    }

    return hostname || null;
  } catch {
    // Malformed URL
    return null;
  }
}
