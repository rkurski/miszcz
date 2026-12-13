/**
 * ============================================================================
 * AFO - Reconnect Module
 * ============================================================================
 * 
 * Aggressive auto-reconnection:
 * - On main page: immediately tries to login if credentials exist
 * - On server page: monitors for disconnect and redirects to main page
 * - Always restores saved state after successful login
 * 
 * URL Structure:
 * - https://kosmiczni.pl/ - main/login page  
 * - https://s1.kosmiczni.pl/ - game on server 1 (s1-sXX)
 * 
 * ============================================================================
 */

const AFO_RECONNECT = {
  // ============================================
  // TIMING CONSTANTS (milliseconds)
  // ============================================
  TIMING: {
    CHECK_INTERVAL: 3000,         // How often to check connection (3s)
    INIT_DELAY: 2000,             // Initial delay before starting
    LOGIN_FORM_WAIT: 1000,        // Wait after filling login form
    LOGIN_SUBMIT_WAIT: 2500,      // Wait after submitting login
    LOGIN_PAGE_DELAY: 4000,       // Wait on login page before auto-fill (user reaction time)
    SERVER_SELECT_WAIT: 1500,     // Wait after selecting server
    CHAR_SELECT_DELAY: 5000,      // Wait BEFORE selecting character (user reaction time)
    CHAR_SELECT_WAIT: 2500,       // Wait after selecting character
    SCRIPTS_LOAD_WAIT: 5000,      // Wait for Gieniobot scripts to load
    GAME_READY_CHECK: 500,        // How often to check if GAME is ready
    MAX_WAIT: 60000,              // Max time to wait for any operation
    RETRY_DELAY: 3000             // Delay between retries
  },

  // State
  isInitialized: false,
  isProcessing: false,
  isReconnecting: false,        // true ONLY after disconnect redirect
  monitorRunning: false,
  targetServer: null,
  targetCharId: null,
  savedStateToRestore: null,

  // Page context
  isMainPage: false,
  isServerPage: false,
  currentServer: null,
  tabPin: null,

  // Last identity seen while logged in: {server, charId, login, at}.
  // Game client 2.9.x zeroes GAME.char_id/pid synchronously on every socket
  // loss (also inside its own beforeunload), so every disconnect/unload path
  // must use this instead of live GAME values.
  _identity: null,

  /** Live identity while logged in, otherwise the remembered one (or null). */
  getIdentity() {
    if (typeof GAME !== 'undefined' && GAME.server && GAME.char_id > 0) {
      return { server: GAME.server, charId: GAME.char_id, login: GAME.login || null, at: Date.now() };
    }
    return this._identity;
  },

  /**
   * Called from the monitor tick. Remember who we are while logged in; forget
   * it only on a deliberate character change (char_id gone while the link is
   * healthy and no link event happened recently).
   */
  _trackIdentity(linkDown, now) {
    if (typeof GAME === 'undefined') return;
    if (GAME.server && GAME.char_id > 0) {
      this._identity = { server: GAME.server, charId: GAME.char_id, login: GAME.login || null, at: now };
      return;
    }
    const recentLink = this._lastLinkEventAt && (now - this._lastLinkEventAt) < 120000;
    if (this._identity && !linkDown && !recentLink && GAME.pid > 0) {
      console.log('[AFO_RECONNECT] Character deselected manually - forgetting identity', this._identity.charId);
      this._identity = null;
    }
  },

  // ============================================
  // TAB PIN - which server THIS window belongs to
  // ============================================
  //
  // chrome.storage.local is shared by EVERY window of the profile, incognito
  // included. With a single global 'afo_reconnect_target' key a second window
  // (e.g. s1 in incognito) could overwrite the target of the first (s20)
  // between its save and its read - the s20 window then logged into s1 and
  // looped there forever. Two stores give us the isolation chrome.storage
  // cannot:
  //   window.name - per TAB, survives same-site navigation
  //                 (s20.kosmiczni.pl -> kosmiczni.pl -> s20.kosmiczni.pl).
  //                 Chrome only clears it on cross-SITE navigation, which
  //                 never happens in this flow. Nothing in the game client
  //                 uses window.name, so we own it.
  //   cookie on '.kosmiczni.pl' - per PROFILE (incognito has its own jar),
  //                 readable from every subdomain. Fallback for when
  //                 window.name is lost (restored tab, bookmark, new tab).
  // Both are written together; window.name wins on read. On a server page the
  // URL is ground truth and the cookie is ignored, so two tabs in the same
  // profile can never steal each other's server.

  PIN_TAG: 'afo_pin=',
  PIN_COOKIE: 'afo_pin',
  PIN_TTL: 30 * 60,         // cookie lifetime in seconds - a stale pin must expire
  MAX_SERVER_FIXES: 3,      // wrong-server corrections allowed per tab
  MAX_LOGIN_ROUNDS: 12,     // main-page login rounds before giving up (per tab)

  /**
   * @param {boolean} [allowCookie=true] - false on server pages, where the URL
   *        is authoritative and the (profile-wide) cookie could belong to
   *        another tab.
   */
  _readPin(allowCookie) {
    const name = window.name || '';
    if (name.startsWith(this.PIN_TAG)) {
      const pin = this._parsePin(name.slice(this.PIN_TAG.length));
      if (pin) return pin;
    }

    if (allowCookie === false) return null;

    try {
      const m = document.cookie.match(/(?:^|;\s*)afo_pin=([^;]*)/);
      if (m) {
        const pin = this._parsePin(m[1]);
        // Re-seed window.name so further reads in this tab are tab-scoped again
        if (pin) return this._writePin(pin.server, pin.charId, pin);
      }
    } catch (e) { /* cookies may be blocked */ }

    return null;
  },

  _parsePin(raw) {
    if (!raw) return null;
    try {
      const pin = JSON.parse(decodeURIComponent(raw));
      return (pin && pin.server) ? pin : null;
    } catch (e) {
      return null;
    }
  },

  /** @param {Object} [extra] - carried-over counters ({fixes, tries}) */
  _writePin(server, charId, extra) {
    if (!server) return null;

    const pin = {
      fixes: (extra && extra.fixes) || 0,
      tries: (extra && extra.tries) || 0,
      server: parseInt(server),
      charId: charId ? parseInt(charId) : null,
      at: Date.now()
    };

    const raw = encodeURIComponent(JSON.stringify(pin));
    try { window.name = this.PIN_TAG + raw; } catch (e) { /* ignore */ }
    try {
      document.cookie = this.PIN_COOKIE + '=' + raw +
        '; domain=.kosmiczni.pl; path=/; max-age=' + this.PIN_TTL + '; SameSite=Lax';
    } catch (e) { /* ignore */ }

    return pin;
  },

  _clearPin() {
    try { if ((window.name || '').startsWith(this.PIN_TAG)) window.name = ''; } catch (e) { /* ignore */ }
    try {
      document.cookie = this.PIN_COOKIE + '=; domain=.kosmiczni.pl; path=/; max-age=0; SameSite=Lax';
    } catch (e) { /* ignore */ }
    this.tabPin = null;
  },

  // ============================================
  // MANUAL SERVER SWITCH - the player left on purpose
  // ============================================
  //
  // Without this, every unload of a server page (beforeunload) saved a
  // reconnect target + pin for that server. A player switching s1 -> s20 by
  // hand (in-game server select, "Wyloguj", or server select on the main
  // page) was then dragged back to s1: the main page auto-logged into s1
  // within 4s, and an arrival on s20 was "corrected" back to s1.
  // Only TRUSTED (real user) events count - our own selectServer() dispatches
  // synthetic events.

  MANUAL_COOKIE: 'afo_manual',
  MANUAL_TTL: 10 * 60,

  _hasManualFlag() {
    try { return /(?:^|;\s*)afo_manual=1/.test(document.cookie); } catch (e) { return false; }
  },

  _clearManualFlag() {
    try {
      document.cookie = this.MANUAL_COOKIE + '=; domain=.kosmiczni.pl; path=/; max-age=0; SameSite=Lax';
    } catch (e) { /* ignore */ }
  },

  /**
   * @param {number|null} fromServer - server whose pending reconnect is dropped
   * @param {number|null} toServer - server the player chose (null = logout)
   */
  _markManualSwitch(fromServer, toServer, why) {
    window.__afoManualLeave = true;
    this._userAborted = true;
    this.isReconnecting = false;
    this.targetServer = toServer || null;
    this.targetCharId = null;
    this.savedStateToRestore = null;
    console.log('[AFO_RECONNECT] Manual server switch (' + why + '): s' + fromServer + ' -> '
      + (toServer ? 's' + toServer : 'logout') + ' - dropping auto-reconnect for this tab');

    // Synchronous parts first - the game navigates right after this event
    if (toServer) this.tabPin = this._writePin(toServer, null, null);
    else this._clearPin();
    try {
      document.cookie = this.MANUAL_COOKIE + '=1; domain=.kosmiczni.pl; path=/; max-age='
        + this.MANUAL_TTL + '; SameSite=Lax';
    } catch (e) { /* ignore */ }

    if (fromServer && fromServer !== toServer && typeof AFO_STORAGE !== 'undefined') {
      try { AFO_STORAGE.remove(this._targetKey(fromServer)); } catch (e) { /* ignore */ }
    }
    this._showStatus(toServer
      ? 'Ręczna zmiana serwera na s' + toServer + ' — auto-reconnect przepięty'
      : 'Wylogowano ręcznie — auto-reconnect wyłączony dla tej karty');
  },

  _bindManualIntent() {
    if (this._manualBound) return;
    this._manualBound = true;

    if (this.isServerPage) {
      // In-game server select (game: location = main_page + '/login/' + val)
      document.addEventListener('change', (e) => {
        if (!e.isTrusted || !e.target || e.target.id !== 'available_servers') return;
        const to = parseInt(e.target.value);
        if (to && to !== this.currentServer) this._markManualSwitch(this.currentServer, to, 'wybór serwera w grze');
      }, true);
      // "Wyloguj" (also the logout button in game error dialogs)
      document.addEventListener('click', (e) => {
        if (!e.isTrusted || !e.target || !e.target.closest) return;
        if (e.target.closest('[data-option="logout"]')) {
          this._markManualSwitch(this.currentServer, null, 'wylogowanie');
        }
      }, true);
    }

    if (this.isMainPage) {
      const pinned = () => (this.tabPin ? this.tabPin.server : this.targetServer);
      // Touching the server select area = the player is choosing by hand: stop the
      // auto-login countdown immediately, before it navigates somewhere else.
      const onTouch = (e) => {
        if (!e.isTrusted || !e.target || !e.target.closest) return;
        if (!e.target.closest('#logged_id, #server_choose, #cg_login_button2')) return;
        if (this.isReconnecting && !this._userAborted) {
          this._userAborted = true;
          console.log('[AFO_RECONNECT] User touched server select - auto-login paused');
          this._showStatus('Auto-reconnect wstrzymany — wybierasz serwer ręcznie');
        }
      };
      document.addEventListener('pointerdown', onTouch, true);
      document.addEventListener('touchstart', onTouch, { capture: true, passive: true });

      const onChoose = () => {
        const sel = document.getElementById('server_choose');
        const to = sel ? parseInt(sel.value) : null;
        if (!to) return;
        const from = pinned();
        if (from !== to) this._markManualSwitch(from, to, 'wybór serwera na stronie głównej');
      };
      document.addEventListener('change', (e) => {
        if (e.isTrusted && e.target && e.target.id === 'server_choose') onChoose();
      }, true);
      document.addEventListener('click', (e) => {
        if (e.isTrusted && e.target && e.target.id === 'cg_login_button2') onChoose();
      }, true);
    }
  },

  /** Pin this tab, keeping the counters when the server doesn't change. */
  _pinTab(server, charId) {
    const prev = this._readPin(false);
    const same = prev && prev.server === parseInt(server);
    this.tabPin = this._writePin(server, charId || (same ? prev.charId : null), same ? prev : null);
    return this.tabPin;
  },

  /** Per-server storage key so windows on different servers never collide. */
  _targetKey(server) {
    return 'afo_reconnect_target_s' + server;
  },

  /** Is a reconnect for this server still unfinished (target saved, not consumed)? */
  async _hasPendingTarget(server) {
    if (typeof AFO_STORAGE === 'undefined' || !server) return false;
    try {
      const key = this._targetKey(server);
      const res = await AFO_STORAGE.get(key);
      return !!(res[key] && res[key].server);
    } catch (e) {
      return false;
    }
  },

  // ============================================
  // INITIALIZATION
  // ============================================

  init() {
    if (this.isInitialized) return;
    this.isInitialized = true;

    console.log('[AFO_RECONNECT] Initializing...');

    // Detect page context
    this.detectPageContext();
    this._bindManualIntent();

    // Start after brief delay to let page load
    setTimeout(() => {
      this.start();
    }, this.TIMING.INIT_DELAY);
  },

  detectPageContext() {
    const hostname = window.location.hostname;
    console.log('[AFO_RECONNECT] Hostname:', hostname);

    this.isMainPage = hostname === 'kosmiczni.pl' || hostname === 'www.kosmiczni.pl';
    this.isServerPage = /^s\d+\.kosmiczni\.pl$/.test(hostname);

    if (this.isServerPage) {
      const match = hostname.match(/^s(\d+)\./);
      this.currentServer = match ? parseInt(match[1]) : null;

      // First time this tab sees a server page: pin it from the URL. If a pin
      // already exists we leave it alone - a mismatch means we landed on the
      // wrong server and start() sends us back.
      // Same when the player just switched servers by hand (afo_manual cookie):
      // they came here on purpose, so this tab now belongs to this server.
      if (this.currentServer && (!this._readPin(false) || this._hasManualFlag())) {
        this._pinTab(this.currentServer, null);
      }
    }

    this.tabPin = this._readPin(!this.isServerPage);

    console.log('[AFO_RECONNECT] Context:', {
      isMainPage: this.isMainPage,
      isServerPage: this.isServerPage,
      currentServer: this.currentServer,
      pinnedServer: this.tabPin ? this.tabPin.server : null
    });
  },

  async start() {
    console.log('[AFO_RECONNECT] Starting...');

    try {
      // Auth/session-error page detection. The game may serve this either at a
      // non-root path (e.g. /auth?sid=) OR at '/' with only an error message.
      // Detect by BOTH pathname and DOM content so we never get stuck here.
      if (this.isServerPage && (window.location.pathname !== '/' || this.isAuthErrorPage())) {
        console.log('[AFO_RECONNECT] Non-game/auth-error page detected on server (path:', window.location.pathname, ', authError:', this.isAuthErrorPage(), ') - recovering...');
        if (!this.targetServer) this.targetServer = this.currentServer;
        await this.recoverFromAuthError();
        return;
      }

      // Wrong server for this tab: the game dropped us somewhere other than
      // where this window was playing. Only correct it while a reconnect for
      // the pinned server is still pending - otherwise the user simply switched
      // servers in this tab by hand and must not be dragged back.
      if (this.isServerPage && this.tabPin && this.currentServer &&
          this.tabPin.server !== this.currentServer && !this._hasManualFlag() &&
          await this._hasPendingTarget(this.tabPin.server)) {
        if (await this.returnToPinnedServer()) return;
      }

      // Arrived on a server after a manual switch - the flag has done its job
      if (this.isServerPage) this._clearManualFlag();

      // Load reconnect target from chrome.storage (survives cross-subdomain redirect)
      await this.loadReconnectTarget();

      // Load credentials
      const creds = await this.getCredentials();
      if (!creds) {
        console.log('[AFO_RECONNECT] No credentials saved, passive mode');
        // Still monitor for disconnect on server page
        if (this.isServerPage) {
          this.startDisconnectMonitor();
        }
        return;
      }

      // On server page: set targetServer from URL if not already set
      if (this.isServerPage && this.currentServer && !this.targetServer) {
        this.targetServer = this.currentServer;
      }

      // Load saved state (on server page always, on main page only when reconnecting)
      if (this.isServerPage || this.isReconnecting) {
        await this.loadSavedState();
      }

      // MAIN PAGE: Auto-login when reconnecting or when recent state exists
      if (this.isMainPage) {
        if (this.isReconnecting) {
          console.log('[AFO_RECONNECT] On main page, reconnect mode - initiating login...');
          await this.handleMainPage(creds);
        } else {
          // Infer reconnect from recent saved state (catches server restart redirects
          // where disconnect monitor didn't have time to save reconnect target).
          // Not after a manual logout/switch - the fresh state is from leaving on purpose.
          const inferred = !this._hasManualFlag() && await this.inferReconnectFromState();
          if (inferred) {
            console.log('[AFO_RECONNECT] On main page, inferred reconnect from recent state - initiating login...');
            this.isReconnecting = true;
            await this.handleMainPage(creds);
          } else {
            console.log('[AFO_RECONNECT] On main page, normal mode - not auto-logging in');
          }
        }
      }

      // SERVER PAGE: Always handle (monitor + auto-select if saved state exists)
      if (this.isServerPage) {
        await this.handleServerPage(creds);
      }
    } catch (error) {
      console.error('[AFO_RECONNECT] start() failed:', error, '- retrying in 5s...');
      this.isInitialized = false;
      this.isProcessing = false;
      setTimeout(() => {
        this.init();
      }, 5000);
    }
  },

  async loadReconnectTarget() {
    if (typeof AFO_STORAGE === 'undefined') return;

    // Which server's target may this window consume? The URL on a server page,
    // the tab pin otherwise. NEVER "whatever happens to be in storage" - that
    // area is shared with every other window of the profile, incognito included.
    const server = this.isServerPage
      ? this.currentServer
      : (this.tabPin ? this.tabPin.server : null);

    if (!server) {
      console.log('[AFO_RECONNECT] No server pinned to this tab - not consuming any reconnect target');
      return;
    }

    try {
      const key = this._targetKey(server);
      const result = await AFO_STORAGE.get(key);
      let target = result[key];

      // Legacy single-key target (pre per-server keys). Consume only if it's ours.
      if (!target) {
        const legacy = (await AFO_STORAGE.get('afo_reconnect_target'))['afo_reconnect_target'];
        if (legacy && parseInt(legacy.server) === server) {
          target = legacy;
          await AFO_STORAGE.remove('afo_reconnect_target');
        }
      }

      if (target && target.server) {
        this.targetServer = parseInt(target.server);
        this.targetCharId = target.charId ? parseInt(target.charId) : null;
        this.isReconnecting = true;
        console.log('[AFO_RECONNECT] Loaded reconnect target (reconnect mode):', this.targetServer, this.targetCharId);

        // Only clear on server page (where we consume it).
        // On main page we keep it so the flag survives the redirect to server page.
        if (this.isServerPage) {
          await AFO_STORAGE.remove(key);
        }
      }
    } catch (e) {
      console.error('[AFO_RECONNECT] Error loading reconnect target:', e);
    }
  },

  // ============================================
  // MAIN PAGE HANDLER
  // ============================================

  async handleMainPage(creds) {
    if (this.isProcessing) return;
    this.isProcessing = true;

    // Persistent per-tab round counter. A bounce back to the main page reloads
    // the whole document, so an in-memory counter restarts at 0 every time and
    // never trips - the login -> server-select -> main-page loop could spin for
    // hours. The pin survives navigation, so the count does too.
    if (this.tabPin) {
      const tries = (this.tabPin.tries || 0) + 1;
      this.tabPin = this._writePin(this.tabPin.server, this.tabPin.charId,
        { fixes: this.tabPin.fixes, tries: tries });

      // NEVER hard-stop here. An unattended bot that gives up with "log in
      // manually" is a bot that stands AFK for days. A real login loop is made
      // harmless by the capped backoff below (max 120s per round), not by quitting.
      if (tries > this.MAX_LOGIN_ROUNDS) {
        console.warn('[AFO_RECONNECT] Login loop: ' + tries + ' rounds on the main page for s'
          + this.tabPin.server + ' - still retrying with max backoff');
      }

      // Progressive backoff once we're clearly bouncing (10s, 20s, 40s ... 120s)
      if (tries > 3) {
        const backoff = Math.min(120000, 10000 * Math.pow(2, tries - 4));
        console.warn('[AFO_RECONNECT] Main-page round ' + tries + ' - backing off '
          + Math.round(backoff / 1000) + 's before retrying login');
        this._showStatus('Logowanie nie przechodzi (próba ' + tries + ') — czekam '
          + Math.round(backoff / 1000) + 's...');
        await this.sleep(backoff);
      }
    }

    try {
      // Wait for page to be ready + give user time to react
      this._showStatus('Strona główna — auto-logowanie za chwilę...');
      await this.sleep(this.TIMING.LOGIN_PAGE_DELAY);

      // Retry login form detection (DOM may not be ready on mobile)
      const MAX_LOGIN_ATTEMPTS = 8;
      let loginDone = false;

      for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) {
        if (this.needsCredentialsLogin()) {
          this._showStatus('Wpisuję login i hasło (próba ' + (i + 1) + ')...');
          await this.fillCredentials(creds);
          await this.sleep(this.TIMING.LOGIN_SUBMIT_WAIT);
          loginDone = true;
          break;
        }

        // Already past login (server select visible or redirected)?
        if (this.needsServerSelect()) {
          loginDone = true;
          break;
        }

        console.log('[AFO_RECONNECT] Main page: waiting for login form (attempt ' + (i + 1) + '/' + MAX_LOGIN_ATTEMPTS + ')...');
        await this.sleep(2000);
      }

      if (!loginDone) {
        console.warn('[AFO_RECONNECT] Login form not found after ' + MAX_LOGIN_ATTEMPTS + ' attempts');
      }

      // Retry server select detection / proceed to server.
      const MAX_SERVER_ATTEMPTS = 8;
      for (let i = 0; i < MAX_SERVER_ATTEMPTS; i++) {
        if (this._userAborted) {
          console.log('[AFO_RECONNECT] Main page: user is choosing the server by hand - auto-login stopped');
          return;
        }
        // Check if we've already been redirected (no longer on main page)
        if (window.location.hostname !== 'kosmiczni.pl' && window.location.hostname !== 'www.kosmiczni.pl') {
          console.log('[AFO_RECONNECT] Already redirected to', window.location.hostname);
          return;
        }

        const serverSelectVisible = this.needsServerSelect();

        // Wrong-account guard: the shared-IP glitch sometimes auto-logs a DIFFERENT
        // account. If the shown login (#logged_login) mismatches our credentials,
        // log out and re-login as the correct account before selecting a server.
        if (serverSelectVisible) {
          const loggedLogin = (document.getElementById('logged_login')?.innerText || '').trim();
          if (loggedLogin && creds.login && loggedLogin.toLowerCase() !== creds.login.toLowerCase()) {
            console.warn('[AFO_RECONNECT] Wrong account on server-select: logged="' + loggedLogin + '" expected="' + creds.login + '"');
            await this.handleWrongAccount(creds);
            continue; // re-evaluate fresh (login/server-select for the correct account)
          }
        }

        // Proceed to the target server once login has been submitted. Prefer the
        // detected server-select, but after a couple of attempts fall back anyway:
        // on mobile #logged_id/#server_choose detection (needsServerSelect) is
        // unreliable, so we go DOM-independent. selectServer() clicks the select if
        // present, otherwise navigates directly to main_page/login/<server> (exactly
        // what the game does on server select — see bigcode.html).
        if (this.targetServer && loginDone && (serverSelectVisible || i >= 2)) {
          this._showStatus('Wchodzę na serwer ' + this.targetServer + (serverSelectVisible ? ' (select)' : ' (bezpośrednio)') + '...');
          await this.selectServer(this.targetServer);
          // selectServer navigates away; if for some reason it didn't, the loop/retry continues
          if (window.location.hostname !== 'kosmiczni.pl' && window.location.hostname !== 'www.kosmiczni.pl') return;
        }

        console.log('[AFO_RECONNECT] Main page: waiting for server (attempt ' + (i + 1) + '/' + MAX_SERVER_ATTEMPTS + ', targetServer=' + this.targetServer + ', serverSelect=' + serverSelectVisible + ', loginForm=' + this.needsCredentialsLogin() + ')...');
        await this.sleep(2000);
      }

      // Last resort: logged in but never managed to leave the main page — force a
      // direct navigation to the target server (covers mobile edge cases entirely).
      if (this.targetServer && loginDone && !this._userAborted &&
        (window.location.hostname === 'kosmiczni.pl' || window.location.hostname === 'www.kosmiczni.pl')) {
        this._showStatus('Wybór serwera nie wykryty — wchodzę bezpośrednio na /login/' + this.targetServer);
        window.location.href = 'https://kosmiczni.pl/login/' + this.targetServer;
        return;
      }

      // Not found - fall through to retry below
      console.warn('[AFO_RECONNECT] Server select not found after ' + MAX_SERVER_ATTEMPTS + ' attempts');

    } catch (error) {
      console.error('[AFO_RECONNECT] Main page error:', error);
    } finally {
      this.isProcessing = false;
    }

    // Error/broken page served at kosmiczni.pl '/' (e.g. mid-restart): no login
    // form and no server select will EVER appear, so the retry loop below would
    // spin forever. After 2 rounds on a detected error page (or 4 rounds on any
    // page) force a fresh reload behind the loop-guard backoff.
    this._mainPageRounds = (this._mainPageRounds || 0) + 1;
    const looksBroken = this._mainPageLooksBroken();
    if ((this._mainPageRounds >= 2 && looksBroken) || this._mainPageRounds >= 4) {
      const backoff = await this.registerReconnectAttempt();
      this._showStatus('Strona główna bez formularza (błąd serwera?) — przeładowuję'
        + (backoff > 0 ? ' za ' + Math.round(backoff / 1000) + 's' : '') + '...');
      console.warn('[AFO_RECONNECT] Main page stuck (round ' + this._mainPageRounds
        + ', errorPage=' + looksBroken + ') - reloading' + (backoff > 0 ? ' after ' + backoff + 'ms backoff' : ''));
      await this.sleep(backoff > 0 ? backoff : 5000);
      window.location.href = 'https://kosmiczni.pl/';
      return;
    }

    // Never give up - retry after delay (both "not found" and error paths end up here)
    if (this._userAborted) return;
    console.log('[AFO_RECONNECT] Retrying main page login in 15s...');
    await this.sleep(15000);
    if (this._userAborted) return;
    return this.handleMainPage(creds);
  },

  // ============================================
  // SERVER PAGE HANDLER  
  // ============================================

  async handleServerPage(creds, _attempt) {
    // Track attempts to prevent infinite loop
    if (_attempt === undefined) _attempt = 0;
    const MAX_ATTEMPTS = 60; // max ~3 minutes of retrying (60 * 3s)

    console.log('[AFO_RECONNECT] handleServerPage attempt ' + (_attempt + 1) + '/' + MAX_ATTEMPTS + ' (reconnecting:', this.isReconnecting, ')');

    if (_attempt >= MAX_ATTEMPTS) {
      // Do NOT give up: a page where GAME never becomes ready / logged in would
      // otherwise sit here forever (the disconnect monitor cannot fire without a
      // char_id ever being seen). Treat it like the auth-error page: this is the
      // same proven path used when #game_win is missing (save target, backoff via
      // the per-server loop guard, back to the main page, re-login).
      console.error('[AFO_RECONNECT] handleServerPage: max attempts reached (' + MAX_ATTEMPTS + ') - recovering via main page. GAME state:',
        typeof GAME !== 'undefined' ? { pid: GAME.pid, char_id: GAME.char_id, is_disconnected: GAME.is_disconnected } : 'GAME undefined');
      await this.recoverFromAuthError();
      return;
    }

    // Start disconnect monitor immediately (always, regardless of reconnect mode)
    this.startDisconnectMonitor();

    // FAST PATH: auth/session-error page (detected by content) — recover instantly
    // instead of waiting 30s for a GAME that will never load.
    if (this.isAuthErrorPage()) {
      console.log('[AFO_RECONNECT] Auth/error page detected by content in handleServerPage — recovering...');
      await this.recoverFromAuthError();
      return;
    }

    // Wait for GAME to be available (longer timeout for mobile)
    this._showStatus('Serwer ' + this.currentServer + ' — czekam na załadowanie gry...');
    const waitStart = Date.now();
    const gameReady = await this.waitForGame(30000);

    if (!gameReady) {
      // Check if this is actually the game page or a server-rendered error/auth page
      // #game_win is in the static HTML of the game client (bigcode.html line 31), always present
      // On auth error pages (e.g. session expired after server restart) it does NOT exist
      const hasGameStructure = document.getElementById('game_win');

      if (!hasGameStructure) {
        // Not the game page - likely auth error or session expired page
        console.log('[AFO_RECONNECT] No #game_win after 30s - treating as auth/error page. Recovering...');
        await this.recoverFromAuthError();
        return;
      }

      // Game page structure exists but GAME JS not loaded yet. A healthy page
      // defines GAME within seconds; 30s already covers slow mobile. Each round
      // here costs ~33s, so cap it separately (~300s total) - waiting out the
      // shared MAX_ATTEMPTS would mean half an hour on a dead page.
      const MAX_NO_GAME_ROUNDS = 9;
      if (_attempt + 1 >= MAX_NO_GAME_ROUNDS) {
        console.error('[AFO_RECONNECT] GAME still undefined after ' + MAX_NO_GAME_ROUNDS + ' rounds (~300s) - recovering via main page');
        await this.recoverFromAuthError();
        return;
      }
      console.warn('[AFO_RECONNECT] GAME not available after 30s (game structure present, JS still loading). Retrying...');
      await this.sleep(3000);
      return this.handleServerPage(creds, _attempt + 1);
    }

    console.log('[AFO_RECONNECT] GAME ready after ' + (Date.now() - waitStart) + 'ms');

    // Check if disconnected (GAME exists but connection lost)
    if (this.isDisconnected()) {
      if (this.savedStateToRestore) {
        // We have saved state - initiate reconnect regardless of isReconnecting flag
        console.log('[AFO_RECONNECT] Disconnected on server page with saved state, redirecting...');
        await this.saveReconnectTarget();
        window.location.href = 'https://kosmiczni.pl/';
      } else {
        console.log('[AFO_RECONNECT] Disconnected, no saved state - monitor will handle future disconnects');
      }
      return;
    }

    // Check if on character select
    if (this.isCharacterSelectScreen()) {
      if (!this.isReconnecting) {
        console.log('[AFO_RECONNECT] On character select, not reconnecting - skipping auto-select and restore');
        this.savedStateToRestore = null;
        return;
      }

      if (!this.savedStateToRestore && !this.targetCharId) {
        console.log('[AFO_RECONNECT] On character select, no saved state and no target char - skipping auto-select');
        return;
      }
      if (!this.savedStateToRestore) {
        // Still put the character back in game - an AFK bot parked on character
        // select is useless. restoreState() below is a no-op without a state.
        console.log('[AFO_RECONNECT] On character select, no saved state - selecting char ' + this.targetCharId + ' anyway');
      }

      if (this.currentServer !== this.targetServer) {
        console.log('[AFO_RECONNECT] Server mismatch! Current:', this.currentServer, 'Target:', this.targetServer, '- skipping auto-select');
        this.savedStateToRestore = null;
        return;
      }

      // Give user time to manually select a different character
      this._showStatus('Wybór postaci — auto-wybór postaci ' + this.targetCharId + ' za ' + Math.round(this.TIMING.CHAR_SELECT_DELAY / 1000) + 's...');
      await this.sleep(this.TIMING.CHAR_SELECT_DELAY);

      // Re-check: user might have selected a character manually during the delay
      if (this.isFullyLoggedIn()) {
        console.log('[AFO_RECONNECT] User already logged in during wait - checking if state should be restored');
        if (GAME.char_id == this.targetCharId && GAME.server == this.targetServer) {
          await this.restoreState();
        } else {
          console.log('[AFO_RECONNECT] User chose different character (', GAME.char_id, ') than target (', this.targetCharId, ') - skipping restore');
          this.savedStateToRestore = null;
        }
        return;
      }

      // Still on char select - auto-select the target character (or wait for manual selection)
      if (this.isCharacterSelectScreen()) {
        if (this.targetCharId) {
          console.log('[AFO_RECONNECT] Auto-selecting character', this.targetCharId);
        } else {
          console.log('[AFO_RECONNECT] No target charId, waiting for manual character selection...');
        }
        await this.selectCharacter(this.targetCharId);

        // Wait for login (manual or auto)
        if (!this.isFullyLoggedIn()) {
          console.log('[AFO_RECONNECT] Waiting for full login...');
          await this.waitForFullyLoggedIn(60000);
        }

        // Go to map first to avoid GAME.mapCharMove errors
        console.log('[AFO_RECONNECT] Waiting 2s then going to map...');
        await this.sleep(2000);
        if (typeof GAME !== 'undefined' && GAME.page_switch) {
          GAME.page_switch('game_map');
          console.log('[AFO_RECONNECT] Switched to game_map');
          await this.sleep(1000);
        }

        await this.restoreState();
        return;
      }

      return;
    }

    // Check if fully logged in
    if (this.isFullyLoggedIn()) {
      console.log('[AFO_RECONNECT] Already logged in (char_id:', GAME.char_id, 'server:', GAME.server, 'login:', GAME.login, ')');
      // Confirmed logged in → reset the auth-error loop guard and re-pin this
      // tab to where we actually ended up, with both loop counters cleared.
      this.clearReconnectAttempts();
      this.tabPin = this._writePin(GAME.server, GAME.char_id, null);
      if (this.savedStateToRestore && this.isReconnecting) {
        // Validate server/char match before restoring
        if (GAME.char_id == this.targetCharId && GAME.server == this.targetServer) {
          await this.restoreState();
        } else {
          console.log('[AFO_RECONNECT] Logged in but server/char mismatch - skipping restore. Current:', GAME.server + '/' + GAME.char_id, 'Target:', this.targetServer + '/' + this.targetCharId);
          this.savedStateToRestore = null;
        }
      } else if (this.savedStateToRestore && !this.isReconnecting) {
        console.log('[AFO_RECONNECT] Already logged in, but not reconnecting - skipping restore');
        this.savedStateToRestore = null;
      }
      return;
    }

    // Otherwise wait and check again (GAME exists but not fully logged in yet)
    console.log('[AFO_RECONNECT] GAME exists but not fully logged in yet, retrying in 3s...',
      { pid: GAME.pid, char_id: GAME.char_id, is_disconnected: GAME.is_disconnected });
    await this.sleep(3000);
    return this.handleServerPage(creds, _attempt + 1);
  },

  // ============================================
  // DISCONNECT MONITOR
  // ============================================

  startDisconnectMonitor() {
    if (this.monitorRunning) {
      console.log('[AFO_RECONNECT] Monitor already running');
      return;
    }

    this.monitorRunning = true;
    console.log('[AFO_RECONNECT] 🔴 Starting disconnect monitor (interval: ' + this.TIMING.CHECK_INTERVAL + 'ms)');

    // Store interval ID to allow cleanup
    this.monitorIntervalId = setInterval(() => {
      if (this.isProcessing) return;
      // Page is going away (F5 / our own redirect): the game already tore the
      // socket down in its beforeunload - that is not a disconnect to handle.
      if (window.__afoUnloading) return;

      // Keep the pin cookie alive during long sessions (window.name never
      // expires, the cookie does - and the cookie is what survives a tab that
      // gets restored or reopened).
      if (this.isServerPage && typeof GAME !== 'undefined' && GAME.server && GAME.char_id &&
          Date.now() - ((this.tabPin && this.tabPin.at) || 0) > 5 * 60 * 1000) {
        this._pinTab(GAME.server, GAME.char_id);
      }

      // Check GAME.is_disconnected - most reliable
      if (typeof GAME !== 'undefined') {
        if (GAME.is_disconnected > 0) {
          console.log('[AFO_RECONNECT] 🔴 Disconnect detected: GAME.is_disconnected =', GAME.is_disconnected);
          this.handleDisconnect();
          return;
        }

        // GAME.pid === 0 means disconnected (but we had char_id before)
        if (GAME.pid === 0 && GAME.char_id > 0) {
          console.log('[AFO_RECONNECT] 🔴 Disconnect detected: GAME.pid = 0');
          this.handleDisconnect();
          return;
        }
      }

      // Check for disconnect message
      const komCon = document.getElementById('kom_con');
      if (komCon && komCon.innerText.includes('Rozłączono z serwerem!')) {
        console.log('[AFO_RECONNECT] 🔴 Disconnect detected: message visible');
        this.handleDisconnect();
        return;
      }

      // Check for hidden game window (only if we have char_id)
      const gameWin = document.querySelector('#game_win');
      if (gameWin && gameWin.style.display === 'none') {
        if (typeof GAME !== 'undefined' && GAME.char_id > 0) {
          console.log('[AFO_RECONNECT] 🔴 Disconnect detected: #game_win hidden');
          this.handleDisconnect();
          return;
        }
      }

      // New game client (2.8.129+, js/connection-recovery.js): on socket loss the game
      // zeroes pid AND char_id together (so the checks above never fire), hides #game_win,
      // shows #connection_notice and gives up after 30 s ("Połączenie zakończone. Odśwież
      // stronę..."). After a successful internal reconnect it drops the player to character
      // select (char_id=0). GAME.is_disconnected is never set anymore.
      if (typeof GAME !== 'undefined') {
        const now = Date.now();
        if (GAME.char_id > 0) this._sawCharId = true;

        let canSend = true;
        try {
          if (GAME.connectionRecovery && typeof GAME.connectionRecovery.canSend === 'function') {
            canSend = !!GAME.connectionRecovery.canSend();
          }
        } catch (e) { canSend = true; }
        const socketDown = !!(GAME.socket && GAME.socket.connected === false);
        const linkDown = socketDown || !canSend;

        const notice = document.getElementById('connection_notice');
        if (linkDown || notice) this._lastLinkEventAt = now;
        this._trackIdentity(linkDown, now);

        // Terminal notice only - the retrying one also has an "Odśwież / Reload" button
        if (notice && /Połączenie zakończone|zalogować się ponownie/i.test(notice.textContent || '')) {
          console.log('[AFO_RECONNECT] 🔴 Disconnect detected: terminal #connection_notice');
          this.handleDisconnect('gra zakończyła połączenie');
          return;
        }

        if (linkDown && this._sawCharId) {
          if (!this._noSendSince) this._noSendSince = now;
          else if (now - this._noSendSince > 35000) {
            console.log('[AFO_RECONNECT] 🔴 Disconnect detected: canSend()=false / socket down for >35s');
            this._noSendSince = 0;
            this.handleDisconnect('brak połączenia >35s');
            return;
          }
        } else {
          this._noSendSince = 0;
        }

        // char_id lost shortly after a link event = game-side reconnect dumped us on char select
        // (a manual "Zmień postać" has no preceding link event and is left alone)
        if (this._sawCharId && GAME.char_id === 0 && !linkDown &&
            this._lastLinkEventAt && (now - this._lastLinkEventAt) < 120000) {
          if (!this._charLostSince) this._charLostSince = now;
          else if (now - this._charLostSince > 8000) {
            console.log('[AFO_RECONNECT] 🔴 Disconnect detected: char_id lost after game-side reconnect');
            this._charLostSince = 0;
            this.handleDisconnect('utrata postaci po reconnecie gry');
            return;
          }
        } else {
          this._charLostSince = 0;
        }
      }
    }, this.TIMING.CHECK_INTERVAL);

    // Proactive save on page unload (catches server restart redirects
    // where disconnect monitor doesn't fire in time)
    if (!this._beforeUnloadBound) {
      this._beforeUnloadBound = true;
      window.addEventListener('beforeunload', () => {
        window.__afoUnloading = true;
        // If the navigation got cancelled we're still alive in 10s - re-arm detectors.
        setTimeout(() => { window.__afoUnloading = false; }, 10000);
        if (!this.isServerPage) return;
        const manual = !!window.__afoManualLeave;
        // NOT GAME.char_id: the game's own beforeunload (registered earlier) has
        // already disconnected the socket and zeroed char_id/pid by now.
        const id = this.getIdentity();
        if (!id || !id.server || !id.charId) return;

        try {
          if (typeof AFO_STATE_MANAGER !== 'undefined') {
            // Save only when the module globals actually exist in this document.
            // On a page where the bundle partially crashed/never loaded, GAME may
            // still look logged-in while serialize() would yield an empty
            // `modules:{}` — overwriting the last good state, so that nothing
            // restarts after an otherwise successful reconnect.
            if (typeof AFO_STATE_MANAGER.modulesPresent !== 'function' ||
                AFO_STATE_MANAGER.modulesPresent()) {
              AFO_STATE_MANAGER.save(id);
            }
          }
          // Leaving on purpose (server switch / logout): keep the module state,
          // but no reconnect target and no pin back to this server.
          if (!manual && typeof AFO_STORAGE !== 'undefined') {
            this._pinTab(id.server, id.charId);
            AFO_STORAGE.set({
              [this._targetKey(id.server)]: {
                server: id.server,
                charId: id.charId,
                savedAt: Date.now()
              }
            });
          }
        } catch (e) { /* swallow errors during unload */ }
      });
    }
  },

  stopDisconnectMonitor() {
    if (this.monitorIntervalId) {
      clearInterval(this.monitorIntervalId);
      this.monitorIntervalId = null;
      this.monitorRunning = false;
      console.log('[AFO_RECONNECT] Monitor stopped');
    }
  },

  /**
   * @param {string} [reason] - optional human-readable cause (shown in status banner/log),
   *                            e.g. from stallWatchdog.js: 'zawieszenie gry: stall-no-ack'
   */
  async handleDisconnect(reason) {
    if (this.isProcessing) return;
    this.isProcessing = true;

    console.log('[AFO_RECONNECT] 🔄 Handling disconnect...' + (reason ? ' (' + reason + ')' : ''));

    // Get credentials
    const creds = await this.getCredentials();
    if (!creds) {
      console.log('[AFO_RECONNECT] No credentials, cannot auto-reconnect');
      this.isProcessing = false;
      return;
    }

    // Save module state explicitly (with the remembered identity - live
    // char_id is already 0 here). Don't rely only on beforeunload.
    try {
      if (typeof AFO_STATE_MANAGER !== 'undefined' &&
          (typeof AFO_STATE_MANAGER.modulesPresent !== 'function' || AFO_STATE_MANAGER.modulesPresent())) {
        const id = this.getIdentity();
        if (id) await AFO_STATE_MANAGER.save(id);
      }
    } catch (e) {
      console.warn('[AFO_RECONNECT] State save before redirect failed:', e);
    }

    // Save target and redirect with small delay so user can see what's happening
    this._showStatus((reason ? 'Reconnect (' + reason + ')' : 'Rozłączono z serwerem') + ' — przekierowuję na stronę główną...');
    await this.saveReconnectTarget();

    // Never navigate while the network is down: we'd land on the browser's
    // error page where no bot script runs (Chrome may auto-reload it, Android
    // WebView / Tauri don't - the bot would be dead for good).
    await this._waitForNetwork();

    await this.sleep(1500);
    window.location.href = 'https://kosmiczni.pl/';
  },

  /**
   * Resolve once kosmiczni.pl looks reachable. navigator.onLine === false is
   * trusted (waits indefinitely); a failing probe while "online" is waited out
   * for at most PROBE_MAX_MS, because a CSP-blocked probe (mobile WebView)
   * would otherwise look like a permanent outage.
   */
  async _waitForNetwork() {
    const PROBE_MAX_MS = 90000;
    const probe = async (url) => {
      try {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const t = setTimeout(() => { if (ctrl) ctrl.abort(); }, 5000);
        await fetch(url + (url.includes('?') ? '&' : '?') + '_=' + Date.now(),
          { mode: 'no-cors', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
        clearTimeout(t);
        return true;
      } catch (e) {
        return false;
      }
    };

    const t0 = Date.now();
    let probeFailSince = 0;
    for (let round = 0; ; round++) {
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (online) {
        if (await probe('https://kosmiczni.pl/favicon.ico') || await probe('/favicon.ico')) {
          if (round > 0) console.log('[AFO_RECONNECT] Network back after ' + Math.round((Date.now() - t0) / 1000) + 's');
          return;
        }
        if (!probeFailSince) probeFailSince = Date.now();
        if (Date.now() - probeFailSince > PROBE_MAX_MS) {
          console.warn('[AFO_RECONNECT] Probe still failing after ' + PROBE_MAX_MS / 1000 + 's (CSP?) - redirecting anyway');
          return;
        }
      } else {
        probeFailSince = 0;
      }
      this._showStatus('Brak sieci — czekam z przekierowaniem (' + Math.round((Date.now() - t0) / 1000) + 's)...');
      await this.sleep(5000);
    }
  },

  // ============================================
  // LOGIN HELPERS
  // ============================================

  needsCredentialsLogin() {
    const notLogged = document.getElementById('not_logged');
    if (!notLogged) return false;

    const style = window.getComputedStyle(notLogged);
    const isVisible = style.display !== 'none' && !notLogged.classList.contains('initial_hide');

    const loginField = document.getElementById('login_login');
    return isVisible && loginField;
  },

  needsServerSelect() {
    const loggedId = document.getElementById('logged_id');
    if (!loggedId) return false;

    const style = window.getComputedStyle(loggedId);
    const isVisible = style.display !== 'none';

    const serverSelect = document.getElementById('server_choose');
    return isVisible && serverSelect;
  },

  async fillCredentials(creds) {
    const loginField = document.getElementById('login_login');
    const passwordField = document.getElementById('login_pass');
    const loginButton = document.getElementById('cg_login_button1');

    if (!loginField || !passwordField) {
      console.log('[AFO_RECONNECT] Login form not found');
      return;
    }

    loginField.value = creds.login;
    passwordField.value = creds.password;

    console.log('[AFO_RECONNECT] Filled credentials, submitting...');

    await this.sleep(this.TIMING.LOGIN_FORM_WAIT);

    if (loginButton) {
      loginButton.click();
    }
  },

  async selectServer(server) {
    if (this._userAborted) return;
    const serverSelect = document.getElementById('server_choose');
    const loginButton = document.getElementById('cg_login_button2');

    if (serverSelect) {
      serverSelect.value = server.toString();
      serverSelect.dispatchEvent(new Event('change', { bubbles: true }));
      console.log('[AFO_RECONNECT] Selected server', server, ', submitting...');
      await this.sleep(this.TIMING.SERVER_SELECT_WAIT);
      if (this._userAborted) return;
      if (loginButton) loginButton.click();
      // Give the click a moment to trigger navigation
      await this.sleep(2500);
    } else {
      console.log('[AFO_RECONNECT] Server select not found - will try direct navigation');
    }

    // Robust fallback: if we're still on the main page (click didn't navigate — common
    // on mobile/touch), navigate directly the same way the game does on server select
    // (bigcode.html: window.location.href = GAME.main_page + '/login/' + server).
    if (!this._userAborted &&
        (window.location.hostname === 'kosmiczni.pl' || window.location.hostname === 'www.kosmiczni.pl')) {
      console.log('[AFO_RECONNECT] Still on main page — navigating directly to /login/' + server);
      window.location.href = 'https://kosmiczni.pl/login/' + server;
    }
  },

  async selectCharacter(charId) {
    if (!charId) {
      console.log('[AFO_RECONNECT] No target charId, waiting for manual selection');
      return;
    }
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      console.log('[AFO_RECONNECT] Selecting character', charId);

      await this.sleep(1000);

      if (typeof GAME !== 'undefined' && GAME.socket) {
        GAME.socket.emit('ga', { a: 2, char_id: parseInt(charId) });
        console.log('[AFO_RECONNECT] Sent character select via socket');
      } else {
        const charElement = document.querySelector(`[data-char_id="${charId}"]`);
        if (charElement) {
          charElement.click();
          console.log('[AFO_RECONNECT] Clicked character in list');
        } else {
          console.log('[AFO_RECONNECT] Character not found in list');
        }
      }

      await this.sleep(this.TIMING.CHAR_SELECT_WAIT);
    } finally {
      this.isProcessing = false;
    }
  },

  // ============================================
  // STATE CHECKS
  // ============================================

  isDisconnected() {
    // GAME not loaded yet ≠ disconnected (critical for mobile where GAME loads slowly)
    if (typeof GAME === 'undefined') return false;

    if (GAME.is_disconnected > 0) return true;
    if (GAME.pid === 0 && !this.isCharacterSelectScreen()) return true;

    const komCon = document.getElementById('kom_con');
    if (komCon && komCon.innerText.includes('Rozłączono z serwerem!')) return true;

    return false;
  },

  isCharacterSelectScreen() {
    const charList = document.querySelector('#char_list_con');
    if (charList && charList.children.length > 0) return true;

    if (typeof GAME !== 'undefined' && GAME.player_chars > 0 && !GAME.char_id) return true;

    return false;
  },

  isFullyLoggedIn() {
    if (typeof GAME === 'undefined') return false;
    return GAME.pid > 0 && GAME.char_id > 0 && GAME.char_data;
  },

  /**
   * Detect the server-side auth/session-expired error page by CONTENT (not just URL).
   * After a server restart the game sometimes serves this page even at pathname '/'
   * (see auth.html): <div class="kom"><div class="content">Uwierzytelnienie sesji nie
   * powiodło się lub sesja wygasła!</div><a class="newBtn" href="https://kosmiczni.pl">
   * Strona Głowna</a></div>. It has NO #game_win, no jQuery and no GAME.
   */
  isAuthErrorPage() {
    try {
      // Real game page always has #game_win in its static HTML → never an error page
      if (document.getElementById('game_win')) return false;

      const kom = document.querySelector('div.kom .content');
      if (kom) {
        const t = (kom.innerText || kom.textContent || '').toLowerCase();
        if (t.includes('uwierzytelnienie') || t.includes('sesja wygas') ||
            t.includes('sesji nie') || t.includes('nie powiod')) {
          return true;
        }
      }

      // Fallback: the "Strona Głowna" recovery link back to the main page
      const btn = document.querySelector('a.newBtn[href*="kosmiczni.pl"]');
      if (btn) return true;
    } catch (e) {
      // DOM not ready / access error — treat as not-an-error-page
    }
    return false;
  },

  /**
   * Error-page detection for the MAIN domain (kosmiczni.pl '/'). TEXT-ONLY on
   * purpose: isAuthErrorPage()'s a.newBtn[href*=kosmiczni.pl] fallback would
   * false-positive on the real main page (it legitimately contains such links).
   * Also requires that no login form / server select is present.
   */
  _mainPageLooksBroken() {
    try {
      if (document.getElementById('game_win')) return false;
      if (document.getElementById('login_login') || document.getElementById('server_choose')) return false;
      const kom = document.querySelector('div.kom .content');
      if (kom) {
        const t = (kom.innerText || kom.textContent || '').toLowerCase();
        if (t.includes('uwierzytelnienie') || t.includes('sesja wygas') ||
            t.includes('sesji nie') || t.includes('nie powiod')) {
          return true;
        }
      }
    } catch (e) {
      // DOM access error — treat as not-broken (conservative)
    }
    return false;
  },

  /**
   * Recover from an auth/session-error page: register the attempt (loop guard),
   * back off progressively if we're bouncing, then redirect to the main page to
   * restart the login flow. Always redirects even if storage fails.
   */
  async recoverFromAuthError() {
    if (this._recovering) return;
    this._recovering = true;

    if (!this.targetServer && this.currentServer) this.targetServer = this.currentServer;

    this._showStatus('Błąd sesji / strona auth — wracam na stronę główną...');
    const backoff = await this.registerReconnectAttempt();
    if (backoff > 0) {
      this._showStatus('Pętla reconnectu — odczekuję ' + Math.round(backoff / 1000) + 's...');
      console.warn('[AFO_RECONNECT] ⏳ Reconnect loop detected — backing off ' + Math.round(backoff / 1000) + 's before retry');
      if (typeof AFO_RECONNECT_UI !== 'undefined') {
        try { AFO_RECONNECT_UI.showToast('Pętla reconnectu — odczekuję ' + Math.round(backoff / 1000) + 's', 'warning'); } catch (e) { }
      }
      await this.sleep(backoff);
    } else {
      // Brief settle so the server finishes restarting before we hammer login
      await this.sleep(2000);
    }

    await this.saveReconnectTarget();
    window.location.href = 'https://kosmiczni.pl/';
  },

  /**
   * We are on a server page that is NOT the one this tab belongs to. Navigate
   * back to the pinned server. Capped: a server that keeps bouncing us
   * elsewhere must not turn into a redirect loop - after MAX_SERVER_FIXES we
   * give up, re-pin to where we actually are and let the normal flow continue.
   * @returns {boolean} true if a correcting navigation was started
   */
  async returnToPinnedServer() {
    const pin = this.tabPin;
    const fixes = (pin.fixes || 0) + 1;

    if (fixes > this.MAX_SERVER_FIXES) {
      console.warn('[AFO_RECONNECT] Wrong server (s' + this.currentServer + ' instead of s'
        + pin.server + ') but already corrected ' + pin.fixes + 'x - staying here');
      this.tabPin = this._writePin(this.currentServer, null, null);
      return false;
    }

    console.warn('[AFO_RECONNECT] Wrong server! This tab belongs to s' + pin.server
      + ', landed on s' + this.currentServer + ' - going back (fix ' + fixes + '/' + this.MAX_SERVER_FIXES + ')');
    this._showStatus('Zły serwer (s' + this.currentServer + ') — wracam na s' + pin.server + '...');
    this.tabPin = this._writePin(pin.server, pin.charId, { fixes: fixes, tries: pin.tries });

    await this.sleep(2000);
    window.location.href = 'https://kosmiczni.pl/login/' + pin.server;
    return true;
  },

  /**
   * Loop guard for auth-error recovery. Counts attempts in a 5-min window and
   * returns EXTRA backoff ms once we exceed a small threshold (0 = normal).
   * Keyed per server - two windows reconnecting at once must not share a counter.
   */
  async registerReconnectAttempt() {
    if (typeof AFO_STORAGE === 'undefined') return 0;
    const KEY = this._attemptsKey();
    const WINDOW = 5 * 60 * 1000; // 5 min
    try {
      const now = Date.now();
      const res = await AFO_STORAGE.get(KEY);
      let rec = res[KEY];
      if (!rec || (now - (rec.firstAt || 0)) > WINDOW) {
        rec = { count: 0, firstAt: now };
      }
      rec.count++;
      rec.lastAt = now;
      await AFO_STORAGE.set({ [KEY]: rec });
      console.log('[AFO_RECONNECT] Reconnect attempt #' + rec.count + ' in current window');
      // After 3 quick attempts, back off: 10s, 20s, 40s, 80s ... cap 120s
      if (rec.count > 3) {
        return Math.min(120000, 10000 * Math.pow(2, rec.count - 4));
      }
      return 0;
    } catch (e) {
      return 0;
    }
  },

  _attemptsKey() {
    const server = this.currentServer || (this.tabPin && this.tabPin.server) || this.targetServer;
    return 'afo_reconnect_attempts_s' + (server || 'x');
  },

  /** Reset the loop-guard counter after a confirmed successful login. */
  async clearReconnectAttempts() {
    if (typeof AFO_STORAGE === 'undefined') return;
    try { await AFO_STORAGE.remove([this._attemptsKey(), 'afo_reconnect_attempts']); } catch (e) { }
  },

  /**
   * Wrong-account guard (game glitch): on shared IP the server sometimes auto-logs
   * a DIFFERENT account. If the login shown on the server-select screen (#logged_login)
   * doesn't match our saved credentials, log out, wait, and log back in correctly.
   * Returns true if a re-login was performed.
   */
  async handleWrongAccount(creds) {
    const logoutBtn = document.getElementById('logout');
    this._showStatus('Złe konto — wylogowuję i loguję jako ' + creds.login + '...');
    if (logoutBtn) logoutBtn.click();
    await this.sleep(2500);

    // Login form should reappear after logout
    for (let i = 0; i < 8; i++) {
      if (this.needsCredentialsLogin()) {
        console.log('[AFO_RECONNECT] Re-filling correct credentials (attempt ' + (i + 1) + ')...');
        await this.fillCredentials(creds);
        await this.sleep(this.TIMING.LOGIN_SUBMIT_WAIT);
        return true;
      }
      await this.sleep(1000);
    }
    console.warn('[AFO_RECONNECT] Login form did not reappear after logout');
    return false;
  },

  // ============================================
  // WAITING HELPERS
  // ============================================

  async waitForGame(timeout = 60000) {
    console.log('[AFO_RECONNECT] Waiting for GAME (timeout: ' + (timeout / 1000) + 's)...');
    const startTime = Date.now();

    return new Promise((resolve) => {
      const check = () => {
        if (typeof GAME !== 'undefined') {
          console.log('[AFO_RECONNECT] GAME found after ' + (Date.now() - startTime) + 'ms');
          resolve(true);
          return;
        }

        if (Date.now() - startTime > timeout) {
          console.warn('[AFO_RECONNECT] GAME not found after ' + timeout + 'ms timeout');
          resolve(false);
          return;
        }

        setTimeout(check, this.TIMING.GAME_READY_CHECK);
      };

      check();
    });
  },

  async waitForFullyLoggedIn(timeout = 60000) {
    const startTime = Date.now();

    return new Promise((resolve) => {
      const check = () => {
        if (this.isFullyLoggedIn()) {
          resolve(true);
          return;
        }

        if (Date.now() - startTime > timeout) {
          resolve(false);
          return;
        }

        setTimeout(check, this.TIMING.GAME_READY_CHECK);
      };

      check();
    });
  },

  // ============================================
  // CREDENTIALS & STATE
  // ============================================

  /**
   * Check if there's a recently saved state (< 10 min) that implies we should reconnect.
   * Catches server restart redirects where disconnect monitor didn't save target in time.
   */
  async inferReconnectFromState() {
    if (typeof AFO_STORAGE === 'undefined') return false;

    try {
      const result = await AFO_STORAGE.get(null);
      const now = Date.now();
      const MAX_AGE = 10 * 60 * 1000; // 10 minutes

      // Only ever infer the server this tab is pinned to. Taking "the first
      // recent state in storage" used to send a window to the OTHER window's
      // server, because states of all windows live in the same shared area.
      const pinned = this.tabPin ? this.tabPin.server : null;
      const fresh = [];

      for (const key in result) {
        if (!key.startsWith('gieniobot_state_s') || !result[key]?.savedAt) continue;
        if (now - result[key].savedAt >= MAX_AGE) continue;
        const match = key.match(/gieniobot_state_s(\d+)/);
        if (match) fresh.push({ server: parseInt(match[1]), state: result[key] });
      }

      if (!fresh.length) return false;

      let pick = pinned ? fresh.find(f => f.server === pinned) : null;
      if (!pick && !pinned) {
        if (fresh.length > 1) {
          console.warn('[AFO_RECONNECT] ' + fresh.length + ' recent states and no tab pin'
            + ' - refusing to guess which server this window belongs to');
          return false;
        }
        pick = fresh[0];
      }
      if (!pick) return false;

      this.targetServer = pick.server;
      this.targetCharId = pick.state.charId || null;
      this.savedStateToRestore = pick.state;
      this._pinTab(pick.server, this.targetCharId);
      console.log('[AFO_RECONNECT] Inferred reconnect from recent state (age:',
        Math.round((now - pick.state.savedAt) / 1000), 's, server:', this.targetServer, ')');
      return true;
    } catch (e) {
      console.error('[AFO_RECONNECT] inferReconnectFromState error:', e);
    }

    return false;
  },

  async getCredentials() {
    if (typeof AFO_CREDENTIALS === 'undefined') return null;

    // Credentials are global (one per account)
    return await AFO_CREDENTIALS.get();
  },

  async loadSavedState() {
    if (typeof AFO_STATE_MANAGER === 'undefined') {
      this.savedStateToRestore = null;
      return;
    }

    if (this.targetServer) {
      this.savedStateToRestore = await AFO_STATE_MANAGER.load(this.targetServer, this.targetCharId);
    }

    if (this.savedStateToRestore) {
      console.log('[AFO_RECONNECT] Loaded saved state from', new Date(this.savedStateToRestore.savedAt).toLocaleTimeString(),
        'server:', this.savedStateToRestore.server, 'char:', this.savedStateToRestore.charId);
      // Update targetCharId from saved state (state is per-server, charId stored inside)
      if (this.savedStateToRestore.charId && !this.targetCharId) {
        this.targetCharId = this.savedStateToRestore.charId;
      }
    }
  },

  async restoreState() {
    if (!this.savedStateToRestore) {
      console.log('[AFO_RECONNECT] No saved state to restore');
      return;
    }

    if (typeof AFO_STATE_MANAGER === 'undefined') {
      console.warn('[AFO_RECONNECT] State manager not available');
      return;
    }

    // Must be fully logged in with a real character before restoring (char_id > 0)
    if (!this.isFullyLoggedIn() || !(GAME.char_id > 0)) {
      console.warn('[AFO_RECONNECT] Not fully logged in (char_id > 0 required) - aborting restore. char_id:', typeof GAME !== 'undefined' ? GAME.char_id : 'GAME undefined');
      this.savedStateToRestore = null;
      return;
    }

    // Validate server/char/account match
    if (typeof GAME !== 'undefined') {
      const stateServer = this.savedStateToRestore.server;
      const stateChar = this.savedStateToRestore.charId;
      const stateLogin = this.savedStateToRestore.login;

      if (stateServer && GAME.server && stateServer != GAME.server) {
        console.warn('[AFO_RECONNECT] Server mismatch! State:', stateServer, 'Current:', GAME.server, '- aborting restore');
        this.savedStateToRestore = null;
        return;
      }

      if (stateChar && GAME.char_id && stateChar != GAME.char_id) {
        console.warn('[AFO_RECONNECT] Character mismatch! State:', stateChar, 'Current:', GAME.char_id, '- aborting restore');
        this.savedStateToRestore = null;
        return;
      }

      // Account cross-check (wrong-account glitch): never restore onto a different account
      if (stateLogin && GAME.login && String(stateLogin).toLowerCase() !== String(GAME.login).toLowerCase()) {
        console.warn('[AFO_RECONNECT] Account mismatch! State login:', stateLogin, 'Current:', GAME.login, '- aborting restore');
        this.savedStateToRestore = null;
        return;
      }
    }

    // We're confirmed logged in on the correct account/char → clear the loop guard
    // AND the per-tab pin counters (tries/fixes). Without this the main-page
    // round counter survives every *successful* reconnect (char-select path never
    // hits the reset in handleServerPage) and after MAX_LOGIN_ROUNDS successful
    // reconnects the next one is refused as a "login loop" on attempt #1.
    this.clearReconnectAttempts();
    this.tabPin = this._writePin(GAME.server, GAME.char_id, null);

    console.log('[AFO_RECONNECT] Waiting for scripts to load...');
    await this.sleep(this.TIMING.SCRIPTS_LOAD_WAIT);

    // Show cancellable progress bar (10 seconds)
    console.log('[AFO_RECONNECT] Showing cancel bar for 10s...');
    const cancelled = await this.showRestoreCountdown(10);

    if (cancelled) {
      console.log('[AFO_RECONNECT] ❌ State restore cancelled by user');
      this._hideStatus();
      if (typeof AFO_RECONNECT_UI !== 'undefined') {
        AFO_RECONNECT_UI.showToast('Przywracanie stanu anulowane', 'warning');
      }
      this.savedStateToRestore = null;
      return;
    }

    this._showStatus('Przywracam zapisany stan modułów...');

    const success = AFO_STATE_MANAGER.deserialize(this.savedStateToRestore, true);

    if (success) {
      this._showStatus('✅ Stan przywrócony — reconnect zakończony'); // auto-hides after 12s

      // Add to history
      if (typeof AFO_RECONNECT_UI !== 'undefined') {
        AFO_RECONNECT_UI.addReconnectTimestamp(Date.now());
      }
    } else {
      console.warn('[AFO_RECONNECT] Failed to restore state');
    }

    this.savedStateToRestore = null;
  },

  /**
   * Show a countdown progress bar with cancel button.
   * Returns true if cancelled, false if countdown completed.
   */
  showRestoreCountdown(seconds) {
    return new Promise((resolve) => {
      const container = document.createElement('div');
      container.id = 'afo-restore-countdown';
      container.innerHTML = `
        <div style="
          position: fixed; bottom: 60px; left: 50%; transform: translateX(-50%);
          background: linear-gradient(145deg, #1a1a2e, #16213e);
          border: 1px solid #0f3460; border-radius: 12px; padding: 16px 24px;
          z-index: 10001; min-width: 300px; max-width: 90vw;
          font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
          box-shadow: 0 10px 40px rgba(0,0,0,0.5); color: #fff;
          animation: toastIn 0.3s ease;
        ">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
            <span style="font-size: 14px; font-weight: 600;">🔄 Przywracanie stanu za <span id="afo-countdown-sec">${seconds}</span>s...</span>
            <button id="afo-countdown-cancel" style="
              background: rgba(244,67,54,0.2); color: #f44336; border: 1px solid rgba(244,67,54,0.3);
              border-radius: 6px; padding: 6px 16px; cursor: pointer; font-size: 13px; font-weight: 600;
            ">Anuluj</button>
          </div>
          <div style="background: rgba(255,255,255,0.1); border-radius: 4px; height: 6px; overflow: hidden;">
            <div id="afo-countdown-bar" style="
              height: 100%; background: linear-gradient(90deg, #4CAF50, #8BC34A);
              width: 0%; transition: width 1s linear; border-radius: 4px;
            "></div>
          </div>
        </div>
      `;

      document.body.appendChild(container);

      let remaining = seconds;
      const bar = document.getElementById('afo-countdown-bar');
      const secEl = document.getElementById('afo-countdown-sec');
      const cancelBtn = document.getElementById('afo-countdown-cancel');

      let cancelled = false;

      // Start progress
      requestAnimationFrame(() => {
        bar.style.width = `${100 / seconds}%`;
      });

      const interval = setInterval(() => {
        remaining--;
        if (secEl) secEl.textContent = remaining;
        bar.style.width = `${((seconds - remaining) / seconds) * 100}%`;

        if (remaining <= 0) {
          clearInterval(interval);
          container.remove();
          if (!cancelled) resolve(false);
        }
      }, 1000);

      cancelBtn.addEventListener('click', () => {
        cancelled = true;
        clearInterval(interval);
        container.remove();
        resolve(true);
      });
    });
  },

  async saveReconnectTarget() {
    if (typeof AFO_STORAGE === 'undefined') return;

    // Live GAME values / remembered identity first (char_id is already zeroed
    // after a socket loss on client 2.9.x), then the target fields.
    const id = this.getIdentity();
    const server = (id && id.server) || ((typeof GAME !== 'undefined' && GAME.server) ? GAME.server : this.targetServer);
    const charId = (id && id.charId) || this.targetCharId || (this.tabPin && this.tabPin.charId) || null;

    if (!server) {
      console.warn('[AFO_RECONNECT] No server info available for reconnect target');
      return;
    }

    // Pin first: the pin is what lets THIS tab find its way back even when
    // another window overwrites shared storage in the meantime.
    this._pinTab(server, charId);

    try {
      await AFO_STORAGE.set({
        [this._targetKey(server)]: {
          server: server,
          charId: charId,
          savedAt: Date.now()
        }
      });
      console.log('[AFO_RECONNECT] Saved reconnect target:', server, charId);
    } catch (e) {
      console.error('[AFO_RECONNECT] Error saving reconnect target:', e);
    }
  },

  // ============================================
  // UTILITY
  // ============================================

  /**
   * On-screen reconnect status banner — visible WITHOUT devtools/eruda.
   * Critical for mobile debugging: eruda's console button disappears across the
   * server-restart navigation chain, so this banner is the only way for the user
   * to see (and report) where the flow is / where it got stuck. Recreated on each
   * page load; persists until the next navigation.
   */
  _showStatus(text) {
    try {
      console.log('[AFO_RECONNECT] ' + text);
      if (typeof document === 'undefined') return;
      const host = document.body || document.documentElement;
      if (!host) return;
      let el = document.getElementById('afo-reconnect-status');
      if (!el) {
        el = document.createElement('div');
        el.id = 'afo-reconnect-status';
        // Bottom-center pill (above the 🐛 icon) so it never covers the game topbar.
        el.style.cssText = 'position:fixed;bottom:64px;left:50%;transform:translateX(-50%);' +
          'z-index:2147483644;max-width:92vw;background:rgba(15,52,96,0.96);color:#fff;' +
          'font:12px/1.4 monospace;padding:8px 14px;border-radius:10px;text-align:center;' +
          'pointer-events:none;white-space:pre-wrap;box-shadow:0 4px 16px rgba(0,0,0,0.5);';
        host.appendChild(el);
      }
      const t = new Date().toLocaleTimeString('pl-PL', { hour12: false });
      el.textContent = '🔄 Reconnect [' + t + ']: ' + text;
      // Mark that a reconnect is ACTIVE right now. DevConsole uses this to decide
      // whether a page load is a reconnect continuation (keep logs) or a fresh
      // manual reload/reopen (clear logs). Fire-and-forget; refreshed every step.
      try { if (typeof AFO_STORAGE !== 'undefined') AFO_STORAGE.set({ afo_reconnect_nav: Date.now() }); } catch (e) { }
      // Auto-hide: (re)arm a timer on every update so the banner never lingers.
      if (this._statusHideTimer) clearTimeout(this._statusHideTimer);
      this._statusHideTimer = setTimeout(() => this._hideStatus(), 12000);
    } catch (e) { /* never let status UI break the flow */ }
  },

  _hideStatus() {
    try {
      if (this._statusHideTimer) { clearTimeout(this._statusHideTimer); this._statusHideTimer = null; }
      const el = document.getElementById('afo-reconnect-status');
      if (el) el.remove();
    } catch (e) { /* ignore */ }
  },

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
};

// Export
window.AFO_RECONNECT = AFO_RECONNECT;
console.log('[AFO] Reconnect module loaded');
