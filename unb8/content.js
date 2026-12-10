// unb8 content script: finds teaser headlines (and article pages), asks the
// background worker for de-clickbaited versions and swaps them into the DOM.
//
// dr.dk is the primary target: its config comes first, it gets every feature
// (teasers, article pages, inline "Kort nyt") and new work is designed against it.
// bt.dk and ekstrabladet.dk are supported secondarily through the same pipeline.

// dr.dk sections whose teasers are de-clickbaited (first path segment). An allowlist, not
// a denylist: an unknown section could be a landing page, and the parser's <main>/<body>
// fallback would turn its teaser list into a junk headline.
const DR_ARTICLE_SECTIONS = ['nyheder', 'sporten', 'musik', 'p3', 'event', 'det-bedste-fra-dr'];

// Per-site selector configs — dr.dk first, then the secondary sites.
const SITE_CONFIG = {
  'dr.dk': {
    // Five teaser systems (four verified July 2026, .dre-teaser September 2026):
    //  .hydra-card                              — front page + category pages (/nyheder/udland)
    //  .hydra-latest-news-item--article         — "Seneste nyt" band on the front page
    //  .hydra-latest-news-teaser                — timeline column on /nyheder and /nyheder/seneste
    //  .hydra-latest-news-page-short-news-card  — short-news cards on /nyheder and /nyheder/seneste
    //  .dre-teaser                              — the older component family: every theme page
    //                                             (/nyheder/<section>/tema/<slug>) and the related-
    //                                             story "spot" teasers inside article bodies. All its
    //                                             variants (compact/article/generic) share this shape.
    articleSelector: '.hydra-card, .hydra-latest-news-item--article, .hydra-latest-news-teaser, .hydra-latest-news-page-short-news-card, .dre-teaser',
    // Never use a bare 'a': cards contain duplicate/utility anchors (e.g. "Læs hele artiklen",
    // and .dre-teaser's aria-hidden image link a.dre-teaser-image__link).
    linkSelector: 'a.hydra-card-title, a.hydra-teaser-title, a.dre-teaser-title',
    // The "Seneste nyt" band's outer .hydra-teaser-title__text wraps the inner
    // .hydra-latest-news-item__title-text that carries DR's 2-line clamp: target the inner
    // one there (writing into the outer span would delete it and the band would grow).
    titleSelector: '.hydra-card-title__text, .hydra-teaser-title__text:not(:has(.hydra-latest-news-item__title-text)), .hydra-latest-news-item__title-text, .dre-teaser-title__text',
    // Editorial content only. Each listed section was verified (September 2026) to use
    // the standard article layout (h1.hydra-article-title__heading + .hydra-article-body).
    // Skips DRTV, DR Lyd, /om-dr/ + /etik-og-rettelser/ house content, /mad/, /trafik/,
    // /feature/ + /quiz/ landing pages, category pages (/nyheder/udland) and section links.
    isArticleUrl: (u) => {
      if (!onDomain(u.hostname, 'dr.dk')) return false;
      const segments = u.pathname.split('/').filter(Boolean);
      // "Stories" (/stories/<site id>/<slug>) are AMP web stories: the page itself is an
      // empty player shell, so the background follows it to the story document and
      // reads the slide text from there (see parser.js).
      if (segments[0] === 'stories') {
        return segments.length === 3 && /^\d+$/.test(segments[1]);
      }
      if (!DR_ARTICLE_SECTIONS.includes(segments[0])) return false;
      // Theme landing pages (/nyheder/udland/tema/krigen-i-ukraine) have a hyphenated slug
      // like an article, but hold only a list of teasers — the parser would match <main>
      // and hand the model ~5000 chars of other headlines. .dre-generic-teaser links to them.
      if (segments.includes('tema')) return false;
      const slug = segments[segments.length - 1];
      return segments.length >= 2 && slug.includes('-');
    },
    // Live-blog teasers on the front page each link ONE post of the same blog page:
    // /nyheder/politik/live-…?focusId=12599962#liveblog-embed. Keep that parameter in the
    // key so every post gets its own headline (the background reads the post itself).
    focusParam: 'focusId',
    // A live-blog CARD links the bare blog URL but is titled after one featured post, and
    // several cards can point at one blog: key such teasers by their title too (see
    // articleKey), so the background reads the featured post (fetchLiveblog).
    liveCardSelector: '.hydra-card-liveblog',
    articlePage: {
      headingSelector: 'h1.hydra-article-title__heading',
      // The visible headline text lives in a span inside the h1
      headingTextSelector: '.dre-title-text',
      leadSelector: 'p.hydra-article-title__summary',
      bodySelector: '.hydra-article-body',
      paragraphSelector: 'p.hydra-article-body-paragraph'
    },
    // "Kort nyt" items on /nyheder + /nyheder/seneste: full article rendered
    // inline with NO link to a separate page, so the body text is read straight
    // from the DOM (no fetch) and the headline replaced in place.
    inlineArticle: {
      containerSelector: 'article.hydra-latest-news-page-short-news-article',
      headingSelector: 'h2.hydra-latest-news-page-short-news-article__title',
      titleSelector: '.hydra-latest-news-page-short-news-article__title .dre-title-text',
      // The class is on two nested elements; the outer one also holds DR's "Læs op",
      // text-size and copy-link buttons, whose React handlers a body restore would kill.
      bodySelector: '.hydra-latest-news-page-short-news-article__body:not(:has(.hydra-latest-news-page-short-news-article__body))',
      paragraphSelector: 'p.hydra-latest-news-page-short-news-article__paragraph'
    }
  },
  'bt.dk': {
    // Next.js CSS-module hashed classes change per build, so key on stable
    // attributes. The teaser container holds both the headline and an empty
    // absolutely-positioned overlay <a> whose aria-label is the clean title.
    // Match ANY data-item-id (not just urn:bm:article:…): LIVE teasers use a short
    // content id (e.g. "8kj0kqyv"). Non-teaser data-item-id nodes lack a headline/
    // link and are skipped by the link/title guard in processArticles.
    articleSelector: '[data-item-id]',
    linkSelector: 'a[class*="TeaserLink_link"]',
    titleSelector: '[data-article-headline="true"]',
    titleFit: 'fill',
    // The visible headline is split into fluid-line spans (plus an aria-hidden
    // duplicate that doubles innerText, and sometimes a <s> strikethrough), so
    // take the original title from the link's aria-label instead.
    titleFromLinkAttr: 'aria-label',
    isArticleUrl: (u) => {
      if (!onDomain(u.hostname, 'bt.dk')) return false;
      const seg = u.pathname.split('/').filter(Boolean);
      // Game tiles ("Gæt dagens ord") and video pages have article-like slugs but no story.
      if (['spil', 'video'].includes(seg[0])) return false;
      return seg.length >= 2 && seg[seg.length - 1].includes('-');
    },
    articlePage: {
      headingSelector: 'h1[itemprop="headline"]',
      headingTextSelector: null,
      leadSelector: '[itemprop="description"]',
      bodySelector: '[itemprop="articleBody"]',
      paragraphSelector: 'p[class*="ArticleBody_paragraphNode"]'
    }
  },
  'ekstrabladet.dk': {
    // Teaser: <div.dre-item__text> wraps <a.dre-item__title>, which holds three
    // responsive variants (--lg/--md/--sm), each splitting the headline into
    // per-line <p style="font-size:Xem/Xvw"> auto-fitted to the teaser width.
    articleSelector: '.dre-item__text',
    linkSelector: 'a.dre-item__title',
    titleSelector: 'a.dre-item__title',
    // The <a>'s own font-size is a tiny base (the big look comes from the per-line
    // multipliers), so measure the rendered box and grow the replacement to fill it.
    titleFit: 'fill',
    // Real articles end in a numeric id (…/slug/11227016); the article<digits>.ece form is
    // now video pages, kept because title + caption still make a useful headline. Also
    // accept LIVE blogs under /eblive/ (the user wants those de-clickbaited too). Podcasts,
    // off-site bold.dk links and /side9/ galleries (no text at all) stay rejected.
    // .dre-item__text is only the text half of a teaser: gray out its whole <article> so
    // the image doesn't stay visible (see muteItem).
    hideClosest: 'article.dre-item',
    isArticleUrl: (u) => {
      if (!onDomain(u.hostname, 'ekstrabladet.dk')) return false;
      if (u.pathname.startsWith('/side9/')) return false;
      if (u.pathname.startsWith('/eblive/')) return true;
      const last = u.pathname.split('/').filter(Boolean).pop() || '';
      return /^\d+$/.test(last) || /^article\d+\.ece$/i.test(last);
    },
    articlePage: {
      headingSelector: 'h1.font-article-title',
      headingTextSelector: null,
      leadSelector: 'h2.font-article-subheader',
      bodySelector: '.article-bodytext',
      // Direct children only: .article-bodytext also holds caption/related <p>s.
      paragraphSelector: ':scope > p'
    }
  }
};

