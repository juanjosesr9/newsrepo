const express = require('express');
const cors = require('cors');
const axios = require('axios');
const xml2js = require('xml2js');

const app = express();
app.use(cors());
app.use(express.json());

const NEWS_API_KEY    = process.env.NEWS_API_KEY    || '';
const RAPIDAPI_KEY    = process.env.RAPIDAPI_KEY    || '';

// ── HELPERS ───────────────────────────────────────────────────────────────────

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
  const t = (text || '').toLowerCase();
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
  sports:'#22C55E', technology:'#3B9EFF', world:'#06B6D4',
  science:'#A855F7', business:'#F59E0B', health:'#F97316',
  entertainment:'#EC4899', nation:'#FF4D4D', general:'#9090A0'
};

function mapArticle(a) {
  const cat = guessCat((a.title||'') + ' ' + (a.description||''));
  return {
    title: a.title || '',
    desc: (a.description || '').slice(0, 250),
    url: a.url || '',
    img: a.urlToImage || '',
    src: a.source?.name || 'News',
    cat, color: CAT_COLORS[cat] || '#9090A0',
    pubDate: a.publishedAt || '',
    ago: timeAgo(a.publishedAt),
    isTweet: false
  };
}

// ── TWITTER via RapidAPI ──────────────────────────────────────────────────────
// Tries multiple RapidAPI Twitter endpoints in order until one works
async function fetchTweetsRapidAPI(query) {
  if (!RAPIDAPI_KEY) return [];

  const endpoints = [
    // Endpoint 1: twitter-x by apiified
    {
      url: 'https://twitter-x.p.rapidapi.com/search/',
      params: { query, section: 'latest', limit: '15' },
      host: 'twitter-x.p.rapidapi.com',
      parse: (data) => (data.timeline || data.tweets || data.data || []).map(t => mapTweet(t, 'twitter-x'))
    },
    // Endpoint 2: twitter241
    {
      url: 'https://twitter241.p.rapidapi.com/search-v2',
      params: { query, count: '15', type: 'Latest' },
      host: 'twitter241.p.rapidapi.com',
      parse: (data) => {
        const entries = data?.result?.timeline?.instructions?.flatMap(i => i.entries || i.addEntries?.entries || []) || [];
        return entries
          .filter(e => e?.content?.itemContent?.tweet_results?.result)
          .map(e => {
            const t = e.content.itemContent.tweet_results.result;
            const core = t.core?.user_results?.result?.legacy || {};
            const leg = t.legacy || {};
            return mapTweet({ ...leg, author: core }, 'twitter241');
          });
      }
    },
    // Endpoint 3: twttrapi
    {
      url: 'https://twttrapi.p.rapidapi.com/search-tweets',
      params: { query, result_type: 'recent' },
      host: 'twttrapi.p.rapidapi.com',
      parse: (data) => (data?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions || [])
        .flatMap(i => (i.entries || [])
          .filter(e => e?.content?.itemContent?.tweet_results)
          .map(e => {
            const t = e.content.itemContent.tweet_results.result;
            return mapTweet(t?.legacy || t, 'twttrapi');
          }))
    }
  ];

  for (const ep of endpoints) {
    try {
      const res = await axios.get(ep.url, {
        params: ep.params,
        headers: {
          'X-RapidAPI-Key': RAPIDAPI_KEY,
          'X-RapidAPI-Host': ep.host
        },
        timeout: 10000
      });
      const tweets = ep.parse(res.data).filter(t => t && t.title);
      if (tweets.length > 0) return tweets;
    } catch (e) {
      console.error(`RapidAPI ${ep.host} failed:`, e.message);
      continue;
    }
  }
  return [];
}

