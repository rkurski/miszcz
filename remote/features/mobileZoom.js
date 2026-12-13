/**
 * Mobile Zoom (Android APK / mobile browsers)
 *
 * The game's classic layout ships `<meta name="viewport" content="width=1600, initial-scale=1">`
 * (see the game's /js/layout.js). On a ~390px phone that opens a 1600px layout at 4x zoom, so the
 * player lands deep inside the page and has to pan around to reach anything. The login page uses
 * width=device-width, which is why it looks fine there.
 *
 * All this module does is change the STARTING scale so the layout fits the screen. Nothing else.
 *
 * Measured in the real APK WebView (Android 14 / Chromium 113, driven over CDP), because the two
 * earlier attempts at this guessed wrong:
 *
 *   - Pinch-zoom DOES work with the game's own viewport (scale 1 -> 0.25 out and back in). The
 *     game never locked zooming; it only started 4x too close.
 *   - With `width=1600, initial-scale=1` the player can zoom IN but NEVER back OUT: when only
 *     initial-scale is given, it also becomes the MINIMUM scale. That is the original bug -
 *     the page opens 4x too close and pinching out does nothing.
 *   - So minimum-scale must be written explicitly (0.25 = Chromium's floor, the whole 1600px
 *     layout on screen), otherwise the starting scale becomes a floor again.
 *   - `initial-scale` re-zooms a page that is already zoomed, so it can be applied after load -
 *     but only until the player pinches; after that Chromium keeps their zoom.
 *
 * Verified end state (Pixel 5, 393px): opens at 0.364 with the game's own menu column filling
 * the screen, pinches out to 0.25 (whole layout) and in to 5.
 *
 * Debug: KWS_MOBILE_ZOOM.status() / .set(scale) / .reset() / .disable() / .enable()
 */