// True for the domain itself or a subdomain of it (never "notdr.dk").
function onDomain(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

function getSiteConfig() {
  const host = window.location.hostname;
  for (const domain of ['dr.dk', 'bt.dk', 'ekstrabladet.dk']) {
    if (onDomain(host, domain)) return SITE_CONFIG[domain];
  }
  return null;
}

const config = getSiteConfig();
// hideTopics: hide-topics is switched on AND has at least one subject (the background
// reads the subjects itself; the page only needs to know whether to ask and act).
const settings = { enabled: true, rewriteArticles: false, lazyLoad: true, hideTopics: false };
let observer = null;
let scanTimer = null;
// Shared IntersectionObserver for viewport-lazy dispatch: teasers and inline items
// below the fold are only fetched + sent to the LLM once they scroll near view, so
// content the user never reaches costs no tokens. Created in start(), torn down in stop().
let lazyIO = null;
const LAZY_IO_MARGIN = '300px'; // pre-zone: start a teaser's round-trip just before it's visible
// With hide topics on, decide well ahead of the reader, so a story is grayed out before
// it scrolls into view instead of under their eyes.
const LAZY_IO_MARGIN_HIDING = '1500px';
// Hide topics covers a matched story with a gray box (see muteItem).
const MUTED_ATTR = 'data-unb8-muted';
// Request keys of stories the user uncovered with "Vis": they are not judged again on this
// page, even when dr.dk re-renders the node. Cleared by stop(), so a settings change re-judges.
const shownKeys = new Set();
// Elements currently registered with lazyIO (below the fold, awaiting scroll). Tracked so
// we can unobserve nodes dr.dk virtualizes away before they ever intersect (the observer
// would otherwise pin them for the page's lifetime) and reject stale queued intersections.
const observedNodes = new Set();
// Original article-page state for the rewrite feature (too large for data attributes)
let articleState = null;
// Per-item state for inline "Kort nyt" short-news articles (headline + optional body).
const inlineState = new Map();
// Bumped on disable and on rewrite-mode changes so in-flight article/inline responses
// from the previous mode are dropped instead of applied.
let articleEpoch = 0;
// Bumped only by stop(): a teaser reply requested before a disable / lazy-load switch is
// dropped. Separate from articleEpoch, which the rewrite-mode toggle bumps without
// re-scanning teasers (reusing it would strand in-flight teasers on their clickbait).
let teaserEpoch = 0;

if (config) {
  init();
}

function hideTopicsActive(enabled, topics) {
  return enabled === true && Array.isArray(topics) && topics.some(t => String(t).trim());
}

async function init() {
  const stored = await chrome.storage.local.get(['extensionEnabled', 'rewriteArticles', 'lazyLoad', 'hideTopicsEnabled', 'hideTopics']);
  settings.enabled = stored.extensionEnabled !== false; // default: on
  settings.rewriteArticles = stored.rewriteArticles === true; // default: off
  settings.lazyLoad = stored.lazyLoad !== false; // default: on (viewport-lazy dispatch)
  settings.hideTopics = hideTopicsActive(stored.hideTopicsEnabled, stored.hideTopics); // default: off
  let hideState = { enabled: stored.hideTopicsEnabled, topics: stored.hideTopics };
  // Clicks on hide topics' gray boxes (a no-op anywhere else). auxclick: a middle click
  // on a box must not open the story in a new tab either.
  document.addEventListener('click', onMutedClick, true);
  document.addEventListener('auxclick', onMutedClick, true);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.hideTopicsEnabled || changes.hideTopics) {
      if (changes.hideTopicsEnabled) hideState.enabled = changes.hideTopicsEnabled.newValue;
      if (changes.hideTopics) hideState.topics = changes.hideTopics.newValue;
      const wasActive = settings.hideTopics;
      settings.hideTopics = hideTopicsActive(hideState.enabled, hideState.topics);
      // Only when hiding switches on/off, or its subjects change while it is on: switching
      // the toggle on before any topic is typed must not rebuild the whole page.
      const relevant = wasActive !== settings.hideTopics || (settings.hideTopics && changes.hideTopics);
      if (settings.enabled && relevant) {
        // Re-ask for every story — the same clean rebuild as a lazy-load switch. Cached
        // headlines and decisions return at once; new subjects get new decisions, and
        // stories that were hidden (and so never got a headline) get one when shown again.
        stop();
        start();
      }
    }
    if (changes.extensionEnabled) {
      settings.enabled = changes.extensionEnabled.newValue !== false;
      if (settings.enabled) {
        start();
      } else {
        stop();
      }
    }
    if (changes.rewriteArticles) {
      settings.rewriteArticles = changes.rewriteArticles.newValue === true;
      if (settings.enabled) {
        // Re-process from a clean slate in the new mode; drop in-flight responses.
        // Inline short-news items follow the same toggle (headline-only vs full rewrite).
        articleEpoch++;
        revertArticlePage();
        revertInlineArticles();
        processArticlePage();
        processInlineArticles();
      }
    }
    if (changes.lazyLoad) {
      settings.lazyLoad = changes.lazyLoad.newValue !== false;
      if (settings.enabled) {
        // Switch dispatch mode cleanly: tear down and rebuild so pending observations
        // and applied headlines are reconciled under the new mode (the cache makes the
        // re-scan's refetches instant). Reuses the proven disable→enable path.
        stop();
        start();
      }
    }
  });

  if (settings.enabled) {
    start();
  }
}

