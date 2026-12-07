(() => {
  if (window.__retrolensCameraPatched) return;
  window.__retrolensCameraPatched = true;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return;
  }

  const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let engineModulePromise = null;

  function getExtRoot() {
    return document.documentElement.getAttribute('data-retrolens-ext') || '';
  }

  function loadEngine() {
    if (!engineModulePromise) {
      const root = getExtRoot();
      if (!root) return Promise.reject(new Error('RetroLens extension root not found'));
      engineModulePromise = import(root + 'engine.js').then((mod) => {
        mod.setExtensionRoot(root);
        return mod;
      });
    }
    return engineModulePromise;
  }

  // Mulai panaskan engine segera saat halaman dibuka supaya saat kamera menyala sudah siap
  if (getExtRoot()) {
    loadEngine().then((m) => m.warmup()).catch(() => {});
  } else {
    queueMicrotask(() => {
      if (getExtRoot()) loadEngine().then((m) => m.warmup()).catch(() => {});
    });
  }

  navigator.mediaDevices.getUserMedia = async function (constraints) {
    const rawStream = await origGetUserMedia(constraints);
    if (!constraints || !constraints.video || rawStream.getVideoTracks().length === 0) {
      return rawStream;
    }
    try {
      const engine = await loadEngine();
      return await engine.wrapVideoStream(rawStream);
    } catch (err) {
      console.warn('[RetroLens] Fallback ke kamera asli:', err);
      return rawStream;
    }
  };
})();
