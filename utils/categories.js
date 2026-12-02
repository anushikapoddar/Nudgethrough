/**
 * Site-Category Taxonomy & Curated Lookup Table (Milestone 26).
 * Provides a bounded taxonomy and fast, offline category classification for top sites and apps.
 */

export const STANDARD_CATEGORIES = [
  'Video',
  'Social',
  'Docs',
  'Coding',
  'Email',
  'Communication',
  'Shopping',
  'Reference',
  'Productivity',
  'Entertainment',
  'News',
  'Other'
];

/**
 * Curated offline mapping of domains and app names to standard categories.
 * Covers the most frequented sites and services on the web (~200 targets).
 */
export const CURATED_CATEGORIES = {
  // App Exceptions (from url-parser.js)
  'Google Docs': 'Docs',
  'Google Sheets': 'Docs',
  'Google Slides': 'Docs',
  'Google Drive': 'Productivity',
  'Google Meet': 'Communication',
  'Google Calendar': 'Productivity',
  'Gmail': 'Email',

  // Raw domain equivalents for app exceptions
  'docs.google.com': 'Docs',
  'sheets.google.com': 'Docs',
  'slides.google.com': 'Docs',
  'drive.google.com': 'Productivity',
  'meet.google.com': 'Communication',
  'calendar.google.com': 'Productivity',
  'mail.google.com': 'Email',

  // Video
  'youtube.com': 'Video',
  'netflix.com': 'Video',
  'vimeo.com': 'Video',
  'twitch.tv': 'Video',
  'hulu.com': 'Video',
  'disneyplus.com': 'Video',
  'primevideo.com': 'Video',
  'dailymotion.com': 'Video',
  'hotstar.com': 'Video',
  'crunchyroll.com': 'Video',
  'bilibili.com': 'Video',

  // Social
  'instagram.com': 'Social',
  'tiktok.com': 'Social',
  'twitter.com': 'Social',
  'x.com': 'Social',
  'reddit.com': 'Social',
  'facebook.com': 'Social',
  'threads.net': 'Social',
  'linkedin.com': 'Social',
  'pinterest.com': 'Social',
  'snapchat.com': 'Social',
  'tumblr.com': 'Social',
  'bsky.app': 'Social',
  'mastodon.social': 'Social',

  // Docs & Note Taking
  'notion.so': 'Docs',
  'office.com': 'Docs',
  'onedrive.live.com': 'Docs',
  'overleaf.com': 'Docs',
  'coda.io': 'Docs',
  'dropbox.com': 'Docs',
  'box.com': 'Docs',
  'evernote.com': 'Docs',
  'craft.do': 'Docs',

  // Coding & Developer Tools & AI Assist
  'github.com': 'Coding',
  'gitlab.com': 'Coding',
  'stackoverflow.com': 'Coding',
  'stackexchange.com': 'Coding',
  'npmjs.com': 'Coding',
  'pypi.org': 'Coding',
  'replit.com': 'Coding',
  'codesandbox.io': 'Coding',
  'codepen.io': 'Coding',
  'leetcode.com': 'Coding',
  'hackerrank.com': 'Coding',
  'kaggle.com': 'Coding',
  'huggingface.co': 'Coding',
  'developer.mozilla.org': 'Coding',
  'w3schools.com': 'Coding',
  'dev.to': 'Coding',
  'claude.ai': 'Productivity',
  'chatgpt.com': 'Productivity',
  'gemini.google.com': 'Productivity',
  'perplexity.ai': 'Productivity',
  'instinct.com': 'Productivity',
  'poe.com': 'Productivity',
  'grok.com': 'Productivity',
  'anthropic.com': 'Reference',
  'openai.com': 'Reference',
  'deepseek.com': 'Productivity',
  'gist.github.com': 'Coding',
  'cursor.com': 'Coding',
  'v0.dev': 'Coding',
  'vercel.com': 'Coding',

  // Email
  'outlook.live.com': 'Email',
  'outlook.office.com': 'Email',
  'mail.yahoo.com': 'Email',
  'proton.me': 'Email',
  'protonmail.com': 'Email',
  'fastmail.com': 'Email',

  // Communication & Meetings
  'slack.com': 'Communication',
  'discord.com': 'Communication',
  'zoom.us': 'Communication',
  'teams.microsoft.com': 'Communication',
  'telegram.org': 'Communication',
  'web.whatsapp.com': 'Communication',
  'signal.org': 'Communication',

  // Shopping
  'amazon.com': 'Shopping',
  'amazon.in': 'Shopping',
  'amazon.co.uk': 'Shopping',
  'amazon.de': 'Shopping',
  'amazon.ca': 'Shopping',
  'ebay.com': 'Shopping',
  'walmart.com': 'Shopping',
  'target.com': 'Shopping',
  'etsy.com': 'Shopping',
  'aliexpress.com': 'Shopping',
  'shopify.com': 'Shopping',
  'bestbuy.com': 'Shopping',
  'flipkart.com': 'Shopping',
  'myntra.com': 'Shopping',
  'ikea.com': 'Shopping',

  // Reference & Education
  'wikipedia.org': 'Reference',
  'wikivoyage.org': 'Reference',
  'wiktionary.org': 'Reference',
  'britannica.com': 'Reference',
  'quora.com': 'Reference',
  'medium.com': 'Reference',
  'substack.com': 'Reference',
  'arxiv.org': 'Reference',
  'coursera.org': 'Reference',
  'edx.org': 'Reference',
  'udemy.com': 'Reference',
  'khanacademy.org': 'Reference',
  'mit.edu': 'Reference',
  'stanford.edu': 'Reference',
  'harvard.edu': 'Reference',
  'scholar.google.com': 'Reference',

  // Productivity & Work Management & Career Portals
  'trello.com': 'Productivity',
  'jira.atlassian.com': 'Productivity',
  'atlassian.net': 'Productivity',
  'asana.com': 'Productivity',
  'linear.app': 'Productivity',
  'clickup.com': 'Productivity',
  'monday.com': 'Productivity',
  'miro.com': 'Productivity',
  'figma.com': 'Productivity',
  'canva.com': 'Productivity',
  'airtable.com': 'Productivity',
  'basecamp.com': 'Productivity',
  'todoist.com': 'Productivity',
  'wellfound.com': 'Productivity',
  'workatastartup.com': 'Productivity',
  'ycombinator.com': 'Productivity',
  'greenhouse.io': 'Productivity',
  'lever.co': 'Productivity',
  'ashbyhq.com': 'Productivity',
  'crunchbase.com': 'Productivity',
  'producthunt.com': 'Productivity',
  'indeed.com': 'Productivity',
  'glassdoor.com': 'Productivity',

  // Entertainment & Music
  'spotify.com': 'Entertainment',
  'music.youtube.com': 'Entertainment',
  'soundcloud.com': 'Entertainment',
  'chess.com': 'Entertainment',
  'lichess.org': 'Entertainment',
  'ign.com': 'Entertainment',
  'imdb.com': 'Entertainment',
  'steamcommunity.com': 'Entertainment',
  'steampowered.com': 'Entertainment',
  'epicgames.com': 'Entertainment',
  'roblox.com': 'Entertainment',

  // News
  'bbc.com': 'News',
  'bbc.co.uk': 'News',
  'cnn.com': 'News',
  'nytimes.com': 'News',
  'theguardian.com': 'News',
  'reuters.com': 'News',
  'bloomberg.com': 'News',
  'forbes.com': 'News',
  'techcrunch.com': 'News',
  'theverge.com': 'News',
  'wired.com': 'News',
  'news.ycombinator.com': 'News',
  'wsj.com': 'News',
  'washingtonpost.com': 'News'
};

/**
 * Looks up a domain or app name in the curated category dictionary.
 * 
 * @param {string} domainOrApp 
 * @returns {string|null} Standard category name or null if not found
 */
export function lookupCuratedCategory(domainOrApp) {
  if (!domainOrApp || typeof domainOrApp !== 'string') return null;
  const clean = domainOrApp.trim();
  
  // Exact match first (handles 'Google Docs' and raw domains)
  if (CURATED_CATEGORIES[clean]) {
    return CURATED_CATEGORIES[clean];
  }

  // Lowercase match
  const lower = clean.toLowerCase();
  if (CURATED_CATEGORIES[lower]) {
    return CURATED_CATEGORIES[lower];
  }

  return null;
}