function start() {
  console.log('unb8: Active on', window.location.hostname);
  // Only stand up the lazy observer when the feature is on; when off, lazyIO stays null
  // and the dispatch routes fall through to immediate (eager) processing — the old method.
  if (settings.lazyLoad && !lazyIO) lazyIO = createLazyIO();
  scanPage();

  if (!observer) {
    // Debounced: reactive news pages mutate constantly (ads, tickers, hydration).
    observer = new MutationObserver((mutations) => {
      if (mutations.some(m => m.addedNodes.length > 0)) {
        clearTimeout(scanTimer);
        scanTimer = setTimeout(scanPage, 400);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

function stop() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  // Disconnect the lazy observer so no below-fold item can dispatch a (token-spending)
  // LLM call after the user disables the extension. Recreated by start() on re-enable.
  if (lazyIO) {
    lazyIO.disconnect();
    lazyIO = null;
  }
  observedNodes.clear();
  shownKeys.clear();
  clearTimeout(scanTimer);
  articleEpoch++; // drop in-flight article/inline responses
  teaserEpoch++;  // ...and teaser responses
  revertInlineArticles();
  revertArticlePage();
  revertAllTeasers(); // also removes the gray boxes
  console.log('unb8: Disabled, original headlines restored');
}

function scanPage() {
  if (!settings.enabled) return;
  pruneObservedNodes(); // release observations for nodes the page has since removed
  pruneInlineState();   // release inline items the (virtualized) page has since removed
  // Article page first: its request carries the on-screen text and edit stamp, so it
  // should own the URL's pending request when a teaser on the page links to itself.
  processArticlePage();
  processArticles();
  processInlineArticles();
}

// dr.dk virtualizes its timelines, so applied "Kort nyt" items scroll out of the DOM
// but would stay pinned in inlineState (detached subtree + body-HTML snapshot) for the
// page's lifetime. Restore + un-claim each detached item before dropping it, so if the
// site ever re-inserts the same node it is re-scanned as a clean, unclaimed item.
// (Map.delete during forEach is safe.)
function pruneInlineState() {
  inlineState.forEach((state, article) => {
    if (article.isConnected) return;
    state.titleEl.innerHTML = state.originalTitleHTML;
    if (state.originalBodyHTML !== null) state.body.innerHTML = state.originalBodyHTML;
    article.querySelector('.unbait-toggle')?.remove();
    delete article.dataset.unbaitInline;
    delete article.dataset.unbaitProcessed;
    inlineState.delete(article);
  });
}

// Stable 36-radix hash for synthetic cache keys (inline "Kort nyt" items have no URL).
function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

// Like container.querySelector, but nesting-safe: returns the first match that
// belongs to THIS container and not to a teaser nested inside it. bt.dk nests
// teasers (an outer teaser can contain another data-item-id whose overlay link
// appears first in document order), so a plain querySelector would mis-pair the
// outer headline with an inner link. For non-nesting sites this is just querySelector.
function ownQuery(container, selector) {
  const nodes = container.querySelectorAll(selector);
  for (const n of nodes) {
    if (n.closest(config.articleSelector) === container) return n;
  }
  return null;
}

// The visible headline text, whitespace-normalized. Some sites (bt.dk) render the
// headline as duplicated / decorated spans whose innerText is doubled or carries
// strike-through markup, so prefer a clean copy from a link attribute when configured.
function getOriginalTitle(cfg, titleEl, link) {
  if (cfg.titleFromLinkAttr && link) {
    const v = link.getAttribute(cfg.titleFromLinkAttr);
    if (v && v.trim()) return v.replace(/\s+/g, ' ').trim();
  }
  return titleEl.innerText.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Viewport-lazy dispatch helpers (shared by teasers and inline short-news items)
// ---------------------------------------------------------------------------

// True when the element's box overlaps the viewport. A zero-size rect (not yet laid out
// / hidden) counts as NOT in view, so such an item is deferred to the observer and picked
// up once it lays out and intersects — never eagerly dispatched on a bogus measurement.
function isInViewport(el) {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  return r.top < window.innerHeight && r.bottom > 0 &&
         r.left < window.innerWidth && r.right > 0;
}

// One IntersectionObserver shared by teasers and inline items: the LLM call is made only
// when an item scrolls within LAZY_IO_MARGIN of the viewport (one-shot per element via
// unobserve), so content the user never reaches costs no fetch and no tokens.
function createLazyIO() {
  return new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      // Skip a stale entry whose target we already unobserved (revert / mode toggle /
      // prune) after this intersection was queued — stops a re-claimed item being
      // dispatched twice, which would corrupt its toggle-back original title.
      if (!observedNodes.has(el)) continue;
      unobserveLazy(el);
      if (!settings.enabled) continue; // disabled after observing → don't spend a call
      if (config.inlineArticle && el.matches(config.inlineArticle.containerSelector)) {
        dispatchInlineArticle(el);
      } else {
        dispatchTeaser(el);
      }
    }
  }, { rootMargin: settings.hideTopics ? LAZY_IO_MARGIN_HIDING : LAZY_IO_MARGIN });
}

// ---------------------------------------------------------------------------
// Hide topics: a story the background judged to be about a subject the user hides is
// covered by a gray box of exactly its own size, so the site's layout never moves (taking
// stories out left gaps in dr.dk's grids). The box shows the site's own headline in a
// softer gray and a "Vis" button that uncovers that one story, which then gets its
// de-clickbaited headline like any other.
// ---------------------------------------------------------------------------

// The story stays laid out but invisible (visibility also keeps its links out of the Tab
// order and the accessibility tree); only the box is drawn. "compact" items (dr.dk's inline
// "Kort nyt", whole articles in a list) are also cut to a short strip.
// z-index stays auto, so the box never paints over the site's sticky header.
const MUTED_CSS = `
[${MUTED_ATTR}],[${MUTED_ATTR}] *,[${MUTED_ATTR}]::before,[${MUTED_ATTR}]::after{visibility:hidden!important}
[${MUTED_ATTR}="compact"]{max-height:72px!important;overflow:hidden!important}
.unb8-muted,.unb8-muted *{all:initial!important;box-sizing:border-box!important;visibility:visible!important;font:500 13px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif!important}
.unb8-muted{position:absolute!important;inset:0!important;display:flex!important;align-items:center!important;gap:10px!important;padding:8px 12px!important;overflow:hidden!important;border-radius:inherit!important;background:#e8e8e8!important;color:#8a8a8a!important}
.unb8-muted--dark{background:#353535!important;color:#8c8c8c!important}
.unb8-muted__title{flex:1 1 auto!important;min-width:0!important;display:-webkit-box!important;-webkit-box-orient:vertical!important;-webkit-line-clamp:3!important;overflow:hidden!important;color:inherit!important}
.unb8-muted__show{flex:none!important;padding:3px 12px!important;border:1px solid currentColor!important;border-radius:999px!important;font-size:12px!important;color:#666!important;cursor:pointer!important}
.unb8-muted--dark .unb8-muted__show{color:#bbb!important}
.unb8-muted__show:focus-visible{outline:2px solid currentColor!important;outline-offset:2px!important}`;

// True when the first opaque background behind el is dark: dr.dk keeps light pages but has
// dark bands, so the box follows the page, not the browser's theme.
function isDarkBehind(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    const m = getComputedStyle(n).backgroundColor.match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/);
    if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) continue;
    return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 < 0.45;
  }
  return false;
}

// `title`: the site's own headline, shown in the box; `key`: the story's request key, kept
// on the box for "Vis". config.hideClosest first widens a teaser that is only part of its
// card (eb.dk's text half), so the image is covered too.
function muteItem(item, title, compact, key) {
  const target = (config.hideClosest && item.closest(config.hideClosest)) || item;
  if (target.hasAttribute(MUTED_ATTR)) return;
  if (!document.getElementById('unb8-muted-style')) {
    const style = document.createElement('style');
    style.id = 'unb8-muted-style';
    style.textContent = MUTED_CSS;
    (document.head || document.documentElement).appendChild(style);
  }
  // The box is positioned against the story; `position: relative` alone moves nothing.
  if (getComputedStyle(target).position === 'static') {
    target.setAttribute('data-unb8-pos', target.style.position);
    target.style.position = 'relative';
  }
  const box = document.createElement('div');
  box.className = isDarkBehind(target) ? 'unb8-muted unb8-muted--dark' : 'unb8-muted';
  box.title = 'Skjult af unb8: handler om et emne, du har valgt fra';
  box.dataset.key = key;
  const text = document.createElement('span');
  text.className = 'unb8-muted__title';
  text.textContent = `🎣 ${title}`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'unb8-muted__show';
  btn.textContent = 'Vis';
  btn.setAttribute('aria-label', `Vis skjult historie: ${title}`);
  box.append(text, btn);
  target.setAttribute(MUTED_ATTR, compact ? 'compact' : '');
  target.appendChild(box);
}

