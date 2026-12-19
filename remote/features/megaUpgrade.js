/**
 * ============================================================================
 * MEGA UPGRADE - Automatyczne ulepszanie przedmiotów Mega Class
 * ============================================================================
 *
 * Flow (one click instead of ~60):
 *   1. teleport to the location with the best "szansa na ulepszenie Mega" bonus
 *   2. put on the soul card preset for Mega items
 *   3. put on items from the bag that give Mega upgrade chance (e.g. Opaska, Hełm stwora)
 *      when their slot holds nothing that gives it
 *   4. for every checked item: take off -> upgrade -> put back on
 *      (one at a time, because worn items give upgrade chance to the others)
 *   5. restore equipment, cards, location and map field
 *
 * Protocol (game client 2.9.11):
 *   worn items      {a:12,page,page2,used:1}       -> res.used[]
 *   take off        {a:12,type:4,slot}             -> res.used[]
 *   put on          {a:12,type:5,iid}              -> res.used[] (occupied slot = automatic swap)
 *   upgrade info    {a:122,type:9,iid}             -> res.uch (chance %), res.sub (substancje)
 *   upgrade         {a:12,type:10,iid,am:1}        -> res.upgraded, res.succ, res.failed, res.bid, res.newupg
 *                                                     / res.e (197 = już dziś)
 *   teleport list   {a:19,type:1}                  -> a:12 res.tp_list[] (locb id 191 = bonus Mega)
 *   teleport        {a:12,type:18,loc}             -> a:12 type:18 (+ a:3 with map)
 *   cards           {a:58,type:0} list, type:1 card:<id> equip, type:2 slot:<n> unslot
 *
 * Gotchas found empirically:
 *   - an upgrade attempt (success or not, worn or not) DESTROYS the item instance: it comes
 *     back in the bag under a NEW id -> it has to be found again (base item id + level)
 *     and put back on; nothing may be keyed by instance id across upgrades
 *   - an exception thrown by another 'gr' listener (game / bot code) stops socket.io from
 *     calling later listeners -> we tap socket.onevent instead of socket.on('gr')
 *   - server silently DROPS any request sent <~500ms after an a:12 one -> pacing + retry
 *   - soul card instance id CHANGES on every slot/unslot -> match cards by card_id + level
 *   - teleport response carries show_map -> game switches page to the map
 *
 * ============================================================================
 */

