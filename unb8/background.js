// unb8 service worker: caching, article fetching, OpenRouter calls with free-model fallback.

// The model used when the user hasn't picked one (new installs). Paid: without credits
// its 402 falls straight through to the free chain below. Keep in step with models.js.
const DEFAULT_MODEL = 'google/gemini-3.5-flash-lite';

// Curated free models, in preferred order: the popup's two free picks first, then the
// Gemma/Nemotron models hand-picked for Danish (all verified against /api/v1/models
// December 2026). The head of the fallback chain behind every model, and the whole
// chain when discovery (getFreeModelChain) is unavailable. Keep in step with models.js.
const FREE_MODEL_CHAIN = [
  'meta/muse-ember-1.1:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free'
];

// OpenRouter's free-tier limits count per ACCOUNT, not per model: once the daily or
// per-minute quota is used up (or the balance is negative), every ':free' model answers
// the same way. The block is stored (the Chrome service worker loses module state) so
// requests stop walking the whole chain — and stop fetching articles — until it lifts.
const FREE_BLOCK_KEY = 'unbait_free_block_v1';
const FREE_BLOCK_NEGATIVE_BALANCE_MS = 30 * 60 * 1000;

// OpenRouter rotates its free models, so once a day we fetch the live catalogue and
// rebuild the auto chain (see getFreeModelChain) so it never goes stale.
const FREE_MODELS_CACHE_KEY = 'unbait_free_models_v1';
const FREE_MODELS_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

// v3/v2 entries carry the article `version` they were generated from (see articleVersion);
// bumping the prefixes lets pruneCache drop the unversioned older entries at startup.
const CACHE_PREFIX_TITLE = 'unbait_cache_v3_';
const CACHE_PREFIX_REWRITE = 'unbait_rewrite_v2_';
// Hide-topics decisions, kept apart from headlines: a hidden story never gets a headline.
const CACHE_PREFIX_HIDE = 'unbait_hide_v1_';

// How much article text a headline is written from (`articleChars` setting): the popup
// offers 2000 / 5000 (default) / 0 = the whole article, which is still capped so one
// endless page can't cost a fortune. A condensed article is always read in full (up to
// the same cap): cutting it would silently drop the article's ending from the rewrite.
const DEFAULT_ARTICLE_CHARS = 5000;
const FULL_ARTICLE_MAX_CHARS = 20000;
// The hide decision reads only the start of an article: the lead says what it is about.
const DECISION_LEAD_CHARS = 600;
// Hide topics' default decision model (keep in step with models.js). Decision models
// are a separate kind on OpenRouter: they answer typed questions on POST
// /api/alpha/decisions (not chat completions) with a probability, cost a fraction of a
// chat call and need no output tokens. Verified December 2026: CORS-open
// (Access-Control-Allow-Origin: *), listed by /api/v1/models?output_modalities=decisions.
const DEFAULT_DECISION_MODEL = 'perplexity/pplx-decider-v1.2';
const DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
// Hide only when the decision model is fairly sure: a borderline story stays visible.
const HIDE_THRESHOLD = 0.6;
const CACHE_TTL_MS = 2 * 24 * 60 * 60 * 1000; // 2 days

// A cached headline is only as good as the article it was generated from, and breaking
// stories keep their URL while the text underneath them changes for hours. So a teaser's
// cache hit is re-checked against the live article (one fetch, no model call) once it is
// older than an interval that scales with how recently the article was last edited: a
// story edited 20 minutes ago is re-checked every 5 minutes, a day-old one every 2 hours.
const REVALIDATE_MIN_MS = 5 * 60 * 1000;
const REVALIDATE_MAX_MS = 2 * 60 * 60 * 1000;
const RECHECK_RETRY_MS = 5 * 60 * 1000; // after a failed re-check
const MAX_SEEN_HEADLINES = 8;

// dr.dk live blogs are served by Norkon Livecenter. Its JSON API is CORS-open
// (Access-Control-Allow-Origin: *, verified October 2026), so — like the story platform
// in fetchStoryDocument — no host permission is needed.
const NORKON_BASE = 'https://livecenter.norkon.net/';
const LIVEBLOG_MAX_CHARS = 4000;

// Lifetime token counter (experimental universal mode + all other model calls).
// Deliberately NOT prefixed unbait_cache_ / unbait_rewrite_, so pruneCache and the
// popup's Clear-Cache never touch it — it counts up forever.
const USAGE_KEY = 'unbait_usage_v1';

// Per-minute request cap for experimental universal mode (in-memory: resets if the
// service worker sleeps — acceptable for an experiment). The free-model fallback
// chain can make several HTTP attempts per logical request, so this is kept below
// OpenRouter's free-tier limit with headroom for that multiplier.
const UNIVERSAL_MAX_REQ_PER_MIN = 15;
let rlWindowStart = 0;
let rlCount = 0;
function allowUniversalRequest() {
  const now = Date.now();
  if (now - rlWindowStart >= 60000) { rlWindowStart = now; rlCount = 0; }
  if (rlCount >= UNIVERSAL_MAX_REQ_PER_MIN) return false;
  rlCount++;
  return true;
}

// Setup offscreen document for HTML parsing. The creation promise is cached so
// concurrent callers don't race createDocument ("Only a single offscreen document
// may be created") — awaiting it also guarantees the document's message listener
// is registered before anyone sends parse-html.
let creatingOffscreen = null;
async function setupOffscreenDocument(path) {
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  if (await chrome.offscreen.hasDocument()) {
    return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: path,
      reasons: [chrome.offscreen.Reason.DOM_PARSER],
      justification: 'Parse article HTML to extract text for AI processing',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

// Open onboarding page on installation
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: 'onboarding.html' });
  }
  pruneCache();
  // Stamp the token counter's "since" on first install so the popup can show it.
  chrome.storage.local.get(USAGE_KEY, (r) => {
    if (!r[USAGE_KEY]) {
      chrome.storage.local.set({
        [USAGE_KEY]: { total: 0, prompt: 0, completion: 0, calls: 0, freeTotal: 0, paidTotal: 0, paidPrompt: 0, paidCompletion: 0, since: Date.now() }
      });
    }
  });
  // v1.2.7–1.2.8 cached a per-model price map for a paid-cost ESTIMATE the popup no
  // longer shows (dropped in 1.2.9 — see addUsage). Remove the stale key.
  chrome.storage.local.remove(['unbait_model_pricing_v1', 'unbait_model_catalogue_v1']);
  // One-time migration: v1.2.7–1.2.10 offered the "newest Gemini Flash" alias as
  // 'google/gemini-flash-latest' and migrated stored selections to it, but OpenRouter
  // only knows the '~'-prefixed router alias (the bare id is absent from /api/v1/models
  // and its /endpoints lookup 404s, checked October 2026) — so every request silently
  // fell back to the free chain. Move such selections back to the real id.
  // 1.2.12: Gemini 3.1 Flash Lite gives way to 3.5 Flash Lite, and the picker dropped
  // "Auto". Existing users who were on the free chain (Auto, a retired GPT-OSS ':free'
  // pick, or no stored choice, which used to mean Auto) stay free: they move to the head
  // of that chain, which tries the same models in the same order. Only new installs get
  // the paid DEFAULT_MODEL — never switch someone onto a model that spends their credits.
  // A new install stores its default, so "no stored choice" only ever means a pre-1.2.12 user.
  chrome.storage.local.get('selectedModel', (r) => {
    const m = r.selectedModel;
    const fromBefore1212 = details.reason === 'update' && versionLessThan(details.previousVersion, '1.2.12');
    if (details.reason === 'install' && !m) {
      chrome.storage.local.set({ selectedModel: DEFAULT_MODEL });
    } else if (m === 'google/gemini-flash-latest') {
      chrome.storage.local.set({ selectedModel: '~google/gemini-flash-latest' });
    } else if (m === 'google/gemini-3.1-flash-lite') {
      chrome.storage.local.set({ selectedModel: 'google/gemini-3.5-flash-lite' });
    } else if (m === 'auto' || m === 'openai/gpt-oss-120b:free' || m === 'openai/gpt-oss-20b:free' || (!m && fromBefore1212)) {
      chrome.storage.local.set({ selectedModel: FREE_MODEL_CHAIN[0] });
    }
  });
});

// '1.2.9' < '1.2.12' (numeric per part). An unknown version counts as older.
function versionLessThan(a, b) {
  if (!a) return true;
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

// --- Missing-key toolbar badge -----------------------------------------------
// Without a key the extension fails silently (every request errors, content.js only
// console.logs), so surface the one mandatory setup step on the toolbar icon itself.
// Top-level call runs on every worker/event-page start-up; the storage listener keeps
// it live while the popup edits the key (saved per keystroke).
function updateKeyBadge() {
  chrome.storage.local.get('openRouterApiKey', (r) => {
    const hasKey = !!(r.openRouterApiKey && String(r.openRouterApiKey).trim());
    chrome.action.setBadgeText({ text: hasKey ? '' : '!' });
    chrome.action.setTitle({ title: hasKey ? 'unb8 Settings' : 'unb8 — add your OpenRouter API key to activate' });
    if (!hasKey) chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  });
}
updateKeyBadge();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.openRouterApiKey) {
    updateKeyBadge();
    // A free-tier block belongs to the account behind the old key.
    chrome.storage.local.remove(FREE_BLOCK_KEY);
  }
  // Requests sent after a topic edit must not join ones judged against the old topics.
  if (area === 'local' && (changes.hideTopics || changes.hideTopicsEnabled)) hideGen++;
});