function unmuteItem(target) {
  target.querySelector(':scope > .unb8-muted')?.remove();
  target.removeAttribute(MUTED_ATTR);
  if (target.hasAttribute('data-unb8-pos')) {
    target.style.position = target.getAttribute('data-unb8-pos');
    target.removeAttribute('data-unb8-pos');
  }
}

// Queries the DOM rather than tracking nodes, so a copy an article-body restore re-created
// from its innerHTML snapshot is cleaned up too.
function unmuteAll(root = document) {
  root.querySelectorAll(`[${MUTED_ATTR}]`).forEach(unmuteItem);
}

// One capturing listener for every box (also those in restored snapshot copies, which
// have no listeners of their own). The box sits on top of the story's link area: a click
// on it must never open the story, and "Vis" uncovers the story and asks for its headline,
// this time without a hide decision.
function onMutedClick(e) {
  const box = e.target.closest?.('.unb8-muted');
  if (!box) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.type !== 'click' || !e.target.closest('.unb8-muted__show')) return;
  shownKeys.add(box.dataset.key);
  const target = box.parentElement;
  unmuteItem(target);
  const inline = !!config.inlineArticle && target.matches(config.inlineArticle.containerSelector);
  const item = (inline || target.matches(config.articleSelector)) ? target : target.querySelector(config.articleSelector);
  if (!item) return;
  // Unclaimed (a Condense toggle releases inline items): scan now, as removing the box
  // adds no nodes and so wakes no scan of its own.
  if (!item.dataset.unbaitProcessed) { scanPage(); return; }
  if (inline) dispatchInlineArticle(item); else dispatchTeaser(item);
}

// Register / cancel a below-fold item with the lazy observer, keeping observedNodes in
// sync so it can be pruned and de-duped. unobserveLazy is null-safe, so a stale IO
// callback delivered after stop() nulled lazyIO simply no-ops.
function observeLazy(el) {
  observedNodes.add(el);
  lazyIO.observe(el);
}
function unobserveLazy(el) {
  observedNodes.delete(el);
  lazyIO?.unobserve(el);
}

// Drop observations for nodes the page removed from the DOM (dr.dk virtualizes its
// timelines): a detached target never intersects, so it would never be unobserved and the
// observer would retain it. Cheap — iterates only the still-pending (below-fold) items.
function pruneObservedNodes() {
  for (const el of observedNodes) {
    if (!el.isConnected) unobserveLazy(el);
  }
}

// ---------------------------------------------------------------------------
// Teasers (front page, overview and category pages)
// ---------------------------------------------------------------------------

// Resolve a teaser's link, title element and article URL, or null if this node isn't a
// valid article teaser (missing link/title, unparseable href, or a non-article URL).
// Called at scan time (to decide whether to claim/observe) and again at dispatch time
// (the observer fires later, so re-reading picks up late hydration — e.g. bt.dk aria-label).
function resolveTeaser(article) {
  const link = ownQuery(article, config.linkSelector);
  const titleEl = ownQuery(article, config.titleSelector);
  if (!link || !titleEl) return null;
  let url;
  try {
    url = new URL(link.href, window.location.href);
  } catch {
    return null;
  }
  // Skip section links, video stories, DRTV, house content etc.
  if (!config.isArticleUrl(url)) return null;
  return { link, titleEl, url };
}

// The cache/fetch key for a teaser's article: origin + path, dropping tracking parameters
// and fragments — except the site's focusParam, which picks distinct content on one page.
// A live-blog card (liveCardSelector) shows one featured post under the bare blog URL, so
// its key also carries a hash of its title: each card gets its own entry and headline
// (the background ignores the #card= fragment when fetching).
function articleKey(url, article, headline) {
  const key = url.origin + url.pathname;
  const focus = config.focusParam && url.searchParams.get(config.focusParam);
  if (focus) return `${key}?${config.focusParam}=${encodeURIComponent(focus)}`;
  if (config.liveCardSelector && article.querySelector(config.liveCardSelector)) {
    return `${key}#card=${hashString(headline)}`;
  }
  return key;
}

function processArticles() {
  document.querySelectorAll(config.articleSelector).forEach(article => {
    if (article.dataset.unbaitProcessed) return;

    // Validate BEFORE claiming: a non-article node (section link, video, or a not-yet-
    // hydrated teaser) stays unclaimed so a later scan can re-check it.
    if (!resolveTeaser(article)) return;

    // Claim it, then either dispatch now (on-screen, or lazy-load off) or hand it to the
    // observer so a below-the-fold teaser is only fetched + sent once scrolled near.
    article.dataset.unbaitProcessed = 'true';
    if (lazyIO && !isInViewport(article)) {
      observeLazy(article);
    } else {
      dispatchTeaser(article);
    }
  });
}

// Send one claimed teaser to the background for a de-clickbaited headline and swap it in.
// Re-resolves from the live DOM (the observer may fire well after the scan that claimed
// it). A response is dropped if the extension was disabled while the request was in flight.
function dispatchTeaser(article) {
  if (!settings.enabled) return;
  const resolved = resolveTeaser(article);
  if (!resolved) return;
  const { link, titleEl, url } = resolved;
  const originalTitle = getOriginalTitle(config, titleEl, link);

  const epoch = teaserEpoch;
  const key = articleKey(url, article, originalTitle);

  // The site's headline goes along so the background can spot a retitled teaser — the
  // first sign that a developing story's cached headline is out of date.
  chrome.runtime.sendMessage({
    action: 'generateTitle',
    url: key,
    headline: originalTitle,
    classify: settings.hideTopics && !shownKeys.has(key)
  }, (response) => {
    if (chrome.runtime.lastError) {
      console.log('unb8: message failed', chrome.runtime.lastError.message);
      return;
    }
    // Dropped if the user disabled the extension or switched lazy-loading (both revert
    // and unflag the teaser, then may re-claim it) while this request was in flight
    if (!settings.enabled || epoch !== teaserEpoch || !article.dataset.unbaitProcessed) return;
    if (response && response.success && response.hide === true) {
      // Hidden stories come back without a headline: none was written for them.
      if (settings.hideTopics) muteItem(article, originalTitle, false, key);
    } else if (response && response.success && response.title) {
      applyNewTitle(article, titleEl, originalTitle, response.title, { fit: config.titleFit });
    } else {
      console.log('unb8: Failed to generate title for', url.href, response?.error);
    }
  });
}

function applyNewTitle(articleContainer, titleElement, originalTitle, newTitle, options = {}) {
  const fitMode = options.fit || 'cap'; // 'cap' (dr.dk) | 'fill' (eb.dk/bt.dk)
  // Store original title and styles
  articleContainer.dataset.originalTitle = originalTitle;
  articleContainer.dataset.aiTitle = newTitle;
  articleContainer.dataset.showingAi = 'true';
  // Remembered so revertAllTeasers can re-find the title element without a re-query hint
  articleContainer.dataset.unbaitTitleSelector = options.titleSelector || config.titleSelector;
  articleContainer.dataset.unbaitFit = fitMode;

  // Store original styles once: the verbatim inline style attribute (for exact
  // restore), the original font size (fit ceiling), the computed line clamp and the
  // original inner HTML for an exact toggle-back. The markup matters on every site,
  // not just 'fill' ones: dr.dk titles often carry a bold prefix
  // (<strong class="dre-title-text__prefix">Trump gentager: </strong>, ~30% of theme-
  // page teasers) that a text-only restore would flatten.
  // For 'fill' sites the visible size is driven by per-line font multipliers, not
  // the element's own font-size, so also capture the rendered box (the space to
  // reproduce) and the visible typography.
  if (articleContainer.dataset.originalStyleAttr === undefined) {
    const cs = window.getComputedStyle(titleElement);
    articleContainer.dataset.originalStyleAttr = titleElement.getAttribute('style') || '';
    articleContainer.dataset.originalFontSize = cs.fontSize;
    articleContainer.dataset.originalWebkitLineClamp = cs.webkitLineClamp;
    articleContainer.dataset.originalTitleHTML = titleElement.innerHTML;
    if (fitMode === 'fill') {
      const rect = titleElement.getBoundingClientRect();
      articleContainer.dataset.originalBoxHeight = String(rect.height);
      articleContainer.dataset.originalBoxWidth = String(rect.width);
      articleContainer.dataset.fillTypography = JSON.stringify(captureVisibleTypography(titleElement));
    }
  }

  showAiTitle(articleContainer, titleElement);
  addToggleButton(articleContainer, titleElement);
}

