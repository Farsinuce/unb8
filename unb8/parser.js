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
  let text = contentElement.textContent || '';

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
    debug: debug
  };
}