// --- Lifetime token counter -------------------------------------------------
// Accumulate OpenRouter usage across every model call. Concurrent completions all
// read-modify-write the same storage key, so serialize through a promise chain
// (mirrors the creatingOffscreen pattern) — otherwise interleaved async writes lose
// updates. Every field is null-guarded so a missing usage can't NaN-poison the total.
let usageWriteChain = Promise.resolve();
function recordUsage(usage, isFree) {
  if (!usage) return usageWriteChain;
  usageWriteChain = usageWriteChain
    .then(() => addUsage(usage, isFree))
    .catch((e) => { console.warn('unb8: usage record failed', e); });
  return usageWriteChain;
}
// `isFree` splits the token total into free- vs paid-model buckets so the popup can show
// them separately; the paid bucket is further split into prompt vs completion tokens
// (priced differently) so the user can multiply by the model's OpenRouter price
// themselves. No cost is computed here any more: v1.2.5–1.2.8 tried — first OpenRouter's
// inline usage.cost (0 on BYOK/free routes), then tokens × a cached catalogue price with
// a one-time backfill that only ran on the NEXT paid call — and both left real paid
// usage reading "$0.0000". Token counts are the one thing every 200 reports reliably.
async function addUsage(usage, isFree) {
  const cur = (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] || {};
  const promptTok = usage.prompt_tokens || 0;
  const completionTok = usage.completion_tokens || 0;
  const totalTok = usage.total_tokens || (promptTok + completionTok);
  // One-time migration: pre-split installs only had a combined `total`. Attribute it to
  // the free bucket (historically almost all usage was the free chain) so the popup's
  // free counter stays continuous instead of resetting to 0 on the first post-update call.
  let curFree = cur.freeTotal, curPaid = cur.paidTotal;
  if (curFree == null && curPaid == null) { curFree = cur.total || 0; curPaid = 0; }
  else { curFree = curFree || 0; curPaid = curPaid || 0; }

  // The object is rewritten whole, so the old `cost` / `costBackfilled` fields fall away
  // on the first call after the update.
  await chrome.storage.local.set({
    [USAGE_KEY]: {
      total: (cur.total || 0) + totalTok,
      prompt: (cur.prompt || 0) + promptTok,
      completion: (cur.completion || 0) + completionTok,
      calls: (cur.calls || 0) + 1,
      freeTotal: curFree + (isFree ? totalTok : 0),
      paidTotal: curPaid + (isFree ? 0 : totalTok),
      // Prompt/completion split of the paid bucket, tracked since 1.2.9. Paid usage from
      // before that only exists in paidTotal, so these two can sum to less than it.
      paidPrompt: (cur.paidPrompt || 0) + (isFree ? 0 : promptTok),
      paidCompletion: (cur.paidCompletion || 0) + (isFree ? 0 : completionTok),
      since: cur.since || Date.now()
    }
  });
}

chrome.runtime.onStartup.addListener(pruneCache);

// Drop cache entries older than the TTL, plus entries from the old (pre-v2) format.
async function pruneCache() {
  try {
    const all = await chrome.storage.local.get(null);
    const now = Date.now();
    const toRemove = [];
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith('unbait_cache_') || key.startsWith('unbait_rewrite_') || key.startsWith('unbait_hide_')) {
        const isCurrent = key.startsWith(CACHE_PREFIX_TITLE) || key.startsWith(CACHE_PREFIX_REWRITE) || key.startsWith(CACHE_PREFIX_HIDE);
        if (!isCurrent || !value || typeof value !== 'object' || !value.ts || (now - value.ts) > CACHE_TTL_MS) {
          toRemove.push(key);
        }
      }
    }
    if (toRemove.length) {
      await chrome.storage.local.remove(toRemove);
      console.log(`unb8: pruned ${toRemove.length} cache entries`);
    }
  } catch (e) {
    console.warn('unb8: cache prune failed', e);
  }
}

// Read a cache entry, enforcing the TTL (pruneCache only runs at browser startup,
// so long-lived sessions must expire entries on read too).
async function getCached(cacheKey) {
  const cached = await chrome.storage.local.get(cacheKey);
  const entry = cached[cacheKey];
  if (!entry || !entry.title) return null;
  if (!entry.ts || (Date.now() - entry.ts) > CACHE_TTL_MS) {
    chrome.storage.local.remove(cacheKey).catch(() => {});
    return null;
  }
  return entry;
}

// Cache write that never fails the request (e.g. storage quota exceeded).
async function setCached(cacheKey, value) {
  try {
    await chrome.storage.local.set({ [cacheKey]: value });
  } catch (e) {
    console.warn('unb8: cache write failed', e);
  }
}

// Identifies the version of an article a cached result was generated from: its edit stamp
// when the page has one (all three supported sites do), otherwise a hash of the extracted
// text — only comparable within one extraction path, so stamps are preferred.
function articleVersion(modifiedAt, text) {
  if (modifiedAt) return 't' + modifiedAt;
  return text ? 'h' + hashString(text) : null;
}

// Can a teaser's cache hit be served without re-checking the article? Not once its
// revalidation interval has passed, and not under a teaser headline the entry hasn't
// been seen with: editors retitle a developing story's teaser as it moves, so a new
// title is the earliest sign of an update. (One article can carry several teaser titles;
// a re-check that finds it unchanged adds the title, see markRevalidated.)
function isFreshEnough(entry, headline) {
  const now = Date.now();
  // A re-check just failed (network, Norkon down): don't retry on every view.
  if (entry.checkFailedAt && now - entry.checkFailedAt < RECHECK_RETRY_MS) return true;
  if (headline && !(entry.headlines || []).includes(headline)) return false;
  return now - (entry.checkedAt || 0) < revalidateAfterMs(entry);
}

// Recently edited stories are the ones still developing: re-check them often, and
// back off as the article settles (a sixth of the time since its last edit). A page
// without an edit stamp is paced by the entry's own age instead.
function revalidateAfterMs(entry) {
  const since = Date.now() - (entry.modifiedAt || entry.ts || 0);
  return Math.min(REVALIDATE_MAX_MS, Math.max(REVALIDATE_MIN_MS, since / 6));
}

// The re-check found the article unchanged: restart the entry's revalidation clock and
// remember the teaser headline it was requested under.
async function markRevalidated(cacheKey, entry, headline) {
  let headlines = entry.headlines || [];
  if (headline && !headlines.includes(headline)) {
    headlines = [...headlines, headline].slice(-MAX_SEEN_HEADLINES);
  }
  await setCached(cacheKey, { ...entry, checkedAt: Date.now(), checkFailedAt: 0, headlines });
}

// A re-check found a new article version but no new headline could be made (model outage,
// the free tier just got blocked, an empty answer): keep showing the last good headline and
// retry after RECHECK_RETRY_MS instead of on every view. checkedAt and the headline list
// stay as they were, so the re-check runs again once the back-off ends.
async function keepCachedAfterFailure(cacheKey, cachedTitle, error) {
  if (!cachedTitle) return { success: false, error };
  await setCached(cacheKey, { ...cachedTitle, checkFailedAt: Date.now() });
  return { success: true, title: cachedTitle.title, cached: true };
}

// When the free tier is blocked AND only free models would be tried (Auto or a ':free'
// pick), the time the block lifts; otherwise null — a selected paid model still answers.
async function freeTierBlockedUntil() {
  const r = await chrome.storage.local.get([FREE_BLOCK_KEY, 'selectedModel']);
  const until = (r[FREE_BLOCK_KEY] && r[FREE_BLOCK_KEY].until) || 0;
  if (until <= Date.now()) return null;
  const selected = r.selectedModel || DEFAULT_MODEL;
  return (selected === 'auto' || selected.endsWith(':free')) ? until : null;
}

function freeTierBlockedMessage(until) {
  return `OpenRouter free-model limit reached — paused until ${new Date(until).toLocaleTimeString()}`;
}

// Does this failed free-model response mean the ACCOUNT's free tier is blocked (so
// every other ':free' model would fail the same way)? Returns when to try again, or
// null for a per-model failure worth falling back on (e.g. a provider's upstream 429).
// Read from the JSON body: OpenRouter's CORS hides the X-RateLimit-* response headers.
function freeTierBlockFrom(status, body) {
  let message = '';
  let reset = 0;
  try {
    const err = JSON.parse(body).error || {};
    message = String(err.message || '');
    reset = Number(err.metadata && err.metadata.headers && err.metadata.headers['X-RateLimit-Reset']) || 0;
  } catch { /* not JSON */ }
  const now = Date.now();
  if (status === 429 && /free-models-per-min/i.test(message)) {
    return (reset > now && reset - now < 5 * 60 * 1000) ? reset : now + 60 * 1000;
  }
  if (status === 429 && /free-models-per-day/i.test(message)) {
    if (reset > now) return reset;
    const midnight = new Date(now);
    midnight.setUTCHours(24, 0, 0, 0); // the daily quota resets at 00:00 UTC
    return midnight.getTime();
  }
  // 402 on a free model = negative balance; lifts when the user tops up, so re-try soon.
  if (status === 402) return now + FREE_BLOCK_NEGATIVE_BALANCE_MS;
  return null;
}

