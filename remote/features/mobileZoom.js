/**
 * Mobile Zoom Fix (Android APK / mobile browsers)
 *
 * Problem: after login the game page uses `<meta name="viewport" content="width=1600, initial-scale=1">`
 * (classic layout, see game's /js/layout.js). On a ~400px wide phone this opens the 1600px layout at
 * scale 1.0 = ~4x zoomed in, and pinch-to-zoom out is not usable. The login page uses width=device-width,
 * which is why zoom works fine there.
 *
 * Fix: on mobile rewrite the viewport so the classic layout starts fitted to screen width and pinch zoom
 * is explicitly allowed (min = fit, max = 5x). Modern layout (width=device-width) only gets the zoom range
 * unlocked. layout.js rewrites the meta when the player switches "Układ gry" - a MutationObserver re-applies.
 *
 * Debug: KWS_MOBILE_ZOOM.status(), KWS_MOBILE_ZOOM.disable() / enable() (persisted in localStorage).
 */
(function () {
  'use strict';
  if (window.KWS_MOBILE_ZOOM) return;

  const OFF_KEY = 'kws_mobile_zoom_off';
  const MAX_SCALE = 5;
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  let meta = null;
  let original = null;   // viewport as set by the game (before our patch)
  let applied = null;    // last content we wrote (to ignore our own mutations)
  let lastFit = null;

  const isDisabled = () => {
    try { return localStorage.getItem(OFF_KEY) === '1'; } catch (e) { return false; }
  };

  // Current screen width in CSS px (orientation aware)
  function screenWidth() {
    const portrait = window.matchMedia && window.matchMedia('(orientation: portrait)').matches;
    const a = screen.width, b = screen.height;
    return portrait ? Math.min(a, b) : Math.max(a, b);
  }

  function buildContent(gameContent) {
    const m = /(?:^|,)\s*width\s*=\s*(\d+)/i.exec(gameContent || '');
    if (m) {
      // Classic fixed-width layout: start fitted to screen width
      const layoutWidth = parseInt(m[1], 10);
      const fit = Math.min(1, +(screenWidth() / layoutWidth).toFixed(4));
      lastFit = fit;
      return `width=${layoutWidth}, initial-scale=${fit}, minimum-scale=${fit}, maximum-scale=${MAX_SCALE}, user-scalable=yes`;
    }
    // Modern / device-width layout: keep it, just unlock the zoom range
    lastFit = null;
    return `width=device-width, initial-scale=1, minimum-scale=0.25, maximum-scale=${MAX_SCALE}, user-scalable=yes`;
  }

  function apply(force) {
    if (!meta || isDisabled()) return;
    const current = meta.getAttribute('content') || '';
    if (!force && current === applied) return;
    if (current !== applied) original = current; // game (layout.js) wrote a new value
    const next = buildContent(original);
    if (next === current) { applied = current; return; }
    applied = next;
    meta.setAttribute('content', next);
    console.log('[MobileZoom] viewport:', original, '->', next);
  }

  function init() {
    meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    apply(true);
    // layout.js changes the meta when "Układ gry" (classic/modern) is switched
    new MutationObserver(() => apply(false))
      .observe(meta, { attributes: true, attributeFilter: ['content'] });
    // Re-fit after rotation (classic layout only)
    window.addEventListener('orientationchange', () => setTimeout(() => {
      if (lastFit !== null) apply(true);
    }, 300));
  }

  window.KWS_MOBILE_ZOOM = {
    status() {
      return { mobile: isMobile, disabled: isDisabled(), original, applied, fit: lastFit, screen: screenWidth() };
    },
    disable() {
      try { localStorage.setItem(OFF_KEY, '1'); } catch (e) {}
      if (meta && original !== null) { applied = original; meta.setAttribute('content', original); }
    },
    enable() {
      try { localStorage.removeItem(OFF_KEY); } catch (e) {}
      apply(true);
    }
  };

  if (!isMobile) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
