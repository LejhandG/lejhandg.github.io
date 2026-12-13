#!/usr/bin/env node
/**
 * Official LinkedIn API Publisher + Dynamic SEO Briefing Engine (Node 20+)
 * Zero external dependencies.
 *
 * Flow:
 * 1. Reads incoming post payload (from GitHub Actions workflow_dispatch or repository_dispatch).
 * 2. Authenticates with LinkedIn Official API using LINKEDIN_ACCESS_TOKEN:
 *    - Fetches your exact Person URN dynamically via GET https://api.linkedin.com/v2/userinfo
 *    - Publishes directly to your personal LinkedIn profile via POST https://api.linkedin.com/rest/posts
 *      (with automatic fallback to POST https://api.linkedin.com/v2/ugcPosts if needed)
 *    - Captures the live LinkedIn post URN from x-restli-id and builds the live LinkedIn URL
 * 3. Dynamically generates briefings/<slug>/index.html with Article + Breadcrumb JSON-LD & SEO tags
 * 4. Rebuilds briefings/index.html, updates index.html Featured Briefings, and regenerates sitemap.xml
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BASE_URL = 'https://dhruvb.is-a.dev';
const POSTS_PATH = path.join(ROOT, 'briefings', 'posts.json');
const INDEX_PATH = path.join(ROOT, 'index.html');
const SITEMAP_PATH = path.join(ROOT, 'sitemap.xml');
const TODAY = new Date().toISOString().slice(0, 10);
const LINKEDIN_VERSION = (process.env.LINKEDIN_API_VERSION || '202611').trim();

function escapeHtml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

function ensureUniqueSlug(baseSlug, existingPosts) {
  const existing = new Set(existingPosts.map(p => p.slug));
  if (!existing.has(baseSlug)) return baseSlug;
  let n = 2;
  while (existing.has(`${baseSlug}-${n}`)) n++;
  return `${baseSlug}-${n}`;
}

function splitParagraphs(text = '') {
  const normalized = String(text).replace(/\r\n/g, '\n').trim();
  const blocks = normalized
    .split(/\n{2,}/)
    .map(p => p.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  if (blocks.length > 1) return blocks;
  // If user pasted single-newline paragraphs, split on single newlines
  return normalized
    .split(/\n+/)
    .map(p => p.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
}

function deriveSummary(paragraphs, fallbackTitle) {
  const source = (paragraphs[0] || fallbackTitle || '').replace(/\s+/g, ' ').trim();
  return source.length > 158 ? source.slice(0, 155).trim() + '...' : source;
}

// ── OFFICIAL LINKEDIN API: FETCH AUTHOR URN ──
async function fetchLinkedInPersonUrn(token) {
  const res = await fetch('https://api.linkedin.com/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 401) {
      throw new Error(
        `LinkedIn token expired or invalid (HTTP 401). Regenerate a fresh 60-day token at https://www.linkedin.com/developers/tools/oauth with scopes [openid, profile, w_member_social] and update GitHub Secret LINKEDIN_ACCESS_TOKEN.\nDetails: ${errText}`
      );
    }
    throw new Error(`GET /v2/userinfo failed (HTTP ${res.status}): ${errText}`);
  }
  const data = await res.json();
  if (!data.sub) {
    throw new Error(`GET /v2/userinfo succeeded but returned no 'sub' ID. Ensure scopes include 'openid' and 'profile'. Response: ${JSON.stringify(data)}`);
  }
  console.log(`[linkedin] Authenticated as ${data.name || 'member'} (urn:li:person:${data.sub})`);
  return `urn:li:person:${data.sub}`;
}

// ── OFFICIAL LINKEDIN API: PUBLISH POST (/rest/posts with /v2/ugcPosts fallback) ──
async function publishToLinkedIn({ token, authorUrn, commentary, articleUrl, title, summary, attachArticleCard }) {
  // Attempt 1: Modern versioned Posts API (POST /rest/posts)
  const restBody = {
    author: authorUrn,
    commentary,
    visibility: 'PUBLIC',
    distribution: {
      feedDistribution: 'MAIN_FEED',
      targetEntities: [],
      thirdPartyDistributionChannels: []
    },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false
  };

  if (attachArticleCard && articleUrl) {
    restBody.content = {
      article: {
        source: articleUrl,
        title: title.slice(0, 200),
        description: summary.slice(0, 256)
      }
    };
  }

  console.log(`[linkedin] Publishing via POST /rest/posts (Linkedin-Version: ${LINKEDIN_VERSION})...`);
  const restRes = await fetch('https://api.linkedin.com/rest/posts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Restli-Protocol-Version': '2.0.0',
      'Linkedin-Version': LINKEDIN_VERSION
    },
    body: JSON.stringify(restBody)
  });

  if (restRes.ok) {
    const postUrn = restRes.headers.get('x-restli-id') || restRes.headers.get('x-linkedin-id') || '';
    const postUrl = postUrn ? `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}/` : 'https://www.linkedin.com/in/dhruvbhanu/recent-activity/all/';
    console.log(`[linkedin] Published via /rest/posts! URN=${postUrn || '(header omitted)'}`);
    return { postUrn, postUrl };
  }

  const restErr = await restRes.text();
  console.warn(`[linkedin] /rest/posts returned HTTP ${restRes.status}: ${restErr}`);
  console.log('[linkedin] Falling back to Share on LinkedIn endpoint POST /v2/ugcPosts...');

  // Attempt 2: Official Share on LinkedIn UGC API (versionless, never sunsets monthly)
  const ugcBody = {
    author: authorUrn,
    lifecycleState: 'PUBLISHED',
    specificContent: {
      'com.linkedin.ugc.ShareContent': attachArticleCard && articleUrl
        ? {
            shareCommentary: { text: commentary },
            shareMediaCategory: 'ARTICLE',
            media: [
              {
                status: 'READY',
                originalUrl: articleUrl,
                title: { text: title.slice(0, 200) },
                description: { text: summary.slice(0, 256) }
              }
            ]
          }
        : {
            shareCommentary: { text: commentary },
            shareMediaCategory: 'NONE'
          }
    },
    visibility: {
      'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC'
    }
  };

  const ugcRes = await fetch('https://api.linkedin.com/v2/ugcPosts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Restli-Protocol-Version': '2.0.0'
    },
    body: JSON.stringify(ugcBody)
  });

  if (!ugcRes.ok) {
    const ugcErr = await ugcRes.text();
    throw new Error(`Both LinkedIn endpoints failed.\n/rest/posts (${restRes.status}): ${restErr}\n/v2/ugcPosts (${ugcRes.status}): ${ugcErr}`);
  }

  let postUrn = ugcRes.headers.get('x-restli-id') || '';
  if (!postUrn) {
    try {
      const json = await ugcRes.json();
      postUrn = json.id || '';
    } catch (_) {}
  }
  const postUrl = postUrn ? `https://www.linkedin.com/feed/update/${encodeURIComponent(postUrn)}/` : 'https://www.linkedin.com/in/dhruvbhanu/recent-activity/all/';
  console.log(`[linkedin] Published via /v2/ugcPosts! URN=${postUrn || '(none)'}`);
  return { postUrn, postUrl };
}

// ── STATIC SEO RENDERERS ──
function renderBriefingPage(p, allPosts) {
  const url = `${BASE_URL}/briefings/${p.slug}/`;
  const related = allPosts.filter(x => x.slug !== p.slug).slice(0, 3);
  const paraHtml = (p.paragraphs || [])
    .map(para => `                    <p class="font-sans text-[0.96rem] text-ink/90 leading-relaxed">${escapeHtml(para)}</p>`)
    .join('\n');

  const relatedSection = related.length
    ? `        <section class="mt-10 pt-7 border-t-2 border-ink/15">
            <h2 class="font-handwriting text-3xl text-ink mb-4">More Briefings</h2>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
${related.map(r => `                <a href="/briefings/${escapeHtml(r.slug)}/" class="bg-paper/70 border-2 border-ink p-4 block hover:-translate-y-0.5 transition-transform" style="box-shadow: 3px 3px 0 #1a1612;">
                    <span class="font-typewriter text-[0.58rem] uppercase tracking-widest text-[#b73324] font-bold">${escapeHtml(r.tag || 'Field Briefing')}</span>
                    <p class="font-typewriter font-bold text-xs text-ink mt-1 leading-snug">${escapeHtml(r.title)}</p>
                </a>`).join('\n')}
            </div>
        </section>`
    : '';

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
        keywords: (p.keywords || ['Dhruv Bhanushali', 'Program Operations Mumbai', 'Operations & Growth Portfolio India']).join(', ')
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
${relatedSection}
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
  const bodyHtml = ordered.length
    ? ordered.map(p => `            <a href="/briefings/${escapeHtml(p.slug)}/" class="bg-cream/85 border-2 border-ink p-5 block hover:-translate-y-1 transition-transform" style="box-shadow: 5px 5px 0 #1a1612;">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <span class="font-typewriter text-[0.62rem] uppercase tracking-widest text-[#b73324] font-bold">${escapeHtml(p.tag || 'Field Briefing')}</span>
                    <span class="font-typewriter text-[0.62rem] text-ink/60">${escapeHtml(p.date || TODAY)}</span>
                </div>
                <h2 class="font-typewriter font-bold text-base text-ink leading-snug">${escapeHtml(p.title)}</h2>
                <p class="font-sans text-[0.84rem] text-ink/80 mt-2 leading-relaxed">${escapeHtml(p.summary)}</p>
                <span class="font-typewriter text-xs text-accentBlue font-bold mt-3 inline-block">Open briefing →</span>
            </a>`).join('\n')
    : `            <div class="bg-cream/85 border-2 border-dashed border-ink p-7 text-center" style="box-shadow: 4px 4px 0 #1a1612;">
                <p class="font-typewriter text-xs uppercase tracking-widest text-[#b73324] font-bold mb-2">// LIVE DISPATCH CHANNEL ARMED</p>
                <p class="font-sans text-sm text-ink/80 max-w-lg mx-auto">New briefings published via the official LinkedIn API automatically appear here with dedicated SEO URLs and sitemap entries. Meanwhile, read recent essays on LinkedIn or Vichar Media Opinion Desk.</p>
                <div class="flex flex-wrap justify-center gap-3 mt-5">
                    <a href="https://www.linkedin.com/in/dhruvbhanu/recent-activity/all/" target="_blank" rel="noopener" class="border-2 border-ink px-4 py-2 font-typewriter font-bold text-xs bg-accentBlue text-white hover:bg-white hover:text-accentBlue transition-colors" style="box-shadow: 3px 3px 0 #1a1612;">Read on LinkedIn ↗</a>
                    <a href="https://opinion.vicharmedia.com" target="_blank" rel="noopener" class="border-2 border-ink px-4 py-2 font-typewriter font-bold text-xs bg-ink text-paper hover:bg-accentRed transition-colors" style="box-shadow: 3px 3px 0 #d93f2e;">Opinion Desk ↗</a>
                </div>
            </div>`;

  const ldCollection = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${BASE_URL}/briefings/#collection`,
    url: `${BASE_URL}/briefings/`,
    name: 'Briefings & Case Studies — Dhruv Bhanushali',
    description: 'Live operations, growth, strategy, and media briefings auto-published via the official LinkedIn API by Dhruv Bhanushali (Mumbai).',
    author: { '@type': 'Person', '@id': `${BASE_URL}/#person`, name: 'Dhruv Bhanushali' }
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Briefings &amp; Case Studies — Dhruv Bhanushali | Operations, Growth &amp; Strategy</title>
    <meta name="description" content="Live operations, growth, strategy, and media briefings auto-published via the official LinkedIn API by Dhruv Bhanushali (Mumbai).">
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
            <div class="flex items-center gap-4">
                <a href="https://www.linkedin.com/in/dhruvbhanu/recent-activity/all/" target="_blank" rel="noopener" class="text-accentBlue font-bold underline">LinkedIn Feed ↗</a>
                <a href="https://opinion.vicharmedia.com" target="_blank" rel="noopener" class="text-accentBlue font-bold underline">opinion.vicharmedia.com ↗</a>
            </div>
        </div>
        <h1 class="font-handwriting text-5xl text-ink mb-2">Briefings &amp; Dispatches</h1>
        <p class="font-typewriter text-xs uppercase tracking-wider text-ink/75 mb-8">Auto-published via Official LinkedIn API · Operations, Growth &amp; Strategy Notes by Dhruv Bhanushali (Mumbai)</p>
        <div class="space-y-5">
${bodyHtml}
        </div>
    </div>
</body>
</html>
`;
}

function renderHomepageCards(allPosts) {
  if (!allPosts.length) {
    return `                            <div class="md:col-span-3 bg-cream/85 border-2 border-dashed border-ink p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4" style="box-shadow: 4px 4px 0 #1a1612;">
                                <div>
                                    <span class="font-typewriter text-[0.58rem] uppercase tracking-widest text-[#b73324] font-bold">// LIVE LINKEDIN API DISPATCH FEED</span>
                                    <p class="font-sans text-[0.82rem] text-ink/85 mt-1">New teardowns &amp; essays auto-publish here simultaneously with LinkedIn. Catch recent posts live on LinkedIn or Vichar Media Opinion Desk.</p>
                                </div>
                                <div class="flex flex-wrap gap-2 shrink-0">
                                    <a href="https://www.linkedin.com/in/dhruvbhanu/recent-activity/all/" target="_blank" rel="noopener" class="border-2 border-ink px-3.5 py-2 font-typewriter font-bold text-xs bg-accentBlue text-white hover:bg-white hover:text-accentBlue transition-colors" style="box-shadow: 2px 2px 0 #1a1612;">LinkedIn Posts ↗</a>
                                    <a href="https://opinion.vicharmedia.com" target="_blank" rel="noopener" class="border-2 border-ink px-3.5 py-2 font-typewriter font-bold text-xs bg-ink text-paper hover:bg-accentRed transition-colors" style="box-shadow: 2px 2px 0 #d93f2e;">Opinion Desk ↗</a>
                                </div>
                            </div>`;
  }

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

function pruneStaleSlugDirs(posts) {
  const briefingsRoot = path.join(ROOT, 'briefings');
  const validSlugs = new Set(posts.map(p => p.slug));
  for (const entry of fs.readdirSync(briefingsRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && !validSlugs.has(entry.name)) {
      fs.rmSync(path.join(briefingsRoot, entry.name), { recursive: true, force: true });
      console.log(`[clean] Removed stale folder briefings/${entry.name}/`);
    }
  }
}

async function main() {
  fs.mkdirSync(path.join(ROOT, 'briefings'), { recursive: true });
  let posts = [];
  if (fs.existsSync(POSTS_PATH)) {
    posts = JSON.parse(fs.readFileSync(POSTS_PATH, 'utf8'));
  }

  const mode = (process.env.ACTION_MODE || 'publish').trim();
  const token = (process.env.LINKEDIN_ACCESS_TOKEN || '').trim();

  // Optional token health check mode (no post created)
  if (mode === 'check_token') {
    if (!token) throw new Error('LINKEDIN_ACCESS_TOKEN secret is not set.');
    await fetchLinkedInPersonUrn(token);
    console.log('[check] Official LinkedIn API token is active and ready to publish.');
    return;
  }

  // Handle incoming new post (workflow_dispatch or repository_dispatch)
  const rawPayload = (process.env.INCOMING_POST_JSON || '').trim();
  if (rawPayload) {
    const input = JSON.parse(rawPayload);
    const title = String(input.title || '').trim();
    const rawBody = String(input.body || input.text || '').trim();
    const tag = String(input.tag || 'Field Briefing').trim() || 'Field Briefing';
    const customSlug = String(input.slug || '').trim();
    const keywordsRaw = String(input.keywords || '').trim();
    const publishToLinkedin = String(input.publishToLinkedin ?? 'true').toLowerCase() !== 'false';
    const includeBriefingLink = String(input.includeBriefingLink ?? 'false').toLowerCase() === 'true';
    const pinned = String(input.pinned ?? 'false').toLowerCase() === 'true';

    if (!title || !rawBody) {
      throw new Error('Both title and body are required to publish a new briefing.');
    }

    const paragraphs = splitParagraphs(rawBody);
    const summary = deriveSummary(paragraphs, title);
    const slug = ensureUniqueSlug(slugify(customSlug || title), posts);
    const briefingUrl = `${BASE_URL}/briefings/${slug}/`;
    const keywords = keywordsRaw
      ? keywordsRaw.split(',').map(s => s.trim()).filter(Boolean)
      : ['Dhruv Bhanushali', 'Program Operations Mumbai', 'Operations & Growth Portfolio India'];

    let linkedinUrl = String(input.linkedinUrl || '').trim();
    let linkedinUrn = '';

    if (publishToLinkedin) {
      if (!token) {
        throw new Error('LINKEDIN_ACCESS_TOKEN secret is missing! Add it in Repo Settings -> Secrets -> Actions.');
      }
      const authorUrn = await fetchLinkedInPersonUrn(token);
      const commentary = includeBriefingLink
        ? `${rawBody}\n\nFull archived brief: ${briefingUrl}`
        : rawBody;

      const published = await publishToLinkedIn({
        token,
        authorUrn,
        commentary,
        articleUrl: briefingUrl,
        title,
        summary,
        attachArticleCard: includeBriefingLink
      });
      linkedinUrn = published.postUrn;
      linkedinUrl = published.postUrl;
    }

    const newPost = {
      slug,
      title,
      tag,
      date: TODAY,
      pinned,
      linkedinUrn,
      linkedinUrl,
      summary,
      keywords,
      paragraphs
    };

    posts.unshift(newPost);
    console.log(`[publish] Created dynamic briefing /briefings/${slug}/ (LinkedIn: ${linkedinUrl || 'site-only'})`);
  }

  // Persist JSON, prune removed folders, render all pages + homepage + sitemap
  fs.writeFileSync(POSTS_PATH, JSON.stringify(posts, null, 2) + '\n', 'utf8');
  pruneStaleSlugDirs(posts);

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
      `<!-- AUTO-BRIEFINGS:START -->\n${renderHomepageCards(posts)}\n                            <!-- AUTO-BRIEFINGS:END -->`
    );
    const labelText = posts.length ? `All Briefings (${posts.length})` : 'Briefings Archive';
    html = html.replace(/<!-- AUTO-BRIEFINGS-COUNT:START -->[\s\S]*?<!-- AUTO-BRIEFINGS-COUNT:END -->/,
      `<!-- AUTO-BRIEFINGS-COUNT:START -->${labelText}<!-- AUTO-BRIEFINGS-COUNT:END -->`
    );
    fs.writeFileSync(INDEX_PATH, html, 'utf8');
  }

  fs.writeFileSync(SITEMAP_PATH, renderSitemap(posts), 'utf8');
  console.log(`[build] Rendered ${posts.length} dynamic briefing page(s), updated index.html & regenerated sitemap.xml.`);
}

main().catch(err => {
  console.error('[error]', err.message);
  process.exit(1);
});