// Stable 36-radix string hash (same function as in content.js and universal.js).
function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

// De-duplicate concurrent requests for the same URL (the same article often
// appears in several teasers on one page).
const pendingTitleRequests = new Map();
const pendingRewriteRequests = new Map();
let hideGen = 0; // bumped on every hide-topics change (see storage.onChanged)

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.target === 'offscreen') return; // offscreen.js handles these

  // Popup's Test Connection: run a tiny prompt through the SAME chain real requests
  // use (selected model first, live free chain, reasoning-off retry), so the result
  // reflects what headline generation will actually do — a hardcoded test model would
  // report failure whenever that one model is rotated out or rate-limited even though
  // the extension still works. Usage is recorded by tryModel as usual.
  if (request.action === 'testConnection') {
    handleTestConnection().then(sendResponse);
    return true;
  }

  // Popup + onboarding: is this key accepted, and has the account ever bought credits?
  if (request.action === 'checkKey') {
    checkApiKey(request.key).then(sendResponse);
    return true;
  }

  // Inline "Kort nyt" in condense mode: hidden or not, before the rewrite is asked for.
  if (request.action === 'decideHide') {
    (async () => {
      const { extensionEnabled } = await chrome.storage.local.get('extensionEnabled');
      const topics = extensionEnabled === false ? null : await getHideTopics();
      if (!topics) return { hide: false };
      return decideHide(request.url, request.text, request.headline, topics).then(d => ({ hide: d.hide }));
    })().catch(() => ({ hide: false })).then(sendResponse);
    return true;
  }

  // Popup: name + price of a model id (curated or pasted), from the cached catalogue.
  if (request.action === 'modelInfo') {
    getModelInfo(request.model).then(sendResponse);
    return true;
  }

  if (request.action === 'generateTitle') {
    // `classify`: the requester (a teaser or inline item) can hide the story, so a
    // hide-topics decision is wanted even on a cache hit. Article pages never hide.
    // Only requests that agree on it are joined: a classify request can end without a
    // headline (hidden), which the open article page, or a story the user chose to see,
    // still needs; and a request without it never decides, which a teaser does need.
    // hideGen: nor do classify requests from before and after a topic edit.
    const classify = request.classify === true;
    const pendingKey = (classify ? `classify${hideGen} ` : '') + request.url;
    let pending = pendingTitleRequests.get(pendingKey);
    if (!pending) {
      pending = handleGenerateTitle(request.url, request.text, request.source, request.headline, request.modifiedAt, classify)
        .finally(() => pendingTitleRequests.delete(pendingKey));
      pendingTitleRequests.set(pendingKey, pending);
    }
    pending.then(sendResponse);
    return true; // Keep message channel open for async response
  }

  if (request.action === 'rewriteArticle') {
    let pending = pendingRewriteRequests.get(request.url);
    if (!pending) {
      pending = handleRewriteArticle(request.url, request.title, request.text, request.modifiedAt)
        .finally(() => pendingRewriteRequests.delete(request.url));
      pendingRewriteRequests.set(request.url, pending);
    }
    pending.then(sendResponse);
    return true;
  }
});

// Test the user's setup end-to-end. A cheap GET /key first (free, immune to model
// rate limits) so a bad key is reported crisply; then a minimal completion through
// callOpenRouterWithFallback so the verdict matches real headline generation.
async function handleTestConnection() {
  const { openRouterApiKey } = await chrome.storage.local.get('openRouterApiKey');
  if (!openRouterApiKey) {
    return { success: false, error: 'No API key configured' };
  }
  // keyValid is only claimed when the probe actually CONFIRMED the key (2xx) — a
  // timed-out/5xx probe must not later mislabel a fatal 401 as "key is valid".
  let keyConfirmed = false;
  try {
    const keyRes = await fetchWithTimeout('https://openrouter.ai/api/v1/key', 15000, {
      headers: { 'Authorization': `Bearer ${openRouterApiKey}` }
    });
    if (keyRes.status === 401 || keyRes.status === 403) {
      return { success: false, error: 'Invalid API key' };
    }
    keyConfirmed = keyRes.ok;
  } catch (e) { /* network hiccup — let the completion test below surface it */ }
  // A test must see the account as it is now (e.g. just topped up), so it ignores a
  // stored free-tier block; a free model answering lifts the block.
  const result = await callOpenRouterWithFallback('Reply with the single word: OK', { maxTokensFree: 500, maxTokensPaid: 50, ignoreFreeBlock: true });
  if (result.success) {
    // `selected` lets the popup flag a chosen model that didn't answer (fallback hid it).
    const { selectedModel } = await chrome.storage.local.get('selectedModel');
    return { success: true, model: result.model, selected: selectedModel || DEFAULT_MODEL };
  }
  const authFailed = /HTTP 401/.test(result.error || '');
  if (authFailed) {
    return { success: false, error: 'Invalid API key' };
  }
  return { success: false, keyValid: keyConfirmed, error: result.error };
}

// --- Hide topics ---------------------------------------------------------------
// The user's "hide stories about…" subjects, or null when the feature is off/empty.
// Each story is judged by the decision model (`decisionModel` setting, 'same' = the AI
// model) BEFORE any headline is written, from a few hundred characters: the site's
// headline, the link and the article's lead (or the cached AI headline). A hidden story
// never gets a headline, so its big headline prompt is never sent. Decisions are cached
// per URL and subject list for the cache TTL; failures fail open (the story stays).
async function getHideTopics() {
  const r = await chrome.storage.local.get(['hideTopicsEnabled', 'hideTopics']);
  if (r.hideTopicsEnabled !== true || !Array.isArray(r.hideTopics)) return null;
  const topics = r.hideTopics.map(t => String(t).replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, 15);
  return topics.length ? topics : null;
}

// Identifies a subject list, so a cached decision is reused only for the same list.
function topicsKey(topics) {
  return hashString(topics.map(t => t.toLowerCase()).sort().join('\n'));
}

function topicsList(topics) {
  return topics.map(t => `"${t.replace(/"/g, "'")}"`).join(', ');
}

// Should this story be hidden? Returns { hide, article } — `article` is the page fetched
// to read its lead, handed on so the headline (if the story stays) needs no second fetch.
async function decideHide(url, providedText, headline, topics) {
  const key = topicsKey(topics);
  const decisionKey = CACHE_PREFIX_HIDE + url;
  const stored = (await chrome.storage.local.get(decisionKey))[decisionKey];
  if (stored && stored.key === key && Date.now() - (stored.ts || 0) < CACHE_TTL_MS) return { hide: stored.value };

  // Evidence, cheapest first: text the page sent (inline items), the cached factual
  // headline, else the article's lead (the fetch the headline needs anyway).
  const cachedTitle = await getCached(CACHE_PREFIX_TITLE + url);
  let lead = providedText || '';
  let article = null;
  if (!lead && !cachedTitle && /^https?:/i.test(url)) {
    article = await fetchArticle(url, { headline });
    if (!article.error) lead = article.text;
  }
  const evidence = { title: cachedTitle && cachedTitle.title, headline, url, lead: lead.slice(0, DECISION_LEAD_CHARS), topics };
  const { decisionModel } = await chrome.storage.local.get('decisionModel');
  const dm = decisionModel || DEFAULT_DECISION_MODEL;

  let value = null;
  let decidedBy = null;
  const dmIsDecision = dm !== 'same' && await isDecisionModel(dm);
  // A decision model answers on the Decisions API with P(yes)...
  if (dmIsDecision) {
    const r = await callDecisionModel(dm, buildTopicEvidence(evidence), topicQuestion(topics));
    if (r.success) {
      value = r.probability >= HIDE_THRESHOLD;
      decidedBy = `${dm}, p=${r.probability.toFixed(2)}`;
    } else {
      console.warn(`unb8: decision model ${dm} failed (${r.error}); asking the AI model instead`);
    }
  }
  // ...anything else (or a failed decision model) is asked yes/no by chat: a chat model
  // picked as decision model, else the AI model, then the free chain.
  if (value === null) {
    const chatModel = (dm !== 'same' && !dmIsDecision) ? dm : null;
    const result = await callOpenRouterWithFallback(buildTopicPrompt(evidence), { model: chatModel, maxTokensFree: 300, maxTokensPaid: 50 });
    if (!result.success) return { hide: false, article };
    const answer = result.content.trim().replace(/^[^a-zæøå]+/i, '').toLowerCase();
    value = /^(yes|ja)\b/.test(answer) ? true : /^(no|nej)\b/.test(answer) ? false : null;
    if (value === null) return { hide: false, article };
    decidedBy = result.model;
  }
  await setCached(decisionKey, { key, value, ts: Date.now() });
  console.log(`unb8: ${value ? 'hiding' : 'keeping'} ${url} (decided by ${decidedBy})`);
  return { hide: value, article };
}