// Renders the AI headline into the title element using the site's fit strategy.
function showAiTitle(container, titleElement) {
  const aiTitle = container.dataset.aiTitle;
  if (container.dataset.unbaitFit === 'fill') {
    setFillTitle(titleElement, container, aiTitle);
  } else {
    titleElement.innerText = aiTitle;
    fitTextToContainer(titleElement, container);
  }
}

function fitTextToContainer(textElement, container) {
  let availableHeight = container.clientHeight;

  // If the container is very small (e.g. just started rendering), try to use the parent
  if (availableHeight < 20 && container.parentElement) {
    availableHeight = container.parentElement.clientHeight;
  }

  // The replacement must never look bigger than the site's own headline: use the
  // original computed size as the ceiling and only shrink (down to 60%) to avoid
  // overflow. Without this ceiling a short headline in a small teaser (e.g. the
  // --xxs-xx-small "Seneste nyt" band) balloons to fill the available box.
  const originalSize = parseFloat(container.dataset.originalFontSize) || 16;
  const maxSize = Math.round(originalSize);
  const minSize = Math.min(maxSize, Math.max(9, Math.floor(originalSize * 0.6)));

  // Reset styles to allow measurement
  textElement.style.width = '100%';
  textElement.style.height = 'auto';
  textElement.style.display = 'block'; // Ensure it takes up space
  textElement.style.webkitLineClamp = 'unset'; // Disable line clamping during measurement
  textElement.style.overflow = 'visible';
  textElement.style.lineHeight = '1.2'; // Standardize line height for calculation

  // Fast path: nearly every teaser fits at its original size (the card grows with its
  // text), so one measurement settles it; search only on overflow. Same result as
  // searching the whole range, at a fraction of the forced layouts.
  const fits = () => textElement.scrollHeight <= availableHeight * 1.1; // 10% tolerance
  textElement.style.fontSize = maxSize + 'px';
  let bestSize = maxSize;
  if (!fits()) {
    // Binary search for the largest size (< original) whose text fits the height
    let lo = minSize;
    let hi = maxSize - 1;
    bestSize = minSize;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      textElement.style.fontSize = mid + 'px';
      if (fits()) {
        bestSize = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  // Apply best fit
  textElement.style.fontSize = bestSize + 'px';
  textElement.style.lineHeight = '1.2';

  // Re-apply line clamping if it was present, to handle slight overflows gracefully
  if (container.dataset.originalWebkitLineClamp && container.dataset.originalWebkitLineClamp !== 'none') {
    textElement.style.display = '-webkit-box';
    textElement.style.webkitLineClamp = container.dataset.originalWebkitLineClamp;
    textElement.style.webkitBoxOrient = 'vertical';
    textElement.style.overflow = 'hidden';
  }
}

// Copies the font + colour the reader actually sees. On bt.dk the visible text sits
// in nested fluidLine / <strong> spans (not the container). We pick the FIRST visible
// leaf element (no element children) that directly holds text, skipping the
// aria-hidden measurement duplicate bt renders and any <s>/<del> strike-through
// "correction" (whose muted/transparent colour we must NOT mirror). Text-decoration
// itself is never copied, so a clickbait strikethrough is never carried over either.
function captureVisibleTypography(titleElement) {
  let sample = null;
  const nodes = titleElement.querySelectorAll('*');
  for (const el of nodes) {
    if (el.children.length > 0) continue;                       // want a text leaf
    if (el.closest('[aria-hidden="true"], s, del')) continue;   // skip dupes + strike corrections
    const txt = el.textContent && el.textContent.trim();
    if (txt && el.getClientRects().length > 0) { sample = el; break; }
  }
  const cs = window.getComputedStyle(sample || titleElement);
  return {
    fontFamily: cs.fontFamily,
    fontWeight: cs.fontWeight,
    fontStyle: cs.fontStyle,
    color: cs.color,
    textTransform: cs.textTransform,
    letterSpacing: cs.letterSpacing
  };
}

// 'fill' sites (eb.dk, bt.dk) size each headline line to the teaser width, so the
// element's own font-size is a tiny base and the real visual size is the box the
// original text occupied. Replace the multi-line auto-fit markup with one wrapping
// block and grow the font until the wrapped text fills that captured box height.
function setFillTitle(titleElement, container, newTitle) {
  const boxHeight = parseFloat(container.dataset.originalBoxHeight) || 0;
  let boxWidth = parseFloat(container.dataset.originalBoxWidth) || 0;
  if (!boxWidth) {
    boxWidth = container.clientWidth ||
      (container.parentElement && container.parentElement.clientWidth) || 0;
  }
  // A missing / degenerate box height must NOT fall back to the container height:
  // on bt.dk the container is the whole card, so that would inflate the headline to
  // fill the entire teaser. Use a sane two-line default instead, and hard-cap the
  // font so no measurement glitch can ever blow a headline up absurdly.
  const targetHeight = boxHeight > 8 ? boxHeight : 48;
  const targetWidth = boxWidth || Infinity;
  const MAX_FONT = 96;

  titleElement.textContent = newTitle; // wipes the variant / fluid-line markup

  // Turn the title element into a plain wrapping block we can size freely. Break
  // long Danish compound words so they wrap instead of spilling out of the teaser,
  // and clip (overflow:hidden) so a too-long headline can never paint over neighbours.
  titleElement.style.display = 'block';
  // border-box so width == the captured border-box footprint and scrollWidth stays
  // within it regardless of the element's own padding (else the width test below
  // could fail at every size and pin the font to the 9px floor).
  titleElement.style.boxSizing = 'border-box';
  titleElement.style.width = boxWidth ? boxWidth + 'px' : '100%';
  titleElement.style.height = 'auto';
  titleElement.style.whiteSpace = 'normal';
  titleElement.style.overflowWrap = 'break-word';
  titleElement.style.wordBreak = 'break-word';
  titleElement.style.overflow = 'hidden';
  titleElement.style.webkitLineClamp = 'unset';
  titleElement.style.lineHeight = '1.15';

  // Mirror the original headline's font + colour (not just size). Applied BEFORE the
  // search so weight / letter-spacing are reflected in the width measurement.
  if (container.dataset.fillTypography) {
    try {
      const t = JSON.parse(container.dataset.fillTypography);
      titleElement.style.fontFamily = t.fontFamily;
      titleElement.style.fontWeight = t.fontWeight;
      titleElement.style.fontStyle = t.fontStyle;
      titleElement.style.color = t.color;
      titleElement.style.textTransform = t.textTransform;
      titleElement.style.letterSpacing = t.letterSpacing;
    } catch (e) { /* ignore malformed */ }
  }

  // Binary-search the largest font whose wrapped text fits the captured box in BOTH
  // dimensions. Checking width too stops an unbreakable line from passing the height
  // test (single line, short scrollHeight) while overflowing horizontally.
  let lo = 9;
  let hi = Math.min(MAX_FONT, Math.max(9, Math.round(targetHeight)));
  let best = lo;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    titleElement.style.fontSize = mid + 'px';
    if (titleElement.scrollHeight <= targetHeight * 1.08 &&
        titleElement.scrollWidth <= targetWidth + 1) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  titleElement.style.fontSize = best + 'px';
}

function restoreOriginalTitleStyles(container, titleElement) {
  // Restore the saved inner markup so the site's own structure returns exactly: the
  // multi-line auto-fit lines on 'fill' sites, the bold title prefix on dr.dk. It is our
  // own capture of this same element, so writing it back is safe. Plain text is only
  // the fallback for state saved before the markup was captured.
  if (container.dataset.originalTitleHTML !== undefined) {
    titleElement.innerHTML = container.dataset.originalTitleHTML;
  } else {
    titleElement.innerText = container.dataset.originalTitle;
  }
  // Restore the element's inline style attribute verbatim, so all properties
  // the fitter touched (incl. width/height) revert to stylesheet values
  const saved = container.dataset.originalStyleAttr;
  if (saved !== undefined) {
    if (saved) {
      titleElement.setAttribute('style', saved);
    } else {
      titleElement.removeAttribute('style');
    }
  }
}

function addToggleButton(container, titleElement) {
  // :scope > so a nested teaser's button (bt.dk nests) isn't mistaken for this one's.
  if (container.querySelector(':scope > .unbait-toggle')) return;

  const btn = createToggleButton();
  Object.assign(btn.style, {
    position: 'absolute',
    top: '5px',
    right: '5px'
  });

  // Make container relative so absolute positioning works
  if (getComputedStyle(container).position === 'static') {
    container.style.position = 'relative';
  }

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();

    const isShowingAi = container.dataset.showingAi === 'true';
    if (isShowingAi) {
      restoreOriginalTitleStyles(container, titleElement);
      container.dataset.showingAi = 'false';
      setButtonState(btn, false);
    } else {
      showAiTitle(container, titleElement);
      container.dataset.showingAi = 'true';
      setButtonState(btn, true);
    }
  });

  container.appendChild(btn);
}

