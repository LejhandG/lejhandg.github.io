#!/usr/bin/env node
/**
 * Zero-dependency LinkedIn -> Static Briefings & SEO Automation (Node 20+)
 *
 * Supports 3 automatic ingestion modes:
 * 1. LINKEDIN_FEED_URL secret (RSS/Atom XML from RSS.app / FetchRSS OR JSON from Apify / Make)
 * 2. INCOMING_POST_JSON env (from repository_dispatch webhook or manual workflow_dispatch form)
 * 3. Direct edits to briefings/posts.json
 *
 * Automatically:
 * - Deduplicates & merges into briefings/posts.json
 * - Generates SEO HTML pages at briefings/<slug>/index.html with Article + Breadcrumb JSON-LD
 * - Regenerates briefings/index.html archive hub
 * - Updates Featured Briefings in root index.html between AUTO-BRIEFINGS markers
 * - Regenerates sitemap.xml with fresh lastmod dates
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BASE_URL = 'https://dhruvb.is-a.dev';
const POSTS_PATH = path.join(ROOT, 'briefings', 'posts.json');
const INDEX_PATH = path.join(ROOT, 'index.html');
const SITEMAP_PATH = path.join(ROOT, 'sitemap.xml');
const TODAY = new Date().toISOString().slice(0, 10);

function escapeHtml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function stripTags(html = '') {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function slugify(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 64)
    .replace(/^-|-$/g, '') || `briefing-${Date.now()}`;
}

function extractTitleAndParagraphs(rawTitle, rawBody) {
  const cleanedBody = stripTags(rawBody || '');
  const paragraphs = cleanedBody
    .split(/\n{2,}|\r\n\r\n/)
    .map(p => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let title = stripTags(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!title || title.length < 10) {
    const firstLine = (paragraphs[0] || 'Field Briefing').split(/[.!?]\s/)[0];
    title = firstLine.slice(0, 88).trim();
  }
  const summarySource = paragraphs[0] || title;
  const summary = summarySource.length > 158 ? summarySource.slice(0, 155).trim() + '...' : summarySource;
  return { title, summary, paragraphs: paragraphs.length ? paragraphs : [title] };
}

function parseRssOrAtom(xmlText) {
  const items = [];
  const itemMatches = xmlText.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const block of itemMatches) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i'));
      return m ? m[1].trim() : '';
    };
    const linkAttr = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const link = pick('link') || (linkAttr ? linkAttr[1] : '');
    const rawTitle = pick('title');
    const rawBody = pick('content:encoded') || pick('content') || pick('description') || pick('summary') || rawTitle;
    const rawDate = pick('pubDate') || pick('published') || pick('updated');
    const isoDate = rawDate && !Number.isNaN(Date.parse(rawDate))
      ? new Date(rawDate).toISOString().slice(0, 10)
      : TODAY;

    const { title, summary, paragraphs } = extractTitleAndParagraphs(rawTitle, rawBody);
    if (!title) continue;
    items.push({
      slug: slugify(title),
      title,
      tag: 'LinkedIn Briefing',
      date: isoDate,
      pinned: false,
      linkedinUrl: link,
      summary,
      keywords: ['Dhruv Bhanushali', 'Program Operations Mumbai', 'Operations & Growth Portfolio India'],
      paragraphs
    });
  }
  return items;
}

function parseJsonFeed(data) {
  const arr = Array.isArray(data) ? data : (data.items || data.posts || data.data || []);
  const items = [];
  for (const entry of arr) {
    const rawBody = entry.text || entry.body || entry.commentary || entry.description || entry.content_text || '';
    const rawTitle = entry.title || '';
    const link = entry.url || entry.linkedinUrl || entry.postUrl || entry.permalink || '';
    const rawDate = entry.date || entry.postedAt || entry.date_published || entry.publishedAt;
    const isoDate = rawDate && !Number.isNaN(Date.parse(rawDate))
      ? new Date(rawDate).toISOString().slice(0, 10)
      : TODAY;

    const { title, summary, paragraphs } = extractTitleAndParagraphs(rawTitle, rawBody);
    if (!title) continue;
    items.push({
      slug: entry.slug ? slugify(entry.slug) : slugify(title),
      title,
      tag: entry.tag || 'LinkedIn Briefing',
      date: isoDate,
      pinned: Boolean(entry.pinned),
      linkedinUrl: link,
      summary: entry.summary || summary,
      keywords: Array.isArray(entry.keywords) && entry.keywords.length
        ? entry.keywords
        : ['Dhruv Bhanushali', 'Program Operations Mumbai', 'Operations & Growth Portfolio India'],
      paragraphs: Array.isArray(entry.paragraphs) && entry.paragraphs.length ? entry.paragraphs : paragraphs
    });
  }
  return items;
}

async function ingestExternalPosts(existingPosts) {
  const incoming = [];

  const feedUrl = (process.env.LINKEDIN_FEED_URL || '').trim();
  if (feedUrl) {
    console.log('[sync] Fetching feed from LINKEDIN_FEED_URL...');
    try {
      const res = await fetch(feedUrl, { headers: { 'User-Agent': 'dhruvb-briefings-bot/1.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
        incoming.push(...parseJsonFeed(JSON.parse(text)));
      } else {
        incoming.push(...parseRssOrAtom(text));
      }
      console.log(`[sync] Parsed ${incoming.length} items from feed.`);
    } catch (err) {
      console.warn(`[sync] Feed fetch skipped/failed (${err.message}); continuing with existing posts.json.`);
    }
  }

  const rawPayload = (process.env.INCOMING_POST_JSON || '').trim();
  if (rawPayload) {
    try {
      const obj = JSON.parse(rawPayload);
      if (obj && (obj.title || obj.body || obj.text)) {
        const parsed = parseJsonFeed([obj]);
        incoming.push(...parsed);
        console.log(`[sync] Ingested ${parsed.length} post from dispatch payload.`);
      }
    } catch (err) {
      console.warn(`[sync] Invalid INCOMING_POST_JSON: ${err.message}`);
    }
  }

  if (!incoming.length) return existingPosts;

  const byUrl = new Map(existingPosts.filter(p => p.linkedinUrl).map(p => [p.linkedinUrl, p]));
  const bySlug = new Map(existingPosts.map(p => [p.slug, p]));
  const merged = [...existingPosts];

  for (const item of incoming) {
    if ((item.linkedinUrl && byUrl.has(item.linkedinUrl)) || bySlug.has(item.slug)) {
      continue;
    }
    merged.unshift(item);
    bySlug.set(item.slug, item);
    if (item.linkedinUrl) byUrl.set(item.linkedinUrl, item);
    console.log(`[sync] Added new briefing: /briefings/${item.slug}/`);
  }
  return merged;
}

function renderBriefingPage(p, allPosts) {
  const url = `${BASE_URL}/briefings/${p.slug}/`;
  const related = allPosts.filter(x => x.slug !== p.slug).slice(0, 3);
  const paraHtml = (p.paragraphs || [])
    .map(para => `                    <p class="font-sans text-[0.96rem] text-ink/90 leading-relaxed">${escapeHtml(para)}</p>`)
    .join('\n');

  const relatedHtml = related
    .map(r => `                        <a href="/briefings/${escapeHtml(r.slug)}/" class="bg-paper/70 border-2 border-ink p-4 block hover:-translate-y-0.5 transition-transform" style="box-shadow: 3px 3px 0 #1a1612;">
                            <span class="font-typewriter text-[0.58rem] uppercase tracking-widest text-[#b73324] font-bold">${escapeHtml(r.tag || 'Field Briefing')}</span>
                            <p class="font-typewriter font-bold text-xs text-ink mt-1 leading-snug">${escapeHtml(r.title)}</p>
                        </a>`)
    .join('\n');

  const ldArticle = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        '@id': `${url}#article`,
        headline: p.title,
        description: p.summary,
        datePublished: p.date || TODAY,
        dateModified: p.date || TODAY,
        mainEntityOfPage: { '@type': 'WebPage', '@id': url },
        author: { '@type': 'Person', '@id': `${BASE_URL}/#person`, name: 'Dhruv Bhanushali', url: `${BASE_URL}/` },
        publisher: { '@type': 'Person', '@id': `${BASE_URL}/#person`, name: 'Dhruv Bhanushali', url: `${BASE_URL}/` },
        image: `${BASE_URL}/og-image.jpg`,
        keywords: (p.keywords || ['Operations', 'Growth', 'Strategy', 'Dhruv Bhanushali']).join(', ')
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Dhruv Bhanushali', item: `${BASE_URL}/` },
          { '@type': 'ListItem', position: 2, name: 'Briefings', item: `${BASE_URL}/briefings/` },
          { '@type': 'ListItem', position: 3, name: p.title, item: url }
        ]
      }
    ]
  };

  const linkedinBtn = p.linkedinUrl
    ? `<a href="${escapeHtml(p.linkedinUrl)}" target="_blank" rel="noopener" class="inline-flex items-center gap-2 border-2 border-ink px-4 py-2 font-typewriter font-bold text-xs bg-accentBlue text-white hover:bg-white hover:text-accentBlue transition-colors" style="box-shadow: 3px 3px 0 #1a1612;">Discuss on LinkedIn ↗</a>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(p.title)} — Dhruv Bhanushali</title>
    <meta name="description" content="${escapeHtml(p.summary)}">
    <meta name="author" content="Dhruv Bhanushali">
    <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
    <meta name="theme-color" content="#f0e0c8">
    <link rel="canonical" href="${escapeHtml(url)}">
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect x='5' y='5' width='90' height='90' rx='8' fill='none' stroke='%23d93f2e' stroke-width='6'/><text x='50' y='62' font-family='serif' font-size='42' font-weight='bold' fill='%23d93f2e' text-anchor='middle'>DB</text></svg>">

    <meta property="og:type" content="article">
    <meta property="og:url" content="${escapeHtml(url)}">
    <meta property="og:title" content="${escapeHtml(p.title)} — Dhruv Bhanushali">
    <meta property="og:description" content="${escapeHtml(p.summary)}">
    <meta property="og:image" content="${BASE_URL}/og-image.jpg">
    <meta property="article:published_time" content="${escapeHtml(p.date || TODAY)}">
    <meta property="article:author" content="Dhruv Bhanushali">

    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(p.title)}">
    <meta name="twitter:description" content="${escapeHtml(p.summary)}">
    <meta name="twitter:image" content="${BASE_URL}/og-image.jpg">

    <script type="application/ld+json">
${JSON.stringify(ldArticle, null, 4)}
    </script>

    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Courier+Prime:ital,wght@0,400;0,700;1,400&family=Gochi+Hand&family=Space+Grotesk:wght@400;500;700;800&display=swap" rel="stylesheet">
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
        tailwind.config = {
            theme: {
                extend: {
                    colors: { paper: '#f0e0c8', paperDark: '#e2ceb0', ink: '#1a1612', accentRed: '#d93f2e', accentBlue: '#1e45a8', cream: '#faf5ec' },
                    fontFamily: { sans: ['"Space Grotesk"', 'sans-serif'], typewriter: ['"Courier Prime"', 'monospace'], handwriting: ['"Gochi Hand"', 'cursive'] }
                }
            }
        }
    </script>
    <style>
        body { background-color: #1e1a16; color: #1a1612; }
        .bg-grid {
            background-color: #f0e0c8;
            background-image:
                linear-gradient(rgba(26,22,18,0.065) 1px, transparent 1px),
                linear-gradient(90deg, rgba(26,22,18,0.065) 1px, transparent 1px);
            background-size: 28px 28px;
        }
    </style>
</head>
<body class="min-h-screen font-sans p-3 sm:p-6 md:p-10">
    <div class="max-w-3xl mx-auto bg-grid border-2 border-ink p-6 sm:p-10" style="box-shadow: 8px 8px 0 rgba(26,22,18,0.85);">
        <nav class="flex flex-wrap items-center justify-between gap-2 pb-5 mb-7 border-b-2 border-ink/20 font-typewriter text-xs">
            <div class="flex items-center gap-2">
                <a href="/" class="font-bold text-ink hover:text-accentRed">← DHRUV BHANUSHALI</a>
                <span class="text-ink/40">/</span>
                <a href="/briefings/" class="text-ink/75 hover:text-accentRed">BRIEFINGS</a>
            </div>
            <span class="text-ink/65 uppercase">${escapeHtml(p.date || TODAY)}</span>
        </nav>

        <article>
            <span class="inline-block border-2 border-[#b73324] text-[#b73324] px-2.5 py-0.5 font-typewriter text-[0.68rem] font-bold uppercase tracking-widest mb-4">${escapeHtml(p.tag || 'Field Briefing')}</span>
            <h1 class="font-sans font-extrabold text-3xl sm:text-4xl text-ink leading-tight mb-4">${escapeHtml(p.title)}</h1>
            <p class="font-typewriter text-xs text-ink/70 uppercase tracking-wider mb-7">By <a href="/" class="underline font-bold text-ink">Dhruv Bhanushali</a> · Program Ops @ upGrad International · Co-Founder, Vichar Media · Mumbai</p>

            <div class="bg-cream/85 border-2 border-ink p-6 sm:p-7 space-y-4" style="box-shadow: 5px 5px 0 #1a1612;">
${paraHtml}
            </div>

            <div class="flex flex-wrap items-center gap-3 mt-7">
                ${linkedinBtn}
                <a href="/#connect" class="inline-flex items-center gap-2 border-2 border-ink px-4 py-2 font-typewriter font-bold text-xs bg-ink text-paper hover:bg-accentRed transition-colors" style="box-shadow: 3px 3px 0 #d93f2e;">Hire / Send a Tip →</a>
                <a href="https://opinion.vicharmedia.com" target="_blank" rel="noopener" class="inline-flex items-center gap-2 border-2 border-ink px-4 py-2 font-typewriter font-bold text-xs bg-paper text-ink hover:bg-ink hover:text-paper transition-colors">More at opinion.vicharmedia.com ↗</a>
            </div>
        </article>

        <section class="mt-10 pt-7 border-t-2 border-ink/15">
            <h2 class="font-handwriting text-3xl text-ink mb-4">More Briefings</h2>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
${relatedHtml}
            </div>
        </section>

        <footer class="mt-10 pt-5 border-t border-ink/15 flex flex-wrap items-center justify-between gap-2 font-typewriter text-[0.65rem] text-ink/70">
            <span>© 2026 Dhruv Bhanushali · Operations &amp; Growth Portfolio, Mumbai</span>
            <a href="/" class="underline hover:text-accentRed">dhruvb.is-a.dev</a>
        </footer>
    </div>
</body>
</html>
`;
}

function renderBriefingsIndex(allPosts) {
  const ordered = [...allPosts].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const cardsHtml = ordered
    .map(p => `            <a href="/briefings/${escapeHtml(p.slug)}/" class="bg-cream/85 border-2 border-ink p-5 block hover:-translate-y-1 transition-transform" style="box-shadow: 5px 5px 0 #1a1612;">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <span class="font-typewriter text-[0.62rem] uppercase tracking-widest text-[#b73324] font-bold">${escapeHtml(p.tag || 'Field Briefing')}</span>
                    <span class="font-typewriter text-[0.62rem] text-ink/60">${escapeHtml(p.date || TODAY)}</span>
                </div>
                <h2 class="font-typewriter font-bold text-base text-ink leading-snug">${escapeHtml(p.title)}</h2>
                <p class="font-sans text-[0.84rem] text-ink/80 mt-2 leading-relaxed">${escapeHtml(p.summary)}</p>
                <span class="font-typewriter text-xs text-accentBlue font-bold mt-3 inline-block">Open briefing →</span>
            </a>`)
    .join('\n');

  const ldCollection = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${BASE_URL}/briefings/#collection`,
    url: `${BASE_URL}/briefings/`,
    name: 'Briefings & Teardowns — Dhruv Bhanushali',
    description: 'Operations, growth, strategy, creator economy, and DevOps case studies and teardowns by Dhruv Bhanushali (Mumbai).',
    author: { '@type': 'Person', '@id': `${BASE_URL}/#person`, name: 'Dhruv Bhanushali' }
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Briefings &amp; Case Studies — Dhruv Bhanushali | Operations, Growth &amp; Strategy</title>
    <meta name="description" content="Analytical teardowns, case studies, and strategy briefings by Dhruv Bhanushali covering operations, creator economy unit economics, DevOps, and independent media in India.">
    <meta name="robots" content="index, follow">
    <link rel="canonical" href="${BASE_URL}/briefings/">
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect x='5' y='5' width='90' height='90' rx='8' fill='none' stroke='%23d93f2e' stroke-width='6'/><text x='50' y='62' font-family='serif' font-size='42' font-weight='bold' fill='%23d93f2e' text-anchor='middle'>DB</text></svg>">
    <script type="application/ld+json">
${JSON.stringify(ldCollection, null, 4)}
    </script>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Courier+Prime:ital,wght@0,400;0,700;1,400&family=Gochi+Hand&family=Space+Grotesk:wght@400;500;700;800&display=swap" rel="stylesheet">
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
        tailwind.config = {
            theme: {
                extend: {
                    colors: { paper: '#f0e0c8', ink: '#1a1612', accentRed: '#d93f2e', accentBlue: '#1e45a8', cream: '#faf5ec' },
                    fontFamily: { sans: ['"Space Grotesk"', 'sans-serif'], typewriter: ['"Courier Prime"', 'monospace'], handwriting: ['"Gochi Hand"', 'cursive'] }
                }
            }
        }
    </script>
    <style>
        body { background-color: #1e1a16; color: #1a1612; }
        .bg-grid {
            background-color: #f0e0c8;
            background-image:
                linear-gradient(rgba(26,22,18,0.065) 1px, transparent 1px),
                linear-gradient(90deg, rgba(26,22,18,0.065) 1px, transparent 1px);
            background-size: 28px 28px;
        }
    </style>
</head>
<body class="min-h-screen font-sans p-3 sm:p-6 md:p-10">
    <div class="max-w-4xl mx-auto bg-grid border-2 border-ink p-6 sm:p-10" style="box-shadow: 8px 8px 0 rgba(26,22,18,0.85);">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-5 mb-7 border-b-2 border-ink/20 font-typewriter text-xs">
            <a href="/" class="font-bold text-ink hover:text-accentRed">← Back to Dossier (dhruvb.is-a.dev)</a>
            <a href="https://opinion.vicharmedia.com" target="_blank" rel="noopener" class="text-accentBlue font-bold underline">opinion.vicharmedia.com ↗</a>
        </div>
        <h1 class="font-handwriting text-5xl text-ink mb-2">Briefings &amp; Teardowns</h1>
        <p class="font-typewriter text-xs uppercase tracking-wider text-ink/75 mb-8">Operations, Growth, Strategy &amp; Media Notes — Auto-synced archive by Dhruv Bhanushali (Mumbai)</p>
        <div class="space-y-5">
${cardsHtml}
        </div>
    </div>
</body>
</html>
`;
}

function renderFeaturedCards(allPosts) {
  const ordered = [...allPosts]
    .sort((a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, 3);

  return ordered
    .map(p => `                            <a href="/briefings/${escapeHtml(p.slug)}/" class="bg-cream/85 border-2 border-ink p-4 relative block hover:-translate-y-1 transition-transform" style="box-shadow: 4px 4px 0 #1a1612;">
                                <span class="font-typewriter text-[0.58rem] uppercase tracking-widest text-[#b73324] font-bold">${escapeHtml(p.tag || 'Field Briefing')}</span>
                                <h3 class="font-typewriter font-bold text-sm text-ink mt-1 leading-snug">${escapeHtml(p.title)}</h3>
                                <p class="font-sans text-[0.76rem] text-ink/75 mt-1.5 leading-relaxed">${escapeHtml(p.summary)}</p>
                                <span class="font-typewriter text-[0.62rem] text-accentBlue font-bold mt-2.5 inline-block">Read briefing →</span>
                            </a>`)
    .join('\n');
}

function renderSitemap(allPosts) {
  const ordered = [...allPosts].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const urls = [
    { loc: `${BASE_URL}/`, lastmod: TODAY, changefreq: 'weekly', priority: '1.0' },
    { loc: `${BASE_URL}/briefings/`, lastmod: TODAY, changefreq: 'weekly', priority: '0.9' },
    ...ordered.map(p => ({
      loc: `${BASE_URL}/briefings/${p.slug}/`,
      lastmod: p.date || TODAY,
      changefreq: 'monthly',
      priority: '0.8'
    }))
  ];
  const entries = urls.map(u => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

async function main() {
  fs.mkdirSync(path.join(ROOT, 'briefings'), { recursive: true });
  let posts = [];
  if (fs.existsSync(POSTS_PATH)) {
    posts = JSON.parse(fs.readFileSync(POSTS_PATH, 'utf8'));
  }

  posts = await ingestExternalPosts(posts);
  fs.writeFileSync(POSTS_PATH, JSON.stringify(posts, null, 2) + '\n', 'utf8');

  for (const p of posts) {
    const dir = path.join(ROOT, 'briefings', p.slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), renderBriefingPage(p, posts), 'utf8');
  }

  fs.writeFileSync(path.join(ROOT, 'briefings', 'index.html'), renderBriefingsIndex(posts), 'utf8');

  if (fs.existsSync(INDEX_PATH)) {
    let html = fs.readFileSync(INDEX_PATH, 'utf8');
    html = html.replace(
      /<!-- AUTO-BRIEFINGS:START -->[\s\S]*?<!-- AUTO-BRIEFINGS:END -->/,
      `<!-- AUTO-BRIEFINGS:START -->\n${renderFeaturedCards(posts)}\n                            <!-- AUTO-BRIEFINGS:END -->`
    );
    html = html.replace(/All Briefings \(\d+\)/, `All Briefings (${posts.length})`);
    fs.writeFileSync(INDEX_PATH, html, 'utf8');
  }

  fs.writeFileSync(SITEMAP_PATH, renderSitemap(posts), 'utf8');
  console.log(`[sync] Built ${posts.length} briefing pages, updated index.html & regenerated sitemap.xml.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