(function () {
  'use strict';
  if (window.MEGA_UPGRADE) return;

  const MEGA_TYPE = 333;       // item type of upgradeable Mega Class equipment
  const BALL_TYPE = 314;       // Anielska Kula Energii - not upgradeable here, but gives Mega upgrade chance
  const STAT_MEGA = 191;       // "% do szansy na ulepszenie przedmiotów klasy Mega"
  const ERR_ALREADY = 197;     // "Każdy przedmiot tego typu można ulepszać tylko raz dziennie!"
  // Measured on 2.9.11: after ANY a:12 request the server silently drops whatever
  // comes within ~500ms (450ms dropped, 650ms ok). a:58 / a:122 have no such cooldown.
  const COOLDOWN_12 = 800;
  const GAP = 150;             // min ms between other requests
  const TIMEOUT = 3500;        // replies normally arrive in ~50ms
  const FALLBACK_CARD_SET = [55, 53, 56, 54, 44, 40, 21, 37, 38];
  const DEFAULT_CARD_SET = 'Mega/Hiper';
  // dx_dy -> a:4 dir code (same mapping as LPVM)
  const DIRS = { '1_0': 7, '-1_0': 8, '0_1': 1, '0_-1': 2, '1_1': 3, '-1_-1': 6, '1_-1': 5, '-1_1': 4 };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const MU = {
    running: false,
    stopRequested: false,
    worn: [],          // worn Mega items
    bag: [],           // Mega items lying in the inventory
    locs: [],          // teleport locations with Mega upgrade bonus
    substances: null,
    status: {},        // iid -> {cls, text}
    chances: {},       // iid -> %
    logLines: [],
    maps: {},          // loc id -> map cells (captured from a:3)
    settings: null,
    _socket: null,
    _waiters: new Set(),
    _lastSend: 0,
    _coolUntil: 0,
    _chain: Promise.resolve(),
    _suppressPages: null,
    _loadToken: 0,
    _locsLoaded: false,

    // ============================================
    // INIT
    // ============================================
    init() {
      this.injectCSS();
      setInterval(() => this.ensureButton(), 1500);
      console.log('[MegaUpgrade] Initialized');
    },

    ready() {
      return !!(window.GAME && GAME.socket && GAME.char_id && GAME.char_data);
    },

    bindSocket() {
      const sock = GAME.socket;
      if (!sock || this._socket === sock) return;
      this._socket = sock;
      if (typeof sock.onevent === 'function') {
        // see replies before any listener - a throwing listener must not hide them from us
        const orig = sock.onevent;
        sock.onevent = function (packet) {
          try {
            const d = packet && packet.data;
            const cur = window.MEGA_UPGRADE;
            if (cur && d && d[0] === 'gr') cur.onGr(d[1]);
          } catch (e) { /* never break the game's event flow */ }
          return orig.apply(this, arguments);
        };
      } else {
        sock.on('gr', (res) => this.onGr(res));
      }
    },

    hookPageSwitch() {
      if (GAME._megaUpgPageHook || typeof GAME.page_switch !== 'function') return;
      GAME._megaUpgPageHook = true;
      const orig = GAME.page_switch;
      GAME.page_switch = function (page) {
        const cur = window.MEGA_UPGRADE;
        const sup = cur && cur._suppressPages;
        if (sup && sup.indexOf(page) !== -1) return;
        return orig.apply(this, arguments);
      };
    },

    onGr(res) {
      if (!res) return;
      if (res.a === 3 && res.map && res.loc && res.loc.id) this.maps[res.loc.id] = res.map;
      if (!this._waiters.size) return;
      for (const w of Array.from(this._waiters)) {
        let hit = false;
        try { hit = w.match(res); } catch (e) { /* ignore matcher errors */ }
        if (hit) { this._waiters.delete(w); w.resolve(res); }
      }
    },

    // ============================================
    // REQUEST HELPER (paced, response-driven, with retry)
    // ============================================
    waitFor(match, timeout) {
      return new Promise((resolve) => {
        const w = { match, resolve };
        this._waiters.add(w);
        setTimeout(() => { if (this._waiters.delete(w)) resolve(null); }, timeout);
      });
    },

    // All requests go through one queue: background loads (chances) must not
    // break the pacing of the main flow.
    req(payload, match, opts) {
      const run = () => this._req(payload, match, opts);
      const turn = this._chain.then(run, run);
      this._chain = turn.then(() => {}, () => {});
      return turn;
    },

    async _req(payload, match, opts) {
      const o = Object.assign({ timeout: TIMEOUT, retries: 2, gap: GAP }, opts || {});
      const heavy = payload.a === 12 || payload.a === 19; // a:19 is answered as a:12
      this.bindSocket();
      for (let attempt = 0; attempt <= o.retries; attempt++) {
        const waitMs = Math.max(this._lastSend + o.gap, this._coolUntil) - Date.now();
        if (waitMs > 0) await sleep(waitMs);
        const p = this.waitFor(match, o.timeout);
        this._lastSend = Date.now();
        this._coolUntil = heavy ? this._lastSend + COOLDOWN_12 : 0;
        GAME.socket.emit('ga', payload);
        const r = await p;
        if (r) return r;
        console.warn('[MegaUpgrade] No response, attempt', attempt + 1, payload);
      }
      return null;
    },

    pageArgs() {
      return { page: GAME.ekw_page || 1, page2: GAME.ekw_page2 || 0 };
    },

    // a:12 reply for a given request type; error replies may come without `type`
    m12(type) {
      return (r) => r.a === 12 && (r.type === type || (r.e > 0 && r.type === undefined));
    },

    // ============================================
    // SETTINGS (localStorage, per server + character)
    // ============================================
    storageKey(suffix) {
      return 'mega_upg_' + (GAME.server || 0) + '_' + (GAME.char_id || 0) + (suffix || '');
    },

    loadSettings() {
      const def = { sel: {}, slotPages: {}, loc: 'auto', cardSet: DEFAULT_CARD_SET, restoreCards: true, restoreLoc: true, restorePos: true, wearBoosters: true, restoreEq: true, bag: [] };
      try {
        const raw = localStorage.getItem(this.storageKey());
        this.settings = Object.assign(def, raw ? JSON.parse(raw) : {});
      } catch (e) {
        this.settings = def;
      }
      this.bag = (this.settings.bag || []).filter((b) => b.baseId); // drop entries cached by older versions
    },

    // Stable identity of a list entry. Instance ids change on every upgrade,
    // so the selection is remembered per worn slot / per base item in the bag.
    key(it) {
      return it.selKey || (it.worn ? 'w' + it.slot : 'b' + it.baseId);
    },

    saveSettings() {
      try { localStorage.setItem(this.storageKey(), JSON.stringify(this.settings)); } catch (e) { /* quota */ }
    },

    getPending() {
      try { return JSON.parse(localStorage.getItem(this.storageKey('_pending')) || 'null'); } catch (e) { return null; }
    },

    setPending(p) {
      try {
        if (p) localStorage.setItem(this.storageKey('_pending'), JSON.stringify(p));
        else localStorage.removeItem(this.storageKey('_pending'));
      } catch (e) { /* ignore */ }
    },

    // ============================================
    // DATA LOADING
    // ============================================
    // Real (upgrade-scaled) Mega upgrade chance a worn item gives - taken from the
    // character bonus breakdown, raw item stats are only the base value.
    baseBonus(it) {
      let v = 0;
      for (let i = 1; i <= 9; i++) if (it['stat' + i] === STAT_MEGA) v += it['stat' + i + '_val'] || 0;
      return v;
    },

    megaBonus(it) {
      const cb = GAME.char_bonuses && GAME.char_bonuses[STAT_MEGA];
      const d = ((cb && cb.desc) || []).find((x) => x.type === 1 && x.name && x.name === it.nazwa);
      return d ? d.value : this.baseBonus(it);
    },

    async loadWorn() {
      const r = await this.req(Object.assign({ a: 12, used: 1 }, this.pageArgs()), (x) => x.a === 12 && Array.isArray(x.used));
      if (!r) return false;
      this.setWorn(r.used);
      return true;
    },

    setWorn(used) {
      this._used = used || [];
      this.worn = (used || []).filter((it) => it.type === MEGA_TYPE).map((it) => ({
        id: it.id, baseId: it.item_id, slot: it.active || it.slot, upgrade: it.upgrade, worn: true,
        pic: '/gfx/items/' + it.class + '/' + it.type + '/' + it.item_id + '.png',
        name: it.nazwa || '', bonus: this.megaBonus(it)
      })).sort((a, b) => a.slot - b.slot);
    },

    async loadLocations() {
      this.hookPageSwitch();
      const prev = this._suppressPages;
      this._suppressPages = (prev || []).concat(['game_teleport']);
      const r = await this.req({ a: 19, type: 1 }, (x) => x.a === 12 && Array.isArray(x.tp_list));
      await sleep(50);
      this._suppressPages = prev;
      if (!r) return false;
      this._locsLoaded = true;
      const reborn = GAME.char_data.reborn || 0;
      this.locs = r.tp_list.map((l) => {
        const b = (l.locb || []).find((x) => x.id === STAT_MEGA);
        // location bonuses are disabled when the location is below character's reborn
        return b && !(l.reborn < reborn) ? { loc: l.loc, name: l.name, val: b.val } : null;
      }).filter(Boolean).sort((a, b) => b.val - a.val);
      return true;
    },

    currentLocBonus() {
      const b = ((GAME.current_loc && GAME.current_loc.locb) || []).find((x) => x.id === STAT_MEGA);
      return b ? b.val : 0;
    },

    targetLoc() {
      const s = this.settings.loc;
      if (s === 'none') return null;
      let t = s === 'auto' ? this.locs[0] : this.locs.find((l) => String(l.loc) === String(s));
      if (!t) t = this.locs[0];
      if (!t) return null;
      if (GAME.char_data.loc === t.loc) return null;
      if (s === 'auto' && this.currentLocBonus() >= t.val) return null;
      return t;
    },

    async loadChances(token) {
      const all = this.worn.concat(this.bag.filter((b) => b.upgradable !== false));
      for (const it of all) {
        if (token !== this._loadToken || this.running) return;
        const r = await this.req({ a: 122, type: 9, iid: it.id }, (x) => x.a === 122 && x.uch !== undefined, { timeout: 2500, retries: 0, gap: GAP });
        if (r) {
          this.chances[it.id] = r.uch;
          if (r.sub !== undefined) this.substances = r.sub;
          this.renderItems();
          this.renderHeader();
        }
      }
    },

    /** Request one inventory page (all sub-pages), calling cb(item, page) for every item. */
    async eachBagItem(pages, cb) {
      for (const p of pages) {
        let p2 = 0, total = 0;
        do {
          const r = await this.req({ a: 12, page: p, page2: p2 }, (x) => x.a === 12 && Array.isArray(x.ekw) && x.page == p);
          if (!r) break;
          total = r.ekw[2] || 0;
          for (const it of r.ekw[0] || []) if (cb(it, p) === false) return;
          p2++;
        } while (p2 * 72 < total && p2 < 10);
      }
    },

    bagPages() {
      return Array.from(document.querySelectorAll('#ekw_right .ekw_pag')).map((e) => parseInt(e.dataset.page, 10)).filter((p) => p > 0);
    },

    async showPage(args) {
      await this.req(Object.assign({ a: 12 }, args), (x) => x.a === 12 && Array.isArray(x.ekw));
    },

    async scanBag(internal) {
      if (this.running && !internal) return;
      this._loadToken++;
      this.log('Skanuję plecak...');
      const orig = this.pageArgs();
      const wornIds = new Set(this.worn.map((w) => w.id));
      let found = [];
      await this.eachBagItem(this.bagPages(), (it, p) => {
        if (!(it.slot > 0)) return;
        if (this.settings.slotPages[it.slot] === undefined) this.settings.slotPages[it.slot] = p; // inventory tab per slot
        // Chance-giving candidates: surveyed 771 wearable bag items - only Mega items
        // (and the worn Anielska Kula) carried stat 191; class >= 11 is checked to be safe.
        if ((it.type === MEGA_TYPE || it.type === BALL_TYPE || it.class >= 11) && !wornIds.has(it.id)) {
          found.push({ id: it.id, baseId: it.item_id, slot: it.slot, upgrade: it.upgrade, pic: it.pic, worn: false, name: '', bonus: 0, boost: 0, upgradable: it.type === MEGA_TYPE });
        }
      });
      if (!internal) await this.showPage(orig);
      // item details: does it give Mega upgrade chance when worn?
      for (const b of found) {
        const r = await this.req({ a: 122, type: 2, iid: b.id }, (x) => x.a === 122 && x.item && x.item.id == b.id, { timeout: 3000 });
        if (r) { b.boost = this.baseBonus(r.item); b.name = r.item.nazwa || ''; }
      }
      this.bag = found.filter((b) => b.upgradable || b.boost > 0);
      found = this.bag;
      this.settings.bag = found;
      this.saveSettings();
      const nb = found.filter((b) => b.boost > 0).length;
      this.log('Plecak: ' + found.filter((b) => b.upgradable).length + ' przedm. Mega' + (nb ? ', w tym dających szansę na ulepszenie: ' + nb : '') + '.');
      this.renderItems();
      if (!internal) this.loadChances(++this._loadToken);
    },

    /**
     * Find an item instance in the bag by base item id (+ level).
     * Needed after every upgrade attempt: the instance comes back under a new id.
     */
    async locate(item, level, hintList) {
      const known = new Set(this.worn.concat(this.bag).map((x) => x.id));
      known.delete(item.id);
      let best = null, bestPage;
      const check = (it, p) => {
        if (it.type !== MEGA_TYPE || it.item_id !== item.baseId || known.has(it.id)) return;
        if (level !== undefined && it.upgrade !== level) return;
        if (!best || it.id > best.id) { best = it; bestPage = p; } // newest instance
      };
      (hintList || []).forEach((it) => check(it));
      const hinted = this.settings.slotPages[item.slot];
      if (!best && hinted !== undefined) await this.eachBagItem([hinted], check);
      if (!best) await this.eachBagItem(this.bagPages().filter((p) => p !== hinted), (it, p) => { check(it, p); return best ? false : undefined; });
      if (best && bestPage !== undefined && this.settings.slotPages[item.slot] !== bestPage) {
        this.settings.slotPages[item.slot] = bestPage;
        this.saveSettings();
      }
      return best;
    },

    // true / false; a missing instance simply gets no reply
    async itemExists(iid) {
      const r = await this.req({ a: 122, type: 2, iid: iid }, (x) => x.a === 122 && x.item && x.item.id == iid, { timeout: 2000, retries: 1 });
      return !!r;
    },

    // ============================================
    // SOUL CARDS
    // ============================================
    cardSetNames() {
      const sets = (window.AFO_SOUL_CARD_SETS && AFO_SOUL_CARD_SETS.sets) || {};
      const names = Object.keys(sets).filter((n) => sets[n] && sets[n].length);
      if (names.indexOf(DEFAULT_CARD_SET) === -1) names.unshift(DEFAULT_CARD_SET);
      return names;
    },

    cardSetTypes(name) {
      const sets = (window.AFO_SOUL_CARD_SETS && AFO_SOUL_CARD_SETS.sets) || {};
      if (sets[name] && sets[name].length) return sets[name];
      return name === DEFAULT_CARD_SET ? FALLBACK_CARD_SET : [];
    },

    async fetchCards() {
      const r = await this.req({ a: 58, type: 0 }, (x) => x.a === 58 && x.owned);
      return r ? Object.values(r.owned) : null;
    },

    slottedCards(owned) {
      const set = GAME.char_data.sc_set || 0;
      return owned.filter((c) => c.slot > 0 && c.set_id == set);
    },

    /**
     * Make the slotted cards match `want` ([{card_id, level?}], priority order).
     * Cards of a wanted type that are already slotted are left untouched.
     * @returns {Promise<number>} number of wanted cards slotted, -1 on failure
     */
    async applyCards(want) {
      let owned = await this.fetchCards();
      if (!owned) return -1;
      const slots = GAME.char_data.soul_slots || 0;
      const seen = new Set();
      want = want.filter((w) => {
        if (seen.has(w.card_id) || !owned.some((c) => c.card_id === w.card_id)) return false;
        seen.add(w.card_id);
        return true;
      }).slice(0, slots);

      for (const c of this.slottedCards(owned)) {
        if (seen.has(c.card_id)) continue;
        const r = await this.req({ a: 58, type: 2, slot: c.slot }, (x) => x.a === 58);
        if (r && r.owned) owned = Object.values(r.owned);
      }
      owned = (await this.fetchCards()) || owned;

      for (const w of want) {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (this.slottedCards(owned).some((c) => c.card_id === w.card_id)) break;
          const free = owned.filter((c) => c.card_id === w.card_id && !(c.slot > 0));
          if (!free.length) break;
          const pick = (w.level && free.find((c) => c.level === w.level)) || free.sort((a, b) => b.level - a.level)[0];
          const r = await this.req({ a: 58, type: 1, card: pick.id }, (x) => x.a === 58);
          // card ids change on every (un)slot - always work on a fresh list
          owned = (r && r.owned) ? Object.values(r.owned) : ((await this.fetchCards()) || owned);
        }
      }
      return this.slottedCards(owned).filter((c) => seen.has(c.card_id)).length;
    },

    // ============================================
    // LOCATION / MOVEMENT
    // ============================================
    async teleport(loc) {
      const r = await this.req({ a: 12, type: 18, loc: loc }, this.m12(18));
      if (!r || r.e) return false;
      for (let i = 0; i < 40 && GAME.char_data.loc !== loc; i++) await sleep(100);
      await sleep(250);
      return GAME.char_data.loc === loc;
    },

    findPath(cells, sx, sy, tx, ty) {
      const loc = GAME.char_data.loc;
      const blocked = (window.LPVM && LPVM.blockedTiles && LPVM.blockedTiles[loc]) || {};
      const ok = (x, y) => { const c = cells[x + '_' + y]; return c && c.m == 1 && !blocked[x + '_' + y]; };
      const start = sx + '_' + sy, goal = tx + '_' + ty;
      const prev = {}; prev[start] = null;
      const queue = [[sx, sy]];
      while (queue.length) {
        const cur = queue.shift();
        if (cur[0] === tx && cur[1] === ty) break;
        for (const d of Object.keys(DIRS)) {
          const p = d.split('_');
          const nx = cur[0] + parseInt(p[0], 10), ny = cur[1] + parseInt(p[1], 10);
          const k = nx + '_' + ny;
          if (k in prev || !ok(nx, ny)) continue;
          prev[k] = cur;
          queue.push([nx, ny]);
        }
      }
      if (!(goal in prev)) return null;
      const path = [];
      for (let c = [tx, ty]; c; c = prev[c[0] + '_' + c[1]]) path.unshift(c);
      return path.slice(1);
    },

    async walkTo(tx, ty) {
      const cd = GAME.char_data;
      if (cd.x === tx && cd.y === ty) return true;
      const cells = this.maps[cd.loc] || GAME.mapcell;
      if (!cells) return false;
      const path = this.findPath(cells, cd.x, cd.y, tx, ty);
      if (!path || path.length > 150) return false;
      for (const step of path) {
        const dir = DIRS[(step[0] - cd.x) + '_' + (step[1] - cd.y)];
        if (!dir) return false;
        const r = await this.req({ a: 4, dir: dir, vo: GAME.map_options && GAME.map_options.vo },
          (x) => x.a === 4 && x.char_id === GAME.char_id, { timeout: 2500, retries: 0, gap: GAP });
        if (!r || r.x !== step[0] || r.y !== step[1]) return false; // pushed back (slider) or lag
        await sleep(30);
      }
      return cd.x === tx && cd.y === ty;
    },

    // ============================================
    // ITEM OPERATIONS
    // ============================================
    async takeOff(item) {
      for (let i = 0; i < 2; i++) {
        const r = await this.req(Object.assign({ a: 12, type: 4, slot: item.slot }, this.pageArgs()), this.m12(4));
        if (r && Array.isArray(r.used) && !r.used.some((u) => u.id === item.id)) return true;
        if (r && r.e) { this.log(this.itemLabel(item) + ': nie można zdjąć - ' + this.errText(r.e), 'red'); return false; }
      }
      return false;
    },

    async putOn(item) {
      for (let i = 0; i < 4; i++) {
        const r = await this.req(Object.assign({ a: 12, type: 5, iid: item.id }, this.pageArgs()), this.m12(5));
        if (r && Array.isArray(r.used) && r.used.some((u) => u.id === item.id)) return true;
        await sleep(400);
      }
      return false;
    },

    errText(e) {
      return (window.LNG && LNG['error' + e]) || ('błąd ' + e);
    },

    cleanupGamePopups() {
      // the game answers an upgrade with its own popup / item menu - keep the screen clean
      try { if (typeof window.kom_clear === 'function') window.kom_clear(); } catch (e) { /* ignore */ }
      const menu = document.getElementById('ekw_item_menu');
      if (menu) menu.style.display = 'none';
    },

    /**
     * Send one upgrade request.
     * @returns {Promise<{kind:'done'|'already'|'error'|'timeout'|'skipped', r?:object, msg?:string}>}
     */
    async doUpgrade(item) {
      // dev aids: dryRun = true skips the attempt; dryRun = 'sim' imitates what the server
      // does to the item (moves it to the bag) without spending the daily attempt
      if (this.dryRun === 'sim') {
        if (item.worn && !(await this.takeOff(item))) return { kind: 'error', msg: 'sim: nie zdjęto' };
        return { kind: 'done', r: { succ: 0, failed: 1, newupg: item.upgrade, sim: true } };
      }
      if (this.dryRun) return { kind: 'skipped', msg: 'dry run' };
      // game's own handler may call upgrade_item() which dereferences GAME.dragged_item
      if (!GAME.dragged_item || !GAME.dragged_item.sel) {
        GAME.dragged_item = { sel: window.$ ? window.$() : { data() {} }, stack: 1, img: item.pic, upgrade: item.upgrade, id: item.id };
      }
      // ask for the inventory tab the item will come back to - the reply then already lists it
      const hinted = this.settings.slotPages[item.slot];
      const page = hinted !== undefined ? { page: hinted, page2: 0 } : this.pageArgs();
      const payload = Object.assign({ a: 12, type: 10, iid: item.id, am: 1 }, page);
      const match = (r) => r.a === 12 && (r.type === 10 || r.upgraded !== undefined || (r.e > 0 && r.type === undefined));
      const r = await this.req(payload, match, { retries: 0 });
      this.cleanupGamePopups();
      if (!r) return { kind: 'timeout', msg: 'brak odpowiedzi serwera' };
      if (r.upgraded) return { kind: 'done', r: r };
      if (r.e === ERR_ALREADY) return { kind: 'already', msg: this.errText(ERR_ALREADY) };
      if (r.e) return { kind: 'error', msg: this.errText(r.e) };
      return { kind: 'error', msg: 'nieznana odpowiedź serwera' };
    },

    itemLabel(item) {
      const n = (window.LNG && LNG['item_slot' + item.slot]) || ('slot ' + item.slot);
      return n + (item.fromBag || (!item.worn && !item.selKey) ? ' (plecak)' : '');
    },

    setResult(item, res) {
      const lv = res.level !== undefined ? ' +' + res.before + ' → +' + res.level : '';
      const map = {
        ok: ['green', 'ulepszono' + lv],
        fail: ['red', 'nieudane' + (res.level !== res.before ? lv : '')],
        already: ['grey', 'już dziś ulepszany'],
        error: ['orange', res.msg || 'błąd'],
        timeout: ['orange', res.msg || 'timeout'],
        skipped: ['grey', res.msg || 'pominięty']
      };
      const m = map[res.kind] || ['grey', res.kind];
      this.status[this.key(item)] = { cls: m[0], text: m[1] };
      this.log(this.itemLabel(item) + ': ' + m[1], m[0]);
      this.renderItems();
    },

    /**
     * Upgrade one item and make sure it ends up where it was.
     * The result is decided ONLY by the level of the instance found afterwards.
     */
    async upgradeItem(item, pending) {
      this.status[this.key(item)] = { cls: 'blue', text: 'ulepszam...' };
      this.renderItems();
      const before = item.upgrade;
      const wasWorn = item.worn;
      const oldId = item.id;

      if (wasWorn) { pending.offItem = { slot: item.slot, baseId: item.baseId }; this.setPending(pending); }
      const settle = () => { if (wasWorn) { pending.offItem = null; this.setPending(pending); } };

      // Worn items are upgraded as they are (keeps their own bonus) - the server
      // takes them off by itself: the upgraded instance lands in the bag.
      let up = await this.doUpgrade(item);
      let executed = up.kind === 'done';
      if (up.kind === 'timeout') {
        // was the request lost, or just the reply? the old instance is gone only if it ran
        if (await this.itemExists(oldId)) {
          up = await this.doUpgrade(item);
          executed = up.kind === 'done';
          if (up.kind === 'timeout') { settle(); return { kind: 'timeout', msg: 'brak odpowiedzi serwera - próba nie została wykonana' }; }
        } else {
          executed = true;
        }
      }
      if (!executed) { settle(); return up; }

      const r = up.r || {};
      let found = await this.locate(item, r.newupg, r.ekw && r.ekw[0]);
      if (!found && r.newupg !== undefined) found = await this.locate(item, undefined);
      if (!found) {
        if (wasWorn) this._notWornBack.push(this.itemLabel(item));
        return { kind: 'error', msg: 'serwer przyjął próbę' + (r.succ !== undefined ? ' (' + (r.succ ? 'sukces' : 'porażka') + ')' : '') + ', ale nie znalazłem przedmiotu w plecaku - sprawdź ręcznie' };
      }
      item.id = found.id;
      item.upgrade = found.upgrade;
      // keep the cached bag entry in sync (also when the item was worn only as a temporary booster)
      const cached = this.bag.find((x) => x.id === oldId);
      if (cached) { cached.id = found.id; cached.upgrade = found.upgrade; this.settings.bag = this.bag; this.saveSettings(); }
      const res = { kind: found.upgrade > before ? 'ok' : 'fail', before: before, level: found.upgrade };
      if ((res.kind === 'ok') !== !!r.succ && r.succ !== undefined) console.warn('[MegaUpgrade] reply/level mismatch', { succ: r.succ, newupg: r.newupg, before, found: found.upgrade });

      if (wasWorn) {
        if (await this.putOn(item)) settle();
        else {
          this.log('UWAGA: ' + this.itemLabel(item) + ' nie został założony z powrotem!', 'red');
          this._notWornBack.push(this.itemLabel(item));
        }
      }
      return res;
    },

    /**
     * Put on bag items that give Mega upgrade chance, when the slot they go to
     * currently holds nothing that gives it. Swaps are recorded for restore.
     */
    async wearBoosters(pending) {
      const best = {};
      for (const b of this.bag) {
        if (!(b.boost > 0)) continue;
        const c = best[b.slot];
        if (!c || b.boost > c.boost || (b.boost === c.boost && (b.upgrade || 0) > (c.upgrade || 0))) best[b.slot] = b;
      }
      for (const slot of Object.keys(best)) {
        const b = best[slot];
        if (this._used.some((u) => u.id === b.id)) continue;
        const cur = this._used.find((u) => (u.active || u.slot) == slot);
        if (cur && this.baseBonus(cur) > 0) continue;
        pending.swaps.push({ slot: b.slot, id: b.id, prev: cur ? cur.id : null });
        this.setPending(pending);
        if (await this.putOn(b)) {
          this.log('Założono na czas ulepszania: ' + (b.name || this.itemLabel(b)) + ' (daje szansę)');
        } else {
          pending.swaps.pop(); this.setPending(pending);
          this.log('Nie udało się założyć: ' + (b.name || this.itemLabel(b)), 'orange');
        }
      }
    },

    // Selected items must reflect what is actually worn right now
    syncSelected(selected) {
      const fresh = {};
      this.worn.forEach((w) => { fresh[w.id] = w; });
      for (let i = 0; i < selected.length; i++) {
        const s = selected[i];
        const f = fresh[s.id];
        if (f) selected[i] = Object.assign(f, { selKey: s.selKey, fromBag: s.fromBag });
        else if (s.worn) selected[i] = Object.assign({}, s, { worn: false });
      }
    },

    pickSelected() {
      const all = this.worn.concat(this.bag.filter((b) => b.upgradable !== false));
      return all.filter((it) => this.settings.sel[this.key(it)]).map((it) => {
        it.selKey = this.key(it);
        it.fromBag = !it.worn;
        return it;
      });
    },

    // ============================================
    // MAIN FLOW
    // ============================================
    activeModules() {
      const out = [];
      const chk = (name, obj, flag) => { if (obj && obj[flag] === false) out.push(name); };
      chk('RESP', window.RESP, 'stop'); chk('PVP', window.PVP, 'stop'); chk('LPVM', window.LPVM, 'Stop');
      chk('GLEBIA', window.GLEBIA, 'stop'); chk('CODE', window.CODE, 'stop'); chk('RES', window.RES, 'Stop');
      return out;
    },

    async start() {
      if (this.running || !this.ready()) return;
      const active = this.activeModules();
      if (active.length) { this.log('Najpierw wyłącz: ' + active.join(', '), 'red'); return; }
      if (window.AFO_SOUL_CARD_SETS && AFO_SOUL_CARD_SETS.isSwitching) { this.log('Trwa zmiana zestawu kart - spróbuj za chwilę.', 'red'); return; }

      this.worn.concat(this.bag).forEach((it) => { delete it.selKey; delete it.fromBag; });
      const all = this.worn.concat(this.bag.filter((b) => b.upgradable !== false));
      let selected = this.pickSelected();
      if (!selected.length) { this.log('Nie zaznaczono żadnego przedmiotu.', 'red'); return; }
      const origPage = this.pageArgs();

      this.running = true;
      this.stopRequested = false;
      this._loadToken++;
      this._notWornBack = [];
      this.status = {};
      this.logLines = [];
      this.hookPageSwitch();
      this._suppressPages = ['game_map', 'game_teleport'];
      this.renderAll();

      const cd = GAME.char_data;
      const pending = { ts: Date.now(), loc: cd.loc, x: cd.x, y: cd.y, cards: null, offItem: null, moved: false, swaps: [] };
      const results = [];

      try {
        // fresh list of worn items (ids / levels may have changed since the panel was opened)
        // A daily attempt is too valuable to spend in worse conditions than asked for:
        // any failed preparation step aborts the run BEFORE the first upgrade.
        const abort = (msg) => { const e = new Error(msg); e.megaAbort = true; throw e; };

        const wornLoaded = await this.loadWorn();
        if (!wornLoaded) abort('nie udało się pobrać założonych przedmiotów');
        this.syncSelected(selected); this.renderItems();

        // cached bag entries go stale when items were upgraded / moved by hand
        const needed = this.bag.filter((b) => this.settings.sel[this.key(b)] || (this.settings.wearBoosters && b.boost > 0));
        let stale = false;
        for (const b of needed) { if (!(await this.itemExists(b.id))) { stale = true; break; } }
        if (stale) {
          this.log('Dane plecaka są nieaktualne - skanuję ponownie.', 'grey');
          await this.scanBag(true);
          selected = this.pickSelected();
          this.syncSelected(selected);
        }

        // 1. location
        if (this.settings.loc !== 'none' && !this._locsLoaded && !(await this.loadLocations())) {
          abort('nie udało się pobrać listy teleportów (lokacja z bonusem)');
        }
        const target = this.targetLoc();
        if (target) {
          this.log('Teleport: ' + target.name + ' (+' + target.val + '%)');
          pending.moved = true; this.setPending(pending);
          if (!(await this.teleport(target.loc))) abort('teleport do ' + target.name + ' nieudany');
        }

        // 2. cards
        if (this.settings.cardSet !== 'none') {
          const types = this.cardSetTypes(this.settings.cardSet);
          const owned = await this.fetchCards();
          if (owned && types.length) {
            pending.cards = this.slottedCards(owned).map((c) => ({ card_id: c.card_id, level: c.level }));
            this.setPending(pending);
            this.log('Zakładam karty: ' + this.settings.cardSet);
            const n = await this.applyCards(types.map((t) => ({ card_id: t })));
            if (n < 0) abort('nie udało się założyć kart ' + this.settings.cardSet);
            this.log('Karty założone (' + n + ').', 'grey');
          } else if (!owned) {
            abort('nie udało się pobrać kart dusz');
          }
        }

        // 3. items giving upgrade chance that lie in the bag
        if (this.settings.wearBoosters && wornLoaded) {
          await this.wearBoosters(pending);
          if (pending.swaps.length && (await this.loadWorn())) { this.syncSelected(selected); this.renderItems(); }
        }

        // 4. items
        // Invariant: the Mega chance bonus must never drop below what we had after the
        // preparation. If it does, something did not come back on - stop spending attempts.
        const bonusNow = () => { const b = GAME.char_bonuses && GAME.char_bonuses[STAT_MEGA]; return b ? b.value : 0; };
        await sleep(150);
        const bonusRef = bonusNow();
        this.log('Bonus do szansy na ulepszenie Mega: ' + bonusRef + '%');
        let halted = null;
        for (const item of selected) {
          if (this.stopRequested) { results.push([item, { kind: 'skipped', msg: 'pominięty (stop)' }]); continue; }
          if (!halted && this._notWornBack.length) halted = 'przedmiot nie wrócił na postać (' + this._notWornBack.join(', ') + ')';
          if (!halted && bonusNow() < bonusRef) halted = 'bonus do szansy spadł z ' + bonusRef + '% do ' + bonusNow() + '%';
          if (halted) { results.push([item, { kind: 'error', msg: 'nie próbowano - przebieg przerwany: ' + halted }]); this.setResult(item, results[results.length - 1][1]); continue; }
          let res;
          try { res = await this.upgradeItem(item, pending); }
          catch (e) { console.error('[MegaUpgrade]', e); res = { kind: 'error', msg: 'wyjątek: ' + e.message }; }
          results.push([item, res]);
          this.setResult(item, res);
        }
      } catch (e) {
        if (!e.megaAbort) console.error('[MegaUpgrade] Run failed:', e);
        const why = e.megaAbort ? e.message : 'wyjątek: ' + e.message;
        this.log('PRZERWANO przed ulepszaniem: ' + why + '. Żadna próba nie została zużyta poza wymienionymi niżej.', 'red');
        const done = new Set(results.map((r) => r[0]));
        selected.filter((it) => !done.has(it)).forEach((it) => {
          const res = { kind: 'error', msg: 'nie próbowano - ' + why };
          results.push([it, res]); this.setResult(it, res);
        });
      }

      try { await this.restore(pending); }
      catch (e) { console.error('[MegaUpgrade] Restore failed:', e); this.log('Błąd przywracania: ' + e.message, 'red'); }
      try { await this.showPage(origPage); } catch (e) { /* cosmetic */ }

      results.forEach((r) => { if (r[1].kind === 'skipped') this.setResult(r[0], r[1]); });
      await this.loadWorn();
      this._suppressPages = null;
      this.running = false;
      this.summary(results, all);
      this.renderAll();
      this.loadChances(++this._loadToken);
    },

    stop() {
      if (!this.running) return;
      this.stopRequested = true;
      this.log('Stop - kończę bieżący przedmiot i przywracam stan...', 'orange');
      this.renderControls();
    },

    /** Put everything back: item left in the bag, swapped equipment, cards, location, map field. */
    async restore(p) {
      let clean = true;
      if (p.offItem) {
        // an item was mid-upgrade: it is either still worn or lies in the bag under a new id
        let ok = false;
        if (await this.loadWorn()) {
          ok = this._used.some((u) => u.item_id === p.offItem.baseId && (u.active || u.slot) == p.offItem.slot);
          if (!ok) {
            const found = await this.locate({ id: 0, baseId: p.offItem.baseId, slot: p.offItem.slot }, undefined);
            if (found) ok = await this.putOn({ id: found.id, slot: p.offItem.slot });
          }
        }
        if (ok) p.offItem = null;
        else { clean = false; this.log('Nie udało się założyć przedmiotu: ' + this.itemLabel({ slot: p.offItem.slot, worn: true }) + '!', 'red'); }
      }
      if (p.swaps && p.swaps.length && this.settings.restoreEq) {
        this.log('Przywracam ekwipunek...');
        for (const sw of p.swaps.slice().reverse()) {
          const ok = sw.prev ? await this.putOn({ id: sw.prev, slot: sw.slot }) : await this.takeOff({ id: sw.id, slot: sw.slot });
          if (ok) p.swaps = p.swaps.filter((x) => x !== sw);
          else { clean = false; this.log('Nie udało się przywrócić slotu: ' + this.itemLabel({ slot: sw.slot, worn: true }), 'red'); }
        }
      }
      if (p.cards && this.settings.restoreCards) {
        this.log('Przywracam karty...');
        const n = await this.applyCards(p.cards);
        if (n < 0) { clean = false; this.log('Nie udało się przywrócić kart.', 'red'); }
      } else if (p.cards && window.AFO_SOUL_CARD_SETS && AFO_SOUL_CARD_SETS.saveCurrentSet) {
        AFO_SOUL_CARD_SETS.saveCurrentSet(this.settings.cardSet);
      }
      if (p.moved && this.settings.restoreLoc && GAME.char_data.loc !== p.loc) {
        this.log('Wracam do lokacji startowej...');
        if (!(await this.teleport(p.loc))) { clean = false; this.log('Nie udało się wrócić do lokacji.', 'red'); }
      }
      if (p.moved && this.settings.restoreLoc && this.settings.restorePos && GAME.char_data.loc === p.loc) {
        if (!(await this.walkTo(p.x, p.y))) this.log('Nie udało się wrócić na pole ' + p.x + '|' + p.y + '.', 'orange');
      }
      if (clean) this.setPending(null); else this.setPending(p);
      return clean;
    },

    async restorePending() {
      const p = this.getPending();
      if (!p || this.running) return;
      this.running = true;
      this.hookPageSwitch();
      this._suppressPages = ['game_map', 'game_teleport'];
      this.renderAll();
      try {
        this.log('Przywracam stan po przerwanym przebiegu...');
        if (await this.restore(p)) this.log('Stan przywrócony.', 'green');
      } catch (e) {
        console.error('[MegaUpgrade]', e);
        this.log('Błąd przywracania: ' + e.message, 'red');
      }
      this._suppressPages = null;
      this.running = false;
      await this.loadWorn();
      this.renderAll();
    },

    summary(results, all) {
      const pick = (kinds) => results.filter((r) => kinds.indexOf(r[1].kind) !== -1);
      const lvl = (r) => (r[1].level !== undefined ? ' (+' + r[1].before + ' → +' + r[1].level + ')' : '');
      const done = new Set(results.map((r) => this.key(r[0]))); // instance ids change during the run
      const ok = pick(['ok']).map((r) => this.itemLabel(r[0]) + lvl(r));
      const fail = pick(['fail']).map((r) => this.itemLabel(r[0]) + (r[1].level !== undefined && r[1].level !== r[1].before ? lvl(r) : ''));
      const already = pick(['already']).map((r) => this.itemLabel(r[0]));
      const err = pick(['error', 'timeout']).map((r) => this.itemLabel(r[0]) + ' - ' + (r[1].msg || 'nieznany błąd'));
      const stopped = pick(['skipped']).map((r) => this.itemLabel(r[0]));
      const unchecked = all.filter((it) => !done.has(this.key(it))).map((it) => this.itemLabel(it));
      const line = (label, arr, cls) => '<div><b class="' + cls + '">' + label + ' (' + arr.length + '):</b> ' + (arr.length ? esc(arr.join(', ')) : '-') + '</div>';
      let html = '<div class="mu-sum"><b>Podsumowanie</b>' +
        line('Ulepszono', ok, 'green') +
        line('Próba nieudana (pech)', fail, 'red');
      if (already.length) html += line('Nie ulepszano - już dziś ulepszane', already, 'grey');
      if (err.length) html += '<div><b class="orange">Nie ulepszono - błąd (' + err.length + '):</b>' + err.map((e) => '<div>&nbsp;&nbsp;' + esc(e) + '</div>').join('') + '</div>';
      if (stopped.length) html += line('Nie ulepszano - zatrzymano (Stop)', stopped, 'grey');
      html += line('Pominięte - niezaznaczone', unchecked, 'grey');
      if (this._notWornBack.length) html += '<div><b class="red">NIE ZAŁOŻONO Z POWROTEM: ' + esc(this._notWornBack.join(', ')) + '</b></div>';
      html += '</div>';
      this.logLines.push(html);
      this.renderLog();
    },

    // ============================================
    // UI
    // ============================================
    injectCSS() {
      if (document.getElementById('mega-upg-css')) return;
      const style = document.createElement('style');
      style.id = 'mega-upg-css';
      style.textContent = `
        /* same trick as #ekw_sets / #ekw_sets_buy: floated and lifted 30px above the item grid */
        #mega_upg_btn { float: left; position: relative; top: -30px; z-index: 5; height: 21px; line-height: 19px; margin: 5px 0 0 8px;
          padding: 0 9px; white-space: nowrap; cursor: pointer; background: #111; border: 1px solid #c8a04a; border-radius: 2px;
          color: #e8c66a; font-size: 11px; font-weight: bold; text-transform: uppercase; }
        #mega_upg_btn:hover { background: #2a2210; }
        #mega_upg_panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index: 9000;
          width: 640px; max-width: 96vw; max-height: 92vh; overflow-y: auto; box-sizing: border-box;
          background: #14161c; border: 1px solid #c8a04a; border-radius: 6px; padding: 10px 12px;
          color: #ddd; font-size: 12px; box-shadow: 0 0 24px rgba(0,0,0,.8); text-align: left; }
        #mega_upg_panel .mu-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
        #mega_upg_panel .mu-head b.mu-title { font-size: 15px; color: #e8c66a; }
        #mega_upg_panel .mu-head .mu-sub { margin-left: auto; }
        #mega_upg_panel .mu-x { cursor: pointer; font-size: 18px; padding: 0 6px; color: #aaa; }
        #mega_upg_panel .mu-sec { margin: 8px 0 4px; color: #e8c66a; font-weight: bold; display: flex; align-items: center; gap: 8px; }
        #mega_upg_panel .mu-grid { display: flex; flex-wrap: wrap; gap: 6px; }
        #mega_upg_panel .mu-item { width: 116px; box-sizing: border-box; background: rgba(255,255,255,.05); border: 1px solid #333;
          border-radius: 4px; padding: 5px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 2px; user-select: none; }
        #mega_upg_panel .mu-item.on { border-color: #c8a04a; background: rgba(200,160,74,.14); }
        #mega_upg_panel .mu-item img { width: 40px; height: 40px; }
        #mega_upg_panel .mu-item .mu-name { font-weight: bold; text-align: center; }
        #mega_upg_panel .mu-item .mu-meta { color: #9ab; font-size: 11px; text-align: center; }
        #mega_upg_panel .mu-item .mu-st { font-size: 11px; text-align: center; min-height: 14px; }
        #mega_upg_panel .mu-item input { margin: auto 0 0; pointer-events: none; }
        #mega_upg_panel .mu-opts { display: grid; grid-template-columns: auto 1fr; gap: 5px 8px; align-items: center; }
        #mega_upg_panel select { background: #222; color: #ddd; border: 1px solid #555; padding: 2px 4px; max-width: 100%; }
        #mega_upg_panel label { font-weight: normal; margin: 0 12px 0 0; cursor: pointer; }
        #mega_upg_panel .mu-btn { background: #444; color: #eee; border: 1px solid #666; border-radius: 3px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
        #mega_upg_panel .mu-btn:hover { background: #555; }
        #mega_upg_panel .mu-btn.go { background: #2a7a2a; border-color: #3a9a3a; font-weight: bold; padding: 5px 22px; }
        #mega_upg_panel .mu-btn.halt { background: #a22; border-color: #c44; font-weight: bold; padding: 5px 22px; }
        #mega_upg_panel .mu-btn[disabled] { opacity: .45; cursor: default; }
        #mega_upg_panel .mu-ctl { display: flex; gap: 8px; align-items: center; margin-top: 10px; }
        #mega_upg_panel .mu-log { margin-top: 8px; background: rgba(0,0,0,.35); border-radius: 4px; padding: 5px 7px; max-height: 170px; overflow-y: auto; font-size: 11px; }
        #mega_upg_panel .mu-log:empty { display: none; }
        #mega_upg_panel .mu-sum { margin-top: 4px; padding-top: 4px; border-top: 1px solid #444; font-size: 12px; }
        #mega_upg_panel .mu-pend { background: rgba(170,34,34,.25); border: 1px solid #a22; border-radius: 4px; padding: 6px; margin-bottom: 8px; }
        /* phones: the game lays out at 1600px and is shown at ~0.36 scale - enlarge the panel */
        @media (pointer: coarse) {
          #mega_upg_panel { zoom: 1.5; }
          #mega_upg_panel .mu-item input { width: 18px; height: 18px; }
        }
        #mega_upg_panel .green { color: #5c5; } #mega_upg_panel .red { color: #f66; } #mega_upg_panel .orange { color: #fa4; }
        #mega_upg_panel .grey { color: #999; } #mega_upg_panel .blue { color: #6bf; }
      `;
      document.head.appendChild(style);
    },

    ensureButton() {
      // Mega Class items exist only from reborn 6 up (also re-checked on character switch)
      const eligible = !!(window.GAME && GAME.char_data && GAME.char_data.reborn >= 6);
      const existing = document.getElementById('mega_upg_btn');
      if (!eligible) { if (existing) existing.remove(); return; }
      if (existing) return;
      // next to the equipment set buttons (I / II / +); the page title is not
      // usable - the game's #quick_bar overlays it and swallows clicks
      const anchor = document.getElementById('ekw_sets_buy');
      if (!anchor || !anchor.parentNode) return;
      const btn = document.createElement('button');
      btn.id = 'mega_upg_btn';
      btn.type = 'button';
      btn.textContent = 'Ulepszanie Mega';
      btn.addEventListener('click', () => this.open());
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    },

    async open() {
      if (!this.ready()) { if (window.GAME && GAME.komunikat) GAME.komunikat('Gra nie jest jeszcze gotowa.'); return; }
      this.bindSocket();
      let panel = document.getElementById('mega_upg_panel');
      if (!panel) {
        panel = document.createElement('div');
        panel.id = 'mega_upg_panel';
        panel.innerHTML = '<div class="mu-head"></div><div class="mu-pend-box"></div>' +
          '<div class="mu-sec">Założone <button class="mu-btn" data-act="all">Zaznacz wszystkie</button><button class="mu-btn" data-act="none">Odznacz</button></div><div class="mu-grid mu-worn"></div>' +
          '<div class="mu-sec">Plecak <button class="mu-btn" data-act="scan">Skanuj plecak</button></div><div class="mu-grid mu-bag"></div>' +
          '<div class="mu-sec">Opcje</div><div class="mu-opts"></div>' +
          '<div class="mu-ctl"></div><div class="mu-log"></div>';
        document.body.appendChild(panel);
        panel.addEventListener('click', (e) => this.onClick(e));
        panel.addEventListener('change', (e) => this.onChange(e));
      }
      panel.style.display = 'block';
      if (this.running) { this.renderAll(); return; }

      this.loadSettings();
      this.renderAll();
      const token = ++this._loadToken;
      if (!(await this.loadWorn())) this.log('Nie udało się pobrać założonych przedmiotów.', 'red');
      if (token !== this._loadToken) return;
      // forget bag items that are worn now
      const wornIds = new Set(this.worn.map((w) => w.id));
      this.bag = this.bag.filter((b) => !wornIds.has(b.id));
      this.renderItems();
      if (!(await this.loadLocations())) this.log('Nie udało się pobrać listy teleportów.', 'orange');
      if (token !== this._loadToken) return;
      this.renderOptions();
      this.loadChances(token);
    },

    close() {
      const panel = document.getElementById('mega_upg_panel');
      if (panel) panel.style.display = 'none';
      if (!this.running) this._loadToken++;
    },

    onClick(e) {
      const t = e.target;
      const act = t.getAttribute && t.getAttribute('data-act');
      if (act === 'close') return this.close();
      if (act === 'start') return this.start();
      if (act === 'stop') return this.stop();
      if (act === 'restore') return this.restorePending();
      if (act === 'discard') { this.setPending(null); return this.renderPending(); }
      if (this.running) return;
      if (act === 'scan') return this.scanBag();
      if (act === 'all' || act === 'none') {
        this.worn.forEach((it) => { this.settings.sel[this.key(it)] = act === 'all'; });
        this.saveSettings();
        return this.renderItems();
      }
      const card = t.closest && t.closest('.mu-item');
      if (card) {
        const k = card.getAttribute('data-key');
        this.settings.sel[k] = !this.settings.sel[k];
        this.saveSettings();
        this.renderItems();
      }
    },

    onChange(e) {
      const t = e.target;
      const key = t.getAttribute('data-set');
      if (!key || this.running) return;
      this.settings[key] = t.type === 'checkbox' ? t.checked : t.value;
      this.saveSettings();
      if (key === 'restoreLoc') this.renderOptions();
    },

    log(text, cls) {
      const time = new Date().toLocaleTimeString('pl-PL', { hour12: false });
      this.logLines.push('<div class="' + (cls || '') + '">[' + time + '] ' + esc(text) + '</div>');
      console.log('[MegaUpgrade] ' + text);
      this.renderLog();
    },

    q(sel) {
      const panel = document.getElementById('mega_upg_panel');
      return panel ? panel.querySelector(sel) : null;
    },

    renderAll() {
      this.renderHeader(); this.renderPending(); this.renderItems(); this.renderOptions(); this.renderControls(); this.renderLog();
    },

    renderHeader() {
      const el = this.q('.mu-head');
      if (!el) return;
      const sub = this.substances === null ? '...' : (GAME.dots ? GAME.dots(this.substances) : this.substances);
      el.innerHTML = '<b class="mu-title">Ulepszanie Mega</b>' +
        '<span class="mu-sub"><img src="/gfx/items/0/334/2265.png" style="width:20px;height:20px;vertical-align:middle" /> Substancje: <b class="' + (this.substances === 0 ? 'red' : 'green') + '">' + sub + '</b></span>' +
        '<span class="mu-x" data-act="close">&times;</span>';
    },

    renderPending() {
      const el = this.q('.mu-pend-box');
      if (!el) return;
      const p = this.getPending();
      if (!p || this.running) { el.innerHTML = ''; return; }
      el.innerHTML = '<div class="mu-pend">Poprzedni przebieg został przerwany - stan (przedmiot / karty / lokacja) mógł nie zostać przywrócony. ' +
        '<button class="mu-btn" data-act="restore">Przywróć stan</button> <button class="mu-btn" data-act="discard">Odrzuć</button></div>';
    },

    itemHtml(it) {
      const k = this.key(it);
      const on = !!this.settings.sel[k];
      const st = this.status[k];
      const ch = this.chances[it.id];
      let meta = '+' + (it.upgrade === undefined ? '?' : it.upgrade);
      if (ch !== undefined) meta += ' · ' + ch + '%';
      if (it.bonus) meta += ' · daje +' + it.bonus + '%';
      else if (it.boost > 0) meta += ' · daje szansę';
      return '<div class="mu-item' + (on ? ' on' : '') + '" data-key="' + k + '" data-id="' + it.id + '" title="' + esc(it.name) + '">' +
        '<img src="' + esc(it.pic) + '" /><span class="mu-name">' + esc((window.LNG && LNG['item_slot' + it.slot]) || ('Slot ' + it.slot)) + '</span>' +
        '<span class="mu-meta">' + meta + '</span>' +
        '<span class="mu-st ' + (st ? st.cls : '') + '">' + (st ? esc(st.text) : '') + '</span>' +
        '<input type="checkbox"' + (on ? ' checked' : '') + (this.running ? ' disabled' : '') + ' /></div>';
    },

    renderItems() {
      const w = this.q('.mu-worn'), b = this.q('.mu-bag');
      if (!w || !b || !this.settings) return;
      w.innerHTML = this.worn.length ? this.worn.map((it) => this.itemHtml(it)).join('') : '<span class="grey">Brak założonych przedmiotów Mega.</span>';
      const wornIds = new Set(this.worn.map((x) => x.id));
      const bag = this.bag.filter((it) => it.upgradable !== false && !wornIds.has(it.id));
      b.innerHTML = bag.length ? bag.map((it) => this.itemHtml(it)).join('') : '<span class="grey">Brak danych - kliknij „Skanuj plecak", jeśli chcesz ulepszać też nieubrane przedmioty.</span>';
    },

    renderOptions() {
      const el = this.q('.mu-opts');
      if (!el || !this.settings) return;
      const s = this.settings;
      const dis = this.running ? ' disabled' : '';
      const best = this.locs[0];
      let locOpts = '<option value="auto">Najlepsza dostępna' + (best ? ' (' + esc(best.name) + ' +' + best.val + '%)' : ' (brak lokacji z bonusem)') + '</option>';
      this.locs.forEach((l) => { locOpts += '<option value="' + l.loc + '">' + esc(l.name) + ' (+' + l.val + '%)</option>'; });
      locOpts += '<option value="none">Nie zmieniaj lokacji</option>';
      let cardOpts = '';
      this.cardSetNames().forEach((n) => { cardOpts += '<option value="' + esc(n) + '">' + esc(n) + '</option>'; });
      cardOpts += '<option value="none">Nie zmieniaj kart</option>';
      el.innerHTML =
        '<span>Lokacja:</span><select data-set="loc"' + dis + '>' + locOpts + '</select>' +
        '<span>Zestaw kart:</span><select data-set="cardSet"' + dis + '>' + cardOpts + '</select>' +
        '<span>Przed:</span><span><label><input type="checkbox" data-set="wearBoosters"' + (s.wearBoosters ? ' checked' : '') + dis + ' /> załóż z plecaka przedmioty dające szansę na ulepszenie</label></span>' +
        '<span>Po wszystkim:</span><span>' +
        '<label><input type="checkbox" data-set="restoreEq"' + (s.restoreEq ? ' checked' : '') + dis + ' /> przywróć ekwipunek</label>' +
        '<label><input type="checkbox" data-set="restoreCards"' + (s.restoreCards ? ' checked' : '') + dis + ' /> przywróć karty</label>' +
        '<label><input type="checkbox" data-set="restoreLoc"' + (s.restoreLoc ? ' checked' : '') + dis + ' /> wróć do lokacji</label>' +
        '<label><input type="checkbox" data-set="restorePos"' + (s.restorePos ? ' checked' : '') + (s.restoreLoc && !this.running ? '' : ' disabled') + ' /> wróć na to samo pole</label>' +
        '</span>';
      const locSel = el.querySelector('[data-set="loc"]');
      locSel.value = String(s.loc);
      if (locSel.selectedIndex === -1) locSel.value = 'auto';
      const cardSel = el.querySelector('[data-set="cardSet"]');
      cardSel.value = s.cardSet;
      if (cardSel.selectedIndex === -1) cardSel.value = DEFAULT_CARD_SET;
    },

    renderControls() {
      const el = this.q('.mu-ctl');
      if (!el) return;
      el.innerHTML = this.running
        ? '<button class="mu-btn halt" data-act="stop"' + (this.stopRequested ? ' disabled' : '') + '>Stop</button><span class="blue">' + (this.stopRequested ? 'Zatrzymuję...' : 'Pracuję...') + '</span>'
        : '<button class="mu-btn go" data-act="start">Start</button><span class="grey">Każdy przedmiot można ulepszać raz dziennie.</span>';
    },

    renderLog() {
      const el = this.q('.mu-log');
      if (!el) return;
      el.innerHTML = this.logLines.join('');
      el.scrollTop = el.scrollHeight;
    }
  };

  window.MEGA_UPGRADE = MU;
  MU.init();
})();
