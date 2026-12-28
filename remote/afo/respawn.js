/**
 * ============================================================================
 * AFO - Respawn/PVM Module
 * ============================================================================
 * 
 * RESP system - auto-fighting mobs on spawn, senzu management, bless checking.
 * Uses the global RESP state object from afo/state.js
 * 
 * ============================================================================
 */

const AFO_RESP = {

  // Item data from items.json (loaded on init, fallback to inline if not loaded)
  itemData: null,

  // ============================================
  // MAIN RESPAWN LOOP
  // ============================================

  check() {
    let imp = $("#leader_player").find("[data-option=show_player]").attr("data-char_id");
    let emp = GAME.char_data.empire;
    let buff = $(".emp_buff .pull-right").find("button").attr("data-option") == "activate_emp_buff";
    let buff_id = $(".emp_buff .pull-right").find("button").attr("data-buff");
    let who_win = $("#gne_satus").text().includes("ZŁO");
    let abut = $("#clan_buffs").find(`button[data-option="activate_war_buff"]`);
    let isDisabled = $("#clan_buffs").find(`button[data-option="activate_war_buff"]`).parents("tr").hasClass("disabled");

    if (GAME.char_data.pr <= this.min_pa()) {
      this.useSenzu();
      return true;
    } else if (RESP.checkOST && $("#doubler_bar").css("display") === "none") {
      GAME.socket.emit('ga', { a: 12, type: 14, iid: GAME.quick_opts.sub[RESP.jaka].id, page: GAME.ekw_page, am: 1 });
      return true;
    } else if (RESP.checkOST && $('#doubler_status').text() <= '00:00:03') {
      return true;
    } else if ((!RESP.checkOST && RESP.checkOST_timer <= GAME.getTime()) || (RESP.jaka == 1 && RESP.checkOST_timer <= GAME.getTime())) {
      RESP.checkOST_timer = GAME.getTime() + 60;
      return true;
    } else if (RESP.checkSSJ && GAME.quick_opts.ssj && $("#ssj_bar").css("display") === "none") {
      GAME.socket.emit('ga', { a: 18, type: 5, tech_id: GAME.quick_opts.ssj[0] });
      return true;
    } else if ($('#ssj_status').text() == "--:--:--" && GAME.quick_opts.ssj) {
      // FIX: Check '--:--:--' BEFORE time comparison (like PVP) and use setTimeout
      setTimeout(() => {
        GAME.socket.emit('ga', { a: 18, type: 6 });
      }, 1500);
      return true;
    } else if (RESP.checkSSJ && $('#ssj_status').text() <= '00:00:03' && GAME.quick_opts.ssj) {
      return true;
    } else if ($("#train_uptime").find('.timer').length == 0 && !GAME.is_training && RESP.code) {
      GAME.socket.emit('ga', { a: 8, type: 2, stat: 1, duration: 1 });
      if (RESP.codeTP) {
        setTimeout(() => { GAME.socket.emit('ga', { a: 8, type: 5, multi: ':checked', apud: 'vzaaa' }); }, 1600);
      } else {
        setTimeout(() => { GAME.socket.emit('ga', { a: 8, type: 5, apud: 'vzaaa' }); }, 1600);
      }
      return true;
    } else if (GAME.is_training && $("#train_uptime").find('.timer').length == 0 && RESP.code) {
      if (RESP.codeTP) {
        setTimeout(() => { GAME.socket.emit('ga', { a: 8, type: 5, multi: ':checked', apud: 'vzaaa' }); }, 1600);
      } else {
        setTimeout(() => { GAME.socket.emit('ga', { a: 8, type: 5, apud: 'vzaaa' }); }, 1600);
      }
      return true;
    } else if (GAME.is_training && $("#train_uptime").find('.timer').length == 1 && RESP.code) {
      GAME.socket.emit('ga', { a: 8, type: 3 });
      return true;
    } else if (GAME.is_training && RESP.code) {
      GAME.socket.emit('ga', { a: 8, type: 3 });
      return true;
    } else if (imp == GAME.char_id && RESP.buff_imp && buff && buff_id < 4) {
      GAME.socket.emit('ga', { a: 50, type: 6, buff: buff_id });
      return true;
    } else if (imp == GAME.char_id && RESP.buff_imp && buff && buff_id < 7 && ((emp == 1 || emp == 3) && who_win)) {
      GAME.socket.emit('ga', { a: 50, type: 6, buff: buff_id });
      return true;
    } else if (imp == GAME.char_id && RESP.buff_imp && buff && buff_id < 7 && ((emp == 2 || emp == 4) && !who_win)) {
      GAME.socket.emit('ga', { a: 50, type: 6, buff: buff_id });
      return true;
    } else if ((RESP.buff_clan || RESP.buff_imp) && $("#server_time").text() > '00:05:00' && $("#server_time").text() < '01:00:00' && typeof RESP.loaded == 'undefined') {
      RESP.loaded = true;
      setTimeout(() => { GAME.socket.emit('ga', { a: 50, type: 0, empire: GAME.char_data.empire }); }, 300);
      setTimeout(() => { GAME.emitOrder({ a: 39, type: 0 }); }, 600);
      setTimeout(() => { GAME.emitOrder({ a: 39, type: 23 }); }, 900);
      return true;
    } else if (RESP.buff_clan && GAME.klan_data != undefined && abut.length && !isDisabled) {
      $(" .newBtn.activate_all_clan_buffs").click();
      return true;
    }
    return false;
  },

  min_pa() {
    if (GAME.char_data.doubler_rate && GAME.char_data.doubler_rate > 19) {
      let cal_sub = GAME.char_data.doubler_rate;
      let spawner = GAME.spawner[0];
      return cal_sub * this.MF() + parseInt(spawner);
    } else {
      return parseInt(GAME.spawner[0]);
    }
  },

  action() {
    // Throttled diagnostic logs — only first 5 calls per ON, set in bindHandlers.
    if (RESP._actionCallCount === undefined) RESP._actionCallCount = 0;
    RESP._actionCallCount++;
    if (RESP._actionCallCount <= 5) {
      console.log('[AFO_RESP:action]', {
        call: RESP._actionCallCount,
        stop: RESP.stop,
        is_loading: GAME.is_loading,
        field_mobs: !!GAME.field_mobs,
        x: GAME.char_data?.x, y: GAME.char_data?.y
      });
    }
    this.watchKumulacja();
    if (!RESP.stop && RESP._kumFixing) { setTimeout(() => this.action(), 250); return; }
    // Multi-fight mode: wait for the next slot first, so check() below sees fresh PA/SSJ state
    if (!RESP.stop && RESP.multifight) {
      const left = (RESP._lastCycle || 0) + this.cyclePeriod() - Date.now();
      if (left > 0) { setTimeout(() => this.action(), left); return; }
    }
    if (!RESP.stop && RESP.questStop && RESP.questId) {
      if (this.checkQuestStop() || this.questPauseTick()) return;
    }
    if (!RESP.stop) {
      if (!this.check() && !this.check_bless()) {
        if (RESP.multifight) {
          this.cycle();
          this.action();
          return;
        }
        setTimeout(() => {
          if (this.MF() > 0) {
            this.fight();
          } else {
            this.go();
          }
        }, RESP.wait);
      } else {
        setTimeout(() => {
          this.action();
          kom_clear();
        }, 1700);
      }
    } else if (RESP._actionCallCount <= 5) {
      console.warn('[AFO_RESP:action] silent exit — RESP.stop=true');
    }
  },

  // ============================================
  // KUMULACJA GUARD - error 199 "Najpierw zaczekaj na przeliczenie kumulacji..."
  // ============================================
  // After a badly timed restart the server can refuse every fight with e:199 until the
  // character changes location. Fix: use the Prywatna Planeta toggle (hotkey 2,
  // {a:15,type:13}) twice - it leaves and comes back to the same field. Toggling again
  // too early is refused with e:78 (~3.5s cooldown), hence the wait and the retries.
  // RESP stays ON meanwhile (action() only holds fire), so turning it off cancels the fix.

  KUM_MIN_ERRORS: 5,
  KUM_MIN_MS: 4000,            // errors must last this long with no successful fight
  KUM_HOP_WAIT_MS: 5000,
  KUM_RETRY_GAP_MS: 60000,     // grows with every failed fix, up to 5 min

  watchKumulacja() {
    if (RESP._kumSocket === GAME.socket) return;
    RESP._kumSocket = GAME.socket;
    GAME.socket.on('gr', (res) => {
      if (!res) return;
      if (res.a === 7 && res.result) { RESP._kumErrors = 0; RESP._kumFixes = 0; return; }
      if (parseInt(res.e) !== 199 && parseInt(res.me) !== 199) return;
      if (RESP.stop || RESP._kumFixing) return;
      const now = Date.now();
      if (!RESP._kumErrors || now - RESP._kumLast > 10000) { RESP._kumErrors = 0; RESP._kumSince = now; }
      RESP._kumErrors++;
      RESP._kumLast = now;
      if (RESP._kumErrors < this.KUM_MIN_ERRORS || now - RESP._kumSince < this.KUM_MIN_MS) return;
      if (now < (RESP._kumNextFix || 0)) return;
      this.fixKumulacja();
    });
  },

  async fixKumulacja() {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const where = () => [GAME.char_data.loc, GAME.char_data.x, GAME.char_data.y].map(Number).join('_');
    const loc = () => Number(GAME.char_data.loc);
    // Toggle the planet until arrived() - retries cover the cooldown and lost requests
    const hop = async (arrived) => {
      for (let i = 0; i < 20 && !RESP.stop; i++) {
        GAME.socket.emit('ga', { a: 15, type: 13 });
        for (let t = 0; t < 15; t++) { await sleep(100); if (arrived()) return true; }
      }
      return false;
    };

    RESP._kumFixes = (RESP._kumFixes || 0) + 1;
    RESP._kumNextFix = Date.now() + Math.min(300000, this.KUM_RETRY_GAP_MS * RESP._kumFixes);
    if (!GAME.quick_opts || !GAME.quick_opts.private_planet) {
      console.warn('[AFO_RESP] Kumulacja stuck (e:199), but there is no Prywatna Planeta to reset it');
      return;
    }

    const home = where(), homeLoc = loc();
    console.warn('[AFO_RESP] Kumulacja stuck (e:199) - resetting via Prywatna Planeta, field ' + home);
    RESP._kumFixing = true;
    try {
      await sleep(500); // let in-flight fights settle
      let back = false;
      if (await hop(() => loc() !== homeLoc)) {
        await sleep(this.KUM_HOP_WAIT_MS);
        back = !RESP.stop && await hop(() => loc() === homeLoc);
        await sleep(1500); // field data
      }
      kom_clear();
      if (RESP.stop) return; // turned off by the user or another module
      if (where() === home) {
        RESP.loc = GAME.char_data.loc;
        console.log('[AFO_RESP] Kumulacja reset done, resuming PvM');
      } else {
        $('#resp_Panel .resp_resp').click(); // never fight on a wrong field
        console.warn('[AFO_RESP] Kumulacja reset: expected field ' + home + ', got ' + where() + ', back=' + back);
        GAME.komunikat('Reset kumulacji: nie udało się wrócić na pole - PvM zatrzymane.');
      }
    } finally {
      RESP._kumErrors = 0;
      RESP._kumFixing = false;
    }
  },

  // ============================================
  // MULTI-FIGHT CYCLE (spawn + multi-fight in one shot)
  // ============================================
  // MEASURED server rules (s20, client 2.9.11). Rejections are silent (bare echo):
  //  - spawn (a:444) after an accepted spawn: 500ms cooldown
  //  - spawn or single fight (a:7) after a fight: ~100ms cooldown
  //  - multi-fight (a:13) is never blocked, and even on an empty field it replaces
  //    the 500ms spawn cooldown with the ~100ms one
  // So every cycle sends a spawn immediately followed by a multi-fight. Going below
  // ~100ms is much SLOWER: the spawn is rejected, but the multi-fight still restarts
  // the cooldown, so every following spawn is rejected too.
  // Rewards of multi-fights pile up on the server; the game collects them by itself
  // 1.5s after the last fight (GAME.requestCumuRewards), so nothing to do here.

  CYCLE_MIN_MS: 106,
  CYCLE_START_MS: 108,
  CYCLE_MAX_MS: 160,

  cyclePeriod() {
    return RESP._cycleMs || this.CYCLE_START_MS;
  },

  /** Adapt the period to network jitter: back off on a rejected spawn, creep back on success. */
  watchSpawns() {
    if (RESP._cycleSocket === GAME.socket) return;
    RESP._cycleSocket = GAME.socket;
    GAME.socket.on('gr', (res) => {
      if (!res || RESP.stop || !RESP.multifight) return;
      if (res.a === 444) RESP._cycleMs = Math.min(this.CYCLE_MAX_MS, this.cyclePeriod() + 3);
      else if (res.a === 602) {
        const p = this.cyclePeriod();
        RESP._cycleMs = Math.max(this.CYCLE_MIN_MS, p - (p > this.CYCLE_START_MS ? 1 : 0.1));
      }
    });
  },

  /** True when a selected rank on the field still has to be beaten one by one (a:7). */
  needsSingle() {
    const ma = GAME.map_options.ma, mf = GAME.field_mf || [];
    return (GAME.field_mobs || []).some((mob, i) => mob.ranks &&
      ma.some((on, r) => on === 1 && mob.ranks[r] > 0 && mf[i] < r));
  },

  /** Index of the mob type with the most mobs that multi-fight can take. */
  multiTarget() {
    const ma = GAME.map_options.ma, mf = GAME.field_mf || [];
    let best = 0, most = 0;
    (GAME.field_mobs || []).forEach((mob, i) => {
      let n = 0;
      if (mob.ranks) ma.forEach((on, r) => { if (on === 1 && r <= mf[i]) n += parseInt(mob.ranks[r]) || 0; });
      if (n > most) { most = n; best = i; }
    });
    return best;
  },

  cycle() {
    RESP._lastCycle = Date.now();
    if (!GAME.socket.connected) return; // socket.io would queue the emits and flush them all at once
    this.watchSpawns();

    if (RESP.reload) {
      setTimeout(() => { GAME.maploaded = false; GAME.prepareMap(); }, 300);
      RESP.reload = false;
    }

    // Never two single fights in a row: the spawn response is what refreshes field_mf
    if (!RESP._lastSingle && this.needsSingle()) {
      RESP._lastSingle = true;
      GAME.socket.emit('ga', { a: 7, order: 2, quick: 1, fo: GAME.map_options.ma });
      return;
    }
    RESP._lastSingle = false;
    GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: GAME.spawner[1] });
    GAME.socket.emit('ga', { a: 13, mob_num: this.multiTarget(), fo: GAME.map_options.ma });
  },

  fight() {
    // OPTIMIZATION: Wait if game is loading (controlled by flag)
    if (RESP.useLoadingCheck && (GAME.is_loading || $("#loader").is(":visible"))) {
      window.setTimeout(() => this.fight(), 30);
      return;
    }

    if (RESP.reload) {
      setTimeout(() => { GAME.maploaded = false; GAME.prepareMap(); }, 300);
      RESP.reload = false;
    }

    let fm = GAME.field_mobs;
    let fmf = GAME.field_mf;
    let fmi = GAME.field_mob_id;

    // OPTIMIZATION: Debouncing - skip if emitting too fast
    if (RESP.useDebouncing) {
      const now = Date.now();
      if (now - RESP.lastEmitTime < RESP.minEmitInterval) {
        // Too soon, wait a bit and retry
        window.setTimeout(() => this.fight(), RESP.minEmitInterval - (now - RESP.lastEmitTime));
        return;
      }
      RESP.lastEmitTime = now;
    }

    if ((this.MF() > 0 && fmf[fmi - 1] < 0) && fm[fmi - 1].ranks[0] ||
      (this.MF() > 0 && fmf[fmi - 1] < 1 && fm[fmi - 1].ranks[1]) ||
      (this.MF() > 0 && fmf[fmi - 1] < 2 && fm[fmi - 1].ranks[2]) ||
      (this.MF() > 0 && fmf[fmi - 1] < 3 && fm[fmi - 1].ranks[3]) ||
      (this.MF() > 0 && fmf[fmi - 1] < 4 && fm[fmi - 1].ranks[4]) ||
      (this.MF() > 0 && fmf[fmi - 1] < 5 && fm[fmi - 1].ranks[5]) ||
      !RESP.multifight) {
      GAME.socket.emit('ga', { a: 7, order: 2, quick: 1, fo: GAME.map_options.ma });
    } else if (this.MF2() > 0) {
      GAME.socket.emit('ga', { a: 13, mob_num: fmi, fo: GAME.map_options.ma });
    } else {
      GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: GAME.spawner[1] });
    }

    // OPTIMIZATION: Wait for response before continuing (controlled by flag)
    if (RESP.useLoadingCheck) {
      this.waitForResponse(() => this.action());
    } else {
      this.action();  // Original behavior
    }
  },

  /**
   * Wait for game to finish processing before executing callback
   */
  waitForResponse(callback) {
    if (GAME.is_loading) {
      setTimeout(() => this.waitForResponse(callback), 20);
    } else {
      callback();
    }
  },

  reload_map() {
    RESP.reload = true;
  },

  MF() {
    let r = 0;
    if (GAME.field_mobs) {
      for (let i = 0; i < GAME.map_options.ma.length; i++) {
        if (GAME.map_options.ma[i] === 1) {
          r += parseInt(GAME.field_mobs[0].ranks[i]);
          if (GAME.field_mobs[1]) r += parseInt(GAME.field_mobs[1].ranks[i]);
          if (GAME.field_mobs[2]) r += parseInt(GAME.field_mobs[2].ranks[i]);
          if (GAME.field_mobs[3]) r += parseInt(GAME.field_mobs[3].ranks[i]);
        }
      }
    }
    return r;
  },

  MF2() {
    let r = 0;
    for (let i = 0; i < GAME.map_options.ma.length; i++) {
      if (GAME.field_mob_id < GAME.field_mobs.length && "ranks" in GAME.field_mobs[GAME.field_mob_id] && GAME.map_options.ma[i] === 1) {
        r += parseInt(GAME.field_mobs[GAME.field_mob_id].ranks[i]);
      }
    }
    return r;
  },

  go() {
    // OPTIMIZATION: Wait if game is loading (controlled by flag)
    if (RESP.useLoadingCheck && (GAME.is_loading || $("#loader").is(":visible"))) {
      window.setTimeout(() => this.go(), 30);
      return;
    }

    // OPTIMIZATION: Debouncing - skip if emitting too fast
    if (RESP.useDebouncing) {
      const now = Date.now();
      if (now - RESP.lastEmitTime < RESP.minEmitInterval) {
        window.setTimeout(() => this.go(), RESP.minEmitInterval - (now - RESP.lastEmitTime));
        return;
      }
      RESP.lastEmitTime = now;
    }

    GAME.socket.emit('ga', { a: 444, max: GAME.spawner[0], ignore: GAME.spawner[1] });

    // OPTIMIZATION: Wait for response before continuing (controlled by flag)
    if (RESP.useLoadingCheck) {
      this.waitForResponse(() => this.action());
    } else {
      this.action();  // Original behavior
    }
  },

  // ============================================
  // BLESS CHECKING
  // ============================================

  check_bless() {
    // Use items.json data if loaded, otherwise fallback to inline
    const blessItems = this.itemData?.blessItems || {
      1: { base: 1801, buff: 100 },
      2: { base: 1628, buff: 53 },
      3: { base: 1630, buff: 55 },
      4: { base: 1796, buff: 96 },
      5: { base: 1794, buff: 94 },
      6: { base: 1792, buff: 92 },
      7: { base: 1790, buff: 90 },
      8: { base: 1745, buff: 74 },
      9: { base: 1608, buff: 52 },
      10: { base: 1559, buff: 50 },
      11: { base: 1795, buff: 95 },
      12: { base: 1793, buff: 93 },
      13: { base: 1753, buff: 82 },
      14: { base: 1752, buff: 81 },
      15: { base: 1751, buff: 80 },
      16: { base: 1742, buff: 71 },
      17: { base: 1747, buff: 76 },
      18: { base: 1746, buff: 75 }
    };

    if (GAME.ekw_page != 10) {
      GAME.ekw_page = 10;
      GAME.socket.emit('ga', { a: 12, page: 10, used: 1 });
      return true;
    }

    // Check bless items 1-18
    for (let i = 1; i <= 18; i++) {
      let item = blessItems[i];
      let itemId = $(`#ekw_page_items`).find(`div[data-base_item_id=${item.base}]`).attr("data-item_id");
      let hasBuff = $(`#char_buffs`).find(`[data-buff=${item.buff}]`).length == 1;
      let buffExpiring = $(`#char_buffs`).find(`[data-buff=${item.buff}]`).find(".timer").text() <= '00:00:04';

      let needsBless = i <= 10 ? RESP.bless : true;

      if ((!hasBuff || buffExpiring) && RESP[`b${i}`] && itemId && needsBless) {
        GAME.socket.emit('ga', { a: 12, type: 14, iid: parseInt(itemId), page: 10 });
        return true;
      }
    }

    return false;
  },

  // ============================================
  // SENZU MANAGEMENT
  // ============================================

  getSenzu(type) {
    // Use items.json data if loaded, otherwise fallback to inline
    const senzuIdData = this.itemData?.senzuIds || {
      SENZU_BLUE: 1244,
      SENZU_PURPLE: 1259,
      SENZU_MAGIC: 1309,
      SENZU_GREEN: 1242,
      SENZU_YELLOW: 1260,
      SENZU_RED: 1243,
      SENZU_DARK: 2229,
    };
    // Map type constant to key (e.g., RESP.SENZU_BLUE = 'SENZU_BLUE')
    const senzuId = senzuIdData[type];
    return GAME.quick_opts.senzus.find(s => s.item_id === senzuId);
  },

  useSenzu() {
    if (RESP.stop) return;

    const blue = this.getSenzu(RESP.SENZU_BLUE);
    const purple = this.getSenzu(RESP.SENZU_PURPLE);
    const magic = this.getSenzu(RESP.SENZU_MAGIC);
    const green = this.getSenzu(RESP.SENZU_GREEN);
    const yellow = this.getSenzu(RESP.SENZU_YELLOW);
    const red = this.getSenzu(RESP.SENZU_RED);
    const dark = this.getSenzu(RESP.SENZU_DARK);

    switch (RESP.CONF_SENZU) {
      case RESP.SENZU_BLUE:
        this.useBlue(Math.min(RESP.CONF_BLUE_AMOUNT(), blue.stack));
        break;
      case RESP.SENZU_PURPLE:
        this.usePurple(Math.min(RESP.CONF_PURPLE_AMOUNT, purple.stack));
        break;
      case RESP.SENZU_MAGIC:
        this.useMagic();
        break;
      case RESP.SENZU_GREEN:
        this.useGreen(Math.min(RESP.CONF_GREEN_AMOUNT(), green.stack));
        break;
      case RESP.SENZU_YELLOW:
        this.useYellow(Math.min(RESP.CONF_YELLOW_AMOUNT, yellow.stack));
        break;
      case RESP.SENZU_RED:
        this.useRed();
        break;
      case RESP.SENZU_DARK:
        this.useDark();
        break;
      default:
        if (blue && blue.stack > RESP.CONF_BLUE_AMOUNT() * 20) {
          this.useBlue(Math.min(RESP.CONF_BLUE_AMOUNT(), blue.stack));
        } else if (green && green.stack > RESP.CONF_GREEN_AMOUNT() * 5) {
          this.useGreen(Math.min(RESP.CONF_GREEN_AMOUNT(), green.stack));
        } else if (red && red.stack > 0) {
          this.useRed();
        }
    }
  },

  useBlue(amount) {
    const blue = this.getSenzu(RESP.SENZU_BLUE);
    if (blue) GAME.socket.emit('ga', { a: 12, type: 14, iid: blue.id, page: GAME.ekw_page, am: amount });
  },

  useGreen(amount) {
    const green = this.getSenzu(RESP.SENZU_GREEN);
    if (green) GAME.socket.emit('ga', { a: 12, type: 14, iid: green.id, page: GAME.ekw_page, am: amount });
  },

  usePurple(amount) {
    const purple = this.getSenzu(RESP.SENZU_PURPLE);
    if (purple) GAME.socket.emit('ga', { a: 12, type: 14, iid: purple.id, page: GAME.ekw_page, am: amount });
  },

  useYellow(amount) {
    const yellow = this.getSenzu(RESP.SENZU_YELLOW);
    if (yellow) GAME.socket.emit('ga', { a: 12, type: 14, iid: yellow.id, page: GAME.ekw_page, am: amount });
  },

  useRed() {
    const red = this.getSenzu(RESP.SENZU_RED);
    if (red) GAME.socket.emit('ga', { a: 12, type: 14, iid: red.id, page: GAME.ekw_page, am: 1 });
  },

  useDark() {
    const dark = this.getSenzu(RESP.SENZU_DARK);
    if (dark) GAME.socket.emit('ga', { a: 12, type: 14, iid: dark.id, page: GAME.ekw_page, am: 1 });
  },

  useMagic() {
    const magic = this.getSenzu(RESP.SENZU_MAGIC);
    if (magic) GAME.socket.emit('ga', { a: 12, type: 14, iid: magic.id, page: GAME.ekw_page, am: 1 });
  },

  // ============================================
  // PANEL HANDLERS
  // ============================================

  // ============================================
  // STOP PO ZADANIU - stop RESP once a tracked quest's requirement is met
  // ============================================
  // Progress comes from GAME._trackedQuests (game-overrides.js) - numeric data, no DOM
  // parsing. MEASURED: at slow pace the server pushes {a:22, track, amount} with every
  // fight, but at full RESP speed it only sends one aggregated update ~1.5s after the
  // fighting stops. So RESP has to take a short break now and then to learn the real
  // progress; during the break the quest's state is also fetched from the server
  // (questVerify), so nothing depends on a push arriving. Breaks are scheduled from the observed rate: sparse while the goal is
  // far away, dense right before it, so the overshoot stays within a few seconds.

  QUEST_PAUSE_MS: 3500,          // break length (update arrives ~1.5s after the last fight)
  QUEST_VERIFY_AT_MS: 1800,      // into the break: ask the server for the quest's real state
  QUEST_PAUSE_FIRST_MS: 8000,    // first break comes early - to learn the rate
  QUEST_PAUSE_MIN_MS: 6000,
  QUEST_PAUSE_MAX_MS: 90000,

  // Only requirements that PvM grinding can fulfil are offered in the dropdown:
  QUEST_PVM_TYPES: [
    8, 9, 10, 33, 76, 103, // Pokonaj: <mob / dowolny> (rank)
    47, 65,                // Pokonani przeciwnicy (bez substancji / bez multiwalki)
    29,                    // Zdobyć moc z <mob>
    13, 56,                // Punkty PvM / Zdobyte punkty PvM
    55, 74,                // Zdobyte Niebieskie Senzu
    28, 37, 38, 39, 40     // Zdobyć <przedmiot> z <mob>
  ],

  questFind(id) {
    return (GAME._trackedQuests || []).find(q => q.qb_id == id) || null;
  },

  questText(q) {
    let req = '';
    try { req = $('<div>').html(GAME.quest_want(q.want, q.qb_id)).text().replace(/\s+/g, ' ').trim(); } catch (e) { /* ignore */ }
    return q.header + ' - ' + req;
  },

  /** @returns {'none'|'pending'|'done'|'gone'} */
  questStatus() {
    if (!RESP.questId) return 'none';
    const q = this.questFind(RESP.questId);
    if (!q || !q.want) return (GAME._trackedQuests || []).length ? 'gone' : 'pending';
    const w = q.want, max = Number(w.maxv), cnt = Number(w.count);
    return (w.is_met || (max > 0 && cnt >= max)) ? 'done' : 'pending'; // same rule that turns the tracker row green
  },

  /**
   * Authoritative progress: {a:22,type:1,id} answers with q_step + single_tracked
   * (real count / is_met), which the tracker override writes into the cache.
   * It also opens the quest dialog - closed again unless it was already open.
   */
  questVerify() {
    const id = RESP.questId;
    if (RESP.stop || !RESP.questStop || !id || !GAME.socket) return;
    const wasOpen = $('#quest_con').is(':visible');
    const onGr = (res) => {
      if (!res || res.a !== 22 || !res.q_step || res.q_step.qb_id != id) return;
      done();
      if (!wasOpen) { $('#quest_con').stop(true, true).hide(); setTimeout(() => $('#quest_con').stop(true, true).hide(), 120); }
    };
    const done = () => { clearTimeout(timer); GAME.socket.off('gr', onGr); };
    const timer = setTimeout(done, 3000);
    GAME.socket.on('gr', onGr);
    GAME.socket.emit('ga', { a: 22, type: 1, id: id });
  },

  questResetPlan() {
    RESP._qPauseUntil = 0; RESP._qNextPause = 0; RESP._qLast = null;
  },

  /** Schedule the next progress break from the rate seen between two breaks. */
  questPlanNext(now) {
    const q = this.questFind(RESP.questId);
    const cnt = q && q.want ? Number(q.want.count) : NaN, max = q && q.want ? Number(q.want.maxv) : NaN;
    let wait = RESP._qLast ? 60000 : this.QUEST_PAUSE_FIRST_MS;
    const last = RESP._qLast;
    if (last && cnt > last.c && now > last.t) {
      const eta = (max - cnt) / ((cnt - last.c) / (now - last.t)); // ms to the goal at the current rate
      wait = Math.min(this.QUEST_PAUSE_MAX_MS, Math.max(this.QUEST_PAUSE_MIN_MS, eta * 0.9));
    }
    if (!isNaN(cnt)) RESP._qLast = { t: now, c: cnt };
    RESP._qNextPause = now + wait;
  },

  /**
   * Called from the RESP loop. Returns true while RESP should hold fire
   * (progress break in progress, or RESP has just been stopped).
   */
  questPauseTick() {
    const now = Date.now();
    if (RESP._qLast && now - RESP._qLast.t > 5 * 60000) this.questResetPlan(); // stale plan (RESP was off)
    if (RESP._qPauseUntil) {
      if (now < RESP._qPauseUntil) { setTimeout(() => this.action(), 250); return true; }
      RESP._qPauseUntil = 0;
      if (this.checkQuestStop()) return true;
      this.questPlanNext(now);
      return false;
    }
    // no plan yet (RESP just started) -> begin with a break: the goal may already be met
    if (!RESP._qNextPause || now >= RESP._qNextPause) {
      RESP._qPauseUntil = now + this.QUEST_PAUSE_MS;
      setTimeout(() => this.questVerify(), this.QUEST_VERIFY_AT_MS);
      setTimeout(() => this.action(), 250);
      return true;
    }
    return false;
  },

  /** Called from the RESP loop. Stops RESP (one-shot) when the goal is reached. */
  checkQuestStop() {
    const st = this.questStatus();
    if (st !== 'done' && st !== 'gone') return false;
    const q = this.questFind(RESP.questId);
    const msg = st === 'done'
      ? 'Cel zadania osiągnięty: ' + (q ? this.questText(q) : RESP.questId) + ' - PvM zatrzymane.'
      : 'Śledzone zadanie zniknęło z listy zadań - PvM zatrzymane.';
    console.log('[AFO_RESP] ' + msg);
    $('#resp_Panel .resp_resp').click(); // canonical OFF path (status, interval)
    RESP.questStop = false;
    this.questResetPlan();
    this.syncQuestUI();
    GAME.komunikat(msg);
    return true;
  },

  refreshQuestSelect() {
    const $sel = $('#resp_Panel .resp_quest_select');
    if (!$sel.length) return;
    const types = this.QUEST_PVM_TYPES;
    const list = (GAME._trackedQuests || [])
      .filter(q => q.want && Number(q.want.maxv) > 0 && types.indexOf(q.want.type) !== -1 && (!q.want.is_met || q.qb_id == RESP.questId));
    $sel.empty().append($('<option>').val(0).text('-- wybierz zadanie --'));
    list.forEach(q => $sel.append($('<option>').val(q.qb_id).text(this.questText(q))));
    if (RESP.questId && !list.some(q => q.qb_id == RESP.questId)) {
      $sel.append($('<option>').val(RESP.questId).text('(zadanie nie jest już śledzone)'));
    }
    $sel.val(RESP.questId || 0);
  },

  updateQuestInfo() {
    const $info = $('#resp_Panel .resp_quest_info');
    if (!$info.length || !RESP.questStop) return;
    const q = RESP.questId ? this.questFind(RESP.questId) : null;
    if (!q) { $info.text(RESP.questId ? 'brak zadania na liście' : 'wybierz zadanie'); return; }
    const done = this.questStatus() === 'done';
    $info.text(GAME.dots(q.want.count) + ' / ' + GAME.dots(q.want.maxv) + (done ? ' ✔' : '')).css('color', done ? '#5c5' : '#9ab');
  },

  /** Make the panel reflect RESP.questStop / RESP.questId (also after state restore). */
  syncQuestUI() {
    $('.resp_quest .resp_status').removeClass('green red').addClass(RESP.questStop ? 'green' : 'red').html(RESP.questStop ? 'On' : 'Off');
    $('#resp_Panel .resp_quest_box').toggle(!!RESP.questStop);
    if (RESP.questStop) { this.refreshQuestSelect(); this.updateQuestInfo(); }
  },

  bindQuestHandlers() {
    $('#resp_Panel .resp_quest').click(() => {
      RESP.questStop = !RESP.questStop;
      this.questResetPlan();
      this.syncQuestUI();
    });
    $('#resp_Panel .resp_quest_select')
      .on('mousedown focus', () => this.refreshQuestSelect())
      .on('change', (e) => { RESP.questId = parseInt($(e.target).val(), 10) || 0; this.questResetPlan(); this.updateQuestInfo(); });
    setInterval(() => this.updateQuestInfo(), 1000);
  },

  bindHandlers() {
    this.bindQuestHandlers();
    // Keyboard shortcut
    $(document).bind('keydown', '1', function () {
      if (!JQS.chm.is(":focus")) {
        if ($(".gh_resp .gh_status").hasClass("green")) {
          $('#resp_Panel .resp_resp').click();
        }
      }
      return false;
    });

    // Hide bless options initially
    for (let i = 1; i <= 18; i++) {
      $(`#resp_Panel .resp_bh${i}`).hide();
    }
    $('#resp_Panel .resp_on').hide();
    $('#resp_Panel .resp_off').hide();

    // Main resp toggle
    $('#resp_Panel .resp_resp').click(() => {
      console.log('[AFO_RESP:click]', { stop: RESP.stop, field_mobs: !!GAME.field_mobs });
      if (RESP.stop && GAME.field_mobs) {
        $(".resp_resp .resp_status").removeClass("red").addClass("green").html("On");
        RESP.stop = false;
        RESP._actionCallCount = 0; // reset diagnostic counter for new ON cycle
        this.action();
        RESP.reloadint = setInterval(() => this.reload_map(), 60000);
        RESP.loc = GAME.char_data.loc;
        // Stop other modules
        PVP.stop = true; LPVM.Stop = true; CODE.stop = true;
        $(".code_code .code_status, .lpvm_lpvm .lpvm_status, .pvp_pvp .pvp_status")
          .removeClass("green").addClass("red").html("Off");
      } else {
        $(".resp_resp .resp_status").removeClass("green").addClass("red").html("Off");
        RESP.stop = true;
        clearInterval(RESP.reloadint);
      }
    });

    // Bless toggle
    $('#resp_Panel .resp_bless').click(() => {
      if (RESP.bless) {
        $(".resp_bless .resp_status").removeClass("green").addClass("red").html("Off");
        RESP.bless = false;
        for (let i = 1; i <= 18; i++) $(`#resp_Panel .resp_bh${i}`).hide();
        $('#resp_Panel .resp_on, #resp_Panel .resp_off').hide();
      } else {
        $(".resp_bless .resp_status").removeClass("red").addClass("green").html("On");
        RESP.bless = true;
        for (let i = 1; i <= 18; i++) $(`#resp_Panel .resp_bh${i}`).show();
        $('#resp_Panel .resp_on, #resp_Panel .resp_off').show();
      }
    });

    // Code toggle
    $('#resp_Panel .resp_code').click(() => {
      if (RESP.code) {
        $(".resp_code .resp_status").removeClass("green").addClass("red").html("Off");
        RESP.code = false;
        $('#resp_Panel .resp_konto').hide();
      } else {
        $(".resp_code .resp_status").removeClass("red").addClass("green").html("On");
        RESP.code = true;
        $('#resp_Panel .resp_konto').show();
      }
    });

    // Konto toggle
    $('#resp_Panel .resp_konto').click(() => {
      if (RESP.kontoTP) {
        $(".resp_konto .resp_status").removeClass("green").addClass("red").html("Off");
        RESP.kontoTP = false; RESP.codeTP = false;
      } else {
        $(".resp_konto .resp_status").removeClass("red").addClass("green").html("On");
        RESP.kontoTP = true; RESP.codeTP = true;
      }
    });

    // Sub toggle
    $('#resp_Panel .resp_sub').click(() => {
      if (RESP.checkOST) {
        $(".resp_sub .resp_status").removeClass("green").addClass("red").html("Off");
        RESP.checkOST = false;
        $('#resp_Panel .resp_ost').hide();
      } else {
        $(".resp_sub .resp_status").removeClass("red").addClass("green").html("On");
        RESP.checkOST = true;
        $('#resp_Panel .resp_ost').show();
      }
    });

    // OST toggle
    $('#resp_Panel .resp_ost').click(() => {
      if (RESP.zmiana) {
        $(".resp_ost .resp_status").html("Ost");
        RESP.zmiana = false; RESP.jaka = 0;
      } else {
        $(".resp_ost .resp_status").html("x20");
        RESP.zmiana = true; RESP.jaka = 1;
      }
    });

    // Multi toggle
    $('#resp_Panel .resp_multi').click(() => {
      RESP.multifight = !RESP.multifight;
      $(".resp_multi .resp_status").toggleClass("green red").html(RESP.multifight ? "On" : "Off");
    });

    // SSJ toggle
    $('#resp_Panel .resp_ssj').click(() => {
      RESP.checkSSJ = !RESP.checkSSJ;
      $(".resp_ssj .resp_status").toggleClass("green red").html(RESP.checkSSJ ? "On" : "Off");
    });

    // Senzu toggles
    const senzuTypes = ['red', 'blue', 'green', 'purple', 'yellow', 'magic', 'dark'];
    senzuTypes.forEach(type => {
      $(`#resp_Panel .resp_${type}`).click(() => {
        const senzuKey = `SENZU_${type.toUpperCase()}`;
        if (RESP.CONF_SENZU === false) {
          $(`.resp_${type} .resp_status`).removeClass("red").addClass("green").html("On");
          RESP.CONF_SENZU = RESP[senzuKey];
          senzuTypes.filter(t => t !== type).forEach(t => $(`#resp_Panel .resp_${t}`).hide());
        } else {
          $(`.resp_${type} .resp_status`).removeClass("green").addClass("red").html("Off");
          RESP.CONF_SENZU = false;
          senzuTypes.forEach(t => $(`#resp_Panel .resp_${t}`).show());
        }
      });
    });

    // All on/off for bless
    $('#resp_Panel .resp_on').click(() => {
      for (let i = 1; i <= 10; i++) {
        $(`.resp_bh${i} .resp_status`).removeClass("red").addClass("green").html("On");
        RESP[`b${i}`] = true;
      }
    });

    $('#resp_Panel .resp_off').click(() => {
      for (let i = 1; i <= 10; i++) {
        $(`.resp_bh${i} .resp_status`).removeClass("green").addClass("red").html("Off");
        RESP[`b${i}`] = false;
      }
    });

    // Individual bless toggles (b1-b18)
    for (let i = 1; i <= 18; i++) {
      $(`#resp_Panel .resp_bh${i}`).click(() => {
        RESP[`b${i}`] = !RESP[`b${i}`];
        $(`.resp_bh${i} .resp_status`).toggleClass("green red").html(RESP[`b${i}`] ? "On" : "Off");
      });
    }

    // Buff toggles
    if (GAME.server != '20') {
      $('#resp_Panel .resp_buff_imp').click(() => {
        RESP.buff_imp = !RESP.buff_imp;
        $(".resp_buff_imp .resp_status").toggleClass("green red").html(RESP.buff_imp ? "On" : "Off");
      });

      $('#resp_Panel .resp_buff_clan').click(() => {
        RESP.buff_clan = !RESP.buff_clan;
        $(".resp_buff_clan .resp_status").toggleClass("green red").html(RESP.buff_clan ? "On" : "Off");
      });
    }

    console.log('[AFO_RESP] Handlers bound');
  }
};

// Attach methods for backward compatibility
RESP.check = () => AFO_RESP.check();
RESP.action = () => AFO_RESP.action();
RESP.fight = () => AFO_RESP.fight();
RESP.go = () => AFO_RESP.go();

// Export
window.AFO_RESP = AFO_RESP;
console.log('[AFO] Respawn module loaded');
