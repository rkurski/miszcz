/**
 * ============================================================================
 * AFO - Daily Quests Automation Module
 * ============================================================================
 * 
 * Automatyczne wykonywanie misji dziennych.
 * Obsługuje: normalne lokacje, prywatną planetę, klanową, imperia, portale.
 * 
 * ============================================================================
 */

const AFO_DAILY = {

  // ============================================
  // STATE (local to this module)
  // ============================================

  Finder: null,               // EasyStar instance for pathfinding
  dataLoaded: false,

  // Timeout tracking for cleanup
  _pendingTimeouts: [],

  // Stuck detection state
  _lastProgress: 0,
  _lastProgressTime: 0,
  _stuckAttempts: 0,

  // ============================================
  // INITIALIZATION
  // ============================================

  init() {
    this.loadEasyStar();
    this.bindSocketHandler();
    this.injectCSS();
    this.startDailyResetWatcher();
    console.log('[AFO_DAILY] Module initialized');
  },

  loadEasyStar() {
    // Reuse EasyStar if already loaded by other modules
    if (typeof EasyStar !== 'undefined') {
      this.Finder = new EasyStar.js();
      this.Finder.enableDiagonals();
      this.Finder.setAcceptableTiles([1]);
      console.log('[AFO_DAILY] EasyStar reused');
      return;
    }

    let esjs = document.createElement('script');
    esjs.src = 'https://cdn.jsdelivr.net/npm/easystarjs@0.4.3/bin/easystar-0.4.3.min.js';
    esjs.onload = () => {
      this.Finder = new EasyStar.js();
      this.Finder.enableDiagonals();
      this.Finder.setAcceptableTiles([1]);
      console.log('[AFO_DAILY] EasyStar loaded');
    };
    document.head.append(esjs);
  },

  bindSocketHandler() {
    if (this._socketBound) return;
    this._socketBound = true;
    GAME.socket.on('gr', (msg) => {
      if (!DAILY.stop) {
        this.handleSockets(msg);
      }
    });
  },

  // Timeout management helpers to prevent memory leaks
  safeSetTimeout(callback, delay) {
    const timeoutId = setTimeout(() => {
      // Remove from tracking when executed
      this._pendingTimeouts = this._pendingTimeouts.filter(id => id !== timeoutId);
      callback();
    }, delay);
    this._pendingTimeouts.push(timeoutId);
    return timeoutId;
  },

  clearAllTimeouts() {
    this._pendingTimeouts.forEach(id => clearTimeout(id));
    this._pendingTimeouts = [];
    console.log('[AFO_DAILY] Cleared all pending timeouts');
  },

  // ============================================
  // RESPONSE-DRIVEN PRIMITIVES (async/await)
  // ============================================
  // These let flow functions await actual events (dialog appearing, a condition
  // becoming true) instead of guessing with fixed setTimeout delays — which is
  // what made the old spine fragile under lag. EVERY primitive ALWAYS resolves
  // (never rejects, never hangs): on success, on timeout, or on stop/pause. The
  // caller is responsible for re-checking DAILY.stop/paused after the await.

  // Promise-based delay. Always resolves (callers check stop/paused afterwards).
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  // Resolve true as soon as predicate() is truthy (polled every `interval` ms),
  // false on timeout or when stopped/paused. Never throws — a predicate that
  // throws is treated as not-yet-true.
  waitUntil(predicate, { timeout = 8000, interval = 120 } = {}) {
    return new Promise(resolve => {
      const start = Date.now();
      const tick = () => {
        if (DAILY.stop || DAILY.paused) return resolve(false);
        let ok = false;
        try { ok = !!predicate(); } catch (e) { ok = false; }
        if (ok) return resolve(true);
        if (Date.now() - start >= timeout) return resolve(false);
        setTimeout(tick, interval);
      };
      tick();
    });
  },

  // Emit the portal-exit command (a:6) and resolve once the character actually
  // LEAVES the inner location (loc changes away from innerLocId), retrying the
  // emit a few times. Response-driven replacement for the old fixed
  // setTimeout-then-assume-exited, which left the bot stuck inside the portal on
  // lag — the next quest's teleport then failed ("Current: <innerLocId>").
  // Resolves true if it left, false if it never did within the retries.
  async usePortalExit(innerLocId, { settle = 300, timeout = 4000, retries = 2, cooldown = 1500 } = {}) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (DAILY.stop || DAILY.paused) return false;
      await this.sleep(settle);
      if (DAILY.stop || DAILY.paused) return false;
      console.log('[AFO_DAILY] Emitting portal exit command (attempt', (attempt + 1) + ')');
      GAME.socket.emit('ga', { a: 6 });  // Use portal to exit
      const left = await this.waitUntil(
        () => innerLocId == null || Number(GAME.char_data.loc) !== Number(innerLocId),
        { timeout, interval: 200 }
      );
      if (left) {
        // The exit (a:6) is itself a teleport. Wait out the server teleport
        // cooldown before the caller fires the NEXT teleport — otherwise that
        // a:12 is rejected (char stays put) and only recovers via the slow
        // verify-retry. The old fixed-delay exit happened to absorb this.
        await this.sleep(cooldown);
        return true;
      }
      console.warn('[AFO_DAILY] Portal exit did not change loc yet (still', GAME.char_data.loc, ')');
    }
    return false;
  },

  injectCSS() {
    const css = `
      /* ========================================
         Daily Quests Panel - Modern Design
         ======================================== */
      #daily_Panel {
        background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
        position: fixed;
        top: 300px;
        right: 200px;
        left: auto;
        z-index: 9999;
        width: clamp(280px, 340px, 95vw);
        padding: 0;
        border-radius: 12px;
        border: 2px solid #0f4c75;
        box-shadow: 0 0 25px rgba(63, 193, 201, 0.25);
        display: none;
        user-select: none;
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        overflow: hidden;
        touch-action: pinch-zoom;
      }

      #daily_Panel .daily-header {
        background: linear-gradient(90deg, #0f4c75, #1b6ca8);
        padding: 12px 16px;
        color: #3fc1c9;
        font-weight: bold;
        text-align: center;
        cursor: move;
        text-transform: uppercase;
        letter-spacing: 1px;
        font-size: 12px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        width: auto !important;
        height: auto !important;
        line-height: normal !important;
        margin: 0 !important;
        text-shadow: none !important;
      }

      #daily_Panel .daily-header::before {
        content: '📅';
      }

      #daily_Panel .daily_status {
        text-align: center;
        color: #3fc1c9;
        padding: 8px 12px;
        font-size: 11px;
        background: rgba(0, 0, 0, 0.3);
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
      }

      #daily_Panel .daily_select_all {
        padding: 8px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        display: flex;
        justify-content: center;
        gap: 8px;
      }

      #daily_Panel .daily_select_all button {
        background: rgba(255, 255, 255, 0.1);
        border: 1px solid rgba(63, 193, 201, 0.3);
        color: #b8b8b8;
        padding: 6px 12px;
        border-radius: 6px;
        font-size: 10px;
        cursor: pointer;
        transition: all 0.2s ease;
        text-transform: uppercase;
        font-weight: 600;
      }

      #daily_Panel .daily_select_all button:hover {
        background: rgba(63, 193, 201, 0.2);
        color: #3fc1c9;
        border-color: #3fc1c9;
      }

      /* Locked while a run is actively executing (edit only while paused) */
      #daily_Panel .daily_select_all button:disabled {
        opacity: 0.35;
        cursor: not-allowed;
        background: rgba(255, 255, 255, 0.05);
        color: #777;
        border-color: rgba(255, 255, 255, 0.1);
      }
      #daily_Panel .daily_select_all button:disabled:hover {
        background: rgba(255, 255, 255, 0.05);
        color: #777;
        border-color: rgba(255, 255, 255, 0.1);
      }
      #daily_Panel .daily_quest_item input[type="checkbox"]:disabled {
        cursor: not-allowed;
      }

      #daily_Panel .daily_quest_list {
        max-height: 300px;
        overflow-y: auto;
        padding: 8px;
      }

      #daily_Panel .daily_quest_list::-webkit-scrollbar {
        width: 6px;
      }

      #daily_Panel .daily_quest_list::-webkit-scrollbar-track {
        background: rgba(0, 0, 0, 0.2);
        border-radius: 3px;
      }

      #daily_Panel .daily_quest_list::-webkit-scrollbar-thumb {
        background: #0f4c75;
        border-radius: 3px;
      }

      #daily_Panel .daily_quest_list::-webkit-scrollbar-thumb:hover {
        background: #3fc1c9;
      }

      #daily_Panel .daily_quest_item {
        display: flex;
        align-items: center;
        padding: 8px 10px;
        color: white;
        border-radius: 6px;
        font-size: 11px;
        margin-bottom: 4px;
        background: rgba(255, 255, 255, 0.03);
        transition: all 0.2s ease;
      }

      #daily_Panel .daily_quest_item:hover {
        background: rgba(63, 193, 201, 0.1);
      }

      #daily_Panel .daily_quest_item.completed {
        text-decoration: line-through;
        opacity: 0.4;
        background: rgba(46, 213, 115, 0.1);
      }

      #daily_Panel .daily_quest_item.skipped {
        color: #ff9800;
        text-decoration: line-through;
        opacity: 0.6;
        background: rgba(255, 152, 0, 0.1);
      }

      #daily_Panel .daily_quest_item.current {
        background: linear-gradient(90deg, rgba(63, 193, 201, 0.2) 0%, rgba(63, 193, 201, 0.05) 100%);
        border-left: 3px solid #3fc1c9;
      }

      #daily_Panel .daily_quest_item input[type="checkbox"] {
        width: 16px;
        height: 16px;
        margin-right: 10px;
        accent-color: #3fc1c9;
        cursor: pointer;
        flex-shrink: 0;
      }

      #daily_Panel .daily_quest_item .quest_name {
        flex: 1;
        font-weight: 500;
      }

      #daily_Panel .daily_quest_item .quest_born {
        display: inline-block;
        width: 12px;
        text-align: center;
        font-size: 10px;
        font-weight: 700;
        margin-right: 4px;
        flex-shrink: 0;
      }

      #daily_Panel .daily_quest_item .quest_loc {
        color: #666;
        font-size: 9px;
        margin-left: 8px;
      }

      #daily_Panel .daily_quest_item .quest_imp_roll {
        font-size: 9px;
        font-weight: 700;
        padding: 1px 5px;
        margin-left: 6px;
        border-radius: 3px;
        cursor: pointer;
        user-select: none;
        background: #2a2a2a;
        color: #888;
        border: 1px solid #444;
      }
      #daily_Panel .daily_quest_item .quest_imp_roll:hover { filter: brightness(1.3); }
      #daily_Panel .daily_quest_item .quest_imp_roll.mode-1 { color: #ff5252; border-color: #ff5252; }
      #daily_Panel .daily_quest_item .quest_imp_roll.mode-2 { color: #ffeb3b; border-color: #ffeb3b; }
      #daily_Panel .daily_quest_item .quest_imp_roll.mode-3 { color: #4caf50; border-color: #4caf50; }

      #daily_Panel .daily_quest_item .quest_variant {
        font-size: 9px;
        font-weight: 700;
        padding: 1px 5px;
        margin-left: 6px;
        border-radius: 3px;
        cursor: pointer;
        user-select: none;
        background: #2a2a2a;
        color: #ffb74d;
        border: 1px solid #ffb74d;
      }
      #daily_Panel .daily_quest_item .quest_variant:hover { filter: brightness(1.3); }

      /* User favorite star (leading). Empty = #555, filled/hover = gold. */
      #daily_Panel .daily_quest_item .quest_fav {
        font-size: 14px;
        line-height: 1;
        margin-right: 8px;
        color: #555;
        cursor: pointer;
        user-select: none;
        flex-shrink: 0;
        transition: color 0.15s ease, transform 0.15s ease;
      }
      #daily_Panel .daily_quest_item .quest_fav:hover { color: #ffd700; transform: scale(1.2); }
      #daily_Panel .daily_quest_item .quest_fav.active { color: #ffd700; }
      /* Bigger tap target on touch screens so the star is easy to hit on mobile */
      @media (max-width: 768px) {
        #daily_Panel .daily_quest_item .quest_fav { font-size: 16px; margin-right: 10px; padding: 2px; }
      }

      #daily_Panel .daily_controls {
        display: flex;
        justify-content: center;
        gap: 10px;
        padding: 12px;
        border-top: 1px solid rgba(255, 255, 255, 0.1);
      }

      #daily_Panel .daily_controls button {
        min-width: 90px;
        padding: 10px 16px;
        border: none;
        border-radius: 8px;
        font-weight: bold;
        font-size: 12px;
        cursor: pointer;
        transition: all 0.2s ease;
        text-transform: uppercase;
      }

      #daily_Panel .daily_controls #daily_start_btn {
        background: linear-gradient(135deg, #10ac84, #2ed573);
        color: white;
      }

      #daily_Panel .daily_controls #daily_start_btn:hover {
        transform: translateY(-2px);
        box-shadow: 0 4px 15px rgba(46, 213, 115, 0.3);
      }

      #daily_Panel .daily_controls #daily_pause_btn {
        background: linear-gradient(135deg, #f9ca24, #f0932b);
        color: #bfbfff;
      }

      #daily_Panel .daily_controls #daily_stop_btn {
        background: linear-gradient(135deg, #ee5a24, #ff4757);
        color: white;
      }

      #daily_Panel .daily_controls button.hidden {
        display: none;
      }

      #daily_Panel .daily_options {
        padding: 10px 12px;
        border-top: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(0, 0, 0, 0.2);
      }

      #daily_Panel .daily_options > div {
        margin-bottom: 8px;
      }

      #daily_Panel .daily_options > div:last-child {
        margin-bottom: 0;
      }

      #daily_Panel .daily_options label {
        color: #b8b8b8;
        font-size: 11px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }

      #daily_Panel .daily_options select {
        background: rgba(0, 0, 0, 0.4);
        color: white;
        border: 1px solid #0f4c75;
        border-radius: 6px;
        padding: 6px 10px;
        font-size: 11px;
        cursor: pointer;
      }

      #daily_Panel .daily_options select:focus {
        outline: none;
        border-color: #3fc1c9;
      }

      #daily_Panel .daily_options .daily_toggle {
        cursor: pointer;
        transition: all 0.2s ease;
      }

      #daily_Panel .daily_options .daily_toggle:hover {
        background: rgba(63, 193, 201, 0.3) !important;
      }

      #daily_Panel .daily_quest_item.premium {
        background: linear-gradient(90deg, rgba(255, 215, 0, 0.15) 0%, rgba(255, 215, 0, 0.05) 100%);
        border-left: 3px solid #ffd700;
      }

      #daily_Panel .daily_quest_item.premium .quest_name {
        color: #ffd700;
        font-weight: bold;
      }

      #daily_Panel .daily_quest_item.waiting {
        background: linear-gradient(90deg, rgba(100, 149, 237, 0.15) 0%, rgba(100, 149, 237, 0.05) 100%);
        border-left: 3px solid #6495ed;
      }

      #daily_Panel .daily_quest_item.waiting .quest_name {
        color: #6495ed;
      }

      #daily_Panel .daily_quest_item .quest_timer {
        color: #6495ed;
        font-size: 10px;
        margin-left: 6px;
        animation: pulse 1.5s infinite;
        background: rgba(100, 149, 237, 0.2);
        padding: 2px 6px;
        border-radius: 4px;
      }

      @keyframes pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.5; }
      }

      #daily_Panel .daily_options input[type="checkbox"] {
        accent-color: #3fc1c9;
      }

      /* Quest icon sprites */
      #daily_Panel .quest_icon {
        width: 18px;
        height: 18px;
        margin-right: 6px;
        flex-shrink: 0;
        display: inline-block;
        background-image: url('${getGieniobotUrl('images/daily.png')}');
        background-repeat: no-repeat;
        vertical-align: middle;
      }

      #daily_Panel .quest_icon.icon-action { background-position: -10px -10px; }
      #daily_Panel .quest_icon.icon-certyfikat { background-position: -48px -10px; }
      #daily_Panel .quest_icon.icon-kk { background-position: -10px -48px; }
      #daily_Panel .quest_icon.icon-kp { background-position: -48px -48px; }
      #daily_Panel .quest_icon.icon-lpvm { background-position: -86px -10px; }
      #daily_Panel .quest_icon.icon-pvm { background-position: -86px -48px; }
      #daily_Panel .quest_icon.icon-pvp { background-position: -10px -86px; }
      #daily_Panel .quest_icon.icon-resource { background-position: -48px -86px; }
      #daily_Panel .quest_icon.icon-smoczy-token { background-position: -86px -86px; }
      #daily_Panel .quest_icon.icon-wyprawy { background-position: -124px -86px; width: 12px; height: 12px; }
      #daily_Panel .quest_icon.icon-zegarek { background-position: -124px -10px; }
      #daily_Panel .quest_icon.icon-zeni { background-position: -124px -48px; }

      /* Responsive */
      @media (max-width: 768px) {
        #daily_Panel {
          width: clamp(260px, 90vw, 340px);
          right: 5vw;
        }

        #daily_Panel .sekcja {
          padding: 10px 12px;
          font-size: 11px;
        }

        #daily_Panel .daily_quest_item {
          padding: 6px 8px;
          font-size: 10px;
        }

        #daily_Panel .daily_controls button {
          min-width: 70px;
          padding: 8px 12px;
          font-size: 10px;
        }
      }
    `;

    if (!document.getElementById('daily_quests_css')) {
      const style = document.createElement('style');
      style.id = 'daily_quests_css';
      style.textContent = css;
      document.head.appendChild(style);
    }
  },

  // ============================================
  // TELEPORT LOCATIONS
  // ============================================

  /**
   * Request teleport locations list from server
   * Uses same method as ballSearcher: a:19, type:1
   */
  requestTeleportLocs() {
    GAME.emitOrder({ a: 19, type: 1 });
    console.log('[AFO_DAILY] Requested teleport locations from server');
  },

  /**
   * Get teleport locations from #tp_list DOM (populated by a:19, type:1)
   * Returns array of {id, name, reborn}
   */
  getTeleportLocsFromDOM() {
    const currentReborn = GAME.char_data?.reborn || 0;
    const list = document.querySelector('#tp_list');
    const locs = [];

    if (!list) {
      console.log('[AFO_DAILY] #tp_list not found');
      return locs;
    }

    const items = list.querySelectorAll('[data-loc]');
    items.forEach(item => {
      const locId = item.getAttribute('data-loc');
      const rebornVal = item.getAttribute('data-reborn');
      const locName = item.textContent.trim() || `Lokacja ${locId}`;

      // Only locations for current reborn
      if (locId && /^\d{1,4}$/.test(locId) && parseInt(rebornVal) === currentReborn) {
        locs.push({
          id: parseInt(locId),
          name: locName,
          reborn: parseInt(rebornVal)
        });
      }
    });

    return locs.reverse(); // Oldest first
  },

  /**
   * Get teleport locations options for dropdown
   */
  getTeleportLocationsOptions() {
    const currentBorn = GAME.char_data?.reborn || 0;
    let options = '<option value="current">Obecna lokacja</option>';

    // Add private planet if available
    if (GAME.quick_opts && GAME.quick_opts.private_planet) {
      options += '<option value="private">Prywatna planeta</option>';
    }

    // Get teleport locations from DOM
    const locs = this.getTeleportLocsFromDOM();

    if (locs.length > 0) {
      // Get default location for current born from config
      const defaultLocId = DAILY.config?.defaultCombatLocByBorn?.[currentBorn];

      locs.forEach(loc => {
        const selected = (defaultLocId && loc.id == defaultLocId) ? ' selected' : '';
        options += `<option value="${loc.id}"${selected}>${loc.name}</option>`;
      });
    }

    return options;
  },

  /**
   * Refresh the combat location dropdown with current locations
   */
  refreshCombatLocDropdown() {
    const $select = $('#daily_combat_loc');
    if ($select.length > 0) {
      const currentVal = $select.val();
      $select.html(this.getTeleportLocationsOptions());
      // Try to restore previous selection
      if (currentVal && $select.find(`option[value="${currentVal}"]`).length > 0) {
        $select.val(currentVal);
      }
      console.log('[AFO_DAILY] Combat location dropdown refreshed');
    }
  },

  // ============================================
  // QUEST AVAILABILITY CHECK
  // ============================================

  /**
   * Check if player has access to quest location
   * Hide quests for private planet/clan/empire if player doesn't have them
   */
  isQuestAvailable(quest) {
    if (quest.locationType === 'private_planet') {
      return !!(GAME.quick_opts && GAME.quick_opts.private_planet);
    }
    if (quest.locationType === 'clan_planet') {
      // Check if player is in a clan
      return !!(GAME.char_data && GAME.quick_opts.clan_planet);
    }
    if (quest.locationType === 'empire_hq') {
      return !!(GAME.quick_opts && GAME.quick_opts.empire);
    }
    return true;
  },

  // ============================================
  // DATA LOADING
  // ============================================

  async loadQuestData() {
    if (this.dataLoaded) return true;

    try {
      const configEl = document.getElementById('__gieniobot_config__');
      const devMode = typeof GIENIOBOT_DEV_MODE !== 'undefined' && GIENIOBOT_DEV_MODE;
      const localUrl = configEl ? configEl.dataset.extensionUrl : '';
      const githubUrl = 'https://raw.githubusercontent.com/rkurski/miszcz/main/';

      const baseUrl = (devMode && localUrl) ? localUrl : githubUrl;
      const response = await fetch(baseUrl + 'remote/data/dailyQuests.json');
      const data = await response.json();

      DAILY.questData = data.quests || [];
      DAILY.config = data.config || {};  // Save config (defaultCombatLocByBorn, etc.)

      // Assign a stable unique id per quest. Quest NAMES are not unique (e.g. two
      // distinct "Wymiana" quests at locId 414 and 1437), and all bookkeeping
      // (completed/skipped/enabled/failed, list selectors, filters) keys off it.
      // uid = name + location; append index only on a real collision.
      const seenUids = {};
      DAILY.questData.forEach((q, i) => {
        const loc = q.location || {};
        const locKey = loc.locId != null
          ? 'L' + loc.locId
          : (loc.coords ? loc.coords.x + '_' + loc.coords.y : 'X');
        let uid = q.name + '@' + locKey;
        if (seenUids[uid] != null) uid += '#' + i;
        seenUids[uid] = i;
        q.uid = uid;
      });

      this.dataLoaded = true;
      console.log(`[AFO_DAILY] Loaded ${DAILY.questData.length} quests, config:`, DAILY.config);

      // Request teleport locations from server and refresh dropdown after delay
      this.requestTeleportLocs();
      setTimeout(() => this.refreshCombatLocDropdown(), 2000);

      return true;
    } catch (error) {
      console.error('[AFO_DAILY] Failed to load quest data:', error);
      GAME.komunikat('[DZIENNE] Błąd ładowania danych questów!');
      return false;
    }
  },

  // ============================================
  // UI - PANEL
  // ============================================

  async showPanel() {
    if (!this.dataLoaded) {
      await this.loadQuestData();
    }

    // Unbind handlers before removing panel to prevent memory leaks
    this.unbindUIHandlers();

    // Remove existing panel
    $('#daily_Panel').remove();

    const html = `
      <div id="daily_Panel">
        <div class="daily-header daily_dragg">DZIENNE QUESTY</div>
        <div class="daily_status" id="daily_status">Gotowy do startu</div>
        <div class="daily_select_all" style="padding: 8px 12px; border-bottom: 1px solid rgba(255,255,255,0.1); display: flex; justify-content: center; gap: 8px;">
          <button class="newBtn" id="daily_toggle_all_btn" style="font-size: 10px; padding: 6px 12px;">PRZEŁĄCZ</button>
          <button class="newBtn" id="daily_important_btn" style="font-size: 10px; padding: 6px 12px;">ULUBIONE</button>
          <button class="newBtn" id="daily_reset_btn" style="font-size: 10px; padding: 6px 12px;">ZERUJ</button>
        </div>
        <div class="daily_quest_list" id="daily_quest_list"></div>
        <div class="daily_options">
          <div style="margin-bottom: 5px;">
            <label>Walka:
              <select id="daily_combat_loc" style="width: 180px;">
                ${this.getTeleportLocationsOptions()}
              </select>
            </label>
          </div>
          <div>
            <label style="cursor: pointer;">
              SUB: <span id="daily_substance_toggle" class="daily_toggle" data-value="x20" style="background: #555; padding: 2px 8px; border-radius: 3px; font-size: 11px;">x20</span>
            </label>
            <label style="cursor: pointer; margin-left: 15px;">
              ⏱ <span id="daily_compressor_toggle" class="daily_toggle" data-value="off" style="background: #555; padding: 2px 8px; border-radius: 3px; font-size: 11px;">NIE</span>
            </label>
          </div>
        </div>
        <div class="daily_controls">
          <button class="newBtn" id="daily_start_btn">START</button>
          <button class="newBtn hidden" id="daily_pause_btn">PAUZA</button>
          <button class="newBtn hidden" id="daily_stop_btn">PRZERWIJ</button>
        </div>
      </div>
    `;

    $('body').append(html);
    $('#daily_Panel').show().draggable({ handle: '.daily_dragg', containment: 'window' });

    // Auto-reset completed/failed when a new daily period (>= 00:05) has begun,
    // BEFORE loading them, so the panel opens already reflecting the fresh day.
    this.checkDailyReset();

    this.loadCompletedQuests();
    this.loadSkippedQuests();
    this.loadFailedQuests();
    this.loadQuestRollModes();
    this.loadQuestVariants();
    this.loadFavoriteQuests();
    this.renderQuestList();
    this.bindUIHandlers();
    // Keep the edit-lock consistent if the panel is (re)opened mid-run.
    this.setQueueButtonsEnabled(!(DAILY.stop === false && !DAILY.paused));
  },

  hidePanel() {
    this.unbindUIHandlers();
    $('#daily_Panel').hide();
  },

  // Single source of truth for "is this quest selected to run". Used by BOTH the
  // checkbox render AND the start() filter, so the visible checkbox can never
  // disagree with what actually executes (a desync here once ran an unchecked
  // expedition quest). Checked iff the box is ticked: completed/failed/unchecked
  // -> false; explicitly enabled -> true; otherwise the JSON default.
  isQuestChecked(quest) {
    if (!quest) return false;
    if (DAILY.completedQuests.includes(quest.uid)) return false;
    if (DAILY.failedQuests.includes(quest.uid)) return false;
    if (DAILY.skippedQuests.includes(quest.uid)) return false;
    if (DAILY.enabledQuests && DAILY.enabledQuests.includes(quest.uid)) return true;
    return quest.enabled !== false;
  },

  renderQuestList() {
    const currentBorn = GAME.char_data.reborn;
    const quests = DAILY.questData
      .filter(q => q.born.includes(currentBorn))
      .filter(q => this.isQuestAvailable(q));

    // Lock checkbox editing while a run is ACTIVELY executing (not paused). The
    // queue is a frozen snapshot built at start(); editing mid-flight would not
    // take effect, which was confusing. Rule: edit only while paused — changes
    // are applied on WZNÓW (reconcileQueueWithSelection). Computed once here so
    // every re-render (waiting-quest ticks, daily reset, etc.) keeps it correct.
    const editingLocked = (DAILY.stop === false && !DAILY.paused);

    let html = '';
    quests.forEach((quest, idx) => {
      const isCompleted = DAILY.completedQuests.includes(quest.uid);
      const isFailed = DAILY.failedQuests.includes(quest.uid);         // Bot couldn't complete
      const isWaiting = DAILY.waitingQuests?.some(w => w.uid === quest.uid);  // Waiting for timer
      const isCurrent = DAILY.questQueue[DAILY.currentQuestIdx]?.uid === quest.uid;

      const completedClass = isCompleted ? 'completed' : '';
      const failedClass = isFailed ? 'skipped' : '';  // Orange style only for failed
      const currentClass = isCurrent && !DAILY.stop ? 'current' : '';
      const premiumClass = quest.premium ? 'premium' : '';
      const waitingClass = isWaiting ? 'waiting' : '';
      // Checkbox state — same predicate the start() filter uses (no desync).
      const checked = this.isQuestChecked(quest) ? 'checked' : '';

      // Get waiting time from track_quest data-end if applicable
      let waitingInfo = '';
      if (isWaiting) {
        const waitData = DAILY.waitingQuests.find(w => w.uid === quest.uid);
        if (waitData && waitData.qbId) {
          // Try to get timer from track_quest (more accurate, updates in real-time)
          const trackTimer = $(`#track_quest_${waitData.qbId} .timer[data-end]`);
          if (trackTimer.length > 0) {
            const timerText = trackTimer.text().trim();
            if (timerText) {
              waitingInfo = `<span class="quest_timer">⏱ ${timerText}</span>`;
            }
          }
          // Fallback to calculated time
          if (!waitingInfo && waitData.endTime) {
            const remaining = Math.max(0, waitData.endTime - Date.now());
            const mins = Math.floor(remaining / 60000);
            const secs = Math.floor((remaining % 60000) / 1000);
            waitingInfo = `<span class="quest_timer">⏱ ${mins}:${secs.toString().padStart(2, '0')}</span>`;
          }
        }
      }

      // Build icon HTML if quest has icon defined (uses CSS sprites)
      let iconHtml = '';
      if (quest.icon) {
        // Icon name is like "action.png" - extract "action" for CSS class
        const iconName = quest.icon.replace('.png', '').replace('_', '-');
        iconHtml = `<span class="quest_icon icon-${iconName}"></span>`;
      }

      // Min-born indicator using game's .r1-.r6 classes (matches GAME.rebPref letters)
      const bornLetters = { 1: 'R', 2: 'G', 3: 'U', 4: 'S', 5: 'H', 6: 'M' };
      const minBorn = Array.isArray(quest.born) && quest.born.length ? Math.min(...quest.born) : 0;
      const bornHtml = bornLetters[minBorn]
        ? `<span class="quest_born r${minBorn}">${bornLetters[minBorn]}</span>`
        : '';

      // Per-quest dice (kostka) toggle for rollable quests (quest.roll === true).
      // Each quest keeps an independent roll mode (one can be -50%, another +150%).
      let rollHtml = '';
      if (quest.roll) {
        const mode = (DAILY.questRollModes && DAILY.questRollModes[quest.uid]) || 0;
        const labels = { 0: '—', 1: '-50', 2: '150+', 3: '200' };
        rollHtml = `<span class="quest_imp_roll mode-${mode}" data-mode="${mode}" title="Kostkowanie (klik aby zmienić)">🎲${labels[mode]}</span>`;
      }

      // Per-quest reward variant toggle (Substancja / Substancja II / Wymiana na M).
      // Cycles through the configured options; clicked button decides reward tier.
      let variantHtml = '';
      if (quest.variant && Array.isArray(quest.variant.options) && quest.variant.options.length) {
        const selBtn = (DAILY.questVariants && DAILY.questVariants[quest.uid]) ?? quest.variant.default;
        const sel = quest.variant.options.find(o => o.button === selBtn) || quest.variant.options[quest.variant.options.length - 1];
        variantHtml = `<span class="quest_variant" title="Wariant nagrody (klik aby zmienić)">💰${sel.label}</span>`;
      }

      // Per-quest USER favorite star (independent of completion). The ULUBIONE
      // button selects exactly these. Leading position = recognizable affordance,
      // same inline pattern as the roll/variant toggles (works on PC + mobile).
      const isFav = (DAILY.favoriteQuests || []).includes(quest.uid);
      const favHtml = `<span class="quest_fav ${isFav ? 'active' : ''}" title="Ulubiony (klik aby przełączyć)">${isFav ? '★' : '☆'}</span>`;

      html += `
        <div class="daily_quest_item ${completedClass} ${failedClass} ${currentClass} ${premiumClass} ${waitingClass}" data-quest-uid="${quest.uid}">
          <input type="checkbox" ${checked} ${isCompleted || isFailed || editingLocked ? 'disabled' : ''} data-idx="${idx}">
          ${favHtml}${bornHtml}${iconHtml}<span class="quest_name">${quest.name}</span>
          ${waitingInfo}
          <span class="quest_loc">${quest.location.name || ''}</span>
          ${rollHtml}${variantHtml}
        </div>
      `;
    });

    $('#daily_quest_list').html(html);
  },

  // Enable/disable the queue-editing buttons (PRZEŁĄCZ / ULUBIONE / ZERUJ).
  // Disabled while a run is actively executing so the locked-list rule is
  // consistent with the checkboxes (edit only while paused or stopped).
  setQueueButtonsEnabled(enabled) {
    $('#daily_toggle_all_btn, #daily_important_btn, #daily_reset_btn').prop('disabled', !enabled);
  },

  // Snapshot of the checked-quest set, taken on PAUZA. reconcile diffs against
  // it on WZNÓW so we apply ONLY what the user toggled during the pause. Must be
  // a DELTA, not a full recompute: start() resets completedQuests=[] (so the
  // per-run counter works), which makes quests completed in a PRIOR session look
  // "checked & not done" again — a full recompute would wrongly re-add all of
  // them (the "+13" bug). Set of quest uids.
  snapshotCheckedSelection() {
    const currentBorn = GAME.char_data.reborn;
    return new Set(
      DAILY.questData
        .filter(q => q.born.includes(currentBorn))
        .filter(q => this.isQuestAvailable(q))
        .filter(q => this.isQuestChecked(q))
        .map(q => q.uid)
    );
  },

  // Apply checkbox edits made while paused to the live queue (called on WZNÓW).
  // The queue is a frozen snapshot from start(); without this, ticking a quest
  // mid-run did nothing. Works on the DELTA vs the pause snapshot so it only ever
  // touches quests the user actually toggled. Safe by construction:
  //   - never touches the already-processed head (0..currentQuestIdx) or the
  //     current quest, so an in-flight quest is never disturbed;
  //   - ADD (newly ticked, not yet queued) always appends to the end — safe
  //     regardless of position, even inside a portal/special flow;
  //   - REMOVE (only quests the user explicitly unticked) trims the not-yet-
  //     reached tail, and only when not inside a portal/anielska/bounty/
  //     expedition flow (too risky to restructure mid-flow — deferred to STOP).
  reconcileQueueWithSelection() {
    const before = DAILY._pauseChecked instanceof Set ? DAILY._pauseChecked : null;
    DAILY._pauseChecked = null;
    if (!before || !Array.isArray(DAILY.questQueue)) return;

    const nowChecked = this.snapshotCheckedSelection();
    const addedUids = [...nowChecked].filter(uid => !before.has(uid));      // newly ticked
    const removedUids = new Set([...before].filter(uid => !nowChecked.has(uid)));  // newly unticked
    if (!addedUids.length && !removedUids.size) return;

    // uids already represented in the queue (including portal-group members)
    const inQueue = new Set();
    DAILY.questQueue.forEach(q => {
      if (q._portalGroup) q._portalGroup.forEach(m => inQueue.add(m.uid));
      else inQueue.add(q.uid);
    });

    const safeToRemove = !DAILY.inPortal
      && !DAILY._anielskaBatchActive && !DAILY._bountyQuest && !DAILY._expeditionQuest;

    let added = 0, removed = 0;

    if (removedUids.size && safeToRemove) {
      const cut = DAILY.currentQuestIdx + 1;            // keep head + current
      const head = DAILY.questQueue.slice(0, cut);
      const tail = DAILY.questQueue.slice(cut).filter(q => {
        // Drop only entries the user explicitly unticked (whole group for portals).
        const drop = q._portalGroup
          ? q._portalGroup.every(m => removedUids.has(m.uid))
          : removedUids.has(q.uid);
        if (drop) removed++;
        return !drop;
      });
      DAILY.questQueue = head.concat(tail);
    }

    const toAddQuests = addedUids
      .filter(uid => !inQueue.has(uid))
      .map(uid => DAILY.questData.find(q => q.uid === uid))
      .filter(Boolean);
    if (toAddQuests.length) {
      DAILY.questQueue = DAILY.questQueue.concat(this.groupPortalQuests(toAddQuests));
      added = toAddQuests.length;
    }

    if (added || removed) {
      console.log(`[AFO_DAILY] Queue reconciled on resume: +${added} / -${removed}, length ${DAILY.questQueue.length}`);
      GAME.komunikat(`[DZIENNE] Lista zaktualizowana: +${added}${removed ? ' / -' + removed : ''}`);
    }
    if (removedUids.size && !safeToRemove) {
      console.log('[AFO_DAILY] Reconcile: in special flow, removals deferred to STOP');
    }
  },

  updateStatus(text) {
    $('#daily_status').text(text);
  },

  // Accepts the quest object (uid keys all bookkeeping; names are not unique).
  markQuestComplete(quest) {
    const uid = quest && quest.uid;
    if (!uid) return;
    if (!DAILY.completedQuests.includes(uid)) {
      DAILY.completedQuests.push(uid);
      this.saveCompletedQuests();
    }
    $(`.daily_quest_item[data-quest-uid="${uid}"]`)
      .addClass('completed')
      .find('input').prop('disabled', true).prop('checked', false);
  },

  markQuestSkipped(quest) {
    // failedQuests = quests bot couldn't complete (orange style, persisted)
    const uid = quest && quest.uid;
    if (!uid) return;
    if (!DAILY.failedQuests.includes(uid)) {
      DAILY.failedQuests.push(uid);
      this.saveFailedQuests();
    }
    // Per-run skip log (names) for the end-of-run report. Reset in start().
    if (!DAILY._runSkipped) DAILY._runSkipped = [];
    if (quest.name && !DAILY._runSkipped.includes(quest.name)) {
      DAILY._runSkipped.push(quest.name);
    }
    $(`.daily_quest_item[data-quest-uid="${uid}"]`)
      .addClass('skipped')
      .removeClass('current')
      .find('input').prop('disabled', true).prop('checked', false);
  },

  saveCompletedQuests() {
    try {
      localStorage.setItem('daily_completed_' + GAME.char_id, JSON.stringify(DAILY.completedQuests));
    } catch (e) {
      console.warn('[AFO_DAILY] Failed to save completed quests:', e);
    }
  },

  saveSkippedQuests() {
    // skippedQuests = user disabled, NOT persisted (just session state)
    // No-op - checkbox state is session-only
  },

  saveFailedQuests() {
    try {
      localStorage.setItem('daily_failed_' + GAME.char_id, JSON.stringify(DAILY.failedQuests));
    } catch (e) {
      console.warn('[AFO_DAILY] Failed to save failed quests:', e);
    }
  },

  loadCompletedQuests() {
    try {
      const saved = localStorage.getItem('daily_completed_' + GAME.char_id);
      DAILY.completedQuests = saved ? JSON.parse(saved) : [];
    } catch (e) {
      DAILY.completedQuests = [];
    }
  },

  loadSkippedQuests() {
    // skippedQuests = session only, start empty each time
    DAILY.skippedQuests = [];
    // enabledQuests = quests user explicitly enabled (overriding enabled:false default)
    DAILY.enabledQuests = [];
  },

  loadFailedQuests() {
    try {
      const saved = localStorage.getItem('daily_failed_' + GAME.char_id);
      DAILY.failedQuests = saved ? JSON.parse(saved) : [];
    } catch (e) {
      DAILY.failedQuests = [];
    }
  },

  // Per-quest roll preference map { uid: mode }. mode: 0=off, 1=-50, 2=150/200, 3=200
  // (matches kwsSetRollMode). One-time migration from the old single-quest key.
  loadQuestRollModes() {
    try {
      const saved = localStorage.getItem('daily_roll_modes_' + GAME.char_id);
      DAILY.questRollModes = saved ? (JSON.parse(saved) || {}) : {};
    } catch (e) {
      DAILY.questRollModes = {};
    }

    // Migrate legacy single Imperium roll mode → uid-keyed map.
    try {
      const legacy = localStorage.getItem('daily_imperium_roll_' + GAME.char_id);
      if (legacy != null) {
        const impQuest = DAILY.questData?.find(q => q.name === 'Zadanie Imperium');
        if (impQuest && DAILY.questRollModes[impQuest.uid] == null) {
          DAILY.questRollModes[impQuest.uid] = parseInt(legacy) || 0;
          this.saveQuestRollModes();
        }
        localStorage.removeItem('daily_imperium_roll_' + GAME.char_id);
      }
    } catch (e) { /* ignore migration errors */ }
  },

  saveQuestRollModes() {
    try {
      localStorage.setItem('daily_roll_modes_' + GAME.char_id, JSON.stringify(DAILY.questRollModes || {}));
    } catch (e) {
      console.warn('[AFO_DAILY] Failed to save quest roll modes:', e);
    }
  },

  // Per-quest reward variant map { uid: button }. Missing → quest.variant.default.
  loadQuestVariants() {
    try {
      const saved = localStorage.getItem('daily_variants_' + GAME.char_id);
      DAILY.questVariants = saved ? (JSON.parse(saved) || {}) : {};
    } catch (e) {
      DAILY.questVariants = {};
    }
  },

  saveQuestVariants() {
    try {
      localStorage.setItem('daily_variants_' + GAME.char_id, JSON.stringify(DAILY.questVariants || {}));
    } catch (e) {
      console.warn('[AFO_DAILY] Failed to save quest variants:', e);
    }
  },

  // Per-character USER favorites (array of quest uids). A user preference, NOT
  // run state: untouched by start(), ZERUJ, and the daily auto-reset. The
  // ULUBIONE button selects exactly these (falling back to the dev-curated
  // worth:true list only when the user hasn't starred anything yet).
  loadFavoriteQuests() {
    try {
      const saved = localStorage.getItem('daily_favorites_' + GAME.char_id);
      DAILY.favoriteQuests = saved ? (JSON.parse(saved) || []) : [];
    } catch (e) {
      DAILY.favoriteQuests = [];
    }
  },

  saveFavoriteQuests() {
    try {
      localStorage.setItem('daily_favorites_' + GAME.char_id, JSON.stringify(DAILY.favoriteQuests || []));
    } catch (e) {
      console.warn('[AFO_DAILY] Failed to save favorites:', e);
    }
  },

  // ============================================
  // DAILY AUTO-RESET (00:05 local)
  // ============================================
  // The game re-issues daily quests each day, but the bot's localStorage
  // (daily_completed_/daily_failed_) otherwise persists until the user hits
  // ZERUJ. Auto-clear them once per day at 00:05 local time. Manual ZERUJ stays.

  // Period key for "today" with the boundary at 00:05 local time: shifting the
  // clock back 5 minutes makes the calendar date roll over at 00:05, not 00:00.
  _dailyResetDayKey() {
    const d = new Date(Date.now() - 5 * 60 * 1000);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  },

  // Clear completed/failed for a fresh day. Keeps favorites and per-quest prefs
  // (roll/variant) and session state (skipped/enabled) — those aren't "done today".
  performDailyReset() {
    DAILY.completedQuests = [];
    DAILY.failedQuests = [];
    this.saveCompletedQuests();
    this.saveFailedQuests();
    if ($('#daily_Panel').length) this.renderQuestList();
    GAME.komunikat('[DZIENNE] Nowy dzień — automatyczny reset questów (00:05)');
    console.log('[AFO_DAILY] Auto daily reset for period', this._dailyResetDayKey());
  },

  // Reset once when crossing into a new 00:05 period. No-op while a run is active
  // (don't wipe counters mid-flight — deferred to the next tick after stop) and
  // on the very first run (just record the period, nothing to reset yet).
  checkDailyReset() {
    if (!GAME || !GAME.char_id) return;
    try {
      const key = this._dailyResetDayKey();
      const storageKey = 'daily_lastReset_' + GAME.char_id;
      const stored = localStorage.getItem(storageKey);
      if (stored === key) return;
      if (DAILY.stop === false) return;  // run in progress -> defer
      if (stored !== null) this.performDailyReset();
      localStorage.setItem(storageKey, key);
    } catch (e) {
      console.warn('[AFO_DAILY] checkDailyReset failed:', e);
    }
  },

  // Poll every minute so the reset fires across midnight even with the panel
  // open and no user interaction. Idempotent (single interval).
  startDailyResetWatcher() {
    this.checkDailyReset();
    if (this._dailyResetInterval) return;
    this._dailyResetInterval = setInterval(() => this.checkDailyReset(), 60 * 1000);
  },

  markQuestCurrent(quest) {
    const uid = quest && quest.uid;
    $('.daily_quest_item').removeClass('current');
    const $item = $(`.daily_quest_item[data-quest-uid="${uid}"]`);
    $item.addClass('current');

    // Scroll the quest list so the current quest sits at the top (when possible).
    const item = $item[0];
    const list = document.getElementById('daily_quest_list');
    if (item && list) {
      const delta = item.getBoundingClientRect().top - list.getBoundingClientRect().top;
      list.scrollTo({ top: list.scrollTop + delta, behavior: 'smooth' });
    }
  },

  unbindUIHandlers() {
    // Remove all event handlers to prevent memory leaks
    $('#daily_toggle_all_btn').off('click');
    $('#daily_important_btn').off('click');
    $('#daily_reset_btn').off('click');
    $('#daily_substance_toggle').off('click');
    $('#daily_combat_loc').off('change');
    $('#daily_compressor_toggle').off('click');
    $('#daily_start_btn').off('click');
    $('#daily_pause_btn').off('click');
    $('#daily_stop_btn').off('click');
    // Delegated handlers on #daily_quest_list will be removed with the panel
  },

  bindUIHandlers() {
    // Unbind first to prevent duplicates
    this.unbindUIHandlers();

    // Quest checkbox toggle (keyed by uid — quest names are not unique)
    $('#daily_quest_list').on('change', 'input[type="checkbox"]', (e) => {
      const $item = $(e.target).closest('.daily_quest_item');
      const uid = $item.data('quest-uid');
      const quest = DAILY.questData?.find(q => q.uid === uid);
      const defaultEnabled = quest?.enabled !== false;  // Default is enabled unless explicitly false

      if (e.target.checked) {
        // User checked the box
        DAILY.skippedQuests = DAILY.skippedQuests.filter(n => n !== uid);

        // If quest is disabled by default, track that user explicitly enabled it
        if (!defaultEnabled) {
          if (!DAILY.enabledQuests) DAILY.enabledQuests = [];
          if (!DAILY.enabledQuests.includes(uid)) {
            DAILY.enabledQuests.push(uid);
          }
        }
      } else {
        // User unchecked the box
        if (!DAILY.skippedQuests.includes(uid)) {
          DAILY.skippedQuests.push(uid);
        }

        // Remove from enabledQuests if was there
        if (DAILY.enabledQuests) {
          DAILY.enabledQuests = DAILY.enabledQuests.filter(n => n !== uid);
        }
      }
    });

    // Per-quest dice (kostka) toggle — cycles 0 → 2 (150+) → 3 (200) → 1 (-50) → 0
    $('#daily_quest_list').on('click', '.quest_imp_roll', (e) => {
      e.stopPropagation();
      const uid = $(e.target).closest('.daily_quest_item').data('quest-uid');
      if (!uid) return;
      if (!DAILY.questRollModes) DAILY.questRollModes = {};
      const cycle = { 0: 2, 2: 3, 3: 1, 1: 0 };
      const cur = DAILY.questRollModes[uid] || 0;
      DAILY.questRollModes[uid] = cycle[cur] ?? 0;
      this.saveQuestRollModes();
      this.renderQuestList();
    });

    // Per-quest reward variant toggle — cycles through quest.variant.options
    $('#daily_quest_list').on('click', '.quest_variant', (e) => {
      e.stopPropagation();
      const uid = $(e.target).closest('.daily_quest_item').data('quest-uid');
      const quest = DAILY.questData?.find(q => q.uid === uid);
      if (!quest || !quest.variant || !Array.isArray(quest.variant.options)) return;
      if (!DAILY.questVariants) DAILY.questVariants = {};
      const opts = quest.variant.options;
      const curBtn = DAILY.questVariants[uid] ?? quest.variant.default;
      const curIdx = Math.max(0, opts.findIndex(o => o.button === curBtn));
      const next = opts[(curIdx + 1) % opts.length];
      DAILY.questVariants[uid] = next.button;
      this.saveQuestVariants();
      this.renderQuestList();
    });

    // Per-quest favorite star toggle — adds/removes the uid from user favorites.
    $('#daily_quest_list').on('click', '.quest_fav', (e) => {
      e.stopPropagation();
      const uid = $(e.target).closest('.daily_quest_item').data('quest-uid');
      if (!uid) return;
      if (!DAILY.favoriteQuests) DAILY.favoriteQuests = [];
      const i = DAILY.favoriteQuests.indexOf(uid);
      if (i >= 0) DAILY.favoriteQuests.splice(i, 1);
      else DAILY.favoriteQuests.push(uid);
      this.saveFavoriteQuests();
      this.renderQuestList();
    });

    // Toggle all button - if any unchecked, select all; otherwise deselect all
    $('#daily_toggle_all_btn').on('click', () => {
      const $checkboxes = $('#daily_quest_list input[type="checkbox"]:not(:disabled)');
      const allChecked = $checkboxes.length > 0 && $checkboxes.filter(':not(:checked)').length === 0;
      $checkboxes.each((_, el) => {
        $(el).prop('checked', !allChecked).trigger('change');
      });
    });

    // ULUBIONE button - select only the user's favorite quests (starred via ☆).
    // Falls back to the dev-curated worth:true list when the user hasn't starred
    // anything yet, so the button is still useful out of the box.
    $('#daily_important_btn').on('click', () => {
      const favs = DAILY.favoriteQuests || [];
      const useDefaults = favs.length === 0;
      $('#daily_quest_list input[type="checkbox"]:not(:disabled)').each((_, el) => {
        const $item = $(el).closest('.daily_quest_item');
        const uid = $item.data('quest-uid');
        const quest = DAILY.questData?.find(q => q.uid === uid);
        const isFav = useDefaults ? (quest?.worth === true) : favs.includes(uid);

        $(el).prop('checked', isFav).trigger('change');
      });
      if (useDefaults) {
        GAME.komunikat('[DZIENNE] Brak własnych ulubionych — użyto domyślnych. Oznacz questy gwiazdką ☆.');
      }
    });

    // Reset button - clear all completed and failed
    $('#daily_reset_btn').on('click', () => {
      if (confirm('Czy na pewno chcesz zresetować wszystkie dzienne questy?')) {
        DAILY.completedQuests = [];
        DAILY.skippedQuests = [];
        DAILY.failedQuests = [];
        DAILY.enabledQuests = [];  // back to JSON-default selection, no stale opt-ins
        this.saveCompletedQuests();
        this.saveFailedQuests();
        this.renderQuestList();
        GAME.komunikat('[DZIENNE] Zresetowano wszystkie questy');
      }
    });

    // Substance toggle (click to switch between x20 and ostateczna)
    $('#daily_substance_toggle').on('click', (e) => {
      const $toggle = $(e.target);
      const currentValue = $toggle.attr('data-value');
      const newValue = currentValue === 'x20' ? 'ostateczna' : 'x20';
      $toggle.attr('data-value', newValue);
      $toggle.text(newValue === 'x20' ? 'x20' : 'ost.');
      DAILY.substance = newValue;
    });

    // Combat location selection
    $('#daily_combat_loc').on('change', (e) => {
      DAILY.combatLoc = $(e.target).val();
      console.log('[AFO_DAILY] Combat location changed:', DAILY.combatLoc);
    });

    // Initialize combatLoc from current dropdown value
    DAILY.combatLoc = $('#daily_combat_loc').val() || 'current';
    console.log('[AFO_DAILY] Combat location initialized:', DAILY.combatLoc);

    // Use compressor (zegarek) toggle - click to switch TAK/NIE
    $('#daily_compressor_toggle').on('click', (e) => {
      const $toggle = $(e.target);
      const currentValue = $toggle.attr('data-value');
      const newValue = currentValue === 'off' ? 'on' : 'off';
      $toggle.attr('data-value', newValue);
      $toggle.text(newValue === 'on' ? 'TAK' : 'NIE');
      $toggle.css('background', newValue === 'on' ? '#4CAF50' : '#555');
      DAILY.useCompressor = (newValue === 'on');
      console.log('[AFO_DAILY] useCompressor:', DAILY.useCompressor);
    });

    // Start button
    $('#daily_start_btn').on('click', () => {
      this.start();
    });

    // Pause button
    $('#daily_pause_btn').on('click', () => {
      if (DAILY.paused) {
        this.resume();
      } else {
        this.pause();
      }
    });

    // Stop button
    $('#daily_stop_btn').on('click', () => {
      this.stop('Zatrzymano przez użytkownika');
    });
  },

  // ============================================
  // MAIN FLOW
  // ============================================

  start() {
    if (!DAILY.stop) {
      GAME.komunikat('[DZIENNE] Już aktywne!');
      return;
    }

    // Build quest queue from CHECKED quests only. isQuestChecked() is the exact
    // same predicate renderQuestList() uses for the checkbox. As a hard guarantee
    // that "what runs" never diverges from "what the user SEES ticked", we also
    // intersect with the live checkbox DOM: any box the user left UNCHECKED is
    // excluded even if some state desynced. (A box can only ADD exclusions here,
    // never re-include — so it's strictly conservative.) Falls back to
    // isQuestChecked alone if the panel list isn't rendered.
    const currentBorn = GAME.char_data.reborn;

    const $boxes = $('#daily_quest_list input[type="checkbox"]');
    const uncheckedInDom = new Set();
    if ($boxes.length > 0) {
      $boxes.each((_, el) => {
        if (!el.checked) {
          const uid = $(el).closest('.daily_quest_item').data('quest-uid');
          if (uid) uncheckedInDom.add(uid);
        }
      });
    }

    const availableQuests = DAILY.questData
      .filter(q => q.born.includes(currentBorn))
      .filter(q => this.isQuestAvailable(q))
      .filter(q => this.isQuestChecked(q))
      .filter(q => !uncheckedInDom.has(q.uid))  // visible uncheck always wins
      .sort((a, b) => (a.priority || 99) - (b.priority || 99));

    // Diagnostic: log exactly what will run, and flag any desync (isQuestChecked
    // said yes but the UI box was unchecked — the reported "pobrało mimo
    // odznaczenia" bug). With once-a-day testing this pins it down in one run.
    const desync = DAILY.questData
      .filter(q => q.born.includes(currentBorn) && this.isQuestAvailable(q))
      .filter(q => this.isQuestChecked(q) && uncheckedInDom.has(q.uid))
      .map(q => q.name);
    if (desync.length) {
      console.warn('[AFO_DAILY] Selection desync — isQuestChecked=true but UI unchecked (EXCLUDED):', desync);
    }
    console.log('[AFO_DAILY] Queue selection:', availableQuests.map(q => q.name));

    if (availableQuests.length === 0) {
      GAME.komunikat('[DZIENNE] Brak questów do wykonania!');
      return;
    }

    // Group portal quests together
    DAILY.questQueue = this.groupPortalQuests(availableQuests);

    // Reset state - FULL RESET including completed quests
    DAILY.stop = false;
    DAILY.paused = false;
    DAILY.currentQuestIdx = 0;
    DAILY.currentStageIdx = 0;
    DAILY.completedQuests = [];  // Reset completed quests!
    DAILY._runSkipped = [];      // Per-run skip log for the end-of-run report
    DAILY.ownEmpire = GAME.char_data.empire;
    DAILY.isNavigating = false;
    DAILY.isTeleporting = false;
    DAILY.isInCombat = false;
    DAILY.inPortal = false;
    DAILY.portalGroup = [];
    DAILY.portalGroupIdx = 0;
    // Reset waiting (timer/expedition) quests so a leftover from a previous run
    // can't later complete and push a uid into THIS run's completedQuests
    // (cross-run counter inflation). clearAllTimeouts() below only clears
    // setTimeouts, not these setInterval handles, so clear them explicitly:
    // a stale _waitingCheckInterval could otherwise tick on the fresh run
    // (stop=false, waitingQuests empty) and fire a premature stop() at ~1468.
    DAILY.waitingQuests = [];
    DAILY._processingWaitingQuest = false;
    if (DAILY._waitingCheckInterval) { clearInterval(DAILY._waitingCheckInterval); DAILY._waitingCheckInterval = null; }
    if (DAILY._timerUpdateInterval) { clearInterval(DAILY._timerUpdateInterval); DAILY._timerUpdateInterval = null; }
    DAILY._dialogAttempts = 0;
    DAILY._verifyReopen = false;
    DAILY._pauseChecked = null;  // drop any stale pause snapshot
    DAILY._currentQuest = null;

    // Reset Anielska batch state so a restart never stays stuck on a stale
    // _anielskaBatchActive flag (which would block re-entry in processNextQuest).
    this.resetAnielskaState();

    // Clear any pending timeouts from previous runs
    this.clearAllTimeouts();

    // Update UI - hide START, show PAUZA and PRZERWIJ
    $('#daily_start_btn').addClass('hidden');
    $('#daily_pause_btn').removeClass('hidden').text('PAUZA');
    $('#daily_stop_btn').removeClass('hidden');

    // Lock the list while running: re-render (disables checkboxes via the
    // editingLocked rule) and disable the queue-editing buttons. The user edits
    // by pausing; changes apply on WZNÓW.
    this.renderQuestList();
    this.setQueueButtonsEnabled(false);

    this.updateStatus(`Rozpoczynam... (${DAILY.questQueue.length} questów)`);
    console.log('[AFO_DAILY] Started with', DAILY.questQueue.length, 'quests');

    // Stop other modules
    RESP.stop = true;
    PVP.stop = true;
    LPVM.Stop = true;
    RES.stop = true;
    CODE.stop = true;

    // Start processing
    setTimeout(() => this.processNextQuest(), 500);
  },

  pause() {
    if (DAILY.stop || DAILY.paused) return;

    DAILY.paused = true;
    PVP.stop = true;  // Stop AFO_PVP if running
    RES.stop = true;  // Stop resource collection if running
    this.stopLPVM();  // Stop LPVM if running (bounty quests)
    this.stopAutoExpeditions();  // Stop auto expeditions if running
    $('#daily_pause_btn').text('WZNÓW');
    // Snapshot the current selection so WZNÓW can apply ONLY the user's edits
    // (delta), not a full recompute (which would re-add prior-session completions).
    DAILY._pauseChecked = this.snapshotCheckedSelection();
    // Unlock the list so the user can edit it while paused; changes apply on WZNÓW.
    this.renderQuestList();
    this.setQueueButtonsEnabled(true);
    this.updateStatus('⏸ Wstrzymano — możesz edytować listę, WZNÓW zastosuje zmiany');
    console.log('[AFO_DAILY] Paused');
  },

  resume() {
    if (DAILY.stop || !DAILY.paused) return;

    DAILY.paused = false;
    $('#daily_pause_btn').text('PAUZA');
    this.updateStatus('Wznawianie...');
    console.log('[AFO_DAILY] Resumed');

    // Apply any checkbox edits made while paused (add/remove), then re-lock the
    // list (re-render disables checkboxes via editingLocked) and the buttons.
    this.reconcileQueueWithSelection();
    this.renderQuestList();
    this.setQueueButtonsEnabled(false);

    // Handle Anielska karta batch - resume combat loop
    if (DAILY._anielskaBatchActive) {
      console.log('[AFO_DAILY] Resuming Anielska batch combat');
      setTimeout(() => this.anielskaCombatLoop(), 300);
      return;
    }

    // Handle bounty quest - resume bounty loop
    if (DAILY._bountyQuest) {
      console.log('[AFO_DAILY] Resuming bounty loop');
      setTimeout(() => this.bountyLoop(), 300);
      return;
    }

    // Handle expedition quest - resume expedition loop
    if (DAILY._expeditionQuest) {
      console.log('[AFO_DAILY] Resuming expedition loop');
      setTimeout(() => this.expeditionLoop(), 300);
      return;
    }

    // If we were in combat, resume combat loop, otherwise continue quest processing
    if (DAILY.isInCombat && DAILY._combatQuest) {
      setTimeout(() => this.combatLoop(), 300);
    } else {
      // Continue from where we were. Re-route via processQuest (NOT
      // navigateToQuestNPC): processQuest re-establishes the full location
      // routing — teleport if off-location, portal entry for portal quests,
      // already-on-location shortcut otherwise. navigateToQuestNPC assumed the
      // NPC was on the CURRENT map, so resuming mid-approach to a portal/teleport
      // quest sent it to stale JSON coords and crashed easystar (out-of-grid).
      const quest = DAILY._currentQuest || DAILY.questQueue[DAILY.currentQuestIdx];
      if (quest) {
        setTimeout(() => this.processQuest(quest), 300);
      } else {
        setTimeout(() => this.processNextQuest(), 500);
      }
    }
  },

  stop(reason) {
    console.log('[AFO_DAILY] Stopped:', reason);

    DAILY.stop = true;
    DAILY.paused = false;
    DAILY.isNavigating = false;
    DAILY.isTeleporting = false;
    DAILY.isInCombat = false;
    PVP.stop = true;  // Stop AFO_PVP if running
    RES.stop = true;  // Stop resource collection if running
    this.stopLPVM();  // Stop LPVM if running (bounty quests)
    this.stopAutoExpeditions();  // Stop auto expeditions if running

    // Clear all pending timeouts to prevent phantom operations
    this.clearAllTimeouts();

    // Clear bounty state
    DAILY._bountyQuest = null;
    DAILY._bountyRequires = null;

    // Clear expedition state
    DAILY._expeditionQuest = null;
    DAILY._expeditionRequires = null;

    // Update UI - show START, hide PAUZA and PRZERWIJ
    $('#daily_start_btn').removeClass('hidden');
    $('#daily_pause_btn').addClass('hidden').text('PAUZA');
    $('#daily_stop_btn').addClass('hidden');

    this.updateStatus(`Zatrzymano: ${reason}`);
    this.renderQuestList();
    this.setQueueButtonsEnabled(true);  // run over -> list editable again

    const completed = DAILY.completedQuests.length;
    // questQueue collapses each portal group into ONE entry (the group-start
    // quest holds the whole group on _portalGroup); the other members are
    // completed inside the portal and counted individually in completedQuests.
    // Count group members so the denominator matches the individual quests
    // (e.g. 52, not 46). Non-portal entries have no _portalGroup -> weight 1.
    const total = DAILY.questQueue.reduce(
      (acc, q) => acc + (q._portalGroup ? q._portalGroup.length : 1), 0);
    GAME.komunikat(`[DZIENNE] ${reason}. Wykonano: ${completed}/${total}`);

    // End-of-run report. With once-a-day testing this is the cheapest way to see
    // exactly what happened in the single run — names of anything the bot
    // skipped/failed (it can only test once, so maximize diagnostic signal).
    const skipped = DAILY._runSkipped || [];
    if (skipped.length) {
      GAME.komunikat(`[DZIENNE] Pominięto ${skipped.length}: ${skipped.join(', ')}`);
    }
    console.log('[AFO_DAILY] Run report —',
      'ukończono:', completed, '/', total,
      '| pominięto:', skipped.length, skipped,
      '| kolejka(wpisy):', DAILY.questQueue.length,
      '| idx:', DAILY.currentQuestIdx);
  },

  // ============================================
  // QUEST GROUPING
  // ============================================

  groupPortalQuests(quests) {
    // Group quests by portal (same innerLocId and same startLoc)
    // IMPORTANT: Maintain the original priority order - quests are already sorted by priority
    const groups = {};
    const result = [];
    const processedGroups = new Set();

    // First pass: identify portal groups
    quests.forEach(quest => {
      const portal = quest.location?.portal;
      if (portal && portal.innerLocId) {
        const key = `${quest.location.locId}_${portal.innerLocId}`;
        if (!groups[key]) {
          groups[key] = [];
        }
        groups[key].push(quest);
      }
    });

    // Second pass: build result maintaining priority order
    // When we encounter a portal quest, add entire group (if not already processed)
    quests.forEach(quest => {
      const portal = quest.location?.portal;
      if (portal && portal.innerLocId) {
        const key = `${quest.location.locId}_${portal.innerLocId}`;
        if (!processedGroups.has(key)) {
          // First time seeing this group - add the first quest as entry point
          const group = groups[key];
          group[0]._isPortalGroupStart = true;
          group[0]._portalGroup = group;
          result.push(group[0]);
          processedGroups.add(key);
        }
        // Other quests in group will be processed within portal
      } else {
        // Non-portal quest - add directly maintaining priority order
        result.push(quest);
      }
    });

    return result;
  },

  // ============================================
  // QUEST PROCESSING
  // ============================================

  processNextQuest() {
    if (DAILY.stop || DAILY.paused) return;

    // Check if processing portal group
    if (DAILY.inPortal && DAILY.portalGroup.length > 0) {
      if (DAILY.portalGroupIdx < DAILY.portalGroup.length) {
        const quest = DAILY.portalGroup[DAILY.portalGroupIdx];
        this.processQuest(quest);
        return;
      } else {
        // All quests in portal done, exit
        this.exitPortal();
        return;
      }
    }

    // Check if done with regular queue
    if (DAILY.currentQuestIdx >= DAILY.questQueue.length) {
      // Check waiting quests before stopping
      if (this.checkWaitingQuests()) {
        return; // Processing a waiting quest
      }
      this.stop('Wykonano wszystkie questy!');
      return;
    }

    const quest = DAILY.questQueue[DAILY.currentQuestIdx];

    // Check if this is a portal group start
    if (quest._isPortalGroupStart && quest._portalGroup) {
      DAILY.portalGroup = quest._portalGroup;
      DAILY.portalGroupIdx = 0;
      DAILY.inPortal = false; // Not yet in portal
    }

    this.processQuest(quest);
  },

  /**
   * Check if any waiting quests are ready to complete
   * Returns true if processing a waiting quest or staying in standby, false if should stop
   */
  checkWaitingQuests() {
    if (!DAILY.waitingQuests || DAILY.waitingQuests.length === 0) {
      return false; // No waiting quests, can stop
    }

    const now = Date.now();

    // Update endTime from track_quest for all waiting quests
    DAILY.waitingQuests.forEach(w => {
      if (w.qbId) {
        const trackTimer = $(`#track_quest_${w.qbId} .timer[data-end]`);
        if (trackTimer.length > 0) {
          const dataEnd = parseInt(trackTimer.attr('data-end'));
          if (dataEnd > 0) {
            w.endTime = dataEnd * 1000;
          }
        }
      }
    });

    // Find quests that are ready (timer expired OR track_quest shows green)
    const readyQuests = DAILY.waitingQuests.filter(w => {
      // Check if timer expired
      if (now >= w.endTime) {
        return true;
      }

      // Check if track_quest shows green (quest might be completable via other means)
      if (w.qbId) {
        const trackQuest = $(`#track_quest_${w.qbId}`);
        if (trackQuest.find('.green').length > 0) {
          return true;
        }
      }

      return false;
    });

    if (readyQuests.length > 0) {
      // Process first ready quest
      const waitData = readyQuests[0];
      console.log('[AFO_DAILY] Waiting quest ready:', waitData.name);

      // Remove from waiting list
      DAILY.waitingQuests = DAILY.waitingQuests.filter(w => w.uid !== waitData.uid);

      // Set flag to prevent scheduleWaitingCheck from calling stop() while we're processing
      DAILY._processingWaitingQuest = true;

      this.updateStatus(`${waitData.name}: Timer zakończony, kończę quest`);
      this.renderQuestList();

      // Navigate back to quest NPC to finish
      const quest = waitData.quest;
      this.goToQuestLocation(quest, () => {
        this.navigateToQuestNPC(quest);
      });

      return true;
    }

    // No ready quests but there are pending - stay in STANDBY mode
    console.log('[AFO_DAILY] Standby mode - waiting for', DAILY.waitingQuests.length, 'quests');
    this.updateWaitingQuestsUI();

    // Return true to prevent stop() from being called
    // Schedule periodic checks
    this.scheduleWaitingCheck();

    return true; // Stay active in standby
  },

  /**
   * Schedule periodic check for waiting quests
   */
  scheduleWaitingCheck() {
    if (DAILY._waitingCheckInterval) {
      clearInterval(DAILY._waitingCheckInterval);
    }

    // Start 1-second timer update for smooth countdown display
    this.startWaitingTimerUpdate();

    // Check every 5 seconds for quest completion
    DAILY._waitingCheckInterval = setInterval(() => {
      if (DAILY.stop || !DAILY.waitingQuests || DAILY.waitingQuests.length === 0) {
        clearInterval(DAILY._waitingCheckInterval);
        DAILY._waitingCheckInterval = null;
        this.stopWaitingTimerUpdate();
        // Only stop if not currently processing a waiting quest
        if (!DAILY.stop && !DAILY._processingWaitingQuest && DAILY.waitingQuests?.length === 0) {
          this.stop('Wykonano wszystkie questy!');
        }
        return;
      }

      // Check if any are ready
      if (this.checkWaitingQuests()) {
        // A quest became ready and is being processed
        clearInterval(DAILY._waitingCheckInterval);
        DAILY._waitingCheckInterval = null;
        this.stopWaitingTimerUpdate();
      }
    }, 5000);
  },

  /**
   * Start 1-second interval to update waiting quest timers in UI
   */
  startWaitingTimerUpdate() {
    if (DAILY._timerUpdateInterval) {
      clearInterval(DAILY._timerUpdateInterval);
    }

    // Update timer display every second
    DAILY._timerUpdateInterval = setInterval(() => {
      if (DAILY.stop || !DAILY.waitingQuests || DAILY.waitingQuests.length === 0) {
        this.stopWaitingTimerUpdate();
        return;
      }

      // Update each waiting quest's timer display
      DAILY.waitingQuests.forEach(waitData => {
        if (!waitData.qbId) return;

        const $item = $(`.daily_quest_item[data-quest-uid="${waitData.uid}"]`);
        let $timer = $item.find('.quest_timer');

        // Try to get timer from track_quest first (live game timer)
        const trackTimer = $(`#track_quest_${waitData.qbId} .timer`);
        let timerText = '';

        if (trackTimer.length > 0) {
          timerText = trackTimer.text().trim();
        }

        // Fallback to calculated time if track_quest not available
        if (!timerText && waitData.endTime) {
          const remaining = Math.max(0, waitData.endTime - Date.now());
          const mins = Math.floor(remaining / 60000);
          const secs = Math.floor((remaining % 60000) / 1000);
          timerText = `${mins}:${secs.toString().padStart(2, '0')}`;
        }

        if (timerText) {
          if ($timer.length > 0) {
            $timer.text(`⏱ ${timerText}`);
          } else {
            // Insert timer span if not exists
            $item.find('.quest_name').after(`<span class="quest_timer">⏱ ${timerText}</span>`);
          }
        }
      });

      // NOTE: Don't call updateWaitingStatus() here - it would override active task status
      // The waiting status is only shown in standby mode (when all regular quests are done)
    }, 1000);
  },

  /**
   * Stop the timer update interval
   */
  stopWaitingTimerUpdate() {
    if (DAILY._timerUpdateInterval) {
      clearInterval(DAILY._timerUpdateInterval);
      DAILY._timerUpdateInterval = null;
    }
  },

  /**
   * Update status bar with waiting quest info
   */
  updateWaitingStatus() {
    if (!DAILY.waitingQuests || DAILY.waitingQuests.length === 0) return;

    const now = Date.now();
    let closestEnd = Infinity;

    DAILY.waitingQuests.forEach(w => {
      // Try to get accurate time from track_quest
      if (w.qbId) {
        const timerEl = $(`#track_quest_${w.qbId} .timer[data-end]`);
        if (timerEl.length > 0) {
          const dataEnd = parseInt(timerEl.attr('data-end'));
          if (dataEnd > 0) {
            w.endTime = dataEnd * 1000;
          }
        }
      }

      const remaining = Math.max(0, w.endTime - now);
      if (remaining < closestEnd) {
        closestEnd = remaining;
      }
    });

    if (closestEnd < Infinity) {
      const mins = Math.floor(closestEnd / 60000);
      const secs = Math.floor((closestEnd % 60000) / 1000);
      this.updateStatus(`Oczekujące: ${DAILY.waitingQuests.length} (następny za ${mins}:${secs.toString().padStart(2, '0')})`);
    }
  },


  /**
   * Update UI for waiting quests
   */
  updateWaitingQuestsUI() {
    if (!DAILY.waitingQuests || DAILY.waitingQuests.length === 0) return;

    const now = Date.now();
    let closestEnd = Infinity;

    DAILY.waitingQuests.forEach(w => {
      const remaining = Math.max(0, w.endTime - now);
      if (remaining < closestEnd) {
        closestEnd = remaining;
      }
    });

    if (closestEnd < Infinity) {
      const mins = Math.floor(closestEnd / 60000);
      const secs = Math.floor((closestEnd % 60000) / 1000);
      this.updateStatus(`Oczekujące: ${DAILY.waitingQuests.length} (następny za ${mins}:${secs.toString().padStart(2, '0')})`);
    }

    // Re-render to update timers
    this.renderQuestList();

    // Schedule next check
    if (closestEnd > 0) {
      setTimeout(() => {
        if (!DAILY.stop && DAILY.currentQuestIdx >= DAILY.questQueue.length) {
          this.checkWaitingQuests();
        }
      }, Math.min(closestEnd + 1000, 30000)); // Check when timer expires or every 30s
    }
  },

  /**
   * Go to quest location for waiting quest completion
   */
  goToQuestLocation(quest, callback) {
    // Always set _currentQuest so afterTeleport() knows which quest we're processing
    // This is crucial for waiting quests where quest is not in questQueue
    DAILY._currentQuest = quest;

    switch (quest.locationType) {
      case 'private_planet':
        this.goToPrivatePlanet(quest);
        DAILY._afterTeleportCallback = callback;
        break;
      case 'clan_planet':
        this.goToClanPlanet(quest);
        DAILY._afterTeleportCallback = callback;
        break;
      case 'empire_hq':
        this.goToEmpireHQ(quest);
        DAILY._afterTeleportCallback = callback;
        break;
      case 'normal':
      default:
        // Check if need to teleport
        const locId = quest.location?.locId;
        if (locId && GAME.char_data.loc !== locId) {
          this.updateStatus(`Teleport: ${quest.location.name || locId}`);
          DAILY.isTeleporting = true;
          DAILY._afterTeleportCallback = callback;
          GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });
        } else {
          callback();
        }
        break;
    }
  },

  processQuest(quest) {
    if (DAILY.stop || DAILY.paused) return;

    this.markQuestCurrent(quest);
    this.updateStatus(`Quest: ${quest.name}`);
    console.log('[AFO_DAILY] Processing quest:', quest.name);

    // SPECIAL CASE: Anielska karta quests (batch process lvl1-3 together)
    if (quest.name.startsWith('Anielska karta[LvL') && !DAILY._anielskaBatchActive) {
      console.log('[AFO_DAILY] Detected Anielska karta quest - starting batch handler');
      this.handleAnielskaBatch(quest);
      return;
    }

    // Navigate based on location type
    switch (quest.locationType) {
      case 'private_planet':
        this.goToPrivatePlanet(quest);
        break;
      case 'clan_planet':
        this.goToClanPlanet(quest);
        break;
      case 'empire_hq':
        this.goToEmpireHQ(quest);
        break;
      case 'normal':
      default:
        this.goToNormalLocation(quest);
        break;
    }
  },

  // ============================================
  // NAVIGATION - LOCATION TYPES
  // ============================================

  goToNormalLocation(quest) {
    const locId = quest.location.locId;
    const portal = quest.location.portal;

    // BUG FIX: If we're inside a portal from a PREVIOUS quest, exit it first before going anywhere else
    // This can happen when portal quest completes and next quest is on a different location
    // We need to walk to portal exit and use a:6 to leave, then teleport normally
    const prevQuest = DAILY.questQueue[DAILY.currentQuestIdx - 1];
    const prevPortal = prevQuest?.location?.portal;
    if (DAILY.inPortal && prevPortal?.innerLocId && GAME.char_data.loc === prevPortal.innerLocId) {
      console.log('[AFO_DAILY] Still inside portal at', prevPortal.innerLocId, '- exiting first before teleporting to', locId);
      this.navigateToCoords(prevPortal.exit.x, prevPortal.exit.y, async () => {
        console.log('[AFO_DAILY] At portal exit, using portal to leave');
        // Wait for the actual loc change instead of a blind 1500ms (prevents
        // teleporting to the next quest while still stuck inside the portal).
        const left = await this.usePortalExit(prevPortal.innerLocId);
        if (DAILY.stop || DAILY.paused) return;
        DAILY.inPortal = false;
        if (!left) console.warn('[AFO_DAILY] Portal exit unconfirmed (loc:', GAME.char_data.loc, ') - continuing anyway');
        else console.log('[AFO_DAILY] Portal exit complete, now continuing to quest location (loc:', GAME.char_data.loc, ')');
        // Now proceed with normal teleport - call goToNormalLocation again
        this.goToNormalLocation(quest);
      });
      return;
    }

    // Check if need portal entry first (only if portal has entry coords)
    if (portal && portal.entry && !DAILY.inPortal) {
      this.goToPortalEntry(quest);
      return;
    }

    // Special case: quest has portal.exit but no portal.entry
    // This means we're already inside the portal location (e.g. Boski Ulepszacz on Vestria)
    if (portal && portal.exit && !portal.entry && GAME.char_data.loc === locId) {
      console.log('[AFO_DAILY] Already inside portal location (no entry needed):', locId);
      DAILY.inPortal = true;
      DAILY._currentQuest = quest;
      this.navigateToQuestNPC(quest);
      return;
    }

    // If already on location - skip teleport (optimization for multi-quest on same loc)
    if (GAME.char_data.loc === locId) {
      console.log('[AFO_DAILY] Already on location', locId, '- skipping teleport');

      // Check map_quests immediately - same logic as waitForMapQuests
      const questData = this.findQuestByName(quest.name);
      if (questData) {
        console.log('[AFO_DAILY] Quest found on map, navigating to NPC');
        this.navigateToQuestNPC(quest);
      } else {
        // Quest not on map - try navigating to JSON coords before marking complete
        const coords = quest.location?.coords;
        if (coords) {
          console.log('[AFO_DAILY] Quest not in map_quests, navigating to JSON coords:', coords);
          this.navigateToCoords(coords.x, coords.y, () => {
            const questDataAfterNav = this.findQuestByName(quest.name);
            if (questDataAfterNav) {
              this.startDialog(quest, questDataAfterNav.qb_id);
            } else {
              // Check if ANY quest is at these coords - name might differ
              const anyQuestHere = this.findQuestAtCoords(coords.x, coords.y);
              if (anyQuestHere) {
                console.log('[AFO_DAILY] Found quest with different name:', anyQuestHere.data.name, '- starting dialog');
                this.startDialog(quest, anyQuestHere.qb_id);
              } else {
                // Still not found - truly completed
                console.log('[AFO_DAILY] Quest still not found after navigating - marking complete:', quest.name);
                this.markQuestComplete(quest);
                this.advanceQuestQueue();
              }
            }
          });
        } else {
          console.log('[AFO_DAILY] Quest not in map_quests and no coords - marking complete:', quest.name);
          this.markQuestComplete(quest);
          this.advanceQuestQueue();
        }
      }
      return;
    }

    // If in portal, navigate within portal
    if (DAILY.inPortal) {
      console.log('[AFO_DAILY] In portal - navigating within portal');
      this.navigateToQuestNPC(quest);
      return;
    }

    // Teleport
    this.updateStatus(`Teleport: ${quest.location.name || locId}`);
    console.log('[AFO_DAILY] Teleporting to location', locId);
    DAILY.isTeleporting = true;
    DAILY._currentQuest = quest;
    DAILY._teleportStartTime = Date.now();
    DAILY._expectedLocId = locId;
    GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });

    // Teleport timeout - if no socket response within 2.5s, force afterTeleport
    setTimeout(() => {
      if (DAILY.isTeleporting && DAILY._teleportStartTime &&
        Date.now() - DAILY._teleportStartTime >= 2000) {
        console.warn('[AFO_DAILY] Teleport timeout - forcing afterTeleport');
        DAILY.isTeleporting = false;
        this.afterTeleport();
      }
    }, 2500);
    // Continue in handleSockets
  },

  goToPrivatePlanet(quest) {
    // Check if already on private planet - skip return+teleport
    if (this.isOnPrivatePlanet()) {
      console.log('[AFO_DAILY] Already on private planet, skipping teleport');
      DAILY._currentQuest = quest;
      this.navigateToQuestNPC(quest);
      return;
    }

    // First do return action to leave current location cleanly
    this.updateStatus('Powrót...');
    GAME.socket.emit('ga', { a: 16 });

    setTimeout(() => {
      if (DAILY.stop || DAILY.paused) return;
      this.updateStatus('Teleport: Prywatna planeta');
      DAILY.isTeleporting = true;
      DAILY._currentQuest = quest;
      GAME.socket.emit('ga', { a: 15, type: 13 });
    }, 1000);  // 1s delay for server sync
  },

  goToClanPlanet(quest) {
    // Check if already on clan planet - skip return+teleport
    if (this.isOnClanPlanet()) {
      console.log('[AFO_DAILY] Already on clan planet, skipping teleport');
      DAILY._currentQuest = quest;
      this.navigateToQuestNPC(quest);
      return;
    }

    // First do return action
    this.updateStatus('Powrót...');
    GAME.socket.emit('ga', { a: 16 });

    setTimeout(() => {
      if (DAILY.stop || DAILY.paused) return;
      this.updateStatus('Teleport: Planeta klanowa');
      DAILY.isTeleporting = true;
      DAILY._currentQuest = quest;
      GAME.socket.emit('ga', { a: 39, type: 32 });
    }, 1000);  // 1s delay for server sync
  },

  goToEmpireHQ(quest) {
    // Check if already on own empire HQ - skip return+teleport
    if (this.isOnOwnEmpireHQ()) {
      console.log('[AFO_DAILY] Already on empire HQ, skipping teleport');
      DAILY._currentQuest = quest;
      DAILY.inEmpire = true;
      this.navigateToQuestNPC(quest);
      return;
    }

    // First do return action
    this.updateStatus('Powrót...');
    GAME.socket.emit('ga', { a: 16 });

    setTimeout(() => {
      if (DAILY.stop || DAILY.paused) return;
      this.updateStatus('Wchodzę na siedzibę imperium');
      DAILY.isTeleporting = true;
      DAILY.inEmpire = true;
      DAILY._currentQuest = quest;
      GAME.socket.emit('ga', { a: 50, type: 5, e: DAILY.ownEmpire });
    }, 1000);  // 1s delay for server sync
  },

  // Helper: Check if on private planet
  isOnPrivatePlanet() {
    const locName = GAME.current_loc?.name || '';
    return locName.includes('Prywatna') || locName.includes('prywatna');
  },

  // Helper: Check if on clan planet
  isOnClanPlanet() {
    const locName = GAME.current_loc?.name || '';
    return locName.includes('Klanow') || locName.includes('klanow');
  },

  // Helper: Check if on own empire HQ
  isOnOwnEmpireHQ() {
    const locName = GAME.current_loc?.name || '';
    // Empire HQ names typically include "Siedziba" and empire indicator
    return locName.includes('Siedziba') && DAILY.inEmpire;
  },

  goToPortalEntry(quest) {
    const portal = quest.location.portal;
    const locId = quest.location.locId;

    // First teleport to start location if not there
    if (GAME.char_data.loc !== locId) {
      this.updateStatus(`Teleport: ${quest.location.name || locId}`);
      DAILY.isTeleporting = true;
      GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });
      // Will call goToPortalEntry again after teleport
      return;
    }

    // Navigate to portal entry coords
    this.updateStatus('Idę do portalu...');
    DAILY._currentQuest = quest;  // Save for portal check
    this.navigateToCoords(portal.entry.x, portal.entry.y, () => {
      // We've arrived at portal entry - use the portal!
      console.log('[AFO_DAILY] Arrived at portal entry, using portal');
      DAILY.isTeleporting = true;
      DAILY.currentPortalLocId = portal.innerLocId;
      // Small delay before using portal, then emit via socket
      setTimeout(() => {
        console.log('[AFO_DAILY] Emitting portal use command');
        GAME.socket.emit('ga', { a: 6 });  // Use portal via socket

        // Wait for map to load after portal transition, then continue
        setTimeout(() => {
          if (DAILY.stop || DAILY.paused) return;
          console.log('[AFO_DAILY] Portal transition complete, continuing to NPC');
          DAILY.isTeleporting = false;
          DAILY.inPortal = true;
          DAILY.currentPortalLocId = 0;
          this.afterTeleport();
        }, 2000);  // 2 second delay for portal loading
      }, 300);
    });
  },

  exitPortal() {
    if (!DAILY.inPortal) {
      this.advanceQuestQueue();
      return;
    }

    const currentQuest = DAILY.portalGroup[0];
    const portal = currentQuest?.location?.portal;

    if (!portal) {
      DAILY.inPortal = false;
      this.advanceQuestQueue();
      return;
    }

    this.updateStatus('Wychodzę z portalu...');
    this.navigateToCoords(portal.exit.x, portal.exit.y, async () => {
      // We've arrived at portal exit - use the portal to exit!
      console.log('[AFO_DAILY] Arrived at portal exit, using portal');
      DAILY.isTeleporting = true;

      // Wait for the character to ACTUALLY leave the portal (loc changes away
      // from innerLocId) instead of a blind 2s. Prevents the "stuck inside
      // portal -> next teleport fails" bug.
      const left = await this.usePortalExit(portal.innerLocId);
      if (DAILY.stop || DAILY.paused) return;
      DAILY.isTeleporting = false;
      DAILY.inPortal = false;
      if (!left) {
        console.warn('[AFO_DAILY] Portal exit unconfirmed after retries (loc:', GAME.char_data.loc, ') - advancing anyway (pause/resume recovers if stuck)');
      } else {
        console.log('[AFO_DAILY] Portal exit complete (loc:', GAME.char_data.loc, ')');
      }
      this.advanceQuestQueue();
    });
  },

  // ============================================
  // NAVIGATION - PATHFINDING
  // ============================================

  navigateToQuestNPC(quest) {
    // Find quest in GAME.map_quests by name
    const questData = this.findQuestByName(quest.name);

    if (questData) {
      const [x, y] = questData.coords;

      // Save NPC coords for return navigation (dynamic quests like private/clan planet)
      // These coords are from GAME.map_quests which reflect the actual quest position
      if (quest.locationType === 'private_planet' || quest.locationType === 'clan_planet') {
        // Keep persisting the same coords throughout the entire quest
        // Important for multi-stage quests like "Rozwój Planety"
        if (!DAILY._questNpcCoords || DAILY._questNpcCoords.questName !== quest.name) {
          DAILY._questNpcCoords = { x, y, locationType: quest.locationType, questName: quest.name };
        }
        DAILY._dynamicNpcCoords = DAILY._questNpcCoords;
        console.log('[AFO_DAILY] Saved dynamic NPC coords:', DAILY._dynamicNpcCoords);
      }

      this.updateStatus(`Idę do NPC (${x}, ${y})`);
      this.navigateToCoords(x, y, () => {
        this.startDialog(quest, questData.qb_id);
      });
    } else {
      // Quest not found on map - check if it might be already completed
      // (GAME.map_quests has false entry or quest disappeared)
      console.log('[AFO_DAILY] Quest not found on map, checking if completed:', quest.name);

      // Check if quest was previously available (we have coords) but now gone
      const coords = quest.location.coords;
      if (coords) {
        // Navigate to coords and check again
        this.updateStatus(`Sprawdzam quest: ${quest.name}`);
        this.navigateToCoords(coords.x, coords.y, () => {
          const found = this.findQuestByName(quest.name);
          if (found) {
            this.startDialog(quest, found.qb_id);
          } else {
            // Quest is gone from map = completed!
            console.log('[AFO_DAILY] Quest disappeared from map - marking as complete:', quest.name);
            this.onQuestComplete(quest);
          }
        });
      } else {
        // No coords at all - quest is definitely complete or unavailable
        console.log('[AFO_DAILY] Quest has no coords and not on map - marking as complete:', quest.name);
        this.onQuestComplete(quest);
      }
    }
  },

  findQuestByName(name) {
    if (!GAME.map_quests) return null;

    const availableQuests = [];

    for (let coords in GAME.map_quests) {
      const questsAtCoords = GAME.map_quests[coords];
      if (Array.isArray(questsAtCoords)) {
        for (let quest of questsAtCoords) {
          // Skip if quest entry is false (quest already completed)
          if (quest === false) continue;
          if (!quest || !quest.name) continue;

          availableQuests.push(quest.name);

          // Exact match only - no partial matching to avoid confusion
          // between similar quest names like "Zadanie" and "Zadanie PvM"
          if (quest.name === name) {
            const [x, y] = coords.split('_').map(Number);
            return { qb_id: quest.qb_id, coords: [x, y], data: quest };
          }
        }
      }
    }

    // Log available quests for debugging when not found
    if (availableQuests.length > 0) {
      console.log('[AFO_DAILY] Quest not found:', name, 'Available quests:', availableQuests);
    }

    return null;
  },

  // Find quest by qb_id (unique identifier) - more reliable than name matching
  findQuestByQbId(targetQbId) {
    if (!GAME.map_quests || !targetQbId) return null;

    for (let coords in GAME.map_quests) {
      const questsAtCoords = GAME.map_quests[coords];
      if (Array.isArray(questsAtCoords)) {
        for (let quest of questsAtCoords) {
          if (quest === false || !quest) continue;
          if (quest.qb_id === targetQbId) {
            const [x, y] = coords.split('_').map(Number);
            return { qb_id: quest.qb_id, coords: [x, y], data: quest };
          }
        }
      }
    }
    return null;
  },

  // Find any quest at given coords (when quest name doesn't match)
  findQuestAtCoords(x, y) {
    if (!GAME.map_quests) return null;

    const coordsKey = `${x}_${y}`;
    const questsAtCoords = GAME.map_quests[coordsKey];

    if (Array.isArray(questsAtCoords)) {
      for (let quest of questsAtCoords) {
        if (quest && quest !== false && quest.qb_id) {
          return { qb_id: quest.qb_id, coords: [x, y], data: quest };
        }
      }
    }
    return null;
  },

  navigateToCoords(targetX, targetY, callback) {
    if (DAILY.stop || DAILY.paused) return;

    // Already at target?
    if (GAME.char_data.x === targetX && GAME.char_data.y === targetY) {
      callback();
      return;
    }

    // Create navigation matrix
    if (!this.createMatrix()) {
      console.error('[AFO_DAILY] Failed to create matrix');
      setTimeout(() => this.navigateToCoords(targetX, targetY, callback), 500);
      return;
    }

    // Guard against out-of-grid start/end. easystar THROWS synchronously
    // ("start or end point is outside the scope of your grid"), which would kill
    // the whole run. This happens e.g. when resuming/navigating with coords that
    // belong to a different map than the one currently loaded. Abort pathfinding
    // gracefully and let the caller's callback decide the next step.
    const maxX = parseInt(GAME.map.max_x);
    const maxY = parseInt(GAME.map.max_y);
    const sx = GAME.char_data.x - 1, sy = GAME.char_data.y - 1;
    const tx = targetX - 1, ty = targetY - 1;
    const inGrid = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < maxX && y < maxY;
    if (!inGrid(sx, sy) || !inGrid(tx, ty)) {
      console.warn('[AFO_DAILY] navigateToCoords: coords outside grid — start', sx, sy, 'target', tx, ty, 'grid', maxX + 'x' + maxY, '- aborting pathfinding');
      DAILY.isNavigating = false;
      DAILY._navCallback = null;
      if (typeof callback === 'function') callback();
      return;
    }

    DAILY.isNavigating = true;
    DAILY._navCallback = callback;

    this.Finder.setGrid(DAILY.Matrix);
    this.Finder.findPath(
      GAME.char_data.x - 1,
      GAME.char_data.y - 1,
      targetX - 1,
      targetY - 1,
      (path) => {
        if (path === null) {
          console.warn('[AFO_DAILY] No path found to', targetX, targetY);
          DAILY.isNavigating = false;
          // Try to continue anyway
          callback();
          return;
        }

        // Remove current position
        if (path.length > 0 && path[0].x === GAME.char_data.x - 1 && path[0].y === GAME.char_data.y - 1) {
          path.shift();
        }

        DAILY.Path = path;
        console.log('[AFO_DAILY] Path found:', path.length, 'steps');
        setTimeout(() => this.move(), DAILY.wait);
      }
    );
    this.Finder.calculate();
  },

  createMatrix() {
    DAILY.Matrix = [];
    const mapcell = GAME.mapcell;

    if (!mapcell) {
      console.warn('[AFO_DAILY] mapcell not available');
      return false;
    }

    for (let i = 0; i < parseInt(GAME.map.max_y); i++) {
      DAILY.Matrix[i] = [];
      for (let j = 0; j < parseInt(GAME.map.max_x); j++) {
        let key = (j + 1) + '_' + (i + 1);
        if (mapcell[key] && mapcell[key].m == 1) {
          DAILY.Matrix[i][j] = 1;
        } else {
          DAILY.Matrix[i][j] = 0;
        }
      }
    }
    return true;
  },

  move() {
    if (DAILY.stop || DAILY.paused || !DAILY.isNavigating) return;

    if (DAILY.Path.length === 0) {
      DAILY.isNavigating = false;

      console.log('[AFO_DAILY] Path complete at', GAME.char_data.x, GAME.char_data.y);

      // Check if we're at a portal location and need to enter
      // Portal check: look for portal target coords and compare with character position
      const currentQuest = DAILY._currentQuest || DAILY.questQueue[DAILY.currentQuestIdx];
      const portal = currentQuest?.location?.portal;

      if (portal && !DAILY.inPortal) {
        const entryX = portal.entry?.x;
        const entryY = portal.entry?.y;

        // Check if character is at portal entry position
        if (entryX && entryY && GAME.char_data.x === entryX && GAME.char_data.y === entryY) {
          console.log('[AFO_DAILY] At portal entry position, entering portal');
          GAME.emitOrder({ a: 6 });

          // Wait for teleport and then continue
          setTimeout(() => {
            if (DAILY._navCallback) {
              DAILY._navCallback();
              DAILY._navCallback = null;
            }
          }, 1500);
          return;
        }
      }

      // Also check if there's a portal button (fallback)
      const portalBtn = $('button[data-option="use_loc_tp"]').first();
      if (portalBtn.length > 0) {
        console.log('[AFO_DAILY] Found portal button, entering');
        GAME.emitOrder({ a: 6 });

        setTimeout(() => {
          if (DAILY._navCallback) {
            DAILY._navCallback();
            DAILY._navCallback = null;
          }
        }, 1500);
        return;
      }

      if (DAILY._navCallback) {
        DAILY._navCallback();
        DAILY._navCallback = null;
      }
      return;
    }

    const target = DAILY.Path[0];
    const cx = GAME.char_data.x - 1;
    const cy = GAME.char_data.y - 1;
    let dir = null;

    // Calculate direction
    if (target.x > cx && target.y === cy) dir = 7;      // Right
    else if (target.x < cx && target.y === cy) dir = 8; // Left
    else if (target.x === cx && target.y > cy) dir = 1; // Down
    else if (target.x === cx && target.y < cy) dir = 2; // Up
    else if (target.x > cx && target.y > cy) dir = 3;   // Down-Right
    else if (target.x < cx && target.y < cy) dir = 6;   // Up-Left
    else if (target.x > cx && target.y < cy) dir = 5;   // Up-Right
    else if (target.x < cx && target.y > cy) dir = 4;   // Down-Left
    else {
      // Already at target, skip
      DAILY.Path.shift();
      this.move();
      return;
    }

    GAME.socket.emit('ga', { a: 4, dir: dir, vo: GAME.map_options.vo });
    // Movement completion handled in handleSockets
  },

  nextStep() {
    if (!DAILY.isNavigating) return;

    if (DAILY.Path.length > 0) {
      DAILY.Path.shift();
    }

    if (DAILY.Path.length > 0) {
      setTimeout(() => this.move(), DAILY.wait);
    } else {
      DAILY.isNavigating = false;
      if (DAILY._navCallback) {
        DAILY._navCallback();
        DAILY._navCallback = null;
      }
    }
  },

  // ============================================
  // DIALOG HANDLING
  // ============================================

  // Response-driven dialog open. Emits a:22 and AWAITS #quest_con actually
  // appearing (polling the real DOM up to a timeout), instead of the old fixed
  // 500ms recursive poll that drove the global _dialogAttempts counter. Bounded
  // retries; each re-emits. This is the spine where the lag bugs lived: the
  // deflation "11x Starting dialog -> skip" came from that recursive spin.
  // async + fire-and-forget: every caller invokes it without awaiting.
  async startDialog(quest, qb_id) {
    if (DAILY.stop || DAILY.paused) return;

    this.updateStatus(`Dialog: ${quest.name}`);
    console.log('[AFO_DAILY] Starting dialog for quest:', quest.name, 'qb_id:', qb_id);

    // Always save original qbId when starting dialog - crucial for PvP quests
    // After going to enemy empire, findQuestByName returns THEIR quests, not ours
    if (qb_id) {
      DAILY._originalQbId = qb_id;
    }

    const OPEN_TRIES = 3;
    for (let attempt = 1; attempt <= OPEN_TRIES; attempt++) {
      if (DAILY.stop || DAILY.paused) return;
      GAME.emitOrder({ a: 22, type: 1, id: qb_id });
      const opened = await this.waitUntil(() => $('#quest_con').is(':visible'), { timeout: 2500, interval: 100 });
      if (DAILY.stop || DAILY.paused) return;
      if (opened) {
        DAILY._dialogAttempts = 0;
        DAILY._verifyReopen = false;  // dialog opened -> genuine, handle normally
        console.log('[AFO_DAILY] Dialog visible, processing');
        await this.sleep(300);        // small settle for dialog buttons to render (Android-safe)
        if (DAILY.stop || DAILY.paused) return;
        this.processDialog(quest);
        return;
      }
      console.log(`[AFO_DAILY] Dialog not open yet (try ${attempt}/${OPEN_TRIES}):`, quest.name);
    }

    // Dialog never opened after all retries.
    if (DAILY._verifyReopen) {
      // We were reopening during completion verification and it never opened —
      // the quest is finished, map_quests just lagged. Re-poll (and eventually
      // mark complete) instead of dropping it uncounted (the "9/10" bug).
      DAILY._verifyReopen = false;
      console.warn('[AFO_DAILY] Verify reopen could not open dialog - re-polling instead of skipping:', quest.name);
      this.verifyAndCompleteQuest(quest);
      return;
    }
    console.warn('[AFO_DAILY] Dialog did not open after retries, skipping quest:', quest.name);
    this.skipCurrentQuest('Nie udało się otworzyć dialogu');
  },

  // Trigger the existing game-overrides quest-roll loop for any rollable quest
  // (quest.roll === true) if the user picked a roll target for it. Returns true
  // if a roll loop was started (caller should bail; we re-enter processDialog
  // when rolling finishes). Mode mapping (matches kwsSetRollMode): 1 = -50%,
  // 2 = 150/200, 3 = 200. No-op when out of dice / dialog gone / target met.
  _maybeRollQuest(quest) {
    if (!quest || !quest.roll) return false;
    if (DAILY._imperiumRollInProgress) return true;

    const mode = (DAILY.questRollModes && DAILY.questRollModes[quest.uid]) || 0;
    if (mode === 0) return false;
    if (typeof window.kwsSetRollMode !== 'function') return false;
    if (!$('#quest_con').is(':visible')) return false;

    const $rollBtn = $('.quest_roll.option');
    if (!$rollBtn.length) return false;  // can_roll = false on this quest right now

    // Skip if current difficulty already satisfies target (game-overrides handler
    // uses these same difficulty IDs internally).
    const cls = $('.quest_win').attr('class') || '';
    const diffMatch = cls.match(/diff(\d)/);
    const currentDiff = diffMatch ? parseInt(diffMatch[1]) : 0;
    const targetMet =
      (mode === 1 && currentDiff === 1) ||
      (mode === 2 && (currentDiff === 5 || currentDiff === 6)) ||
      (mode === 3 && currentDiff === 6);
    if (targetMet) {
      console.log('[AFO_DAILY] Imperium roll: target diff already met (', currentDiff, '), skipping');
      return false;
    }

    const qb_id = parseInt($rollBtn.attr('data-qb_id'));
    if (!qb_id) return false;

    const labels = { 1: '-50%', 2: '150/200%', 3: '200%' };
    console.log('[AFO_DAILY] Imperium auto-roll start, mode:', mode, '(target', labels[mode] + ')');
    this.updateStatus(`${quest.name}: Kostkuję (cel ${labels[mode]})...`);

    DAILY._imperiumRollInProgress = true;
    window.kwsSetRollMode(mode);
    window.kwsLastRollQbId = qb_id;
    window.kwsRollCount = 1;
    if (typeof window.kwsRefreshRollUI === 'function') window.kwsRefreshRollUI();
    GAME.socket.emit('ga', { a: 22, type: 12, id: qb_id });

    const POLL_MS = 250;
    const MAX_WAIT_MS = 60000;  // safety cap (game-overrides also caps at 200 rolls)
    const startedAt = Date.now();

    const checkDone = () => {
      if (DAILY.stop || DAILY.paused) {
        DAILY._imperiumRollInProgress = false;
        try { window.kwsClearRoll && window.kwsClearRoll(); } catch (e) {}
        return;
      }
      if (!$('#quest_con').is(':visible')) {
        // Dialog closed externally — give up rolling and let the normal flow take over.
        DAILY._imperiumRollInProgress = false;
        try { window.kwsClearRoll && window.kwsClearRoll(); } catch (e) {}
        console.warn('[AFO_DAILY] Imperium roll: dialog closed mid-loop, aborting');
        return;
      }
      if (Date.now() - startedAt > MAX_WAIT_MS) {
        DAILY._imperiumRollInProgress = false;
        try { window.kwsClearRoll && window.kwsClearRoll(); } catch (e) {}
        console.warn('[AFO_DAILY] Imperium roll: max-wait timeout, continuing normally');
        setTimeout(() => this.processDialog(quest), 300);
        return;
      }

      // Roll loop ends when the .kws_roll_active visual highlight disappears
      // (either reached target → kwsStopRoll, or blocked → kwsClearRoll).
      const stillRolling = $('.kws_roll_active').length > 0;
      if (stillRolling) {
        setTimeout(checkDone, POLL_MS);
        return;
      }

      DAILY._imperiumRollInProgress = false;
      console.log('[AFO_DAILY] Imperium auto-roll finished, resuming dialog flow');
      setTimeout(() => this.processDialog(quest), 300);
    };
    setTimeout(checkDone, 600);
    return true;
  },

  // Reward-tier variant quests (Substancja / Substancja II / Wymiana na M):
  // click the user-selected button (default = richest tier). Returns true if it
  // clicked. No-op (false) until the selected tier's button is actually rendered,
  // so it never misfires on single-button confirmation steps.
  _maybeClickVariant(quest) {
    if (!quest || !quest.variant) return false;
    if (!$('#quest_con').is(':visible')) return false;

    const btnNum = (DAILY.questVariants && DAILY.questVariants[quest.uid]) ?? quest.variant.default;
    const target = $(`button[data-option=finish_quest][data-button="${btnNum}"]`).first();
    if (!target.length) return false;  // selected tier not on screen yet

    const qb_id = target.attr('data-qb_id');
    const button = parseInt(target.attr('data-button')) || btnNum;
    console.log('[AFO_DAILY] Variant quest:', quest.name, '- clicking button', button);
    DAILY._finishClicked = true;
    GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: qb_id });
    setTimeout(() => this.afterFinishClick(quest), 1200);
    return true;
  },

  processDialog(quest) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if dialog is still visible
    if (!$('#quest_con').is(':visible')) {
      // Dialog closed after we clicked finish = quest is done!
      if (DAILY._finishClicked) {
        console.log('[AFO_DAILY] Dialog closed after finish click - quest complete');
        DAILY._finishClicked = false;
        this.verifyAndCompleteQuest(quest);
        return;
      }
      // Dialog closed - check if quest is done
      const questData = this.findQuestByName(quest.name);
      if (!questData) {
        this.verifyAndCompleteQuest(quest);
      } else {
        // Try again
        setTimeout(() => this.startDialog(quest, questData.qb_id), 400);
      }
      return;
    }

    // Imperium auto-roll: if user enabled rolling for Zadanie Imperium and we
    // haven't reached the target difficulty yet, kick off the existing
    // game-overrides roll loop and bail until it lands the desired multiplier.
    if (this._maybeRollQuest(quest)) return;

    // STUDNIA ŻYCZEŃ early detection - handle with special slow timing
    if (quest.name && quest.name.startsWith('Studnia Życzeń')) {
      console.log('[AFO_DAILY] Detected Studnia quest, using special handler');
      this.handleStudniaQuest(quest);
      return;
    }

    // Check for requirements
    const requires = this.parseQuestRequirements();
    console.log('[AFO_DAILY] Parsed requirements:', requires);

    // Handle special quest types FIRST (like combat.js questProceed)
    const questTitle = $('.quest_win .sekcja').text().toLowerCase();
    const finishBtns = $('button[data-option=finish_quest]');

    // STUDNIA SZCZĘŚCIA: 2 buttons where second says "Mam dość tej studni"
    // Debug: log button count and second button text
    console.log('[AFO_DAILY] Studnia check - buttons:', finishBtns.length, 'second text:', finishBtns.eq(1).text().trim());
    if (finishBtns.length === 2 && finishBtns.eq(1).text().trim() === 'Mam dość tej studni') {
      console.log('[AFO_DAILY] Studnia Szczęścia detected - clicking button 2');
      const qb_id = finishBtns.eq(1).attr('data-qb_id');
      DAILY._finishClicked = true;
      GAME.socket.emit('ga', { a: 22, type: 2, button: 2, id: qb_id });
      setTimeout(() => this.afterFinishClick(quest), 1200);
      return;
    }

    // VARIANT QUESTS: user-selectable reward tier (Substancja / Substancja II /
    // Wymiana na M). Clicks the configured button (default = richest).
    if (this._maybeClickVariant(quest)) return;

    // NUDA: title is "nuda" and 3 buttons
    if (questTitle === 'nuda' && finishBtns.length === 3) {
      console.log('[AFO_DAILY] Nuda detected - clicking button 2');
      const qb_id = finishBtns.attr('data-qb_id');
      DAILY._finishClicked = true;
      GAME.socket.emit('ga', { a: 22, type: 2, button: 2, id: qb_id });
      setTimeout(() => this.afterFinishClick(quest), 1200);
      return;
    }

    // QUEST RIDDLE
    if ($('button[data-option=quest_riddle]').is(':visible')) {
      const qb_id = $('button[data-option=quest_riddle]').attr('data-qid');
      console.log('[AFO_DAILY] Quest riddle detected');
      GAME.socket.emit('ga', { a: 22, type: 7, id: qb_id, ans: $('#quest_riddle').val() });
      setTimeout(() => this.processDialog(quest), 800);
      return;
    }

    // QUEST DUEL
    if ($('button[data-option=quest_duel]').is(':visible')) {
      const fb_id = $('button[data-option=quest_duel]').attr('data-qid');
      console.log('[AFO_DAILY] Quest duel detected');
      GAME.socket.emit('ga', { a: 22, type: 6, id: fb_id });
      setTimeout(() => this.processDialog(quest), 800);
      return;
    }

    // QUEST ACTION (like visiting location)
    if ($('.quest_action').is(':visible')) {
      console.log('[AFO_DAILY] Quest action detected');
      GAME.questAction();
      setTimeout(() => this.processDialog(quest), 800);
      return;
    }

    // Normal finish_quest button handling
    if (finishBtns.length > 0) {
      // Check if requirements are met (or no requirements / ACTION type)
      if (!requires || requires.type === 'ACTION' || requires.current >= requires.target) {
        console.log('[AFO_DAILY] Requirements met, clicking finish button');
        this.clickFinishQuest();
        // Wait longer for dialog to update, then check again
        setTimeout(() => this.afterFinishClick(quest), 1200);
        return;
      }
    }

    // Requirements not met - need to do something
    if (requires && requires.type !== 'ACTION' && requires.current < requires.target) {
      console.log('[AFO_DAILY] Requirements not met:', requires.current, '/', requires.target);
      // Close dialog and handle requirement
      $('#quest_con').hide();
      this.handleQuestRequirement(quest, requires);
      return;
    }

    // No buttons, no requirements - dialog is in limbo state
    // Track attempts to avoid infinite loop
    DAILY._dialogAttempts = (DAILY._dialogAttempts || 0) + 1;
    console.log('[AFO_DAILY] Dialog stuck - attempt', DAILY._dialogAttempts);

    if (DAILY._dialogAttempts >= 10) {
      console.warn('[AFO_DAILY] Dialog stuck after 10 attempts - skipping quest');
      DAILY._dialogAttempts = 0;
      $('#quest_con').hide();
      this.skipQuestWithMark(quest, 'Brak możliwości wykonania');
      return;
    }

    // Wait and check again
    setTimeout(() => this.continueDialog(quest), 800);
  },

  // Called after clicking finish button - check what happened
  afterFinishClick(quest) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if dialog closed
    if (!$('#quest_con').is(':visible')) {
      console.log('[AFO_DAILY] Dialog closed after finish - quest complete');
      DAILY._finishClicked = false;
      this.verifyAndCompleteQuest(quest);
      return;
    }

    // FIRST: Check for special quest types that need specific button clicks
    // These take priority over track_quest green check!
    const finishBtns = $('button[data-option=finish_quest]');
    const questTitle = $('.quest_win .sekcja').text().toLowerCase();

    // STUDNIA SZCZĘŚCIA: 2 buttons where second says "Mam dość tej studni"
    // This means we donated and now need to click "enough" to complete
    if (finishBtns.length === 2 && finishBtns.eq(1).text().trim() === 'Mam dość tej studni') {
      console.log('[AFO_DAILY] Studnia Szczęścia - clicking "Mam dość tej studni" (button 2)');
      const qb_id = finishBtns.eq(1).attr('data-qb_id');
      DAILY._finishClicked = true;
      GAME.socket.emit('ga', { a: 22, type: 2, button: 2, id: qb_id });
      setTimeout(() => this.afterFinishClick(quest), 1500);  // Longer delay for studnia
      return;
    }

    // VARIANT QUESTS: user-selectable reward tier (Substancja / Substancja II /
    // Wymiana na M). Clicks the configured button (default = richest).
    if (this._maybeClickVariant(quest)) return;

    // NUDA: title is "nuda" and 3 buttons
    if (questTitle === 'nuda' && finishBtns.length === 3) {
      console.log('[AFO_DAILY] Nuda - clicking button 2');
      const qb_id = finishBtns.attr('data-qb_id');
      DAILY._finishClicked = true;
      GAME.socket.emit('ga', { a: 22, type: 2, button: 2, id: qb_id });
      setTimeout(() => this.afterFinishClick(quest), 1500);
      return;
    }

    // FIRST check if there are NEW requirements (e.g. BOT_KILL stage after dialog)
    // This must be checked BEFORE green status, because track_quest may show green
    // for the PREVIOUS completed requirement, not the new one
    const newRequires = this.parseQuestRequirements();

    if (newRequires && newRequires.type !== 'ACTION' && newRequires.current < newRequires.target) {
      // New stage with new requirements!
      console.log('[AFO_DAILY] New requirements after finish:', newRequires.type, newRequires.current, '/', newRequires.target);
      DAILY._finishClicked = false;

      // Imperium auto-roll for stage 2: dialog is still open with the new
      // stage data — roll BEFORE hiding/handling so we get the desired diff.
      if (this._maybeRollQuest(quest)) return;

      $('#quest_con').hide();
      this.handleQuestRequirement(quest, newRequires);
      return;
    }

    // NOW check track_quest for completion (green = already done!)
    // Only do this if NO new requirements were found
    const qbId = this.getQuestQbId(quest);
    const trackQuest = $(`#track_quest_${qbId}`);
    if (trackQuest.length > 0 && trackQuest.find('.green').length > 0) {
      // Double-check: make sure there's no "Mam dość tej studni" button
      if (finishBtns.length === 0 || finishBtns.eq(1).text().trim() !== 'Mam dość tej studni') {
        console.log('[AFO_DAILY] Track quest shows green after finish - quest complete');
        DAILY._finishClicked = false;
        $('#quest_con').hide();
        this.verifyAndCompleteQuest(quest);
        return;
      }
    }

    // Still has finish button? Continue clicking
    if (finishBtns.length > 0) {
      console.log('[AFO_DAILY] Still has finish button, clicking again');
      this.clickFinishQuest();
      setTimeout(() => this.afterFinishClick(quest), 1200);
      return;
    }

    // Something else - continue processing
    console.log('[AFO_DAILY] Continuing dialog processing');
    DAILY._finishClicked = false;
    this.processDialog(quest);
  },

  continueDialog(quest) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if quest dialog is still visible
    if (!$('#quest_con').is(':visible')) {
      // Dialog closed after finish click = quest is done!
      if (DAILY._finishClicked) {
        console.log('[AFO_DAILY] Dialog closed after finish - marking complete');
        DAILY._finishClicked = false;
        this.verifyAndCompleteQuest(quest);
        return;
      }
      // Dialog closed = quest might be done
      const questData = this.findQuestByName(quest.name);
      if (!questData) {
        this.verifyAndCompleteQuest(quest);
        return;
      }
      // Quest still there, try dialog again
      setTimeout(() => this.startDialog(quest, questData.qb_id), 500);
      return;
    }

    // Continue processing dialog
    this.processDialog(quest);
  },

  manualQuestProceed() {
    // Fallback quest proceed logic
    if ($("button[data-option=finish_quest]").length >= 1) {
      this.clickFinishQuest();
    } else if ($(".quest_action").is(":visible")) {
      GAME.questAction();
    }
  },

  clickFinishQuest() {
    const btn = $("button[data-option=finish_quest]").first();
    if (btn.length > 0) {
      const qb_id = btn.attr("data-qb_id");
      const button = parseInt(btn.attr("data-button")) || 1;
      console.log('[AFO_DAILY] Clicking finish_quest button:', button, 'qb_id:', qb_id);
      DAILY._finishClicked = true;  // Mark that we clicked finish
      GAME.emitOrder({ a: 22, type: 2, button: button, id: qb_id });
    }
  },

  // Special handler for Studnia Życzeń quests - needs slower timing
  handleStudniaQuest(quest) {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Handling Studnia Życzeń with slow timing');

    // Check if quest is already completed (GAME.map_quests has [false] for this quest)
    const questData = this.findQuestByName(quest.name);
    if (!questData) {
      console.log('[AFO_DAILY] Studnia quest already completed (not found on map)');
      DAILY._studniaAttempts = 0;
      $('#quest_con').hide();  // Close dialog if still open
      this.onQuestComplete(quest);
      return;
    }

    DAILY._studniaAttempts = (DAILY._studniaAttempts || 0) + 1;

    if (DAILY._studniaAttempts > 20) {
      console.warn('[AFO_DAILY] Studnia: too many attempts, skipping');
      DAILY._studniaAttempts = 0;
      this.skipQuestWithMark(quest, 'Nie udało się ukończyć studni');
      return;
    }

    const finishBtns = $('button[data-option=finish_quest]');

    // Look for "Mam dość tej studni" button (always button 2 when present)
    if (finishBtns.length >= 2) {
      const btn2Text = finishBtns.eq(1).text().trim();
      console.log('[AFO_DAILY] Studnia buttons:', finishBtns.length, 'btn2:', btn2Text);

      if (btn2Text === 'Mam dość tej studni') {
        console.log('[AFO_DAILY] Found "Mam dość" button, clicking');
        const qb_id = finishBtns.eq(1).attr('data-qb_id');
        DAILY._finishClicked = true;
        DAILY._studniaAttempts = 0;
        GAME.socket.emit('ga', { a: 22, type: 2, button: 2, id: qb_id });
        // Much longer delay for studnia - wait for server response
        setTimeout(() => this.afterStudniaClick(quest), 2000);
        return;
      }
    }

    // Only 1 button or no "Mam dość" yet - click first button and wait
    if (finishBtns.length >= 1) {
      console.log('[AFO_DAILY] Studnia: clicking first button, waiting for "Mam dość"');
      const qb_id = finishBtns.first().attr('data-qb_id');
      const button = parseInt(finishBtns.first().attr('data-button')) || 1;
      GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: qb_id });
      // Wait longer, then check for "Mam dość" button
      setTimeout(() => this.handleStudniaQuest(quest), 1500);
      return;
    }

    // No buttons yet - wait
    setTimeout(() => this.handleStudniaQuest(quest), 800);
  },

  afterStudniaClick(quest) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if dialog closed = success
    if (!$('#quest_con').is(':visible')) {
      console.log('[AFO_DAILY] Studnia complete - dialog closed');
      DAILY._finishClicked = false;
      this.verifyAndCompleteQuest(quest);
      return;
    }

    // Dialog still open - might need to click again
    const finishBtns = $('button[data-option=finish_quest]');
    if (finishBtns.length === 0) {
      // No buttons = likely transitioning, wait more
      setTimeout(() => this.afterStudniaClick(quest), 1000);
      return;
    }

    // Continue handling
    this.handleStudniaQuest(quest);
  },

  parseQuestRequirements() {
    const desc = $('#quest_con .quest_desc').text();
    console.log('[AFO_DAILY] parseQuestRequirements desc:', desc.substring(0, 200));

    // Normalize whitespace for easier matching
    const normalizedDesc = desc.replace(/\s+/g, ' ');

    // BOT_KILL: "Pokonaj: MobName(Rank) 20 880/25 000" - numbers may have spaces
    // Also matches "Dowolny przeciwnik(Elita)"
    const mobMatch = normalizedDesc.match(/Pokonaj:\s*([^\(]+)\s*\(([^\)]+)\)\s*([\d\s]+)\s*\/\s*([\d\s]+)/i);
    if (mobMatch) {
      const mobName = mobMatch[1].trim();
      console.log('[AFO_DAILY] BOT_KILL matched:', mobName, mobMatch[2], mobMatch[3], '/', mobMatch[4]);
      return {
        type: 'BOT_KILL',
        mob: mobName.toLowerCase().includes('dowolny') ? 'any' : mobName,
        rank: mobMatch[2].toLowerCase(),
        current: parseInt(mobMatch[3].replace(/\s/g, '')),
        target: parseInt(mobMatch[4].replace(/\s/g, '')),
        isAnyEnemy: mobName.toLowerCase().includes('dowolny')
      };
    }

    // EMPIRE KILL: "Pokonać członków Imperium X 0/20" - empire member kills
    // Empire names: Armi Czerwonej Wstęgi=1, Bogów=2, Demonów Mrozu=3, Saiyan=4
    const empireNameMap = {
      'armi': 1,
      'czerwonej': 1,
      'wstęgi': 1,
      'bogów': 2,
      'bóg': 2,
      'demonów': 3,
      'mrozu': 3,
      'saiyan': 4
    };

    const empMemberMatch = desc.match(/Pokonać\s+członków.*Imperium\s+([^\d]+?)\s*(\d+)\/(\d+)/i);
    if (empMemberMatch) {
      const empireName = empMemberMatch[1].trim().toLowerCase();
      let empireId = 0;

      // Find empire ID from name
      for (const [key, id] of Object.entries(empireNameMap)) {
        if (empireName.includes(key)) {
          empireId = id;
          break;
        }
      }

      console.log('[AFO_DAILY] Empire member kill detected:', empireName, '-> empire', empireId);
      return {
        type: 'PLAYER_KILL',
        targetEmpire: empireId,
        current: parseInt(empMemberMatch[2]),
        target: parseInt(empMemberMatch[3]),
        isEmpireQuest: true
      };
    }

    // Old empire match (fallback)
    const empMatch = desc.match(/wrogów.*Imperium\s+(\d)/i);
    if (empMatch) {
      return {
        type: 'PLAYER_KILL',
        targetEmpire: parseInt(empMatch[1]),
        current: 0,
        target: 10
      };
    }

    const pvpMatch = desc.match(/Pokonaj.*gracz.*(\d+)\/(\d+)/i);
    if (pvpMatch) {
      return {
        type: 'PLAYER_KILL',
        current: parseInt(pvpMatch[1]),
        target: parseInt(pvpMatch[2])
      };
    }

    // PvM POINTS: "Zdobyte punkty PvM 0/500" or "17 412/500" - same as BOT_KILL
    // Note: numbers may have space as thousands separator (e.g. "17 412" = 17412)
    // Use \s+ after PvM to skip whitespace, then capture digits with optional spaces until /
    const pvmMatch = desc.match(/punkty\s+PvM\s+([\d\s]+)\/([\d\s]+)/i);
    if (pvmMatch) {
      const currentVal = parseInt(pvmMatch[1].replace(/\s/g, ''));  // Remove spaces: "17 412" -> 17412
      const targetVal = parseInt(pvmMatch[2].replace(/\s/g, ''));
      console.log('[AFO_DAILY] PvM points parsed:', currentVal, '/', targetVal);
      return {
        type: 'BOT_KILL',  // Treat as bot kill - just fight on current location
        mob: 'any',
        rank: null,  // No specific rank
        current: currentVal,
        target: targetVal,
        isPvmPoints: true  // Flag to indicate it's PvM points, not specific mob
      };
    }

    // PvP WINS: "Wygrane walki PvP 0/10" - need to go to empire and PvP
    const pvpWinsMatch = desc.match(/wygrane\s+walki\s+PvP.*?(\d+)\/(\d+)/i);
    if (pvpWinsMatch) {
      return {
        type: 'PLAYER_KILL',
        current: parseInt(pvpWinsMatch[1]),
        target: parseInt(pvpWinsMatch[2]),
        isPvpWins: true  // Flag for simple PvP wins
      };
    }

    // RESOURCE COLLECT: "Zbierz zasób ResourceName 0/10" - need to mine/gather resources
    // Extract resource name from: <strong class="red3">ResourceName <span>0/10</span></strong>
    const resourceMatch = desc.match(/Zbierz\s+zasób.*?(\d+)\/(\d+)/i);
    if (resourceMatch) {
      // Try to extract resource name from the strong.red3 element
      let resourceName = '';
      const strongEl = $('#quest_con .quest_desc strong.red3');
      if (strongEl.length > 0) {
        // Get text content without the span (which contains the count)
        resourceName = strongEl.clone().children().remove().end().text().trim();
      }
      console.log('[AFO_DAILY] Resource collect detected:', resourceName, resourceMatch[1], '/', resourceMatch[2]);
      return {
        type: 'RESOURCE_COLLECT',
        resourceName: resourceName,
        current: parseInt(resourceMatch[1]),
        target: parseInt(resourceMatch[2])
      };
    }

    // WAIT: "Zaczekać 00:10:00" - timer quest (priority: 1 in JSON)
    const waitMatch = desc.match(/Zaczekać\s+([\d:]+)/i);
    if (waitMatch) {
      const timeString = waitMatch[1];
      const timeSeconds = this.parseTimeToSeconds(timeString);
      console.log('[AFO_DAILY] Wait requirement detected:', timeString, '=', timeSeconds, 'seconds');
      return {
        type: 'WAIT',
        timeString: timeString,
        timeSeconds: timeSeconds,
        current: 0,
        target: 1
      };
    }

    // WYDROPIONE PRZEDMIOTY: "Wydropione przedmioty 0/5 000" - dropped items from killing mobs
    const wydroppedMatch = desc.match(/[Ww]ydropione\s+przedmioty[^\d]*([\d\s]+)\/([\d\s]+)/i);
    if (wydroppedMatch) {
      console.log('[AFO_DAILY] Wydropione przedmioty detected:', wydroppedMatch[1], '/', wydroppedMatch[2]);
      return {
        type: 'BOT_KILL',
        mob: 'any',
        rank: null,
        current: parseInt(wydroppedMatch[1].replace(/\s/g, '')),
        target: parseInt(wydroppedMatch[2].replace(/\s/g, '')),
        isDroppedItems: true
      };
    }

    // ZDOBYTE PRZEDMIOTY: "Zdobyte przedmioty 0/5" - dropped items, treat as BOT_KILL
    const droppedItemsMatch = desc.match(/Zdobyte\s+przedmioty[^\d]*([\d\s]+)\/([\d\s]+)/i);
    if (droppedItemsMatch) {
      console.log('[AFO_DAILY] Dropped items detected:', droppedItemsMatch[1], '/', droppedItemsMatch[2]);
      return {
        type: 'BOT_KILL',
        mob: 'any',
        rank: null,
        current: parseInt(droppedItemsMatch[1].replace(/\s/g, '')),
        target: parseInt(droppedItemsMatch[2].replace(/\s/g, '')),
        isDroppedItems: true
      };
    }

    // ZDOBYC OD: "Zdobyć Sadło od Piaskowy chomik (Legendarny) 0/200"
    const getFromMatch = desc.match(/Zdobyć\s+(.+?)\s+od\s+([^\(]+)\(([^\)]+)\)[^\d]*([\d\s]+)\/([\d\s]+)/i);
    if (getFromMatch) {
      console.log('[AFO_DAILY] Get item from mob detected:', getFromMatch[1], 'from', getFromMatch[2], '(', getFromMatch[3], ')');
      return {
        type: 'BOT_KILL',
        itemName: getFromMatch[1].trim(),
        mob: getFromMatch[2].trim(),
        rank: getFromMatch[3].toLowerCase(),
        current: parseInt(getFromMatch[4].replace(/\s/g, '')),
        target: parseInt(getFromMatch[5].replace(/\s/g, '')),
        isGetItem: true
      };
    }

    // EXPEDITION: "Udaj się na wyprawy 0/10"
    const expeditionMatch = desc.match(/[Uu]daj\s+się\s+na\s+wyprawy.*?(\d+)\/(\d+)/i);
    if (expeditionMatch) {
      console.log('[AFO_DAILY] Expedition detected:', expeditionMatch[1], '/', expeditionMatch[2]);
      return {
        type: 'EXPEDITION',
        current: parseInt(expeditionMatch[1]),
        target: parseInt(expeditionMatch[2])
      };
    }

    // BOUNTY: "Wykonane Listy Gończe PvM 0/60"
    const bountyMatch = desc.match(/[Ww]ykonane\s+[Ll]isty\s+[Gg]ończe.*?(\d+)\/(\d+)/i);
    if (bountyMatch) {
      console.log('[AFO_DAILY] Bounty detected:', bountyMatch[1], '/', bountyMatch[2]);
      return {
        type: 'BOUNTY',
        current: parseInt(bountyMatch[1]),
        target: parseInt(bountyMatch[2])
      };
    }

    return null;
  },

  /**
   * Parse time string like "00:10:00" to seconds
   */
  parseTimeToSeconds(timeStr) {
    const parts = timeStr.split(':').map(p => parseInt(p) || 0);
    if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    }
    return parseInt(timeStr) || 0;
  },

  // ============================================
  // QUEST TYPE HANDLERS
  // ============================================

  handleQuestRequirement(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Handling requirement:', requires);
    this.updateStatus(`${quest.name}: ${requires.current}/${requires.target}`);

    // Save original qbId BEFORE we leave the location (important for empire quests!)
    // After going to enemy empire, findQuestByName returns quests from THAT location, not ours
    // First check if we have a globally saved qbId from startDialog (most reliable)
    if (DAILY._originalQbId) {
      requires.originalQbId = DAILY._originalQbId;
      console.log('[AFO_DAILY] Using saved _originalQbId:', requires.originalQbId);
    } else {
      // Fallback to findQuestByName
      const questData = this.findQuestByName(quest.name);
      if (questData && questData.qb_id) {
        requires.originalQbId = questData.qb_id;
        console.log('[AFO_DAILY] Saved originalQbId from findQuestByName:', requires.originalQbId);
      }
    }

    if (requires.current >= requires.target) {
      // Requirement met, continue dialog
      setTimeout(() => this.continueDialog(quest), 300);
      return;
    }

    switch (requires.type) {
      case 'BOT_KILL':
        this.handleBotKill(quest, requires);
        break;
      case 'PLAYER_KILL':
        this.handlePlayerKill(quest, requires);
        break;
      case 'RESOURCE_COLLECT':
        this.handleResourceCollect(quest, requires);
        break;
      case 'WAIT':
        this.handleWaitQuest(quest, requires);
        break;
      case 'EXPEDITION':
        this.handleExpedition(quest, requires);
        break;
      case 'BOUNTY':
        this.handleBounty(quest, requires);
        break;
      default:
        // Unknown type, try to continue
        setTimeout(() => this.continueDialog(quest), 500);
    }
  },

  /**
   * Handle timer quest - add to waiting queue and continue with other quests
   * If useCompressor is enabled, skip the timer immediately
   */
  handleWaitQuest(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    const qbId = requires.originalQbId || this.getQuestQbId(quest);
    console.log('[AFO_DAILY] Handling WAIT quest:', quest.name, 'qbId:', qbId, 'timeSeconds:', requires.timeSeconds);

    // If timer is already 0 or expired, the quest is ready to complete - continue dialog immediately
    if (requires.timeSeconds <= 0) {
      console.log('[AFO_DAILY] Timer already at 0 - quest ready to complete');
      this.updateStatus(`${quest.name}: Timer zakończony, kończę quest`);
      setTimeout(() => this.continueDialog(quest), 500);
      return;
    }

    // Check track_quest to see if timer already expired
    const trackQuest = $(`#track_quest_${qbId}`);
    if (trackQuest.length > 0) {
      // If track_quest has green class, timer is done
      if (trackQuest.find('.green').length > 0) {
        console.log('[AFO_DAILY] Track quest shows green - quest ready to complete');
        setTimeout(() => this.continueDialog(quest), 500);
        return;
      }

      // Check data-end to see if already expired
      const timerEl = trackQuest.find('.timer[data-end]');
      if (timerEl.length > 0) {
        const dataEnd = parseInt(timerEl.attr('data-end'));
        if (dataEnd > 0 && dataEnd * 1000 <= Date.now()) {
          console.log('[AFO_DAILY] Timer data-end shows expired - quest ready to complete');
          setTimeout(() => this.continueDialog(quest), 500);
          return;
        }
      }
    }

    // If useCompressor is enabled, use compressor to skip timer
    if (DAILY.useCompressor) {
      console.log('[AFO_DAILY] useCompressor enabled - attempting to use compressor');
      this.updateStatus(`${quest.name}: Używam zegarka...`);

      // Check if compressor button is visible in dialog
      const compressBtn = $('button[data-option="compress_items"]');

      if (compressBtn.length > 0 && GAME.compress_items && GAME.compress_items[0] && GAME.compress_items[0].stack > 0) {
        // Use the compressor - same logic as combat.js useCompressor()
        const compressorQbId = compressBtn.attr('data-qb_id');
        console.log('[AFO_DAILY] Using compressor with item:', GAME.compress_items[0].id, 'on quest:', compressorQbId);

        GAME.socket.emit('ga', {
          a: 22,
          type: 10,
          item_id: GAME.compress_items[0].id,
          qb_id: compressorQbId
        });

        // Wait and continue dialog to check if quest can be finished
        setTimeout(() => this.continueDialog(quest), 1500);
        return;
      } else {
        // No compressor available or no items - fall back to waiting queue
        console.log('[AFO_DAILY] Compressor button not found or no items, falling back to wait queue');
        // Don't return - let it fall through to waiting queue logic below
      }
    }

    // Get end time from track_quest timer data-end attribute (reuse trackQuest from above)
    let endTime = Date.now() + (requires.timeSeconds * 1000); // Fallback

    const trackQuestEl = $(`#track_quest_${qbId}`);
    if (trackQuestEl.length > 0) {
      const timerEl = trackQuestEl.find('.timer[data-end]');
      if (timerEl.length > 0) {
        const dataEnd = parseInt(timerEl.attr('data-end'));
        if (dataEnd > 0) {
          // data-end is Unix timestamp in seconds
          endTime = dataEnd * 1000;
          console.log('[AFO_DAILY] Got endTime from track_quest data-end:', new Date(endTime));
        }
      }
    }

    // Add quest to waiting queue
    const waitData = {
      name: quest.name,
      uid: quest.uid,
      quest: quest,
      requires: requires,
      endTime: endTime,
      qbId: qbId
    };

    if (!DAILY.waitingQuests) {
      DAILY.waitingQuests = [];
    }

    // Don't add duplicate
    if (!DAILY.waitingQuests.some(w => w.uid === quest.uid)) {
      DAILY.waitingQuests.push(waitData);
      console.log('[AFO_DAILY] Added to waiting queue:', quest.name, 'until', new Date(endTime));
    }

    // Update UI and start timer update interval for smooth countdown
    this.renderQuestList();
    this.startWaitingTimerUpdate();  // Start 1-second timer updates immediately
    this.updateStatus(`${quest.name}: Czekam, kontynuuję inne`);
    GAME.komunikat(`[DZIENNE] ${quest.name} - czekam, kontynuuję inne questy`);

    // Close dialog and continue with other quests
    $('#quest_con').hide();

    // Advance to next quest - waiting quests will be checked at end
    this.advanceQuestQueue();
  },

  /**
   * Handle expedition quests using AUTO EXPEDITIONS system
   * Starts auto expeditions, monitors progress, stops when complete
   */
  handleExpedition(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Expedition quest detected:', quest.name, requires.current, '/', requires.target);

    // Initialize expedition tracking state
    DAILY._expeditionQuest = quest;
    DAILY._expeditionRequires = requires;
    DAILY._expeditionLastProgress = requires.current;

    this.updateStatus(`${quest.name}: Wyprawy (${requires.current}/${requires.target})`);

    // Close dialog before starting expeditions
    $('#quest_con').hide();

    // Start expedition loop
    this.expeditionLoop();
  },

  /**
   * Main expedition loop - monitors progress and handles completion
   */
  expeditionLoop() {
    if (DAILY.stop || DAILY.paused) return;

    const quest = DAILY._expeditionQuest;
    const requires = DAILY._expeditionRequires;

    if (!quest || !requires) {
      console.warn('[AFO_DAILY] Expedition state lost, skipping');
      this.skipQuestWithMark(quest || { name: 'Unknown' }, 'Błąd stanu ekspedycji');
      return;
    }

    const qbId = requires.originalQbId || this.getQuestQbId(quest);
    const trackQuest = $(`#track_quest_${qbId}`);

    // Check if requirements met (green status)
    if (trackQuest.length > 0 && trackQuest.find('.green').length > 0) {
      console.log('[AFO_DAILY] Expedition quest complete!');
      this.onExpeditionComplete(quest);
      return;
    }

    // Get current progress
    let currentProgress = requires.current;
    const questSpan = $(`.quest_warunek${qbId}`);
    if (questSpan.length > 0) {
      currentProgress = parseInt(questSpan.attr('data-count')) || 0;
    }

    this.updateStatus(`${quest.name}: ${currentProgress}/${requires.target}`);

    // Update progress tracking
    if (currentProgress > DAILY._expeditionLastProgress) {
      DAILY._expeditionLastProgress = currentProgress;
      console.log('[AFO_DAILY] Expedition progress:', currentProgress, '/', requires.target);
    }

    // Check if we've reached target-1 and expedition is in progress
    // When at 9/10 and expedition started, we need to wait for it to finish
    if (currentProgress >= requires.target - 1) {
      // Check if auto expeditions is still needed
      if (currentProgress >= requires.target) {
        // Target reached, stop and complete
        this.onExpeditionComplete(quest);
        return;
      }
    }

    // Ensure auto expeditions is running
    if (typeof kws !== 'undefined' && !kws.autoExpeditions) {
      console.log('[AFO_DAILY] Starting auto expeditions');
      kws.manageAutoExpeditions();  // Toggle ON
    }

    // Continue monitoring every 5 seconds (expeditions take ~5 min each)
    setTimeout(() => this.expeditionLoop(), 5000);
  },

  /**
   * Called when expedition quest requirements are met
   */
  onExpeditionComplete(quest) {
    console.log('[AFO_DAILY] Expedition quest complete:', quest.name);

    // Stop auto expeditions if running
    if (typeof kws !== 'undefined' && kws.autoExpeditions) {
      console.log('[AFO_DAILY] Stopping auto expeditions');
      kws.manageAutoExpeditions();  // Toggle OFF
    }

    // Clear expedition state
    DAILY._expeditionQuest = null;
    DAILY._expeditionRequires = null;

    // Return to quest NPC to complete
    this.navigateToQuestNPC(quest);
  },

  /**
   * Handle bounty quests using LPVM module
   * Uses GAME.char_data.reborn, decreases born on issues, min born=2
   */
  handleBounty(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Bounty quest detected:', quest.name, requires.current, '/', requires.target);

    // Initialize bounty tracking state
    DAILY._bountyQuest = quest;
    DAILY._bountyRequires = requires;
    DAILY._bountyBorn = GAME.char_data.reborn;  // Start with current reborn
    DAILY._bountyLastProgress = requires.current;
    DAILY._bountyLastProgressTime = Date.now();
    DAILY._bountyTeleportTime = 0;
    DAILY._bountyLastLocId = GAME.char_data.loc;

    // Remember if we're in portal so we can return to innerLocId later
    const innerLocId = quest.location?.portal?.innerLocId;
    DAILY._wasInPortal = DAILY.inPortal || (innerLocId && GAME.char_data.loc === innerLocId);

    this.updateStatus(`${quest.name}: Listy gończe (${requires.current}/${requires.target})`);

    // Close dialog before starting LPVM
    $('#quest_con').hide();

    // Start bounty loop
    this.bountyLoop();
  },

  /**
   * Main bounty loop - monitors LPVM progress and handles issues
   */
  bountyLoop() {
    if (DAILY.stop || DAILY.paused) return;

    const quest = DAILY._bountyQuest;
    const requires = DAILY._bountyRequires;

    if (!quest || !requires) {
      console.warn('[AFO_DAILY] Bounty state lost, skipping');
      this.skipQuestWithMark(quest || { name: 'Unknown' }, 'Błąd stanu bounty');
      return;
    }

    const qbId = requires.originalQbId || this.getQuestQbId(quest);
    const trackQuest = $(`#track_quest_${qbId}`);

    // Check if requirements met (green status)
    if (trackQuest.length > 0 && trackQuest.find('.green').length > 0) {
      console.log('[AFO_DAILY] Bounty quest complete!');
      this.onBountyComplete(quest);
      return;
    }

    // Get current progress
    let currentProgress = requires.current;
    const questSpan = $(`.quest_warunek${qbId}`);
    if (questSpan.length > 0) {
      currentProgress = parseInt(questSpan.attr('data-count')) || 0;
    }

    this.updateStatus(`${quest.name}: ${currentProgress}/${requires.target}`);

    const now = Date.now();

    // Check for stuck conditions
    let shouldReduceBorn = false;
    let stuckReason = '';

    // Condition 1: Teleport didn't change location within 2s
    if (DAILY._bountyTeleportTime > 0 &&
      now - DAILY._bountyTeleportTime > 2000 &&
      GAME.char_data.loc === DAILY._bountyLastLocId) {
      console.warn('[AFO_DAILY] Bounty: Teleport failed to change location');
      shouldReduceBorn = true;
      stuckReason = 'Teleport nie działa';
      DAILY._bountyTeleportTime = 0;  // Reset
    }

    // Condition 2: No progress for 10 seconds
    if (currentProgress > DAILY._bountyLastProgress) {
      // Progress made - reset tracking
      DAILY._bountyLastProgress = currentProgress;
      DAILY._bountyLastProgressTime = now;
    } else if (now - DAILY._bountyLastProgressTime > 10000) {
      console.warn('[AFO_DAILY] Bounty: No progress for 10 seconds');
      shouldReduceBorn = true;
      stuckReason = 'Brak postępu przez 10s';
      DAILY._bountyLastProgressTime = now;  // Reset timer
    }

    // Handle born reduction
    if (shouldReduceBorn) {
      if (DAILY._bountyBorn > 2) {
        DAILY._bountyBorn--;
        console.log('[AFO_DAILY] Bounty: Reducing born to', DAILY._bountyBorn, 'reason:', stuckReason);
        GAME.komunikat(`[DZIENNE] ${stuckReason} - zmniejszam born do ${DAILY._bountyBorn}`);

        // Restart LPVM with new born
        this.stopLPVM();
        setTimeout(() => this.startLPVM(), 500);
      } else {
        // Already at minimum born - skip quest
        console.warn('[AFO_DAILY] Bounty: At minimum born, skipping quest');
        this.stopLPVM();
        this.skipQuestWithMark(quest, 'Nie udało się na born 2');
        return;
      }
    }

    // Ensure LPVM is running
    if (LPVM.Stop) {
      this.startLPVM();
    }

    // Update teleport tracking (detect when LPVM teleports)
    if (GAME.char_data.loc !== DAILY._bountyLastLocId) {
      DAILY._bountyLastLocId = GAME.char_data.loc;
      DAILY._bountyTeleportTime = 0;  // Clear - teleport succeeded
    }

    // Continue monitoring
    setTimeout(() => this.bountyLoop(), 1000);
  },

  /**
   * Start LPVM for bounty hunting
   */
  startLPVM() {
    if (typeof AFO_LPVM === 'undefined' || typeof LPVM === 'undefined') {
      console.warn('[AFO_DAILY] LPVM module not available');
      this.skipQuestWithMark(DAILY._bountyQuest, 'LPVM niedostępny');
      return;
    }

    console.log('[AFO_DAILY] Starting LPVM with born:', DAILY._bountyBorn);

    // Configure LPVM
    LPVM.Born = DAILY._bountyBorn;
    LPVM.limit = true;
    LPVM.limit2 = 100;  // Max 100 bounties per run
    LPVM.pvm_killed = 0;
    LPVM.Stop = false;

    // Stop other modules
    RESP.stop = true;
    RES.stop = true;
    PVP.stop = true;
    CODE.stop = true;

    // Track when teleport starts
    DAILY._bountyLastLocId = GAME.char_data.loc;
    DAILY._bountyTeleportTime = Date.now();

    // Start LPVM
    AFO_LPVM.Start();
  },

  /**
   * Stop LPVM
   */
  stopLPVM() {
    if (typeof LPVM !== 'undefined') {
      LPVM.Stop = true;
    }
  },

  /**
   * Stop auto expeditions if running
   */
  stopAutoExpeditions() {
    if (typeof kws !== 'undefined' && kws.autoExpeditions) {
      console.log('[AFO_DAILY] Stopping auto expeditions');
      kws.manageAutoExpeditions();  // Toggle OFF
    }
  },

  /**
   * Called when bounty quest requirements are met
   */
  onBountyComplete(quest) {
    console.log('[AFO_DAILY] Bounty quest complete:', quest.name);

    // Stop LPVM
    this.stopLPVM();

    // Clear bounty state
    DAILY._bountyQuest = null;
    DAILY._bountyRequires = null;
    DAILY._bountyBorn = 0;

    // Return to quest location and complete dialog
    // If quest has portal, return to innerLocId (inside portal), not locId (outside)
    const locId = quest.location?.locId;
    const innerLocId = quest.location?.portal?.innerLocId;
    const currentLoc = GAME.char_data.loc;

    // Check if we should return to inner portal location
    const returnLocId = (innerLocId && DAILY._wasInPortal) ? innerLocId : locId;

    if (returnLocId && currentLoc !== returnLocId) {
      console.log('[AFO_DAILY] Returning to quest location:', returnLocId, '(innerLocId:', innerLocId, 'wasInPortal:', DAILY._wasInPortal, ')');
      this.updateStatus(`${quest.name}: Wracam zakończyć...`);
      DAILY.isTeleporting = true;
      DAILY._currentQuest = quest;

      // If returning to inner portal, set inPortal flag
      if (returnLocId === innerLocId) {
        DAILY.inPortal = true;
      }

      GAME.socket.emit('ga', { a: 12, type: 18, loc: returnLocId });
      // Continue via handleSockets -> afterTeleport -> navigateToQuestNPC
    } else {
      // Already on location
      DAILY._wasInPortal = false;  // Clear flag
      this.navigateToQuestNPC(quest);
    }
  },

  handleResourceCollect(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    DAILY.isInCombat = true;  // Reuse combat flag for resource collection
    DAILY._combatQuest = quest;
    DAILY._combatRequires = requires;

    // Remember if we're in portal so we can return to innerLocId later
    const innerLocId = quest.location?.portal?.innerLocId;
    DAILY._wasInPortal = DAILY.inPortal || (innerLocId && GAME.char_data.loc === innerLocId);

    this.updateStatus(`${quest.name}: Zbieram ${requires.resourceName || 'zasoby'} ${requires.current}/${requires.target}`);
    console.log('[AFO_DAILY] Starting resource collection for:', requires.resourceName);

    // Find resource ID in GAME.map_mines.mine_data by name
    if (requires.resourceName && typeof GAME.map_mines !== 'undefined') {
      const mineData = Object.entries(GAME.map_mines.mine_data || {});
      let resourceId = null;

      for (const [key, mine] of mineData) {
        if (mine.name && mine.name.includes(requires.resourceName)) {
          resourceId = mine.id;
          console.log('[AFO_DAILY] Found resource ID:', resourceId, 'for', mine.name);
          break;
        }
      }

      if (resourceId) {
        requires.resourceId = resourceId;
      } else {
        console.warn('[AFO_DAILY] Resource not found on map:', requires.resourceName);
        // List available resources
        console.log('[AFO_DAILY] Available resources:', mineData.map(m => m[1].name));
      }
    }

    // Start resource collection loop
    this.resourceCollectLoop(quest, requires);
  },

  resourceCollectLoop(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if requirements met via track_quest .green class (most reliable)
    const qbId = requires.originalQbId;
    if (qbId) {
      const trackQuest = $(`#track_quest_${qbId}`);

      // First check for .green class on the strong element - this means complete!
      if (trackQuest.find('strong.green').length > 0) {
        console.log('[AFO_DAILY] Resource track_quest shows green - complete!');
        this.onResourceComplete(quest);
        return;
      }

      // Also check quest_warunek span - parse TEXT (game updates text, NOT data-count!)
      const questSpan = $(`.quest_warunek${qbId}`);
      if (questSpan.length > 0) {
        // Parse from text "7/10" or "5 140/10 000" format using regex
        // IMPORTANT: Game updates the TEXT content, not the data-count attribute!
        const spanText = questSpan.text().trim();
        const progressMatch = spanText.match(/^([\d\s]+)\/([\d\s]+)/);
        let current = 0;
        let target = requires.target;

        if (progressMatch) {
          current = parseInt(progressMatch[1].replace(/\s/g, '')) || 0;
          target = parseInt(progressMatch[2].replace(/\s/g, '')) || requires.target;
        }

        this.updateStatus(`${quest.name}: ${current}/${target}`);

        if (current >= target) {
          console.log('[AFO_DAILY] Resource collection complete:', current, '/', target);
          this.onResourceComplete(quest);
          return;
        }
      }
    }

    // Try to use AFO_RES if available and we have resource ID
    if (typeof AFO_RES !== 'undefined' && typeof RES !== 'undefined' && requires.resourceId) {
      if (RES.stop) {
        console.log('[AFO_DAILY] Configuring and starting AFO_RES for resource:', requires.resourceId);

        // Configure RES to mine the specific resource
        RES.mined_id = [requires.resourceId];  // Only mine this specific resource
        RES.refresh_mines = true;  // Refresh mine positions
        RES.loc = GAME.char_data.loc;  // Set current location
        RES.stop = false;

        // Stop other modules
        PVP.stop = true;
        RESP.stop = true;
        LPVM.Stop = true;
        CODE.stop = true;

        AFO_RES.Start();  // Note: capital S!
      }
      // Monitor progress
      setTimeout(() => this.resourceCollectLoop(quest, requires), 1500);
      return;
    }

    // Fallback: try to start mining manually if no AFO_RES or no resourceId
    const mineBtn = $('button[data-option=start_mine]');
    if (mineBtn.length > 0) {
      const mineId = mineBtn.attr('data-mid');
      console.log('[AFO_DAILY] Starting mine manually:', mineId);
      GAME.socket.emit('ga', { a: 22, type: 8, mid: parseInt(mineId) });
    }

    // Continue monitoring
    setTimeout(() => this.resourceCollectLoop(quest, requires), 1500);
  },

  onResourceComplete(quest) {
    console.log('[AFO_DAILY] Resource collection complete for:', quest.name);
    DAILY.isInCombat = false;

    // Stop AFO_RES if running
    if (typeof RES !== 'undefined') {
      RES.stop = true;
    }

    // Need to return to quest location first, then reopen dialog
    // If quest has portal, return to innerLocId (inside portal), not locId (outside)
    const locId = quest.location?.locId;
    const innerLocId = quest.location?.portal?.innerLocId;
    const currentLoc = GAME.char_data.loc;

    // Determine correct return location
    // If quest has portal and we need to return inside it
    const returnLocId = (innerLocId && DAILY._wasInPortal) ? innerLocId : locId;

    console.log('[AFO_DAILY] Return location - locId:', locId, 'innerLocId:', innerLocId, 'returnTo:', returnLocId, 'wasInPortal:', DAILY._wasInPortal);

    if (returnLocId && currentLoc !== returnLocId) {
      // Teleport back to quest location
      console.log('[AFO_DAILY] Returning to quest location:', returnLocId);
      this.updateStatus('Wracam do lokacji questa...');
      DAILY.isTeleporting = true;
      DAILY._currentQuest = quest;

      // If returning to inner portal location, set inPortal flag
      if (returnLocId === innerLocId) {
        DAILY.inPortal = true;
      }

      GAME.socket.emit('ga', { a: 12, type: 18, loc: returnLocId });
      // Continue in handleSockets -> afterTeleport -> navigateToQuestNPC
    } else {
      // Already on correct location - just navigate to NPC
      DAILY._wasInPortal = false;  // Clear flag
      setTimeout(() => this.navigateToQuestNPC(quest), 800);
    }
  },

  // ============================================
  // SPECIAL HANDLER: ANIELSKA KARTA BATCH
  // ============================================

  /**
   * Special handler for "Anielska karta" quests from Nowa niebiańska kuźnia
   * Flow: Accept LvL1-3 -> teleport to combat -> progressive filter fight -> return and complete all + LvL4
   */
  handleAnielskaBatch(triggerQuest) {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Starting Anielska karta batch handler');
    DAILY._anielskaBatchActive = true;

    // Find all Anielska karta quests from queue that need BOT_KILL (LvL1-3)
    // LvL4 and LvL5 are ACTION only, handled separately
    const anielskaCombatQuests = DAILY.questQueue.filter(q =>
      q.name.startsWith('Anielska karta[LvL') &&
      q.stages?.some(s => s.type === 'BOT_KILL') &&
      !DAILY.completedQuests.includes(q.uid) &&
      !DAILY.skippedQuests.includes(q.uid)
    );

    // Find LvL4 (ACTION only, premium)
    const lvl4Quest = DAILY.questQueue.find(q =>
      q.name === 'Anielska karta[LvL4]' &&
      !DAILY.completedQuests.includes(q.uid) &&
      !DAILY.skippedQuests.includes(q.uid)
    );

    console.log('[AFO_DAILY] Anielska combat quests:', anielskaCombatQuests.map(q => q.name));
    console.log('[AFO_DAILY] Anielska LvL4:', lvl4Quest?.name || 'none');

    if (anielskaCombatQuests.length === 0) {
      // No combat quests, just process LvL4 if available
      DAILY._anielskaBatchActive = false;
      if (lvl4Quest) {
        this.processQuest(lvl4Quest);
      } else {
        // Skip all anielska quests from queue
        this.skipAnielskaBatch();
      }
      return;
    }

    // Store for later
    DAILY._anielskaCombatQuests = anielskaCombatQuests;
    DAILY._anielskaCombatIdx = 0;
    DAILY._anielskLvl4Quest = lvl4Quest;
    DAILY._anielskAcceptedQbIds = [];

    // Step 1: Go to location and accept all quests
    this.updateStatus('Anielska: Pobieram zadania...');
    this.anielskaTeleportAndAccept();
  },

  anielskaTeleportAndAccept() {
    if (DAILY.stop || DAILY.paused) return;

    const locId = 1245; // Nowa niebiańska kuźnia

    if (GAME.char_data.loc === locId) {
      // Already there, start accepting
      setTimeout(() => this.anielskaAcceptNext(), 500);
    } else {
      // Teleport - use direct setTimeout, don't rely on afterTeleport callback
      console.log('[AFO_DAILY] Anielska: Teleporting to location', locId);
      DAILY._anielskaTeleporting = true;  // Flag to bypass normal afterTeleport flow
      GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });

      // Wait 2s for teleport to complete, then start accepting
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        DAILY._anielskaTeleporting = false;
        console.log('[AFO_DAILY] Anielska: Teleport complete, starting accept');
        this.anielskaAcceptNext();
      }, 2000);
    }
  },

  anielskaAcceptNext() {
    if (DAILY.stop || DAILY.paused) return;

    const quests = DAILY._anielskaCombatQuests;
    const idx = DAILY._anielskaCombatIdx;

    if (idx >= quests.length) {
      // All quests accepted, also accept LvL4 if available
      if (DAILY._anielskLvl4Quest) {
        console.log('[AFO_DAILY] Anielska: Accepting LvL4');
        this.anielskaAcceptLvl4();
      } else {
        // Go to combat
        console.log('[AFO_DAILY] Anielska: All quests accepted, starting combat');
        setTimeout(() => this.anielskaStartCombat(), 500);
      }
      return;
    }

    const quest = quests[idx];
    console.log('[AFO_DAILY] Anielska: Accepting quest', quest.name);
    this.updateStatus(`Anielska: ${quest.name}`);

    // Find quest on map
    const questData = this.findQuestByName(quest.name);
    if (!questData) {
      console.log('[AFO_DAILY] Anielska: Quest not on map, skipping:', quest.name);
      DAILY._anielskaCombatIdx++;
      setTimeout(() => this.anielskaAcceptNext(), 300);
      return;
    }

    // Save qb_id for later tracking
    DAILY._anielskAcceptedQbIds.push({ name: quest.name, qbId: questData.qb_id });

    // Navigate to NPC and start dialog loop
    this.navigateToCoords(questData.coords[0], questData.coords[1], () => {
      // Open dialog
      GAME.emitOrder({ a: 22, type: 1, id: questData.qb_id });

      // Start looping through dialog stages until we see BOT_KILL requirement
      setTimeout(() => this.anielskaDialogLoop(quest, questData.qb_id, 0), 800);
    });
  },

  /**
   * Loop through dialog stages until we reach BOT_KILL requirement (Dowolny przeciwnik)
   * Then close dialog and move to next quest
   */
  anielskaDialogLoop(quest, qbId, attempts) {
    if (DAILY.stop || DAILY.paused) return;

    // Safety limit
    if (attempts > 15) {
      console.warn('[AFO_DAILY] Anielska: Too many dialog attempts for', quest.name);
      $('#quest_con').hide();
      DAILY._anielskaCombatIdx++;
      setTimeout(() => this.anielskaAcceptNext(), 500);
      return;
    }

    // Check if we've reached the BOT_KILL stage (Dowolny przeciwnik)
    const questDesc = $('.quest_desc').text();
    if (questDesc.includes('Dowolny przeciwnik') || questDesc.includes('Pokonaj:')) {
      // We're at BOT_KILL stage - quest is "accepted", close and move on
      console.log('[AFO_DAILY] Anielska: Quest', quest.name, 'reached BOT_KILL stage');
      $('#quest_con').hide();
      DAILY._anielskaCombatIdx++;
      setTimeout(() => this.anielskaAcceptNext(), 500);
      return;
    }

    // Not at BOT_KILL yet - click finish button to advance dialog
    const finishBtn = $('button[data-option=finish_quest]').first();
    if (finishBtn.length > 0) {
      const btnQbId = finishBtn.attr('data-qb_id');
      const button = parseInt(finishBtn.attr('data-button')) || 1;
      console.log('[AFO_DAILY] Anielska: Dialog step', attempts, 'for', quest.name);
      GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: btnQbId });

      // Wait and check again
      setTimeout(() => this.anielskaDialogLoop(quest, qbId, attempts + 1), 800);
    } else {
      // No finish button - maybe dialog closed or still loading
      console.log('[AFO_DAILY] Anielska: No finish button, waiting...');
      setTimeout(() => this.anielskaDialogLoop(quest, qbId, attempts + 1), 500);
    }
  },

  anielskaAcceptLvl4() {
    if (DAILY.stop || DAILY.paused) return;

    const quest = DAILY._anielskLvl4Quest;
    const questData = this.findQuestByName(quest.name);

    if (!questData) {
      console.log('[AFO_DAILY] Anielska: LvL4 not on map');
      setTimeout(() => this.anielskaStartCombat(), 500);
      return;
    }

    // Navigate to LvL4 NPC and accept
    this.navigateToCoords(questData.coords[0], questData.coords[1], () => {
      GAME.emitOrder({ a: 22, type: 1, id: questData.qb_id });

      setTimeout(() => {
        const finishBtn = $('button[data-option=finish_quest]').first();
        if (finishBtn.length > 0) {
          const qbId = finishBtn.attr('data-qb_id');
          const button = parseInt(finishBtn.attr('data-button')) || 1;
          console.log('[AFO_DAILY] Anielska: Clicking accept for LvL4');
          GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: qbId });
        }

        setTimeout(() => {
          $('#quest_con').hide();
          this.anielskaStartCombat();
        }, 800);
      }, 800);
    });
  },

  anielskaStartCombat() {
    if (DAILY.stop || DAILY.paused) return;

    // Check if useCombatLocation and teleport if needed
    if (DAILY.combatLoc && DAILY.combatLoc !== 'current') {
      const locId = parseInt(DAILY.combatLoc);
      if (GAME.char_data.loc !== locId) {
        console.log('[AFO_DAILY] Anielska: Teleporting to combat location', locId);
        this.updateStatus('Anielska: Teleport do walki...');
        GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });

        setTimeout(() => {
          if (DAILY.stop || DAILY.paused) return;

          // VERIFY teleport succeeded before starting combat!
          if (GAME.char_data.loc !== locId) {
            DAILY._anielskaTeleportRetries = (DAILY._anielskaTeleportRetries || 0) + 1;
            console.warn('[AFO_DAILY] Anielska: Combat teleport failed! Expected:', locId, 'Current:', GAME.char_data.loc, 'Retry:', DAILY._anielskaTeleportRetries);

            if (DAILY._anielskaTeleportRetries >= 3) {
              console.error('[AFO_DAILY] Anielska: Combat teleport failed after 3 retries - skipping');
              DAILY._anielskaTeleportRetries = 0;
              this.skipAnielskaBatch();
              return;
            }

            // Retry teleport
            this.anielskaStartCombat();
            return;
          }
          DAILY._anielskaTeleportRetries = 0;

          this.anielskaSetFilterAndFight();
        }, 2000);
        return;
      }
    }

    this.anielskaSetFilterAndFight();
  },

  anielskaSetFilterAndFight() {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Anielska: Starting combat with progressive filter');
    this.updateStatus('Anielska: Walka...');

    // Set initial filter: legendary + epic + mystic (indexes 3, 4, 5)
    // Ignore: normal(0), champion(1), elite(2)
    DAILY._anielskaIgnore = [true, true, true, false, false, false];
    this.setSpawnerCheckboxes(DAILY._anielskaIgnore);

    // Start combat loop
    this.anielskaCombatLoop();
  },

  anielskaCombatLoop() {
    if (DAILY.stop || DAILY.paused) return;

    // Self-heal: resume() jumps straight here, but if the user paused during the
    // teleport/setup phase (before anielskaSetFilterAndFight ran), _anielskaIgnore
    // is still null and the spread below would throw "not iterable". Re-seed it.
    if (!Array.isArray(DAILY._anielskaIgnore)) {
      DAILY._anielskaIgnore = [true, true, true, false, false, false];
      this.setSpawnerCheckboxes(DAILY._anielskaIgnore);
    }

    // Periodic refresh - every 5 seconds, pause for 1.5 seconds to let game catch up
    // This mirrors the logic in combatLoop() for regular BOT_KILL quests
    const now = Date.now();
    if (!DAILY._anielskaLastRefresh) DAILY._anielskaLastRefresh = now;

    if (now - DAILY._anielskaLastRefresh >= 5000) {
      DAILY._anielskaLastRefresh = now;
      console.log('[AFO_DAILY] Anielska: Refresh pause for counter update');
      this.updateStatus('Anielska: Odświeżanie...');

      // Wait 1.5 seconds for game to process drops and update counters
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        this.anielskaCombatLoop();
      }, 1500);
      return;
    }

    // Check progress for each quest
    const qbIds = DAILY._anielskAcceptedQbIds;
    let allComplete = true;
    let lvl1Done = false;
    let lvl2Done = false;
    let lvl3Done = false;

    for (const item of qbIds) {
      const trackQuest = $(`#track_quest_${item.qbId}`);
      const isGreen = trackQuest.find('.green').length > 0;

      if (item.name.includes('LvL1]')) lvl1Done = isGreen;
      else if (item.name.includes('LvL2]')) lvl2Done = isGreen;
      else if (item.name.includes('LvL3]')) lvl3Done = isGreen;

      if (!isGreen) allComplete = false;
    }

    console.log('[AFO_DAILY] Anielska progress - LvL1:', lvl1Done, 'LvL2:', lvl2Done, 'LvL3:', lvl3Done);

    if (allComplete) {
      console.log('[AFO_DAILY] Anielska: All combat complete!');
      this.anielskaReturnAndComplete();
      return;
    }

    // Adjust filter based on progress
    // LvL1 wants mystic (index 5), LvL2 wants epic (index 4), LvL3 wants legendary (index 3)
    let newIgnore = [...DAILY._anielskaIgnore];

    if (lvl1Done && !newIgnore[5]) {
      // Mystic done (LvL1) - stop spawning mystic
      console.log('[AFO_DAILY] Anielska: LvL1 done, disabling mystic spawn');
      newIgnore[5] = true;
    }
    if (lvl2Done && !newIgnore[4]) {
      // Epic done (LvL2) - stop spawning epic
      console.log('[AFO_DAILY] Anielska: LvL2 done, disabling epic spawn');
      newIgnore[4] = true;
    }
    if (lvl3Done && !newIgnore[3]) {
      // Legendary done (LvL3) - stop spawning legendary
      console.log('[AFO_DAILY] Anielska: LvL3 done, disabling legendary spawn');
      newIgnore[3] = true;
    }

    // Update filter if changed
    if (JSON.stringify(newIgnore) !== JSON.stringify(DAILY._anielskaIgnore)) {
      DAILY._anielskaIgnore = newIgnore;
      this.setSpawnerCheckboxes(newIgnore);
    }

    // Update status
    const remaining = [!lvl1Done && 'LvL1', !lvl2Done && 'LvL2', !lvl3Done && 'LvL3'].filter(Boolean);
    this.updateStatus(`Anielska: ${remaining.join(', ')}`);

    // Check prereqs and fight
    if (this.checkCombatPrereqs()) {
      setTimeout(() => this.anielskaCombatLoop(), 1700);
      return;
    }

    // Fight using existing doFight logic but with our filter
    const mobCount = this.getMobCount();
    const spawnerIgnore = DAILY._anielskaIgnore;

    if (mobCount > 0) {
      const fm = GAME.field_mobs;
      const fmf = GAME.field_mf;
      const fmi = GAME.field_mob_id;

      if (fmi && fm && fm[fmi - 1] &&
        ((mobCount > 0 && fmf[fmi - 1] < 0) && fm[fmi - 1].ranks[0] ||
          (mobCount > 0 && fmf[fmi - 1] < 1 && fm[fmi - 1].ranks[1]) ||
          (mobCount > 0 && fmf[fmi - 1] < 2 && fm[fmi - 1].ranks[2]) ||
          (mobCount > 0 && fmf[fmi - 1] < 3 && fm[fmi - 1].ranks[3]) ||
          (mobCount > 0 && fmf[fmi - 1] < 4 && fm[fmi - 1].ranks[4]) ||
          (mobCount > 0 && fmf[fmi - 1] < 5 && fm[fmi - 1].ranks[5]))) {
        GAME.socket.emit('ga', { a: 7, order: 2, quick: 1, fo: GAME.map_options.ma });
        DAILY._combatHadFight = true;
      } else if (this.getMobCount2() > 0) {
        GAME.socket.emit('ga', { a: 13, mob_num: fmi, fo: GAME.map_options.ma });
        DAILY._combatHadFight = true;
      } else {
        GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: spawnerIgnore });
      }
    } else {
      GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: spawnerIgnore });
    }

    setTimeout(() => this.anielskaCombatLoop(), DAILY.wait);
  },

  anielskaReturnAndComplete() {
    if (DAILY.stop || DAILY.paused) return;

    console.log('[AFO_DAILY] Anielska: Returning to complete quests');
    this.updateStatus('Anielska: Wracam zakończyć...');

    const locId = 1245; // Nowa niebiańska kuźnia

    if (GAME.char_data.loc !== locId) {
      console.log('[AFO_DAILY] Anielska: Teleporting to quest location', locId);
      DAILY._anielskaReturnTeleporting = true;  // Use separate flag for return teleport
      DAILY._anielskaTargetLoc = locId;
      GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });

      // Fallback: emit fires ~100ms after the last kill so the server can
      // drop it silently (or return an error response without show_map),
      // leaving _anielskaReturnTeleporting stuck. Mirrors retry pattern
      // from onCombatComplete(). Guard: bail if response already handled.
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        if (!DAILY._anielskaReturnTeleporting) return;

        if (GAME.char_data.loc === locId) {
          console.warn('[AFO_DAILY] Anielska: Return teleport response missed, continuing');
          this.anielskaAfterReturnTeleport();
          return;
        }

        console.warn('[AFO_DAILY] Anielska: Return teleport timeout, retrying emit');
        GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });

        setTimeout(() => {
          if (DAILY.stop || DAILY.paused) return;
          if (!DAILY._anielskaReturnTeleporting) return;
          console.error('[AFO_DAILY] Anielska: Return teleport final fallback');
          this.anielskaAfterReturnTeleport();
        }, 5000);
      }, 5000);

      // Wait for teleport confirmation via anielskaAfterReturnTeleport
      // Called from handleSockets when a:12 with show_map is received
      return;
    }

    // Already at location - wait for map_quests to load
    this.anielskaWaitForMapQuests(0);
  },

  // Called after return teleport completes (from handleSockets)
  anielskaAfterReturnTeleport() {
    if (DAILY.stop || DAILY.paused) return;

    DAILY._anielskaReturnTeleporting = false;  // Clear return teleport flag
    const locId = DAILY._anielskaTargetLoc || 1245;

    // Verify teleport succeeded
    if (GAME.char_data.loc !== locId) {
      DAILY._anielskaReturnRetries = (DAILY._anielskaReturnRetries || 0) + 1;
      console.warn('[AFO_DAILY] Anielska: Return teleport failed! Expected:', locId, 'Current:', GAME.char_data.loc, 'Retry:', DAILY._anielskaReturnRetries);

      if (DAILY._anielskaReturnRetries >= 3) {
        console.error('[AFO_DAILY] Anielska: Return teleport failed after 3 retries - completing anyway');
        DAILY._anielskaReturnRetries = 0;
      } else {
        // Retry teleport
        setTimeout(() => this.anielskaReturnAndComplete(), 1000);
        return;
      }
    }
    DAILY._anielskaReturnRetries = 0;

    // Wait for map_quests to load
    this.anielskaWaitForMapQuests(0);
  },

  // Wait for map_quests to be populated after teleport
  anielskaWaitForMapQuests(attempts) {
    if (DAILY.stop || DAILY.paused) return;

    const mapQuestsLoaded = GAME.map_quests !== undefined &&
      GAME.map_quests !== null &&
      typeof GAME.map_quests === 'object';

    if (mapQuestsLoaded && Object.keys(GAME.map_quests).length > 0) {
      console.log('[AFO_DAILY] Anielska: map_quests loaded, completing quests');
      this.anielskaCompleteNext(0);
      return;
    }

    if (attempts >= 10) {
      console.warn('[AFO_DAILY] Anielska: map_quests timeout, completing anyway');
      this.anielskaCompleteNext(0);
      return;
    }

    setTimeout(() => this.anielskaWaitForMapQuests(attempts + 1), 500);
  },

  anielskaCompleteNext(idx) {
    if (DAILY.stop || DAILY.paused) return;

    const quests = DAILY._anielskaCombatQuests;

    if (idx >= quests.length) {
      // All combat quests complete, now do LvL4
      if (DAILY._anielskLvl4Quest) {
        this.anielskaCompleteLvl4();
      } else {
        this.anielskaFinish();
      }
      return;
    }

    const quest = quests[idx];
    console.log('[AFO_DAILY] Anielska: Completing', quest.name);
    this.updateStatus(`Anielska: ${quest.name}`);

    const questData = this.findQuestByName(quest.name);
    if (!questData) {
      // Already completed or not found
      this.markQuestComplete(quest);
      setTimeout(() => this.anielskaCompleteNext(idx + 1), 300);
      return;
    }

    // Navigate and complete
    this.navigateToCoords(questData.coords[0], questData.coords[1], () => {
      GAME.emitOrder({ a: 22, type: 1, id: questData.qb_id });

      setTimeout(() => {
        // Click finish buttons until dialog closes
        this.anielskaClickFinish(quest, idx);
      }, 800);
    });
  },

  anielskaClickFinish(quest, idx) {
    if (DAILY.stop || DAILY.paused) return;

    if (!$('#quest_con').is(':visible')) {
      // Dialog closed - quest complete
      this.markQuestComplete(quest);
      setTimeout(() => this.anielskaCompleteNext(idx + 1), 500);
      return;
    }

    const finishBtn = $('button[data-option=finish_quest]').first();
    if (finishBtn.length > 0) {
      const qbId = finishBtn.attr('data-qb_id');
      const button = parseInt(finishBtn.attr('data-button')) || 1;
      GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: qbId });
    }

    setTimeout(() => this.anielskaClickFinish(quest, idx), 800);
  },

  anielskaCompleteLvl4() {
    if (DAILY.stop || DAILY.paused) return;

    const quest = DAILY._anielskLvl4Quest;
    console.log('[AFO_DAILY] Anielska: Completing LvL4');
    this.updateStatus('Anielska: LvL4');

    const questData = this.findQuestByName(quest.name);
    if (!questData) {
      this.markQuestComplete(quest);
      this.anielskaFinish();
      return;
    }

    this.navigateToCoords(questData.coords[0], questData.coords[1], () => {
      GAME.emitOrder({ a: 22, type: 1, id: questData.qb_id });

      setTimeout(() => {
        this.anielskaClickFinishLvl4();
      }, 800);
    });
  },

  anielskaClickFinishLvl4() {
    if (DAILY.stop || DAILY.paused) return;

    if (!$('#quest_con').is(':visible')) {
      this.markQuestComplete(DAILY._anielskLvl4Quest);
      this.anielskaFinish();
      return;
    }

    const finishBtn = $('button[data-option=finish_quest]').first();
    if (finishBtn.length > 0) {
      const qbId = finishBtn.attr('data-qb_id');
      const button = parseInt(finishBtn.attr('data-button')) || 1;
      GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: qbId });
    }

    setTimeout(() => this.anielskaClickFinishLvl4(), 800);
  },

  // Reset all Anielska karta batch state. Called on batch finish AND on start()
  // so a fresh run (or restart after a crash) never inherits a stuck
  // _anielskaBatchActive flag that would block re-entry in processNextQuest.
  resetAnielskaState() {
    DAILY._anielskaBatchActive = false;
    DAILY._anielskaCombatQuests = null;
    DAILY._anielskLvl4Quest = null;
    DAILY._anielskAcceptedQbIds = null;
    DAILY._anielskaIgnore = null;
    DAILY._anielskaLastRefresh = 0;
    DAILY._anielskaTeleporting = false;
    DAILY._anielskaReturnTeleporting = false;
    DAILY._anielskaTeleportRetries = 0;
    DAILY._anielskaReturnRetries = 0;
  },

  anielskaFinish() {
    console.log('[AFO_DAILY] Anielska: Batch complete!');
    this.resetAnielskaState();

    // Skip all anielska quests in queue (they're done)
    this.skipAnielskaBatch();
  },

  skipAnielskaBatch() {
    // Move queue index past all Anielska karta quests
    while (DAILY.currentQuestIdx < DAILY.questQueue.length) {
      const quest = DAILY.questQueue[DAILY.currentQuestIdx];
      if (quest.name.startsWith('Anielska karta[LvL')) {
        DAILY.currentQuestIdx++;
      } else {
        break;
      }
    }

    DAILY._anielskaBatchActive = false;
    setTimeout(() => this.processNextQuest(), 500);
  },


  handleBotKill(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    DAILY.isInCombat = true;
    DAILY.killTarget = requires.target;
    DAILY.killCount = requires.current;
    DAILY._combatQuest = quest;
    DAILY._combatRequires = requires;

    // Remember if we're in portal so we can return to innerLocId later
    const innerLocId = quest.location?.portal?.innerLocId;
    DAILY._wasInPortal = DAILY.inPortal || (innerLocId && GAME.char_data.loc === innerLocId);

    // Cache spawner filter once at combat start (to avoid spam in doFight loop)
    DAILY._spawnerIgnore = this.getSpawnerIgnore(requires?.rank);

    // ALWAYS save NPC coords so we can return after combat (even with unstuck moves)
    // This is separate from _originalLocId which is only for combat location teleports
    // For private/clan planet quests - prefer persistent quest coords saved in navigateToQuestNPC
    if (quest.location?.coords) {
      if ((quest.locationType === 'private_planet' || quest.locationType === 'clan_planet')
        && DAILY._questNpcCoords && DAILY._questNpcCoords.questName === quest.name) {
        // Use persisted coords from navigateToQuestNPC (survives across stages)
        DAILY._dynamicNpcCoords = DAILY._questNpcCoords;
        console.log('[AFO_DAILY] Using persisted NPC coords for', quest.locationType, DAILY._questNpcCoords);
      } else {
        DAILY._npcCoords = { x: quest.location.coords.x, y: quest.location.coords.y };
        console.log('[AFO_DAILY] Saved NPC coords for return:', DAILY._npcCoords);
      }
    }

    // Check if quest uses combat location (useCombatLocation flag in JSON)
    // ONLY use combat location when quest.useCombatLocation is explicitly true
    // If not set or false, fight at current location (where the quest is)
    console.log('[AFO_DAILY] Combat loc check - quest.useCombatLocation:', quest.useCombatLocation, 'DAILY.combatLoc:', DAILY.combatLoc);

    // Only teleport to combat location if quest explicitly requires it
    const useCombatLoc = quest.useCombatLocation === true;

    if (useCombatLoc && DAILY.combatLoc && DAILY.combatLoc !== 'current') {
      // Save original location to return after combat
      DAILY._originalLocId = GAME.char_data.loc;
      DAILY._originalCoords = { x: GAME.char_data.x, y: GAME.char_data.y };

      console.log('[AFO_DAILY] Teleporting to combat location:', DAILY.combatLoc);
      this.updateStatus(`${quest.name}: Teleport do walki...`);

      // Teleport to combat location
      if (DAILY.combatLoc === 'private') {
        // Private planet teleport
        GAME.socket.emit('ga', { a: 16 }); // Return first
        setTimeout(() => {
          if (DAILY.stop || DAILY.paused) return;
          GAME.socket.emit('ga', { a: 15, type: 13 });
          // Wait for teleport, then start combat
          setTimeout(() => {
            if (DAILY.stop || DAILY.paused) return;
            console.log('[AFO_DAILY] Arrived at private planet, starting combat');
            this.combatLoop();
          }, 2000);
        }, 800);
      } else {
        // Normal teleport by locId
        const locId = parseInt(DAILY.combatLoc);
        DAILY._targetCombatLocId = locId;  // Save for verification

        if (GAME.char_data.loc === locId) {
          // Already on location
          console.log('[AFO_DAILY] Already on combat location, starting combat');
          this.combatLoop();
        } else {
          GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });
          // Wait for teleport, then verify we arrived
          setTimeout(() => {
            if (DAILY.stop || DAILY.paused) return;
            this.verifyCombatLocation(locId, 0);
          }, 2000);
        }
      }
      return;
    }

    // No combat location teleport needed - start combat immediately
    this.combatLoop();
  },

  /**
   * Verify we arrived at combat location, retry teleport if not
   * Uses GAME.current_loc.id for accurate location check
   */
  verifyCombatLocation(expectedLocId, attempts) {
    if (DAILY.stop || DAILY.paused) return;

    const currentLocId = GAME.current_loc?.id || GAME.char_data.loc;

    if (currentLocId === expectedLocId) {
      // Successfully arrived at combat location
      console.log('[AFO_DAILY] Verified at combat location:', expectedLocId, '- starting combat');
      this.combatLoop();
      return;
    }

    // Not at expected location
    console.warn('[AFO_DAILY] Combat location verification failed! Expected:', expectedLocId, 'Current:', currentLocId, 'Attempt:', attempts + 1);

    if (attempts >= 3) {
      // Max retries reached - skip quest
      console.error('[AFO_DAILY] Failed to teleport to combat location after 3 attempts');
      const quest = DAILY._combatQuest;
      this.skipQuestWithMark(quest, 'Nie udało się teleportować do lokacji walki');
      return;
    }

    // Retry teleport
    console.log('[AFO_DAILY] Retrying teleport to combat location:', expectedLocId);
    this.updateStatus(`Próba teleportu (${attempts + 2}/3)...`);
    GAME.socket.emit('ga', { a: 12, type: 18, loc: expectedLocId });

    // Wait and verify again
    setTimeout(() => {
      if (DAILY.stop || DAILY.paused) return;
      this.verifyCombatLocation(expectedLocId, attempts + 1);
    }, 2500);
  },

  // Check if we need buffs/SSJ/substance before fighting (like RESP.check())
  checkCombatPrereqs() {
    // Check substance first
    if ($("#doubler_bar").css("display") === "none" && GAME.quick_opts.sub) {
      const subIdx = DAILY.substance === 'x20' ? 1 : 0;
      if (GAME.quick_opts.sub[subIdx]) {
        console.log('[AFO_DAILY] Using substance:', DAILY.substance);
        GAME.socket.emit('ga', {
          a: 12,
          type: 14,
          iid: GAME.quick_opts.sub[subIdx].id,
          page: GAME.ekw_page,
          am: 1
        });
        return true;
      }
    }

    // Wait if substance is about to expire
    if ($('#doubler_status').text() <= '00:00:03') {
      return true;
    }

    // Check SSJ
    if (GAME.quick_opts.ssj && $("#ssj_bar").css("display") === "none") {
      console.log('[AFO_DAILY] Activating SSJ');
      GAME.socket.emit('ga', { a: 18, type: 5, tech_id: GAME.quick_opts.ssj[0] });
      return true;
    }

    // SSJ needs to be started
    if ($('#ssj_status').text() == "--:--:--" && GAME.quick_opts.ssj) {
      console.log('[AFO_DAILY] Starting SSJ timer');
      setTimeout(() => {
        GAME.socket.emit('ga', { a: 18, type: 6 });
      }, 1500);
      return true;
    }

    // Wait if SSJ is about to expire
    if ($('#ssj_status').text() <= '00:00:03' && GAME.quick_opts.ssj) {
      return true;
    }

    return false;
  },

  combatLoop() {
    if (DAILY.stop || DAILY.paused) return;

    const quest = DAILY._combatQuest;
    const requires = DAILY._combatRequires;

    if (!quest || !requires) {
      DAILY.isInCombat = false;
      return;
    }

    // Periodic refresh - every 5 seconds, pause for 1.5 seconds to let game catch up
    const now = Date.now();
    if (!DAILY._lastRefresh) DAILY._lastRefresh = now;

    if (now - DAILY._lastRefresh >= 5000) {
      DAILY._lastRefresh = now;
      console.log('[AFO_DAILY] Refresh pause for counter update');
      this.updateStatus(`${quest.name}: Odświeżanie...`);

      // Wait 1.5 seconds for game to process drops and update counters
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        this.combatLoop();
      }, 1500);
      return;
    }

    // Check if requirements met via #track_quest element (updates in real-time)
    // Use originalQbId if available (saved before teleporting to combat location)
    // because after teleporting, findQuestByName won't find the quest in DOM
    const qbId = requires.originalQbId || this.getQuestQbId(quest);
    const trackQuest = $(`#track_quest_${qbId}`);

    console.log('[AFO_DAILY] Combat progress check - qbId:', qbId, 'trackQuest found:', trackQuest.length > 0);

    // First check track_quest - it has green class when complete
    if (trackQuest.length > 0 && trackQuest.find('.green').length > 0) {
      console.log('[AFO_DAILY] Track quest shows green - requirements complete');
      this.onCombatComplete(quest);
      return;
    }

    // Scoped selector cascade: dialog (freshest, server-rendered) → tracker → none.
    // GLOBAL `.quest_warunek${qbId}` was unsafe — it picked the first match anywhere
    // (qb_list, dialog of a different quest stage), causing infinity loops when DOM
    // had stale/poisoned values.
    let questSpan = $(`#quest_con .quest_warunek${qbId}`);
    let progressSource = 'dialog';
    if (!questSpan.length) {
      questSpan = $(`#track_quest_${qbId} .quest_warunek${qbId}`);
      progressSource = 'track_quest';
    }
    let currentProgress = 0;
    let target = requires.target;

    // Helper function to parse progress from text like "5 140 /10 000" or "0/10 000"
    // Use simple split on '/' - much more reliable than complex regex
    const parseProgressText = (text) => {
      // Find the last occurrence of pattern "number/number" by splitting on '/'
      const slashIdx = text.lastIndexOf('/');
      if (slashIdx === -1) return null;

      // Extract parts before and after the slash
      const beforeSlash = text.substring(0, slashIdx);
      const afterSlash = text.substring(slashIdx + 1);

      // Extract numbers (remove all non-digit characters except for finding the number)
      // Get the last "word" before slash that contains digits
      const beforeParts = beforeSlash.trim().split(/\s+/);
      let currentStr = '';
      for (let i = beforeParts.length - 1; i >= 0; i--) {
        if (/\d/.test(beforeParts[i])) {
          currentStr = beforeParts[i] + currentStr;
          // Keep going back if previous part is also just digits/spaces
          if (i > 0 && /^[\d\s]+$/.test(beforeParts[i - 1])) {
            currentStr = beforeParts[i - 1] + ' ' + currentStr;
            i--;
          }
        } else {
          break;
        }
      }

      // For after slash, just take all digits
      const afterParts = afterSlash.trim().split(/\s+/);
      let targetStr = '';
      for (const part of afterParts) {
        if (/\d/.test(part)) {
          targetStr += part;
        } else {
          break;
        }
      }

      const current = parseInt(currentStr.replace(/\s/g, '')) || 0;
      const target = parseInt(targetStr.replace(/\s/g, '')) || 0;

      if (target > 0) {
        return { current, target };
      }
      return null;
    };

    if (questSpan.length > 0) {
      // Parse from span TEXT (game updates text, not data-count attribute!)
      const spanText = questSpan.text().trim();
      const parsed = parseProgressText(spanText);

      if (parsed) {
        currentProgress = parsed.current;
        if (parsed.target > 0) target = parsed.target;
      } else {
        // Fallback to data-count if text parsing fails
        currentProgress = parseInt(questSpan.attr('data-count')) || 0;
        target = parseInt(questSpan.attr('data-max')) || requires.target;
      }

      // Sanity: poisoned DOM (from stale tracker cache or other quest stages)
      // sometimes shows progress >> target. Game caps to max — anything above
      // 2x target is clearly bogus. Trust requires.current (just parsed from
      // dialog by parseQuestRequirements) instead.
      if (target > 0 && currentProgress > target * 2) {
        console.warn('[AFO_DAILY] Suspicious progress', currentProgress, '>>', target,
          'from', progressSource, '— ignoring, using requires.current=' + (requires.current || 0));
        currentProgress = requires.current || 0;
      } else {
        console.log('[AFO_DAILY] Parsed progress from', progressSource, ':', currentProgress, '/', target);
      }

      if (currentProgress >= target) {
        console.log('[AFO_DAILY] Combat requirements met:', currentProgress, '/', target);
        this.onCombatComplete(quest);
        return;
      }

      this.updateStatus(`${quest.name}: ${currentProgress}/${target}`);
    } else {
      // No quest_warunek anywhere (neither dialog nor tracker) — use parseQuestRequirements value
      currentProgress = requires.current || 0;
      console.log('[AFO_DAILY] No quest_warunek element found, using requires.current:', currentProgress, '/', target);
      this.updateStatus(`${quest.name}: ${currentProgress}/${target}`);
    }

    // Stuck detection - check if progress is being made
    if (currentProgress > DAILY._lastProgress) {
      // Progress made - reset stuck detection
      DAILY._lastProgress = currentProgress;
      DAILY._lastProgressTime = now;
      DAILY._stuckAttempts = 0;
    } else if (DAILY._lastProgressTime > 0 && now - DAILY._lastProgressTime > 10000) {
      // No progress for 10+ seconds - we might be stuck
      DAILY._stuckAttempts++;
      console.warn('[AFO_DAILY] No progress for 10s, attempt', DAILY._stuckAttempts);

      if (DAILY._stuckAttempts >= 2) {
        console.warn('[AFO_DAILY] Stuck too long, trying random movement');
        this.attemptUnstuckMove();
        DAILY._lastProgressTime = now;
        DAILY._stuckAttempts = 0;
        return;
      }
    }

    // Initialize progress tracking
    if (DAILY._lastProgressTime === 0) {
      DAILY._lastProgress = currentProgress;
      DAILY._lastProgressTime = now;
    }

    // Check prereqs first (like RESP)
    if (this.checkCombatPrereqs()) {
      setTimeout(() => this.combatLoop(), 1700);
      return;
    }

    // Do the fighting (like RESP.fight())
    this.doFight();
  },

  // Called when combat requirements are met
  onCombatComplete(quest) {
    console.log('[AFO_DAILY] Combat complete for:', quest.name);
    DAILY.isInCombat = false;
    DAILY._combatQuest = null;
    DAILY._combatRequires = null;
    DAILY._spawnerIgnore = null;  // Clear spawner filter cache
    DAILY._lastRefresh = 0;

    // Reset _dialogAttempts ONLY if we actually fought. If combat completed
    // without any fight (sanity check skipped, or stale DOM said "met" instantly),
    // it's a false positive — keep the counter rising so processDialog's limbo
    // cap (>=10) eventually skips this broken quest instead of looping forever.
    // (If the quest is effectively done the reopened dialog won't appear and the
    // response-driven startDialog bounded retry skips it on its own.)
    if (DAILY._combatHadFight) {
      DAILY._dialogAttempts = 0;
      DAILY._combatHadFight = false;
    } else {
      console.warn('[AFO_DAILY] Combat completed without any fight — possible false positive, _dialogAttempts kept at', DAILY._dialogAttempts);
    }

    // Reset stuck detection
    DAILY._lastProgress = 0;
    DAILY._lastProgressTime = 0;
    DAILY._stuckAttempts = 0;

    // Check if we need to return to original location (from useCombatLocation)
    if (DAILY._originalLocId && GAME.char_data.loc !== DAILY._originalLocId) {
      const targetLocId = DAILY._originalLocId;
      console.log('[AFO_DAILY] Returning to quest location:', targetLocId);
      this.updateStatus(`${quest.name}: Wracam do questa...`);

      // Use proper teleport handling - set flags so afterTeleport handles navigation
      // after map_quests is loaded (not just a timeout)
      DAILY.isTeleporting = true;
      DAILY._currentQuest = quest;
      DAILY._returnFromCombat = true;  // Flag to indicate we're returning from combat

      // Teleport back to quest location
      GAME.socket.emit('ga', { a: 12, type: 18, loc: targetLocId });

      // Clear original location after sending teleport
      DAILY._originalLocId = null;
      DAILY._originalCoords = null;

      // Fallback: if teleport doesn't complete in 5 seconds, retry
      setTimeout(() => {
        if (DAILY.isTeleporting && GAME.char_data.loc !== targetLocId) {
          console.warn('[AFO_DAILY] Teleport return timeout, retrying...');
          GAME.socket.emit('ga', { a: 12, type: 18, loc: targetLocId });

          // Final fallback after another 4s
          setTimeout(() => {
            if (DAILY.isTeleporting) {
              console.warn('[AFO_DAILY] Final teleport fallback, forcing afterTeleport');
              DAILY.isTeleporting = false;
              this.afterTeleport();
            }
          }, 4000);
        }
      }, 5000);

      // afterTeleport will be called by handleSockets when 'gr' event fires
      // with the new map data, and will navigate to NPC
      return;
    }

    // Clear original location data
    DAILY._originalLocId = null;
    DAILY._originalCoords = null;

    // Use dynamic NPC coords for private/clan planet quests (saved in navigateToQuestNPC)
    // These are more accurate than _npcCoords for quests with dynamic NPC positions
    let npcCoords = DAILY._dynamicNpcCoords || DAILY._npcCoords;

    // IMPORTANT: Check if npcCoords.locationType matches current quest locationType
    // This prevents using stale coords from a previous different quest type
    if (npcCoords && npcCoords.locationType && npcCoords.locationType !== quest.locationType) {
      console.log('[AFO_DAILY] NPC coords locationType mismatch - ignoring stale coords. Coords type:', npcCoords.locationType, 'Quest type:', quest.locationType);
      npcCoords = null; // Ignore stale coords from different quest type
    }

    // Clear both coord sources regardless (to prevent future contamination)
    DAILY._dynamicNpcCoords = null;
    DAILY._npcCoords = null;

    if (npcCoords) {
      console.log('[AFO_DAILY] Using NPC coords for return:', npcCoords, 'quest type:', quest.locationType);

      const currentX = GAME.char_data.x;
      const currentY = GAME.char_data.y;

      // Check if we're not already at NPC position
      if (currentX !== npcCoords.x || currentY !== npcCoords.y) {
        console.log('[AFO_DAILY] Returning to NPC coords:', npcCoords.x, npcCoords.y, 'from', currentX, currentY);
        this.updateStatus(`${quest.name}: Wracam do NPC...`);
        this.navigateToCoords(npcCoords.x, npcCoords.y, () => {
          const questData = this.findQuestByName(quest.name);
          if (questData) {
            setTimeout(() => this.startDialog(quest, questData.qb_id), 500);
          } else {
            this.onQuestComplete(quest);
          }
        });
        return;
      }
    }

    // Re-open dialog to continue
    const questData = this.findQuestByName(quest.name);
    if (questData) {
      setTimeout(() => this.startDialog(quest, questData.qb_id), 500);
    } else {
      this.onQuestComplete(quest);
    }
  },

  // Attempt to move in a random direction when stuck (no combat progress)
  attemptUnstuckMove() {
    // Try to move in a random direction to unstick
    const dirs = [1, 2, 3, 4, 5, 6, 7, 8]; // All 8 directions
    const randomDir = dirs[Math.floor(Math.random() * dirs.length)];

    console.log('[AFO_DAILY] Attempting unstuck move, direction:', randomDir);
    GAME.socket.emit('ga', { a: 4, dir: randomDir, vo: GAME.map_options.vo });

    // Continue combat loop after movement
    setTimeout(() => this.combatLoop(), 1000);
  },

  // Get spawner ignore array based on required mob rank
  // Also sets the checkboxes in #kws_spawn2 to actually apply the filter
  getSpawnerIgnore(requiredRank) {
    // Ranks: 0=normal, 1=champion, 2=elite/elita, 3=legendary, 4=epicki/lord, 5=mistyczny/blessed
    const rankMap = {
      'normal': 0,
      'champion': 1,
      'elite': 2,
      'elita': 2,
      'legendary': 3,
      'legendarny': 3,
      'lord': 4,
      'epicki': 4,
      'epic': 4,
      'blessed': 5,
      'mistyczny': 5
    };

    const targetRank = rankMap[requiredRank?.toLowerCase()] ?? -1;

    // Create ignore array - ignore all ranks except target
    const ignore = [true, true, true, true, true, true];

    if (targetRank >= 0) {
      ignore[targetRank] = false;  // Don't ignore the rank we need
      console.log('[AFO_DAILY] Filtering to rank:', requiredRank, '-> index', targetRank);
    }

    // Safety check: if ALL ranks are being ignored (all true), enable all as fallback
    if (ignore.every(v => v === true)) {
      console.warn('[AFO_DAILY] All spawn ranks ignored - enabling all as fallback');
      for (let i = 0; i < ignore.length; i++) {
        ignore[i] = false;
      }
    }

    // Click checkboxes in #kws_spawn2 to apply filter
    this.setSpawnerCheckboxes(ignore);

    return ignore;
  },

  // Set spawner checkboxes in UI to match ignore array
  setSpawnerCheckboxes(ignoreArray) {
    for (let i = 0; i < 6; i++) {
      const checkbox = $(`#kws_spawner_ignore_${i}`);
      if (checkbox.length > 0) {
        const shouldBeChecked = ignoreArray[i];
        const isChecked = checkbox.prop('checked');

        if (shouldBeChecked !== isChecked) {
          checkbox.prop('checked', shouldBeChecked);
          checkbox.trigger('change');
          console.log('[AFO_DAILY] Set spawner ignore', i, '=', shouldBeChecked);
        }
      }
    }
  },

  doFight() {
    if (DAILY.stop || DAILY.paused) return;

    const requires = DAILY._combatRequires;
    const mobCount = this.getMobCount();

    // Use cached spawner filter (set once at combat start) to avoid spam
    const spawnerIgnore = DAILY._spawnerIgnore || this.getSpawnerIgnore(requires?.rank);

    if (mobCount > 0) {
      // Fight mobs - use multifight if available (like RESP.fight())
      const fm = GAME.field_mobs;
      const fmf = GAME.field_mf;
      const fmi = GAME.field_mob_id;

      if (fmi && fm && fm[fmi - 1] &&
        ((mobCount > 0 && fmf[fmi - 1] < 0) && fm[fmi - 1].ranks[0] ||
          (mobCount > 0 && fmf[fmi - 1] < 1 && fm[fmi - 1].ranks[1]) ||
          (mobCount > 0 && fmf[fmi - 1] < 2 && fm[fmi - 1].ranks[2]) ||
          (mobCount > 0 && fmf[fmi - 1] < 3 && fm[fmi - 1].ranks[3]) ||
          (mobCount > 0 && fmf[fmi - 1] < 4 && fm[fmi - 1].ranks[4]) ||
          (mobCount > 0 && fmf[fmi - 1] < 5 && fm[fmi - 1].ranks[5]))) {
        // Normal fight
        GAME.socket.emit('ga', { a: 7, order: 2, quick: 1, fo: GAME.map_options.ma });
        DAILY._combatHadFight = true;
      } else if (this.getMobCount2() > 0) {
        // Multifight
        GAME.socket.emit('ga', { a: 13, mob_num: fmi, fo: GAME.map_options.ma });
        DAILY._combatHadFight = true;
      } else {
        // Spawn mobs with rank filter
        GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: spawnerIgnore });
      }
    } else {
      // Spawn mobs with rank filter
      GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: spawnerIgnore });
    }

    // Continue combat loop
    setTimeout(() => this.combatLoop(), DAILY.wait);
  },

  getQuestQbId(quest) {
    const questData = this.findQuestByName(quest.name);
    return questData ? questData.qb_id : 0;
  },

  // Count mobs on field (like RESP.MF())
  getMobCount() {
    let r = 0;
    if (GAME.field_mobs) {
      for (let i = 0; i < GAME.map_options.ma.length; i++) {
        if (GAME.map_options.ma[i] === 1) {
          r += parseInt(GAME.field_mobs[0].ranks[i]) || 0;
          if (GAME.field_mobs[1]) r += parseInt(GAME.field_mobs[1].ranks[i]) || 0;
          if (GAME.field_mobs[2]) r += parseInt(GAME.field_mobs[2].ranks[i]) || 0;
          if (GAME.field_mobs[3]) r += parseInt(GAME.field_mobs[3].ranks[i]) || 0;
        }
      }
    }
    return r;
  },

  // Count mobs for multifight (like RESP.MF2())
  getMobCount2() {
    let r = 0;
    if (GAME.field_mobs) {
      for (let i = 0; i < GAME.map_options.ma.length; i++) {
        if (GAME.map_options.ma[i] === 1) {
          r += parseInt(GAME.field_mobs[0].ranks[i]) || 0;
        }
      }
    }
    return r;
  },

  handlePlayerKill(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    DAILY.isInCombat = true;
    DAILY._pvpRequires = requires;  // Save for onPvpComplete to access originalQbId

    // For empire quests, need to go to target empire
    // For isPvpWins (simple PvP), pick any enemy empire
    let targetEmpire = requires.targetEmpire;

    if (!targetEmpire && requires.isPvpWins) {
      // Pick any enemy empire (not our own)
      const enemies = [1, 2, 3, 4].filter(e => e !== GAME.char_data.empire);
      targetEmpire = enemies[Math.floor(Math.random() * enemies.length)];
      requires.targetEmpire = targetEmpire;
    }

    if (targetEmpire) {
      this.updateStatus(`Idę na Imperium ${targetEmpire}`);
      // First do return to leave current location
      GAME.socket.emit('ga', { a: 16 });

      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        // Enter enemy empire
        GAME.socket.emit('ga', { a: 50, type: 5, e: targetEmpire });
        DAILY.targetEmpire = targetEmpire;
        setTimeout(() => this.doPvpCombat(quest, requires), 1500);
      }, 1000);
      return;
    }

    this.doPvpCombat(quest, requires);
  },

  doPvpCombat(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    // Wait if game is loading
    if (GAME.is_loading || $("#loader").is(":visible")) {
      setTimeout(() => this.doPvpCombat(quest, requires), 100);
      return;
    }

    // Use the ORIGINAL qbId saved before we left our empire!
    // After entering enemy empire, findQuestByName returns quests from THAT location
    const qbId = requires.originalQbId;

    if (!qbId) {
      // No original qbId saved = bug, try to find it
      console.warn('[AFO_DAILY] No originalQbId saved, trying findQuestByName fallback');
      const questData = this.findQuestByName(quest.name);
      if (!questData?.qb_id) {
        console.log('[AFO_DAILY] Quest not found - marking complete');
        this.stopPvpAndComplete(quest);
        return;
      }
    }

    const trackQuest = $(`#track_quest_${qbId}`);
    const greenSpan = trackQuest.find('.green');

    console.log('[AFO_DAILY] PVP check - qbId:', qbId, 'track:', trackQuest.length, 'green:', greenSpan.length);

    if (trackQuest.length > 0 && greenSpan.length > 0) {
      console.log('[AFO_DAILY] PvP track quest shows green - complete');
      this.stopPvpAndComplete(quest);
      return;
    }

    // Check quest_warunek span inside track_quest element
    // HTML format: <span class="quest_warunek4449594" data-count="9" data-max="20">9/20</span>
    const questSpan = $(`.quest_warunek${qbId}`);
    if (questSpan.length > 0) {
      const current = parseInt(questSpan.attr('data-count')) || 0;
      const target = parseInt(questSpan.attr('data-max')) || requires.target;

      console.log('[AFO_DAILY] Empire quest progress from span:', current, '/', target);
      this.updateStatus(`${quest.name}: ${current}/${target}`);

      if (current >= target) {
        console.log('[AFO_DAILY] PvP requirements met:', current, '/', target);
        this.stopPvpAndComplete(quest);
        return;
      }
    } else {
      // Fallback: try to parse from track_quest HTML text for empire kill quests
      // Format: "Pokonać członków ... Imperium ... <span>9/20</span>"
      if (requires.isEmpireQuest && trackQuest.length > 0) {
        const trackText = trackQuest.text();
        const progressMatch = trackText.match(/(\d+)\/(\d+)/);
        if (progressMatch) {
          const current = parseInt(progressMatch[1]);
          const target = parseInt(progressMatch[2]);

          console.log('[AFO_DAILY] Empire quest progress from text:', current, '/', target);
          this.updateStatus(`${quest.name}: ${current}/${target}`);

          if (current >= target) {
            console.log('[AFO_DAILY] Empire PvP requirements met:', current, '/', target);
            this.stopPvpAndComplete(quest);
            return;
          }
        }
      }
    }

    // Log monitoring
    console.log('[AFO_DAILY] PVP monitoring, PVP.stop =', PVP?.stop);

    // Start AFO_PVP if not already running
    if (typeof AFO_PVP !== 'undefined' && PVP.stop === false) {
      // Already running, just keep monitoring
      setTimeout(() => this.doPvpCombat(quest, requires), 500);
    } else if (typeof AFO_PVP !== 'undefined') {
      console.log('[AFO_DAILY] Starting AFO_PVP (without codes)');
      PVP.stop = false;
      PVP.code = false;  // Disable codes
      AFO_PVP.start();
      // Monitor for completion
      setTimeout(() => this.doPvpCombat(quest, requires), 500);
    } else {
      console.warn('[AFO_DAILY] AFO_PVP not available');
      this.onPvpComplete(quest);
    }
  },

  stopPvpAndComplete(quest) {
    // Stop AFO_PVP
    if (typeof PVP !== 'undefined') {
      PVP.stop = true;
      console.log('[AFO_DAILY] Stopped AFO_PVP');
    }
    this.onPvpComplete(quest);
  },

  pvpMoveToNextTile(quest, requires) {
    if (DAILY.stop || DAILY.paused) return;

    // Simple movement pattern on empire HQ - try all directions
    if (!DAILY._pvpMoveDir) DAILY._pvpMoveDir = 0;

    // Limit retries
    if (DAILY._pvpMoveDir > 20) {
      console.log('[AFO_DAILY] Too many move attempts, waiting...');
      DAILY._pvpMoveDir = 0;
      setTimeout(() => this.doPvpCombat(quest, requires), 2000);
      return;
    }

    const dirs = [
      { x: 0, y: 1 },   // down
      { x: 1, y: 0 },   // right
      { x: 0, y: -1 },  // up
      { x: -1, y: 0 }   // left
    ];

    const dir = dirs[DAILY._pvpMoveDir % dirs.length];
    const newX = GAME.char_data.x + dir.x;
    const newY = GAME.char_data.y + dir.y;

    // Check if tile is walkable
    const mapTile = GAME.map[newY]?.[newX];
    console.log('[AFO_DAILY] Trying move to', newX, newY, 'mapTile:', mapTile);

    if (mapTile !== undefined && mapTile >= 0) {
      console.log('[AFO_DAILY] Moving to tile', newX, newY);
      DAILY._pvpMoveDir++;
      GAME.socket.emit('ga', { a: 4, x: newX, y: newY });
      // Wait longer for movement to complete
      setTimeout(() => this.doPvpCombat(quest, requires), 800);
    } else {
      // Try next direction
      console.log('[AFO_DAILY] Tile not walkable, trying next direction');
      DAILY._pvpMoveDir++;
      this.pvpMoveToNextTile(quest, requires);
    }
  },

  onPvpComplete(quest) {
    DAILY.isInCombat = false;
    DAILY._pvpMoveDir = 0;  // Reset movement direction

    // Get the saved originalQbId from requires
    const requires = DAILY._pvpRequires;
    const originalQbId = requires?.originalQbId;
    console.log('[AFO_DAILY] onPvpComplete, originalQbId:', originalQbId, 'locationType:', quest.locationType);

    // Return from enemy empire if needed
    if (DAILY.targetEmpire && DAILY.targetEmpire !== DAILY.ownEmpire) {
      console.log('[AFO_DAILY] Returning from enemy empire');
      this.updateStatus('Wychodzę z wrogiego imperium...');
      // Use a:16 to properly exit location
      GAME.socket.emit('ga', { a: 16 });
      DAILY.targetEmpire = 0;

      // Wait 1s for exit to complete, then return to appropriate location
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;

        // Check quest type to determine where to return
        if (quest.locationType === 'empire_hq') {
          // Empire quests - return to own empire HQ (this is correct!)
          this.updateStatus('Wracam do własnego imperium...');
          DAILY.isTeleporting = true;
          DAILY._currentQuest = quest;
          GAME.socket.emit('ga', { a: 50, type: 5, e: DAILY.ownEmpire });
          // Continue in handleSockets -> afterTeleport -> navigateToQuestNPC
        } else {
          // Normal quests (like "Zadanie PvP") - wait for loc sync then check
          // Additional 1s delay to ensure GAME.char_data.loc has synced
          setTimeout(() => {
            if (DAILY.stop || DAILY.paused) return;

            const locId = quest.location?.locId;
            // Coerce both sides to numbers — GAME.char_data.loc can return a string
            // after empire exit (a:16) while quest.location.locId is always a number,
            // which made strict !== always true and triggered a wasteful teleport
            // landing the character on the entry tile instead of the quest NPC tile.
            const charLocNum = Number(GAME.char_data.loc);
            const locIdNum = Number(locId);
            console.log('[AFO_DAILY] After exit - current loc:', GAME.char_data.loc, '(' + typeof GAME.char_data.loc + ') quest locId:', locId, '(' + typeof locId + ')');

            if (locId && charLocNum !== locIdNum) {
              // Need to teleport
              this.updateStatus('Teleport do lokacji questa...');
              DAILY.isTeleporting = true;
              DAILY._currentQuest = quest;
              GAME.socket.emit('ga', { a: 12, type: 18, loc: locId });
              // Continue in handleSockets -> afterTeleport -> navigateToQuestNPC
            } else {
              // Already on location or no locId - just navigate to NPC
              console.log('[AFO_DAILY] Already on quest location, navigating to NPC directly');
              this.navigateToQuestNPC(quest);
            }
          }, 1000);  // Additional 1s delay for loc sync
        }
      }, 1000);
      return;
    }

    setTimeout(() => this.continueDialog(quest), 300);
  },

  // ============================================
  // QUEST COMPLETION
  // ============================================

  // Verify quest is actually complete (not visible in field_opts_con anymore).
  // Response-driven: waits for the dialog to actually render / the quest to
  // actually disappear from map_quests, instead of blind fixed delays. All
  // decision logic, caps and flags (_verifyAttempts/_verifyMapAttempts/
  // _verifyReopen, new-requirements, finish-click) are preserved 1:1.
  // async + fire-and-forget: every caller invokes it without awaiting.
  async verifyAndCompleteQuest(quest) {
    if (DAILY.stop || DAILY.paused) return;

    // Get quest qb_id
    const questData = this.findQuestByName(quest.name);
    const qbId = questData?.qb_id || DAILY._pvpRequires?.originalQbId;

    // Check if quest is still visible in field_opts_con (means not complete!)
    const questInField = $(`#field_q_${qbId}`);

    if (questInField.length > 0 && questInField.is(':visible')) {
      console.log('[AFO_DAILY] Quest still visible in field_opts_con, needs final click');

      // Track verification attempts. Budget is generous (8) because a genuine
      // multi-stage quest (intro -> give PSK -> give item -> ...) needs one
      // finish-click per stage and each click goes through this loop.
      DAILY._verifyAttempts = (DAILY._verifyAttempts || 0) + 1;
      if (DAILY._verifyAttempts > 8) {
        // Still showing in field_opts_con after 8+ finish clicks. The OLD code
        // unconditionally marked it complete here — which FALSELY completed a
        // multi-stage quest stuck on a stage the bot can't satisfy (e.g. "Oddaj
        // przedmiot" for a rare item the player lacks): the silent catastrophe.
        // Decide by the authoritative map data instead:
        //   - gone from map_quests  => genuinely done, UI just lingered -> COMPLETE
        //   - still in map_quests    => stuck on an unsatisfiable stage  -> SKIP (failed)
        // A false skip is visible (orange) and recoverable; a false complete is not.
        DAILY._verifyAttempts = 0;
        const stillOnMap = qbId ? this.findQuestByQbId(qbId) : this.findQuestByName(quest.name);
        if (stillOnMap) {
          console.warn('[AFO_DAILY] Verify exhausted, quest STILL in map_quests - stuck, skipping:', quest.name);
          this.skipQuestWithMark(quest, 'Nie mogę ukończyć (utknięto na etapie)');
        } else {
          console.warn('[AFO_DAILY] Verify exhausted but quest gone from map_quests - completing:', quest.name);
          this.onQuestComplete(quest);
        }
        return;
      }

      // Try to open dialog and check for requirements
      if (qbId) {
        GAME.socket.emit('ga', { a: 22, type: 1, id: qbId });
        // Wait for the dialog to be visible AND give the server a beat to refresh
        // its CONTENT. The dialog is usually ALREADY open here (we re-open it each
        // verify cycle of a multi-stage quest), so waitUntil(visible) returns
        // instantly — parsing/clicking right away would hit the PREVIOUS stage's
        // stale content/button before the a:22 response updates it, so the finish
        // click lands on nothing and the stage never advances (this regressed
        // multi-stage quests like "Scalacze Hiper" in batch/lag — solo was fast
        // enough to dodge it). The fixed settle restores the old 500ms beat.
        await this.waitUntil(() => $('#quest_con').is(':visible'), { timeout: 2500, interval: 100 });
        if (DAILY.stop || DAILY.paused) return;
        await this.sleep(600);
        if (DAILY.stop || DAILY.paused) return;

        // First check if there are new requirements in the dialog
        const newRequires = this.parseQuestRequirements();
        if (newRequires && newRequires.type !== 'ACTION' && newRequires.current < newRequires.target) {
          console.log('[AFO_DAILY] Found new requirements during verification:', newRequires.type);
          DAILY._verifyAttempts = 0;
          $('#quest_con').hide();
          this.handleQuestRequirement(quest, newRequires);
          return;
        }

        // No new requirements - click finish if available
        const finishBtn = $('button[data-option=finish_quest]').first();
        if (finishBtn.length > 0) {
          const btnQbId = finishBtn.attr('data-qb_id');
          const button = parseInt(finishBtn.attr('data-button')) || 1;
          console.log('[AFO_DAILY] Clicking final finish button');
          GAME.socket.emit('ga', { a: 22, type: 2, button: button, id: btnQbId });
        }
        // Re-verify after a short settle for the finish to propagate.
        await this.sleep(800);
        if (DAILY.stop || DAILY.paused) return;
        this.verifyAndCompleteQuest(quest);
        return;
      }
    }

    // Quest verified not in field_opts_con... but is it REALLY gone from map data?
    // Use qb_id for exact match to avoid matching similar-named quests
    // (e.g., "Zadanie" vs "Zadanie PvM" in Pałac Wszechmogącego)
    const qbIdToCheck = qbId || DAILY._originalQbId;
    const stillOnMap = () => qbIdToCheck
      ? this.findQuestByQbId(qbIdToCheck)
      : this.findQuestByName(quest.name);
    const currentQuestData = stillOnMap();

    if (currentQuestData) {
      console.warn('[AFO_DAILY] Quest still exists in GAME.map_quests - NOT complete:', quest.name, 'qb_id:', qbIdToCheck);

      // Track verification attempts for map existence to avoid infinite loops
      DAILY._verifyMapAttempts = (DAILY._verifyMapAttempts || 0) + 1;

      if (DAILY._verifyMapAttempts > 5) {
        console.warn('[AFO_DAILY] Too many map verify attempts (5), assuming stuck/ghost and marking complete');
        DAILY._verifyMapAttempts = 0;
        this.onQuestComplete(quest);
        return;
      }

      // On the FIRST map-verify attempt, reopen the dialog ONCE to recover a
      // genuine multi-stage quest whose next stage only appears on reopen. If
      // the dialog fails to open (already-finished quest, server lag), the
      // attempt-cap in startDialog routes back here via _verifyReopen instead of
      // silently dropping the quest uncounted (the "9/10" bug). Later attempts
      // just re-poll map_quests (it's lag, not a pending stage).
      if (DAILY._verifyMapAttempts === 1 && currentQuestData.qb_id) {
        console.log('[AFO_DAILY] Reopening dialog once to check for a pending stage:', quest.name);
        DAILY._dialogAttempts = 0;
        DAILY._verifyReopen = true;
        this.startDialog(quest, currentQuestData.qb_id);
        return;
      }
      // Response-driven re-poll: wait for the quest to actually drop out of
      // map_quests (server catching up after finish) instead of a blind 800ms.
      // Resolves as soon as it clears; otherwise the >5 cap above bounds it.
      console.log('[AFO_DAILY] Quest gone from UI, still in map_quests - re-polling for lag, attempt:', DAILY._verifyMapAttempts);
      await this.waitUntil(() => !stillOnMap(), { timeout: 900, interval: 150 });
      if (DAILY.stop || DAILY.paused) return;
      this.verifyAndCompleteQuest(quest);
      return;
    }

    // Quest is not in field_opts_con AND not in map_quests = truly complete!
    DAILY._verifyAttempts = 0;
    DAILY._verifyMapAttempts = 0;
    console.log('[AFO_DAILY] Quest verified complete (UI + Map Data):', quest.name);
    this.onQuestComplete(quest);
  },

  onQuestComplete(quest) {
    console.log('[AFO_DAILY] Quest complete:', quest.name);
    this.markQuestComplete(quest);

    DAILY.isInCombat = false;
    DAILY._processingWaitingQuest = false;  // Clear flag - waiting quest processing done

    // Check if in portal group
    if (DAILY.inPortal && DAILY.portalGroup.length > 0) {
      DAILY.portalGroupIdx++;
      setTimeout(() => this.processNextQuest(), 500);
      return;
    }

    // Check if quest has portal.exit but no portal.entry (special portal like Vestria)
    // Need to exit via portal before continuing
    const portal = quest.location?.portal;
    if (DAILY.inPortal && portal && portal.exit && !portal.entry) {
      console.log('[AFO_DAILY] Exiting special portal location via exit coords');
      this.exitPortal();
      return;
    }

    // Check if we need to exit special location first
    this.exitSpecialLocationIfNeeded(() => {
      this.advanceQuestQueue();
    });
  },

  // Check if on special location and exit with a:16
  exitSpecialLocationIfNeeded(callback) {
    // Use CURRENT quest (the one we just completed), not previous index
    const currentQuest = DAILY._currentQuest || DAILY.questQueue[DAILY.currentQuestIdx];

    // Check what type of location we're on (locationType is at quest level, not location.type)
    const locType = currentQuest?.locationType;
    const isSpecialLoc = locType === 'private_planet' || locType === 'clan_planet' || locType === 'empire_hq';

    // Check if NEXT quest is on the same special location type
    const nextQuest = DAILY.questQueue[DAILY.currentQuestIdx + 1];
    const nextLocType = nextQuest?.locationType;
    const nextIsSameType = nextLocType === locType;

    console.log('[AFO_DAILY] Checking exit for locationType:', locType, 'isSpecial:', isSpecialLoc, 'nextLocType:', nextLocType);

    // Only exit if we're on special location AND next quest is NOT on the same type
    if (isSpecialLoc && !nextIsSameType) {
      console.log('[AFO_DAILY] Exiting special location:', locType);
      this.updateStatus('Wychodzę z lokacji...');
      GAME.socket.emit('ga', { a: 16 });

      // Wait for exit to complete (with cooldown buffer)
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;
        callback();
      }, 1500);  // Increased from 1000 to avoid cooldown issues
    } else {
      if (isSpecialLoc && nextIsSameType) {
        console.log('[AFO_DAILY] Staying on special location - next quest is same type');
      }
      callback();
    }
  },

  // Skip quest and mark it visually (orange color) on the list
  skipQuestWithMark(quest, reason) {
    console.warn('[AFO_DAILY] Skipping quest:', quest.name, '-', reason);
    GAME.komunikat(`[DZIENNE] Pominięto: ${quest.name} - ${reason}`);

    // Mark on UI and save to localStorage
    this.markQuestSkipped(quest);

    // Clear states
    DAILY.isInCombat = false;
    DAILY._dialogAttempts = 0;

    // Check if in portal group
    if (DAILY.inPortal && DAILY.portalGroup.length > 0) {
      DAILY.portalGroupIdx++;
      setTimeout(() => this.processNextQuest(), 500);
      return;
    }

    // Exit special location if needed
    this.exitSpecialLocationIfNeeded(() => {
      this.advanceQuestQueue();
    });
  },

  advanceQuestQueue() {
    // BUG FIX: Check if we're inside a portal and need to exit BEFORE clearing inPortal flag
    // This handles case where "Tajemniczy Portal" teleports to Vestria but user skips "Boski Ulepszacz"
    const completedQuest = DAILY._currentQuest || DAILY.questQueue[DAILY.currentQuestIdx];
    const completedPortal = completedQuest?.location?.portal;

    if (DAILY.inPortal && completedPortal?.innerLocId && GAME.char_data.loc === completedPortal.innerLocId) {
      console.log('[AFO_DAILY] Still inside portal at', completedPortal.innerLocId, '- exiting before advancing queue');
      this.updateStatus('Wychodzę z portalu...');

      // Small delay to ensure any previous navigation state is fully cleared
      // This prevents conflicts when advanceQuestQueue is called from a navigation callback
      setTimeout(() => {
        if (DAILY.stop || DAILY.paused) return;

        // Reset navigation state explicitly before starting portal exit navigation
        DAILY.isNavigating = false;
        DAILY._navCallback = null;

        this.navigateToCoords(completedPortal.exit.x, completedPortal.exit.y, async () => {
          console.log('[AFO_DAILY] At portal exit, using portal to leave');
          // Wait for the actual loc change instead of a blind 1500ms.
          const left = await this.usePortalExit(completedPortal.innerLocId);
          if (DAILY.stop || DAILY.paused) return;
          DAILY.inPortal = false;
          if (!left) console.warn('[AFO_DAILY] Portal exit unconfirmed (loc:', GAME.char_data.loc, ') - advancing anyway');
          else console.log('[AFO_DAILY] Portal exit complete, now advancing queue (loc:', GAME.char_data.loc, ')');
          // Now actually advance the queue (recursive call with inPortal=false)
          this.advanceQuestQueue();
        });
      }, 300);
      return;
    }

    DAILY.currentQuestIdx++;
    DAILY.currentStageIdx = 0;
    DAILY.inPortal = false;
    DAILY.portalGroup = [];
    DAILY.portalGroupIdx = 0;
    DAILY._currentQuest = null;
    DAILY._questNpcCoords = null;  // Clear quest-persistent NPC coords

    // Reset per-quest attempt counters. Without this, a counter raised by
    // the previous quest (e.g. no-fight combat keeping _dialogAttempts) leaks
    // into the next quest and triggers a false "Nie udało się otworzyć dialogu"
    // skip on the first startDialog call.
    DAILY._dialogAttempts = 0;
    DAILY._verifyAttempts = 0;
    DAILY._verifyMapAttempts = 0;
    DAILY._studniaAttempts = 0;
    DAILY._verifyReopen = false;
    // Clear the saved qb_id so a stale value from the previous quest can't be
    // used as a fallback for the next one (findQuestByQbId would match the wrong
    // quest). The next quest's startDialog sets it fresh before any use.
    DAILY._originalQbId = null;

    // Check if there are quests at current location that should be done first.
    // Only reorder when the next quest is at a DIFFERENT location — otherwise the
    // "skip idx===0" logic would repeatedly leapfrog later same-location quests
    // ahead of the next-in-line one, stranding it at the back of the queue.
    // (handles cases like Tajemniczy Portal teleporting to Vestria where Boski Ulepszacz is)
    const currentLocId = GAME.char_data.loc;
    const remainingQuests = DAILY.questQueue.slice(DAILY.currentQuestIdx);
    const nextQuest = remainingQuests[0];

    if (nextQuest && nextQuest.location?.locId !== currentLocId) {
      // Find quest at current location that's later in queue
      const questAtCurrentLoc = remainingQuests.find((q, idx) => {
        if (idx === 0) return false;  // Skip first quest (it's already next)
        return q.location?.locId === currentLocId &&
          !DAILY.completedQuests.includes(q.uid) &&
          !DAILY.skippedQuests.includes(q.uid);
      });

      if (questAtCurrentLoc) {
        console.log('[AFO_DAILY] Found quest at current location, prioritizing:', questAtCurrentLoc.name);

        // Move this quest to current position
        const questIdx = DAILY.questQueue.indexOf(questAtCurrentLoc);
        if (questIdx > DAILY.currentQuestIdx) {
          // Swap: move found quest to current position
          DAILY.questQueue.splice(questIdx, 1);  // Remove from original position
          DAILY.questQueue.splice(DAILY.currentQuestIdx, 0, questAtCurrentLoc);  // Insert at current
          console.log('[AFO_DAILY] Reordered queue, next quest:', DAILY.questQueue[DAILY.currentQuestIdx]?.name);
        }
      }
    }

    setTimeout(() => this.processNextQuest(), 500);
  },

  skipCurrentQuest(reason) {
    const quest = DAILY.questQueue[DAILY.currentQuestIdx];
    if (quest) {
      console.warn('[AFO_DAILY] Skipping quest:', quest.name, '-', reason);
      GAME.komunikat(`[DZIENNE] Pomijam: ${quest.name} - ${reason}`);
      // Record the skip so the quest is VISIBLE (orange/failed) and shows up in
      // the run report, instead of silently vanishing from both completed AND
      // failed. Safe now that the lag/finished case is routed away from here via
      // the verify re-poll (_verifyReopen) — only genuine "can't open dialog"
      // (NPC unreachable, quest truly gone) reaches this path.
      this.markQuestSkipped(quest);
    }
    DAILY._dialogAttempts = 0;
    this.advanceQuestQueue();
  },

  // ============================================
  // SOCKET HANDLER
  // ============================================

  handleSockets(res) {
    if (DAILY.stop) return;

    // Normalize char_data.loc to number once per socket event.
    // The server returns it as a string after certain responses (notably a:16
    // empire exit), which makes strict comparisons like `char_data.loc === locId`
    // false-positive and triggers wasteful teleports back to the same location.
    if (typeof GAME.char_data.loc === 'string') {
      GAME.char_data.loc = Number(GAME.char_data.loc);
    }

    // Movement completed
    if (res.a === 4 && res.char_id === GAME.char_id && DAILY.isNavigating) {
      this.nextStep();
    }

    // Normal teleport completed (a:12 with show_map)
    if (res.a === 12 && 'show_map' in res) {
      // Check for Anielska return teleport first (uses separate flag from accept teleport)
      if (DAILY._anielskaReturnTeleporting) {
        console.log('[AFO_DAILY] Anielska return teleport complete');
        this.anielskaAfterReturnTeleport();
        return;
      }

      if (DAILY.isTeleporting) {
        DAILY.isTeleporting = false;
        console.log('[AFO_DAILY] Normal teleport complete');

        // Check if entered portal
        if (DAILY.currentPortalLocId && GAME.char_data.loc === DAILY.currentPortalLocId) {
          DAILY.inPortal = true;
          DAILY.currentPortalLocId = 0;
        }

        this.afterTeleport();
      }
    }

    // Private planet teleport (a:15)
    if (res.a === 15 && DAILY.isTeleporting) {
      DAILY.isTeleporting = false;
      console.log('[AFO_DAILY] Private planet teleport complete');
      this.afterTeleport();
    }

    // Clan planet teleport (a:39)
    if (res.a === 39 && DAILY.isTeleporting) {
      DAILY.isTeleporting = false;
      console.log('[AFO_DAILY] Clan planet teleport complete');
      this.afterTeleport();
    }

    // Empire enter/exit (a:50)
    if (res.a === 50 && DAILY.isTeleporting) {
      DAILY.isTeleporting = false;
      console.log('[AFO_DAILY] Empire action complete');
      this.afterTeleport();
    }
  },

  // Called after any teleport - waits for map data then continues
  afterTeleport() {
    // Skip if Anielska batch handler is managing its own teleport flow,
    // EXCEPT when we're returning from combat — combat return is our own teleport
    // (initiated in onCombatComplete) and we own this afterTeleport call. Without
    // this exception, combat returns during an active Anielska batch would hang
    // (teleport fires but afterTeleport is silently skipped, no NPC navigation).
    if ((DAILY._anielskaTeleporting || DAILY._anielskaBatchActive) && !DAILY._returnFromCombat) {
      console.log('[AFO_DAILY] afterTeleport skipped - Anielska batch active');
      return;
    }

    // Wait a bit for map data to load, then continue to quest NPC
    setTimeout(() => {
      if (DAILY.stop || DAILY.paused) return;

      // Check for callback from goToQuestLocation (used by waiting quests)
      // This ensures waiting quests properly continue to NPC after teleport
      if (DAILY._afterTeleportCallback) {
        const callback = DAILY._afterTeleportCallback;
        DAILY._afterTeleportCallback = null;
        console.log('[AFO_DAILY] Executing _afterTeleportCallback for waiting quest');
        callback();
        return;
      }

      const quest = DAILY._currentQuest || DAILY.questQueue[DAILY.currentQuestIdx];
      if (!quest) {
        this.processNextQuest();
        return;
      }

      // Verify teleport success for normal locations with locId
      // Also accept innerLocId if quest has portal (we might be inside portal)
      const expectedLocId = quest.location?.locId;
      const innerLocId = quest.location?.portal?.innerLocId;
      const currentLoc = GAME.char_data.loc;

      // Valid location: either at expectedLocId OR at innerLocId (inside portal)
      const isAtExpectedLoc = expectedLocId && currentLoc === expectedLocId;
      const isAtInnerLoc = innerLocId && currentLoc === innerLocId;
      const isValidLocation = isAtExpectedLoc || isAtInnerLoc || DAILY.inPortal;

      if (expectedLocId && !isValidLocation) {
        // GAME.char_data.loc sometimes lags 1–2s behind the teleport's show_map
        // response. Poll briefly before treating this as a real failure — a retry
        // teleport wouldn't change anything if the issue is just sync latency, and
        // a needless retry costs another ~3-4s round trip.
        const pollSync = (remaining) => {
          if (DAILY.stop || DAILY.paused) return;
          const loc = GAME.char_data.loc;
          const synced = (expectedLocId && loc === expectedLocId) ||
                         (innerLocId && loc === innerLocId);
          if (synced) {
            DAILY._teleportRetries = 0;
            this.waitForMapQuests(quest, 0);
            return;
          }
          if (remaining > 0) {
            setTimeout(() => pollSync(remaining - 1), 400);
            return;
          }
          // Truly failed - retry teleport
          DAILY._teleportRetries = (DAILY._teleportRetries || 0) + 1;
          console.warn('[AFO_DAILY] Teleport verification failed! Expected:', expectedLocId, 'or innerLocId:', innerLocId, 'Current:', loc, 'Retry:', DAILY._teleportRetries);

          if (DAILY._teleportRetries >= 3) {
            console.error('[AFO_DAILY] Teleport failed after 3 retries - skipping quest');
            DAILY._teleportRetries = 0;
            this.skipQuestWithMark(quest, 'Teleport nie powiódł się');
            return;
          }

          console.log('[AFO_DAILY] Retrying teleport to:', expectedLocId);
          DAILY.isTeleporting = true;
          GAME.socket.emit('ga', { a: 12, type: 18, loc: expectedLocId });
        };
        pollSync(3);  // up to 3 polls × 400ms = ~1.2s grace for sync
        return;
      }
      DAILY._teleportRetries = 0;  // Reset on success

      // If returning from combat location, use saved NPC coords directly
      if (DAILY._returnFromCombat && DAILY._npcCoords) {
        console.log('[AFO_DAILY] Returning from combat, navigating to saved NPC coords:', DAILY._npcCoords);
        DAILY._returnFromCombat = false;
        const npcCoords = DAILY._npcCoords;
        DAILY._npcCoords = null;
        this.navigateToCoords(npcCoords.x, npcCoords.y, () => {
          const questData = this.findQuestByName(quest.name);
          if (questData) {
            this.startDialog(quest, questData.qb_id);
          } else {
            // Quest not found - might be complete
            this.onQuestComplete(quest);
          }
        });
        return;
      }
      DAILY._returnFromCombat = false;  // Clear flag if set but no coords

      // Wait for GAME.map_quests to be populated
      this.waitForMapQuests(quest, 0);
    }, 1000);
  },

  waitForMapQuests(quest, attempts) {
    if (DAILY.stop || DAILY.paused) return;

    // Check if map_quests is loaded (exists and is an object)
    // Empty {} means loaded but no quests = quest already completed
    // undefined/null/false means not yet loaded from server
    const mapQuestsLoaded = GAME.map_quests !== undefined &&
      GAME.map_quests !== null &&
      typeof GAME.map_quests === 'object';

    console.log('[AFO_DAILY] waitForMapQuests - loaded:', mapQuestsLoaded, 'map_quests:', GAME.map_quests);

    if (mapQuestsLoaded) {
      // Check if quest exists on map (not false/completed)
      const questData = this.findQuestByName(quest.name);
      if (questData) {
        console.log('[AFO_DAILY] map_quests loaded, navigating to NPC');
        this.navigateToQuestNPC(quest);
        return;
      }

      // Quest not found on this map - but might be in a portal!
      if (quest.location?.portal && !DAILY.inPortal) {
        console.log('[AFO_DAILY] Quest not on map but has portal - going to portal entry');
        this.goToPortalEntry(quest);
        return;
      }

      // Quest not found and no portal
      // Verify we're on correct location before marking as completed
      const expectedLocId = quest.location?.locId;
      const innerLocId = quest.location?.portal?.innerLocId;
      const currentLoc = GAME.char_data.loc;

      // For special location types (clan_planet, empire_hq, private_planet) without locId,
      // we can't verify by locId - instead try to navigate to NPC coords from JSON
      const isSpecialLocationType = ['clan_planet', 'empire_hq', 'private_planet'].includes(quest.locationType);

      if (isSpecialLocationType && !expectedLocId) {
        // Special location without locId - quest might still be active but not in map_quests
        // Try to navigate to JSON coords and start dialog
        const coords = quest.location?.coords;
        if (coords) {
          console.log('[AFO_DAILY] Special location quest not in map_quests, navigating to JSON coords:', coords);
          this.navigateToCoords(coords.x, coords.y, () => {
            const questData = this.findQuestByName(quest.name);
            if (questData) {
              this.startDialog(quest, questData.qb_id);
            } else {
              // Still not found after navigating - truly doesn't exist
              console.log('[AFO_DAILY] Quest still not found after navigating - marking complete:', quest.name);
              this.markQuestComplete(quest);
              this.advanceQuestQueue();
            }
          });
          return;
        }
      }

      // Valid if at expectedLocId OR innerLocId OR inPortal flag is set
      const isAtExpectedLoc = expectedLocId && currentLoc === expectedLocId;
      const isAtInnerLoc = innerLocId && currentLoc === innerLocId;
      const isValidLocation = isAtExpectedLoc || isAtInnerLoc || DAILY.inPortal;

      if (expectedLocId && !isValidLocation) {
        console.warn('[AFO_DAILY] Quest not in map_quests but wrong location! Expected:', expectedLocId, 'or innerLocId:', innerLocId, 'Current:', currentLoc);
        this.skipQuestWithMark(quest, 'Błąd teleportu - zła lokacja');
        return;
      }
      // Quest not found in map_quests but we're on valid location
      // Try navigating to NPC coords from JSON before marking as completed
      const coords = quest.location?.coords;
      if (coords) {
        console.log('[AFO_DAILY] Quest not in map_quests, navigating to JSON coords:', coords);
        this.navigateToCoords(coords.x, coords.y, () => {
          const questDataAfterNav = this.findQuestByName(quest.name);
          if (questDataAfterNav) {
            this.startDialog(quest, questDataAfterNav.qb_id);
          } else {
            // Check if ANY quest is at these coords - name might differ
            const anyQuestHere = this.findQuestAtCoords(coords.x, coords.y);
            if (anyQuestHere) {
              console.log('[AFO_DAILY] Found quest with different name:', anyQuestHere.data.name, '- starting dialog');
              this.startDialog(quest, anyQuestHere.qb_id);
            } else {
              // Truly not found after navigating - mark complete
              console.log('[AFO_DAILY] Quest not found after navigating - marking complete:', quest.name);
              this.markQuestComplete(quest);
              this.advanceQuestQueue();
            }
          }
        });
        return;
      }

      // No coords available - mark as completed
      console.log('[AFO_DAILY] Quest not in map_quests and no coords - marking complete:', quest.name);
      this.markQuestComplete(quest);
      this.advanceQuestQueue();
      return;
    }

    // Max 15 attempts (7.5 seconds) - increased for slower connections
    if (attempts >= 15) {
      console.warn('[AFO_DAILY] map_quests timeout after', attempts, 'attempts');

      // If quest has portal, try going there
      if (quest.location?.portal && !DAILY.inPortal) {
        console.log('[AFO_DAILY] Timeout but quest has portal - going to portal entry');
        this.goToPortalEntry(quest);
        return;
      }

      // Try JSON coords
      const coords = quest.location?.coords;
      if (coords) {
        console.log('[AFO_DAILY] Timeout, navigating to JSON coords:', coords);
        this.navigateToCoords(coords.x, coords.y, () => {
          const found = this.findQuestByName(quest.name);
          if (found) {
            this.startDialog(quest, found.qb_id);
          } else {
            console.warn('[AFO_DAILY] Quest not found after timeout - skipping');
            this.skipQuestWithMark(quest, 'Nie znaleziono questa na mapie');
          }
        });
        return;
      }

      // Last resort - try anyway
      const questData = this.findQuestByName(quest.name);
      if (questData) {
        console.warn('[AFO_DAILY] map_quests timeout, trying anyway');
        this.navigateToQuestNPC(quest);
      } else {
        console.warn('[AFO_DAILY] Quest not found after timeout - skipping');
        this.skipQuestWithMark(quest, 'Nie znaleziono questa na mapie');
      }
      return;
    }

    // Wait and retry
    setTimeout(() => this.waitForMapQuests(quest, attempts + 1), 500);
  },

  // ============================================
  // PANEL HANDLERS (called from main AFO)
  // ============================================

  bindHandlers() {
    // Will be called from AFO index.js when "Dzienne" is clicked
    console.log('[AFO_DAILY] Handlers bound');
  }
};

// Export
window.AFO_DAILY = AFO_DAILY;
console.log('[AFO] Daily Quests module loaded');