(function () {
  'use strict';
  if (window.KWS_MOBILE_ZOOM) return;

  const OFF_KEY = 'kws_mobile_zoom_off';
  const SCALE_KEY = 'kws_zoom_scale';     // scale the player last pinched to, per layout width
  const MIN_SCALE = 0.25;                 // Chromium's floor for the scale limits
  const MAX_SCALE = 5;                    // Chromium's ceiling
  // The game centres its UI in a ~1062px column (#top_menu) inside the 1600px layout, so
  // fitting THAT - not the full 1600 - is what makes the game usable without panning.
  const CONTENT_WIDTH = 1080;

  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const vv = window.visualViewport || null;

  let meta = null;
  let gameContent = null;   // the viewport exactly as the game set it
  let applied = null;       // the last value WE wrote, to tell our edits from the game's
  let layoutWidth = 0;      // fixed layout width (classic = 1600); 0 = device-width layout
  let startScale = 1;       // what we asked the page to open at

  const isDisabled = () => {
    try { return localStorage.getItem(OFF_KEY) === '1'; } catch (e) { return false; }
  };

  const clamp = (s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

  /** Screen width in CSS px, orientation aware. */
  function screenWidth() {
    const portrait = window.matchMedia && window.matchMedia('(orientation: portrait)').matches;
    return portrait ? Math.min(screen.width, screen.height) : Math.max(screen.width, screen.height);
  }

  /** Scale at which the game's content column fills the screen - our default. */
  function fitScale() {
    if (!layoutWidth) return 1;
    return Math.min(1, clamp(+(screenWidth() / Math.min(CONTENT_WIDTH, layoutWidth)).toFixed(3)));
  }

  /** The zoom the player pinched to - only for this layout AND this screen width,
   *  so a portrait zoom is not restored into a landscape screen. */
  function rememberedScale() {
    try {
      const v = JSON.parse(localStorage.getItem(SCALE_KEY) || 'null');
      if (!v || v.w !== layoutWidth || v.sw !== screenWidth() || !(v.s > 0)) return null;
      return clamp(v.s);
    } catch (e) { return null; }
  }

  function remember(scale) {
    try {
      localStorage.setItem(SCALE_KEY, JSON.stringify({
        w: layoutWidth, sw: screenWidth(), s: +scale.toFixed(3)
      }));
    } catch (e) { /* ignore */ }
  }

  /**
   * Write the starting scale AND the zoom range. minimum-scale is the important part:
   * without it the starting scale doubles as the minimum and zooming out is dead.
   */
  function applyStart(scale) {
    if (!meta || !layoutWidth) return;
    startScale = clamp(scale);
    const next = 'width=' + layoutWidth + ', initial-scale=' + startScale +
      ', minimum-scale=' + MIN_SCALE + ', maximum-scale=' + MAX_SCALE;
    if (next === meta.getAttribute('content')) return;
    applied = next;
    meta.setAttribute('content', next);
    console.log('[MobileZoom] start scale', startScale, '(layout', layoutWidth, 'screen', screenWidth() + ')');
    centerOnContent();
  }

  /** The content column sits in the middle of the layout - look at it, not at the left edge. */
  function centerOnContent() {
    setTimeout(() => {
      const visible = (vv && vv.width) || window.innerWidth || layoutWidth;
      if (visible >= layoutWidth) return;
      window.scrollTo(Math.max(0, Math.round((layoutWidth - visible) / 2)), window.scrollY);
    }, 60);
  }

  /** Read what the game put in the meta, then set our starting scale on top of it. */
  function adopt(force) {
    if (!meta || isDisabled()) return;
    const current = meta.getAttribute('content') || '';
    if (!force && current === applied) return;        // our own write came back at us

    gameContent = current;
    const m = /(?:^|,)\s*width\s*=\s*(\d+)/i.exec(gameContent);
    layoutWidth = m ? parseInt(m[1], 10) : 0;

    // A device-width layout (the game's "modern" skin, the login page) already fits the
    // screen - leave it exactly as the game wrote it.
    if (!layoutWidth) {
      startScale = 1;
      console.log('[MobileZoom] device-width layout - leaving the viewport alone');
      return;
    }

    const saved = rememberedScale();
    applyStart(saved !== null ? saved : fitScale());
  }

  function init() {
    meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    adopt(true);

    // The game's layout.js rewrites the meta when the player switches "Układ gry"
    new MutationObserver(() => adopt(false))
      .observe(meta, { attributes: true, attributeFilter: ['content'] });

    // Remember where the player pinched to, so a reload doesn't throw their zoom away.
    if (vv) {
      let t = 0;
      vv.addEventListener('resize', () => {
        if (!layoutWidth || isDisabled()) return;
        clearTimeout(t);
        t = setTimeout(() => {
          // Only the player's own zoom is worth remembering - not the scale we just
          // applied ourselves (the keyboard opening also fires this event).
          if (Math.abs(vv.scale - startScale) < 0.02) return;
          remember(vv.scale);
        }, 400);
      });
    }

    // Re-fit after a rotation, unless the player has pinched to a zoom of their own.
    window.addEventListener('orientationchange', () => setTimeout(() => {
      if (!layoutWidth || isDisabled()) return;
      if (vv && Math.abs(vv.scale - startScale) > 0.02) return;   // their zoom, not ours
      applyStart(fitScale());
    }, 400));
  }

  window.KWS_MOBILE_ZOOM = {
    status() {
      return {
        mobile: isMobile, disabled: isDisabled(), layoutWidth: layoutWidth,
        fit: fitScale(), startScale: startScale, remembered: rememberedScale(),
        screen: screenWidth(), currentScale: vv ? +vv.scale.toFixed(3) : null,
        viewport: meta ? meta.getAttribute('content') : null
      };
    },
    /** Jump to a scale (1 = one CSS px per screen px). */
    set(s) { applyStart(parseFloat(s)); remember(startScale); return this.status(); },
    /** Back to fit-to-width, and forget the remembered zoom. */
    reset() {
      try { localStorage.removeItem(SCALE_KEY); } catch (e) {}
      applyStart(fitScale());
      return this.status();
    },
    disable() {
      try { localStorage.setItem(OFF_KEY, '1'); } catch (e) {}
      if (meta && gameContent) { applied = gameContent; meta.setAttribute('content', gameContent); }
    },
    enable() {
      try { localStorage.removeItem(OFF_KEY); } catch (e) {}
      adopt(true);
    }
  };

  if (!isMobile) return;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