// Is this id a decision model (Decisions API only)? From the compact catalogue; unknown
// ids count as chat models. Without a catalogue (offline, OpenRouter down) the popup's
// decision presets still count, so the default decider isn't sent to chat completions.
const KNOWN_DECISION_MODELS = [
  'perplexity/pplx-decider-v1.2', 'microsoft/microsoft-decision-1.1', 'google/gemini-decision-1',
  'typesafe/jev-1.14', 'perplexity/pplx-decider-v1.3:free'
];
async function isDecisionModel(model) {
  const info = await getModelInfo(model);
  if (info && info.error) return KNOWN_DECISION_MODELS.includes(model);
  return !!(info && info.found && info.kind === 'decision');
}

// One yes/no ("noul") question on the Decisions API. { success, probability } or
// { success: false, error }. Usage is counted like a chat call's.
async function callDecisionModel(model, state, instructions) {
  const stored = await chrome.storage.local.get(['openRouterApiKey', FREE_BLOCK_KEY]);
  const openRouterApiKey = stored.openRouterApiKey;
  if (!openRouterApiKey) return { success: false, error: 'No API Key configured' };
  const isFree = model.endsWith(':free');
  const blockedUntil = (stored[FREE_BLOCK_KEY] && stored[FREE_BLOCK_KEY].until) || 0;
  if (isFree && blockedUntil > Date.now()) return { success: false, error: freeTierBlockedMessage(blockedUntil) };
  try {
    const res = await fetchWithTimeout(DECISIONS_URL, 20000, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openRouterApiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/Farsinuce/unb8',
        'X-Title': 'unb8'
      },
      body: JSON.stringify({
        model,
        state,
        questions: {
          hide: {
            type: 'noul',
            instructions,
            criteria: {
              true: "The story's main subject is one of the listed subjects.",
              false: 'The story is mainly about something else, or mentions a listed subject only in passing.'
            }
          }
        }
      })
    });
    if (!res.ok) {
      // The account-wide free quota is shared with the chat models: remember it like they do.
      const until = isFree ? freeTierBlockFrom(res.status, res.body) : null;
      if (until) await chrome.storage.local.set({ [FREE_BLOCK_KEY]: { until } });
      return { success: false, error: `HTTP ${res.status} - ${res.body.substring(0, 200)}` };
    }
    const data = JSON.parse(res.body);
    if (data.usage) {
      recordUsage({ prompt_tokens: data.usage.input_tokens || 0, completion_tokens: data.usage.output_tokens || 0 }, isFree);
    }
    const answer = data.answers && data.answers.hide;
    if (!answer || answer.type !== 'noul' || typeof answer.noul !== 'number') {
      return { success: false, error: answer && answer.type === 'refusal' ? 'The model declined to answer' : 'No yes/no answer in the reply' };
    }
    return { success: true, probability: answer.noul };
  } catch (e) {
    return { success: false, error: e.name === 'AbortError' ? 'Timed out' : e.message };
  }
}

// `headline` is the headline as the page shows it (teasers and universal mode);
// `modifiedAt` is the edit stamp content.js read from an open article page.
// `classify`: the requester (a teaser or inline item) can hide the story. With hide topics
// on, the decision comes first and a hidden story is answered { success, hide: true }
// without a headline; otherwise the reply carries hide: false next to the headline.
async function handleGenerateTitle(url, providedText, source, headline, modifiedAt, classify) {
  const { extensionEnabled } = await chrome.storage.local.get('extensionEnabled');
  // Universal mode is a manual, explicit one-shot action, so it runs even when the
  // automatic tuned-site rewriting is toggled off.
  if (extensionEnabled === false && source !== 'universal') {
    return { success: false, error: 'Extension is disabled' };
  }
  const topics = (classify && source !== 'universal') ? await getHideTopics() : null;
  if (!topics) return generateTitle(url, providedText, source, headline, modifiedAt);
  let decision;
  try {
    decision = await decideHide(url, providedText, headline, topics);
  } catch (e) {
    console.warn('unb8: hide-topics decision failed', e);
    decision = { hide: false };
  }
  if (decision.hide) return { success: true, hide: true };
  const result = await generateTitle(url, providedText, source, headline, modifiedAt, decision.article);
  return result.success ? { ...result, hide: false } : result;
}

// `prefetched`: the article decideHide already fetched for this request, if any.
async function generateTitle(url, providedText, source, headline, modifiedAt, prefetched) {
  try {
    // 1. Check Cache. Synthetic keys (universal://, shortnews://) hash the text they were
    // made from, so their hits are always current. A real article URL is not: a developing
    // story keeps its URL while the text changes, so its hit must still match the article.
    // An article page compares the edit stamp it read from the open page; a teaser trusts
    // the entry until its revalidation interval runs out or the site retitles the teaser.
    const cacheKey = CACHE_PREFIX_TITLE + url;
    const cachedTitle = await getCached(cacheKey);
    const isArticleUrl = /^https?:/i.test(url);
    const pageVersion = modifiedAt ? articleVersion(modifiedAt, null) : null;
    if (cachedTitle) {
      const current = !isArticleUrl ||
        (pageVersion ? cachedTitle.version === pageVersion : isFreshEnough(cachedTitle, headline));
      if (current) {
        return { success: true, title: cachedTitle.title, cached: true };
      }
    }

    // 1a. While the free tier is blocked no new headline can be made, so don't fetch
    // anything: keep showing a cached headline that is due for a re-check, else fail fast.
    const blockedUntil = await freeTierBlockedUntil();
    if (blockedUntil) {
      if (cachedTitle) return { success: true, title: cachedTitle.title, cached: true };
      return { success: false, error: freeTierBlockedMessage(blockedUntil) };
    }

    // 1b. Universal (experimental): visible-text-only, NEVER fetch. A cache miss here
    // goes straight to the model from the page text the content side already read
    // (fetching the synthetic 'universal://' key would hit a bogus URL). Rate-limited
    // in-memory; a cache hit above is free and never throttled.
    if (source === 'universal') {
      if (!allowUniversalRequest()) {
        // Tell the page how long the closed rate window has left, so its retry can
        // be scheduled AFTER the window reopens instead of burning retries inside it.
        return { success: false, throttled: true, retryAfterMs: Math.max(1000, 60000 - (Date.now() - rlWindowStart)) };
      }
      const prompt = buildUniversalHeadlinePrompt(headline || '', providedText || '');
      const apiResult = await callOpenRouterWithFallback(prompt, { maxTokensFree: 1000, maxTokensPaid: 100 });
      if (apiResult.success) {
        const title = cleanHeadline(apiResult.content);
        if (!title) return { success: false, error: 'Model returned an empty headline' };
        await setCached(cacheKey, { title, ts: Date.now() });
        return { success: true, title, model: apiResult.model };
      }
      return { success: false, error: apiResult.error || 'AI generation failed' };
    }

    // 2. Get article text: the text the content script already rendered (article pages
    // and inline items), unless this is a time-based re-check of a cached headline,
    // which must look at the article as published. Otherwise fetch + parse it.
    let article;
    if (providedText && providedText.length >= 100 && (!cachedTitle || pageVersion)) {
      article = { text: providedText, modifiedAt: modifiedAt || null, version: pageVersion };
    } else if (!isArticleUrl) {
      return { success: false, error: `Not enough text to work with (${providedText ? providedText.length : 0} chars)` };
    } else {
      // A cached live blog's Norkon channel (and featured post) is known, so a re-check
      // goes straight to Norkon. A page decideHide just fetched is reused as is.
      article = (prefetched && !prefetched.error && !cachedTitle) ? prefetched : await fetchArticle(url, {
        headline,
        liveblog: cachedTitle && cachedTitle.liveblog,
        postId: cachedTitle && cachedTitle.postId
      });
      if (cachedTitle) {
        if (article.error) {
          // Can't check right now: keep serving the last good headline and retry in a
          // few minutes (not on every view of the teaser).
          await setCached(cacheKey, { ...cachedTitle, checkFailedAt: Date.now() });
          return { success: true, title: cachedTitle.title, cached: true };
        }
        if (cachedTitle.version && article.version === cachedTitle.version) {
          await markRevalidated(cacheKey, cachedTitle, headline);
          return { success: true, title: cachedTitle.title, cached: true };
        }
        console.log(`unb8: article changed since its headline was cached, regenerating ${url}`);
      }
      if (article.error) {
        return { success: false, error: article.error };
      }
    }

    // 3. Call OpenRouter API, with as much of the article as the user's setting allows
    const { articleChars } = await chrome.storage.local.get('articleChars');
    const prompt = buildHeadlinePrompt(trimArticleText(article.text, articleChars));
    const apiResult = await callOpenRouterWithFallback(prompt, { maxTokensFree: 1000, maxTokensPaid: 100 });

    // 4. Cache Result, with the article version it was made from
    if (apiResult.success) {
      const title = cleanHeadline(apiResult.content);
      if (!title) {
        return keepCachedAfterFailure(cacheKey, cachedTitle, 'Model returned an empty headline');
      }
      const now = Date.now();
      await setCached(cacheKey, {
        title,
        ts: now,
        checkedAt: now,
        version: article.version,
        modifiedAt: article.modifiedAt,
        liveblog: article.liveblog || null,
        postId: article.postId || null,
        // An article-page regeneration has no teaser headline; keep the ones teasers
        // were already seen with, or the next teaser view would force a re-check.
        headlines: headline ? [headline] : ((cachedTitle && cachedTitle.headlines) || [])
      });
      console.log(`unb8: headline via ${apiResult.model} for ${url}`);
      return { success: true, title, model: apiResult.model };
    }
    return keepCachedAfterFailure(cacheKey, cachedTitle, apiResult.error || 'AI generation failed');

  } catch (error) {
    console.error('Error processing URL:', url, error);
    return { success: false, error: error.message };
  }
}

