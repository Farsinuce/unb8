// The model picker's curated list, used by the popup. Model ids must match what
// background.js sends to OpenRouter (checked against /api/v1/models December 2026);
// DEFAULT_MODEL and the free entries must stay in step with DEFAULT_MODEL and
// FREE_MODEL_CHAIN in background.js. Any other OpenRouter id can be pasted in as a
// custom model, so this list is a shortlist, not a limit.
(function () {
  'use strict';

  const DEFAULT_MODEL = 'google/gemini-3.5-flash-lite';
  const CUSTOM = '__custom__';

  const MODEL_OPTIONS = [
    { value: 'google/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (default)', group: 'Paid — needs OpenRouter credits' },
    // '~' ids are OpenRouter router aliases that follow the newest model of a family.
    // The '~' is part of the id: the bare 'google/gemini-flash-latest' 404s.
    { value: '~google/gemini-flash-latest', label: 'Gemini Flash (latest)', group: 'Paid — needs OpenRouter credits' },
    { value: '~openai/gpt-luna-latest', label: 'GPT Luna (latest)', group: 'Paid — needs OpenRouter credits' },
    // ':nitro' is OpenRouter's routing suffix for the fastest provider of a model.
    { value: 'openai/gpt-oss-120b:nitro', label: 'GPT-OSS 120B (nitro)', group: 'Paid — needs OpenRouter credits' },
    { value: 'meta/muse-ember-1.1:free', label: 'Muse Ember 1.1 (free)', group: 'Free — slower, daily limits' },
    { value: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (free)', group: 'Free — slower, daily limits' }
  ];

  // Hide topics' decision model: it only answers yes/no to "is this story about one of
  // these subjects?" from a few hundred characters, so small fast models do. 'same' = the
  // AI model above. (December 2026: OpenRouter lists no dedicated "decision" models; any
  // that appear can be pasted in as a custom id.)
  const DEFAULT_DECISION_MODEL = 'same';
  const DECISION_OPTIONS = [
    { value: 'same', label: 'Same as AI model', group: null },
    { value: 'nvidia/nemotron-3.5-lightning', label: 'Nemotron 3.5 Lightning', group: 'Paid — small and fast' },
    { value: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', group: 'Paid — small and fast' },
    { value: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)', group: 'Free — slower, daily limits' }
  ];

  // Accept what people actually copy: a bare id, or the model page URL from the
  // address bar (https://openrouter.ai/google/gemini-3.5-flash-lite). Returns '' when
  // the text can't be an OpenRouter model id.
  function normalizeModelId(text) {
    let s = String(text || '').trim();
    const url = s.match(/^https?:\/\/(?:www\.)?openrouter\.ai\/(?:models\/)?([^?#\s]+)/i);
    if (url) s = decodeURIComponent(url[1]).replace(/\/(providers|api|activity|apps|uptime)$/i, '');
    s = s.replace(/^\/+|\/+$/g, '');
    return /^~?[\w.-]+\/[\w.:-]+$/.test(s) ? s : '';
  }

  // The model's page on OpenRouter (its header shows the price per million tokens).
  // Routing suffixes like ':nitro' have no page of their own.
  function pricingUrl(model) {
    if (!model || model === 'auto') return 'https://openrouter.ai/models';
    return 'https://openrouter.ai/' + model.replace(/:(nitro|floor|online|exacto)$/i, '');
  }

  function isCurated(model, options = MODEL_OPTIONS) {
    return options.some(o => o.value === model);
  }

  // Fill a <select> with a grouped list plus a final "Custom model…" entry.
  function populate(select, options = MODEL_OPTIONS) {
    const groups = new Map();
    for (const opt of options) {
      if (!opt.group) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        select.appendChild(o);
        continue;
      }
      if (!groups.has(opt.group)) {
        const g = document.createElement('optgroup');
        g.label = opt.group;
        groups.set(opt.group, g);
        select.appendChild(g);
      }
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      groups.get(opt.group).appendChild(o);
    }
    const custom = document.createElement('option');
    custom.value = CUSTOM;
    custom.textContent = 'Custom model…';
    select.appendChild(custom);
  }

  window.unb8Models = {
    DEFAULT_MODEL, DEFAULT_DECISION_MODEL, CUSTOM, MODEL_OPTIONS, DECISION_OPTIONS,
    normalizeModelId, pricingUrl, isCurated, populate
  };
})();