// ---------------------------------------------------------------------------
// Inline "Kort nyt" short-news articles (no link, body rendered on the list page)
// ---------------------------------------------------------------------------

function processInlineArticles() {
  const cfg = config.inlineArticle;
  if (!cfg) return;

  document.querySelectorAll(cfg.containerSelector).forEach(article => {
    if (article.dataset.unbaitProcessed) return;

    const titleEl = article.querySelector(cfg.titleSelector);
    const body = article.querySelector(cfg.bodySelector);
    if (!titleEl || !body) return;

    // Below 100 chars the background would try to fetch the (non-existent) URL, so skip.
    if (readInlineText(cfg, article, body).length < 100) return;

    // Claim it, then dispatch now (on-screen / lazy-load off) or defer to the observer.
    article.dataset.unbaitProcessed = 'true';
    if (lazyIO && !isInViewport(article)) {
      observeLazy(article);
    } else {
      dispatchInlineArticle(article);
    }
  });
}

// The inline item's body text: prefer the real paragraphs (skips the "Læs op" / glossary
// button noise), fall back to the whole body only if the paragraph markup ever changes.
// Trimmed and capped. Shared by the length gate (scan time) and the dispatch.
function readInlineText(cfg, article, body) {
  const paras = article.querySelectorAll(cfg.paragraphSelector);
  return (paras.length
    ? Array.from(paras).map(p => p.innerText.trim()).join('\n\n')
    : body.innerText).trim().substring(0, 6000);
}

// Send one claimed inline "Kort nyt" item for a headline (and, in rewrite mode, a
// condensed body) and swap it in. Re-reads title/body/text from the live DOM and captures
// the epoch at fire time, so an item deferred across a rewrite-mode toggle is sent in the
// CURRENT mode and stale responses are still dropped by isInlineResponseCurrent.
function dispatchInlineArticle(article) {
  if (!settings.enabled) return;
  const cfg = config.inlineArticle;
  if (!cfg) return;
  const titleEl = article.querySelector(cfg.titleSelector);
  const body = article.querySelector(cfg.bodySelector);
  if (!titleEl || !body) return;

  const text = readInlineText(cfg, article, body);
  if (text.length < 100) return;

  const originalTitle = titleEl.innerText.trim();
  // These items have no permalink, so cache by a stable synthetic key. Hash the
  // body too, so two items sharing a headline can't collide onto one rewrite.
  const key = `shortnews://${window.location.hostname}/${hashString(originalTitle + ' ' + text)}`;

  const epoch = articleEpoch;

  const rewrite = () => {
    chrome.runtime.sendMessage({ action: 'rewriteArticle', url: key, title: originalTitle, text }, (response) => {
      if (chrome.runtime.lastError || !isInlineResponseCurrent(epoch, article)) return;
      if (response && response.success) {
        applyInlineArticle(cfg, article, titleEl, body, originalTitle, response.title, response.paragraphs);
      } else {
        console.log('unb8: inline rewrite failed, falling back to headline only.', response?.error);
        requestInlineHeadline(cfg, article, titleEl, body, key, originalTitle, text, epoch);
      }
    });
  };

  // With "Condense articles" on, these inline items get the full treatment (headline +
  // condensed body); otherwise just the de-clickbaited headline. With hide topics on too,
  // the hide decision comes first: a hidden item needs no rewrite.
  if (settings.rewriteArticles && text.length >= 200) {
    if (settings.hideTopics && !shownKeys.has(key)) {
      chrome.runtime.sendMessage({ action: 'decideHide', url: key, text, headline: originalTitle }, (response) => {
        if (chrome.runtime.lastError || !isInlineResponseCurrent(epoch, article)) return;
        if (response && response.hide === true && settings.hideTopics) muteItem(article, originalTitle, true, key);
        else rewrite();
      });
    } else {
      rewrite();
    }
  } else {
    requestInlineHeadline(cfg, article, titleEl, body, key, originalTitle, text, epoch);
  }
}

function requestInlineHeadline(cfg, article, titleEl, body, key, originalTitle, text, epoch) {
  const classify = settings.hideTopics && !shownKeys.has(key);
  chrome.runtime.sendMessage({ action: 'generateTitle', url: key, text, headline: originalTitle, classify }, (response) => {
    if (chrome.runtime.lastError || !isInlineResponseCurrent(epoch, article)) return;
    if (response && response.success && response.hide === true) {
      if (settings.hideTopics) muteItem(article, originalTitle, true, key);
    } else if (response && response.success && response.title) {
      applyInlineArticle(cfg, article, titleEl, body, originalTitle, response.title, null);
    } else {
      console.log('unb8: Failed to rewrite inline short-news headline.', response?.error);
    }
  });
}

// A slow response must be dropped if the extension was disabled, the rewrite mode
// changed, or the item scrolled out of the (virtualized) DOM meanwhile.
function isInlineResponseCurrent(epoch, article) {
  return settings.enabled &&
    epoch === articleEpoch &&
    article.isConnected &&
    article.dataset.unbaitProcessed === 'true';
}

// Applies a new headline and (when paragraphs are given) a rewritten body to one
// inline short-news item, tracking state so it can be toggled and reverted.
function applyInlineArticle(cfg, article, titleEl, body, originalTitle, newTitle, paragraphs) {
  const state = {
    cfg, article, titleEl, body,
    originalTitle,
    // The markup, not just the text: DR titles often start with a bold prefix
    // (<strong class="dre-title-text__prefix">) that a text-only restore would flatten.
    originalTitleHTML: titleEl.innerHTML,
    newTitle,
    paragraphs: paragraphs || null,
    originalBodyHTML: paragraphs ? body.innerHTML : null,
    showingAi: true
  };
  inlineState.set(article, state);
  article.dataset.unbaitInline = 'true'; // marker so revertAllTeasers leaves us alone

  titleEl.innerText = newTitle;
  if (paragraphs) {
    replaceArticleBody(cfg, body, paragraphs);
  }
  addInlineToggleButton(cfg, article, state);
}