async function handleRewriteArticle(url, originalTitle, articleText, modifiedAt) {
  try {
    const settings = await chrome.storage.local.get(['extensionEnabled', 'rewriteArticles']);
    if (settings.extensionEnabled === false) {
      return { success: false, error: 'Extension is disabled' };
    }
    if (settings.rewriteArticles !== true) {
      return { success: false, error: 'Article rewriting is disabled' };
    }
    if (!articleText || articleText.length < 200) {
      return { success: false, error: `Article text too short to rewrite (${articleText ? articleText.length : 0} chars)` };
    }

    // A rewrite is only reused for the same version of the article. Its text always comes
    // from the open page (one extraction path), so without an edit stamp the text hash
    // works as the version too.
    articleText = articleText.slice(0, FULL_ARTICLE_MAX_CHARS);
    const version = articleVersion(modifiedAt, articleText);
    const cacheKey = CACHE_PREFIX_REWRITE + url;
    const cachedRewrite = await getCached(cacheKey);
    if (cachedRewrite && cachedRewrite.version === version) {
      return { success: true, ...cachedRewrite, cached: true };
    }

    const prompt = buildRewritePrompt(originalTitle, articleText);
    // The answer grows with the article: ~1 output token per 6 input characters, so a long
    // read isn't cut off (and billed twice by the bigger-budget retry) at a fixed limit.
    const outBudget = Math.min(4000, Math.max(1500, Math.round(articleText.length / 6)));
    const apiResult = await callOpenRouterWithFallback(prompt, { maxTokensFree: Math.max(4000, outBudget), maxTokensPaid: outBudget });
    if (!apiResult.success) {
      return { success: false, error: apiResult.error || 'AI rewrite failed' };
    }

    const parsed = parseRewriteOutput(apiResult.content);
    if (!parsed) {
      return { success: false, error: 'Could not parse rewrite output' };
    }

    const result = { title: parsed.title, paragraphs: parsed.paragraphs, ts: Date.now(), version };
    await setCached(cacheKey, result);
    console.log(`unb8: rewrite via ${apiResult.model} for ${url}`);
    return { success: true, ...result, model: apiResult.model };

  } catch (error) {
    console.error('Error rewriting article:', url, error);
    return { success: false, error: error.message };
  }
}

function buildHeadlinePrompt(articleText) {
  return `You are a helpful assistant that rewrites clickbait headlines.
Read the following article text and generate a single, factual, non-clickbait headline in Danish.
The headline should be descriptive and summarize the main point of the article.
Do not use "Breaking", "Chok", "Afsløring" or similar sensationalist words.
Write in natural, correct Danish and always keep the Danish letters æ, ø and å — never transliterate them to a, o, ae, oe or aa (e.g. write "23-årig", never "23-arig").
Keep it under 100 characters if possible.
ONLY output the headline, nothing else.

Article Text:
${articleText}`;
}

// Cut article text to the user's `articleChars` budget (2000 / 5000 / 0 = whole article,
// capped at FULL_ARTICLE_MAX_CHARS), ending at a paragraph or sentence break near the
// limit rather than mid-word.
function trimArticleText(text, articleChars) {
  const n = Number(articleChars);
  const limit = n === 0 ? FULL_ARTICLE_MAX_CHARS : (n > 0 ? n : DEFAULT_ARTICLE_CHARS);
  text = String(text || '');
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const breakAt = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
  return breakAt > limit * 0.7 ? cut.slice(0, breakAt + 1).trim() : cut;
}

// The decision model's prompt: what the subjects are, and a few hundred characters of
// evidence — the factual AI headline when one is cached, the site's headline, the link
// (URL sections like /sporten/ are strong hints) and the article's lead.
const SUBJECTS_HINT = 'Read each subject broadly and in any language (e.g. "sport" covers football, cycling and athletes; "kendte" covers celebrities and royals), but only answer yes when it is the story\'s main subject, not a passing mention.';

function buildTopicEvidence({ title, headline, url, lead }) {
  const lines = [];
  if (title) lines.push(`Factual headline: ${title}`);
  if (headline && headline !== title) lines.push(`Headline on the site: ${headline}`);
  if (/^https?:/i.test(url)) lines.push(`Link: ${url.split(/[?#]/)[0]}`);
  if (lead) lines.push(`Start of the article: ${lead.replace(/\s+/g, ' ').trim()}`);
  return lines.join('\n');
}

// The decision model's question (its `state` is buildTopicEvidence).
function topicQuestion(topics) {
  return `Is this news story mainly about any of these subjects: ${topicsList(topics)}? ${SUBJECTS_HINT}`;
}

// The same question for a chat model, which also needs the evidence and the answer format.
function buildTopicPrompt(evidence) {
  return `Decide whether a news story is mainly about any of these subjects. ${SUBJECTS_HINT}
Subjects: ${topicsList(evidence.topics)}

${buildTopicEvidence(evidence)}

Answer with only "yes" or "no".`;
}

function buildRewritePrompt(originalTitle, articleText) {
  return `You rewrite Danish news articles to remove clickbait and filler.
Rewrite the article below in Danish following these rules:
- First line: a factual, non-sensationalist headline (under 100 characters). No "Breaking", "Chok", "Afsløring" or similar words.
- Then a blank line.
- Then a condensed version of the article: keep every key fact, number, name, date and quote, but remove repetition, teaser phrases and filler.
- Use short paragraphs separated by blank lines.
- Write in natural, correct Danish and always keep the Danish letters æ, ø and å — never transliterate them to a, o, ae, oe or aa (e.g. write "23-årig", never "23-arig").
- Do not add information that is not in the article.
- Plain text only: no markdown, no bullet points, no headings, no commentary.

Original headline: ${originalTitle}

Article text:
${articleText}`;
}

// Universal mode runs on any site in any language, so — unlike buildHeadlinePrompt
// (Danish-hardcoded) — this mirrors the source language and adds nothing not already
// on the page (it never fetches the article).
function buildUniversalHeadlinePrompt(headline, context) {
  return `You rewrite clickbait headlines into factual, non-sensational ones.
Rewrite the headline below in the SAME language as the original.
Remove clickbait, sensationalism, curiosity gaps and teaser phrasing; state the actual point plainly.
Use ONLY information contained in the headline and the provided context — invent nothing, add no facts.
If the headline is already factual and non-sensational, return it essentially unchanged.
Keep the original language's letters and diacritics exactly (do not transliterate).
Keep it concise, ideally under 100 characters.
ONLY output the rewritten headline, nothing else.

Headline:
${headline}

Context (may be empty):
${context}`;
}

// Quote marks that pair with each other: straight double, straight single, curly/low-9
// doubles (U+201C–U+201F), curly/low-9 singles (U+2018–U+201B), guillemets.
const QUOTE_FAMILIES = ['"', "'", '“”„‟', '‘’‚‛', '«»'];

