(() => {
  // Berjalan di ISOLATED world pada document_start untuk meneruskan URL lokal ekstensi ke MAIN world
  const root = chrome.runtime.getURL('');
  document.documentElement.setAttribute('data-retrolens-ext', root);
})();