function mapTweet(t, source) {
  const text = t.full_text || t.text || t.title || '';
  const handle = t.author?.screen_name || t.user?.screen_name || t.screen_name || 'unknown';
  const name   = t.author?.name || t.user?.name || t.name || handle;
  const id     = t.id_str || t.id || t.tweet_id || '';
  const img    = t.entities?.media?.[0]?.media_url_https
    || t.extended_entities?.media?.[0]?.media_url_https || '';
  const cat = guessCat(text);
  return {
    title: text.slice(0, 200),
    desc: text,
    url: id ? `https://x.com/${handle}/status/${id}` : `https://x.com/${handle}`,
    img,
    src: `@${handle}`,
    cat, color: '#1d9bf0',
    pubDate: t.created_at || '',
    ago: timeAgo(t.created_at),
    isTweet: true,
    likes: t.favorite_count || t.favourites_count || 0,
    retweets: t.retweet_count || 0
  };
}

// ── GOOGLE ALERTS RSS (fallback for any topic) ────────────────────────────────
// Google Alerts lets anyone create a feed for any topic — we generate the URL
// format and fetch it. Works for obscure topics, small blogs, independent sites.
async function fetchGoogleAlerts(query) {
  try {
    // Google Alerts RSS URL format — publicly accessible, no auth needed
    const alertUrl = `https://www.google.com/alerts/feeds/00000000000000000/${encodeURIComponent(query)}`;
    // Since we can't predict the user's alert ID, use Google News RSS search instead
    // which covers the same long tail of sources
    const googleNewsUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await axios.get(googleNewsUrl, {
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NewsFlow/1.0)' }
    });
    const parsed = await xml2js.parseStringPromise(res.data, { explicitArray: false });
    const items = parsed?.rss?.channel?.item || [];
    const arr = Array.isArray(items) ? items : [items];
    return arr.map(item => {
      const title = (typeof item.title === 'string' ? item.title : item.title?._ || '')
        .replace(/\s+-\s+[^-]+$/, '').trim();
      const link = item.link || '';
      const src  = (item.source?._ || item.source || 'Google News').toString().trim();
      const pub  = item.pubDate || '';
      const cat  = guessCat(title);
      return {
        title, desc: '', url: link, img: '', src,
        cat, color: CAT_COLORS[cat] || '#9090A0',
        pubDate: pub, ago: timeAgo(pub), isTweet: false
      };
    }).filter(a => a.title);
  } catch (e) {
    console.error('Google News RSS failed:', e.message);
    return [];
  }
}

// ── ROUTES ────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.json({ status: 'NewsFlow API running ✓' }));