function addInlineToggleButton(cfg, article, state) {
  const heading = article.querySelector(cfg.headingSelector) || state.titleEl.parentElement;
  if (heading.querySelector('.unbait-toggle')) return;

  const btn = createToggleButton();
  Object.assign(btn.style, { verticalAlign: 'middle', marginLeft: '10px' });

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (state.showingAi) {
      state.titleEl.innerHTML = state.originalTitleHTML;
      if (state.originalBodyHTML !== null) state.body.innerHTML = state.originalBodyHTML;
      state.showingAi = false;
      setButtonState(btn, false);
    } else {
      state.titleEl.innerText = state.newTitle;
      if (state.originalBodyHTML !== null) replaceArticleBody(cfg, state.body, state.paragraphs);
      state.showingAi = true;
      setButtonState(btn, true);
    }
  });

  heading.appendChild(btn);
}

function revertInlineArticles() {
  const cfg = config.inlineArticle;
  inlineState.forEach((state) => {
    state.titleEl.innerHTML = state.originalTitleHTML;
    if (state.originalBodyHTML !== null) state.body.innerHTML = state.originalBodyHTML;
    (state.article.querySelector(cfg.headingSelector) || state.article)
      .querySelector('.unbait-toggle')?.remove();
    delete state.article.dataset.unbaitInline;
  });
  inlineState.clear();
  // Clear the processed flag on every inline item (incl. in-flight, un-applied
  // ones not in the map) so a re-enable / mode change can re-scan them.
  if (cfg) {
    document.querySelectorAll(`${cfg.containerSelector}[data-unbait-processed]`)
      .forEach(a => { delete a.dataset.unbaitProcessed; unobserveLazy(a); });
  }
}

function createToggleButton() {
  const btn = document.createElement('button');
  btn.className = 'unbait-toggle';
  btn.innerHTML = '🎣'; // unb8 brand mark
  // Danish tooltip/name (these sites' audience reads Danish); aria-pressed carries
  // the AI-vs-original state for screen readers (opacity/grayscale alone is invisible).
  btn.title = 'Skift mellem AI-overskrift og original (unb8)';
  btn.setAttribute('aria-label', 'Skift mellem AI-overskrift og original');
  btn.setAttribute('aria-pressed', 'true'); // created only when the AI headline is shown
  Object.assign(btn.style, {
    zIndex: '100',
    background: 'white',
    border: '1px solid #ccc',
    borderRadius: '50%',
    width: '24px',
    height: '24px',
    cursor: 'pointer',
    fontSize: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
    padding: '0'
  });
  return btn;
}

function setButtonState(btn, showingAi) {
  btn.style.opacity = showingAi ? '1' : '0.5';
  btn.style.filter = showingAi ? 'none' : 'grayscale(100%)';
  btn.setAttribute('aria-pressed', String(showingAi));
}

// `root` scopes the revert to a subtree: an article body rebuilt from its innerHTML
// snapshot re-creates the "Læs også" teasers inside it with our flags and AI text but
// without the toggle's listeners — reverting them lets the next scan re-claim them.
function revertAllTeasers(root = document) {
  unmuteAll(root);
  root.querySelectorAll('[data-unbait-processed]').forEach(container => {
    // The article-page <h1> also carries unbaitProcessed but is owned by revertArticlePage.
    if (config.articlePage && container.matches(config.articlePage.headingSelector)) return;
    // Inline short-news items are owned by revertInlineArticles.
    if (config.inlineArticle && container.matches(config.inlineArticle.containerSelector)) return;

    // Applied items carry the title-selector marker — restore their headline/styles.
    if (container.dataset.unbaitTitleSelector) {
      // ownQuery, not querySelector: on bt.dk an outer teaser's plain query would hit
      // the NESTED teaser's title first and write the outer's saved markup into it,
      // leaving the outer headline stuck on the AI text. ownQuery re-derives exactly
      // the element resolveTeaser paired at apply time.
      const titleEl = ownQuery(container, container.dataset.unbaitTitleSelector);
      // The restore works from originalTitleHTML, not originalTitle, so gate on
      // finding the element (we know it was processed) rather than a non-empty title.
      if (titleEl) {
        restoreOriginalTitleStyles(container, titleEl);
      }
      container.querySelector(':scope > .unbait-toggle')?.remove();
      delete container.dataset.unbaitTitleSelector;
      delete container.dataset.unbaitFit;
      delete container.dataset.originalTitle;
      delete container.dataset.aiTitle;
      delete container.dataset.showingAi;
      delete container.dataset.originalStyleAttr;
      delete container.dataset.originalFontSize;
      delete container.dataset.originalWebkitLineClamp;
      delete container.dataset.originalBoxHeight;
      delete container.dataset.originalBoxWidth;
      delete container.dataset.originalTitleHTML;
      delete container.dataset.fillTypography;
    }
    // Clear the processed flag on both applied and still-in-flight items so a
    // re-enable can re-scan them.
    delete container.dataset.unbaitProcessed;
  });
}

// ---------------------------------------------------------------------------
// Article pages: de-clickbait the headline; optionally rewrite the whole body
// ---------------------------------------------------------------------------

function processArticlePage() {
  const ap = config.articlePage;
  if (!ap) return;

  const heading = document.querySelector(ap.headingSelector);
  const body = document.querySelector(ap.bodySelector);
  if (!heading || !body) return; // not an article page

  const url = window.location.origin + window.location.pathname;
  let staleReuse = false;
  if (heading.dataset.unbaitProcessed) {
    // The claim is keyed to the URL: bt.dk's Next.js client routing can REUSE the
    // same <h1> node for the next article, which would otherwise keep the old claim
    // (new article never processed) and leave a toggle wired to the old article's
    // state. Detect the mismatch, drop the stale claim/state and re-process.
    if (heading.dataset.unbaitUrl === url) return;
    heading.querySelector('.unbait-toggle')?.remove();
    articleState = null;
    articleEpoch++; // drop the old article's in-flight responses
    staleReuse = true;
  }
  heading.dataset.unbaitProcessed = 'true';
  heading.dataset.unbaitUrl = url;

  // After a reused-node navigation the <h1> may still show OUR previous text (our
  // innerText write replaced the framework's text node, so its update can be lost) —
  // prefer the fresh document.title as the original in that case. The same distrust
  // applies to the BODY: in rewrite mode we replaced its paragraph nodes, so the DOM
  // may still render the OLD article — sending it would cache A's text under B's URL
  // for 2 days. So on stale reuse send NO text (the background fetches B's HTML
  // itself) and skip the body rewrite for this navigation (headline-only).
  const docTitle = (document.title || '').split(' | ')[0].trim();
  const originalTitle = (staleReuse && docTitle) ? docTitle : heading.innerText.trim();
  // A live blog's DOM holds neither its posts (they load in a Norkon iframe) nor an edit
  // stamp that moves with them: send nothing and let the background read the blog's feed
  // (headline only). isLiveblogShell is in parser.js, shared with the fetch path.
  const isLiveblog = isLiveblogShell(document, body);
  const useDom = !staleReuse && !isLiveblog;
  const text = useDom ? extractArticleText(ap, body) : '';
  // The edit stamp of the version on screen (extractModifiedAt is in parser.js): the
  // background reuses a cached headline/rewrite only if it was made from this version,
  // since a developing story keeps its URL. Distrusted after a reused-node navigation,
  // like the body text.
  const modifiedAt = useDom ? extractModifiedAt(document) : null;
  const epoch = articleEpoch;

  if (settings.rewriteArticles && useDom && text.length >= 200) {
    chrome.runtime.sendMessage({ action: 'rewriteArticle', url, title: originalTitle, text, modifiedAt }, (response) => {
      if (chrome.runtime.lastError || !isArticleResponseCurrent(epoch, heading, url)) return;
      if (response && response.success) {
        applyArticleRewrite(ap, heading, body, originalTitle, response.title, response.paragraphs);
      } else {
        console.log('unb8: article rewrite failed, falling back to headline only.', response?.error);
        requestArticleHeadline(ap, heading, url, originalTitle, text, modifiedAt, epoch);
      }
    });
  } else {
    requestArticleHeadline(ap, heading, url, originalTitle, text, modifiedAt, epoch);
  }
}

