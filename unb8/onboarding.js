// First-run page: paste a key, it is saved at once and checked when typing stops.
document.addEventListener('DOMContentLoaded', () => {
  const apiKeyInput = document.getElementById('apiKey');
  const statusDiv = document.getElementById('status');
  const FREE_PICK = 'meta/muse-ember-1.1:free'; // head of the background's free chain

  chrome.storage.local.get('openRouterApiKey', (r) => {
    if (r.openRouterApiKey) {
      apiKeyInput.value = r.openRouterApiKey;
      check();
    }
  });

  let timer = null;
  apiKeyInput.addEventListener('input', () => {
    chrome.storage.local.set({ openRouterApiKey: apiKeyInput.value.trim() });
    clearTimeout(timer);
    timer = setTimeout(check, 600);
  });

  function check() {
    const key = apiKeyInput.value.trim();
    if (!key) { showStatus('', ''); return; }
    showStatus('Checking the key…', 'loading');
    chrome.runtime.sendMessage({ action: 'checkKey', key }, (r) => {
      if (apiKeyInput.value.trim() !== key) return; // edited meanwhile
      if (chrome.runtime.lastError || !r) {
        showStatus('Could not check the key — it is saved; try the popup\'s Test connection later.', 'error');
      } else if (r.valid === false) {
        showStatus("OpenRouter didn't accept this key. Copy it again from your OpenRouter keys page.", 'error');
      } else if (r.valid === null) {
        showStatus(`Could not reach OpenRouter (${r.error}). The key is saved; unb8 will try it as you browse.`, 'warn');
      } else if (r.freeTier) {
        // A paid default can't answer on an account without credits: every request would
        // fail over to the free chain anyway, so start there and say so.
        chrome.storage.local.get('selectedModel', (s) => {
          const paid = !s.selectedModel || !/:free$/i.test(s.selectedModel);
          if (paid) chrome.storage.local.set({ selectedModel: FREE_PICK });
          showStatus('✓ Key works. Your OpenRouter account has no credits yet, so unb8 uses free models. ' +
            'After adding credits, pick Gemini 3.5 Flash Lite in the 🎣 toolbar menu.', 'success');
        });
      } else {
        showStatus('✓ Key works — you are all set.', 'success');
      }
    });
  }

  function showStatus(message, type) {
    statusDiv.textContent = message;
    statusDiv.className = type;
  }
});
