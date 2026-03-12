const express = require('express');
const cors = require('cors');
const axios = require('axios');
const xml2js = require('xml2js');

const app = express();
app.use(cors());
app.use(express.json());

const NEWS_API_KEY  = process.env.NEWS_API_KEY  || '';
const APIFY_API_KEY = process.env.APIFY_API_KEY || '';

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
  if (/movie|music|film|celebrity|award|entertainment|show|youtube|video/.test(t)) return 'entertainment';
  if (/trump|politic|congress|senate|election|government|law/.test(t)) return 'nation';
  return 'world';
}

const CAT_COLORS = {
  sports:'#22C55E', technology:'#3B9EFF', world:'#06B6D4',
  science:'#A855F7', business:'#F59E0B', health:'#F97316',
  entertainment:'#EC4899', nation:'#FF4D4D', general:'#9090A0'
};

function mapNewsArticle(a) {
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

// ── ROUTES ────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.json({ status: 'NewsFlow API running' }));

// Top headlines by category
app.get('/news', async (req, res) => {
  const topic = req.query.topic || 'general';
  try {
    const r = await axios.get('https://newsapi.org/v2/top-headlines', {
      params: { category: topic, language: 'en', pageSize: 30, apiKey: NEWS_API_KEY },
      timeout: 8000
    });
    const articles = (r.data.articles || [])
      .map(mapNewsArticle)
      .filter(a => a.title && a.title !== '[Removed]');
    res.json({ articles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── UNIFIED SEARCH: NewsAPI articles + Apify X tweets mixed together ──────────
app.get('/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q) return res.status(400).json({ error: 'Missing q' });

  // Run both in parallel, neither blocks the other
  const [newsResult, tweetsResult] = await Promise.allSettled([
    fetchNewsArticles(q),
    fetchTweets(q)
  ]);

  const articles = newsResult.status === 'fulfilled' ? newsResult.value : [];
  const tweets   = tweetsResult.status === 'fulfilled' ? tweetsResult.value : [];

  // Interleave: for every 3 articles insert 1 tweet so feed feels natural
  const mixed = [];
  let ai = 0, ti = 0;
  while (ai < articles.length || ti < tweets.length) {
    if (ai < articles.length) mixed.push(articles[ai++]);
    if (ai < articles.length) mixed.push(articles[ai++]);
    if (ai < articles.length) mixed.push(articles[ai++]);
    if (ti < tweets.length)   mixed.push(tweets[ti++]);
  }

  res.json({ articles: mixed, counts: { articles: articles.length, tweets: tweets.length } });
});

async function fetchNewsArticles(q) {
  const r = await axios.get('https://newsapi.org/v2/everything', {
    params: { q, language: 'en', sortBy: 'publishedAt', pageSize: 20, apiKey: NEWS_API_KEY },
    timeout: 8000
  });
  return (r.data.articles || [])
    .map(mapNewsArticle)
    .filter(a => a.title && a.title !== '[Removed]');
}

async function fetchTweets(q) {
  if (!APIFY_API_KEY) return [];

  // Apify Twitter Scraper — searches public tweets for any query
  const runRes = await axios.post(
    `https://api.apify.com/v2/acts/apidojo~tweet-scraper/run-sync-get-dataset-items?token=${APIFY_API_KEY}`,
    {
      searchTerms: [q],
      maxTweets: 15,
      queryType: 'Latest',
      lang: 'en'
    },
    { timeout: 30000, headers: { 'Content-Type': 'application/json' } }
  );

  return (runRes.data || []).map(tweet => {
    const text = tweet.full_text || tweet.text || '';
    const handle = tweet.author?.userName || tweet.user?.screen_name || 'unknown';
    const name   = tweet.author?.name    || tweet.user?.name        || handle;
    const cat = guessCat(text);
    const tweetUrl = `https://x.com/${handle}/status/${tweet.id || tweet.tweet_id || ''}`;
    return {
      title: text.slice(0, 180),
      desc: text,
      url: tweetUrl,
      img: tweet.photos?.[0]?.url || tweet.media?.[0]?.media_url_https || '',
      src: `@${handle} (${name})`,
      cat, color: '#1d9bf0',
      pubDate: tweet.created_at || tweet.createdAt || '',
      ago: timeAgo(tweet.created_at || tweet.createdAt),
      isTweet: true,
      likes: tweet.favorite_count || tweet.likeCount || 0,
      retweets: tweet.retweet_count || tweet.retweetCount || 0
    };
  });
}

// RSS feed proxy (blogs, YouTube, etc)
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
    const link = item.link?.href || item.link || item.guid?._ || item.guid || item.id || '';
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
  if (!url.includes('feed') && !url.includes('rss') && !url.includes('.xml')) {
    const base = url.replace(/\/$/, '');
    for (const candidate of [base+'/feed', base+'/rss', base+'/feed.xml', base+'/rss.xml', base+'/atom.xml']) {
      try {
        const articles = await fetchAndParseRSS(candidate, url);
        if (articles.length) return res.json({ articles, feedUrl: candidate });
      } catch(e) { continue; }
    }
  }
  try {
    const articles = await fetchAndParseRSS(url, url);
    res.json({ articles, feedUrl: url });
  } catch (err) {
    res.status(500).json({ error: 'Could not find RSS feed at: ' + url });
  }
});

app.get('/youtube', async (req, res) => {
  const handle = req.query.handle || '';
  if (!handle) return res.status(400).json({ error: 'Missing handle' });
  try {
    const pageRes = await axios.get(`https://www.youtube.com/@${handle}`, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' } });
    const match = pageRes.data.match(/channel_id=([A-Za-z0-9_-]{24})/);
    if (!match) return res.status(404).json({ error: 'Channel not found' });
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${match[1]}`;
    const articles = await fetchAndParseRSS(feedUrl, handle);
    res.json({ articles: articles.map(a => ({ ...a, isVideo: true })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`NewsFlow server on port ${PORT}`));