// A slow LLM response must not be applied if the user changed settings or
// client-side-navigated to another article (Next.js SPA routing) meanwhile.
function isArticleResponseCurrent(epoch, heading, url) {
  return settings.enabled &&
    epoch === articleEpoch &&
    heading.isConnected &&
    (window.location.origin + window.location.pathname) === url;
}

function requestArticleHeadline(ap, heading, url, originalTitle, text, modifiedAt, epoch) {
  // Pass the already-rendered text along so the background skips re-fetching the page.
  chrome.runtime.sendMessage({ action: 'generateTitle', url, text, modifiedAt }, (response) => {
    if (chrome.runtime.lastError || !isArticleResponseCurrent(epoch, heading, url)) return;
    if (response && response.success && response.title) {
      applyArticleRewrite(ap, heading, null, originalTitle, response.title, null);
    } else {
      console.log('unb8: Failed to generate article headline.', response?.error);
    }
  });
}

function extractArticleText(ap, body) {
  const parts = [];
  const lead = ap.leadSelector && document.querySelector(ap.leadSelector);
  if (lead) parts.push(lead.innerText.trim());

  const paragraphs = body.querySelectorAll(ap.paragraphSelector);
  if (paragraphs.length > 0) {
    paragraphs.forEach(p => parts.push(p.innerText.trim()));
  } else {
    parts.push(body.innerText.trim()); // e.g. live blogs
  }
  // The background cuts this to the headline budget the user chose (and the rewrite's own).
  return parts.join('\n\n').substring(0, 20000);
}

// Applies a new headline and (when paragraphs are given) a rewritten body.
function applyArticleRewrite(ap, heading, body, originalTitle, newTitle, paragraphs) {
  // Keep the title's markup (DR's bold prefix) for an exact restore — but only from a
  // distinct text span still showing the original: after a reused-node SPA navigation
  // the heading may hold our previous AI text (originalTitle then comes from <title>).
  const textEl = ap.headingTextSelector && heading.querySelector(ap.headingTextSelector);
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const originalTitleHTML = (textEl && norm(textEl.textContent) === norm(originalTitle)) ? textEl.innerHTML : null;
  articleState = {
    heading,
    body,
    originalTitle,
    originalTitleHTML,
    newTitle,
    paragraphs,
    originalBodyHTML: (body && paragraphs) ? body.innerHTML : null,
    showingAi: true
  };

  setArticleHeadline(ap, heading, newTitle);
  if (body && paragraphs) {
    replaceArticleBody(ap, body, paragraphs);
  }
  addArticleToggleButton(ap, heading);
}

function setArticleHeadline(ap, heading, title) {
  const textEl = (ap.headingTextSelector && heading.querySelector(ap.headingTextSelector)) || heading;
  textEl.innerText = title;
  heading.setAttribute('aria-label', title);
}

// Put the site's own headline back: its saved markup when we have it, else the text.
function restoreArticleHeadline(ap, state) {
  const textEl = ap.headingTextSelector && state.heading.querySelector(ap.headingTextSelector);
  if (textEl && state.originalTitleHTML !== null) {
    textEl.innerHTML = state.originalTitleHTML;
    state.heading.setAttribute('aria-label', state.originalTitle);
  } else {
    setArticleHeadline(ap, state.heading, state.originalTitle);
  }
}

// Replace the article's paragraphs with the rewritten ones pairwise, in place,
// so media, fact boxes and subheadings between paragraphs stay where they are.
function replaceArticleBody(ap, body, paragraphs) {
  const existing = Array.from(body.querySelectorAll(ap.paragraphSelector));
  if (existing.length === 0) return;

  // DR wraps each paragraph as <div class="dre-speech"><p class="...">text</p></div>
  const blockOf = (p) => p.closest('.dre-speech') || p;
  const templateP = existing[0];
  const templateBlock = blockOf(templateP);
  const makeBlock = (text) => {
    const p = document.createElement('p');
    p.className = templateP.className;
    p.innerText = text;
    if (templateBlock === templateP) return p;
    const w = document.createElement('div');
    w.className = templateBlock.className;
    w.appendChild(p);
    return w;
  };

  const count = Math.min(existing.length, paragraphs.length);
  let lastBlock = null;
  for (let i = 0; i < count; i++) {
    const newBlock = makeBlock(paragraphs[i]);
    blockOf(existing[i]).replaceWith(newBlock);
    lastBlock = newBlock;
  }
  // More rewritten paragraphs than original ones: append the extras in sequence
  for (let i = count; i < paragraphs.length; i++) {
    const newBlock = makeBlock(paragraphs[i]);
    lastBlock.after(newBlock);
    lastBlock = newBlock;
  }
  // Fewer (the usual case for a condensed rewrite): drop the leftover originals
  for (let i = count; i < existing.length; i++) {
    blockOf(existing[i]).remove();
  }
}

function addArticleToggleButton(ap, heading) {
  let btn = heading.querySelector('.unbait-toggle');
  if (btn) return;

  btn = createToggleButton();
  Object.assign(btn.style, {
    verticalAlign: 'middle',
    marginLeft: '10px'
  });

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!articleState) return;

    if (articleState.showingAi) {
      restoreArticleHeadline(ap, articleState);
      if (articleState.originalBodyHTML !== null) {
        articleState.body.innerHTML = articleState.originalBodyHTML;
        revertAllTeasers(articleState.body);
      }
      articleState.showingAi = false;
      setButtonState(btn, false);
    } else {
      setArticleHeadline(ap, articleState.heading, articleState.newTitle);
      if (articleState.originalBodyHTML !== null) {
        replaceArticleBody(ap, articleState.body, articleState.paragraphs);
      }
      articleState.showingAi = true;
      setButtonState(btn, true);
    }
    // Re-append: setting the heading text may have wiped the button
    if (!heading.contains(btn)) heading.appendChild(btn);
  });

  heading.appendChild(btn);
}

function revertArticlePage() {
  const ap = config.articlePage;
  if (!ap) return;
  if (articleState) {
    restoreArticleHeadline(ap, articleState);
    if (articleState.originalBodyHTML !== null && articleState.body) {
      articleState.body.innerHTML = articleState.originalBodyHTML;
      revertAllTeasers(articleState.body);
    }
    articleState.heading.querySelector('.unbait-toggle')?.remove();
    delete articleState.heading.dataset.unbaitProcessed;
    delete articleState.heading.dataset.unbaitUrl;
    articleState = null;
  }
  // Also clear the guard when no response has been applied yet (request still
  // in flight) so the page can be re-processed in the new mode
  const heading = document.querySelector(ap.headingSelector);
  if (heading) {
    delete heading.dataset.unbaitProcessed;
    delete heading.dataset.unbaitUrl;
  }
}
