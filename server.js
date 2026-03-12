const express = require('express');
const cors = require('cors');
const axios = require('axios');
const xml2js = require('xml2js');

const app = express();
app.use(cors());
app.use(express.json());

const NEWS_API_KEY = process.env.NEWS_API_KEY || 'YOUR_NEWSAPI_KEY_HERE';

// ── HELPERS ──────────────────────────────────────────────────────────────────

function timeAgo(dateStr) {
  if (!dateStr) return 'Recently';
  const s = Math.floor((Date.now() - new Date(dateStr)) / 1000);
  if (isNaN(s) || s < 0) return 'Recently';
  if (s < 60) return 'Just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function guessCat(text) {
  const t = text.toLowerCase();
  if (/sport|nba|nfl|soccer|football|basketball|baseball|tennis|nhl|league|match|score/.test(t)) return 'sports';
  if (/tech|ai|apple|google|microsoft|software|app|phone|robot|startup/.test(t)) return 'technology';
  if (/science|space|nasa|research|climate|environment|study/.test(t)) return 'science';
  if (/business|stock|market|economy|finance|trade|company|bank/.test(t)) return 'business';
  if (/health|medical|doctor|hospital|drug|disease|vaccine/.test(t)) return 'health';
  if (/movie|music|film|celebrity|award|entertainment|show/.test(t)) return 'entertainment';
  if (/trump|politic|congress|senate|election|government|law/.test(t)) return 'nation';
  return 'world';
}

const CAT_COLORS = {
  sports: '#22C55E', technology: '#3B9EFF', world: '#06B6D4',
  science: '#A855F7', business: '#F59E0B', health: '#F97316',
  entertainment: '#EC4899', nation: '#FF4D4D', general: '#9090A0'
};

async function parseRSSUrl(url, defaultSrc) {
  const res = await axios.get(url, {
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0 (NewsFlow RSS Reader)' }
  });
  const parsed = await xml2js.parseStringPromise(res.data, { explicitArray: false });
  const items = parsed?.rss?.channel?.item || [];
  const arr = Array.isArray(items) ? items : [items];
  const feedTitle = parsed?.rss?.channel?.title || defaultSrc || 'News';

  return arr.map(item => {
    const title = (typeof item.title === 'string' ? item.title : item.title?._ || '').replace(/\s+-\s+[^-]+$/, '').trim();
    const link = item.link || item.guid?._ || item.guid || '';
    const desc = (item.description || '').replace(/<[^>]*>/g, '').trim().slice(0, 200);
    const pubDate = item.pubDate || item['dc:date'] || '';
    const src = item.source?._ || item.source || feedTitle;
    const img = item['media:thumbnail']?.['$']?.url
      || item.enclosure?.['$']?.url
      || item['media:content']?.['$']?.url || '';
    const cat = guessCat(title + ' ' + desc);
    return { title, desc, url: link, img, src, cat, color: CAT_COLORS[cat] || '#9090A0', pubDate, ago: timeAgo(pubDate) };
  }).filter(a => a.title);
}

// ── ROUTES ───────────────────────────────────────────────────────────────────

// Health check
app.get('/', (req, res) => res.json({ status: 'NewsFlow API running' }));

// GET /news?topic=general
// Top headlines by category using NewsAPI (150,000+ sources)
app.get('/news', async (req, res) => {
  const topic = req.query.topic || 'general';
  try {
    const response = await axios.get('https://newsapi.org/v2/top-headlines', {
      params: { category: topic, language: 'en', pageSize: 30, apiKey: NEWS_API_KEY },
      timeout: 8000
    });
    const articles = (response.data.articles || []).map(a => {
      const cat = guessCat((a.title || '') + ' ' + (a.description || ''));
      return {
        title: a.title || '',
        desc: (a.description || '').slice(0, 200),
        url: a.url || '',
        img: a.urlToImage || '',
        src: a.source?.name || 'News',
        cat, color: CAT_COLORS[cat] || '#9090A0',
        pubDate: a.publishedAt || '',
        ago: timeAgo(a.publishedAt)
      };
    }).filter(a => a.title && a.title !== '[Removed]');
    res.json({ articles });
  } catch (err) {
    console.error('NewsAPI error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /search?q=small+football+club
// Everything endpoint — searches ALL 150,000+ sources NewsAPI indexes
app.get('/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q) return res.status(400).json({ error: 'Missing q param' });
  try {
    const response = await axios.get('https://newsapi.org/v2/everything', {
      params: {
        q,
        language: 'en',
        sortBy: 'publishedAt',
        pageSize: 30,
        apiKey: NEWS_API_KEY
      },
      timeout: 8000
    });
    const articles = (response.data.articles || []).map(a => {
      const cat = guessCat((a.title || '') + ' ' + (a.description || ''));
      return {
        title: a.title || '',
        desc: (a.description || '').slice(0, 200),
        url: a.url || '',
        img: a.urlToImage || '',
        src: a.source?.name || 'News',
        cat, color: CAT_COLORS[cat] || '#9090A0',
        pubDate: a.publishedAt || '',
        ago: timeAgo(a.publishedAt)
      };
    }).filter(a => a.title && a.title !== '[Removed]');
    res.json({ articles });
  } catch (err) {
    console.error('Search error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /x?handle=username
// Fetch a public X/Twitter account's posts via Nitter RSS (free, no API key)
// Tries multiple Nitter instances in case one is down
const NITTER_INSTANCES = [
  'https://nitter.privacydev.net',
  'https://nitter.poast.org',
  'https://nitter.1d4.us',
  'https://nitter.kavin.rocks'
];

app.get('/x', async (req, res) => {
  const handle = (req.query.handle || '').replace('@', '').trim();
  if (!handle) return res.status(400).json({ error: 'Missing handle param' });

  for (const instance of NITTER_INSTANCES) {
    try {
      const url = `${instance}/${handle}/rss`;
      const items = await parseRSSUrl(url, '@' + handle);
      const tweets = items.map(t => ({
        ...t,
        src: '@' + handle,
        cat: guessCat(t.title + ' ' + t.desc),
        isTweet: true
      }));
      return res.json({ articles: tweets });
    } catch (e) {
      // Try next instance
      continue;
    }
  }
  res.status(500).json({ error: 'Could not fetch tweets for @' + handle + '. Account may be private or Nitter instances are down.' });
});

// GET /rss?url=https://someblog.com/feed
// Fetch any arbitrary RSS feed (proxy to avoid CORS)
app.get('/rss', async (req, res) => {
  const url = req.query.url || '';
  if (!url) return res.status(400).json({ error: 'Missing url param' });
  try {
    const items = await parseRSSUrl(url, 'RSS Feed');
    res.json({ articles: items });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch RSS: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`NewsFlow server running on port ${PORT}`));
