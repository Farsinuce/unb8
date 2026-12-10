// unb8 popup. Everything saves instantly (no Save button); content.js picks changes up
// live through chrome.storage.onChanged.
document.addEventListener('DOMContentLoaded', () => {
  const M = window.unb8Models;
  const $ = (id) => document.getElementById(id);

  const enabledToggle = $('extensionEnabled');
  const rewriteToggle = $('rewriteArticles');
  const lazyToggle = $('lazyLoad');
  const hideToggle = $('hideTopicsEnabled');
  const topicsEditor = $('topicsEditor');
  const topicChips = $('topicChips');
  const topicInput = $('topicInput');
  const modelSelect = $('model');
  const customInput = $('customModel');
  const modelInfo = $('modelInfo');
  const apiKeyInput = $('apiKey');
  const statusDiv = $('status');
  const usageEl = $('usage');

  const USAGE_KEY = 'unbait_usage_v1';
  const CONSENT_KEY = 'universalConsent';
  const SUPPORTED = ['dr.dk', 'bt.dk', 'ekstrabladet.dk'];
  const MAX_TOPICS = 15;

  let topics = [];
  let siteHost = null;   // the active tab's supported site, if any
  let keyFreeTier = null; // true when the key's account has never bought credits

  // --- Status line -----------------------------------------------------------
  // A floating toast: success fades after 4 s, warnings/errors after 9 s, a "loading"
  // one stays until the next message; a click dismisses any of them.
  let statusTimer = null;
  function showStatus(message, type) {
    clearTimeout(statusTimer);
    statusDiv.textContent = message;
    statusDiv.className = type;
    if (type !== 'loading') statusTimer = setTimeout(() => { statusDiv.className = ''; }, type === 'success' ? 4000 : 9000);
  }
  statusDiv.addEventListener('click', () => { clearTimeout(statusTimer); statusDiv.className = ''; });

  // --- Which site is this? -----------------------------------------------------
  function siteOf(url) {
    try {
      const host = new URL(url).hostname;
      return SUPPORTED.find(d => host === d || host.endsWith('.' + d)) || null;
    } catch { return null; }
  }

  let activeTab = null;
  function renderSite() {
    const line = $('siteLine');
    const text = $('siteText');
    const httpPage = activeTab && /^https?:/.test(activeTab.url || '');
    line.hidden = !siteHost;
    if (siteHost) {
      line.classList.toggle('on', enabledToggle.checked);
      text.textContent = enabledToggle.checked ? siteHost : `paused on ${siteHost}`;
    }
    $('elsewhere').hidden = !!siteHost || !activeTab;
    $('cleanRow').hidden = !!siteHost || !httpPage;
  }

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    activeTab = tabs && tabs[0];
    siteHost = activeTab ? siteOf(activeTab.url) : null;
    renderSite();
  });

  // --- Usage ---------------------------------------------------------------------
  // 1234 -> "1.2k", 999_500 -> "1M" (round the mantissa, then promote if it hits 1000).
  function formatTokens(n) {
    n = Math.max(0, Math.round(n || 0));
    if (n < 1000) return String(n);
    const units = [{ v: 1e3, s: 'k' }, { v: 1e6, s: 'M' }, { v: 1e9, s: 'B' }];
    let idx = 0;
    for (let i = 0; i < units.length; i++) if (n >= units[i].v) idx = i;
    const mantissa = (v) => { const m = n / v; return m >= 100 ? Math.round(m) : Math.round(m * 10) / 10; };
    let m = mantissa(units[idx].v);
    if (m >= 1000 && idx < units.length - 1) { idx++; m = mantissa(units[idx].v); }
    return (Number.isInteger(m) ? m : m.toFixed(1)) + units[idx].s;
  }

  // Tokens only, split free / paid. No dollar figure: estimating it proved unreliable
  // (v1.2.5–1.2.8); the model line shows the price and "Spend ↗" the exact bill.
  function renderUsage(usage) {
    usage = usage || {};
    const free = (usage.freeTotal != null) ? usage.freeTotal : (usage.total || 0);
    const paid = usage.paidTotal || 0;
    const parts = [];
    if (paid > 0) parts.push(`${formatTokens(paid)} paid`);
    if (free > 0) parts.push(`${formatTokens(free)} free`);
    usageEl.textContent = parts.length ? `${parts.join(' · ')} tokens` : '';
    const pIn = usage.paidPrompt || 0, pOut = usage.paidCompletion || 0;
    usageEl.title = 'OpenRouter tokens since install, on every tab, including automatic retries.' +
      (pIn + pOut > 0 ? ` Paid: ${formatTokens(pIn)} prompt + ${formatTokens(pOut)} completion.` : '') +
      ' Exact spend: openrouter.ai/activity.';
  }
  chrome.storage.local.get(USAGE_KEY, (r) => renderUsage(r[USAGE_KEY]));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[USAGE_KEY]) renderUsage(changes[USAGE_KEY].newValue);
  });

  // --- Model pickers ---------------------------------------------------------------
  // Two of them, built the same way: the AI model (headlines, rewrites) and, inside Hide
  // topics, the decision model. Each is a <select> of curated models + "Custom model…",
  // a text field for any OpenRouter id, and a hint line with the price.
  function perMillion(perToken) {
    const v = perToken * 1e6;
    return '$' + (v >= 10 ? v.toFixed(0) : v >= 0.1 ? v.toFixed(2) : v.toFixed(3));
  }

  // allowDecision: a decision model can only answer yes/no questions, so only the
  // decision picker accepts one; the AI model must be a chat model that writes headlines.
  function createPicker({ select, custom, info, storageKey, options, sameText, allowDecision }) {
    M.populate(select, options);
    let seq = 0;
    let customTimer = null;

    const current = () => select.value === M.CUSTOM ? M.normalizeModelId(custom.value) : select.value;

    // One hint line: the model's price (or "free"), a link to its page, and a warning
    // when a paid model meets a key without credits. A pasted id also gets its name.
    function showInfo(model, isCustom) {
      const mySeq = ++seq;
      info.className = 'hint';
      if (model === 'same') { info.textContent = sameText || ''; return; }
      info.textContent = 'Checking OpenRouter…';
      chrome.runtime.sendMessage({ action: 'modelInfo', model }, (r) => {
        if (mySeq !== seq) return; // a newer pick replaced this one
        info.textContent = '';
        if (chrome.runtime.lastError || !r || r.error) {
          info.textContent = isCustom ? "Couldn't reach OpenRouter to check this id — saved anyway." : '';
          return;
        }
        if (!r.found) {
          info.className = 'hint err';
          info.textContent = isCustom ? 'Not found on OpenRouter — check the id.' : 'No longer offered by OpenRouter — pick another model.';
          return;
        }
        const free = /:free$/i.test(model) || (r.prompt === 0 && r.completion === 0);
        const decision = r.kind === 'decision';
        let text;
        if (free) text = decision ? 'Free decision model · daily limits' : 'Free · slower, with daily limits';
        else if (r.prompt < 0 || r.completion < 0) text = 'Price set per request by OpenRouter';
        else if (decision) text = `${perMillion(r.prompt)} per 1M tokens read`;
        else text = `${perMillion(r.prompt)} in · ${perMillion(r.completion)} out per 1M tokens`;
        if (isCustom) text = `${r.name} · ${text}`;
        info.append(text + ' · ');
        const a = document.createElement('a');
        a.href = M.pricingUrl(model);
        a.target = '_blank';
        a.textContent = 'details ↗';
        info.append(a);
        if (!free && keyFreeTier) {
          info.className = 'hint warn';
          info.append(document.createElement('br'), 'Your key has no credits — free models answer instead.');
        }
      });
    }

    function show(model) {
      if (M.isCurated(model, options)) {
        select.value = model;
        custom.hidden = true;
      } else {
        select.value = M.CUSTOM;
        custom.hidden = false;
        custom.value = model;
      }
      showInfo(model, !M.isCurated(model, options));
    }

    function save(model) {
      chrome.storage.local.set({ [storageKey]: model }, () => showInfo(model, !M.isCurated(model, options)));
      showStatus('Model saved.', 'success');
    }

    // A pasted id (or model page link) is checked against the catalogue before it is
    // saved, so a typo can't silently send every request down the fallback chain.
    function commitCustom() {
      const id = M.normalizeModelId(custom.value);
      if (!id) {
        info.className = 'hint';
        info.textContent = 'Use the form provider/model, e.g. anthropic/claude-haiku-4.5';
        return;
      }
      const mySeq = ++seq;
      info.className = 'hint';
      info.textContent = 'Checking OpenRouter…';
      chrome.runtime.sendMessage({ action: 'modelInfo', model: id }, (r) => {
        if (mySeq !== seq) return;
        if (!chrome.runtime.lastError && r && r.found === false) {
          info.className = 'hint err';
          info.textContent = 'Not found on OpenRouter — check the id.';
          return;
        }
        if (!allowDecision && r && r.kind === 'decision') {
          info.className = 'hint err';
          info.textContent = 'That is a decision model: it can only answer yes/no, not write headlines. Pick it under Hide topics.';
          return;
        }
        if (custom.value.trim() !== id) custom.value = id; // a link became its id
        if (M.isCurated(id, options)) show(id);
        save(id);
      });
    }

    select.addEventListener('change', () => {
      if (select.value === M.CUSTOM) {
        custom.hidden = false;
        custom.focus();
        custom.select();
        info.className = 'hint';
        info.textContent = 'Any model from openrouter.ai/models, e.g. anthropic/claude-haiku-4.5';
        if (M.normalizeModelId(custom.value)) commitCustom();
        return;
      }
      custom.hidden = true;
      save(select.value);
    });
    custom.addEventListener('input', () => {
      clearTimeout(customTimer);
      customTimer = setTimeout(commitCustom, 600);
    });
    custom.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(customTimer); commitCustom(); }
    });

    return { show, refresh: () => { const m = current(); if (m) showInfo(m, select.value === M.CUSTOM); } };
  }

  const modelPicker = createPicker({
    select: modelSelect, custom: customInput, info: modelInfo,
    storageKey: 'selectedModel', options: M.MODEL_OPTIONS
  });
  const decisionPicker = createPicker({
    select: $('decisionModel'), custom: $('decisionCustom'), info: $('decisionInfo'),
    storageKey: 'decisionModel', options: M.DECISION_OPTIONS,
    sameText: 'Asks the AI model above — slower and pricier than a decision model.',
    allowDecision: true
  });

  // --- Article text per headline ------------------------------------------------------
  // Applies to headlines of stories in lists. A condensed article is always read in full
  // (cutting it would drop its ending), so the hint says so while Condense is on. One line
  // each: the popup must stay under Chrome's 600 px.
  const LENGTH_HINTS = {
    2000: 'Max 2,000 characters (~300 words) per headline · cheapest',
    5000: 'Max 5,000 characters (~750 words) per headline',
    0: 'The whole article per headline · most tokens'
  };
  const LENGTH_HINTS_CONDENSE = {
    2000: 'Headlines max 2,000 chars · condensing reads all',
    5000: 'Headlines max 5,000 chars · condensing reads all',
    0: 'Headlines and condensing read the whole article'
  };
  const lengthRadios = document.querySelectorAll('input[name="articleChars"]');
  let lengthValue = 5000;
  function showLength(value) {
    lengthValue = value;
    lengthRadios.forEach(r => { r.checked = Number(r.value) === value; });
    $('lengthInfo').textContent = (rewriteToggle.checked ? LENGTH_HINTS_CONDENSE : LENGTH_HINTS)[value] || '';
  }
  lengthRadios.forEach(r => r.addEventListener('change', () => {
    const value = Number(r.value);
    chrome.storage.local.set({ articleChars: value });
    showLength(value);
  }));

  // --- Hide topics ------------------------------------------------------------------
  function renderTopics() {
    topicChips.textContent = '';
    topics.forEach((t, i) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = t;
      const x = document.createElement('button');
      x.textContent = '×';
      x.title = `Stop hiding "${t}"`;
      x.setAttribute('aria-label', `Remove ${t}`);
      x.addEventListener('click', () => {
        topics.splice(i, 1);
        saveTopics();
      });
      chip.appendChild(x);
      topicChips.appendChild(chip);
    });
    topicInput.placeholder = topics.length ? 'Add topic' : 'Add a topic, e.g. sport';
  }

  function saveTopics() {
    renderTopics();
    chrome.storage.local.set({ hideTopics: topics.slice() });
  }

  function addTopic() {
    const t = topicInput.value.replace(/[,;]+$/, '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    topicInput.value = '';
    if (topics.some(x => x.toLowerCase() === t.toLowerCase())) return;
    if (topics.length >= MAX_TOPICS) {
      showStatus(`Up to ${MAX_TOPICS} topics.`, 'error');
      return;
    }
    topics.push(t);
    saveTopics();
    showStatus(`Hiding stories about “${t}”.`, 'success');
  }
  topicInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTopic(); }
  });
  topicInput.addEventListener('blur', addTopic);
  $('tagbox').addEventListener('click', (e) => { if (e.target === e.currentTarget) topicInput.focus(); });

  hideToggle.addEventListener('change', () => {
    topicsEditor.hidden = !hideToggle.checked;
    chrome.storage.local.set({ hideTopicsEnabled: hideToggle.checked });
    if (hideToggle.checked && !topics.length) topicInput.focus();
  });

  // --- API key ------------------------------------------------------------------------
  // Saved on every keystroke (the popup can close mid-typing); checked once typing stops.
  let keyTimer = null;
  function checkKey(quiet) {
    const key = apiKeyInput.value.trim();
    if (!key) return;
    chrome.runtime.sendMessage({ action: 'checkKey', key }, (r) => {
      if (chrome.runtime.lastError || !r) return;
      if (r.valid === true) {
        keyFreeTier = r.freeTier;
        if (!quiet) showStatus(r.freeTier ? 'Key works. No credits on it yet, so free models answer.' : 'Key works — you are all set.', 'success');
        // Re-draw the model hints so they can warn about paid models on a credit-less key.
        if (r.freeTier) { modelPicker.refresh(); decisionPicker.refresh(); }
      } else if (r.valid === false && !quiet) {
        showStatus("OpenRouter didn't accept this key.", 'error');
      }
    });
  }
  apiKeyInput.addEventListener('input', () => {
    chrome.storage.local.set({ openRouterApiKey: apiKeyInput.value.trim() });
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => checkKey(false), 700);
  });

  // --- Load saved settings --------------------------------------------------------------
  chrome.storage.local.get(['openRouterApiKey', 'selectedModel', 'decisionModel', 'articleChars', 'extensionEnabled', 'rewriteArticles', 'lazyLoad', 'hideTopicsEnabled', 'hideTopics'], (r) => {
    enabledToggle.checked = r.extensionEnabled !== false; // default: on
    rewriteToggle.checked = r.rewriteArticles === true;   // default: off
    lazyToggle.checked = r.lazyLoad !== false;            // default: on
    hideToggle.checked = r.hideTopicsEnabled === true;    // default: off
    topics = Array.isArray(r.hideTopics) ? r.hideTopics.filter(t => typeof t === 'string' && t.trim()) : [];
    topicsEditor.hidden = !hideToggle.checked;
    renderTopics();
    renderSite();

    let model = r.selectedModel || M.DEFAULT_MODEL;
    if (model === 'auto') {
      // Pre-1.2.12 "Auto" = the free chain, whose head is the first free pick.
      model = 'meta/muse-ember-1.1:free';
      chrome.storage.local.set({ selectedModel: model });
    }
    modelPicker.show(model);
    decisionPicker.show(r.decisionModel || M.DEFAULT_DECISION_MODEL);
    showLength([2000, 5000, 0].includes(r.articleChars) ? r.articleChars : 5000);

    if (r.openRouterApiKey) {
      apiKeyInput.value = r.openRouterApiKey;
      checkKey(true); // learns whether the key has credits, for the model hint
    } else {
      // The one mandatory step: put the key field front and centre until it's filled.
      $('setupKeySlot').appendChild($('keyField'));
      $('setup').hidden = false;
      apiKeyInput.focus();
    }
  });

  // --- Toggles ----------------------------------------------------------------------------
  enabledToggle.addEventListener('change', () => {
    chrome.storage.local.set({ extensionEnabled: enabledToggle.checked });
    renderSite();
  });

  rewriteToggle.addEventListener('change', () => {
    chrome.storage.local.set({ rewriteArticles: rewriteToggle.checked });
    showLength(lengthValue);
  });

  lazyToggle.addEventListener('change', () => {
    chrome.storage.local.set({ lazyLoad: lazyToggle.checked });
  });

  // --- Test connection -------------------------------------------------------------------
  // Runs in the background through the same chain real requests use (chosen model,
  // then the free fallbacks), so the verdict matches what headline generation does.
  $('test').addEventListener('click', () => {
    const btn = $('test');
    if (!apiKeyInput.value.trim()) {
      showStatus('Enter an API key first.', 'error');
      return;
    }
    showStatus('Testing…', 'loading');
    btn.disabled = true;
    chrome.runtime.sendMessage({ action: 'testConnection' }, (response) => {
      btn.disabled = false;
      if (chrome.runtime.lastError || !response) {
        showStatus('Could not reach the background worker. Try reloading the extension.', 'error');
      } else if (response.success && response.selected && response.selected !== 'auto' && response.model !== response.selected) {
        // The fallback chain hides a chosen model that can't answer: say so.
        showStatus(`Works, but ${response.selected} didn't answer — ${response.model} replied instead. Out of credits, or the model is unavailable.`, 'warn');
      } else if (response.success) {
        showStatus(`Works — ${response.model} replied.`, 'success');
      } else if (response.keyValid) {
        showStatus(`Key is valid, but no model answered right now (${response.error}). unb8 retries as you browse.`, 'error');
      } else {
        showStatus(`Failed: ${response.error}`, 'error');
      }
    });
  });

  // --- Clear cached headlines/rewrites ----------------------------------------------------
  $('clearCache').addEventListener('click', () => {
    chrome.storage.local.get(null, (all) => {
      const keys = Object.keys(all).filter(k => k.startsWith('unbait_cache_') || k.startsWith('unbait_rewrite_') || k.startsWith('unbait_hide_'));
      chrome.storage.local.remove(keys, () => showStatus(`Cleared ${keys.length} cached headlines.`, 'success'));
    });
  });

  // --- Clean this page (experimental, any site) --------------------------------------------
  // A one-time consent explains what is sent where; after that, clicks inject straight away.
  const consentPanel = $('universalConsent');
  $('cleanPage').addEventListener('click', () => {
    chrome.storage.local.get(CONSENT_KEY, (r) => {
      if (r[CONSENT_KEY]) runCleanPage();
      else consentPanel.hidden = false;
    });
  });
  $('consentCancel').addEventListener('click', () => { consentPanel.hidden = true; });
  $('consentAccept').addEventListener('click', () => {
    chrome.storage.local.set({ [CONSENT_KEY]: true }, () => {
      consentPanel.hidden = true;
      runCleanPage();
    });
  });

  // Injects parser.js (shared article extractor) then universal.js into the active tab.
  // Opening the popup granted activeTab, so no host permission is needed. The injected
  // script keeps running — with its own on-page control — after this popup closes.
  function runCleanPage() {
    if (!apiKeyInput.value.trim()) {
      showStatus('Add your OpenRouter API key first.', 'error');
      return;
    }
    if (!activeTab || !activeTab.id || !/^https?:/.test(activeTab.url || '')) {
      showStatus('Only web pages (http/https) can be cleaned.', 'error');
      return;
    }
    const btn = $('cleanPage');
    btn.disabled = true;
    chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ['parser.js', 'universal.js'] }, () => {
      btn.disabled = false;
      if (chrome.runtime.lastError) {
        showStatus(`Failed: ${chrome.runtime.lastError.message}`, 'error');
      } else {
        showStatus('Cleaning — follow progress on the page. You can close this popup.', 'success');
      }
    });
  }
});
