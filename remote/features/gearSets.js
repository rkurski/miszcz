/**
 * ============================================================================
 * GEAR SETS - Własne zestawy: ekwipunek + karty dusz
 * ============================================================================
 *
 * The player dresses up the way he likes (equipment + soul cards), clicks
 * "Zapisz obecny" and gets a named set. One click on a saved set puts on that
 * equipment and those cards again (e.g. "Trening" <-> "Kody").
 *
 * Everything is stored locally (localStorage, per server + character).
 *
 * Reuses the request layer of MEGA_UPGRADE (megaUpgrade.js, must load first):
 * paced + retried requests (server drops anything sent <~500ms after an a:12),
 * put on / take off, soul card switching by card_id + level.
 *
 * Gotchas this module is built around:
 *   - an item instance id CHANGES after every upgrade attempt -> an entry is matched
 *     by instance id first, then by base item id (+ upgrade level) and the stored
 *     id is healed
 *   - soul card instance ids change on every (un)slot -> cards are stored as
 *     card_id + level only
 *   - Kaimetsu (slots 20-22) cannot be taken off through the normal unequip request
 *     (server answers e:0 and changes nothing) -> they are neither saved nor touched
 *
 * ============================================================================
 */

(function () {
  'use strict';
  if (window.GEAR_SETS) return;

  const TAG = '[GearSets]';
  const KAIMETSU = [20, 21, 22];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const GS = {
    data: null,       // { sets: [...], slotPages: {} }
    busy: false,
    logLines: [],

    init() {
      this.injectCSS();
      setInterval(() => this.ensureButton(), 1500);
      console.log(TAG, 'Initialized');
    },

    get MU() { return window.MEGA_UPGRADE; },

    ready() {
      return !!(window.GAME && GAME.socket && GAME.char_id && GAME.char_data && this.MU);
    },

    // ============================================
    // STORAGE
    // ============================================
    storageKey() {
      return 'gear_sets_' + (GAME.server || 0) + '_' + (GAME.char_id || 0);
    },

    load() {
      let d = null;
      try { d = JSON.parse(localStorage.getItem(this.storageKey()) || 'null'); } catch (e) { /* corrupted */ }
      this.data = Object.assign({ sets: [], slotPages: {} }, d || {});
      // inventory tab per slot may already be known to the Mega upgrade module
      try {
        const mu = JSON.parse(localStorage.getItem('mega_upg_' + (GAME.server || 0) + '_' + (GAME.char_id || 0)) || 'null');
        if (mu && mu.slotPages) this.data.slotPages = Object.assign({}, mu.slotPages, this.data.slotPages);
      } catch (e) { /* ignore */ }
    },

    save() {
      try { localStorage.setItem(this.storageKey(), JSON.stringify(this.data)); } catch (e) { /* quota */ }
    },

    // ============================================
    // SNAPSHOT
    // ============================================
    async wornNow() {
      const MU = this.MU;
      const r = await MU.req(Object.assign({ a: 12, used: 1 }, MU.pageArgs()), (x) => x.a === 12 && Array.isArray(x.used));
      return r ? r.used : null;
    },

    entryOf(it) {
      return {
        slot: it.active || it.slot, id: it.id, baseId: it.item_id, upgrade: it.upgrade || 0,
        name: it.nazwa || '', pic: '/gfx/items/' + it.class + '/' + it.type + '/' + it.item_id + '.png'
      };
    },

    async saveCurrent(name, withEq, withCards) {
      if (this.busy || !this.ready()) return;
      name = (name || '').trim();
      if (!name) { this.log('Podaj nazwę zestawu.', 'red'); return; }
      if (!withEq && !withCards) { this.log('Zaznacz, co zapisać: ekwipunek i/lub karty.', 'red'); return; }
      this.busy = true; this.render();
      try {
        const set = { name: name, ts: Date.now(), eq: null, cards: null };
        if (withEq) {
          const used = await this.wornNow();
          if (!used) throw new Error('nie udało się pobrać ekwipunku');
          set.eq = used.map((it) => this.entryOf(it)).filter((e) => KAIMETSU.indexOf(e.slot) === -1).sort((a, b) => a.slot - b.slot);
        }
        if (withCards) {
          const owned = await this.MU.fetchCards();
          if (!owned) throw new Error('nie udało się pobrać kart');
          set.cards = this.MU.slottedCards(owned).sort((a, b) => a.slot - b.slot).map((c) => ({ card_id: c.card_id, level: c.level }));
        }
        const idx = this.data.sets.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
        if (idx !== -1) this.data.sets[idx] = set; else this.data.sets.push(set);
        this.save();
        this.log('Zapisano zestaw „' + name + '": ' +
          [set.eq ? set.eq.length + ' przedm.' : null, set.cards ? set.cards.length + ' kart' : null].filter(Boolean).join(', ') + '.', 'green');
      } catch (e) {
        this.log('Nie zapisano: ' + e.message, 'red');
      }
      this.busy = false; this.render();
    },

    remove(i) {
      if (this.busy) return;
      const s = this.data.sets[i];
      if (!s) return;
      this.data.sets.splice(i, 1);
      this.save();
      this.log('Usunięto zestaw „' + s.name + '".');
      this.render();
    },

    // ============================================
    // APPLY
    // ============================================
    /** One equip attempt. @returns {Promise<object[]|null>} new worn list, null when refused */
    async equip(iid) {
      const MU = this.MU;
      const r = await MU.req(Object.assign({ a: 12, type: 5, iid: iid }, MU.pageArgs()), MU.m12(5));
      return (r && !r.e && Array.isArray(r.used) && r.used.some((u) => u.id === iid)) ? r.used : null;
    },

    async unequip(slot) {
      const MU = this.MU;
      const r = await MU.req(Object.assign({ a: 12, type: 4, slot: slot }, MU.pageArgs()), MU.m12(4));
      return (r && !r.e && Array.isArray(r.used)) ? r.used : null;
    },

    /** Find the saved item in the bag by base id (instance id changed, e.g. after an upgrade). */
    async locate(entry, wornIds) {
      const MU = this.MU;
      const slotType = entry.slot;
      let best = null, bestPage;
      const better = (a, b) => {
        if (!b) return true;
        const ea = a.upgrade === entry.upgrade, eb = b.upgrade === entry.upgrade; // prefer the saved level,
        if (ea !== eb) return ea;
        if (a.upgrade !== b.upgrade) return a.upgrade > b.upgrade;                // then the highest,
        return a.id > b.id;                                                       // then the newest instance
      };
      const check = (it, p) => {
        if (it.slot > 0 && p !== undefined && this.data.slotPages[it.slot] === undefined) this.data.slotPages[it.slot] = p; // learn tabs on the way
        if (it.item_id !== entry.baseId || !(it.slot > 0) || wornIds.has(it.id)) return;
        if (better(it, best)) { best = it; bestPage = p; }
      };
      const hinted = this.data.slotPages[slotType];
      if (hinted !== undefined) await MU.eachBagItem([hinted], check);
      if (!best) await MU.eachBagItem(MU.bagPages().filter((p) => p !== hinted), (it, p) => { check(it, p); return best ? false : undefined; });
      if (best && bestPage !== undefined) this.data.slotPages[slotType] = bestPage;
      return best;
    },

    sameItem(worn, entry) {
      return !!worn && (worn.id === entry.id || (worn.item_id === entry.baseId && (worn.upgrade || 0) >= entry.upgrade));
    },

    async applyEquipment(set, report) {
      let used = await this.wornNow();
      if (!used) { report.errors.push('nie udało się pobrać ekwipunku'); return; }
      const slotOf = (u) => u.active || u.slot;
      const origPage = this.MU.pageArgs();
      let searched = false;

      const wearEntry = async (entry) => {
        // a missing instance gets no reply at all - ask the (cooldown-free) tooltip first
        // instead of waiting for an equip request to time out
        const alive = await this.MU.req({ a: 122, type: 2, iid: entry.id }, (x) => x.a === 122 && x.item && x.item.id == entry.id, { timeout: 700, retries: 1 });
        let res = alive ? await this.equip(entry.id) : null;
        if (!res) {
          searched = true;
          const found = await this.locate(entry, new Set(used.map((u) => u.id)));
          if (!found) { report.missing.push(entry.name || ('slot ' + entry.slot)); return; }
          res = await this.equip(found.id);
          if (!res) { report.errors.push('nie założono: ' + (entry.name || ('slot ' + entry.slot))); return; }
          entry.id = found.id; entry.upgrade = found.upgrade; // heal the stored instance
        }
        used = res;
        report.changed++;
      };

      // --- regular slots: equipping swaps whatever is there
      for (const entry of set.eq.filter((e) => KAIMETSU.indexOf(e.slot) === -1)) {
        if (this.sameItem(used.find((u) => slotOf(u) === entry.slot), entry)) continue;
        await wearEntry(entry);
      }

      // --- slots that were empty when the set was saved
      const savedSlots = new Set(set.eq.map((e) => e.slot));
      for (const u of used.slice()) {
        const s = slotOf(u);
        if (savedSlots.has(s) || KAIMETSU.indexOf(s) !== -1) continue;
        const res = await this.unequip(s);
        if (res && !res.some((x) => x.id === u.id)) { used = res; report.changed++; }
        else report.errors.push('nie zdjęto: ' + (u.nazwa || ('slot ' + s)));
      }

      if (searched) { try { await this.MU.showPage(origPage); } catch (e) { /* cosmetic */ } }
      this.save(); // healed ids / learnt pages
    },

    async applyCards(set, report) {
      const MU = this.MU;
      const owned = await MU.fetchCards();
      if (!owned) { report.errors.push('nie udało się pobrać kart'); return; }
      const before = MU.slottedCards(owned).map((c) => c.card_id).sort().join();
      const n = await MU.applyCards(set.cards.map((c) => ({ card_id: c.card_id, level: c.level })));
      if (n < 0) { report.errors.push('nie udało się zmienić kart'); return; }
      const after = MU.slottedCards((await MU.fetchCards()) || []).map((c) => c.card_id).sort().join();
      if (before !== after) report.cardsChanged = true;
      const names = (window.GAME && GAME.card_data && GAME.card_data.cards) || {};
      const have = after.split(',');
      set.cards.forEach((c) => { if (have.indexOf(String(c.card_id)) === -1) report.missing.push('karta ' + ((names[c.card_id] || {}).name || c.card_id)); });
    },

    async apply(i) {
      const set = this.data.sets[i];
      if (!set || this.busy || !this.ready()) return;
      if (this.MU.running) { this.log('Trwa ulepszanie Mega - poczekaj, aż się skończy.', 'red'); return; }
      if (window.AFO_SOUL_CARD_SETS && AFO_SOUL_CARD_SETS.isSwitching) { this.log('Trwa zmiana zestawu kart - spróbuj za chwilę.', 'red'); return; }
      this.busy = true; this.render();
      this.log('Zakładam zestaw „' + set.name + '"...');
      const report = { changed: 0, cardsChanged: false, missing: [], errors: [] };
      const t0 = Date.now();
      try {
        if (set.eq) await this.applyEquipment(set, report);
        if (set.cards) await this.applyCards(set, report);
      } catch (e) {
        console.error(TAG, e);
        report.errors.push('wyjątek: ' + e.message);
      }
      const parts = [];
      if (set.eq) parts.push(report.changed ? 'ekwipunek: ' + report.changed + ' zmian' : 'ekwipunek bez zmian');
      if (set.cards) parts.push(report.cardsChanged ? 'karty zmienione' : 'karty bez zmian');
      const ok = !report.missing.length && !report.errors.length;
      this.log('„' + set.name + '": ' + parts.join(', ') + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s).', ok ? 'green' : 'orange');
      if (report.missing.length) this.log('Nie znaleziono: ' + report.missing.join(', '), 'red');
      if (report.errors.length) this.log('Błędy: ' + report.errors.join('; '), 'red');
      this.busy = false; this.render();
    },

    // ============================================
    // UI
    // ============================================
    injectCSS() {
      if (document.getElementById('gear-sets-css')) return;
      const style = document.createElement('style');
      style.id = 'gear-sets-css';
      style.textContent = `
        #gear_sets_btn { float: left; position: relative; top: -30px; z-index: 5; height: 21px; line-height: 19px; margin: 5px 0 0 8px;
          padding: 0 9px; white-space: nowrap; cursor: pointer; background: #111; border: 1px solid #6bf; border-radius: 2px;
          color: #9cf; font-size: 11px; font-weight: bold; text-transform: uppercase; }
        #gear_sets_btn:hover { background: #10202a; }
        #gear_sets_panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index: 9000;
          width: 520px; max-width: 96vw; max-height: 92vh; overflow-y: auto; box-sizing: border-box;
          background: #14161c; border: 1px solid #6bf; border-radius: 6px; padding: 10px 12px;
          color: #ddd; font-size: 12px; box-shadow: 0 0 24px rgba(0,0,0,.8); text-align: left; }
        #gear_sets_panel .gs-head { display: flex; align-items: center; margin-bottom: 8px; }
        #gear_sets_panel .gs-head b { font-size: 15px; color: #9cf; }
        #gear_sets_panel .gs-x { margin-left: auto; cursor: pointer; font-size: 18px; padding: 0 6px; color: #aaa; }
        #gear_sets_panel .gs-set { display: flex; align-items: center; gap: 8px; background: rgba(255,255,255,.05); border: 1px solid #333;
          border-radius: 4px; padding: 6px 8px; margin-bottom: 6px; }
        #gear_sets_panel .gs-set .gs-name { font-weight: bold; font-size: 13px; }
        #gear_sets_panel .gs-set .gs-meta { color: #9ab; font-size: 11px; }
        #gear_sets_panel .gs-set .gs-info { flex: 1; min-width: 0; }
        #gear_sets_panel .gs-icons { display: flex; flex-wrap: wrap; gap: 2px; margin-top: 3px; }
        #gear_sets_panel .gs-icons img { width: 20px; height: 20px; }
        #gear_sets_panel .gs-btn { background: #444; color: #eee; border: 1px solid #666; border-radius: 3px; padding: 3px 10px; cursor: pointer; font-size: 12px; white-space: nowrap; }
        #gear_sets_panel .gs-btn:hover { background: #555; }
        #gear_sets_panel .gs-btn.go { background: #2a7a2a; border-color: #3a9a3a; font-weight: bold; }
        #gear_sets_panel .gs-btn.del { background: #5a2222; border-color: #844; }
        #gear_sets_panel .gs-btn[disabled] { opacity: .45; cursor: default; }
        #gear_sets_panel .gs-new { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; padding-top: 8px; border-top: 1px solid #333; }
        #gear_sets_panel .gs-new input[type=text] { flex: 1; min-width: 120px; background: #222; color: #ddd; border: 1px solid #555; padding: 3px 6px; }
        #gear_sets_panel label { font-weight: normal; margin: 0; cursor: pointer; }
        #gear_sets_panel .gs-log { margin-top: 8px; background: rgba(0,0,0,.35); border-radius: 4px; padding: 5px 7px; max-height: 120px; overflow-y: auto; font-size: 11px; }
        #gear_sets_panel .gs-log:empty { display: none; }
        #gear_sets_panel .green { color: #5c5; } #gear_sets_panel .red { color: #f66; } #gear_sets_panel .orange { color: #fa4; } #gear_sets_panel .grey { color: #999; }
        @media (pointer: coarse) { #gear_sets_panel { zoom: 1.5; } }
      `;
      document.head.appendChild(style);
    },

    ensureButton() {
      if (document.getElementById('gear_sets_btn')) return;
      const anchor = document.getElementById('ekw_sets_buy');
      if (!anchor || !anchor.parentNode) return;
      const btn = document.createElement('button');
      btn.id = 'gear_sets_btn';
      btn.type = 'button';
      btn.textContent = 'Zestawy';
      btn.addEventListener('click', () => this.open());
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    },

    open() {
      if (!this.ready()) { if (window.GAME && GAME.komunikat) GAME.komunikat('Gra nie jest jeszcze gotowa.'); return; }
      this.MU.bindSocket();
      let panel = document.getElementById('gear_sets_panel');
      if (!panel) {
        panel = document.createElement('div');
        panel.id = 'gear_sets_panel';
        panel.innerHTML = '<div class="gs-head"><b>Zestawy (ekwipunek + karty)</b><span class="gs-x" data-act="close">&times;</span></div>' +
          '<div class="gs-list"></div>' +
          '<div class="gs-new"><input type="text" class="gs-name-in" maxlength="24" placeholder="nazwa, np. Trening" />' +
          '<label><input type="checkbox" class="gs-eq" checked /> ekwipunek</label>' +
          '<label><input type="checkbox" class="gs-cards" checked /> karty</label>' +
          '<button class="gs-btn" data-act="save">Zapisz obecny</button></div>' +
          '<div class="gs-log"></div>';
        document.body.appendChild(panel);
        panel.addEventListener('click', (e) => this.onClick(e));
      }
      panel.style.display = 'block';
      if (!this.busy) this.load();
      this.render();
    },

    onClick(e) {
      const t = e.target;
      const act = t.getAttribute && t.getAttribute('data-act');
      if (!act) return;
      const panel = document.getElementById('gear_sets_panel');
      if (act === 'close') { panel.style.display = 'none'; return; }
      if (this.busy) return;
      const i = parseInt(t.getAttribute('data-i'), 10);
      if (act === 'apply') return this.apply(i);
      if (act === 'del') return this.remove(i);
      if (act === 'overwrite') {
        const s = this.data.sets[i];
        return s && this.saveCurrent(s.name, !!s.eq, !!s.cards);
      }
      if (act === 'save') {
        return this.saveCurrent(panel.querySelector('.gs-name-in').value, panel.querySelector('.gs-eq').checked, panel.querySelector('.gs-cards').checked);
      }
    },

    log(text, cls) {
      const time = new Date().toLocaleTimeString('pl-PL', { hour12: false });
      this.logLines.push('<div class="' + (cls || '') + '">[' + time + '] ' + esc(text) + '</div>');
      if (this.logLines.length > 40) this.logLines.shift();
      console.log(TAG, text);
      this.render();
    },

    render() {
      const panel = document.getElementById('gear_sets_panel');
      if (!panel || !this.data) return;
      const dis = this.busy ? ' disabled' : '';
      const cards = (window.GAME && GAME.card_data && GAME.card_data.cards) || {};
      const list = panel.querySelector('.gs-list');
      list.innerHTML = this.data.sets.length ? this.data.sets.map((s, i) => {
        const meta = [s.eq ? s.eq.length + ' przedm.' : null, s.cards ? s.cards.length + ' kart' : null].filter(Boolean).join(' · ');
        const icons = (s.eq || []).map((e) => '<img src="' + esc(e.pic) + '" title="' + esc(e.name + (e.upgrade ? ' +' + e.upgrade : '')) + '" />').join('') +
          (s.cards || []).map((c) => '<img src="/gfx/cards/' + c.card_id + '.png" title="' + esc(((cards[c.card_id] || {}).name || 'karta') + ' (poz. ' + c.level + ')') + '" />').join('');
        return '<div class="gs-set"><div class="gs-info"><span class="gs-name">' + esc(s.name) + '</span> <span class="gs-meta">' + meta + '</span>' +
          '<div class="gs-icons">' + icons + '</div></div>' +
          '<button class="gs-btn go" data-act="apply" data-i="' + i + '"' + dis + '>Załóż</button>' +
          '<button class="gs-btn" data-act="overwrite" data-i="' + i + '" title="Nadpisz tym, co masz teraz na sobie"' + dis + '>Nadpisz</button>' +
          '<button class="gs-btn del" data-act="del" data-i="' + i + '"' + dis + '>Usuń</button></div>';
      }).join('') : '<div class="grey">Brak zestawów. Ubierz się tak, jak chcesz (ekwipunek i karty), wpisz nazwę i kliknij „Zapisz obecny".</div>';
      const saveBtn = panel.querySelector('[data-act="save"]');
      if (saveBtn) saveBtn.disabled = this.busy;
      const log = panel.querySelector('.gs-log');
      log.innerHTML = this.logLines.join('');
      log.scrollTop = log.scrollHeight;
    }
  };

  window.GEAR_SETS = GS;
  GS.init();
})();