// Top headlines by category
app.get('/news', async (req, res) => {
  const topic = req.query.topic || 'general';
  try {
    const r = await axios.get('https://newsapi.org/v2/top-headlines', {
      params: { category: topic, language: 'en', pageSize: 30, apiKey: NEWS_API_KEY },
      timeout: 8000
    });
    const articles = (r.data.articles || [])
      .map(mapArticle)
      .filter(a => a.title && a.title !== '[Removed]');
    res.json({ articles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Unified search: NewsAPI + RapidAPI tweets + Google News RSS — all mixed
app.get('/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q) return res.status(400).json({ error: 'Missing q' });

  const [newsRes, tweetsRes, googleRes] = await Promise.allSettled([
    // NewsAPI — major outlets + some independent sites
    axios.get('https://newsapi.org/v2/everything', {
      params: { q, language: 'en', sortBy: 'publishedAt', pageSize: 20, apiKey: NEWS_API_KEY },
      timeout: 8000
    }).then(r => (r.data.articles || []).map(mapArticle).filter(a => a.title && a.title !== '[Removed]')),

    // RapidAPI Twitter — real tweets on this topic
    fetchTweetsRapidAPI(q),

    // Google News RSS — catches small blogs, independent sites, anything Google indexes
    fetchGoogleAlerts(q)
  ]);

  const newsArticles   = newsRes.status   === 'fulfilled' ? newsRes.value   : [];
  const tweets         = tweetsRes.status === 'fulfilled' ? tweetsRes.value : [];
  const googleArticles = googleRes.status === 'fulfilled' ? googleRes.value : [];

  // Dedupe Google results against NewsAPI by title similarity
  const newsUrls = new Set(newsArticles.map(a => a.url));
  const uniqueGoogle = googleArticles.filter(a => !newsUrls.has(a.url));

  // Merge all news sources
  const allArticles = [...newsArticles, ...uniqueGoogle];

  // Interleave: 3 articles then 1 tweet for natural feed feel
  const mixed = [];
  let ai = 0, ti = 0;
  while (ai < allArticles.length || ti < tweets.length) {
    for (let i = 0; i < 3 && ai < allArticles.length; i++) mixed.push(allArticles[ai++]);
    if (ti < tweets.length) mixed.push(tweets[ti++]);
  }

  res.json({
    articles: mixed,
    counts: {
      newsapi: newsArticles.length,
      google: uniqueGoogle.length,
      tweets: tweets.length,
      total: mixed.length
    }
  });
});

// RSS proxy — any blog or website
async function fetchAndParseRSS(url, defaultSrc) {
  const res = await axios.get(url, {
    timeout: 10000,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NewsFlow/1.0)', 'Accept': 'application/rss+xml, application/xml, text/xml, */*' }
  });
  const parsed = await xml2js.parseStringPromise(res.data, { explicitArray: false });
  const channel = parsed?.rss?.channel || parsed?.feed || {};
  const rawItems = channel.item || channel.entry || [];
  const items = Array.isArray(rawItems) ? rawItems : [rawItems];
  const feedTitle = (typeof channel.title === 'string' ? channel.title : channel.title?._) || defaultSrc || 'Feed';
  return items.map(item => {
    const title = (typeof item.title === 'string' ? item.title : item.title?._ || '').trim();
    const link = item.link?.href || item.link || item.guid?._ || item.guid || '';
    const desc = ((item.description || item.summary || item.content || '').toString().replace(/<[^>]*>/g, '').trim()).slice(0, 250);
    const pubDate = item.pubDate || item.updated || item.published || '';
    const src = item.source?._ || item.source || item.author?.name || feedTitle;
    const img = item['media:thumbnail']?.['$']?.url || item['media:content']?.['$']?.url || item.enclosure?.['$']?.url || '';
    const cat = guessCat(title + ' ' + desc);
    return { title, desc, url: link.toString(), img, src, cat, color: CAT_COLORS[cat] || '#9090A0', pubDate, ago: timeAgo(pubDate), isTweet: false };
  }).filter(a => a.title);
}

app.get('/rss', async (req, res) => {
  let url = req.query.url || '';
  if (!url) return res.status(400).json({ error: 'Missing url' });
  const base = url.replace(/\/$/, '');
  const candidates = [url, base+'/feed', base+'/rss', base+'/feed.xml', base+'/rss.xml', base+'/atom.xml'];
  for (const candidate of candidates) {
    try {
      const articles = await fetchAndParseRSS(candidate, url);
      if (articles.length) return res.json({ articles, feedUrl: candidate });
    } catch(e) { continue; }
  }
  res.status(500).json({ error: 'No RSS feed found at: ' + url });
});

app.get('/youtube', async (req, res) => {
  const handle = req.query.handle || '';
  if (!handle) return res.status(400).json({ error: 'Missing handle' });
  try {
    const pageRes = await axios.get(`https://www.youtube.com/@${handle}`, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' } });
    const match = pageRes.data.match(/channel_id=([A-Za-z0-9_-]{24})/);
    if (!match) return res.status(404).json({ error: 'Channel not found for @' + handle });
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${match[1]}`;
    const articles = await fetchAndParseRSS(feedUrl, handle);
    res.json({ articles: articles.map(a => ({ ...a, isVideo: true })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`NewsFlow server on port ${PORT}`));
