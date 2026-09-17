// Shared HTML→text extraction. Single source of truth used by both the Chrome
// offscreen document (offscreen.js) and the Firefox background event page
// (background.js runs it inline). Depends only on a DOMParser-produced Document,
// so it runs unchanged in either context.

function parseHtml(htmlString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlString, 'text/html');

  // Debug info
  const debug = {
    originalLength: htmlString.length,
    title: doc.title,
    foundSelector: null
  };

  // Capture the __NEXT_DATA__ payload BEFORE the boilerplate strip below removes all
  // <script> elements — querying it afterwards always returns null, which silently
  // killed the dr.dk live-blog fallback. (Keeping the element in the doc instead is
  // not an option: its multi-hundred-KB JSON would pollute the body-text fallback.)
  const nextDataEl = doc.querySelector('script#__NEXT_DATA__');
  const nextDataJson = nextDataEl ? nextDataEl.textContent : null;

  // dr.dk "stories" (/stories/<site id>/<slug>) are AMP web stories. The dr.dk page is an
  // empty shell around an <amp-story-player> whose <a href> points at the real story
  // document on the story platform (api.nws.ai, CORS-open, so no host permission is
  // needed). Report that link so the background can follow it; the shell itself has no
  // text, no <title> and no description to work with.
  const storyLinkEl = doc.querySelector('amp-story-player a[href]');
  const storySrc = storyLinkEl ? storyLinkEl.getAttribute('href') : null;

  // Also read BEFORE the strip (which removes <meta>): a story document's editorial
  // summary. Often empty, but when present it is the most factual line available.
  const metaDescEl = doc.querySelector('meta[name="description"]');
  const metaDescription = metaDescEl ? (metaDescEl.getAttribute('content') || '').trim() : '';

  // Remove unwanted elements
  const unwantedTags = ['script', 'style', 'noscript', 'iframe', 'svg', 'header', 'footer', 'nav', 'aside', 'link', 'meta'];
  unwantedTags.forEach(tag => {
    const elements = doc.querySelectorAll(tag);
    elements.forEach(el => el.remove());
  });

  // Try to find specific article bodies for better quality: dr.dk (the primary
  // site) first, then the secondary sites, then generic fallbacks. Only the first
  // selector present on the page is used, so the order is a priority, not a cascade.
  const specificSelectors = [
    '.hydra-article-body',      // dr.dk
    '.dre-article-body',        // dr.dk (older layout)
    '.article-bodytext',        // ekstrabladet.dk
    '[itemprop="articleBody"]', // bt.dk
    '.article-content',         // bt.dk (legacy)
    'main',
    'article'
  ];

  let text;

  // An AMP web story document (what a dr.dk "stories" shell points at): the content is
  // the text layers of its <amp-story-page> slides — captions, quotes and fact slides,
  // typically 3000-4000 chars even for video-led stories. Checked before the selector
  // ladder, which would only ever reach the <body> fallback here.
  const storyPages = doc.querySelectorAll('amp-story-page');
  if (storyPages.length) {
    const slides = [];
    storyPages.forEach(page => {
      // Media elements carry only fallback strings ("Your browser doesn't support HTML5
      // audio"); the spoken words are separate caption text layers, which stay.
      page.querySelectorAll('audio, video, amp-audio, amp-video, [fallback]').forEach(el => el.remove());
      const slideText = collectSpacedText(doc, page);
      if (slideText) slides.push(slideText);
    });
    text = [metaDescription, ...slides].filter(Boolean).join(' ');
    debug.foundSelector = 'amp-story-page';
    debug.storySlides = slides.length;
  } else {
    let contentElement = doc.body;

    for (const selector of specificSelectors) {
      const el = doc.querySelector(selector);
      if (el) {
        contentElement = el;
        debug.foundSelector = selector;
        break;
      }
    }

    if (!debug.foundSelector) {
      debug.foundSelector = 'body (fallback)';
    }

    // Extract text
    text = contentElement.textContent || '';
  }

  // Clean up whitespace
  text = text.replace(/\s+/g, ' ').trim();

  // If text is too short, try to parse __NEXT_DATA__ (common on DR.dk for live blogs)
  if (text.length < 500) {
    if (nextDataJson) {
      try {
        const json = JSON.parse(nextDataJson);
        let nextText = '';

        // Helper to extract text from DR's JSON structure
        const extractFromDrJson = (obj) => {
          let extracted = '';
          if (!obj) return '';

          // Live Blog Items
          if (obj.liveBlog && obj.liveBlog.items) {
            obj.liveBlog.items.forEach(item => {
              if (item.title) extracted += item.title + '. ';
              if (item.content) {
                // Content is HTML, strip tags
                const tempDiv = doc.createElement('div');
                tempDiv.innerHTML = item.content;
                extracted += tempDiv.textContent + ' ';
              }
            });
          }

          // Standard Article Body
          if (obj.body && Array.isArray(obj.body)) {
             obj.body.forEach(block => {
               if (block.type === 'ParagraphComponent' && block.body) {
                 block.body.forEach(textBlock => {
                   if (textBlock.type === 'Text' && textBlock.text) {
                     extracted += textBlock.text + ' ';
                   }
                 });
               }
             });
          }

          return extracted;
        };

        // Navigate to article data
        if (json.props && json.props.pageProps && json.props.pageProps.viewProps && json.props.pageProps.viewProps.article) {
           nextText = extractFromDrJson(json.props.pageProps.viewProps.article);
        }

        if (nextText.length > text.length) {
          text = nextText.replace(/\s+/g, ' ').trim();
          debug.foundSelector = 'script#__NEXT_DATA__';
        }
      } catch (e) {
        console.error('Failed to parse __NEXT_DATA__', e);
        debug.nextDataError = e.message;
      }
    }
  }

  // Truncate to avoid token limits (approx 1000 words / 5000 chars should be plenty for a summary/title)
  return {
    text: text.substring(0, 5000),
    debug: debug,
    // Set only for a story shell page: where the actual story document lives.
    storySrc: storySrc
  };
}

// textContent glues adjacent blocks together ("...magt.Spiller de..."). Story slides are
// built from many small absolutely-positioned text layers with no whitespace between
// them, so join the individual text nodes with spaces instead.
function collectSpacedText(doc, root) {
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts = [];
  let node;
  while ((node = walker.nextNode())) {
    const t = node.nodeValue.replace(/\s+/g, ' ').trim();
    if (t) parts.push(t);
  }
  return parts.join(' ');
}