function cleanHeadline(raw) {
  if (!raw) return '';
  // Models wrap output in markdown, quotes or labels despite instructions, and now and
  // then open with a preamble line ("Her er en faktuel overskrift:") — take the first
  // line that isn't one.
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  // Judge each line without its markdown, so '**Faktuel overskrift:**' counts as a label.
  const bare = l => l.replace(/^#{1,6}\s*/, '').replace(/^[*_`]+|[*_`]+$/g, '').trim();
  let title = lines.find(l => bare(l) && !bare(l).endsWith(':')) || lines[0] || '';
  title = title.replace(/^#{1,6}\s*/, '');                          // markdown heading
  title = title.replace(/^[*_`]+|[*_`]+$/g, '').trim();             // markdown emphasis
  title = title.replace(/^(overskrift|headline|line\s*1|linje\s*1)\s*[:.)\-]\s*/i, '');  // label prefix
  title = title.replace(/^[*_`]+|[*_`]+$/g, '').trim();             // emphasis inside label
  // Strip ONE pair of wrapping quotes (incl. curly, guillemet and Danish low-9 styles), and
  // only when it really wraps the whole line: no quote mark of the same kind inside.
  // 'Ekspert: "Det er en katastrofe"' and '"Nej": Kvinde siger "aldrig"' keep their
  // quotes — those belong to the headline; '„Ekspert: »Nej«“' loses only the outer pair.
  const wrapped = title.match(/^(["'«»‘-‟])([\s\S]*)["'«»‘-‟]$/);
  if (wrapped) {
    const family = QUOTE_FAMILIES.find(f => f.includes(wrapped[1]));
    if (![...wrapped[2]].some(ch => family.includes(ch))) title = wrapped[2].trim();
  }
  return title;
}

function parseRewriteOutput(raw) {
  if (!raw) return null;
  const text = raw.trim();
  const lines = text.split('\n');
  const title = cleanHeadline(lines[0]);
  const rest = lines.slice(1).join('\n').trim();
  const paragraphs = rest
    .split(/\n\s*\n/)
    .map(p => p.replace(/\s+/g, ' ').trim())
    .filter(p => p.length > 0);
  if (!title || paragraphs.length === 0) return null;
  return { title, paragraphs };
}

// Pick the parse strategy by capability. Firefox's MV3 background is an event
// page (a DOM document) that has DOMParser, so parseHtml (from parser.js, loaded
// via background.scripts) runs inline. Chrome's service worker has no DOMParser,
// so it delegates to the offscreen document. chrome.offscreen is touched only on
// the Chrome branch, so Firefox — where it's undefined — never reaches it.
async function parseArticleHtml(html) {
  if (typeof DOMParser !== 'undefined') return parseHtml(html); // Firefox event page
  return parseHtmlInOffscreen(html);                            // Chrome service worker
}

async function parseHtmlInOffscreen(html) {
  await setupOffscreenDocument('offscreen.html');
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({
      type: 'parse-html',
      target: 'offscreen',
      data: html
    }, (response) => {
      if (chrome.runtime.lastError || !response || response.text === undefined) {
        resolve({ text: '', debug: { error: chrome.runtime.lastError?.message || 'No response from offscreen' } });
      } else {
        resolve(response);
      }
    });
  });
}

// Fetch the article behind `url` and extract its text for the model (no model call).
// Returns { text, modifiedAt, version, liveblog?, postId? } or { error }, never throws: a
// failed re-check of a cached headline must not be mistaken for a changed article. The
// only query parameter content.js keeps in `url` is dr.dk's live-blog ?focusId=<post id>
// (a #card= fragment only makes the cache key unique and is ignored here). `headline` is
// the teaser's title; `liveblog` / `postId` come from a cached entry being re-checked.
async function fetchArticle(url, { headline, liveblog, postId } = {}) {
  let pageUrl, focusId, cardTitle;
  try {
    const u = new URL(url);
    pageUrl = u.origin + u.pathname;
    // Only a live-blog card key (#card=<title hash>) stands for one featured post, found
    // by its title and then pinned by id. A bare blog URL is shared by the blog page and
    // every teaser linking it with some post's title, so it must always follow the newest
    // posts — matching titles there would pin whichever post the first teaser named.
    const isCard = u.hash.startsWith('#card=');
    focusId = u.searchParams.get('focusId') || (isCard ? postId : null) || null;
    cardTitle = isCard ? headline : null;
  } catch {
    return { error: 'Invalid article URL' };
  }
  // A known live blog's Norkon channel never changes, so a re-check skips the page.
  if (liveblog) {
    const live = await fetchLiveblog(liveblog, focusId, cardTitle, pageUrl);
    if (!live.error) return live;
    // Fall through: the page itself will say whether it is still that live blog.
  }
  try {
    const response = await fetchWithTimeout(pageUrl, 20000);
    if (!response.ok) {
      return { error: `Article fetch failed: HTTP ${response.status}` };
    }

    // Parse HTML (inline on Firefox, via offscreen on Chrome)
    let parseResult = await parseArticleHtml(response.body);

    // dr.dk live blogs: the posts are not in the page, only in the Norkon feed. Never fall
    // back to the page's own text — its short intro is from when the blog was opened, and
    // a headline made from it is exactly the stale headline this path exists to avoid.
    if (parseResult.liveblog) {
      return await fetchLiveblog(parseResult.liveblog, focusId, cardTitle, pageUrl);
    }

    let text = parseResult.text;

    // dr.dk "stories": the page we just fetched is an empty shell around an
    // <amp-story-player>; the slide text lives in the story document it points at.
    // Only followed when the page itself yielded nothing usable, so an ordinary
    // article that merely embeds a story player is still summarized from its own body.
    if ((!text || text.length < 100) && parseResult.storySrc) {
      const storyResult = await fetchStoryDocument(parseResult.storySrc, pageUrl);
      if (storyResult) {
        parseResult = storyResult;
        text = storyResult.text;
      }
    }

    if (!text || text.length < 100) {
      console.warn('unb8: Insufficient text extracted.', {
        url,
        textLength: text ? text.length : 0,
        debug: parseResult.debug
      });
      return { error: `Could not extract sufficient text (found ${text ? text.length : 0} chars). Selector: ${parseResult.debug?.foundSelector}` };
    }
    const modifiedAt = parseResult.modifiedAt || null;
    return { text, modifiedAt, version: articleVersion(modifiedAt, text) };
  } catch (error) {
    console.warn('unb8: article fetch failed', url, error.message);
    return { error: error.message };
  }
}

// Read a dr.dk live blog from its Norkon Livecenter feed. A front-page teaser for ONE
// post links the blog with ?focusId=<post id>: the text is then that post alone (each
// such teaser is a different story under the same page URL). A live-blog CARD links the
// blog itself but is titled after one post the editors picked (often not the newest), so
// the post matching `cardTitle` is used alone too. Otherwise — a bare blog URL, or a card
// with a generic "LIVE Seneste nyt…" title — the text is the newest posts, so the headline
// follows the latest development; the page's own intro is left out, it dates from when the
// blog opened. The version is the newest post/edit time among the posts used.
async function fetchLiveblog({ tenant, channel }, focusId, cardTitle, pageUrl) {
  const t = encodeURIComponent(tenant);
  const c = encodeURIComponent(channel);
  let posts;
  let single = null;
  if (focusId) {
    single = await fetchNorkon(`Bulletin/${t}/${encodeURIComponent(focusId)}/${c}`);
    if (!single) return { error: `Live blog post ${focusId} not found` };
    posts = [single];
  } else {
    posts = await fetchNorkon(`BulletinFeed/${t}/${c}/Latest/`); // newest first
    if (!Array.isArray(posts) || !posts.length) return { error: 'Live blog feed unavailable' };
    single = cardTitle ? findPostByTitle(posts, cardTitle, pageUrl) : null;
    if (single) posts = [single];
  }

  const parts = single ? [] : ['Seneste opdateringer i livebloggen:'];
  let length = parts.join(' ').length;
  let modifiedAt = 0;
  for (const post of posts) {
    const postText = [post.title, htmlToText(post.content && post.content.html)].filter(Boolean).join('. ');
    if (!postText) continue;
    if (modifiedAt && length + postText.length > LIVEBLOG_MAX_CHARS) break;
    parts.push(postText);
    length += postText.length + 1;
    modifiedAt = Math.max(modifiedAt, (post.updated || post.created || 0) * 1000);
  }
  const text = parts.join(' ').substring(0, 5000);
  if (text.length < 100) {
    return { error: `Could not extract sufficient live blog text (found ${text.length} chars)` };
  }
  return {
    text,
    modifiedAt: modifiedAt || null,
    version: articleVersion(modifiedAt || null, text),
    // Stored with the cached headline so a re-check reads Norkon directly — and, for a
    // card's featured post, reads that same post even once it has left the Latest feed.
    liveblog: { tenant, channel },
    postId: single ? single.id : null
  };
}

// A live-blog card's title is its featured post's title, sometimes reworded by the front
// page editors ("Efter 16 timers åbningsdebat: Her er…" for "16 timer senere: Her er…").
// Match it exactly after normalizing, else to the post sharing most of its content words
// (at least two, and at least half of the longer title). Filler words don't count, and a
// card titled with just the blog's own name (all its words in the URL slug, e.g. "LIVE
// Nobels Fredspris uddeles") matches none — it would otherwise pin the "Velkommen" post.
const TITLE_STOP_WORDS = new Set(('og i på er til om fra det den de en et at har med for af som ikke kan ' +
  'vil skal nu så men sig der her live liveblog seneste nyt').split(' '));
function findPostByTitle(posts, headline, pageUrl) {
  const norm = s => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = s => new Set(norm(s).split(' ').filter(w => w.length > 1 && !TITLE_STOP_WORDS.has(w)));
  const target = norm(headline);
  const want = words(headline);
  if (want.size < 2) return null;
  if (pageUrl) {
    const slug = new Set(norm(pageUrl.split('/').filter(Boolean).pop() || '').split(' '));
    if ([...want].every(w => slug.has(w))) return null;
  }
  let best = null;
  let bestScore = 0;
  for (const post of posts) {
    if (!post || !post.title) continue;
    if (norm(post.title) === target) return post;
    const have = words(post.title);
    let shared = 0;
    for (const w of have) if (want.has(w)) shared++;
    if (shared < 2) continue;
    const score = shared / Math.max(want.size, have.size);
    if (score > bestScore) { bestScore = score; best = post; }
  }
  return bestScore >= 0.5 ? best : null;
}

// GET a Norkon Livecenter API path; resolves to its `result` payload, or null on failure.
async function fetchNorkon(path) {
  try {
    const response = await fetchWithTimeout(NORKON_BASE + path, 15000, { credentials: 'omit' });
    if (!response.ok) {
      console.warn('unb8: live blog fetch failed', response.status, path);
      return null;
    }
    const json = JSON.parse(response.body.replace(/^\uFEFF/, '')); // Norkon sends a BOM
    return (json && json.success) ? json.result : null;
  } catch (error) {
    console.warn('unb8: live blog fetch failed', error.message, path);
    return null;
  }
}

// Norkon post bodies are HTML. Chrome's service worker has no DOMParser, and this is only
// model input, so stripping tags and decoding the common entities is enough.
const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bdquo: '„',
  aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø', aring: 'å', Aring: 'Å',
  eacute: 'é', Eacute: 'É', auml: 'ä', ouml: 'ö', uuml: 'ü'
};
function htmlToText(html) {
  const codePoint = (m, n) => (n < 0x110000 ? String.fromCodePoint(n) : m);
  return String(html || '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (m, n) => codePoint(m, parseInt(n, 10)))
    .replace(/&#x([\da-f]+);/gi, (m, n) => codePoint(m, parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => HTML_ENTITIES[name] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

// Fetch + parse the AMP story document a dr.dk "stories" shell points at. It lives on the
// story platform's host (api.nws.ai), NOT on dr.dk, so there is no host permission for
// it — and none is needed: the platform reflects any Origin in its CORS headers (it has
// to, the on-page <amp-story-player> loads it cross-origin too), so this is an ordinary
// CORS fetch like the OpenRouter calls. Verified for chrome-extension:// and
// moz-extension:// origins, September 2026. Returns null on any failure: the teaser then
// keeps its original headline and, since failures are not cached, is retried next load.
async function fetchStoryDocument(storySrc, pageUrl) {
  let storyUrl;
  try {
    storyUrl = new URL(storySrc, pageUrl);
  } catch {
    return null;
  }
  if (storyUrl.protocol !== 'https:') return null;
  // The canonical form ends in a slash; the player's href omits it and costs a 301.
  if (!storyUrl.pathname.endsWith('/')) storyUrl.pathname += '/';
  try {
    const response = await fetchWithTimeout(storyUrl.href, 20000, { credentials: 'omit' });
    if (!response.ok) {
      console.warn('unb8: story document fetch failed', response.status, storyUrl.href);
      return null;
    }
    return await parseArticleHtml(response.body);
  } catch (error) {
    console.warn('unb8: story document fetch failed', error.message, storyUrl.href);
    return null;
  }
}

// Fetch with a timeout that covers reading the full body, not just the headers —
// a stalled body would otherwise hang the request (and its dedupe-map entry) forever.
async function fetchWithTimeout(url, timeoutMs, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.text();
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Live free-model discovery ---------------------------------------------
// OpenRouter rotates its free models, so a hard-coded chain goes stale. Once a day
// we pull the live catalogue (GET /api/v1/models — public, CORS-open, no key or host
// permission needed) and rebuild the auto chain: curated models that are still
// offered (kept first, for Danish quality), then other currently-free TEXT models by
// descending context length. Cached in storage; any failure falls back to the curated
// list so a bad network never blocks title generation.
let freeChainPromise = null;

async function getFreeModelChain() {
  let cached = null;
  try {
    cached = (await chrome.storage.local.get(FREE_MODELS_CACHE_KEY))[FREE_MODELS_CACHE_KEY];
    if (cached && cached.ts && (Date.now() - cached.ts) < FREE_MODELS_TTL_MS &&
        Array.isArray(cached.models) && cached.models.length) {
      return cached.models;
    }
  } catch (e) { /* fall through to a live refresh */ }
  // A news page fires many teasers at once — share one in-flight refresh between them.
  if (!freeChainPromise) {
    freeChainPromise = refreshFreeModelChain(cached && cached.models).finally(() => { freeChainPromise = null; });
  }
  return freeChainPromise;
}

// Re-try a failed discovery after this long (not on every LLM call during an outage).
const FREE_MODELS_RETRY_MS = 30 * 60 * 1000;

async function refreshFreeModelChain(staleModels) {
  try {
    const catalogue = await fetchModelCatalogue();
    // The popup's model info rides on the same fetch; the decision-model list it also needs
    // is fetched alongside without holding up the first headline of the day.
    refreshCompactCatalogue(catalogue).catch(() => {});
    const live = filterFreeModels(catalogue);                     // catalogue entries
    const liveIds = new Set(live.map(m => m.id));
    const curated = FREE_MODEL_CHAIN.filter(id => liveIds.has(id));
    const extras = live
      .filter(m => !FREE_MODEL_CHAIN.includes(m.id))
      .filter(isGeneralTextModel)
      .sort((a, b) => (b.context_length || 0) - (a.context_length || 0))
      .slice(0, 6)
      .map(m => m.id);
    const chain = [...curated, ...extras];
    const finalChain = chain.length ? chain : FREE_MODEL_CHAIN;
    await setCached(FREE_MODELS_CACHE_KEY, { ts: Date.now(), models: finalChain });
    console.log(`unb8: free-model chain refreshed (${finalChain.length}) — ${finalChain.join(', ')}`);
    return finalChain;
  } catch (e) {
    // Keep the last known live chain if there is one (fresher than the static list),
    // and store it with a timestamp that makes the next attempt due in 30 minutes —
    // in storage, because the Chrome service worker forgets module state.
    const fallback = (Array.isArray(staleModels) && staleModels.length) ? staleModels : FREE_MODEL_CHAIN;
    console.warn('unb8: free-model discovery failed, keeping the previous chain —', e.message);
    await setCached(FREE_MODELS_CACHE_KEY, { ts: Date.now() - FREE_MODELS_TTL_MS + FREE_MODELS_RETRY_MS, models: fallback });
    return fallback;
  }
}

// Extras must be general-purpose writers: skip code specialists (poor Danish prose) and
// guardrail/moderation classifiers (they answer with a verdict, not a headline). Ids are
// filtered broadly; descriptions narrowly, since general models list coding as a skill.
function isGeneralTextModel(m) {
  return !/cod(e|er)|safety|guard|moderat/i.test(m.id) &&
    !/coding agent|agentic coding model|guardrail|content safety|moderation model/i.test(m.description || '');
}

// Fetch OpenRouter's model catalogue (public, CORS-open, no key or host permission). By
// default it lists text-output models only; `outputModalities` 'decisions' lists the
// decision models instead.
async function fetchModelCatalogue(outputModalities) {
  const url = 'https://openrouter.ai/api/v1/models' + (outputModalities ? `?output_modalities=${outputModalities}` : '');
  const res = await fetchWithTimeout(url, 15000);
  if (!res.ok) throw new Error(`models list HTTP ${res.status}`);
  const list = JSON.parse(res.body).data;
  if (!Array.isArray(list)) throw new Error('unexpected /models payload');
  return list;
}

// ---- Model info for the popup ----------------------------------------------
// The popup shows the chosen model's name and price, and checks a pasted custom id;
// hide topics needs to know which ids are decision models. Both come from a compact copy
// of the catalogue: { id: [name, $/prompt token, $/completion token, kind] } with kind 't'
// (text) or 'd' (decision), ~50 KB, refreshed daily together with the free chain.
const MODEL_CATALOGUE_KEY = 'unbait_model_catalogue_v2';
let cataloguePromise = null;

// `textList`: the text catalogue when the caller already fetched it. The decision list is
// best effort: without it, decision models are simply unknown for a day.
async function refreshCompactCatalogue(textList) {
  const [text, decisions] = await Promise.all([
    textList ? Promise.resolve(textList) : fetchModelCatalogue(),
    fetchModelCatalogue('decisions').catch(() => [])
  ]);
  const models = {};
  const add = (list, kind) => {
    for (const m of list) {
      if (typeof m.id !== 'string') continue;
      const p = m.pricing || {};
      models[m.id] = [m.name || m.id, String(p.prompt ?? ''), String(p.completion ?? ''), kind];
    }
  };
  add(text, 't');
  add(decisions, 'd');
  await setCached(MODEL_CATALOGUE_KEY, { ts: Date.now(), models });
  return models;
}

async function getCompactCatalogue() {
  const cached = (await chrome.storage.local.get(MODEL_CATALOGUE_KEY))[MODEL_CATALOGUE_KEY];
  if (cached && cached.models && Date.now() - (cached.ts || 0) < FREE_MODELS_TTL_MS) return cached.models;
  if (!cataloguePromise) {
    cataloguePromise = refreshCompactCatalogue()
      .catch((e) => { if (cached && cached.models) return cached.models; throw e; })
      .finally(() => { cataloguePromise = null; });
  }
  return cataloguePromise;
}

// { found, id, name, prompt, completion, kind } ($ per token; a negative price means the
// router decides per request; kind 'text' or 'decision'), { found: false }, or { error } when OpenRouter can't be
// reached. A routing suffix (':nitro', ':floor'…) isn't a catalogue entry of its own, so
// it is looked up as its base model — but never ':free', whose base is a paid model.
async function getModelInfo(model) {
  const id = String(model || '').trim();
  if (!id) return { found: false };
  try {
    const models = await getCompactCatalogue();
    let matched = id;
    if (!models[matched] && /:[\w-]+$/.test(id) && !/:free$/i.test(id)) matched = id.replace(/:[\w-]+$/, '');
    const entry = models[matched];
    if (!entry) return { found: false };
    return { found: true, id: matched, name: entry[0], prompt: Number(entry[1]), completion: Number(entry[2]), kind: entry[3] === 'd' ? 'decision' : 'text' };
  } catch (e) {
    return { error: e.message };
  }
}

// Validate a key with the free GET /key (no model call, immune to rate limits).
// valid: true / false / null (couldn't tell). freeTier: the account never bought credits,
// so paid models can't answer and unb8 runs on the free fallback chain.
async function checkApiKey(key) {
  key = String(key || '').trim();
  if (!key) return { valid: false, error: 'No API key' };
  try {
    const res = await fetchWithTimeout('https://openrouter.ai/api/v1/key', 15000, {
      headers: { 'Authorization': `Bearer ${key}` }
    });
    if (res.status === 401 || res.status === 403) return { valid: false, error: 'Invalid API key' };
    if (!res.ok) return { valid: null, error: `OpenRouter error: HTTP ${res.status}` };
    let data = {};
    try { data = JSON.parse(res.body).data || {}; } catch { /* keep defaults */ }
    return { valid: true, freeTier: data.is_free_tier === true };
  } catch (e) {
    return { valid: null, error: e.name === 'AbortError' ? 'Timed out' : e.message };
  }
}

// Keep the genuinely-free text models. Free means both prompt and completion cost "0";
// text means it can emit text (skip image/audio).
function filterFreeModels(list) {
  return list.filter(m => {
    if (typeof m.id !== 'string' || !m.id.endsWith(':free')) return false;
    const p = m.pricing || {};
    if (String(p.prompt) !== '0' || String(p.completion) !== '0') return false;
    const arch = m.architecture || {};
    const out = arch.output_modalities ||
      (typeof arch.modality === 'string' ? [arch.modality.split('->').pop()] : null);
    if (out && !out.some(x => String(x).includes('text'))) return false;
    return true;
  });
}

// Try the selected model first (or the whole free chain when set to 'auto'),
// falling back through the remaining free models on retryable failures.
// `model` overrides the selected model (the hide-topics decision model).
// `ignoreFreeBlock` (Test Connection) tries the free models despite a stored block.
async function callOpenRouterWithFallback(prompt, { maxTokensFree, maxTokensPaid, ignoreFreeBlock = false, model: modelOverride = null }) {
  const settings = await chrome.storage.local.get(['openRouterApiKey', 'selectedModel', FREE_BLOCK_KEY]);
  const apiKey = settings.openRouterApiKey;
  if (!apiKey) {
    return { success: false, error: 'No API Key configured' };
  }

  const selected = modelOverride || settings.selectedModel || DEFAULT_MODEL;
  // Live-discovered free chain (curated head + current extras), falling back to the
  // static curated list if discovery is unavailable.
  const freeChain = await getFreeModelChain();
  const chain = (selected === 'auto')
    ? freeChain
    : [selected, ...freeChain.filter(m => m !== selected)];

  const storedBlock = (settings[FREE_BLOCK_KEY] && settings[FREE_BLOCK_KEY].until) || 0;
  let freeBlockedUntil = (!ignoreFreeBlock && storedBlock > Date.now()) ? storedBlock : 0;
  let lastError = freeBlockedUntil ? freeTierBlockedMessage(freeBlockedUntil) : 'No models attempted';
  for (const model of chain) {
    const isFree = model.endsWith(':free');
    if (isFree && freeBlockedUntil) continue; // the account's free tier is used up
    const maxTokens = isFree ? maxTokensFree : maxTokensPaid;
    // Prefer minimal reasoning. If the model burns its whole token budget thinking
    // and comes back empty / length-truncated, retry it ONCE before moving to the next
    // model. A free model retries with reasoning fully off (frees the entire budget for
    // the answer). A paid one keeps 'low' and gets the free-size budget instead: some
    // paid models can't turn reasoning off (the '~google/gemini-flash-latest' alias
    // resolves to a model with mandatory reasoning), and the first attempt is billed.
    let result = await tryModel(apiKey, model, prompt, maxTokens, { effort: 'low' });
    if (!result.success && result.retryReasoningOff) {
      console.warn(`unb8: ${model} failed with reasoning (${result.error}); retrying ${isFree ? 'with reasoning off' : 'with a larger budget'}`);
      result = isFree
        ? await tryModel(apiKey, model, prompt, maxTokens, { enabled: false })
        : await tryModel(apiKey, model, prompt, maxTokensFree, { effort: 'low' });
    }
    if (result.success) {
      if (isFree && storedBlock) chrome.storage.local.remove(FREE_BLOCK_KEY); // the tier works again
      return { success: true, content: result.content, model };
    }
    lastError = `${model}: ${result.error}`;
    console.warn(`unb8: model failed, ${result.fatal ? 'aborting' : 'trying next'} — ${lastError}`);
    if (result.fatal) break; // e.g. invalid API key — no point trying other models
    if (isFree && result.freeBlockedUntil) {
      // Every other free model would fail the same way: skip them, and remember it.
      freeBlockedUntil = result.freeBlockedUntil;
      await chrome.storage.local.set({ [FREE_BLOCK_KEY]: { until: freeBlockedUntil } });
      console.warn(`unb8: ${freeTierBlockedMessage(freeBlockedUntil)}`);
    }
  }
  return { success: false, error: lastError };
}

async function tryModel(apiKey, model, prompt, maxTokens, reasoning) {
  try {
    const requestBody = {
      model: model,
      messages: [
        { role: 'user', content: prompt }
      ],
      // Paid models stay capped to avoid "insufficient credits" pre-checks on
      // low-tier accounts; free models get headroom (they cost nothing).
      max_tokens: maxTokens,
      // Reasoning level is chosen by the caller ({ effort: 'low' } normally, or
      // { enabled: false } on the retry). Reasoning tokens count against max_tokens,
      // so keeping it minimal stops a reasoning model (paid Gemini, or the free
      // Nemotron in the chain) from spending its whole budget thinking
      // and returning empty. Ignored by non-reasoning models (e.g. Gemma).
      reasoning: reasoning,
      // Route to the highest-throughput provider available for this model (speed).
      provider: { sort: 'throughput' },
      // Return token counts in the response so we can feed the lifetime usage counter.
      usage: { include: true }
    };

    const response = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', 60000, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com/Farsinuce/unb8', // Required by OpenRouter
        'X-Title': 'unb8'
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      // 401 = bad key: fatal. 402 (credits), 404 (model gone), 429 (rate limit),
      // 5xx (provider down) are all worth a fallback to the next model — except when a
      // free model reports the account-wide free tier as blocked (freeTierBlockFrom).
      return {
        success: false,
        error: `HTTP ${response.status} - ${response.body.substring(0, 300)}`,
        fatal: response.status === 401,
        freeBlockedUntil: model.endsWith(':free') ? freeTierBlockFrom(response.status, response.body) : null
      };
    }

    const data = JSON.parse(response.body);
    // OpenRouter can return 200 with an error body (e.g. upstream rate limits on free models).
    if (data.error) {
      return { success: false, error: data.error.message || JSON.stringify(data.error).substring(0, 300) };
    }
    // Any 200 that actually ran a model burned tokens — count it, even if we go on to
    // reject the completion (empty / truncated) and fall back. Cache hits never reach
    // tryModel, so they can't inflate the counter. Fire-and-forget: the usage write must
    // NOT gate the headline response — recordUsage serializes the write internally and
    // swallows its own errors.
    if (data.usage) {
      recordUsage(data.usage, model.endsWith(':free'));
    }
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      const finish = choice.finish_reason ?? choice.native_finish_reason;
      if (finish === 'length') {
        // Hit max_tokens: output cut off mid-text — often reasoning ate the budget.
        // Retryable, and worth one more go with reasoning off (see the caller).
        return { success: false, error: `Truncated completion (finish_reason=length, max_tokens=${maxTokens})`, retryReasoningOff: true };
      }
      return { success: true, content: content.trim() };
    }
    // Empty content: the model likely spent its whole token budget reasoning.
    return { success: false, error: 'Empty completion (model may have spent all tokens on reasoning)', retryReasoningOff: true };

  } catch (error) {
    return { success: false, error: error.name === 'AbortError' ? 'Timed out' : `Fetch error: ${error.message}` };
  }
}
