// SEALBOUND — classic-script bundle.
// Built mechanically from the verified ES-module sources in
// assets/engine/, assets/world/, assets/battle/ and assets/ui/:
// only import/export syntax was rewritten (each module keeps its own
// scope inside a registry factory); all game logic, data, narration
// text and sound code is the original code, unchanged.
(function () {
'use strict';
var __factories = {};
var __cache = {};
function __define(path, factory) { __factories[path] = factory; }
function __dirOf(p) { var i = p.lastIndexOf('/'); return i === -1 ? '' : p.slice(0, i); }
function __resolve(fromPath, spec) {
  if (spec.charAt(0) !== '.') return spec;
  var parts = (__dirOf(fromPath) ? __dirOf(fromPath).split('/') : []).concat(spec.split('/'));
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var seg = parts[i];
    if (seg === '.' || seg === '') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return out.join('/');
}
function __require(path) {
  if (Object.prototype.hasOwnProperty.call(__cache, path)) return __cache[path];
  var factory = __factories[path];
  if (!factory) throw new Error('SEALBOUND bundle: module not found: ' + path);
  var exportsObj = {};
  __cache[path] = exportsObj;
  var dyn = function (spec) {
    try { return Promise.resolve(__require(__resolve(path, spec))); }
    catch (e) { return Promise.reject(e); }
  };
  factory(exportsObj, __require, dyn);
  return exportsObj;
}

__define("battle/battle.js", function (__exports, __require, __dynImport) {
// Battle state machine and runBattle(state, enemyTeam, options) contract per PLAN.md.
// Game logic never prints; every player-visible event is emitted as { type, text }
// where text is a full spoken sentence in medieval register.

const { getTypeEffectiveness } = __require("battle/typeChart.js");
const { createEngineAdapter, createWardenTeam, getWardenSpec, OSSIAN_GREY } = __require("battle/sliceData.js");
const { attemptSeal, getSealConfig, narrateSealAttempt } = __require("battle/seals.js");
const {
  attemptFlee,
  awardXpAndEvolution,
  calculateDamage,
  checkAccuracy,
  createRng,
  determineTurnOrder,
  getEffectiveSpeed,
  randInt,
} = __require("battle/mechanics.js");

const DRAUGHT_HEAL_AMOUNT = 20;

function ensureStateDefaults(state) {
  if (!state.player) state.player = { name: 'Tamer', coin: 0, location: 'hollowbrook', badges: { crests: [], pages: [] } };
  if (typeof state.player.coin !== 'number') state.player.coin = 0;
  if (!state.player.badges) state.player.badges = { crests: [], pages: [] };
  if (!Array.isArray(state.player.badges.crests)) state.player.badges.crests = [];
  if (!Array.isArray(state.player.badges.pages)) state.player.badges.pages = [];
  if (!Array.isArray(state.party)) state.party = [];
  if (!Array.isArray(state.storage)) state.storage = [];
  if (!state.seals) state.seals = { clay: 0, iron: 0, silver: 0, sovereign: 0 };
  if (!state.items) state.items = { draught: 0, salve: 0 };
  if (!Number.isFinite(state.items.draught)) state.items.draught = 0;
  if (!Number.isFinite(state.items.salve)) state.items.salve = 0;
  if (!state.bestiary) state.bestiary = { seen: {}, sealed: {} };
  if (!state.bestiary.seen) state.bestiary.seen = {};
  if (!state.bestiary.sealed) state.bestiary.sealed = {};
  if (!state.flags) state.flags = {};
}

function normalizeEnemyTeam(enemyTeam, isWarden, adapter, rawEngine, wardenId = 'ossian-grey') {
  let list = [];
  if (Array.isArray(enemyTeam) && enemyTeam.length > 0) {
    list = enemyTeam;
  } else if (enemyTeam && typeof enemyTeam === 'object' && enemyTeam.speciesId) {
    list = [enemyTeam];
  } else if (isWarden) {
    list = createWardenTeam(wardenId, rawEngine);
  }
  return list.map((m) => {
    const maxHp = adapter.getMaxHp(m);
    return {
      speciesId: m.speciesId,
      level: m.level || 1,
      xp: typeof m.xp === 'number' ? m.xp : adapter.getXpForLevel(m.level || 1),
      hp: typeof m.hp === 'number' ? Math.min(maxHp, Math.max(0, m.hp)) : maxHp,
      status: m.status || null,
      sealTier: m.sealTier || 'clay',
      ...(Array.isArray(m.moves) ? { moves: m.moves } : {}),
    };
  });
}

function chooseEnemyMove({ enemyMon, playerMon, isWarden, adapter, rng }) {
  const moves = adapter.getMoves(enemyMon);
  if (moves.length === 0) {
    return adapter.getMove('ram-charge');
  }
  if (!isWarden || moves.length === 1 || rng() < 0.25) {
    return moves[randInt(rng, 0, moves.length - 1)];
  }
  // Light tactical AI for Warden Ossian Grey: favor strong STAB / super-effective hits.
  const enemySpecies = adapter.getSpecies(enemyMon.speciesId);
  const playerSpecies = adapter.getSpecies(playerMon.speciesId);
  let bestMove = moves[0];
  let bestScore = -1;
  for (const mv of moves) {
    let score = 0;
    if (mv.power > 0) {
      const { multiplier } = getTypeEffectiveness(mv.type, playerSpecies.types);
      const stab = enemySpecies.types.includes(mv.type) ? 1.5 : 1;
      score = mv.power * stab * multiplier * ((mv.accuracy || 100) / 100);
    } else if (mv.effect && !playerMon.status) {
      score = 35;
    }
    score += rng() * 10;
    if (score > bestScore) {
      bestScore = score;
      bestMove = mv;
    }
  }
  return bestMove;
}

/**
 * Create an interactive, turn-by-turn battle session.
 * Both browser UIs (step-by-step) and runBattle (batch/scripted) use this core.
 */
function createBattle(state, enemyTeam, options = {}) {
  ensureStateDefaults(state);

  const adapter = createEngineAdapter(options.engine || null);
  const isWarden = Boolean(options.isWarden);
  const canFlee = isWarden ? false : options.canFlee !== false;
  const canSeal = isWarden ? false : options.canSeal !== false;
  const rng = typeof options.rng === 'function'
    ? options.rng
    : options.rng && typeof options.rng.next === 'function'
      ? () => options.rng.next()
      : options.seed !== undefined
        ? createRng(options.seed)
        : Math.random;

  const wardenSpec = getWardenSpec(options.wardenId || 'ossian-grey');
  const wardenInfo = {
    id: wardenSpec.id,
    name: options.wardenName || wardenSpec.name,
    crestId: options.wardenRewards?.crestId || wardenSpec.crestId,
    crestName: options.wardenRewards?.crestName || wardenSpec.crestName,
    pageId: options.wardenRewards?.pageId || wardenSpec.pageId,
    pageName: options.wardenRewards?.pageName || wardenSpec.pageName,
    flag: options.wardenRewards?.flag || wardenSpec.flag,
    extraFlag: options.wardenRewards?.extraFlag || wardenSpec.extraFlag || null,
    pronoun: wardenSpec.pronoun || 'his',
    coinReward: options.wardenRewards?.coin ?? wardenSpec.coinReward,
  };

  const enemies = normalizeEnemyTeam(enemyTeam, isWarden, adapter, options.engine || null, wardenInfo.id);
  if (enemies.length === 0) {
    throw new Error('Battle requires at least one enemy monster.');
  }

  const allEvents = [];
  let turnEvents = [];
  let started = false;
  let result = null; // null | 'win' | 'loss' | 'fled' | 'sealed'
  let needsSwap = false;
  let turnNumber = 0;
  let fleeAttempts = 0;

  let activePartyIndex = state.party.findIndex((m) => m && m.hp > 0);
  let enemyIndex = enemies.findIndex((m) => m && m.hp > 0);
  if (enemyIndex < 0) enemyIndex = 0;

  const participants = new Set();
  if (activePartyIndex >= 0) participants.add(activePartyIndex);

  // Track sleep turn counters per monster object without mutating MonsterInstance schema.
  const sleepCounters = new WeakMap();

  function emit(type, text) {
    const evt = { type, text };
    allEvents.push(evt);
    turnEvents.push(evt);
    if (typeof options.onEvent === 'function') {
      options.onEvent(evt);
    }
    return evt;
  }

  function activePlayerMon() {
    return activePartyIndex >= 0 ? state.party[activePartyIndex] : null;
  }

  function activeEnemyMon() {
    return enemies[enemyIndex] || null;
  }

  function nameOf(mon) {
    // A player's monster is called by its nickname when it has one
    // (send-out, faint, and swap narration all flow through here).
    // Wild and Warden monsters carry no nickname, so they keep their
    // species names untouched.
    if (mon && typeof mon.nickname === 'string' && mon.nickname.trim()) {
      return mon.nickname.trim();
    }
    return adapter.getSpecies(mon.speciesId).name;
  }

  function labelOf(mon, isEnemy) {
    const name = nameOf(mon);
    if (!isEnemy) return name;
    return isWarden ? `${wardenInfo.name}'s ${name}` : `the wild ${name}`;
  }

  function subjectLabelOf(mon, isEnemy) {
    const name = nameOf(mon);
    if (!isEnemy) return name;
    return isWarden ? `${wardenInfo.name}'s ${name}` : `The wild ${name}`;
  }

  function markSeen(mon) {
    if (mon && mon.speciesId) {
      state.bestiary.seen[mon.speciesId] = true;
    }
  }

  function ensureSleepCounter(mon) {
    if (mon.status === 'sleep' && !sleepCounters.has(mon)) {
      sleepCounters.set(mon, randInt(rng, 1, 3));
    }
  }

  function checkPreMoveStatus(actor, isEnemy) {
    const label = subjectLabelOf(actor, isEnemy);
    if (actor.status === 'sleep') {
      ensureSleepCounter(actor);
      const rem = (sleepCounters.get(actor) || 1) - 1;
      if (rem <= 0) {
        sleepCounters.delete(actor);
        actor.status = null;
        emit('status_clear', `${label} stirs and wakes from slumber!`);
        return true;
      }
      sleepCounters.set(actor, rem);
      emit('status_block', `${label} sleeps soundly and cannot act.`);
      return false;
    }
    if (actor.status === 'freeze') {
      if (rng() < 0.2) {
        actor.status = null;
        emit('status_clear', `${label} shatters the frost and thaws free!`);
        return true;
      }
      emit('status_block', `${label} is locked fast in ice and cannot move.`);
      return false;
    }
    if (actor.status === 'paralysis') {
      if (rng() < 0.25) {
        emit('status_block', `${label} is numbed by paralysis and cannot move.`);
        return false;
      }
    }
    return true;
  }

  function tryApplyStatus(target, targetIsEnemy, status, moveIsPureStatus) {
    const targetLabel = subjectLabelOf(target, targetIsEnemy);
    if (target.status) {
      if (moveIsPureStatus) {
        emit('status_fail', `${targetLabel} is already afflicted, so the effect fails.`);
      }
      return;
    }
    target.status = status;
    if (status === 'sleep') {
      sleepCounters.set(target, randInt(rng, 1, 3));
      emit('status_inflict', `${targetLabel} falls into a deep slumber!`);
    } else if (status === 'freeze') {
      emit('status_inflict', `${targetLabel} is locked fast in rime and ice!`);
    } else if (status === 'paralysis') {
      emit('status_inflict', `${targetLabel} is struck with paralysis and moves slowly!`);
    } else if (status === 'burn') {
      emit('status_inflict', `${targetLabel} is scorched by flame!`);
    } else if (status === 'poison') {
      emit('status_inflict', `${targetLabel} is stricken with venom!`);
    }
  }

  function executeMove(attacker, defender, move, attackerIsEnemy) {
    if (!attacker || attacker.hp <= 0 || !defender || defender.hp <= 0) return;

    if (!checkPreMoveStatus(attacker, attackerIsEnemy)) {
      return;
    }

    const actorSubject = subjectLabelOf(attacker, attackerIsEnemy);
    const targetObj = labelOf(defender, !attackerIsEnemy);
    const targetSubject = subjectLabelOf(defender, !attackerIsEnemy);

    const verb = move.power > 0 ? 'strikes with' : 'uses';
    emit('move_use', `${actorSubject} ${verb} ${move.name}!`);

    if (!checkAccuracy(move, rng)) {
      emit('move_miss', `The attack misses ${targetObj}!`);
      return;
    }

    const pureStatus = !move.power || move.power <= 0;

    if (!pureStatus) {
      const calc = calculateDamage({
        attacker,
        defender,
        move,
        adapter,
        rng,
      });

      if (calc.multiplier === 0) {
        emit('type_immune', `It has no effect on ${targetObj}.`);
        return;
      }

      if (calc.critical) {
        emit('critical_hit', `A decisive strike lands on ${targetObj}!`);
      }

      if (calc.relation === 'super') {
        emit('type_super', `It strikes true — a mighty blow against ${targetObj}!`);
      } else if (calc.relation === 'resist') {
        emit('type_resist', `The blow is turned aside — it barely grazes ${targetObj}.`);
      }

      const maxHp = adapter.getMaxHp(defender);
      defender.hp = Math.max(0, defender.hp - calc.damage);

      if (defender.hp <= 0) {
        emit('damage', `${targetSubject} takes ${calc.damage} damage and collapses!`);
      } else {
        emit(
          'damage',
          `${targetSubject} takes ${calc.damage} damage and has ${defender.hp} of ${maxHp} vigor left.`
        );
      }

      // Fire-type move thaws a frozen defender (classic Gen 1).
      if (defender.hp > 0 && defender.status === 'freeze' && move.type === 'Fire') {
        defender.status = null;
        emit('status_clear', `The heat melts the frost, thawing ${targetObj}!`);
      }

      // Secondary status effect on surviving defender.
      if (defender.hp > 0 && move.effect && move.effectChance > 0) {
        if (randInt(rng, 0, 99) < move.effectChance) {
          tryApplyStatus(defender, !attackerIsEnemy, move.effect, false);
        }
      }
      return;
    }

    // Pure status move (power === 0).
    if (move.effect) {
      tryApplyStatus(defender, !attackerIsEnemy, move.effect, true);
    } else {
      emit('move_noop', `Nothing seems to happen to ${targetObj}.`);
    }
  }

  function handleEnemyFaint() {
    const defeated = activeEnemyMon();
    emit('enemy_faint', `${subjectLabelOf(defeated, true)} is defeated!`);

    awardXpAndEvolution({
      state,
      defeatedEnemy: defeated,
      participantIndices: participants,
      isWarden,
      adapter,
      emit,
    });

    // Advance to next enemy monster if any remain.
    const nextIdx = enemies.findIndex((m, idx) => idx > enemyIndex && m.hp > 0);
    if (nextIdx >= 0) {
      enemyIndex = nextIdx;
      const nextEnemy = activeEnemyMon();
      markSeen(nextEnemy);
      participants.clear();
      if (activePartyIndex >= 0 && state.party[activePartyIndex]?.hp > 0) {
        participants.add(activePartyIndex);
      }
      if (isWarden) {
        emit(
          'enemy_send',
          `${wardenInfo.name} looses ${nameOf(nextEnemy)} at level ${nextEnemy.level}!`
        );
      } else {
        emit(
          'enemy_send',
          `A wild ${nameOf(nextEnemy)} at level ${nextEnemy.level} steps into the fray!`
        );
      }
      return;
    }

    // All enemy monsters defeated -> victory!
    result = 'win';
    if (isWarden) {
      const firstWin = !state.flags[wardenInfo.flag];
      state.flags[wardenInfo.flag] = true;
      if (wardenInfo.extraFlag) {
        state.flags[wardenInfo.extraFlag] = true;
      }
      if (wardenInfo.id === 'ossian-grey') {
        state.flags.ossianGreyDefeated = true;
      }
      state.player.coin += wardenInfo.coinReward;

      if (!state.player.badges.crests.includes(wardenInfo.crestId)) {
        state.player.badges.crests.push(wardenInfo.crestId);
      }
      if (!state.player.badges.pages.includes(wardenInfo.pageId)) {
        state.player.badges.pages.push(wardenInfo.pageId);
      }

      emit('warden_defeat', `${wardenInfo.name} lowers ${wardenInfo.pronoun} hand in salute. You have won the trial!`);
      if (firstWin) {
        emit(
          'warden_reward',
          `You claim the ${wardenInfo.crestName}, the ${wardenInfo.pageName}, and ${wardenInfo.coinReward} gold pieces.`
        );
      } else {
        emit(
          'warden_reward',
          `You claim ${wardenInfo.coinReward} gold pieces in victory over ${wardenInfo.name}.`
        );
      }
    } else {
      const coin = Math.max(4, defeated.level * 3);
      state.player.coin += coin;
      emit(
        'battle_win',
        `Victory is yours, and you gather ${coin} gold pieces along the road.`
      );
    }
  }

  function handlePlayerFaint() {
    const fallen = activePlayerMon();
    emit('player_faint', `${nameOf(fallen)} has fallen and returns to its seal.`);

    const hasRemaining = state.party.some((m) => m && m.hp > 0);
    if (!hasRemaining) {
      result = 'loss';
      emit(
        'battle_loss',
        'All of your monsters have fallen, and you retreat from the fray.'
      );
      return;
    }
    needsSwap = true;
    emit('swap_required', 'Choose another sealed monster to take the field.');
  }

  function resolvePlayerMove(moveRef) {
    const pMon = activePlayerMon();
    const moves = adapter.getMoves(pMon);
    if (typeof moveRef === 'number') {
      return moves[moveRef] || moves[0];
    }
    if (typeof moveRef === 'string') {
      return moves.find((m) => m.id === moveRef || m.name === moveRef) || moves[0];
    }
    if (moveRef && typeof moveRef === 'object') {
      return adapter.getMove(moveRef);
    }
    return moves[0];
  }

  function start() {
    if (started) return [];
    started = true;
    turnEvents = [];

    if (activePartyIndex < 0) {
      result = 'loss';
      emit('battle_loss', 'You have no able monsters to fight, and must retreat.');
      return [...turnEvents];
    }

    const enemy = activeEnemyMon();
    const playerMon = activePlayerMon();
    markSeen(enemy);

    if (isWarden) {
      emit(
        'battle_start',
        `${wardenInfo.name} bars the way and challenges you for the ${wardenInfo.crestName}!`
      );
      emit(
        'enemy_send',
        `${wardenInfo.name} looses ${nameOf(enemy)} at level ${enemy.level}!`
      );
    } else {
      emit(
        'battle_start',
        `A wild ${nameOf(enemy)} at level ${enemy.level} steps onto the path!`
      );
    }

    emit(
      'player_send',
      `You loose ${nameOf(playerMon)} at level ${playerMon.level} from its seal.`
    );
    return [...turnEvents];
  }

  function step(action) {
    if (!started) {
      start();
    }
    turnEvents = [];
    if (result !== null) {
      return [...turnEvents];
    }

    const act = action || { type: 'fight', moveIndex: 0 };
    const pMon = activePlayerMon();
    const eMon = activeEnemyMon();

    // Forced swap after active monster fainted (no enemy free turn).
    if (needsSwap) {
      if (act.type !== 'swap') {
        emit('invalid_action', 'Your active monster has fallen; you must loose another from its seal.');
        return [...turnEvents];
      }
      const idx = act.partyIndex;
      const nextMon = state.party[idx];
      if (!nextMon || nextMon.hp <= 0) {
        emit('invalid_action', 'That monster has no strength left to fight; choose another.');
        return [...turnEvents];
      }
      activePartyIndex = idx;
      participants.add(idx);
      needsSwap = false;
      emit('player_swap', `You loose ${nameOf(nextMon)} at level ${nextMon.level} to take the field.`);
      return [...turnEvents];
    }

    turnNumber += 1;

    // 1. Flee
    if (act.type === 'flee') {
      if (!canFlee) {
        turnNumber -= 1;
        emit(
          'flee_blocked',
          isWarden
            ? 'You cannot flee from a Warden trial!'
            : 'There is no way to flee from this fight.'
        );
        return [...turnEvents];
      }
      fleeAttempts += 1;
      const pSpd = getEffectiveSpeed(pMon, adapter);
      const eSpd = getEffectiveSpeed(eMon, adapter);
      if (attemptFlee({ playerSpeed: pSpd, enemySpeed: eSpd, attempts: fleeAttempts, rng })) {
        result = 'fled';
        emit('battle_fled', 'You slip back down the road and escape safely.');
        return [...turnEvents];
      }
      emit('flee_failed', `${subjectLabelOf(eMon, true)} cuts off your retreat; you cannot escape!`);
      const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: pMon, isWarden, adapter, rng });
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) handlePlayerFaint();
      return [...turnEvents];
    }

    // 2. Seal throw
    if (act.type === 'seal') {
      if (!canSeal) {
        turnNumber -= 1;
        emit(
          'seal_blocked',
          isWarden
            ? "You cannot cast a seal at a Warden's bound monster."
            : 'No seal can take hold here.'
        );
        return [...turnEvents];
      }
      const tier = act.tier || 'clay';
      const sealCfg = getSealConfig(tier);
      if (!sealCfg) {
        turnNumber -= 1;
        emit('invalid_action', 'You have no seal of that kind.');
        return [...turnEvents];
      }
      const count = state.seals[tier] || 0;
      if (count <= 0) {
        turnNumber -= 1;
        emit('seal_empty', `You reach for a ${sealCfg.name}, but your belt holds none.`);
        return [...turnEvents];
      }

      // Consume the seal regardless of whether it holds or cracks.
      state.seals[tier] = count - 1;

      const enemySpecies = adapter.getSpecies(eMon.speciesId);
      const enemyMaxHp = adapter.getMaxHp(eMon);
      const outcome = attemptSeal({
        catchRate: enemySpecies.catchRate ?? 150,
        hp: eMon.hp,
        maxHp: enemyMaxHp,
        status: eMon.status || null,
        tier,
        rng,
      });

      narrateSealAttempt({
        tier,
        targetName: enemySpecies.name,
        caught: outcome.caught,
        strains: outcome.strains,
        guaranteed: outcome.guaranteed,
        emit,
      });

      if (outcome.caught) {
        const caughtMonster = {
          speciesId: eMon.speciesId,
          level: eMon.level,
          xp: eMon.xp ?? adapter.getXpForLevel(eMon.level),
          hp: Math.max(1, eMon.hp),
          status: eMon.status || null,
          sealTier: tier,
        };
        state.bestiary.seen[eMon.speciesId] = true;
        state.bestiary.sealed[eMon.speciesId] = true;

        if (state.party.length < 6) {
          state.party.push(caughtMonster);
          emit(
            'seal_party',
            `You clip the filled seal to your belt; ${enemySpecies.name} joins your party.`
          );
        } else {
          state.storage.push(caughtMonster);
          emit(
            'seal_storage',
            `Your belt already carries six seals, so ${enemySpecies.name}'s seal is sent to town storage.`
          );
        }
        result = 'sealed';
        return [...turnEvents];
      }

      // Failed seal -> enemy attacks.
      const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: pMon, isWarden, adapter, rng });
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) handlePlayerFaint();
      return [...turnEvents];
    }

    // 3. Draught (heal active monster 20 HP)
    if (act.type === 'draught' || (act.type === 'item' && act.item === 'draught')) {
      const count = state.items.draught || 0;
      if (count <= 0) {
        turnNumber -= 1;
        emit('item_empty', 'You reach for a draught, but your satchel holds none.');
        return [...turnEvents];
      }
      const maxHp = adapter.getMaxHp(pMon);
      if (pMon.hp >= maxHp) {
        turnNumber -= 1;
        emit('item_noop', `${nameOf(pMon)} is already at full vigor, so you keep the draught.`);
        return [...turnEvents];
      }
      state.items.draught = count - 1;
      const before = pMon.hp;
      pMon.hp = Math.min(maxHp, pMon.hp + DRAUGHT_HEAL_AMOUNT);
      const healed = pMon.hp - before;
      emit(
        'item_use',
        `You pour a draught for ${nameOf(pMon)}, restoring ${healed} vigor to ${pMon.hp} of ${maxHp}.`
      );

      const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: pMon, isWarden, adapter, rng });
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) handlePlayerFaint();
      return [...turnEvents];
    }

    // 3b. Apothecary Salve (cure active status ailment on active monster)
    if (act.type === 'salve' || (act.type === 'item' && act.item === 'salve')) {
      const count = state.items.salve || 0;
      if (count <= 0) {
        turnNumber -= 1;
        emit('item_empty', 'You reach for an Apothecary Salve, but your satchel holds none.');
        return [...turnEvents];
      }
      if (!pMon.status) {
        turnNumber -= 1;
        emit('item_noop', `${nameOf(pMon)} is free of any ailment, so you keep the Apothecary Salve.`);
        return [...turnEvents];
      }
      const cured = pMon.status;
      state.items.salve = count - 1;
      pMon.status = null;
      sleepCounters.delete(pMon);
      emit(
        'item_use',
        `You apply an Apothecary Salve to ${nameOf(pMon)}, clearing its ${cured} at once.`
      );

      const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: pMon, isWarden, adapter, rng });
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) handlePlayerFaint();
      return [...turnEvents];
    }

    // 4. Voluntary swap
    if (act.type === 'swap') {
      const idx = act.partyIndex;
      const nextMon = state.party[idx];
      if (idx === activePartyIndex) {
        turnNumber -= 1;
        emit('invalid_action', `${nameOf(pMon)} is already on the field.`);
        return [...turnEvents];
      }
      if (!nextMon || nextMon.hp <= 0) {
        turnNumber -= 1;
        emit('invalid_action', 'That monster cannot take the field right now.');
        return [...turnEvents];
      }
      const oldName = nameOf(pMon);
      activePartyIndex = idx;
      participants.add(idx);
      emit(
        'player_swap',
        `You recall ${oldName} to its seal and loose ${nameOf(nextMon)} at level ${nextMon.level}!`
      );

      const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: nextMon, isWarden, adapter, rng });
      executeMove(eMon, nextMon, eMove, true);
      if (nextMon.hp <= 0) handlePlayerFaint();
      return [...turnEvents];
    }

    // 5. Fight
    const pMove = resolvePlayerMove(act.moveId ?? act.moveIndex ?? 0);
    const eMove = chooseEnemyMove({ enemyMon: eMon, playerMon: pMon, isWarden, adapter, rng });
    const first = determineTurnOrder({
      playerMon: pMon,
      playerMove: pMove,
      enemyMon: eMon,
      enemyMove: eMove,
      adapter,
      rng,
    });

    if (first === 'player') {
      executeMove(pMon, eMon, pMove, false);
      if (eMon.hp <= 0) {
        handleEnemyFaint();
        return [...turnEvents];
      }
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) {
        handlePlayerFaint();
      }
    } else {
      executeMove(eMon, pMon, eMove, true);
      if (pMon.hp <= 0) {
        handlePlayerFaint();
        return [...turnEvents];
      }
      executeMove(pMon, eMon, pMove, false);
      if (eMon.hp <= 0) {
        handleEnemyFaint();
      }
    }

    return [...turnEvents];
  }

  function getView() {
    const pMon = activePlayerMon();
    const eMon = activeEnemyMon();
    return {
      turn: turnNumber,
      isWarden,
      wardenName: isWarden ? wardenInfo.name : null,
      canFlee,
      canSeal,
      needsSwap,
      isOver: result !== null,
      result,
      activePartyIndex,
      enemyIndex,
      enemiesRemaining: enemies.filter((m) => m.hp > 0).length,
      player: pMon
        ? {
            ...pMon,
            name: nameOf(pMon),
            types: adapter.getSpecies(pMon.speciesId).types,
            maxHp: adapter.getMaxHp(pMon),
            moves: adapter.getMoves(pMon),
          }
        : null,
      enemy: eMon
        ? {
            ...eMon,
            name: nameOf(eMon),
            types: adapter.getSpecies(eMon.speciesId).types,
            maxHp: adapter.getMaxHp(eMon),
          }
        : null,
      party: state.party.map((m, idx) => ({
        index: idx,
        speciesId: m.speciesId,
        name: nameOf(m),
        level: m.level,
        hp: m.hp,
        maxHp: adapter.getMaxHp(m),
        status: m.status || null,
        active: idx === activePartyIndex,
      })),
      seals: { ...state.seals },
      items: { ...state.items },
    };
  }

  function getResult() {
    return { result, events: [...allEvents] };
  }

  return {
    start,
    step,
    getView,
    isOver: () => result !== null,
    getResult,
  };
}

function resolveDefaultAction(view) {
  if (view.needsSwap) {
    const next = view.party.find((p) => p.hp > 0);
    return { type: 'swap', partyIndex: next ? next.index : 0 };
  }
  return { type: 'fight', moveIndex: 0 };
}

/**
 * Shared PLAN.md battle entry point.
 * Synchronous when options.chooseAction is synchronous (or options.actions is supplied).
 * Returns { result: 'win'|'loss'|'fled'|'sealed', events: [{type, text}, ...] }.
 */
function runBattle(state, enemyTeam, options = {}) {
  const session = createBattle(state, enemyTeam, options);
  session.start();

  const maxTurns = options.maxTurns ?? 200;
  let actionCursor = 0;
  let safetySteps = 0;

  while (!session.isOver() && safetySteps < maxTurns) {
    safetySteps += 1;
    const view = session.getView();
    let action = null;

    if (typeof options.chooseAction === 'function') {
      action = options.chooseAction(view, safetySteps);
    } else if (Array.isArray(options.actions) && actionCursor < options.actions.length) {
      action = options.actions[actionCursor++];
    } else {
      action = resolveDefaultAction(view);
    }

    // If a forced swap is needed and scripted action didn't provide a valid swap, pick first able ally.
    if (view.needsSwap) {
      const validSwap =
        action &&
        action.type === 'swap' &&
        view.party[action.partyIndex] &&
        view.party[action.partyIndex].hp > 0;
      if (!validSwap) {
        action = resolveDefaultAction(view);
      }
    }

    const beforeTurn = view.turn;
    const beforeSwap = view.needsSwap;
    session.step(action);
    const afterView = session.getView();

    // Prevent infinite loops if a scripted caller repeats an invalid/blocked action.
    if (
      !afterView.isOver &&
      afterView.turn === beforeTurn &&
      afterView.needsSwap === beforeSwap
    ) {
      session.step(resolveDefaultAction(afterView));
    }
  }

  return session.getResult();
}

/**
 * Async wrapper around createBattle for UIs that await player keyboard input
 * via an async options.chooseAction(view, stepNumber) callback.
 */
async function runBattleAsync(state, enemyTeam, options = {}) {
  const session = createBattle(state, enemyTeam, options);
  session.start();

  const maxTurns = options.maxTurns ?? 500;
  let safetySteps = 0;

  while (!session.isOver() && safetySteps < maxTurns) {
    safetySteps += 1;
    const view = session.getView();
    let action = null;

    if (typeof options.chooseAction === 'function') {
      action = await options.chooseAction(view, safetySteps);
    } else {
      action = resolveDefaultAction(view);
    }

    session.step(action);
  }

  return session.getResult();
}

/**
 * Optional whiteout recovery helper for callers (world/ or ui/) to invoke when
 * runBattle returns { result: 'loss' }: sends the player back to safeLocation,
 * heals the party, deducts a small coin loss, and returns full-sentence events.
 */
function applyWhiteoutPenalty(state, safeLocation = 'hollowbrook', options = {}) {
  ensureStateDefaults(state);
  const adapter = createEngineAdapter(options.engine || null);
  const events = [];

  const lostCoin = Math.min(state.player.coin, Math.min(25, Math.ceil(state.player.coin * 0.2)));
  state.player.coin = Math.max(0, state.player.coin - lostCoin);
  state.player.location = safeLocation;

  for (const mon of state.party) {
    mon.hp = adapter.getMaxHp(mon);
    mon.status = null;
  }

  const TOWN_NAMES = {
    hollowbrook: 'Hollowbrook',
    stonebridge: 'Stonebridge',
    marshgate: 'Marshgate',
    thornbury: 'Thornbury',
  };
  const placeLabel = options.safeLocationName || TOWN_NAMES[safeLocation] || 'Hollowbrook';

  events.push({
    type: 'whiteout_return',
    text: `You make it back to ${placeLabel}, where the healer tends your fallen monsters to full strength.`,
  });
  if (lostCoin > 0) {
    events.push({
      type: 'whiteout_coin',
      text: `In the haste of your retreat, you dropped ${lostCoin} gold pieces along the road.`,
    });
  }

  return { lostCoin, location: safeLocation, events };
}

__exports.createBattle = createBattle;
__exports.runBattle = runBattle;
__exports.runBattleAsync = runBattleAsync;
__exports.applyWhiteoutPenalty = applyWhiteoutPenalty;

});

__define("battle/index.js", function (__exports, __require, __dynImport) {
// Public entry point for Chunk 3: Battle & Sealing.

const __re100 = __require("battle/battle.js");
__exports.runBattle = __re100.runBattle;
__exports.runBattleAsync = __re100.runBattleAsync;
__exports.createBattle = __re100.createBattle;
__exports.applyWhiteoutPenalty = __re100.applyWhiteoutPenalty;

const __re101 = __require("battle/seals.js");
__exports.SEAL_TIERS = __re101.SEAL_TIERS;
__exports.getSealConfig = __re101.getSealConfig;
__exports.attemptSeal = __re101.attemptSeal;
__exports.computeCatchProbability = __re101.computeCatchProbability;
__exports.narrateSealAttempt = __re101.narrateSealAttempt;

const __re102 = __require("battle/typeChart.js");
__exports.TYPE_CHART = __re102.TYPE_CHART;
__exports.SPECIAL_TYPES = __re102.SPECIAL_TYPES;
__exports.isSpecialType = __re102.isSpecialType;
__exports.getTypeEffectiveness = __re102.getTypeEffectiveness;

const __re103 = __require("battle/sliceData.js");
__exports.MOVES = __re103.MOVES;
__exports.SLICE_SPECIES = __re103.SLICE_SPECIES;
__exports.OSSIAN_GREY = __re103.OSSIAN_GREY;
__exports.MAUDLIN_PYKE = __re103.MAUDLIN_PYKE;
__exports.CASSIAN_VOLE = __re103.CASSIAN_VOLE;
__exports.WARDEN_SPECS = __re103.WARDEN_SPECS;
__exports.getWardenSpec = __re103.getWardenSpec;
__exports.createWardenTeam = __re103.createWardenTeam;
__exports.createPykeTeam = __re103.createPykeTeam;
__exports.createVoleTeam = __re103.createVoleTeam;
__exports.createEngineAdapter = __re103.createEngineAdapter;
__exports.calcStatsFromSpecies = __re103.calcStatsFromSpecies;
__exports.xpForLevel = __re103.xpForLevel;

const __re104 = __require("battle/mechanics.js");
__exports.createRng = __re104.createRng;
__exports.calculateDamage = __re104.calculateDamage;
__exports.determineTurnOrder = __re104.determineTurnOrder;
__exports.attemptFlee = __re104.attemptFlee;
__exports.calculateXpAward = __re104.calculateXpAward;

});

__define("battle/mechanics.js", function (__exports, __require, __dynImport) {
// Core Gen 1-flavoured battle math: deterministic RNG, turn order, damage,
// accuracy, status conditions, flee chance, XP, level-up, and evolution.

const { getTypeEffectiveness, isSpecialType } = __require("battle/typeChart.js");

/**
 * Deterministic mulberry32 PRNG. Accepts an integer or string seed.
 * Returns a function yielding floats in [0, 1).
 */
function createRng(seed = 1) {
  let h = 0;
  if (typeof seed === 'string') {
    h = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
  } else {
    h = (Number(seed) >>> 0) || 1;
  }
  return function rng() {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function getEffectiveSpeed(monster, adapter) {
  const stats = adapter.getStats(monster);
  let spd = Math.max(1, stats.spd);
  if (monster.status === 'paralysis') {
    spd = Math.max(1, Math.floor(spd / 4));
  }
  return spd;
}

/**
 * Decide whether the player or enemy strikes first when both are using moves.
 * Returns 'player' or 'enemy'.
 */
function determineTurnOrder({ playerMon, playerMove, enemyMon, enemyMove, adapter, rng }) {
  const pPrio = playerMove?.priority || 0;
  const ePrio = enemyMove?.priority || 0;
  if (pPrio !== ePrio) {
    return pPrio > ePrio ? 'player' : 'enemy';
  }
  const pSpd = getEffectiveSpeed(playerMon, adapter);
  const eSpd = getEffectiveSpeed(enemyMon, adapter);
  if (pSpd !== eSpd) {
    return pSpd > eSpd ? 'player' : 'enemy';
  }
  return rng() < 0.5 ? 'player' : 'enemy';
}

function checkAccuracy(move, rng) {
  const acc = typeof move.accuracy === 'number' ? move.accuracy : 100;
  if (acc >= 100) return true;
  if (acc <= 0) return false;
  return randInt(rng, 0, 99) < acc;
}

/**
 * Gen 1-flavoured damage calculation with STAB, type chart, critical hits, and
 * 217..255 damage variance.
 */
function calculateDamage({ attacker, defender, move, adapter, rng }) {
  const atkSpecies = adapter.getSpecies(attacker.speciesId);
  const defSpecies = adapter.getSpecies(defender.speciesId);
  const atkStats = adapter.getStats(attacker);
  const defStats = adapter.getStats(defender);

  const { multiplier, relation } = getTypeEffectiveness(move.type, defSpecies.types);
  if (multiplier === 0 || !move.power || move.power <= 0) {
    return {
      damage: 0,
      critical: false,
      multiplier,
      relation,
      stab: false,
      isSpecial: isSpecialType(move.type),
    };
  }

  // Critical hit roll derived from attacker's base Speed (Gen 1 style).
  const baseSpd = atkSpecies.baseStats?.spd ?? atkSpecies.stats?.spd ?? 45;
  const critThreshold = move.highCrit
    ? Math.min(255, baseSpd * 4)
    : Math.max(1, Math.floor(baseSpd / 2));
  const critical = randInt(rng, 0, 255) < critThreshold;

  const effLevel = critical ? attacker.level * 2 : attacker.level;
  const special = isSpecialType(move.type);
  const atkVal = Math.max(1, special ? atkStats.spc : atkStats.atk);
  const defVal = Math.max(1, special ? defStats.spc : defStats.def);

  let base = Math.floor(
    Math.floor((Math.floor((2 * effLevel) / 5) + 2) * move.power * atkVal / defVal) / 50
  );
  base = Math.min(base, 997);
  let damage = base + 2;

  const stab = Array.isArray(atkSpecies.types) && atkSpecies.types.includes(move.type);
  if (stab) {
    damage = damage + Math.floor(damage / 2);
  }

  // Apply sequential type effectiveness.
  damage = Math.floor(damage * multiplier);
  if (damage < 1) damage = 1;

  // Random damage roll in [217, 255] / 255 (Gen 1 style).
  if (damage > 1) {
    const roll = randInt(rng, 217, 255);
    damage = Math.max(1, Math.floor((damage * roll) / 255));
  }

  return {
    damage,
    critical,
    multiplier,
    relation,
    stab,
    isSpecial: special,
  };
}

/**
 * Gen 1-style speed-based flee formula.
 */
function attemptFlee({ playerSpeed, enemySpeed, attempts = 1, rng }) {
  if (playerSpeed >= enemySpeed) {
    return true;
  }
  const denom = Math.max(1, Math.floor(enemySpeed / 4) % 256);
  const f = Math.floor((playerSpeed * 32) / denom) + 30 * Math.max(0, attempts - 1);
  if (f > 255) return true;
  return randInt(rng, 0, 255) < f;
}

/**
 * Simple Gen 1-flavoured XP award: floor(baseXp * level / 7) * (1.5 if warden),
 * split among conscious participants.
 */
function calculateXpAward({ defeatedEnemy, participantCount, isWarden, adapter }) {
  const species = adapter.getSpecies(defeatedEnemy.speciesId);
  const baseXp = species.baseXp ?? 60;
  let total = Math.max(1, Math.floor((baseXp * defeatedEnemy.level) / 7));
  if (isWarden) {
    total = Math.floor(total * 1.5);
  }
  const share = Math.max(1, Math.floor(total / Math.max(1, participantCount)));
  return { total, share };
}

/**
 * Award XP to participating conscious party members, handling level-ups and
 * evolutions with full-sentence narration.
 */
function awardXpAndEvolution({
  state,
  defeatedEnemy,
  participantIndices,
  isWarden,
  adapter,
  emit,
}) {
  const living = [...participantIndices].filter((idx) => {
    const mon = state.party[idx];
    return mon && mon.hp > 0;
  });
  if (living.length === 0) return;

  const { share } = calculateXpAward({
    defeatedEnemy,
    participantCount: living.length,
    isWarden,
    adapter,
  });

  for (const idx of living) {
    const mon = state.party[idx];
    const beforeSpecies = adapter.getSpecies(mon.speciesId);
    mon.xp = (mon.xp || 0) + share;
    emit('xp_gain', `${beforeSpecies.name} gained ${share} experience.`);

    // Process level-ups.
    while (mon.level < 100 && mon.xp >= adapter.getXpForLevel(mon.level + 1)) {
      const prevMaxHp = adapter.getMaxHp(mon);
      mon.level += 1;
      const newMaxHp = adapter.getMaxHp(mon);
      const hpGain = Math.max(0, newMaxHp - prevMaxHp);
      if (mon.hp > 0) {
        mon.hp = Math.min(newMaxHp, mon.hp + hpGain);
      }
      const curSpecies = adapter.getSpecies(mon.speciesId);
      emit('level_up', `${curSpecies.name} rose to level ${mon.level}!`);

      // Check evolution after each level gained.
      const nextSpecies = adapter.getEvolution(curSpecies, mon.level);
      if (nextSpecies && nextSpecies.id !== mon.speciesId) {
        const preEvoMaxHp = adapter.getMaxHp(mon);
        const oldName = curSpecies.name;
        mon.speciesId = nextSpecies.id;
        const postEvoMaxHp = adapter.getMaxHp(mon);
        const evoHpGain = Math.max(0, postEvoMaxHp - preEvoMaxHp);
        if (mon.hp > 0) {
          mon.hp = Math.min(postEvoMaxHp, mon.hp + evoHpGain);
        }
        if (state.bestiary) {
          if (state.bestiary.seen) state.bestiary.seen[nextSpecies.id] = true;
          if (state.bestiary.sealed) state.bestiary.sealed[nextSpecies.id] = true;
        }
        emit(
          'evolution',
          `A bright hush gathers around ${oldName}, and ${oldName} grows into ${nextSpecies.name}!`
        );
      }
    }
  }
}

__exports.createRng = createRng;
__exports.randInt = randInt;
__exports.getEffectiveSpeed = getEffectiveSpeed;
__exports.determineTurnOrder = determineTurnOrder;
__exports.checkAccuracy = checkAccuracy;
__exports.calculateDamage = calculateDamage;
__exports.attemptFlee = attemptFlee;
__exports.calculateXpAward = calculateXpAward;
__exports.awardXpAndEvolution = awardXpAndEvolution;

});

__define("battle/seals.js", function (__exports, __require, __dynImport) {
// Seal capture mechanics per ../design-seals.md and ../framework-survey.md §3.
// All player-facing strings remain strictly in medieval register and never
// surface any hidden tier arithmetic.

const SEAL_TIERS = Object.freeze({
  clay: Object.freeze({
    id: 'clay',
    name: 'Clay Seal',
    rand1Max: 255,
    hpDivisor: 12,
  }),
  iron: Object.freeze({
    id: 'iron',
    name: 'Iron Seal',
    rand1Max: 200,
    hpDivisor: 8,
  }),
  silver: Object.freeze({
    id: 'silver',
    name: 'Silver Seal',
    rand1Max: 150,
    hpDivisor: 12,
  }),
  sovereign: Object.freeze({
    id: 'sovereign',
    name: 'Sovereign Seal',
    rand1Max: 0,
    hpDivisor: 1,
    guaranteed: true,
  }),
});

function getSealConfig(tier) {
  return SEAL_TIERS[tier] || null;
}

function randIntInclusive(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function getStatusBonus(status) {
  if (status === 'sleep' || status === 'freeze') return 25;
  if (status) return 12;
  return 0;
}

function getStrainStatusBonus(status) {
  if (status === 'sleep' || status === 'freeze') return 10;
  if (status) return 5;
  return 0;
}

function computeHpFactor(hp, maxHp, hpDivisor) {
  const safeMax = Math.max(1, Math.floor(maxHp));
  const safeHp = Math.max(1, Math.floor(hp));
  const curQuarter = Math.max(Math.floor(safeHp / 4), 1);
  const rawX = Math.floor(Math.floor((safeMax * 255) / hpDivisor) / curQuarter);
  return { rawX, x: Math.min(rawX, 255) };
}

function computeFailedStrains(catchRate, x, rand1Max, status) {
  const y = Math.floor((catchRate * 100) / rand1Max);
  const z = Math.floor((x * y) / 255) + getStrainStatusBonus(status);
  if (z < 10) return 0;
  if (z < 30) return 1;
  if (z < 70) return 2;
  return 3;
}

/**
 * Resolve one Seal throw against a wild monster.
 * @param {{ catchRate: number, hp: number, maxHp: number, status: string|null, tier: string, rng: () => number }} params
 * @returns {{ caught: boolean, strains: number, guaranteed: boolean }}
 */
function attemptSeal({ catchRate, hp, maxHp, status = null, tier = 'clay', rng }) {
  const cfg = getSealConfig(tier);
  if (!cfg) {
    throw new Error(`Unknown seal tier: ${tier}`);
  }
  if (cfg.guaranteed) {
    return { caught: true, strains: 3, guaranteed: true };
  }

  const cr = Math.max(1, Math.min(255, Math.floor(catchRate ?? 150)));
  const rand1 = randIntInclusive(rng, 0, cfg.rand1Max);
  const statusBonus = getStatusBonus(status);
  const { rawX, x } = computeHpFactor(hp, maxHp, cfg.hpDivisor);

  // Underflow on status subtraction -> caught outright.
  if (rand1 < statusBonus) {
    return { caught: true, strains: 3, guaranteed: false };
  }

  // First gate against species catch rate.
  if (rand1 - statusBonus > cr) {
    const strains = computeFailedStrains(cr, x, cfg.rand1Max, status);
    return { caught: false, strains, guaranteed: false };
  }

  // Automatic catch when inner HP quotient exceeds 255.
  if (rawX > 255) {
    return { caught: true, strains: 3, guaranteed: false };
  }

  // Second gate against HP factor X.
  const rand2 = randIntInclusive(rng, 0, 255);
  if (rand2 <= x) {
    return { caught: true, strains: 3, guaranteed: false };
  }

  const strains = computeFailedStrains(cr, x, cfg.rand1Max, status);
  return { caught: false, strains, guaranteed: false };
}

/**
 * Exact discrete capture probability for a given target state and seal tier.
 * Useful for verification tests.
 */
function computeCatchProbability({ catchRate, hp, maxHp, status = null, tier = 'clay' }) {
  const cfg = getSealConfig(tier);
  if (!cfg) throw new Error(`Unknown seal tier: ${tier}`);
  if (cfg.guaranteed) return 1;

  const cr = Math.max(1, Math.min(255, Math.floor(catchRate ?? 150)));
  const n = cfg.rand1Max + 1;
  const statusBonus = getStatusBonus(status);
  const outrightCount = Math.min(statusBonus, n);
  const pOutright = outrightCount / n;

  const lo = statusBonus;
  const hi = Math.min(cfg.rand1Max, cr + statusBonus);
  const gate1Count = Math.max(0, hi - lo + 1);
  const pGate1 = gate1Count / n;

  const { rawX, x } = computeHpFactor(hp, maxHp, cfg.hpDivisor);
  const pGate2 = rawX > 255 ? 1 : (x + 1) / 256;

  return Math.min(1, pOutright + pGate1 * pGate2);
}

/**
 * Emit full-sentence narration events for a seal throw and its strain beats.
 */
function narrateSealAttempt({ tier, targetName, caught, strains, guaranteed, emit }) {
  const cfg = getSealConfig(tier) || SEAL_TIERS.clay;
  const sealLabel = cfg.name;

  emit('seal_throw', `You cast a ${sealLabel} at the wild ${targetName}.`);

  if (guaranteed) {
    emit('seal_set', `The royal signet blazes with binding script and sets at once; ${targetName} is sealed!`);
    return;
  }

  emit('seal_wrap', `A ring of binding script wraps around ${targetName} and draws it into the disc.`);

  const ordinals = [
    `The ${sealLabel} strains once on the earth.`,
    `The ${sealLabel} strains twice against the monster within.`,
    `The ${sealLabel} strains a third time, quivering on the edge of holding.`,
  ];

  const beats = caught ? 3 : Math.max(0, Math.min(3, strains));
  for (let i = 0; i < beats; i++) {
    emit('seal_strain', ordinals[i]);
  }

  if (caught) {
    emit('seal_set', `The engraving flares and goes still. ${targetName} is sealed!`);
  } else if (beats === 0) {
    emit('seal_crack', `The ${sealLabel} cracks at once, and the wild ${targetName} bursts free!`);
  } else if (beats === 3) {
    emit('seal_crack', `At the last breath the ${sealLabel} cracks, and the wild ${targetName} breaks free!`);
  } else {
    emit('seal_crack', `The ${sealLabel} cracks, and the wild ${targetName} breaks free!`);
  }
}

__exports.SEAL_TIERS = SEAL_TIERS;
__exports.getSealConfig = getSealConfig;
__exports.attemptSeal = attemptSeal;
__exports.computeCatchProbability = computeCatchProbability;
__exports.narrateSealAttempt = narrateSealAttempt;

});

__define("battle/sliceData.js", function (__exports, __require, __dynImport) {
// Built-in slice data, original medieval moves, stat/XP/evolution fallbacks,
// and an adapter that seamlessly defers to Chunk 1 (engine/) when provided.
// Species match ../game/monsters.json (starters, Miller's Road Z1, Rock warden lines).

const MOVES = Object.freeze({
  // Normal
  'ram-charge': Object.freeze({
    id: 'ram-charge',
    name: 'Ram Charge',
    type: 'Normal',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'swift-lunge': Object.freeze({
    id: 'swift-lunge',
    name: 'Swift Lunge',
    type: 'Normal',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 1,
  }),
  'claw-rend': Object.freeze({
    id: 'claw-rend',
    name: 'Claw Rend',
    type: 'Normal',
    power: 55,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
    highCrit: true,
  }),
  'cracked-crow': Object.freeze({
    id: 'cracked-crow',
    name: 'Cracked Crow',
    type: 'Normal',
    power: 20,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'lull-chant': Object.freeze({
    id: 'lull-chant',
    name: 'Lull Chant',
    type: 'Normal',
    power: 0,
    accuracy: 70,
    effect: 'sleep',
    effectChance: 100,
    priority: 0,
  }),
  'numbing-glare': Object.freeze({
    id: 'numbing-glare',
    name: 'Numbing Glare',
    type: 'Normal',
    power: 0,
    accuracy: 85,
    effect: 'paralysis',
    effectChance: 100,
    priority: 0,
  }),

  // Grass
  'briar-lash': Object.freeze({
    id: 'briar-lash',
    name: 'Briar Lash',
    type: 'Grass',
    power: 45,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'thorn-volley': Object.freeze({
    id: 'thorn-volley',
    name: 'Thorn Volley',
    type: 'Grass',
    power: 55,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
    highCrit: true,
  }),
  'drowse-spore': Object.freeze({
    id: 'drowse-spore',
    name: 'Drowse Spore',
    type: 'Grass',
    power: 0,
    accuracy: 75,
    effect: 'sleep',
    effectChance: 100,
    priority: 0,
  }),
  'root-snare': Object.freeze({
    id: 'root-snare',
    name: 'Root Snare',
    type: 'Grass',
    power: 35,
    accuracy: 95,
    effect: 'paralysis',
    effectChance: 25,
    priority: 0,
  }),

  // Fire
  'cinder-spit': Object.freeze({
    id: 'cinder-spit',
    name: 'Cinder Spit',
    type: 'Fire',
    power: 45,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'hearth-flare': Object.freeze({
    id: 'hearth-flare',
    name: 'Hearth Flare',
    type: 'Fire',
    power: 65,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'ash-cloud': Object.freeze({
    id: 'ash-cloud',
    name: 'Ash Cloud',
    type: 'Fire',
    power: 30,
    accuracy: 95,
    effect: 'paralysis',
    effectChance: 20,
    priority: 0,
  }),

  // Water
  'brook-jet': Object.freeze({
    id: 'brook-jet',
    name: 'Brook Jet',
    type: 'Water',
    power: 45,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'mill-surge': Object.freeze({
    id: 'mill-surge',
    name: 'Mill Surge',
    type: 'Water',
    power: 65,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'rime-breath': Object.freeze({
    id: 'rime-breath',
    name: 'Rime Breath',
    type: 'Ice',
    power: 40,
    accuracy: 95,
    effect: 'freeze',
    effectChance: 20,
    priority: 0,
  }),
  'hoarfrost': Object.freeze({
    id: 'hoarfrost',
    name: 'Hoarfrost',
    type: 'Ice',
    power: 0,
    accuracy: 70,
    effect: 'freeze',
    effectChance: 100,
    priority: 0,
  }),

  // Flying
  'wing-buffet': Object.freeze({
    id: 'wing-buffet',
    name: 'Wing Buffet',
    type: 'Flying',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'gale-swoop': Object.freeze({
    id: 'gale-swoop',
    name: 'Gale Swoop',
    type: 'Flying',
    power: 60,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),

  // Poison
  'blight-nip': Object.freeze({
    id: 'blight-nip',
    name: 'Blight Nip',
    type: 'Poison',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'miasma-breath': Object.freeze({
    id: 'miasma-breath',
    name: 'Miasma Breath',
    type: 'Poison',
    power: 55,
    accuracy: 90,
    effect: 'paralysis',
    effectChance: 20,
    priority: 0,
  }),

  // Ground
  'loam-heave': Object.freeze({
    id: 'loam-heave',
    name: 'Loam Heave',
    type: 'Ground',
    power: 45,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'tusk-furrow': Object.freeze({
    id: 'tusk-furrow',
    name: 'Tusk Furrow',
    type: 'Ground',
    power: 60,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),

  // Rock
  'slate-hurl': Object.freeze({
    id: 'slate-hurl',
    name: 'Slate Hurl',
    type: 'Rock',
    power: 50,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'quarry-crush': Object.freeze({
    id: 'quarry-crush',
    name: 'Quarry Crush',
    type: 'Rock',
    power: 65,
    accuracy: 85,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'gravel-pelt': Object.freeze({
    id: 'gravel-pelt',
    name: 'Gravel Pelt',
    type: 'Rock',
    power: 35,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),

  // Ghost
  'grave-chill': Object.freeze({
    id: 'grave-chill',
    name: 'Grave Chill',
    type: 'Ghost',
    power: 40,
    accuracy: 100,
    effect: 'paralysis',
    effectChance: 25,
    priority: 0,
  }),
  'hollow-wail': Object.freeze({
    id: 'hollow-wail',
    name: 'Hollow Wail',
    type: 'Ghost',
    power: 55,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),

  // Bug
  'chitin-nip': Object.freeze({
    id: 'chitin-nip',
    name: 'Chitin Nip',
    type: 'Bug',
    power: 35,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'barb-swarm': Object.freeze({
    id: 'barb-swarm',
    name: 'Barb Swarm',
    type: 'Bug',
    power: 65,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'locust-scourge': Object.freeze({
    id: 'locust-scourge',
    name: 'Locust Scourge',
    type: 'Bug',
    power: 90,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'web-snare': Object.freeze({
    id: 'web-snare',
    name: 'Web Snare',
    type: 'Bug',
    power: 0,
    accuracy: 85,
    effect: 'paralysis',
    effectChance: 100,
    priority: 0,
  }),

  // Psychic
  'glamour-spark': Object.freeze({
    id: 'glamour-spark',
    name: 'Glamour Spark',
    type: 'Psychic',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'hex-pulse': Object.freeze({
    id: 'hex-pulse',
    name: 'Hex Pulse',
    type: 'Psychic',
    power: 65,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'mind-rend': Object.freeze({
    id: 'mind-rend',
    name: 'Mind Rend',
    type: 'Psychic',
    power: 90,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'witch-trance': Object.freeze({
    id: 'witch-trance',
    name: 'Witch Trance',
    type: 'Psychic',
    power: 0,
    accuracy: 75,
    effect: 'sleep',
    effectChance: 100,
    priority: 0,
  }),

  // Fighting
  'knuckle-blow': Object.freeze({
    id: 'knuckle-blow',
    name: 'Knuckle Blow',
    type: 'Fighting',
    power: 40,
    accuracy: 100,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'iron-grapple': Object.freeze({
    id: 'iron-grapple',
    name: 'Iron Grapple',
    type: 'Fighting',
    power: 65,
    accuracy: 95,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),
  'timber-breaker': Object.freeze({
    id: 'timber-breaker',
    name: 'Timber Breaker',
    type: 'Fighting',
    power: 90,
    accuracy: 90,
    effect: null,
    effectChance: 0,
    priority: 0,
  }),

  // Electric
  'marsh-spark': Object.freeze({
    id: 'marsh-spark',
    name: 'Marsh Spark',
    type: 'Electric',
    power: 40,
    accuracy: 100,
    effect: 'paralysis',
    effectChance: 10,
    priority: 0,
  }),
  'fen-bolt': Object.freeze({
    id: 'fen-bolt',
    name: 'Fen Bolt',
    type: 'Electric',
    power: 65,
    accuracy: 95,
    effect: 'paralysis',
    effectChance: 15,
    priority: 0,
  }),
  'storm-brand': Object.freeze({
    id: 'storm-brand',
    name: 'Storm Brand',
    type: 'Electric',
    power: 90,
    accuracy: 90,
    effect: 'paralysis',
    effectChance: 20,
    priority: 0,
  }),
  'static-glare': Object.freeze({
    id: 'static-glare',
    name: 'Static Glare',
    type: 'Electric',
    power: 0,
    accuracy: 85,
    effect: 'paralysis',
    effectChance: 100,
    priority: 0,
  }),
});

const SLICE_SPECIES = Object.freeze({
  // Starter lines
  sprig: Object.freeze({
    id: 'sprig',
    name: 'Sprig',
    types: ['Grass'],
    baseStats: { hp: 46, atk: 49, def: 49, spd: 46, spc: 64 },
    catchRate: 45,
    baseXp: 64,
    evolvesTo: 'briar-sapling',
    evolveLevel: 15,
    moves: ['briar-lash', 'drowse-spore', 'ram-charge', 'thorn-volley'],
  }),
  'briar-sapling': Object.freeze({
    id: 'briar-sapling',
    name: 'Briar Sapling',
    types: ['Grass'],
    baseStats: { hp: 62, atk: 62, def: 64, spd: 60, spc: 80 },
    catchRate: 45,
    baseXp: 140,
    evolvesTo: 'leshy',
    evolveLevel: 45,
    moves: ['briar-lash', 'thorn-volley', 'drowse-spore', 'root-snare'],
  }),
  leshy: Object.freeze({
    id: 'leshy',
    name: 'Leshy',
    types: ['Grass'],
    baseStats: { hp: 82, atk: 82, def: 84, spd: 78, spc: 100 },
    catchRate: 45,
    baseXp: 208,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['thorn-volley', 'root-snare', 'drowse-spore', 'claw-rend'],
  }),

  cindernewt: Object.freeze({
    id: 'cindernewt',
    name: 'Cindernewt',
    types: ['Fire'],
    baseStats: { hp: 42, atk: 54, def: 44, spd: 64, spc: 54 },
    catchRate: 45,
    baseXp: 65,
    evolvesTo: 'coalback',
    evolveLevel: 15,
    moves: ['cinder-spit', 'ram-charge', 'ash-cloud', 'hearth-flare'],
  }),
  coalback: Object.freeze({
    id: 'coalback',
    name: 'Coalback',
    types: ['Fire'],
    baseStats: { hp: 58, atk: 66, def: 58, spd: 78, spc: 68 },
    catchRate: 45,
    baseXp: 142,
    evolvesTo: 'great-salamander',
    evolveLevel: 45,
    moves: ['cinder-spit', 'hearth-flare', 'ash-cloud', 'claw-rend'],
  }),
  'great-salamander': Object.freeze({
    id: 'great-salamander',
    name: 'Great Salamander',
    types: ['Fire'],
    baseStats: { hp: 78, atk: 86, def: 78, spd: 96, spc: 88 },
    catchRate: 45,
    baseXp: 209,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['hearth-flare', 'cinder-spit', 'claw-rend', 'ash-cloud'],
  }),

  merecolt: Object.freeze({
    id: 'merecolt',
    name: 'Merecolt',
    types: ['Water'],
    baseStats: { hp: 46, atk: 48, def: 62, spd: 48, spc: 54 },
    catchRate: 45,
    baseXp: 66,
    evolvesTo: 'merehorse',
    evolveLevel: 15,
    moves: ['brook-jet', 'ram-charge', 'rime-breath', 'mill-surge'],
  }),
  merehorse: Object.freeze({
    id: 'merehorse',
    name: 'Merehorse',
    types: ['Water'],
    baseStats: { hp: 62, atk: 64, def: 78, spd: 62, spc: 68 },
    catchRate: 45,
    baseXp: 143,
    evolvesTo: 'kelpie',
    evolveLevel: 45,
    moves: ['brook-jet', 'mill-surge', 'rime-breath', 'swift-lunge'],
  }),
  kelpie: Object.freeze({
    id: 'kelpie',
    name: 'Kelpie',
    types: ['Water'],
    baseStats: { hp: 82, atk: 84, def: 96, spd: 80, spc: 86 },
    catchRate: 45,
    baseXp: 210,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['mill-surge', 'rime-breath', 'hoarfrost', 'claw-rend'],
  }),

  // Miller's Road (Z1) species + evolution lines
  hare: Object.freeze({
    id: 'hare',
    name: 'Hare',
    types: ['Normal'],
    baseStats: { hp: 38, atk: 48, def: 36, spd: 68, spc: 32 },
    catchRate: 255,
    baseXp: 56,
    evolvesTo: 'jackalope',
    evolveLevel: 15,
    moves: ['ram-charge', 'swift-lunge', 'lull-chant', 'claw-rend'],
  }),
  jackalope: Object.freeze({
    id: 'jackalope',
    name: 'Jackalope',
    types: ['Normal'],
    baseStats: { hp: 62, atk: 80, def: 58, spd: 96, spc: 54 },
    catchRate: 90,
    baseXp: 140,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['swift-lunge', 'claw-rend', 'ram-charge', 'numbing-glare'],
  }),

  rat: Object.freeze({
    id: 'rat',
    name: 'Rat',
    types: ['Normal', 'Poison'],
    baseStats: { hp: 34, atk: 52, def: 36, spd: 66, spc: 30 },
    catchRate: 255,
    baseXp: 57,
    evolvesTo: 'plague-rat',
    evolveLevel: 15,
    moves: ['ram-charge', 'blight-nip', 'swift-lunge', 'miasma-breath'],
  }),
  'plague-rat': Object.freeze({
    id: 'plague-rat',
    name: 'Plague Rat',
    types: ['Normal', 'Poison'],
    baseStats: { hp: 56, atk: 74, def: 56, spd: 82, spc: 48 },
    catchRate: 120,
    baseXp: 118,
    evolvesTo: 'the-rat-king',
    evolveLevel: 45,
    moves: ['blight-nip', 'miasma-breath', 'claw-rend', 'swift-lunge'],
  }),
  'the-rat-king': Object.freeze({
    id: 'the-rat-king',
    name: 'The Rat King',
    types: ['Normal', 'Poison'],
    baseStats: { hp: 80, atk: 96, def: 76, spd: 92, spc: 70 },
    catchRate: 45,
    baseXp: 190,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['miasma-breath', 'claw-rend', 'blight-nip', 'numbing-glare'],
  }),

  gob: Object.freeze({
    id: 'gob',
    name: 'Gob',
    types: ['Normal'],
    baseStats: { hp: 40, atk: 44, def: 40, spd: 46, spc: 32 },
    catchRate: 255,
    baseXp: 54,
    evolvesTo: 'goblin',
    evolveLevel: 15,
    moves: ['ram-charge', 'numbing-glare', 'claw-rend', 'swift-lunge'],
  }),
  goblin: Object.freeze({
    id: 'goblin',
    name: 'Goblin',
    types: ['Normal'],
    baseStats: { hp: 60, atk: 68, def: 58, spd: 64, spc: 48 },
    catchRate: 120,
    baseXp: 116,
    evolvesTo: 'hobgoblin',
    evolveLevel: 45,
    moves: ['claw-rend', 'numbing-glare', 'ram-charge', 'swift-lunge'],
  }),
  hobgoblin: Object.freeze({
    id: 'hobgoblin',
    name: 'Hobgoblin',
    types: ['Normal'],
    baseStats: { hp: 86, atk: 94, def: 78, spd: 74, spc: 64 },
    catchRate: 45,
    baseXp: 185,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['claw-rend', 'numbing-glare', 'swift-lunge', 'ram-charge'],
  }),

  raven: Object.freeze({
    id: 'raven',
    name: 'Raven',
    types: ['Normal', 'Flying'],
    baseStats: { hp: 40, atk: 48, def: 40, spd: 58, spc: 38 },
    catchRate: 255,
    baseXp: 58,
    evolvesTo: 'elder-raven',
    evolveLevel: 15,
    moves: ['wing-buffet', 'swift-lunge', 'ram-charge', 'gale-swoop'],
  }),
  'elder-raven': Object.freeze({
    id: 'elder-raven',
    name: 'Elder Raven',
    types: ['Normal', 'Flying'],
    baseStats: { hp: 72, atk: 78, def: 64, spd: 90, spc: 66 },
    catchRate: 75,
    baseXp: 162,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['gale-swoop', 'wing-buffet', 'swift-lunge', 'numbing-glare'],
  }),

  cockerel: Object.freeze({
    id: 'cockerel',
    name: 'Cockerel',
    types: ['Normal'],
    baseStats: { hp: 28, atk: 24, def: 32, spd: 44, spc: 22 },
    catchRate: 255,
    baseXp: 36,
    evolvesTo: 'cockatrice',
    evolveLevel: 15,
    moves: ['cracked-crow', 'ram-charge', 'swift-lunge', 'wing-buffet'],
  }),
  cockatrice: Object.freeze({
    id: 'cockatrice',
    name: 'Cockatrice',
    types: ['Poison', 'Flying'],
    baseStats: { hp: 78, atk: 96, def: 72, spd: 94, spc: 88 },
    catchRate: 45,
    baseXp: 196,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['miasma-breath', 'gale-swoop', 'numbing-glare', 'claw-rend'],
  }),

  kid: Object.freeze({
    id: 'kid',
    name: 'Kid',
    types: ['Normal', 'Ghost'],
    baseStats: { hp: 42, atk: 48, def: 44, spd: 52, spc: 44 },
    catchRate: 190,
    baseXp: 64,
    evolvesTo: 'scapegoat',
    evolveLevel: 15,
    moves: ['ram-charge', 'grave-chill', 'gravel-pelt', 'hollow-wail'],
  }),
  scapegoat: Object.freeze({
    id: 'scapegoat',
    name: 'Scapegoat',
    types: ['Normal', 'Ghost'],
    baseStats: { hp: 82, atk: 76, def: 76, spd: 72, spc: 84 },
    catchRate: 60,
    baseXp: 168,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['hollow-wail', 'grave-chill', 'lull-chant', 'claw-rend'],
  }),

  pip: Object.freeze({
    id: 'pip',
    name: 'Pip',
    types: ['Flying'],
    baseStats: { hp: 38, atk: 44, def: 35, spd: 62, spc: 40 },
    catchRate: 255,
    baseXp: 55,
    evolvesTo: 'leatherwing',
    evolveLevel: 15,
    moves: ['wing-buffet', 'swift-lunge', 'numbing-glare', 'gale-swoop'],
  }),
  leatherwing: Object.freeze({
    id: 'leatherwing',
    name: 'Leatherwing',
    types: ['Flying'],
    baseStats: { hp: 74, atk: 82, def: 66, spd: 94, spc: 74 },
    catchRate: 90,
    baseXp: 170,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['gale-swoop', 'wing-buffet', 'numbing-glare', 'claw-rend'],
  }),

  shoat: Object.freeze({
    id: 'shoat',
    name: 'Shoat',
    types: ['Normal', 'Ground'],
    baseStats: { hp: 50, atk: 58, def: 52, spd: 42, spc: 32 },
    catchRate: 190,
    baseXp: 70,
    evolvesTo: 'razorback',
    evolveLevel: 15,
    moves: ['ram-charge', 'loam-heave', 'claw-rend', 'tusk-furrow'],
  }),
  razorback: Object.freeze({
    id: 'razorback',
    name: 'Razorback',
    types: ['Normal', 'Ground'],
    baseStats: { hp: 84, atk: 96, def: 86, spd: 68, spc: 52 },
    catchRate: 75,
    baseXp: 174,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['tusk-furrow', 'loam-heave', 'claw-rend', 'ram-charge'],
  }),

  // Rock-type lines (Warden Ossian Grey's Stonebridge roster + evolutions)
  'clay-figure': Object.freeze({
    id: 'clay-figure',
    name: 'Clay Figure',
    types: ['Rock'],
    baseStats: { hp: 44, atk: 60, def: 78, spd: 24, spc: 30 },
    catchRate: 220,
    baseXp: 80,
    evolvesTo: 'stone-golem',
    evolveLevel: 15,
    moves: ['gravel-pelt', 'ram-charge', 'slate-hurl', 'quarry-crush'],
  }),
  'stone-golem': Object.freeze({
    id: 'stone-golem',
    name: 'Stone Golem',
    types: ['Rock'],
    baseStats: { hp: 84, atk: 102, def: 120, spd: 38, spc: 52 },
    catchRate: 45,
    baseXp: 180,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['quarry-crush', 'slate-hurl', 'loam-heave', 'ram-charge'],
  }),

  trollkin: Object.freeze({
    id: 'trollkin',
    name: 'Trollkin',
    types: ['Rock', 'Ground'],
    baseStats: { hp: 52, atk: 66, def: 82, spd: 28, spc: 32 },
    catchRate: 180,
    baseXp: 88,
    evolvesTo: 'troll',
    evolveLevel: 15,
    moves: ['gravel-pelt', 'loam-heave', 'slate-hurl', 'ram-charge'],
  }),
  troll: Object.freeze({
    id: 'troll',
    name: 'Troll',
    types: ['Rock', 'Ground'],
    baseStats: { hp: 92, atk: 106, def: 118, spd: 44, spc: 54 },
    catchRate: 45,
    baseXp: 186,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['quarry-crush', 'tusk-furrow', 'slate-hurl', 'claw-rend'],
  }),

  clank: Object.freeze({
    id: 'clank',
    name: 'Clank',
    types: ['Ghost', 'Rock'],
    baseStats: { hp: 44, atk: 54, def: 76, spd: 32, spc: 42 },
    catchRate: 180,
    baseXp: 84,
    evolvesTo: 'suit-of-armor',
    evolveLevel: 15,
    moves: ['gravel-pelt', 'grave-chill', 'ram-charge', 'slate-hurl'],
  }),
  'suit-of-armor': Object.freeze({
    id: 'suit-of-armor',
    name: 'Suit of Armor',
    types: ['Ghost', 'Rock'],
    baseStats: { hp: 64, atk: 76, def: 98, spd: 46, spc: 58 },
    catchRate: 90,
    baseXp: 144,
    evolvesTo: 'the-kingsguard',
    evolveLevel: 45,
    moves: ['slate-hurl', 'hollow-wail', 'grave-chill', 'claw-rend'],
  }),
  'the-kingsguard': Object.freeze({
    id: 'the-kingsguard',
    name: 'The Kingsguard',
    types: ['Ghost', 'Rock'],
    baseStats: { hp: 86, atk: 98, def: 124, spd: 60, spc: 76 },
    catchRate: 45,
    baseXp: 202,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['quarry-crush', 'hollow-wail', 'slate-hurl', 'claw-rend'],
  }),

  gargoyle: Object.freeze({
    id: 'gargoyle',
    name: 'Gargoyle',
    types: ['Rock', 'Flying'],
    baseStats: { hp: 54, atk: 62, def: 92, spd: 58, spc: 48 },
    catchRate: 45,
    baseXp: 112,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['slate-hurl', 'wing-buffet', 'gravel-pelt', 'quarry-crush'],
  }),

  // Fenwick Forest (Z2) & Thornwilds (Z3) species + Warden Pyke/Vole pools
  'moth-grub': Object.freeze({
    id: 'moth-grub',
    name: 'Moth Grub',
    types: ['Bug'],
    baseStats: { hp: 40, atk: 34, def: 38, spd: 36, spc: 44 },
    catchRate: 255,
    baseXp: 52,
    evolvesTo: 'pale-cocoon',
    evolveLevel: 15,
    moves: ['chitin-nip', 'ram-charge', 'web-snare', 'swift-lunge'],
  }),
  'pale-cocoon': Object.freeze({
    id: 'pale-cocoon',
    name: 'Pale Cocoon',
    types: ['Bug'],
    baseStats: { hp: 56, atk: 44, def: 62, spd: 46, spc: 68 },
    catchRate: 120,
    baseXp: 112,
    evolvesTo: 'mothman',
    evolveLevel: 45,
    moves: ['barb-swarm', 'chitin-nip', 'web-snare', 'claw-rend'],
  }),
  mothman: Object.freeze({
    id: 'mothman',
    name: 'Mothman',
    types: ['Bug', 'Psychic'],
    baseStats: { hp: 78, atk: 68, def: 70, spd: 102, spc: 104 },
    catchRate: 45,
    baseXp: 196,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['locust-scourge', 'mind-rend', 'web-snare', 'hex-pulse'],
  }),

  spinnet: Object.freeze({
    id: 'spinnet',
    name: 'Spinnet',
    types: ['Bug', 'Poison'],
    baseStats: { hp: 38, atk: 54, def: 38, spd: 58, spc: 42 },
    catchRate: 220,
    baseXp: 58,
    evolvesTo: 'the-widow',
    evolveLevel: 15,
    moves: ['chitin-nip', 'blight-nip', 'web-snare', 'swift-lunge'],
  }),
  'the-widow': Object.freeze({
    id: 'the-widow',
    name: 'The Widow',
    types: ['Bug', 'Poison'],
    baseStats: { hp: 68, atk: 88, def: 66, spd: 92, spc: 76 },
    catchRate: 75,
    baseXp: 168,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['locust-scourge', 'miasma-breath', 'web-snare', 'blight-nip'],
  }),

  'fox-cub': Object.freeze({
    id: 'fox-cub',
    name: 'Fox Cub',
    types: ['Psychic'],
    baseStats: { hp: 42, atk: 44, def: 40, spd: 68, spc: 62 },
    catchRate: 180,
    baseXp: 64,
    evolvesTo: 'three-tail-fox',
    evolveLevel: 15,
    moves: ['glamour-spark', 'ram-charge', 'witch-trance', 'swift-lunge'],
  }),
  'three-tail-fox': Object.freeze({
    id: 'three-tail-fox',
    name: 'Three-Tail Fox',
    types: ['Psychic'],
    baseStats: { hp: 60, atk: 60, def: 58, spd: 86, spc: 82 },
    catchRate: 90,
    baseXp: 142,
    evolvesTo: 'nine-tailed-kitsune',
    evolveLevel: 45,
    moves: ['hex-pulse', 'glamour-spark', 'witch-trance', 'claw-rend'],
  }),
  'nine-tailed-kitsune': Object.freeze({
    id: 'nine-tailed-kitsune',
    name: 'Nine-Tailed Kitsune',
    types: ['Psychic'],
    baseStats: { hp: 82, atk: 76, def: 76, spd: 104, spc: 110 },
    catchRate: 45,
    baseXp: 212,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['mind-rend', 'hex-pulse', 'witch-trance', 'claw-rend'],
  }),

  'timber-cub': Object.freeze({
    id: 'timber-cub',
    name: 'Timber Cub',
    types: ['Normal'],
    baseStats: { hp: 52, atk: 64, def: 48, spd: 48, spc: 34 },
    catchRate: 180,
    baseXp: 66,
    evolvesTo: 'woods-ape',
    evolveLevel: 15,
    moves: ['ram-charge', 'claw-rend', 'numbing-glare', 'swift-lunge'],
  }),
  'woods-ape': Object.freeze({
    id: 'woods-ape',
    name: 'Woods Ape',
    types: ['Fighting'],
    baseStats: { hp: 74, atk: 88, def: 68, spd: 66, spc: 48 },
    catchRate: 90,
    baseXp: 148,
    evolvesTo: 'sasquatch',
    evolveLevel: 45,
    moves: ['iron-grapple', 'knuckle-blow', 'claw-rend', 'numbing-glare'],
  }),
  sasquatch: Object.freeze({
    id: 'sasquatch',
    name: 'Sasquatch',
    types: ['Fighting'],
    baseStats: { hp: 102, atk: 112, def: 88, spd: 78, spc: 62 },
    catchRate: 45,
    baseXp: 214,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['timber-breaker', 'iron-grapple', 'claw-rend', 'numbing-glare'],
  }),

  'mandrake-sprout': Object.freeze({
    id: 'mandrake-sprout',
    name: 'Mandrake Sprout',
    types: ['Grass', 'Poison'],
    baseStats: { hp: 46, atk: 48, def: 46, spd: 42, spc: 64 },
    catchRate: 200,
    baseXp: 62,
    evolvesTo: 'mandrake',
    evolveLevel: 15,
    moves: ['briar-lash', 'blight-nip', 'drowse-spore', 'root-snare'],
  }),
  mandrake: Object.freeze({
    id: 'mandrake',
    name: 'Mandrake',
    types: ['Grass', 'Poison'],
    baseStats: { hp: 76, atk: 76, def: 72, spd: 66, spc: 94 },
    catchRate: 75,
    baseXp: 172,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['thorn-volley', 'miasma-breath', 'drowse-spore', 'blight-nip'],
  }),

  wispling: Object.freeze({
    id: 'wispling',
    name: 'Wispling',
    types: ['Ghost'],
    baseStats: { hp: 36, atk: 38, def: 36, spd: 64, spc: 68 },
    catchRate: 150,
    baseXp: 64,
    evolvesTo: 'will-o-the-wisp',
    evolveLevel: 15,
    moves: ['grave-chill', 'ram-charge', 'numbing-glare', 'lull-chant'],
  }),
  'will-o-the-wisp': Object.freeze({
    id: 'will-o-the-wisp',
    name: "Will-o'-the-Wisp",
    types: ['Ghost', 'Electric'],
    baseStats: { hp: 64, atk: 62, def: 60, spd: 96, spc: 102 },
    catchRate: 60,
    baseXp: 178,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['hollow-wail', 'storm-brand', 'static-glare', 'fen-bolt'],
  }),

  owlet: Object.freeze({
    id: 'owlet',
    name: 'Owlet',
    types: ['Flying', 'Ghost'],
    baseStats: { hp: 44, atk: 46, def: 42, spd: 60, spc: 54 },
    catchRate: 170,
    baseXp: 62,
    evolvesTo: 'strix',
    evolveLevel: 15,
    moves: ['wing-buffet', 'grave-chill', 'numbing-glare', 'swift-lunge'],
  }),
  strix: Object.freeze({
    id: 'strix',
    name: 'Strix',
    types: ['Flying', 'Ghost'],
    baseStats: { hp: 76, atk: 80, def: 70, spd: 92, spc: 88 },
    catchRate: 65,
    baseXp: 176,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['gale-swoop', 'hollow-wail', 'numbing-glare', 'grave-chill'],
  }),

  'grass-snake': Object.freeze({
    id: 'grass-snake',
    name: 'Grass Snake',
    types: ['Poison'],
    baseStats: { hp: 40, atk: 54, def: 40, spd: 64, spc: 42 },
    catchRate: 220,
    baseXp: 58,
    evolvesTo: 'hoop-snake',
    evolveLevel: 15,
    moves: ['blight-nip', 'ram-charge', 'swift-lunge', 'numbing-glare'],
  }),
  'hoop-snake': Object.freeze({
    id: 'hoop-snake',
    name: 'Hoop Snake',
    types: ['Poison'],
    baseStats: { hp: 70, atk: 86, def: 68, spd: 96, spc: 68 },
    catchRate: 75,
    baseXp: 168,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['miasma-breath', 'blight-nip', 'claw-rend', 'swift-lunge'],
  }),

  whelp: Object.freeze({
    id: 'whelp',
    name: 'Whelp',
    types: ['Fire'],
    baseStats: { hp: 46, atk: 58, def: 44, spd: 62, spc: 54 },
    catchRate: 170,
    baseXp: 66,
    evolvesTo: 'two-headed-hound',
    evolveLevel: 15,
    moves: ['cinder-spit', 'ram-charge', 'ash-cloud', 'swift-lunge'],
  }),
  'two-headed-hound': Object.freeze({
    id: 'two-headed-hound',
    name: 'Two-Headed Hound',
    types: ['Fire'],
    baseStats: { hp: 66, atk: 82, def: 62, spd: 80, spc: 76 },
    catchRate: 85,
    baseXp: 148,
    evolvesTo: 'cerberus',
    evolveLevel: 45,
    moves: ['hearth-flare', 'cinder-spit', 'claw-rend', 'ash-cloud'],
  }),
  cerberus: Object.freeze({
    id: 'cerberus',
    name: 'Cerberus',
    types: ['Fire'],
    baseStats: { hp: 90, atk: 108, def: 82, spd: 96, spc: 98 },
    catchRate: 45,
    baseXp: 215,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['hearth-flare', 'claw-rend', 'ash-cloud', 'cinder-spit'],
  }),

  soot: Object.freeze({
    id: 'soot',
    name: 'Soot',
    types: ['Normal'],
    baseStats: { hp: 44, atk: 42, def: 40, spd: 64, spc: 54 },
    catchRate: 180,
    baseXp: 60,
    evolvesTo: 'cait-sith',
    evolveLevel: 15,
    moves: ['ram-charge', 'lull-chant', 'swift-lunge', 'numbing-glare'],
  }),
  'cait-sith': Object.freeze({
    id: 'cait-sith',
    name: 'Cait Sìth',
    types: ['Ghost', 'Psychic'],
    baseStats: { hp: 78, atk: 72, def: 68, spd: 94, spc: 98 },
    catchRate: 60,
    baseXp: 182,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['hollow-wail', 'mind-rend', 'witch-trance', 'hex-pulse'],
  }),

  'fen-serpent': Object.freeze({
    id: 'fen-serpent',
    name: 'Fen Serpent',
    types: ['Water', 'Poison'],
    baseStats: { hp: 54, atk: 60, def: 52, spd: 58, spc: 62 },
    catchRate: 160,
    baseXp: 72,
    evolvesTo: 'hydra',
    evolveLevel: 15,
    moves: ['brook-jet', 'blight-nip', 'mill-surge', 'miasma-breath'],
  }),
  hydra: Object.freeze({
    id: 'hydra',
    name: 'Hydra',
    types: ['Poison'],
    baseStats: { hp: 92, atk: 96, def: 82, spd: 76, spc: 96 },
    catchRate: 50,
    baseXp: 192,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['miasma-breath', 'blight-nip', 'claw-rend', 'numbing-glare'],
  }),
  nuckelavee: Object.freeze({
    id: 'nuckelavee',
    name: 'Nuckelavee',
    types: ['Poison', 'Water'],
    baseStats: { hp: 74, atk: 82, def: 72, spd: 76, spc: 82 },
    catchRate: 55,
    baseXp: 174,
    evolvesTo: null,
    evolveLevel: null,
    moves: ['miasma-breath', 'mill-surge', 'blight-nip', 'brook-jet'],
  }),
});

/**
 * Gen 1-flavoured stat calculation (no DVs/StatExp overhead for clean slice math).
 */
function calcStatsFromSpecies(species, level) {
  const b = species.baseStats || species.stats || { hp: 45, atk: 45, def: 45, spd: 45, spc: 45 };
  const lvl = Math.max(1, Math.floor(level || 1));
  const hp = Math.floor(((b.hp * 2) * lvl) / 100) + lvl + 10;
  const atk = Math.floor(((b.atk * 2) * lvl) / 100) + 5;
  const def = Math.floor(((b.def * 2) * lvl) / 100) + 5;
  const spd = Math.floor(((b.spd * 2) * lvl) / 100) + 5;
  const spc = Math.floor(((b.spc ?? b.atk) * 2 * lvl) / 100) + 5;
  return { hp, maxHp: hp, atk, def, spd, spc };
}

/**
 * Simple Medium-Fast-style XP threshold to reach `level`.
 * Level 1 -> 0, Level 2 -> 8, Level 5 -> 125, etc.
 */
function xpForLevel(level) {
  const n = Math.max(1, Math.floor(level));
  if (n <= 1) return 0;
  return n * n * n;
}

function normalizeMove(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    return MOVES[raw] || {
      id: raw,
      name: raw.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      type: 'Normal',
      power: 40,
      accuracy: 100,
      effect: null,
      effectChance: 0,
      priority: 0,
    };
  }
  // Support both flat battle moves (effect: 'sleep', effectChance: 100) and
  // Chunk 1 engine/moves.js objects (effect: { kind: 'status', status, chance } or { kind: 'priority', priority }).
  let effect = null;
  let effectChance = 0;
  let priority = typeof raw.priority === 'number' ? raw.priority : 0;

  if (typeof raw.effect === 'string') {
    effect = raw.effect;
    effectChance = typeof raw.effectChance === 'number' ? raw.effectChance : 100;
  } else if (raw.effect && typeof raw.effect === 'object') {
    if (raw.effect.kind === 'status' && raw.effect.status) {
      effect = raw.effect.status;
      const ch = raw.effect.chance;
      if (typeof ch === 'number') {
        effectChance = ch <= 1 ? Math.round(ch * 100) : ch;
      } else {
        effectChance = 100;
      }
    } else if (raw.effect.kind === 'priority' && typeof raw.effect.priority === 'number') {
      priority = raw.effect.priority;
    }
  } else if (typeof raw.status === 'string') {
    effect = raw.status;
    effectChance = typeof raw.effectChance === 'number' ? raw.effectChance : 100;
  }

  return {
    id: raw.id || raw.name?.toLowerCase().replace(/\s+/g, '-') || 'strike',
    name: raw.name || 'Strike',
    type: raw.type || 'Normal',
    power: typeof raw.power === 'number' ? raw.power : 0,
    accuracy: typeof raw.accuracy === 'number' ? raw.accuracy : 100,
    effect,
    effectChance,
    priority,
    highCrit: Boolean(raw.highCrit),
  };
}

/**
 * Create a clean adapter that lets Chunk 3 consume Chunk 1 (engine/) if passed,
 * while falling back cleanly to built-in slice data when running standalone.
 */
function createEngineAdapter(engine = null) {
  function getSpecies(speciesId) {
    if (engine) {
      if (typeof engine.getSpecies === 'function') {
        const s = engine.getSpecies(speciesId);
        if (s) return s;
      }
      if (engine.species && engine.species[speciesId]) {
        return engine.species[speciesId];
      }
      if (engine.SPECIES && engine.SPECIES[speciesId]) {
        return engine.SPECIES[speciesId];
      }
    }
    return SLICE_SPECIES[speciesId] || {
      id: speciesId,
      name: String(speciesId || 'Monster')
        .replace(/-/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase()),
      types: ['Normal'],
      baseStats: { hp: 45, atk: 45, def: 45, spd: 45, spc: 45 },
      catchRate: 150,
      baseXp: 60,
      evolvesTo: null,
      evolveLevel: null,
      moves: ['ram-charge', 'swift-lunge', 'numbing-glare', 'claw-rend'],
    };
  }

  function getStats(monster) {
    if (engine) {
      if (typeof engine.getStats === 'function') {
        const st = engine.getStats(monster);
        if (st) {
          const maxHp = st.maxHp ?? st.hp ?? 20;
          return {
            hp: maxHp,
            maxHp,
            atk: st.atk ?? st.attack ?? 10,
            def: st.def ?? st.defense ?? 10,
            spd: st.spd ?? st.speed ?? 10,
            spc: st.spc ?? st.special ?? st.atk ?? 10,
          };
        }
      }
      if (typeof engine.calcStats === 'function') {
        const sp = getSpecies(monster.speciesId);
        const st = engine.calcStats(sp, monster.level);
        if (st) {
          const maxHp = st.maxHp ?? st.hp ?? 20;
          return {
            hp: maxHp,
            maxHp,
            atk: st.atk ?? st.attack ?? 10,
            def: st.def ?? st.defense ?? 10,
            spd: st.spd ?? st.speed ?? 10,
            spc: st.spc ?? st.special ?? st.atk ?? 10,
          };
        }
      }
    }
    const species = getSpecies(monster.speciesId);
    return calcStatsFromSpecies(species, monster.level);
  }

  function getMaxHp(monster) {
    return getStats(monster).maxHp;
  }

  function getMove(moveRef) {
    if (typeof moveRef === 'object' && moveRef !== null) {
      return normalizeMove(moveRef);
    }
    if (engine) {
      if (typeof engine.getMove === 'function') {
        const m = engine.getMove(moveRef);
        if (m) return normalizeMove(m);
      }
      if (engine.moves && engine.moves[moveRef]) {
        return normalizeMove(engine.moves[moveRef]);
      }
      if (engine.MOVES && engine.MOVES[moveRef]) {
        return normalizeMove(engine.MOVES[moveRef]);
      }
    }
    return normalizeMove(moveRef);
  }

  function getMoves(monster) {
    if (Array.isArray(monster.moves) && monster.moves.length > 0) {
      return monster.moves.map(getMove).filter(Boolean);
    }
    if (engine && typeof engine.getMovesForMonster === 'function') {
      const list = engine.getMovesForMonster(monster);
      if (Array.isArray(list) && list.length > 0) {
        return list.map(getMove).filter(Boolean);
      }
    }
    if (engine && typeof engine.getMovesForSpecies === 'function') {
      const list = engine.getMovesForSpecies(monster.speciesId, monster.level);
      if (Array.isArray(list) && list.length > 0) {
        return list.map(getMove).filter(Boolean);
      }
    }
    if (engine && typeof engine.getMoves === 'function') {
      const list = engine.getMoves(monster);
      if (Array.isArray(list) && list.length > 0) {
        return list.map(getMove).filter(Boolean);
      }
    }
    const species = getSpecies(monster.speciesId);
    const rawList = Array.isArray(species.moves) && species.moves.length > 0
      ? species.moves
      : Array.isArray(species.learnset) && species.learnset.length > 0
        ? species.learnset
        : ['ram-charge', 'swift-lunge', 'numbing-glare', 'claw-rend'];
    return rawList.map(getMove).filter(Boolean);
  }

  function getXpForLevel(level) {
    if (engine && typeof engine.xpForLevel === 'function') {
      return engine.xpForLevel(level);
    }
    return xpForLevel(level);
  }

  function getEvolution(species, level) {
    const targetId =
      species.evolvesTo ||
      species.evolves_to_id ||
      (species.evolution && species.evolution.to) ||
      null;
    const reqLevel =
      species.evolveLevel ??
      species.evolve_level ??
      (species.evolution ? species.evolution.level : null) ??
      null;
    if (!targetId || reqLevel === null) return null;
    if (level >= reqLevel) {
      const nextSpecies = getSpecies(targetId);
      if (nextSpecies) return nextSpecies;
    }
    return null;
  }

  function createMonsterInstance(speciesId, level, sealTier = 'clay') {
    const species = getSpecies(speciesId);
    const stats = calcStatsFromSpecies(species, level);
    return {
      speciesId: species.id || speciesId,
      level,
      xp: getXpForLevel(level),
      hp: stats.maxHp,
      status: null,
      sealTier,
    };
  }

  return {
    getSpecies,
    getStats,
    getMaxHp,
    getMove,
    getMoves,
    getXpForLevel,
    getEvolution,
    createMonsterInstance,
  };
}

const OSSIAN_GREY = Object.freeze({
  id: 'ossian-grey',
  name: 'Warden Ossian Grey',
  title: 'Warden of the North Wall',
  town: 'stonebridge',
  crestId: 'stonebridge',
  crestName: 'Crest of Stonebridge',
  pageId: 'stonebridge',
  pageName: 'First Binding Page',
  flag: 'wardenStonebridgeDefeated',
  extraFlag: 'wardenOssianDefeated',
  pronoun: 'his',
  coinReward: 150,
  teamSpec: Object.freeze([
    Object.freeze({ speciesId: 'clay-figure', level: 18 }),
    Object.freeze({ speciesId: 'trollkin', level: 19 }),
    Object.freeze({ speciesId: 'gargoyle', level: 19 }),
  ]),
});

const MAUDLIN_PYKE = Object.freeze({
  id: 'maudlin-pyke',
  name: 'Warden Maudlin Pyke',
  title: 'Warden of the River Ford',
  town: 'marshgate',
  crestId: 'fen',
  crestName: 'Fen Crest',
  pageId: 'page-2',
  pageName: 'Second Binding Page',
  flag: 'wardenMarshgateDefeated',
  extraFlag: 'wardenPykeDefeated',
  pronoun: 'her',
  coinReward: 250,
  teamSpec: Object.freeze([
    Object.freeze({ speciesId: 'fen-serpent', level: 27 }),
    Object.freeze({ speciesId: 'merehorse', level: 28 }),
    Object.freeze({ speciesId: 'nuckelavee', level: 30 }),
  ]),
});

const CASSIAN_VOLE = Object.freeze({
  id: 'cassian-vole',
  name: 'Warden Cassian Vole',
  title: "Warden of the King's Wood",
  town: 'thornbury',
  crestId: 'thorn',
  crestName: 'Thorn Crest',
  pageId: 'page-3',
  pageName: 'Third Binding Page',
  flag: 'wardenThornburyDefeated',
  extraFlag: 'wardenVoleDefeated',
  pronoun: 'his',
  coinReward: 350,
  teamSpec: Object.freeze([
    Object.freeze({ speciesId: 'briar-sapling', level: 35 }),
    Object.freeze({ speciesId: 'hoop-snake', level: 36 }),
    Object.freeze({ speciesId: 'mandrake', level: 38 }),
  ]),
});

const WARDEN_SPECS = Object.freeze({
  'ossian-grey': OSSIAN_GREY,
  'maudlin-pyke': MAUDLIN_PYKE,
  'cassian-vole': CASSIAN_VOLE,
});

function getWardenSpec(wardenId = 'ossian-grey') {
  return WARDEN_SPECS[wardenId] || OSSIAN_GREY;
}

/**
 * Build a Warden's 3-monster team.
 * Supports both createWardenTeam(engine) (Ossian Grey, backward-compatible)
 * and createWardenTeam(wardenId, engine).
 */
function createWardenTeam(wardenIdOrEngine = null, maybeEngine = null) {
  let wardenId = 'ossian-grey';
  let engine = null;
  if (typeof wardenIdOrEngine === 'string') {
    wardenId = wardenIdOrEngine;
    engine = maybeEngine;
  } else {
    engine = wardenIdOrEngine;
  }
  const spec = getWardenSpec(wardenId);
  const adapter = createEngineAdapter(engine);
  return spec.teamSpec.map(({ speciesId, level }) =>
    adapter.createMonsterInstance(speciesId, level, 'iron')
  );
}

function createPykeTeam(engine = null) {
  return createWardenTeam('maudlin-pyke', engine);
}

function createVoleTeam(engine = null) {
  return createWardenTeam('cassian-vole', engine);
}

__exports.MOVES = MOVES;
__exports.SLICE_SPECIES = SLICE_SPECIES;
__exports.calcStatsFromSpecies = calcStatsFromSpecies;
__exports.xpForLevel = xpForLevel;
__exports.normalizeMove = normalizeMove;
__exports.createEngineAdapter = createEngineAdapter;
__exports.OSSIAN_GREY = OSSIAN_GREY;
__exports.MAUDLIN_PYKE = MAUDLIN_PYKE;
__exports.CASSIAN_VOLE = CASSIAN_VOLE;
__exports.WARDEN_SPECS = WARDEN_SPECS;
__exports.getWardenSpec = getWardenSpec;
__exports.createWardenTeam = createWardenTeam;
__exports.createPykeTeam = createPykeTeam;
__exports.createVoleTeam = createVoleTeam;

});

__define("battle/typeChart.js", function (__exports, __require, __dynImport) {
// Type effectiveness chart and physical/special split (Gen 1 skeleton, original game).
// Covers all 15 types including every type present in the proof slice:
// Normal, Flying, Grass, Fire, Water, Rock, Poison, Ghost, Ground
// (plus Electric, Ice, Fighting, Psychic, Bug, Dragon for full compatibility).

const SPECIAL_TYPES = new Set([
  'Fire',
  'Water',
  'Grass',
  'Electric',
  'Psychic',
  'Ice',
  'Dragon',
]);

function isSpecialType(type) {
  return SPECIAL_TYPES.has(type);
}

// Non-neutral matchups only; omitted pairs default to 1.0.
// Values: 2 (super effective), 0.5 (not very effective), 0 (no effect).
const TYPE_CHART = Object.freeze({
  Normal: Object.freeze({
    Rock: 0.5,
    Ghost: 0,
  }),
  Fighting: Object.freeze({
    Normal: 2,
    Rock: 2,
    Ice: 2,
    Poison: 0.5,
    Flying: 0.5,
    Psychic: 0.5,
    Bug: 0.5,
    Ghost: 0,
  }),
  Flying: Object.freeze({
    Fighting: 2,
    Bug: 2,
    Grass: 2,
    Electric: 0.5,
    Rock: 0.5,
  }),
  Poison: Object.freeze({
    Grass: 2,
    Bug: 2,
    Poison: 0.5,
    Ground: 0.5,
    Rock: 0.5,
    Ghost: 0.5,
  }),
  Ground: Object.freeze({
    Fire: 2,
    Electric: 2,
    Rock: 2,
    Poison: 2,
    Grass: 0.5,
    Bug: 0.5,
    Flying: 0,
  }),
  Rock: Object.freeze({
    Fire: 2,
    Flying: 2,
    Bug: 2,
    Ice: 2,
    Fighting: 0.5,
    Ground: 0.5,
  }),
  Bug: Object.freeze({
    Grass: 2,
    Psychic: 2,
    Poison: 2,
    Fire: 0.5,
    Fighting: 0.5,
    Flying: 0.5,
    Ghost: 0.5,
  }),
  Ghost: Object.freeze({
    Ghost: 2,
    Psychic: 2,
    Normal: 0,
  }),
  Fire: Object.freeze({
    Grass: 2,
    Ice: 2,
    Bug: 2,
    Fire: 0.5,
    Water: 0.5,
    Rock: 0.5,
    Dragon: 0.5,
  }),
  Water: Object.freeze({
    Fire: 2,
    Ground: 2,
    Rock: 2,
    Water: 0.5,
    Grass: 0.5,
    Dragon: 0.5,
  }),
  Grass: Object.freeze({
    Water: 2,
    Ground: 2,
    Rock: 2,
    Fire: 0.5,
    Grass: 0.5,
    Poison: 0.5,
    Flying: 0.5,
    Bug: 0.5,
    Dragon: 0.5,
  }),
  Electric: Object.freeze({
    Water: 2,
    Flying: 2,
    Electric: 0.5,
    Grass: 0.5,
    Dragon: 0.5,
    Ground: 0,
  }),
  Psychic: Object.freeze({
    Fighting: 2,
    Poison: 2,
    Psychic: 0.5,
  }),
  Ice: Object.freeze({
    Grass: 2,
    Ground: 2,
    Flying: 2,
    Dragon: 2,
    Water: 0.5,
    Ice: 0.5,
  }),
  Dragon: Object.freeze({
    Dragon: 2,
  }),
});

/**
 * Compute sequential type effectiveness multiplier against a defender's types.
 * @param {string} moveType
 * @param {string[]} defenderTypes
 * @returns {{ multiplier: number, relation: 'immune'|'resist'|'neutral'|'super' }}
 */
function getTypeEffectiveness(moveType, defenderTypes) {
  const row = TYPE_CHART[moveType] || {};
  let multiplier = 1;
  for (const defType of defenderTypes || []) {
    if (Object.prototype.hasOwnProperty.call(row, defType)) {
      multiplier *= row[defType];
    }
  }
  let relation = 'neutral';
  if (multiplier === 0) relation = 'immune';
  else if (multiplier > 1) relation = 'super';
  else if (multiplier < 1) relation = 'resist';
  return { multiplier, relation };
}

__exports.SPECIAL_TYPES = SPECIAL_TYPES;
__exports.isSpecialType = isSpecialType;
__exports.TYPE_CHART = TYPE_CHART;
__exports.getTypeEffectiveness = getTypeEffectiveness;

});

__define("engine/data.js", function (__exports, __require, __dynImport) {
// AUTO-GENERATED by engine/generate-data.js from ../../game/monsters.json
// and ../../game/encounters.json (tables Z1, Z2, Z3). Do not hand-edit; re-run the generator.
// Pure ES module, zero dependencies, browser- and Node-safe.

const { MOVES, getMove } = __require("engine/moves.js");



const SLICE_META = Object.freeze({
  speciesCount: 62,
  sources: Object.freeze([
    'game/monsters.json',
    'game/encounters.json#millers-road',
    'game/encounters.json#fenwick-forest',
    'game/encounters.json#thornwilds',
  ]),
  includes: Object.freeze([
    'Starter lines (Sprig, Cindernewt, Merecolt)',
    'The Miller\'s Road (Z1) species and full evolution lines',
    'Fenwick Forest (Z2) species and full evolution lines',
    'The Thornwilds (Z3) species and full evolution lines',
    'Warden Ossian Grey (Rock), Maudlin Pyke (Water/Poison), and Cassian Vole (Grass/Poison) lines',
  ]),
});

const STARTER_IDS = Object.freeze([
  "sprig",
  "cindernewt",
  "merecolt"
]);

const Z1_SPECIES_IDS = Object.freeze([
  "hare",
  "rat",
  "gob",
  "raven",
  "shoat",
  "cockerel",
  "kid",
  "jackalope",
  "goblin"
]);

const Z2_SPECIES_IDS = Object.freeze([
  "moth-grub",
  "spinnet",
  "sprig",
  "fox-cub",
  "timber-cub",
  "raven",
  "mandrake-sprout",
  "wispling",
  "owlet"
]);

const Z3_SPECIES_IDS = Object.freeze([
  "sprig",
  "mandrake-sprout",
  "timber-cub",
  "grass-snake",
  "gob",
  "whelp",
  "fox-cub",
  "cindernewt",
  "soot"
]);

const WARDEN_ROCK_IDS = Object.freeze([
  "clay-figure",
  "stone-golem",
  "gargoyle",
  "clank",
  "suit-of-armor",
  "the-kingsguard",
  "trollkin",
  "troll"
]);

const WARDEN_MARSHGATE_IDS = Object.freeze([
  "fen-serpent",
  "merehorse",
  "nuckelavee"
]);

const WARDEN_THORNBURY_IDS = Object.freeze([
  "briar-sapling",
  "hoop-snake",
  "mandrake"
]);

const SPECIES = Object.freeze({
  "hare": {
    "id": "hare",
    "name": "Hare",
    "types": [
      "Normal"
    ],
    "stage": "base",
    "line": "The Hare's Story",
    "description": "An ordinary long-eared hare of the first roads — the animal before the story.",
    "baseStats": {
      "hp": 38,
      "atk": 46,
      "def": 35,
      "spd": 68,
      "spc": 32
    },
    "catchRate": 255,
    "baseXp": 55,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "jackalope",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "savage-howl",
      "bristle-guard",
      "swift-lunge"
    ]
  },
  "jackalope": {
    "id": "jackalope",
    "name": "Jackalope",
    "types": [
      "Normal"
    ],
    "stage": "final",
    "line": "The Hare's Story",
    "description": "The hare of the tall tales: antlered, impossible to corner, and too fast to argue with.",
    "baseStats": {
      "hp": 64,
      "atk": 82,
      "def": 58,
      "spd": 106,
      "spc": 56
    },
    "catchRate": 90,
    "baseXp": 148,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "hare",
    "learnset": [
      "war-charge",
      "feral-maul",
      "savage-howl",
      "swift-lunge"
    ]
  },
  "raven": {
    "id": "raven",
    "name": "Raven",
    "types": [
      "Normal",
      "Flying"
    ],
    "stage": "base",
    "line": "The Raven",
    "description": "A common black raven, clever and watching, who collects bright things and secrets.",
    "baseStats": {
      "hp": 42,
      "atk": 50,
      "def": 40,
      "spd": 62,
      "spc": 44
    },
    "catchRate": 220,
    "baseXp": 58,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "elder-raven",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "talon-rake",
      "savage-howl",
      "shrill-screech"
    ]
  },
  "elder-raven": {
    "id": "elder-raven",
    "name": "Elder Raven",
    "types": [
      "Normal",
      "Flying"
    ],
    "stage": "final",
    "line": "The Raven",
    "description": "An ancient raven who has watched a hundred years of roads and remembers every traveler on them.",
    "baseStats": {
      "hp": 74,
      "atk": 82,
      "def": 68,
      "spd": 94,
      "spc": 82
    },
    "catchRate": 75,
    "baseXp": 168,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "raven",
    "learnset": [
      "war-charge",
      "tempest-swoop",
      "savage-howl",
      "gale-dive"
    ]
  },
  "sprig": {
    "id": "sprig",
    "name": "Sprig",
    "types": [
      "Grass"
    ],
    "stage": "base",
    "line": "The Forest Lord",
    "description": "A small green shoot with feet and opinions. One of the three partners the Royal Bestiarist offers a new tamer.",
    "baseStats": {
      "hp": 46,
      "atk": 48,
      "def": 50,
      "spd": 44,
      "spc": 64
    },
    "catchRate": 45,
    "baseXp": 64,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "briar-sapling",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "briar-lash",
      "shoulder-bash",
      "drowsy-pollen",
      "numbing-spore"
    ]
  },
  "briar-sapling": {
    "id": "briar-sapling",
    "name": "Briar Sapling",
    "types": [
      "Grass"
    ],
    "stage": "mid",
    "line": "The Forest Lord",
    "description": "A thorny young tree-thing, taller and stranger, whose roots already listen to the whole wood.",
    "baseStats": {
      "hp": 62,
      "atk": 64,
      "def": 66,
      "spd": 58,
      "spc": 80
    },
    "catchRate": 45,
    "baseXp": 141,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "leshy",
      "level": 45
    },
    "evolvesFrom": "sprig",
    "learnset": [
      "nettle-volley",
      "briar-lash",
      "drowsy-pollen",
      "feral-maul"
    ]
  },
  "leshy": {
    "id": "leshy",
    "name": "Leshy",
    "types": [
      "Grass"
    ],
    "stage": "final",
    "line": "The Forest Lord",
    "description": "The forest lord of Slavic lore, who leads travelers astray and guards the deep woods as his own hall.",
    "baseStats": {
      "hp": 84,
      "atk": 82,
      "def": 86,
      "spd": 76,
      "spc": 102
    },
    "catchRate": 45,
    "baseXp": 208,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "briar-sapling",
    "learnset": [
      "forest-wrath",
      "nettle-volley",
      "drowsy-pollen",
      "war-charge"
    ]
  },
  "cindernewt": {
    "id": "cindernewt",
    "name": "Cindernewt",
    "types": [
      "Fire"
    ],
    "stage": "base",
    "line": "The Fire-Lizard",
    "description": "A soot-dark newt who sleeps in warm ashes. One of the three partners the Royal Bestiarist offers a new tamer.",
    "baseStats": {
      "hp": 40,
      "atk": 54,
      "def": 44,
      "spd": 64,
      "spc": 52
    },
    "catchRate": 45,
    "baseXp": 65,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "coalback",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "hearth-spark",
      "shoulder-bash",
      "ash-cloud",
      "savage-howl"
    ]
  },
  "coalback": {
    "id": "coalback",
    "name": "Coalback",
    "types": [
      "Fire"
    ],
    "stage": "mid",
    "line": "The Fire-Lizard",
    "description": "Its back glows like a banked coal; it is happiest sleeping in the forge while the smith works around it.",
    "baseStats": {
      "hp": 58,
      "atk": 68,
      "def": 60,
      "spd": 78,
      "spc": 68
    },
    "catchRate": 45,
    "baseXp": 142,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "great-salamander",
      "level": 45
    },
    "evolvesFrom": "cindernewt",
    "learnset": [
      "cinder-jet",
      "hearth-spark",
      "ash-cloud",
      "feral-maul"
    ]
  },
  "great-salamander": {
    "id": "great-salamander",
    "name": "Great Salamander",
    "types": [
      "Fire"
    ],
    "stage": "final",
    "line": "The Fire-Lizard",
    "description": "The salamander of legend, born in fire and at home in the heart of the furnace, unburned by any flame.",
    "baseStats": {
      "hp": 80,
      "atk": 88,
      "def": 80,
      "spd": 96,
      "spc": 90
    },
    "catchRate": 45,
    "baseXp": 209,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "coalback",
    "learnset": [
      "forge-blaze",
      "cinder-jet",
      "ash-cloud",
      "war-charge"
    ]
  },
  "merecolt": {
    "id": "merecolt",
    "name": "Merecolt",
    "types": [
      "Water"
    ],
    "stage": "base",
    "line": "The Drowning Horse",
    "description": "A water colt who plays in the shallows and means no harm — yet. One of the three partners the Royal Bestiarist offers a new tamer.",
    "baseStats": {
      "hp": 45,
      "atk": 48,
      "def": 62,
      "spd": 46,
      "spc": 53
    },
    "catchRate": 45,
    "baseXp": 66,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "merehorse",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "brook-jet",
      "shoulder-bash",
      "river-mist",
      "bristle-guard"
    ]
  },
  "merehorse": {
    "id": "merehorse",
    "name": "Merehorse",
    "types": [
      "Water"
    ],
    "stage": "mid",
    "line": "The Drowning Horse",
    "description": "A sleek mere-horse, beautiful and wrong; its coat is always wet and its eyes follow riders.",
    "baseStats": {
      "hp": 60,
      "atk": 64,
      "def": 78,
      "spd": 62,
      "spc": 68
    },
    "catchRate": 45,
    "baseXp": 143,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "kelpie",
      "level": 45
    },
    "evolvesFrom": "merecolt",
    "learnset": [
      "chill-surge",
      "brook-jet",
      "river-mist",
      "feral-maul"
    ]
  },
  "kelpie": {
    "id": "kelpie",
    "name": "Kelpie",
    "types": [
      "Water"
    ],
    "stage": "final",
    "line": "The Drowning Horse",
    "description": "The drowning horse of Scottish lore. Whoever mounts it cannot let go, and the water is never far.",
    "baseStats": {
      "hp": 82,
      "atk": 86,
      "def": 96,
      "spd": 82,
      "spc": 88
    },
    "catchRate": 45,
    "baseXp": 210,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "merehorse",
    "learnset": [
      "abyssal-tide",
      "chill-surge",
      "river-mist",
      "war-charge"
    ]
  },
  "moth-grub": {
    "id": "moth-grub",
    "name": "Moth Grub",
    "types": [
      "Bug"
    ],
    "stage": "base",
    "line": "The Omen",
    "description": "A fat, harmless grub who dreams of wings and wakes before every disaster in the parish.",
    "baseStats": {
      "hp": 40,
      "atk": 34,
      "def": 38,
      "spd": 36,
      "spc": 44
    },
    "catchRate": 255,
    "baseXp": 52,
    "xpCurve": "fast",
    "evolution": {
      "to": "pale-cocoon",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "chitin-nip",
      "shoulder-bash",
      "web-snare",
      "bristle-guard"
    ]
  },
  "pale-cocoon": {
    "id": "pale-cocoon",
    "name": "Pale Cocoon",
    "types": [
      "Bug"
    ],
    "stage": "mid",
    "line": "The Omen",
    "description": "A still, pale cocoon. Inside, something is rearranging itself around a pair of red eyes.",
    "baseStats": {
      "hp": 56,
      "atk": 44,
      "def": 62,
      "spd": 46,
      "spc": 68
    },
    "catchRate": 120,
    "baseXp": 112,
    "xpCurve": "fast",
    "evolution": {
      "to": "mothman",
      "level": 45
    },
    "evolvesFrom": "moth-grub",
    "learnset": [
      "barb-swarm",
      "chitin-nip",
      "web-snare",
      "feral-maul"
    ]
  },
  "mothman": {
    "id": "mothman",
    "name": "Mothman",
    "types": [
      "Bug",
      "Psychic"
    ],
    "stage": "final",
    "line": "The Omen",
    "description": "The omen himself: red eyes in the dark before disaster, gone before anyone can ask what he saw.",
    "baseStats": {
      "hp": 78,
      "atk": 68,
      "def": 70,
      "spd": 102,
      "spc": 104
    },
    "catchRate": 45,
    "baseXp": 196,
    "xpCurve": "fast",
    "evolution": null,
    "evolvesFrom": "pale-cocoon",
    "learnset": [
      "locust-scourge",
      "mind-rend",
      "web-snare",
      "hex-pulse"
    ]
  },
  "fox-cub": {
    "id": "fox-cub",
    "name": "Fox Cub",
    "types": [
      "Psychic"
    ],
    "stage": "base",
    "line": "The Nine Tails",
    "description": "A bright fox cub with one tail and a hundred small illusions it has not yet learned to control.",
    "baseStats": {
      "hp": 42,
      "atk": 44,
      "def": 40,
      "spd": 68,
      "spc": 62
    },
    "catchRate": 180,
    "baseXp": 64,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "three-tail-fox",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "glamour-spark",
      "shoulder-bash",
      "witch-trance",
      "savage-howl"
    ]
  },
  "three-tail-fox": {
    "id": "three-tail-fox",
    "name": "Three-Tail Fox",
    "types": [
      "Psychic"
    ],
    "stage": "mid",
    "line": "The Nine Tails",
    "description": "Three tails now, and its tricks have stopped being funny to the villages it haunts.",
    "baseStats": {
      "hp": 60,
      "atk": 60,
      "def": 58,
      "spd": 86,
      "spc": 82
    },
    "catchRate": 90,
    "baseXp": 142,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "nine-tailed-kitsune",
      "level": 45
    },
    "evolvesFrom": "fox-cub",
    "learnset": [
      "hex-pulse",
      "glamour-spark",
      "witch-trance",
      "feral-maul"
    ]
  },
  "nine-tailed-kitsune": {
    "id": "nine-tailed-kitsune",
    "name": "Nine-Tailed Kitsune",
    "types": [
      "Psychic"
    ],
    "stage": "final",
    "line": "The Nine Tails",
    "description": "The nine-tailed fox of Japanese lore: illusionist, trickster, and very, very old.",
    "baseStats": {
      "hp": 82,
      "atk": 76,
      "def": 76,
      "spd": 104,
      "spc": 110
    },
    "catchRate": 45,
    "baseXp": 212,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "three-tail-fox",
    "learnset": [
      "mind-rend",
      "hex-pulse",
      "witch-trance",
      "war-charge"
    ]
  },
  "whelp": {
    "id": "whelp",
    "name": "Whelp",
    "types": [
      "Fire"
    ],
    "stage": "base",
    "line": "The Gate Hound",
    "description": "A sooty hound pup with one head, warm paws, and a growl like a struck match.",
    "baseStats": {
      "hp": 46,
      "atk": 58,
      "def": 44,
      "spd": 62,
      "spc": 54
    },
    "catchRate": 170,
    "baseXp": 66,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "two-headed-hound",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "hearth-spark",
      "shoulder-bash",
      "ash-cloud",
      "savage-howl"
    ]
  },
  "two-headed-hound": {
    "id": "two-headed-hound",
    "name": "Two-Headed Hound",
    "types": [
      "Fire"
    ],
    "stage": "mid",
    "line": "The Gate Hound",
    "description": "Two heads, two tempers, one body; it guards whatever it is standing in front of, gate or not.",
    "baseStats": {
      "hp": 66,
      "atk": 82,
      "def": 62,
      "spd": 80,
      "spc": 76
    },
    "catchRate": 85,
    "baseXp": 148,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "cerberus",
      "level": 45
    },
    "evolvesFrom": "whelp",
    "learnset": [
      "cinder-jet",
      "hearth-spark",
      "ash-cloud",
      "feral-maul"
    ]
  },
  "cerberus": {
    "id": "cerberus",
    "name": "Cerberus",
    "types": [
      "Fire"
    ],
    "stage": "final",
    "line": "The Gate Hound",
    "description": "The three-headed hound who guards the gate of the dead, and lets nothing past in either direction.",
    "baseStats": {
      "hp": 90,
      "atk": 108,
      "def": 82,
      "spd": 96,
      "spc": 98
    },
    "catchRate": 45,
    "baseXp": 215,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "two-headed-hound",
    "learnset": [
      "forge-blaze",
      "cinder-jet",
      "ash-cloud",
      "war-charge"
    ]
  },
  "clay-figure": {
    "id": "clay-figure",
    "name": "Clay Figure",
    "types": [
      "Rock"
    ],
    "stage": "base",
    "line": "The Stone Servant",
    "description": "A lumpy little man of river clay, made to serve, waiting for instructions it half understands.",
    "baseStats": {
      "hp": 46,
      "atk": 64,
      "def": 82,
      "spd": 22,
      "spc": 30
    },
    "catchRate": 190,
    "baseXp": 68,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "stone-golem",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "pebble-cast",
      "shoulder-bash",
      "stone-brace",
      "savage-howl"
    ]
  },
  "stone-golem": {
    "id": "stone-golem",
    "name": "Stone Golem",
    "types": [
      "Rock"
    ],
    "stage": "final",
    "line": "The Stone Servant",
    "description": "The golem of the old stories: stone, tireless, and obedient to the word written for it — exactly that word, no other.",
    "baseStats": {
      "hp": 88,
      "atk": 106,
      "def": 124,
      "spd": 36,
      "spc": 56
    },
    "catchRate": 60,
    "baseXp": 188,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "clay-figure",
    "learnset": [
      "bastion-fall",
      "quarry-crush",
      "stone-brace",
      "war-charge"
    ]
  },
  "timber-cub": {
    "id": "timber-cub",
    "name": "Timber Cub",
    "types": [
      "Normal"
    ],
    "stage": "base",
    "line": "The Wild Man",
    "description": "A shaggy cub who walks upright when he thinks nobody is watching, and on all fours when they are.",
    "baseStats": {
      "hp": 52,
      "atk": 64,
      "def": 48,
      "spd": 48,
      "spc": 34
    },
    "catchRate": 180,
    "baseXp": 66,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "woods-ape",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "savage-howl",
      "bristle-guard",
      "swift-lunge"
    ]
  },
  "woods-ape": {
    "id": "woods-ape",
    "name": "Woods Ape",
    "types": [
      "Fighting"
    ],
    "stage": "mid",
    "line": "The Wild Man",
    "description": "A great ape of the deep timber, strong enough to uproot the trees he hides behind.",
    "baseStats": {
      "hp": 74,
      "atk": 88,
      "def": 68,
      "spd": 66,
      "spc": 48
    },
    "catchRate": 90,
    "baseXp": 148,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "sasquatch",
      "level": 45
    },
    "evolvesFrom": "timber-cub",
    "learnset": [
      "iron-grapple",
      "knuckle-blow",
      "war-stance",
      "feral-maul"
    ]
  },
  "sasquatch": {
    "id": "sasquatch",
    "name": "Sasquatch",
    "types": [
      "Fighting"
    ],
    "stage": "final",
    "line": "The Wild Man",
    "description": "The wild man of the North American woods, seen a thousand times and caught, before you, never.",
    "baseStats": {
      "hp": 102,
      "atk": 112,
      "def": 88,
      "spd": 78,
      "spc": 62
    },
    "catchRate": 45,
    "baseXp": 214,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "woods-ape",
    "learnset": [
      "timber-breaker",
      "iron-grapple",
      "war-stance",
      "war-charge"
    ]
  },
  "mandrake-sprout": {
    "id": "mandrake-sprout",
    "name": "Mandrake Sprout",
    "types": [
      "Grass",
      "Poison"
    ],
    "stage": "base",
    "line": "The Root That Screams",
    "description": "A leafy sprout with a root shaped almost like a man. It whimpers when the soil is disturbed.",
    "baseStats": {
      "hp": 46,
      "atk": 48,
      "def": 46,
      "spd": 42,
      "spc": 64
    },
    "catchRate": 200,
    "baseXp": 62,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "mandrake",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "briar-lash",
      "venom-nip",
      "drowsy-pollen",
      "miasma-cloud"
    ]
  },
  "mandrake": {
    "id": "mandrake",
    "name": "Mandrake",
    "types": [
      "Grass",
      "Poison"
    ],
    "stage": "final",
    "line": "The Root That Screams",
    "description": "The screaming root of folklore. Pull it from the earth bare-handed and its cry is the last thing you hear.",
    "baseStats": {
      "hp": 76,
      "atk": 76,
      "def": 72,
      "spd": 66,
      "spc": 94
    },
    "catchRate": 75,
    "baseXp": 172,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "mandrake-sprout",
    "learnset": [
      "forest-wrath",
      "plague-bite",
      "drowsy-pollen",
      "blight-fang"
    ]
  },
  "wispling": {
    "id": "wispling",
    "name": "Wispling",
    "types": [
      "Ghost"
    ],
    "stage": "base",
    "line": "The Wisp",
    "description": "A small wandering wisp of a ghost, more lost than frightening, drifting toward graveyards like a moth to a lamp.",
    "baseStats": {
      "hp": 36,
      "atk": 38,
      "def": 36,
      "spd": 64,
      "spc": 68
    },
    "catchRate": 150,
    "baseXp": 64,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "will-o-the-wisp",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "grave-chill",
      "shoulder-bash",
      "dread-gaze",
      "hearth-lullaby"
    ]
  },
  "gargoyle": {
    "id": "gargoyle",
    "name": "Gargoyle",
    "types": [
      "Rock",
      "Flying"
    ],
    "stage": "standalone",
    "line": null,
    "description": "A stone watcher from the cathedral roofs, patient as the rain it channels, who steps down only when the town below is threatened.",
    "baseStats": {
      "hp": 72,
      "atk": 84,
      "def": 94,
      "spd": 68,
      "spc": 66
    },
    "catchRate": 65,
    "baseXp": 156,
    "xpCurve": "slow",
    "evolution": null,
    "evolvesFrom": null,
    "learnset": [
      "pebble-cast",
      "talon-rake",
      "stone-brace",
      "shrill-screech"
    ]
  },
  "cockerel": {
    "id": "cockerel",
    "name": "Cockerel",
    "types": [
      "Normal"
    ],
    "stage": "base",
    "line": "The Egg Nobody Checked",
    "description": "A scruffy little rooster chick whose crow comes out cracked and squeaking, when it comes out at all. Nobody checks what kind of egg it hatched from. They should.",
    "baseStats": {
      "hp": 28,
      "atk": 18,
      "def": 34,
      "spd": 58,
      "spc": 20
    },
    "catchRate": 255,
    "baseXp": 24,
    "xpCurve": "slow",
    "evolution": {
      "to": "cockatrice",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "cracked-crow",
      "savage-howl",
      "bristle-guard",
      "shoulder-bash"
    ]
  },
  "cockatrice": {
    "id": "cockatrice",
    "name": "Cockatrice",
    "types": [
      "Poison",
      "Flying"
    ],
    "stage": "final",
    "line": "The Egg Nobody Checked",
    "description": "In the stories, a rooster's egg hatched by a serpent makes a Cockatrice: a serpent-bodied rooster whose crow kills, whose breath withers the crops, and whose gaze turns the living to stone.",
    "baseStats": {
      "hp": 82,
      "atk": 108,
      "def": 78,
      "spd": 96,
      "spc": 94
    },
    "catchRate": 45,
    "baseXp": 214,
    "xpCurve": "slow",
    "evolution": null,
    "evolvesFrom": "cockerel",
    "learnset": [
      "pestilent-crow",
      "tempest-swoop",
      "dread-gaze",
      "blight-fang"
    ]
  },
  "soot": {
    "id": "soot",
    "name": "Soot",
    "types": [
      "Normal"
    ],
    "stage": "base",
    "line": "The Kitten",
    "description": "A tiny black kitten with one white spot on its chest, which falls asleep in the middle of battles. The white spot is the tell.",
    "baseStats": {
      "hp": 44,
      "atk": 42,
      "def": 40,
      "spd": 64,
      "spc": 54
    },
    "catchRate": 180,
    "baseXp": 60,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "cait-sith",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "savage-howl",
      "bristle-guard",
      "swift-lunge"
    ]
  },
  "cait-sith": {
    "id": "cait-sith",
    "name": "Cait Sìth",
    "types": [
      "Ghost",
      "Psychic"
    ],
    "stage": "final",
    "line": "The Kitten",
    "description": "The fairy cat of Celtic lore, grown to the size of a hound, walking upright at crossroads, who steals the souls of the freshly dead before heaven or hell can claim them. The spot stays through the evolution. It was never just a kitten.",
    "baseStats": {
      "hp": 78,
      "atk": 72,
      "def": 68,
      "spd": 94,
      "spc": 98
    },
    "catchRate": 60,
    "baseXp": 182,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "soot",
    "learnset": [
      "soul-toll",
      "mind-rend",
      "dread-gaze",
      "hex-pulse"
    ]
  },
  "clank": {
    "id": "clank",
    "name": "Clank",
    "types": [
      "Ghost",
      "Rock"
    ],
    "stage": "base",
    "line": "The Armor",
    "description": "A dented old breastplate and helmet that wobbles around under its own power and falls over getting up — there is nobody inside it, there never was, and it hasn't noticed.",
    "baseStats": {
      "hp": 40,
      "atk": 54,
      "def": 76,
      "spd": 26,
      "spc": 44
    },
    "catchRate": 190,
    "baseXp": 66,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "suit-of-armor",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "grave-chill",
      "pebble-cast",
      "dread-gaze",
      "stone-brace"
    ]
  },
  "suit-of-armor": {
    "id": "suit-of-armor",
    "name": "Suit of Armor",
    "types": [
      "Ghost",
      "Rock"
    ],
    "stage": "mid",
    "line": "The Armor",
    "description": "The full suit, standing at its post, saluting visitors a century dead.",
    "baseStats": {
      "hp": 62,
      "atk": 76,
      "def": 98,
      "spd": 40,
      "spc": 64
    },
    "catchRate": 95,
    "baseXp": 144,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "the-kingsguard",
      "level": 45
    },
    "evolvesFrom": "clank",
    "learnset": [
      "dread-wail",
      "quarry-crush",
      "dread-gaze",
      "stone-brace"
    ]
  },
  "the-kingsguard": {
    "id": "the-kingsguard",
    "name": "The Kingsguard",
    "types": [
      "Ghost",
      "Rock"
    ],
    "stage": "final",
    "line": "The Armor",
    "description": "The armor of a king's guard-captain, still defending a throne room that is now a ruin and sheep pasture. It cannot be told the king is dead. It will hold the door against an army, politely, forever.",
    "baseStats": {
      "hp": 86,
      "atk": 102,
      "def": 126,
      "spd": 54,
      "spc": 86
    },
    "catchRate": 45,
    "baseXp": 216,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "suit-of-armor",
    "learnset": [
      "soul-toll",
      "bastion-fall",
      "dread-gaze",
      "quarry-crush"
    ]
  },
  "gob": {
    "id": "gob",
    "name": "Gob",
    "types": [
      "Normal"
    ],
    "stage": "base",
    "line": "The Goblin Line",
    "description": "A grubby little creature that lives in walls and steals one sock at a time.",
    "baseStats": {
      "hp": 36,
      "atk": 48,
      "def": 38,
      "spd": 52,
      "spc": 30
    },
    "catchRate": 255,
    "baseXp": 50,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "goblin",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "savage-howl",
      "bristle-guard",
      "swift-lunge"
    ]
  },
  "goblin": {
    "id": "goblin",
    "name": "Goblin",
    "types": [
      "Normal"
    ],
    "stage": "mid",
    "line": "The Goblin Line",
    "description": "The Goblin proper: mine-haunting, tool-breaking, giggling in the dark at things that aren't jokes.",
    "baseStats": {
      "hp": 58,
      "atk": 72,
      "def": 56,
      "spd": 72,
      "spc": 48
    },
    "catchRate": 120,
    "baseXp": 115,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "hobgoblin",
      "level": 45
    },
    "evolvesFrom": "gob",
    "learnset": [
      "feral-maul",
      "shoulder-bash",
      "savage-howl",
      "swift-lunge"
    ]
  },
  "hobgoblin": {
    "id": "hobgoblin",
    "name": "Hobgoblin",
    "types": [
      "Normal"
    ],
    "stage": "final",
    "line": "The Goblin Line",
    "description": "The big one, the one the others stand up straight for, who has taken charge of the whole warren and runs it like a small, filthy kingdom.",
    "baseStats": {
      "hp": 86,
      "atk": 98,
      "def": 82,
      "spd": 74,
      "spc": 64
    },
    "catchRate": 55,
    "baseXp": 182,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "goblin",
    "learnset": [
      "war-charge",
      "feral-maul",
      "savage-howl",
      "swift-lunge"
    ]
  },
  "pip": {
    "id": "pip",
    "name": "Pip",
    "types": [
      "Flying"
    ],
    "stage": "base",
    "line": "The Bat",
    "description": "A little cave bat no bigger than a mouse with wings, who navigates by shouting and listening to the walls answer.",
    "baseStats": {
      "hp": 36,
      "atk": 44,
      "def": 36,
      "spd": 66,
      "spc": 38
    },
    "catchRate": 220,
    "baseXp": 54,
    "xpCurve": "fast",
    "evolution": {
      "to": "leatherwing",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "talon-rake",
      "shoulder-bash",
      "shrill-screech",
      "swift-lunge"
    ]
  },
  "leatherwing": {
    "id": "leatherwing",
    "name": "Leatherwing",
    "types": [
      "Flying"
    ],
    "stage": "final",
    "line": "The Bat",
    "description": "The old folk name for a bat, grown great: a leather-winged night hunter the size of a hawk, who has heard everything ever said in the dark.",
    "baseStats": {
      "hp": 72,
      "atk": 82,
      "def": 66,
      "spd": 98,
      "spc": 74
    },
    "catchRate": 90,
    "baseXp": 162,
    "xpCurve": "fast",
    "evolution": null,
    "evolvesFrom": "pip",
    "learnset": [
      "tempest-swoop",
      "gale-dive",
      "shrill-screech",
      "war-charge"
    ]
  },
  "owlet": {
    "id": "owlet",
    "name": "Owlet",
    "types": [
      "Flying",
      "Ghost"
    ],
    "stage": "base",
    "line": "The Owl",
    "description": "A round ball of down with enormous eyes, who can turn his head all the way around and does it at the worst moments.",
    "baseStats": {
      "hp": 44,
      "atk": 46,
      "def": 42,
      "spd": 60,
      "spc": 54
    },
    "catchRate": 170,
    "baseXp": 62,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "strix",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "talon-rake",
      "grave-chill",
      "shrill-screech",
      "dread-gaze"
    ]
  },
  "strix": {
    "id": "strix",
    "name": "Strix",
    "types": [
      "Flying",
      "Ghost"
    ],
    "stage": "final",
    "line": "The Owl",
    "description": "Out of Roman lore: the screech-owl of ill omen who comes to windows at night, and what she feeds on the stories only say in daylight.",
    "baseStats": {
      "hp": 76,
      "atk": 80,
      "def": 70,
      "spd": 92,
      "spc": 88
    },
    "catchRate": 65,
    "baseXp": 176,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "owlet",
    "learnset": [
      "tempest-swoop",
      "soul-toll",
      "shrill-screech",
      "dread-wail"
    ]
  },
  "rat": {
    "id": "rat",
    "name": "Rat",
    "types": [
      "Normal",
      "Poison"
    ],
    "stage": "base",
    "line": "The Rat",
    "description": "Just a rat, the most successful monster in the world, living in every wall ever built.",
    "baseStats": {
      "hp": 32,
      "atk": 52,
      "def": 34,
      "spd": 66,
      "spc": 28
    },
    "catchRate": 255,
    "baseXp": 52,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "plague-rat",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "venom-nip",
      "savage-howl",
      "miasma-cloud"
    ]
  },
  "plague-rat": {
    "id": "plague-rat",
    "name": "Plague Rat",
    "types": [
      "Normal",
      "Poison"
    ],
    "stage": "mid",
    "line": "The Rat",
    "description": "Fat on bad years, whose fleas carry the sickness from town to town.",
    "baseStats": {
      "hp": 56,
      "atk": 74,
      "def": 56,
      "spd": 82,
      "spc": 50
    },
    "catchRate": 127,
    "baseXp": 118,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "the-rat-king",
      "level": 45
    },
    "evolvesFrom": "rat",
    "learnset": [
      "feral-maul",
      "blight-fang",
      "savage-howl",
      "miasma-cloud"
    ]
  },
  "the-rat-king": {
    "id": "the-rat-king",
    "name": "The Rat King",
    "types": [
      "Normal",
      "Poison"
    ],
    "stage": "final",
    "line": "The Rat",
    "description": "A knot of rats whose tails grew together into one crowned, many-bodied thing that thinks with twenty brains and is an omen of the worst year of your life. A real folklore phenomenon — museums keep them.",
    "baseStats": {
      "hp": 84,
      "atk": 92,
      "def": 80,
      "spd": 78,
      "spc": 76
    },
    "catchRate": 60,
    "baseXp": 185,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "plague-rat",
    "learnset": [
      "war-charge",
      "plague-bite",
      "savage-howl",
      "blight-fang"
    ]
  },
  "spinnet": {
    "id": "spinnet",
    "name": "Spinnet",
    "types": [
      "Bug",
      "Poison"
    ],
    "stage": "base",
    "line": "The Spider",
    "description": "A thread of a spider who builds her first web across your doorway.",
    "baseStats": {
      "hp": 38,
      "atk": 54,
      "def": 38,
      "spd": 58,
      "spc": 42
    },
    "catchRate": 220,
    "baseXp": 58,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "the-widow",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "chitin-nip",
      "venom-nip",
      "web-snare",
      "miasma-cloud"
    ]
  },
  "the-widow": {
    "id": "the-widow",
    "name": "The Widow",
    "types": [
      "Bug",
      "Poison"
    ],
    "stage": "final",
    "line": "The Spider",
    "description": "Glossy black and patient, who eats one husband and is content to wait in the woodpile for the rest of her life to come to her.",
    "baseStats": {
      "hp": 68,
      "atk": 88,
      "def": 66,
      "spd": 92,
      "spc": 76
    },
    "catchRate": 75,
    "baseXp": 168,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "spinnet",
    "learnset": [
      "locust-scourge",
      "plague-bite",
      "web-snare",
      "blight-fang"
    ]
  },
  "grass-snake": {
    "id": "grass-snake",
    "name": "Grass Snake",
    "types": [
      "Poison"
    ],
    "stage": "base",
    "line": "The Snake",
    "description": "A harmless green ribbon in the grass who plays dead when he's caught, tongue out and everything.",
    "baseStats": {
      "hp": 40,
      "atk": 54,
      "def": 40,
      "spd": 64,
      "spc": 42
    },
    "catchRate": 220,
    "baseXp": 58,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "hoop-snake",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "venom-nip",
      "shoulder-bash",
      "miasma-cloud",
      "savage-howl"
    ]
  },
  "hoop-snake": {
    "id": "hoop-snake",
    "name": "Hoop Snake",
    "types": [
      "Poison"
    ],
    "stage": "final",
    "line": "The Snake",
    "description": "Of American tall tales: he bites his own tail, stiffens into a wheel, and rolls downhill after his prey faster than a horse can run — and the sting is in the tail, so the wheel is a weapon coming at you hub-first.",
    "baseStats": {
      "hp": 70,
      "atk": 86,
      "def": 68,
      "spd": 96,
      "spc": 68
    },
    "catchRate": 75,
    "baseXp": 168,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "grass-snake",
    "learnset": [
      "plague-bite",
      "blight-fang",
      "miasma-cloud",
      "war-charge"
    ]
  },
  "shoat": {
    "id": "shoat",
    "name": "Shoat",
    "types": [
      "Normal",
      "Ground"
    ],
    "stage": "base",
    "line": "The Hog",
    "description": "A bristly little pig with more confidence than mass.",
    "baseStats": {
      "hp": 54,
      "atk": 60,
      "def": 52,
      "spd": 42,
      "spc": 32
    },
    "catchRate": 170,
    "baseXp": 64,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "razorback",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "mire-clod",
      "savage-howl",
      "bristle-guard"
    ]
  },
  "razorback": {
    "id": "razorback",
    "name": "Razorback",
    "types": [
      "Normal",
      "Ground"
    ],
    "stage": "final",
    "line": "The Hog",
    "description": "The wild hog of the southern woods, shoulders high as a fence rail, hide like boiled leather, who fears nothing that walks because nothing that walks has ever given him a reason to.",
    "baseStats": {
      "hp": 94,
      "atk": 102,
      "def": 90,
      "spd": 66,
      "spc": 54
    },
    "catchRate": 75,
    "baseXp": 176,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "shoat",
    "learnset": [
      "war-charge",
      "earth-rend",
      "pebble-cast",
      "tusk-furrow"
    ]
  },
  "kid": {
    "id": "kid",
    "name": "Kid",
    "types": [
      "Normal",
      "Ghost"
    ],
    "stage": "base",
    "line": "The Goat",
    "description": "A bouncy little goat who eats the washing and headbutts the world hello.",
    "baseStats": {
      "hp": 46,
      "atk": 52,
      "def": 44,
      "spd": 54,
      "spc": 42
    },
    "catchRate": 190,
    "baseXp": 60,
    "xpCurve": "medium_fast",
    "evolution": {
      "to": "scapegoat",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "shoulder-bash",
      "grave-chill",
      "pebble-cast",
      "dread-gaze"
    ]
  },
  "scapegoat": {
    "id": "scapegoat",
    "name": "Scapegoat",
    "types": [
      "Normal",
      "Ghost"
    ],
    "stage": "final",
    "line": "The Goat",
    "description": "The goat the old villages loaded with all their sins, in ceremony, and drove into the desert to carry them away. He carries them still — everybody's, a whole countryside of them, heavier every year — and some nights he comes back to the edge of the lights and stands there, looking in, with all of it on his back.",
    "baseStats": {
      "hp": 88,
      "atk": 76,
      "def": 84,
      "spd": 62,
      "spc": 92
    },
    "catchRate": 75,
    "baseXp": 170,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "kid",
    "learnset": [
      "war-charge",
      "soul-toll",
      "savage-howl",
      "dread-wail"
    ]
  },
  "will-o-the-wisp": {
    "id": "will-o-the-wisp",
    "name": "Will-o'-the-Wisp",
    "types": [
      "Ghost",
      "Electric"
    ],
    "stage": "final",
    "line": "The Wisp",
    "description": "A crown of blue flames dancing over black marsh water, laying a road of reflections that isn't there. Follow it and you walk all night and arrive at the same ditch, older. That is the whole trick, and it never fails.",
    "baseStats": {
      "hp": 64,
      "atk": 62,
      "def": 60,
      "spd": 96,
      "spc": 102
    },
    "catchRate": 60,
    "baseXp": 178,
    "xpCurve": "medium_fast",
    "evolution": null,
    "evolvesFrom": "wispling",
    "learnset": [
      "soul-toll",
      "storm-brand",
      "dread-gaze",
      "fen-bolt"
    ]
  },
  "trollkin": {
    "id": "trollkin",
    "name": "Trollkin",
    "types": [
      "Rock",
      "Ground"
    ],
    "stage": "base",
    "line": "The Troll",
    "description": "A lumpy stone-skinned child sitting under a bridge, collecting pebbles and tolls of one button each. The toll is one button. It has always been one button.",
    "baseStats": {
      "hp": 52,
      "atk": 70,
      "def": 78,
      "spd": 28,
      "spc": 32
    },
    "catchRate": 180,
    "baseXp": 74,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "troll",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "pebble-cast",
      "mire-clod",
      "stone-brace",
      "bristle-guard"
    ]
  },
  "troll": {
    "id": "troll",
    "name": "Troll",
    "types": [
      "Rock",
      "Ground"
    ],
    "stage": "final",
    "line": "The Troll",
    "description": "A hulking troll caught by dawn light at the frame's edge, already half stone, one arm still raised to argue. Sunlight settles every argument he starts. He starts one every night anyway.",
    "baseStats": {
      "hp": 96,
      "atk": 112,
      "def": 118,
      "spd": 42,
      "spc": 58
    },
    "catchRate": 55,
    "baseXp": 196,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "trollkin",
    "learnset": [
      "bastion-fall",
      "earth-rend",
      "stone-brace",
      "tusk-furrow"
    ]
  },
  "fen-serpent": {
    "id": "fen-serpent",
    "name": "Fen Serpent",
    "types": [
      "Water",
      "Poison"
    ],
    "stage": "base",
    "line": "The Fen Serpent",
    "description": "A one-headed marsh serpent sliding between reeds, only the eyes and the crown of its head above black water. One head is a fair fight. The fen is patient about arithmetic, and so is she.",
    "baseStats": {
      "hp": 54,
      "atk": 60,
      "def": 52,
      "spd": 58,
      "spc": 62
    },
    "catchRate": 160,
    "baseXp": 72,
    "xpCurve": "medium_slow",
    "evolution": {
      "to": "hydra",
      "level": 15
    },
    "evolvesFrom": null,
    "learnset": [
      "brook-jet",
      "venom-nip",
      "river-mist",
      "miasma-cloud"
    ]
  },
  "hydra": {
    "id": "hydra",
    "name": "Hydra",
    "types": [
      "Poison"
    ],
    "stage": "final",
    "line": "The Fen Serpent",
    "description": "A many-headed serpent of the burning marsh, two heads watching a cauterized stump, the rest doing sums. Cut off one head and two grow back — unless somebody on your side owns a torch and a grudge. Bring both.",
    "baseStats": {
      "hp": 92,
      "atk": 96,
      "def": 82,
      "spd": 76,
      "spc": 96
    },
    "catchRate": 50,
    "baseXp": 192,
    "xpCurve": "medium_slow",
    "evolution": null,
    "evolvesFrom": "fen-serpent",
    "learnset": [
      "plague-bite",
      "blight-fang",
      "miasma-cloud",
      "war-charge"
    ]
  },
  "nuckelavee": {
    "id": "nuckelavee",
    "name": "Nuckelavee",
    "types": [
      "Poison",
      "Water"
    ],
    "stage": "standalone",
    "line": null,
    "description": "A skinless horse-and-rider fused into one shape, raw muscle, breathing pestilence over the shore fields. It has no skin and no mercy. Fresh water stops it; nothing else is even an argument.",
    "baseStats": {
      "hp": 74,
      "atk": 82,
      "def": 72,
      "spd": 76,
      "spc": 82
    },
    "catchRate": 55,
    "baseXp": 174,
    "xpCurve": "slow",
    "evolution": null,
    "evolvesFrom": null,
    "learnset": [
      "plague-bite",
      "abyssal-tide",
      "miasma-cloud",
      "chill-surge"
    ]
  }
});

const SPECIES_LIST = Object.freeze(Object.values(SPECIES));

const BY_NAME_LOWER = new Map(
  SPECIES_LIST.map((s) => [s.name.toLowerCase(), s]),
);

/**
 * Look up a species record by id (or return it directly if already a species record).
 */
function getSpecies(speciesIdOrObj) {
  if (!speciesIdOrObj) return null;
  if (typeof speciesIdOrObj === 'object' && speciesIdOrObj.id && SPECIES[speciesIdOrObj.id]) {
    return SPECIES[speciesIdOrObj.id];
  }
  return SPECIES[String(speciesIdOrObj)] || null;
}

/**
 * Look up a species record by display name or id (case-insensitive).
 */
function getSpeciesByName(nameOrId) {
  if (!nameOrId) return null;
  const key = String(nameOrId).trim().toLowerCase();
  return SPECIES[key] || BY_NAME_LOWER.get(key) || null;
}

/**
 * Return the 4 move objects in a species' learnset.
 */
function getSpeciesMoves(speciesIdOrObj) {
  const species = getSpecies(speciesIdOrObj);
  if (!species) {
    throw new Error(`Unknown species: ${speciesIdOrObj}`);
  }
  return species.learnset.map((moveId) => {
    const move = getMove(moveId);
    if (!move) throw new Error(`Unknown move "${moveId}" for species "${species.id}"`);
    return move;
  });
}

__exports.MOVES = MOVES;
__exports.getMove = getMove;
__exports.SLICE_META = SLICE_META;
__exports.STARTER_IDS = STARTER_IDS;
__exports.Z1_SPECIES_IDS = Z1_SPECIES_IDS;
__exports.Z2_SPECIES_IDS = Z2_SPECIES_IDS;
__exports.Z3_SPECIES_IDS = Z3_SPECIES_IDS;
__exports.WARDEN_ROCK_IDS = WARDEN_ROCK_IDS;
__exports.WARDEN_MARSHGATE_IDS = WARDEN_MARSHGATE_IDS;
__exports.WARDEN_THORNBURY_IDS = WARDEN_THORNBURY_IDS;
__exports.SPECIES = SPECIES;
__exports.SPECIES_LIST = SPECIES_LIST;
__exports.getSpecies = getSpecies;
__exports.getSpeciesByName = getSpeciesByName;
__exports.getSpeciesMoves = getSpeciesMoves;

});

__define("engine/index.js", function (__exports, __require, __dynImport) {
// SEALBOUND — Chunk 1 (Engine) public entry point.
// Pure ES module, zero dependencies, UI-free, browser- and Node-safe.

const __re105 = __require("engine/data.js");
__exports.SLICE_META = __re105.SLICE_META;
__exports.STARTER_IDS = __re105.STARTER_IDS;
__exports.Z1_SPECIES_IDS = __re105.Z1_SPECIES_IDS;
__exports.Z2_SPECIES_IDS = __re105.Z2_SPECIES_IDS;
__exports.Z3_SPECIES_IDS = __re105.Z3_SPECIES_IDS;
__exports.WARDEN_ROCK_IDS = __re105.WARDEN_ROCK_IDS;
__exports.WARDEN_MARSHGATE_IDS = __re105.WARDEN_MARSHGATE_IDS;
__exports.WARDEN_THORNBURY_IDS = __re105.WARDEN_THORNBURY_IDS;
__exports.SPECIES = __re105.SPECIES;
__exports.SPECIES_LIST = __re105.SPECIES_LIST;
__exports.getSpecies = __re105.getSpecies;
__exports.getSpeciesByName = __re105.getSpeciesByName;
__exports.getSpeciesMoves = __re105.getSpeciesMoves;

const __re106 = __require("engine/moves.js");
__exports.SPECIAL_TYPES = __re106.SPECIAL_TYPES;
__exports.MOVES = __re106.MOVES;
__exports.deriveLearnsetForSpecies = __re106.deriveLearnsetForSpecies;
__exports.getMove = __re106.getMove;
__exports.listMoves = __re106.listMoves;

const __re107 = __require("engine/math.js");
__exports.MIN_LEVEL = __re107.MIN_LEVEL;
__exports.MAX_LEVEL = __re107.MAX_LEVEL;
__exports.XP_CURVES = __re107.XP_CURVES;
__exports.xpForLevel = __re107.xpForLevel;
__exports.levelFromXp = __re107.levelFromXp;
__exports.xpToNextLevel = __re107.xpToNextLevel;
__exports.calculateXpYield = __re107.calculateXpYield;
__exports.calcStat = __re107.calcStat;
__exports.calcHp = __re107.calcHp;
__exports.calcStats = __re107.calcStats;
__exports.getStats = __re107.getStats;
__exports.getMaxHp = __re107.getMaxHp;
__exports.canEvolve = __re107.canEvolve;
__exports.getPendingEvolution = __re107.getPendingEvolution;
__exports.getEvolutionTarget = __re107.getEvolutionTarget;
__exports.evolveMonster = __re107.evolveMonster;
__exports.gainXp = __re107.gainXp;
__exports.awardXp = __re107.awardXp;

const __re108 = __require("engine/state.js");
__exports.MAX_PARTY_SIZE = __re108.MAX_PARTY_SIZE;
__exports.DEFAULT_PLAYER_NAME = __re108.DEFAULT_PLAYER_NAME;
__exports.DEFAULT_LOCATION = __re108.DEFAULT_LOCATION;
__exports.MAX_NICKNAME_LENGTH = __re108.MAX_NICKNAME_LENGTH;
__exports.normalizeNickname = __re108.normalizeNickname;
__exports.getDisplayName = __re108.getDisplayName;
__exports.SEAL_TIERS = __re108.SEAL_TIERS;
__exports.VALID_STATUSES = __re108.VALID_STATUSES;
__exports.createMonsterInstance = __re108.createMonsterInstance;
__exports.createMonster = __re108.createMonster;
__exports.createInitialState = __re108.createInitialState;
__exports.createState = __re108.createState;
__exports.validateMonster = __re108.validateMonster;
__exports.validateState = __re108.validateState;
__exports.cloneState = __re108.cloneState;
__exports.markSeen = __re108.markSeen;
__exports.markSealed = __re108.markSealed;
__exports.addMonster = __re108.addMonster;
__exports.healMonster = __re108.healMonster;
__exports.healParty = __re108.healParty;
__exports.getMovesForMonster = __re108.getMovesForMonster;
__exports.getMoves = __re108.getMoves;
__exports.getMovesForSpecies = __re108.getMovesForSpecies;
__exports.listAllSpecies = __re108.listAllSpecies;

const __re109 = __require("engine/storage.js");
__exports.SAVE_KEY = __re109.SAVE_KEY;
__exports.DEFAULT_SAVE_KEY = __re109.DEFAULT_SAVE_KEY;
__exports.SAVE_VERSION = __re109.SAVE_VERSION;
__exports.createMemoryStorage = __re109.createMemoryStorage;
__exports.resolveStorage = __re109.resolveStorage;
__exports.serializeState = __re109.serializeState;
__exports.deserializeState = __re109.deserializeState;
__exports.saveGame = __re109.saveGame;
__exports.loadGame = __re109.loadGame;
__exports.saveState = __re109.saveState;
__exports.loadState = __re109.loadState;
__exports.hasSave = __re109.hasSave;
__exports.deleteSave = __re109.deleteSave;
__exports.clearSave = __re109.clearSave;
__exports.resetFallbackStorage = __re109.resetFallbackStorage;

const __re110 = __require("engine/rng.js");
__exports.createRng = __re110.createRng;

const __re111 = __require("engine/narration.js");
__exports.formatSentence = __re111.formatSentence;
__exports.createNarrationEvent = __re111.createNarrationEvent;
__exports.narrationEvent = __re111.narrationEvent;
__exports.createNarrationBus = __re111.createNarrationBus;
__exports.narrateXpGain = __re111.narrateXpGain;
__exports.narrateLevelUp = __re111.narrateLevelUp;
__exports.narrateEvolution = __re111.narrateEvolution;
__exports.narratePartyAdd = __re111.narratePartyAdd;
__exports.narrateStorageAdd = __re111.narrateStorageAdd;
__exports.narrateBestiaryEntry = __re111.narrateBestiaryEntry;
__exports.narrateHealParty = __re111.narrateHealParty;
__exports.narrateSaveSuccess = __re111.narrateSaveSuccess;
__exports.narrateLoadSuccess = __re111.narrateLoadSuccess;
__exports.narrateLoadEmpty = __re111.narrateLoadEmpty;

});

__define("engine/math.js", function (__exports, __require, __dynImport) {
// Core monster math: XP growth curves, level progression, Gen 1-style stat & HP
// formulas, XP yields, and evolution checks/execution.
// Pure ES module, zero dependencies, browser- and Node-safe.

const { getSpecies, SPECIES } = __require("engine/data.js");
const { narrateBestiaryEntry, narrateEvolution, narrateLevelUp, narrateXpGain } = __require("engine/narration.js");

const MIN_LEVEL = 1;
const MAX_LEVEL = 100;

const XP_CURVES = Object.freeze([
  'fast',
  'medium_fast',
  'medium_slow',
  'slow',
]);

function clampLevel(level) {
  const n = Math.floor(Number(level));
  if (!Number.isFinite(n) || n < MIN_LEVEL) return MIN_LEVEL;
  if (n > MAX_LEVEL) return MAX_LEVEL;
  return n;
}

function resolveCurve(curveOrSpecies) {
  if (!curveOrSpecies) return 'medium_fast';
  if (typeof curveOrSpecies === 'string') {
    if (XP_CURVES.includes(curveOrSpecies)) return curveOrSpecies;
    const sp = getSpecies(curveOrSpecies);
    if (sp && sp.xpCurve) return sp.xpCurve;
    return 'medium_fast';
  }
  if (typeof curveOrSpecies === 'object') {
    if (curveOrSpecies.xpCurve) return curveOrSpecies.xpCurve;
    if (curveOrSpecies.speciesId) {
      const sp = getSpecies(curveOrSpecies.speciesId);
      if (sp && sp.xpCurve) return sp.xpCurve;
    }
  }
  return 'medium_fast';
}

function resolveSpecies(speciesOrMonster) {
  if (!speciesOrMonster) {
    throw new Error('Species or MonsterInstance is required.');
  }
  if (typeof speciesOrMonster === 'string') {
    const sp = getSpecies(speciesOrMonster);
    if (!sp) throw new Error(`Unknown species: ${speciesOrMonster}`);
    return sp;
  }
  if (typeof speciesOrMonster === 'object') {
    if (speciesOrMonster.baseStats) return speciesOrMonster;
    if (speciesOrMonster.speciesId) {
      const sp = getSpecies(speciesOrMonster.speciesId);
      if (!sp) throw new Error(`Unknown species: ${speciesOrMonster.speciesId}`);
      return sp;
    }
    if (speciesOrMonster.id) {
      const sp = getSpecies(speciesOrMonster.id);
      if (sp) return sp;
    }
  }
  throw new Error('Invalid species or monster argument.');
}

function resolveEvolutionSpec(species) {
  if (!species) return null;
  if (species.evolution && species.evolution.to && Number.isFinite(species.evolution.level)) {
    return { to: species.evolution.to, level: species.evolution.level };
  }
  if (species.evolvesTo && Number.isFinite(species.evolveLevel)) {
    return { to: species.evolvesTo, level: species.evolveLevel };
  }
  return null;
}

/**
 * Total cumulative XP required to reach `level` under a Gen 1 growth curve.
 * Level 1 is always 0 XP.
 * Accepts either (level) or (level, curveName | speciesObj | speciesId | monster).
 */
function xpForLevel(level, curveOrSpecies = 'medium_fast') {
  const n = clampLevel(level);
  if (n <= MIN_LEVEL) return 0;
  const curve = resolveCurve(curveOrSpecies);
  const n2 = n * n;
  const n3 = n2 * n;

  switch (curve) {
    case 'fast':
      return Math.floor((4 * n3) / 5);
    case 'medium_slow':
      return Math.max(0, Math.floor((6 * n3) / 5 - 15 * n2 + 100 * n - 140));
    case 'slow':
      return Math.floor((5 * n3) / 4);
    case 'medium_fast':
    default:
      return n3;
  }
}

/**
 * Determine the level (1..100) corresponding to a cumulative XP total.
 */
function levelFromXp(xp, curveOrSpecies = 'medium_fast') {
  const total = Math.max(0, Math.floor(Number(xp) || 0));
  const curve = resolveCurve(curveOrSpecies);
  let lo = MIN_LEVEL;
  let hi = MAX_LEVEL;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (xpForLevel(mid, curve) <= total) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * Remaining XP needed for a monster to reach its next level (0 at MAX_LEVEL).
 */
function xpToNextLevel(monster) {
  if (!monster) return 0;
  const level = clampLevel(monster.level);
  if (level >= MAX_LEVEL) return 0;
  const curve = resolveCurve(monster);
  const nextThreshold = xpForLevel(level + 1, curve);
  const currentXp = Number.isFinite(monster.xp) ? monster.xp : xpForLevel(level, curve);
  return Math.max(0, nextThreshold - currentXp);
}

/**
 * Compute XP yielded by defeating a monster (Gen 1 formula).
 * @param {string|object} defeatedSpeciesOrMonster
 * @param {number} [defeatedLevel]
 * @param {{ isTrainer?: boolean, isWarden?: boolean, participants?: number }} [options]
 */
function calculateXpYield(defeatedSpeciesOrMonster, defeatedLevel, options = {}) {
  const species = resolveSpecies(defeatedSpeciesOrMonster);
  const level = clampLevel(
    defeatedLevel ?? defeatedSpeciesOrMonster?.level ?? 1,
  );
  const baseXp = Number(species.baseXp) || 50;
  const trainerBonus = options.isTrainer || options.isWarden ? 1.5 : 1;
  const participants = Math.max(1, Math.floor(Number(options.participants) || 1));
  return Math.max(1, Math.floor(((baseXp * level) / 7) * trainerBonus / participants));
}

/**
 * Gen 1-style single non-HP stat formula.
 */
function calcStat(baseStat, level, { dv = 0, statExp = 0 } = {}) {
  const lvl = clampLevel(level);
  const statBonus = statExp > 0 ? Math.floor(Math.ceil(Math.sqrt(statExp)) / 4) : 0;
  return Math.floor((((baseStat + dv) * 2 + statBonus) * lvl) / 100) + 5;
}

/**
 * Gen 1-style maximum HP formula.
 */
function calcHp(baseHp, level, { dv = 0, statExp = 0 } = {}) {
  const lvl = clampLevel(level);
  const statBonus = statExp > 0 ? Math.floor(Math.ceil(Math.sqrt(statExp)) / 4) : 0;
  return Math.floor((((baseHp + dv) * 2 + statBonus) * lvl) / 100) + lvl + 10;
}

/**
 * Calculate full stats for a species at a level, or directly from a MonsterInstance.
 * Returns { hp, maxHp, atk, def, spd, spc }.
 */
function calcStats(speciesOrMonster, level, options = {}) {
  const species = resolveSpecies(speciesOrMonster);
  const lvl = clampLevel(
    level ?? (typeof speciesOrMonster === 'object' ? speciesOrMonster.level : 1),
  );
  const b = species.baseStats;
  const maxHp = calcHp(b.hp, lvl, options);
  return {
    hp: maxHp,
    maxHp,
    atk: calcStat(b.atk, lvl, options),
    def: calcStat(b.def, lvl, options),
    spd: calcStat(b.spd, lvl, options),
    spc: calcStat(b.spc ?? b.atk, lvl, options),
  };
}

/**
 * Alias for calcStats supporting getStats(monster) and getStats(speciesId, level).
 */
function getStats(monsterOrSpecies, level, options = {}) {
  return calcStats(monsterOrSpecies, level, options);
}

/**
 * Return the maximum HP for a MonsterInstance or (speciesId, level).
 */
function getMaxHp(monsterOrSpecies, level, options = {}) {
  return calcStats(monsterOrSpecies, level, options).maxHp;
}

/**
 * Check if a monster currently meets its level-based evolution requirement.
 */
function canEvolve(monster) {
  if (!monster || !monster.speciesId) return false;
  const species = getSpecies(monster.speciesId);
  const evo = resolveEvolutionSpec(species);
  if (!evo) return false;
  if (!SPECIES[evo.to]) return false;
  return clampLevel(monster.level) >= evo.level;
}

/**
 * Return evolution metadata { from, to, level } if eligible, else null.
 */
function getPendingEvolution(monster) {
  if (!canEvolve(monster)) return null;
  const from = getSpecies(monster.speciesId);
  const evo = resolveEvolutionSpec(from);
  const to = getSpecies(evo.to);
  return { from, to, level: evo.level };
}

/**
 * Return the target species object if (speciesOrMonster, level) is ready to evolve, else null.
 */
function getEvolutionTarget(speciesOrMonster, level) {
  const species = resolveSpecies(speciesOrMonster);
  const lvl = clampLevel(
    level ?? (typeof speciesOrMonster === 'object' ? speciesOrMonster.level : 1),
  );
  const evo = resolveEvolutionSpec(species);
  if (!evo || lvl < evo.level) return null;
  return getSpecies(evo.to);
}

/**
 * Evolve a monster in-place if it satisfies its evolution level requirement.
 * Scales current HP upward by the Max HP increase (preserving fainted 0 HP).
 * Optionally records the new form in `state.bestiary`.
 * Returns { evolved, from, to, events }.
 */
function evolveMonster(monster, state = null) {
  const pending = getPendingEvolution(monster);
  if (!pending) {
    return {
      evolved: false,
      from: monster?.speciesId ? getSpecies(monster.speciesId) : null,
      to: null,
      events: [],
    };
  }

  const { from, to } = pending;
  const oldMaxHp = getMaxHp(from, monster.level);
  const newMaxHp = getMaxHp(to, monster.level);
  const hpGain = Math.max(0, newMaxHp - oldMaxHp);

  monster.speciesId = to.id;
  if (monster.hp > 0) {
    monster.hp = Math.min(newMaxHp, monster.hp + hpGain);
  } else {
    monster.hp = 0;
  }

  const events = [narrateEvolution(from.name, to.name, monster.nickname || null)];

  if (state && state.bestiary) {
    state.bestiary.seen ||= {};
    state.bestiary.sealed ||= {};
    const alreadySealed = Boolean(state.bestiary.sealed[to.id]);
    state.bestiary.seen[to.id] = true;
    state.bestiary.sealed[to.id] = true;
    if (!alreadySealed) {
      events.push(narrateBestiaryEntry(to.name));
    }
  }

  return {
    evolved: true,
    from,
    to,
    events,
  };
}

/**
 * Grant XP to a monster, processing level-ups and optional automatic evolutions.
 * Returns { gained, previousLevel, newLevel, levelsGained, evolved, evolutions, events }.
 */
function gainXp(monster, amount, options = {}) {
  if (!monster || !monster.speciesId) {
    throw new Error('gainXp requires a valid MonsterInstance.');
  }
  const gained = Math.max(0, Math.floor(Number(amount) || 0));
  const { state = null, autoEvolve = true } = options;

  let species = resolveSpecies(monster);
  // In play the monster is called by its nickname when it has one; the
  // species name is only the fallback for unnamed monsters.
  const displayName =
    typeof monster.nickname === 'string' && monster.nickname.trim()
      ? monster.nickname.trim()
      : species.name;
  const previousLevel = clampLevel(monster.level);
  monster.level = previousLevel;

  const minXpForCurrentLevel = xpForLevel(previousLevel, species.xpCurve);
  if (!Number.isFinite(monster.xp) || monster.xp < minXpForCurrentLevel) {
    monster.xp = minXpForCurrentLevel;
  }

  const events = [];
  const evolutions = [];

  if (gained > 0) {
    monster.xp += gained;
    events.push(narrateXpGain(displayName, gained));
  }

  while (
    monster.level < MAX_LEVEL &&
    monster.xp >= xpForLevel(monster.level + 1, species.xpCurve)
  ) {
    const oldMaxHp = getMaxHp(species, monster.level);
    monster.level += 1;
    const newMaxHp = getMaxHp(species, monster.level);
    const hpGain = Math.max(0, newMaxHp - oldMaxHp);

    if (monster.hp > 0) {
      monster.hp = Math.min(newMaxHp, monster.hp + hpGain);
    }

    events.push(narrateLevelUp(displayName, monster.level));

    if (autoEvolve && canEvolve(monster)) {
      const evoResult = evolveMonster(monster, state);
      if (evoResult.evolved) {
        species = evoResult.to;
        evolutions.push({
          from: evoResult.from.id,
          to: evoResult.to.id,
          level: monster.level,
        });
        events.push(...evoResult.events);
      }
    }
  }

  return {
    gained,
    previousLevel,
    newLevel: monster.level,
    levelsGained: monster.level - previousLevel,
    evolved: evolutions.length > 0,
    evolutions,
    events,
  };
}

/**
 * Convenience wrapper matching UI/adapter convention:
 *   awardXp(state, monster, amount) -> events[]
 * Also tolerates awardXp(monster, amount) when called without state.
 */
function awardXp(stateOrMonster, monsterOrAmount, maybeAmount) {
  if (
    stateOrMonster &&
    typeof stateOrMonster === 'object' &&
    'speciesId' in stateOrMonster
  ) {
    return gainXp(stateOrMonster, monsterOrAmount, { state: null, autoEvolve: true }).events;
  }
  return gainXp(monsterOrAmount, maybeAmount, {
    state: stateOrMonster || null,
    autoEvolve: true,
  }).events;
}

__exports.MIN_LEVEL = MIN_LEVEL;
__exports.MAX_LEVEL = MAX_LEVEL;
__exports.XP_CURVES = XP_CURVES;
__exports.xpForLevel = xpForLevel;
__exports.levelFromXp = levelFromXp;
__exports.xpToNextLevel = xpToNextLevel;
__exports.calculateXpYield = calculateXpYield;
__exports.calcStat = calcStat;
__exports.calcHp = calcHp;
__exports.calcStats = calcStats;
__exports.getStats = getStats;
__exports.getMaxHp = getMaxHp;
__exports.canEvolve = canEvolve;
__exports.getPendingEvolution = getPendingEvolution;
__exports.getEvolutionTarget = getEvolutionTarget;
__exports.evolveMonster = evolveMonster;
__exports.gainXp = gainXp;
__exports.awardXp = awardXp;

});

__define("engine/moves.js", function (__exports, __require, __dynImport) {
// Original medieval-fantasy move catalog and 4-move learnset derivation.
// Pure ES module, no dependencies, browser- and Node-safe.

const SPECIAL_TYPES = new Set([
  'Fire',
  'Water',
  'Grass',
  'Electric',
  'Psychic',
  'Ice',
  'Dragon',
]);

const MOVES = Object.freeze({
  // Normal
  'shoulder-bash': Object.freeze({
    id: 'shoulder-bash',
    name: 'Shoulder Bash',
    type: 'Normal',
    category: 'physical',
    power: 35,
    accuracy: 100,
    effect: null,
  }),
  'swift-lunge': Object.freeze({
    id: 'swift-lunge',
    name: 'Swift Lunge',
    type: 'Normal',
    category: 'physical',
    power: 45,
    accuracy: 100,
    effect: Object.freeze({ kind: 'priority', priority: 1 }),
  }),
  'feral-maul': Object.freeze({
    id: 'feral-maul',
    name: 'Feral Maul',
    type: 'Normal',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'war-charge': Object.freeze({
    id: 'war-charge',
    name: 'War Charge',
    type: 'Normal',
    category: 'physical',
    power: 85,
    accuracy: 90,
    effect: null,
  }),
  'savage-howl': Object.freeze({
    id: 'savage-howl',
    name: 'Savage Howl',
    type: 'Normal',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'atk', stages: -1, target: 'enemy', chance: 1 }),
  }),
  'bristle-guard': Object.freeze({
    id: 'bristle-guard',
    name: 'Bristle Guard',
    type: 'Normal',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'def', stages: 1, target: 'self', chance: 1 }),
  }),
  'hearth-lullaby': Object.freeze({
    id: 'hearth-lullaby',
    name: 'Hearth Lullaby',
    type: 'Normal',
    category: 'status',
    power: 0,
    accuracy: 75,
    effect: Object.freeze({ kind: 'status', status: 'sleep', chance: 1 }),
  }),
  'cracked-crow': Object.freeze({
    id: 'cracked-crow',
    name: 'Cracked Crow',
    type: 'Normal',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'none' }),
  }),

  // Grass
  'briar-lash': Object.freeze({
    id: 'briar-lash',
    name: 'Briar Lash',
    type: 'Grass',
    category: 'special',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'nettle-volley': Object.freeze({
    id: 'nettle-volley',
    name: 'Nettle Volley',
    type: 'Grass',
    category: 'special',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'forest-wrath': Object.freeze({
    id: 'forest-wrath',
    name: 'Forest Wrath',
    type: 'Grass',
    category: 'special',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'drowsy-pollen': Object.freeze({
    id: 'drowsy-pollen',
    name: 'Drowsy Pollen',
    type: 'Grass',
    category: 'status',
    power: 0,
    accuracy: 75,
    effect: Object.freeze({ kind: 'status', status: 'sleep', chance: 1 }),
  }),
  'numbing-spore': Object.freeze({
    id: 'numbing-spore',
    name: 'Numbing Spore',
    type: 'Grass',
    category: 'status',
    power: 0,
    accuracy: 80,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 1 }),
  }),

  // Fire
  'hearth-spark': Object.freeze({
    id: 'hearth-spark',
    name: 'Hearth Spark',
    type: 'Fire',
    category: 'special',
    power: 40,
    accuracy: 100,
    effect: Object.freeze({ kind: 'status', status: 'burn', chance: 0.1 }),
  }),
  'cinder-jet': Object.freeze({
    id: 'cinder-jet',
    name: 'Cinder Jet',
    type: 'Fire',
    category: 'special',
    power: 65,
    accuracy: 95,
    effect: Object.freeze({ kind: 'status', status: 'burn', chance: 0.1 }),
  }),
  'forge-blaze': Object.freeze({
    id: 'forge-blaze',
    name: 'Forge Blaze',
    type: 'Fire',
    category: 'special',
    power: 95,
    accuracy: 90,
    effect: Object.freeze({ kind: 'status', status: 'burn', chance: 0.15 }),
  }),
  'ash-cloud': Object.freeze({
    id: 'ash-cloud',
    name: 'Ash Cloud',
    type: 'Fire',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'def', stages: -1, target: 'enemy', chance: 1 }),
  }),

  // Water
  'brook-jet': Object.freeze({
    id: 'brook-jet',
    name: 'Brook Jet',
    type: 'Water',
    category: 'special',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'chill-surge': Object.freeze({
    id: 'chill-surge',
    name: 'Chill Surge',
    type: 'Water',
    category: 'special',
    power: 65,
    accuracy: 95,
    effect: Object.freeze({ kind: 'status', status: 'freeze', chance: 0.15 }),
  }),
  'abyssal-tide': Object.freeze({
    id: 'abyssal-tide',
    name: 'Abyssal Tide',
    type: 'Water',
    category: 'special',
    power: 95,
    accuracy: 90,
    effect: null,
  }),
  'river-mist': Object.freeze({
    id: 'river-mist',
    name: 'River Mist',
    type: 'Water',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'atk', stages: -1, target: 'enemy', chance: 1 }),
  }),

  // Flying
  'talon-rake': Object.freeze({
    id: 'talon-rake',
    name: 'Talon Rake',
    type: 'Flying',
    category: 'physical',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'gale-dive': Object.freeze({
    id: 'gale-dive',
    name: 'Gale Dive',
    type: 'Flying',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'tempest-swoop': Object.freeze({
    id: 'tempest-swoop',
    name: 'Tempest Swoop',
    type: 'Flying',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'shrill-screech': Object.freeze({
    id: 'shrill-screech',
    name: 'Shrill Screech',
    type: 'Flying',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'def', stages: -1, target: 'enemy', chance: 1 }),
  }),

  // Poison
  'venom-nip': Object.freeze({
    id: 'venom-nip',
    name: 'Venom Nip',
    type: 'Poison',
    category: 'physical',
    power: 35,
    accuracy: 100,
    effect: Object.freeze({ kind: 'status', status: 'poison', chance: 0.2 }),
  }),
  'blight-fang': Object.freeze({
    id: 'blight-fang',
    name: 'Blight Fang',
    type: 'Poison',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: Object.freeze({ kind: 'status', status: 'poison', chance: 0.2 }),
  }),
  'plague-bite': Object.freeze({
    id: 'plague-bite',
    name: 'Plague Bite',
    type: 'Poison',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: Object.freeze({ kind: 'status', status: 'poison', chance: 0.3 }),
  }),
  'pestilent-crow': Object.freeze({
    id: 'pestilent-crow',
    name: 'Pestilent Crow',
    type: 'Poison',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: Object.freeze({ kind: 'status', status: 'poison', chance: 0.3 }),
  }),
  'miasma-cloud': Object.freeze({
    id: 'miasma-cloud',
    name: 'Miasma Cloud',
    type: 'Poison',
    category: 'status',
    power: 0,
    accuracy: 85,
    effect: Object.freeze({ kind: 'status', status: 'poison', chance: 1 }),
  }),

  // Ground
  'mire-clod': Object.freeze({
    id: 'mire-clod',
    name: 'Mire Clod',
    type: 'Ground',
    category: 'physical',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'tusk-furrow': Object.freeze({
    id: 'tusk-furrow',
    name: 'Tusk Furrow',
    type: 'Ground',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'earth-rend': Object.freeze({
    id: 'earth-rend',
    name: 'Earth Rend',
    type: 'Ground',
    category: 'physical',
    power: 95,
    accuracy: 90,
    effect: null,
  }),

  // Ghost
  'grave-chill': Object.freeze({
    id: 'grave-chill',
    name: 'Grave Chill',
    type: 'Ghost',
    category: 'physical',
    power: 35,
    accuracy: 100,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 0.2 }),
  }),
  'dread-wail': Object.freeze({
    id: 'dread-wail',
    name: 'Dread Wail',
    type: 'Ghost',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'soul-toll': Object.freeze({
    id: 'soul-toll',
    name: 'Soul Toll',
    type: 'Ghost',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'dread-gaze': Object.freeze({
    id: 'dread-gaze',
    name: 'Dread Gaze',
    type: 'Ghost',
    category: 'status',
    power: 0,
    accuracy: 80,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 1 }),
  }),

  // Rock
  'pebble-cast': Object.freeze({
    id: 'pebble-cast',
    name: 'Pebble Cast',
    type: 'Rock',
    category: 'physical',
    power: 45,
    accuracy: 95,
    effect: null,
  }),
  'quarry-crush': Object.freeze({
    id: 'quarry-crush',
    name: 'Quarry Crush',
    type: 'Rock',
    category: 'physical',
    power: 70,
    accuracy: 90,
    effect: null,
  }),
  'bastion-fall': Object.freeze({
    id: 'bastion-fall',
    name: 'Bastion Fall',
    type: 'Rock',
    category: 'physical',
    power: 95,
    accuracy: 85,
    effect: null,
  }),
  'stone-brace': Object.freeze({
    id: 'stone-brace',
    name: 'Stone Brace',
    type: 'Rock',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'def', stages: 1, target: 'self', chance: 1 }),
  }),

  // Bug
  'chitin-nip': Object.freeze({
    id: 'chitin-nip',
    name: 'Chitin Nip',
    type: 'Bug',
    category: 'physical',
    power: 35,
    accuracy: 100,
    effect: null,
  }),
  'barb-swarm': Object.freeze({
    id: 'barb-swarm',
    name: 'Barb Swarm',
    type: 'Bug',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'locust-scourge': Object.freeze({
    id: 'locust-scourge',
    name: 'Locust Scourge',
    type: 'Bug',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'web-snare': Object.freeze({
    id: 'web-snare',
    name: 'Web Snare',
    type: 'Bug',
    category: 'status',
    power: 0,
    accuracy: 85,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 1 }),
  }),

  // Psychic
  'glamour-spark': Object.freeze({
    id: 'glamour-spark',
    name: 'Glamour Spark',
    type: 'Psychic',
    category: 'special',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'hex-pulse': Object.freeze({
    id: 'hex-pulse',
    name: 'Hex Pulse',
    type: 'Psychic',
    category: 'special',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'mind-rend': Object.freeze({
    id: 'mind-rend',
    name: 'Mind Rend',
    type: 'Psychic',
    category: 'special',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'witch-trance': Object.freeze({
    id: 'witch-trance',
    name: 'Witch Trance',
    type: 'Psychic',
    category: 'status',
    power: 0,
    accuracy: 75,
    effect: Object.freeze({ kind: 'status', status: 'sleep', chance: 1 }),
  }),

  // Fighting
  'knuckle-blow': Object.freeze({
    id: 'knuckle-blow',
    name: 'Knuckle Blow',
    type: 'Fighting',
    category: 'physical',
    power: 40,
    accuracy: 100,
    effect: null,
  }),
  'iron-grapple': Object.freeze({
    id: 'iron-grapple',
    name: 'Iron Grapple',
    type: 'Fighting',
    category: 'physical',
    power: 65,
    accuracy: 95,
    effect: null,
  }),
  'timber-breaker': Object.freeze({
    id: 'timber-breaker',
    name: 'Timber Breaker',
    type: 'Fighting',
    category: 'physical',
    power: 90,
    accuracy: 90,
    effect: null,
  }),
  'war-stance': Object.freeze({
    id: 'war-stance',
    name: 'War Stance',
    type: 'Fighting',
    category: 'status',
    power: 0,
    accuracy: 100,
    effect: Object.freeze({ kind: 'stat', stat: 'atk', stages: 1, target: 'self', chance: 1 }),
  }),

  // Electric
  'marsh-spark': Object.freeze({
    id: 'marsh-spark',
    name: 'Marsh Spark',
    type: 'Electric',
    category: 'special',
    power: 40,
    accuracy: 100,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 0.1 }),
  }),
  'fen-bolt': Object.freeze({
    id: 'fen-bolt',
    name: 'Fen Bolt',
    type: 'Electric',
    category: 'special',
    power: 65,
    accuracy: 95,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 0.15 }),
  }),
  'storm-brand': Object.freeze({
    id: 'storm-brand',
    name: 'Storm Brand',
    type: 'Electric',
    category: 'special',
    power: 90,
    accuracy: 90,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 0.2 }),
  }),
  'static-glare': Object.freeze({
    id: 'static-glare',
    name: 'Static Glare',
    type: 'Electric',
    category: 'status',
    power: 0,
    accuracy: 85,
    effect: Object.freeze({ kind: 'status', status: 'paralysis', chance: 1 }),
  }),
});

const TYPE_POOLS = {
  Normal: { base: 'shoulder-bash', mid: 'feral-maul', final: 'war-charge', utility: 'savage-howl', alt: 'swift-lunge', utility2: 'bristle-guard' },
  Grass: { base: 'briar-lash', mid: 'nettle-volley', final: 'forest-wrath', utility: 'drowsy-pollen', utility2: 'numbing-spore' },
  Fire: { base: 'hearth-spark', mid: 'cinder-jet', final: 'forge-blaze', utility: 'ash-cloud', utility2: 'savage-howl' },
  Water: { base: 'brook-jet', mid: 'chill-surge', final: 'abyssal-tide', utility: 'river-mist', utility2: 'bristle-guard' },
  Flying: { base: 'talon-rake', mid: 'gale-dive', final: 'tempest-swoop', utility: 'shrill-screech', utility2: 'swift-lunge' },
  Poison: { base: 'venom-nip', mid: 'blight-fang', final: 'plague-bite', utility: 'miasma-cloud', utility2: 'savage-howl' },
  Ground: { base: 'mire-clod', mid: 'tusk-furrow', final: 'earth-rend', utility: 'bristle-guard', utility2: 'savage-howl' },
  Ghost: { base: 'grave-chill', mid: 'dread-wail', final: 'soul-toll', utility: 'dread-gaze', utility2: 'hearth-lullaby' },
  Rock: { base: 'pebble-cast', mid: 'quarry-crush', final: 'bastion-fall', utility: 'stone-brace', utility2: 'savage-howl' },
  Bug: { base: 'chitin-nip', mid: 'barb-swarm', final: 'locust-scourge', utility: 'web-snare', utility2: 'bristle-guard' },
  Psychic: { base: 'glamour-spark', mid: 'hex-pulse', final: 'mind-rend', utility: 'witch-trance', utility2: 'savage-howl' },
  Fighting: { base: 'knuckle-blow', mid: 'iron-grapple', final: 'timber-breaker', utility: 'war-stance', utility2: 'bristle-guard' },
  Electric: { base: 'marsh-spark', mid: 'fen-bolt', final: 'storm-brand', utility: 'static-glare', utility2: 'swift-lunge' },
};

// Flavor overrides for signature folklore behaviors.
const SPECIES_LEARNSET_OVERRIDES = {
  cockerel: ['cracked-crow', 'savage-howl', 'bristle-guard', 'shoulder-bash'],
  cockatrice: ['pestilent-crow', 'tempest-swoop', 'dread-gaze', 'blight-fang'],
  // Release must-fixes (Dec 26, 2026): Kid carries Pebble Cast so the young
  // goat has one damaging move that lands on its own Normal/Ghost kind (its
  // Normal moves cannot touch Ghost and its Ghost moves cannot touch
  // Normal, so without coverage a Kid mirror stalled forever). Razorback,
  // the documented Ground answer to Ossian, carries Pebble Cast for the
  // Rock/Flying ace its Ground moves cannot touch. Ossian's Gargoyle keeps
  // the warden's Rock/Flying identity but at base-tier coverage (Pebble
  // Cast and Talon Rake in place of Quarry Crush and Gale Dive), restoring
  // the win rates BALANCE.md documents for the prepared parties.
  kid: ['shoulder-bash', 'grave-chill', 'pebble-cast', 'dread-gaze'],
  razorback: ['war-charge', 'earth-rend', 'pebble-cast', 'tusk-furrow'],
  gargoyle: ['pebble-cast', 'talon-rake', 'stone-brace', 'shrill-screech'],
};

/**
 * Derive a deterministic 4-move learnset from a species' types, stage, and id.
 * Base forms stay in the 35-45 power band; mid forms in 60-70; final forms in 85-95.
 */
function deriveLearnsetForSpecies({ id, types, stage }) {
  if (id && SPECIES_LEARNSET_OVERRIDES[id]) {
    return [...SPECIES_LEARNSET_OVERRIDES[id]];
  }

  const primary = TYPE_POOLS[types[0]] || TYPE_POOLS.Normal;
  const secondary = types[1] ? TYPE_POOLS[types[1]] : null;
  const normal = TYPE_POOLS.Normal;

  const picked = [];
  const pushUnique = (moveId) => {
    if (moveId && MOVES[moveId] && !picked.includes(moveId)) {
      picked.push(moveId);
    }
  };

  if (stage === 'base') {
    pushUnique(primary.base);
    if (secondary) {
      pushUnique(secondary.base);
      pushUnique(primary.utility);
      pushUnique(secondary.utility || normal.alt);
    } else {
      pushUnique(normal.base);
      pushUnique(primary.utility);
      pushUnique(primary.utility2 || normal.alt);
    }
  } else if (stage === 'mid') {
    pushUnique(primary.mid);
    if (secondary) {
      pushUnique(secondary.mid);
      pushUnique(primary.utility);
      pushUnique(secondary.utility || primary.base);
    } else {
      pushUnique(primary.base);
      pushUnique(primary.utility);
      pushUnique(normal.mid);
    }
  } else {
    // final or standalone
    pushUnique(primary.final);
    if (secondary) {
      pushUnique(secondary.final);
      pushUnique(primary.utility);
      pushUnique(secondary.mid || primary.mid);
    } else {
      pushUnique(primary.mid);
      pushUnique(primary.utility);
      pushUnique(normal.final);
    }
  }

  // Fallback fill to guarantee exactly 4 distinct moves.
  const fallbacks = [
    normal.alt,
    normal.base,
    normal.utility,
    normal.utility2,
    'hearth-lullaby',
  ];
  for (const fb of fallbacks) {
    if (picked.length >= 4) break;
    pushUnique(fb);
  }

  return picked.slice(0, 4);
}

function getMove(moveId) {
  return MOVES[moveId] || null;
}

function listMoves() {
  return Object.values(MOVES);
}

__exports.SPECIAL_TYPES = SPECIAL_TYPES;
__exports.MOVES = MOVES;
__exports.deriveLearnsetForSpecies = deriveLearnsetForSpecies;
__exports.getMove = getMove;
__exports.listMoves = listMoves;

});

__define("engine/narration.js", function (__exports, __require, __dynImport) {
// Narration event helpers and lightweight pub/sub narration bus.
// Every player-visible event is { type, text } where text is a full spoken sentence.
// Pure ES module, zero dependencies, browser- and Node-safe.

const TERMINAL_PUNCTUATION = /[.!?]$/;

/**
 * Normalize a string into a complete spoken sentence.
 */
function formatSentence(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Narration event text must not be empty.');
  }
  const capitalized = trimmed[0].toUpperCase() + trimmed.slice(1);
  return TERMINAL_PUNCTUATION.test(capitalized) ? capitalized : `${capitalized}.`;
}

/**
 * Create a narration bus event object: { type, text }.
 */
function createNarrationEvent(type, text) {
  if (!type || typeof type !== 'string') {
    throw new Error('Narration event type must be a non-empty string.');
  }
  return {
    type,
    text: formatSentence(text),
  };
}

const narrationEvent = createNarrationEvent;

/**
 * Create a lightweight, UI-free narration event bus.
 */
function createNarrationBus() {
  const listeners = new Set();
  const queue = [];
  const history = [];

  function push(event) {
    const normalized = createNarrationEvent(event.type, event.text);
    queue.push(normalized);
    history.push(normalized);
    for (const fn of listeners) {
      fn(normalized);
    }
    return normalized;
  }

  function emit(type, text) {
    return push({ type, text });
  }

  function pushAll(events) {
    const out = [];
    for (const ev of events || []) {
      out.push(push(ev));
    }
    return out;
  }

  function on(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function drain() {
    return queue.splice(0, queue.length);
  }

  function getHistory() {
    return [...history];
  }

  function clear() {
    queue.length = 0;
    history.length = 0;
  }

  return {
    emit,
    push,
    pushAll,
    on,
    drain,
    getHistory,
    clear,
  };
}

// Domain-specific full-sentence narration builders (medieval fantasy register).

function narrateXpGain(monsterName, amount) {
  return createNarrationEvent(
    'xp',
    `${monsterName} gains ${amount} experience from the bout.`,
  );
}

function narrateLevelUp(monsterName, newLevel) {
  return createNarrationEvent(
    'level_up',
    `${monsterName} rises to level ${newLevel}!`,
  );
}

function narrateEvolution(oldName, newName, nickname = null) {
  // A named monster keeps its name through evolution, and the species
  // change stays explicit: "Biscuit grows into its legend — Hare
  // becomes Jackalope." Unnamed monsters use the original wording.
  if (nickname) {
    return createNarrationEvent(
      'evolution',
      `The binding script flares! ${nickname} grows into its legend — ${oldName} becomes ${newName}!`,
    );
  }
  return createNarrationEvent(
    'evolution',
    `The binding script flares! ${oldName} grows into its legend and becomes ${newName}!`,
  );
}

function narratePartyAdd(monsterName) {
  return createNarrationEvent(
    'party_add',
    `${monsterName}'s Seal is fastened to your belt.`,
  );
}

function narrateStorageAdd(monsterName) {
  return createNarrationEvent(
    'storage_add',
    `Your belt already holds six Seals, so ${monsterName}'s Seal is sent to the town vault.`,
  );
}

function narrateBestiaryEntry(speciesName) {
  return createNarrationEvent(
    'bestiary',
    `A new illuminated page for ${speciesName} is inscribed in your Bestiary.`,
  );
}

function narrateHealParty() {
  return createNarrationEvent(
    'heal',
    'Your bound monsters rest beneath the sanctuary roof and recover their full strength.',
  );
}

function narrateSaveSuccess(playerName) {
  return createNarrationEvent(
    'save',
    `Your chronicle as ${playerName} has been recorded.`,
  );
}

function narrateLoadSuccess(playerName) {
  return createNarrationEvent(
    'load',
    `Welcome back, ${playerName}; your chronicle resumes.`,
  );
}

function narrateLoadEmpty() {
  return createNarrationEvent(
    'load_empty',
    'No recorded chronicle was found to resume.',
  );
}

__exports.formatSentence = formatSentence;
__exports.createNarrationEvent = createNarrationEvent;
__exports.narrationEvent = narrationEvent;
__exports.createNarrationBus = createNarrationBus;
__exports.narrateXpGain = narrateXpGain;
__exports.narrateLevelUp = narrateLevelUp;
__exports.narrateEvolution = narrateEvolution;
__exports.narratePartyAdd = narratePartyAdd;
__exports.narrateStorageAdd = narrateStorageAdd;
__exports.narrateBestiaryEntry = narrateBestiaryEntry;
__exports.narrateHealParty = narrateHealParty;
__exports.narrateSaveSuccess = narrateSaveSuccess;
__exports.narrateLoadSuccess = narrateLoadSuccess;
__exports.narrateLoadEmpty = narrateLoadEmpty;

});

__define("engine/rng.js", function (__exports, __require, __dynImport) {
// Deterministic seeded PRNG helper (Mulberry32 with FNV-1a string seed support).
// Pure ES module, zero dependencies, browser- and Node-safe.

function hashSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (seed >>> 0) || 0x9e3779b9;
  }
  const str = String(seed ?? 'sealbound');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 0x9e3779b9;
}

/**
 * Create a deterministic seeded random number generator.
 * @param {number|string} [seed=1]
 */
function createRng(seed = 1) {
  const initialSeed = hashSeed(seed);
  let state = initialSeed;

  function nextUint32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  function next() {
    return nextUint32() / 4294967296;
  }

  function int(min, max) {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(next() * (hi - lo + 1));
  }

  function byte() {
    return nextUint32() >>> 24;
  }

  function chance(probability) {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return next() < probability;
  }

  function pick(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Cannot pick from an empty array.');
    }
    return items[Math.floor(next() * items.length)];
  }

  function weightedPick(items, getWeight = (item) => item.weight ?? item.percent ?? 1) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Cannot weightedPick from an empty array.');
    }
    let total = 0;
    for (const item of items) {
      const w = Number(getWeight(item));
      if (w > 0) total += w;
    }
    if (total <= 0) {
      throw new Error('Total weight must be positive.');
    }
    let roll = next() * total;
    for (const item of items) {
      const w = Number(getWeight(item));
      if (w <= 0) continue;
      roll -= w;
      if (roll < 0) return item;
    }
    return items[items.length - 1];
  }

  return {
    next,
    nextUint32,
    int,
    byte,
    chance,
    pick,
    weightedPick,
    getSeed: () => initialSeed,
    getState: () => state,
  };
}

__exports.createRng = createRng;

});

__define("engine/state.js", function (__exports, __require, __dynImport) {
// Game state creation, validation, and pure state manipulation helpers.
// Strictly obeys the PLAN.md shared state and MonsterInstance contracts.
// Pure ES module, zero dependencies, browser- and Node-safe.

const { getSpecies, getSpeciesMoves, SPECIES_LIST } = __require("engine/data.js");
const { getMaxHp, MAX_LEVEL, MIN_LEVEL, xpForLevel } = __require("engine/math.js");
const {
  narrateBestiaryEntry,
  narrateHealParty,
  narratePartyAdd,
  narrateStorageAdd,
} = __require("engine/narration.js");

const MAX_PARTY_SIZE = 6;
const DEFAULT_PLAYER_NAME = 'Tamer';
const DEFAULT_LOCATION = 'hollowbrook';
const MAX_NICKNAME_LENGTH = 16;

/**
 * Normalize a player-given monster nickname.
 * Nicknames are optional, at most MAX_NICKNAME_LENGTH characters, with
 * whitespace trimmed and collapsed and control characters stripped.
 * Returns the cleaned name, or null when nothing usable remains.
 * The value is stored raw in the save; every render path must treat it
 * as untrusted text (textContent / narration text only, never HTML).
 */
function normalizeNickname(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NICKNAME_LENGTH)
    .trim();
  return cleaned ? cleaned : null;
}

/**
 * The name a monster is called by in play: its nickname when one is set,
 * otherwise the species name supplied by the caller.
 */
function getDisplayName(monster, speciesName) {
  const nick = monster && typeof monster.nickname === 'string' ? monster.nickname.trim() : '';
  return nick || speciesName;
}

const SEAL_TIERS = Object.freeze(['clay', 'iron', 'silver', 'sovereign']);
const VALID_STATUSES = Object.freeze([
  null,
  'sleep',
  'freeze',
  'paralysis',
  'poison',
  'burn',
]);

function normalizeSealTier(sealTier) {
  if (sealTier === null || sealTier === undefined) return null;
  const key = String(sealTier).trim().toLowerCase();
  if (!SEAL_TIERS.includes(key)) {
    throw new Error(`Invalid sealTier "${sealTier}". Expected one of: ${SEAL_TIERS.join(', ')} or null.`);
  }
  return key;
}

function normalizeStatus(status) {
  if (status === null || status === undefined || status === '') return null;
  const key = String(status).trim().toLowerCase();
  if (!VALID_STATUSES.includes(key)) {
    throw new Error(`Invalid monster status "${status}".`);
  }
  return key;
}

/**
 * Create a PLAN.md-compliant MonsterInstance:
 *   { speciesId, level, xp, hp, status, sealTier }
 * plus an optional `nickname` (only present when the player has named
 * this individual monster; absent entirely on unnamed monsters so older
 * saves and instances stay byte-identical).
 *
 * Accepts either:
 *   createMonsterInstance(speciesId, level, { sealTier, status, hp, xp, nickname })
 * or shorthand:
 *   createMonsterInstance(speciesId, level, 'clay')
 */
function createMonsterInstance(speciesId, level = 5, optionsOrSealTier = {}) {
  const species = getSpecies(speciesId);
  if (!species) {
    throw new Error(`Unknown speciesId: "${speciesId}".`);
  }

  const lvl = Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, Math.floor(Number(level) || MIN_LEVEL)));
  const opts =
    typeof optionsOrSealTier === 'string' || optionsOrSealTier === null
      ? { sealTier: optionsOrSealTier }
      : (optionsOrSealTier || {});

  const maxHp = getMaxHp(species, lvl);
  const sealTier = normalizeSealTier(opts.sealTier === undefined ? 'clay' : opts.sealTier);
  const status = normalizeStatus(opts.status ?? null);
  const xp = Number.isFinite(opts.xp)
    ? Math.max(0, Math.floor(opts.xp))
    : xpForLevel(lvl, species.xpCurve);
  const hp = Number.isFinite(opts.hp)
    ? Math.max(0, Math.min(maxHp, Math.floor(opts.hp)))
    : maxHp;

  const instance = {
    speciesId: species.id,
    level: lvl,
    xp,
    hp,
    status,
    sealTier,
  };
  const nickname = normalizeNickname(opts.nickname);
  if (nickname) {
    instance.nickname = nickname;
  }
  return instance;
}

const createMonster = createMonsterInstance;

/**
 * Create a fresh game state strictly matching the PLAN.md contract:
 *   {
 *     player: { name, coin, location, badges: { crests: [], pages: [] } },
 *     party: [],
 *     storage: [],
 *     seals: { clay: 0, iron: 0, silver: 0, sovereign: 0 },
 *     items: { draught: 0 },
 *     bestiary: { seen: {}, sealed: {} },
 *     flags: {},
 *   }
 *
 * Accepts either a player name string or an options object.
 */
function createInitialState(nameOrOptions = {}) {
  const opts =
    typeof nameOrOptions === 'string'
      ? { playerName: nameOrOptions }
      : (nameOrOptions || {});

  const rawName = opts.playerName ?? opts.name ?? DEFAULT_PLAYER_NAME;
  const cleanName = String(rawName).trim() || DEFAULT_PLAYER_NAME;
  const coin = Number.isFinite(opts.coin) ? Math.max(0, Math.floor(opts.coin)) : 0;
  const location = String(opts.location || DEFAULT_LOCATION).trim() || DEFAULT_LOCATION;

  return {
    player: {
      name: cleanName,
      coin,
      location,
      badges: {
        crests: [],
        pages: [],
      },
    },
    party: [],
    storage: [],
    seals: {
      clay: Number.isFinite(opts.seals?.clay) ? Math.max(0, Math.floor(opts.seals.clay)) : 0,
      iron: Number.isFinite(opts.seals?.iron) ? Math.max(0, Math.floor(opts.seals.iron)) : 0,
      silver: Number.isFinite(opts.seals?.silver) ? Math.max(0, Math.floor(opts.seals.silver)) : 0,
      sovereign: Number.isFinite(opts.seals?.sovereign) ? Math.max(0, Math.floor(opts.seals.sovereign)) : 0,
    },
    items: {
      draught: Number.isFinite(opts.items?.draught) ? Math.max(0, Math.floor(opts.items.draught)) : 0,
      salve: Number.isFinite(opts.items?.salve) ? Math.max(0, Math.floor(opts.items.salve)) : 0,
    },
    bestiary: {
      seen: {},
      sealed: {},
    },
    flags: opts.flags && typeof opts.flags === 'object' ? { ...opts.flags } : {},
  };
}

const createState = createInitialState;

/**
 * Validate a MonsterInstance against the PLAN.md contract.
 */
function validateMonster(monster, label = 'monster') {
  const errors = [];
  if (!monster || typeof monster !== 'object') {
    return { valid: false, errors: [`${label} must be an object.`] };
  }
  if (!monster.speciesId || !getSpecies(monster.speciesId)) {
    errors.push(`${label}.speciesId "${monster.speciesId}" is not a known slice species.`);
  }
  if (!Number.isInteger(monster.level) || monster.level < MIN_LEVEL || monster.level > MAX_LEVEL) {
    errors.push(`${label}.level must be an integer between ${MIN_LEVEL} and ${MAX_LEVEL}.`);
  }
  if (!Number.isFinite(monster.xp) || monster.xp < 0) {
    errors.push(`${label}.xp must be a non-negative number.`);
  }
  if (!Number.isFinite(monster.hp) || monster.hp < 0) {
    errors.push(`${label}.hp must be a non-negative number.`);
  }
  if (monster.status !== null && !VALID_STATUSES.includes(monster.status)) {
    errors.push(`${label}.status "${monster.status}" is invalid.`);
  }
  if (monster.sealTier !== null && !SEAL_TIERS.includes(monster.sealTier)) {
    errors.push(`${label}.sealTier "${monster.sealTier}" is invalid.`);
  }
  // Nickname is optional and absent on every pre-naming save; when it is
  // present it only has to be a string (length is enforced where names
  // are set, so a hand-kept save can never be bricked by this check).
  if (
    monster.nickname !== undefined &&
    monster.nickname !== null &&
    typeof monster.nickname !== 'string'
  ) {
    errors.push(`${label}.nickname must be a string when present.`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a full game state object against the PLAN.md contract.
 */
function validateState(state) {
  const errors = [];
  if (!state || typeof state !== 'object') {
    return { valid: false, errors: ['State must be an object.'] };
  }

  if (!state.player || typeof state.player !== 'object') {
    errors.push('state.player must be an object.');
  } else {
    if (typeof state.player.name !== 'string' || !state.player.name.trim()) {
      errors.push('state.player.name must be a non-empty string.');
    }
    if (!Number.isFinite(state.player.coin) || state.player.coin < 0) {
      errors.push('state.player.coin must be a non-negative number.');
    }
    if (typeof state.player.location !== 'string' || !state.player.location.trim()) {
      errors.push('state.player.location must be a non-empty string.');
    }
    if (
      !state.player.badges ||
      !Array.isArray(state.player.badges.crests) ||
      !Array.isArray(state.player.badges.pages)
    ) {
      errors.push('state.player.badges must have crests[] and pages[].');
    }
  }

  if (!Array.isArray(state.party)) {
    errors.push('state.party must be an array.');
  } else {
    if (state.party.length > MAX_PARTY_SIZE) {
      errors.push(`state.party cannot exceed ${MAX_PARTY_SIZE} monsters.`);
    }
    state.party.forEach((mon, idx) => {
      const res = validateMonster(mon, `state.party[${idx}]`);
      errors.push(...res.errors);
    });
  }

  if (!Array.isArray(state.storage)) {
    errors.push('state.storage must be an array.');
  } else {
    state.storage.forEach((mon, idx) => {
      const res = validateMonster(mon, `state.storage[${idx}]`);
      errors.push(...res.errors);
    });
  }

  if (!state.seals || typeof state.seals !== 'object') {
    errors.push('state.seals must be an object.');
  } else {
    for (const tier of SEAL_TIERS) {
      if (!Number.isFinite(state.seals[tier]) || state.seals[tier] < 0) {
        errors.push(`state.seals.${tier} must be a non-negative number.`);
      }
    }
  }

  if (!state.items || typeof state.items !== 'object') {
    errors.push('state.items must be an object.');
  } else {
    if (!Number.isFinite(state.items.draught) || state.items.draught < 0) {
      errors.push('state.items.draught must be a non-negative number.');
    }
    if (
      state.items.salve !== undefined &&
      (!Number.isFinite(state.items.salve) || state.items.salve < 0)
    ) {
      errors.push('state.items.salve must be a non-negative number when present.');
    }
  }

  if (
    !state.bestiary ||
    typeof state.bestiary !== 'object' ||
    !state.bestiary.seen ||
    typeof state.bestiary.seen !== 'object' ||
    !state.bestiary.sealed ||
    typeof state.bestiary.sealed !== 'object'
  ) {
    errors.push('state.bestiary must have seen and sealed maps.');
  }

  if (!state.flags || typeof state.flags !== 'object' || Array.isArray(state.flags)) {
    errors.push('state.flags must be an object.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Deep-clone a JSON-serializable game state.
 */
function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

/**
 * Record a species as seen in the Bestiary. Returns true if newly seen.
 */
function markSeen(state, speciesId) {
  const species = getSpecies(speciesId);
  if (!species) throw new Error(`Unknown speciesId: "${speciesId}".`);
  state.bestiary ||= { seen: {}, sealed: {} };
  state.bestiary.seen ||= {};
  const isNew = !state.bestiary.seen[species.id];
  state.bestiary.seen[species.id] = true;
  return isNew;
}

/**
 * Record a species as sealed (and seen) in the Bestiary.
 * Returns { newlySealed, events }.
 */
function markSealed(state, speciesId) {
  const species = getSpecies(speciesId);
  if (!species) throw new Error(`Unknown speciesId: "${speciesId}".`);
  state.bestiary ||= { seen: {}, sealed: {} };
  state.bestiary.seen ||= {};
  state.bestiary.sealed ||= {};
  const newlySealed = !state.bestiary.sealed[species.id];
  state.bestiary.seen[species.id] = true;
  state.bestiary.sealed[species.id] = true;
  const events = newlySealed ? [narrateBestiaryEntry(species.name)] : [];
  return { newlySealed, events };
}

/**
 * Add a sealed monster to the player's party (up to 6) or overflow to storage.
 * Updates Bestiary seen/sealed records and returns narration events.
 */
function addMonster(state, monster) {
  const check = validateMonster(monster);
  if (!check.valid) {
    throw new Error(`Cannot add invalid monster: ${check.errors.join(' ')}`);
  }
  const species = getSpecies(monster.speciesId);
  const bestiaryRes = markSealed(state, species.id);
  const events = [...bestiaryRes.events];

  let destination;
  if (state.party.length < MAX_PARTY_SIZE) {
    state.party.push(monster);
    destination = 'party';
    events.push(narratePartyAdd(species.name));
  } else {
    state.storage.push(monster);
    destination = 'storage';
    events.push(narrateStorageAdd(species.name));
  }

  return {
    destination,
    newlySealed: bestiaryRes.newlySealed,
    events,
  };
}

/**
 * Restore a single monster to full HP and clear any status ailment.
 */
function healMonster(monster) {
  if (!monster || !monster.speciesId) return monster;
  monster.hp = getMaxHp(monster);
  monster.status = null;
  return monster;
}

/**
 * Restore every monster in the player's party to full HP and clear ailments.
 * Returns narration events.
 */
function healParty(state) {
  if (!state || !Array.isArray(state.party)) return [];
  for (const mon of state.party) {
    healMonster(mon);
  }
  return [narrateHealParty()];
}

/**
 * Return the 4 move objects for a MonsterInstance or speciesId.
 */
function getMovesForMonster(monsterOrSpecies) {
  const speciesId =
    typeof monsterOrSpecies === 'string'
      ? monsterOrSpecies
      : monsterOrSpecies?.speciesId || monsterOrSpecies?.id;
  return getSpeciesMoves(speciesId);
}

const getMoves = getMovesForMonster;
const getMovesForSpecies = getSpeciesMoves;

/**
 * Return all species in the slice dataset.
 */
function listAllSpecies() {
  return SPECIES_LIST;
}

__exports.MAX_PARTY_SIZE = MAX_PARTY_SIZE;
__exports.DEFAULT_PLAYER_NAME = DEFAULT_PLAYER_NAME;
__exports.DEFAULT_LOCATION = DEFAULT_LOCATION;
__exports.MAX_NICKNAME_LENGTH = MAX_NICKNAME_LENGTH;
__exports.normalizeNickname = normalizeNickname;
__exports.getDisplayName = getDisplayName;
__exports.SEAL_TIERS = SEAL_TIERS;
__exports.VALID_STATUSES = VALID_STATUSES;
__exports.createMonsterInstance = createMonsterInstance;
__exports.createMonster = createMonster;
__exports.createInitialState = createInitialState;
__exports.createState = createState;
__exports.validateMonster = validateMonster;
__exports.validateState = validateState;
__exports.cloneState = cloneState;
__exports.markSeen = markSeen;
__exports.markSealed = markSealed;
__exports.addMonster = addMonster;
__exports.healMonster = healMonster;
__exports.healParty = healParty;
__exports.getMovesForMonster = getMovesForMonster;
__exports.getMoves = getMoves;
__exports.getMovesForSpecies = getMovesForSpecies;
__exports.listAllSpecies = listAllSpecies;

});

__define("engine/storage.js", function (__exports, __require, __dynImport) {
// Save/load persistence using browser localStorage with a Node-safe in-memory fallback.
// Pure ES module, zero dependencies, browser- and Node-safe.

const { cloneState, validateState } = __require("engine/state.js");
const {
  createNarrationEvent,
  narrateLoadEmpty,
  narrateLoadSuccess,
  narrateSaveSuccess,
} = __require("engine/narration.js");

const SAVE_KEY = 'sealbound_save_v1';
const DEFAULT_SAVE_KEY = SAVE_KEY;
const SAVE_VERSION = 1;

/**
 * Create a Storage-compatible in-memory backend (Node-safe fallback & test double).
 */
function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(index) {
      const keys = Array.from(store.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(key) {
      const k = String(key);
      return store.has(k) ? store.get(k) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(String(key));
    },
    clear() {
      store.clear();
    },
  };
}

const fallbackMemoryStorage = createMemoryStorage();

function isStorageLike(obj) {
  return (
    Boolean(obj) &&
    typeof obj === 'object' &&
    typeof obj.getItem === 'function' &&
    typeof obj.setItem === 'function'
  );
}

/**
 * Resolve a Storage backend:
 * 1. Explicit custom storage if provided
 * 2. globalThis.localStorage if available and accessible
 * 3. Module-level in-memory fallback (Node-safe)
 */
function resolveStorage(customStorage = null) {
  if (isStorageLike(customStorage)) {
    return customStorage;
  }
  try {
    if (typeof globalThis !== 'undefined' && isStorageLike(globalThis.localStorage)) {
      return globalThis.localStorage;
    }
  } catch {
    // Accessing localStorage can throw SecurityError in restricted browser frames.
  }
  return fallbackMemoryStorage;
}

function parseStorageOptions(optionsOrStorage) {
  if (isStorageLike(optionsOrStorage)) {
    return { storage: optionsOrStorage, key: SAVE_KEY };
  }
  const opts = optionsOrStorage && typeof optionsOrStorage === 'object' ? optionsOrStorage : {};
  return {
    storage: resolveStorage(opts.storage || null),
    key: typeof opts.key === 'string' && opts.key.trim() ? opts.key : SAVE_KEY,
  };
}

/**
 * Validate and serialize a game state to a versioned JSON envelope.
 */
function serializeState(state) {
  const check = validateState(state);
  if (!check.valid) {
    throw new Error(`Cannot serialize invalid state: ${check.errors.join(' ')}`);
  }
  const payload = {
    version: SAVE_VERSION,
    savedAt: new Date().toISOString(),
    state: cloneState(state),
  };
  return JSON.stringify(payload);
}

/**
 * Parse and validate a serialized save string.
 * Accepts both the versioned envelope { version, savedAt, state } and raw state JSON.
 */
function deserializeState(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, state: null, error: 'Empty save payload.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, state: null, error: `Corrupt save JSON: ${err.message}` };
  }

  let candidate = parsed;
  let version = SAVE_VERSION;
  let savedAt = null;

  if (parsed && typeof parsed === 'object' && 'state' in parsed && 'version' in parsed) {
    version = parsed.version;
    savedAt = parsed.savedAt ?? null;
    candidate = parsed.state;
  }

  const check = validateState(candidate);
  if (!check.valid) {
    return {
      ok: false,
      state: null,
      error: `Invalid save state: ${check.errors.join(' ')}`,
    };
  }

  const cloned = cloneState(candidate);
  // Additive item defaults: older slice saves carry only items.draught.
  if (!Number.isFinite(cloned.items.salve)) {
    cloned.items.salve = 0;
  }

  return {
    ok: true,
    state: cloned,
    version,
    savedAt,
    error: null,
  };
}

/**
 * Save game state and return structured result with full-sentence narration events.
 * Returns { ok, key, bytes, error?, events }.
 */
function saveGame(state, optionsOrStorage = {}) {
  const { storage, key } = parseStorageOptions(optionsOrStorage);
  try {
    const serialized = serializeState(state);
    storage.setItem(key, serialized);
    return {
      ok: true,
      key,
      bytes: serialized.length,
      error: null,
      events: [narrateSaveSuccess(state.player.name)],
    };
  } catch (err) {
    return {
      ok: false,
      key,
      bytes: 0,
      error: err.message,
      events: [
        createNarrationEvent(
          'save_error',
          'Your chronicle could not be recorded at this time.',
        ),
      ],
    };
  }
}

/**
 * Load game state and return structured result with full-sentence narration events.
 * Returns { ok, state, savedAt, error?, events }.
 */
function loadGame(optionsOrStorage = {}) {
  const { storage, key } = parseStorageOptions(optionsOrStorage);
  try {
    const raw = storage.getItem(key);
    if (raw === null || raw === undefined) {
      return {
        ok: false,
        state: null,
        savedAt: null,
        error: null,
        events: [narrateLoadEmpty()],
      };
    }
    const decoded = deserializeState(raw);
    if (!decoded.ok) {
      return {
        ok: false,
        state: null,
        savedAt: null,
        error: decoded.error,
        events: [
          createNarrationEvent(
            'load_error',
            'The recorded chronicle is damaged and cannot be opened.',
          ),
        ],
      };
    }
    return {
      ok: true,
      state: decoded.state,
      savedAt: decoded.savedAt,
      error: null,
      events: [narrateLoadSuccess(decoded.state.player.name)],
    };
  } catch (err) {
    return {
      ok: false,
      state: null,
      savedAt: null,
      error: err.message,
      events: [
        createNarrationEvent(
          'load_error',
          'The recorded chronicle could not be read.',
        ),
      ],
    };
  }
}

/**
 * Simple boolean save wrapper (compatible with UI/world adapters).
 */
function saveState(state, optionsOrStorage = {}) {
  return saveGame(state, optionsOrStorage).ok;
}

/**
 * Simple state-or-null load wrapper (compatible with UI/world adapters).
 */
function loadState(optionsOrStorage = {}) {
  const res = loadGame(optionsOrStorage);
  return res.ok ? res.state : null;
}

/**
 * Check whether a valid save currently exists in storage.
 */
function hasSave(optionsOrStorage = {}) {
  return loadGame(optionsOrStorage).ok;
}

/**
 * Delete a saved chronicle from storage.
 */
function deleteSave(optionsOrStorage = {}) {
  const { storage, key } = parseStorageOptions(optionsOrStorage);
  try {
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(key);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const clearSave = deleteSave;

/**
 * Reset the built-in Node-safe memory storage fallback (primarily for tests).
 */
function resetFallbackStorage() {
  fallbackMemoryStorage.clear();
}

__exports.SAVE_KEY = SAVE_KEY;
__exports.DEFAULT_SAVE_KEY = DEFAULT_SAVE_KEY;
__exports.SAVE_VERSION = SAVE_VERSION;
__exports.createMemoryStorage = createMemoryStorage;
__exports.resolveStorage = resolveStorage;
__exports.serializeState = serializeState;
__exports.deserializeState = deserializeState;
__exports.saveGame = saveGame;
__exports.loadGame = loadGame;
__exports.saveState = saveState;
__exports.loadState = loadState;
__exports.hasSave = hasSave;
__exports.deleteSave = deleteSave;
__exports.clearSave = clearSave;
__exports.resetFallbackStorage = resetFallbackStorage;

});

__define("ui/adapters.js", function (__exports, __require, __dynImport) {
// Runtime adapter loader for SEALBOUND UI (Chunk 4).
// Dynamically loads real sibling chunk modules from ../engine/, ../world/, and ../battle/
// when present, normalizing their APIs into a single predictable facade for the UI.
// Cleanly falls back to ./stubs/* whenever any sibling chunk is absent or forceStubs is set.

const engineStub = __require("ui/stubs/engine-stub.js");
const worldStub = __require("ui/stubs/world-stub.js");
const battleStub = __require("ui/stubs/battle-stub.js");

const SAVE_KEY = engineStub.SAVE_KEY || 'sealbound_save_v1';

// Last-resort save store. If the browser refuses persistent storage
// (blocked localStorage, private or in-app views), saves land here so
// Continue still works for the life of the open page instead of every
// save silently failing and the Continue button staying dimmed forever.
const fallbackSaveStorage = (() => {
  const map = new Map();
  return {
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
  };
})();

function resolveSaveStorage(storage) {
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return storage;
  }
  try {
    const ls = globalThis.localStorage;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') return ls;
  } catch {
    // Reading localStorage itself can throw in restricted frames.
  }
  return fallbackSaveStorage;
}

async function tryImport(paths) {
  for (const p of paths) {
    try {
      const mod = await __dynImport(p);
      if (mod && Object.keys(mod).length > 0) {
        return { mod, path: p };
      }
    } catch {
      // Module not present or not loadable yet; continue fallback chain.
    }
  }
  return { mod: null, path: null };
}

function normalizeRng(rng) {
  if (rng && typeof rng.next === 'function') return rng;
  if (typeof rng === 'function') {
    return {
      next: () => rng(),
      int: (min, max) => min + Math.floor(rng() * (max - min + 1)),
    };
  }
  return engineStub.createRng(Date.now());
}

function normalizeSpecies(sp) {
  if (!sp) return null;
  return {
    ...sp,
    id: sp.id,
    name: sp.name,
    types: Array.isArray(sp.types) ? sp.types : ['Normal'],
    stage: sp.stage || 'base',
    line: sp.line || null,
    description: sp.description || 'An entry in the Royal Bestiary.',
    evolvesFrom: sp.evolvesFrom ?? null,
    evolvesTo: sp.evolvesTo ?? sp.evolution?.to ?? null,
    evolveLevel: sp.evolveLevel ?? sp.evolution?.level ?? null,
    catchRate: sp.catchRate ?? 150,
    baseStats: sp.baseStats || { hp: 40, atk: 45, def: 40, spd: 45 },
    moves: sp.moves || sp.learnset || [],
  };
}

function wrapEngine(mod, dataMod = null) {
  if (!mod && !dataMod) return engineStub;

  const src = mod || {};
  const dataSrc = mod || dataMod || {};

  const rawGetSpecies = src.getSpecies || dataSrc.getSpecies || engineStub.getSpecies;
  const rawListAll =
    src.listAllSpecies ||
    (Array.isArray(dataSrc.SPECIES_LIST) ? () => dataSrc.SPECIES_LIST : null) ||
    engineStub.listAllSpecies;

  const getSpecies = (speciesIdOrObj) => {
    const id = typeof speciesIdOrObj === 'string' ? speciesIdOrObj : speciesIdOrObj?.speciesId || speciesIdOrObj?.id;
    const found = rawGetSpecies(id) || engineStub.getSpecies(id);
    return normalizeSpecies(found);
  };

  const listAllSpecies = () => {
    const list = rawListAll() || [];
    return list.map(normalizeSpecies).filter(Boolean);
  };

  const calcStats = (speciesOrId, level) => {
    if (typeof src.calcStats === 'function') {
      try {
        const res = src.calcStats(speciesOrId, level);
        if (res && typeof res.maxHp === 'number') return res;
        if (res && typeof res.hp === 'number') return { ...res, maxHp: res.hp };
      } catch {
        // Fallback below
      }
    }
    const sp = typeof speciesOrId === 'string' ? getSpecies(speciesOrId) : normalizeSpecies(speciesOrId);
    return engineStub.calcStats(sp, level);
  };

  const getMaxHp = (monster) => {
    if (typeof src.getMaxHp === 'function') {
      try {
        const val = src.getMaxHp(monster);
        if (typeof val === 'number' && val > 0) return val;
      } catch {
        // Fallback below
      }
    }
    return calcStats(monster.speciesId, monster.level).maxHp;
  };

  const getMovesForMonster = (monster) => {
    if (typeof src.getMovesForMonster === 'function') {
      try {
        const res = src.getMovesForMonster(monster);
        if (Array.isArray(res) && res.length > 0) return res;
      } catch {
        // Fallback below
      }
    }
    if (typeof dataSrc.getSpeciesMoves === 'function') {
      try {
        const res = dataSrc.getSpeciesMoves(monster.speciesId || monster);
        if (Array.isArray(res) && res.length > 0) return res;
      } catch {
        // Fallback below
      }
    }
    return engineStub.getMovesForMonster(monster);
  };

  const createMonster = (speciesId, level = 5, sealTier = 'clay') => {
    if (typeof src.createMonster === 'function') {
      try {
        return src.createMonster(speciesId, level, sealTier);
      } catch {
        // Fallback below
      }
    }
    if (typeof src.createMonsterInstance === 'function') {
      try {
        return src.createMonsterInstance(speciesId, level, { sealTier });
      } catch {
        // Fallback below
      }
    }
    const stats = calcStats(speciesId, level);
    return {
      speciesId,
      level,
      xp: xpForLevel(level),
      hp: stats.maxHp,
      status: null,
      sealTier,
    };
  };

  const xpForLevel = (level, curveOrSpecies) => {
    if (typeof src.xpForLevel === 'function') {
      try {
        return src.xpForLevel(level, curveOrSpecies);
      } catch {
        // Fallback
      }
    }
    return engineStub.xpForLevel(level, curveOrSpecies);
  };

  const xpToNextLevel = (monster) => {
    if (typeof src.xpToNextLevel === 'function') {
      try {
        return src.xpToNextLevel(monster);
      } catch {
        // Fallback
      }
    }
    if (typeof engineStub.xpToNextLevel === 'function') {
      return engineStub.xpToNextLevel(monster);
    }
    if (!monster) return 0;
    const level = Math.max(1, Math.min(100, Math.floor(Number(monster.level) || 1)));
    if (level >= 100) return 0;
    const currentXp = Number.isFinite(monster.xp) ? monster.xp : xpForLevel(level, monster);
    return Math.max(0, xpForLevel(level + 1, monster) - currentXp);
  };

  const normalizeNickname = (value) => {
    if (typeof src.normalizeNickname === 'function') {
      try {
        return src.normalizeNickname(value);
      } catch {
        // Fallback
      }
    }
    if (typeof engineStub.normalizeNickname === 'function') {
      return engineStub.normalizeNickname(value);
    }
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, 16).trim();
    return cleaned || null;
  };

  const createInitialState = (playerName = 'Alden') => {
    let state;
    if (typeof src.createInitialState === 'function') {
      try {
        state = src.createInitialState(playerName);
      } catch {
        state = engineStub.createInitialState(playerName);
      }
    } else {
      state = engineStub.createInitialState(playerName);
    }
    // Guarantee consistent PLAN.md fields + UI defaults
    state.player = state.player || { name: playerName, coin: 100, location: 'hollowbrook', badges: { crests: [], pages: [] } };
    state.player.name = (playerName || state.player.name || 'Alden').trim() || 'Alden';
    state.player.badges = state.player.badges || { crests: [], pages: [] };
    state.player.badges.crests = state.player.badges.crests || [];
    state.player.badges.pages = state.player.badges.pages || [];
    state.party = Array.isArray(state.party) ? state.party : [];
    state.storage = Array.isArray(state.storage) ? state.storage : [];
    state.seals = { clay: 0, iron: 0, silver: 0, sovereign: 0, ...(state.seals || {}) };
    state.items = { draught: 0, salve: 0, ...(state.items || {}) };
    state.bestiary = state.bestiary || { seen: {}, sealed: {} };
    state.bestiary.seen = state.bestiary.seen || {};
    state.bestiary.sealed = state.bestiary.sealed || {};
    state.flags = state.flags || {};
    if (!state.flags.lastSafeTown) state.flags.lastSafeTown = 'hollowbrook';
    if (typeof state.flags.roadStep !== 'number') state.flags.roadStep = 0;
    return state;
  };

  const healParty = (state) => {
    for (const mon of state.party || []) {
      mon.hp = getMaxHp(mon);
      mon.status = null;
    }
  };

  const markSeen = (state, speciesId) => {
    if (!state.bestiary) state.bestiary = { seen: {}, sealed: {} };
    state.bestiary.seen[speciesId] = true;
  };

  const markSealed = (state, speciesId) => {
    markSeen(state, speciesId);
    state.bestiary.sealed[speciesId] = true;
  };

  const createRng = (seed = Date.now()) => {
    if (typeof src.createRng === 'function') {
      const r = src.createRng(seed);
      return normalizeRng(r);
    }
    return engineStub.createRng(seed);
  };

  const saveState = (state, storage = null) => {
    const serialized = JSON.stringify(state);
    try {
      resolveSaveStorage(storage).setItem(SAVE_KEY, serialized);
      return true;
    } catch {
      // The resolved store refused the write (quota, blocked storage):
      // keep the chronicle in the in-memory fallback so this session's
      // Continue still works instead of the save vanishing silently.
      try {
        fallbackSaveStorage.setItem(SAVE_KEY, serialized);
        return true;
      } catch {
        return false;
      }
    }
  };

  const loadState = (storage = null) => {
    const readRaw = (store) => {
      try {
        return store ? store.getItem(SAVE_KEY) : null;
      } catch {
        return null;
      }
    };
    const primary = resolveSaveStorage(storage);
    let raw = readRaw(primary);
    if (!raw && primary !== fallbackSaveStorage) {
      raw = readRaw(fallbackSaveStorage);
    }
    if (!raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (parsed && parsed.player && Array.isArray(parsed.party)) {
      parsed.items = { draught: 0, salve: 0, ...(parsed.items || {}) };
      return parsed;
    }
    // Accept the versioned envelope { version, savedAt, state } written
    // by engine/storage.js as well as the raw state written above.
    const inner = parsed && typeof parsed === 'object' ? parsed.state : null;
    if (inner && inner.player && Array.isArray(inner.party)) {
      inner.items = { draught: 0, salve: 0, ...(inner.items || {}) };
      return inner;
    }
    return null;
  };

  const hasSave = (storage = null) => loadState(storage) !== null;

  const deleteSave = (storage = null) => {
    let ok = false;
    try {
      resolveSaveStorage(storage).removeItem(SAVE_KEY);
      ok = true;
    } catch {
      ok = false;
    }
    // A save that fell back to the in-memory store must die too, or
    // Continue would resurrect a chronicle the player just erased.
    try {
      fallbackSaveStorage.removeItem(SAVE_KEY);
    } catch {
      // Nothing else can hold the save; the primary result stands.
    }
    return ok;
  };

  // Matches wrapEngine's own saveState format (raw state JSON) so an
  // exported file always re-imports through this same loadState.
  const serializeState = (state) => JSON.stringify(state);

  return {
    SAVE_KEY,
    SPECIES: dataSrc.SPECIES || engineStub.SLICE_SPECIES,
    MOVES: dataSrc.MOVES || engineStub.MOVES,
    createInitialState,
    getSpecies,
    listAllSpecies,
    calcStats,
    getMaxHp,
    getMovesForMonster,
    createMonster,
    healParty,
    saveState,
    loadState,
    hasSave,
    deleteSave,
    serializeState,
    createRng,
    markSeen,
    markSealed,
    awardXp: src.awardXp || engineStub.awardXp,
    xpForLevel,
    xpToNextLevel,
    normalizeNickname,
    MAX_NICKNAME_LENGTH: src.MAX_NICKNAME_LENGTH || engineStub.MAX_NICKNAME_LENGTH || 16,
    raw: src,
  };
}

function wrapWorld(mod, engine) {
  const isReal = Boolean(mod && typeof mod.moveTo === 'function' && typeof mod.walkStep === 'function');

  if (!isReal) {
    return {
      isReal: false,
      ROAD_LENGTH: worldStub.ROAD_LENGTH,
      STARTER_IDS: worldStub.STARTER_IDS,
      WARDEN_INFO: worldStub.WARDEN_OSSIAN_GREY,
      getLocation: (locId) => worldStub.getLocation(locId),
      getMarketCatalog: (locationId) =>
        locationId === 'hollowbrook' ? worldStub.HOLLOWBROOK_MARKET : worldStub.STONEBRIDGE_MARKET,
      isRabbitJobCompleted: (state) => worldStub.isRabbitJobCompleted(state),
      runDemoEnding: (state) => worldStub.runDemoEnding(state),
      talkToFarmer: (state) => worldStub.talkToFarmer(state),
      startRabbitJob: (state) => worldStub.startRabbitJob(state, engine),
      advanceRabbitJob: (state, outcome) => worldStub.advanceRabbitJob(state, engine, outcome),
      hasStarter: (state) => Boolean(state.flags?.hasStarter || state.flags?.starterChosen || state.party.length > 0),
      isWardenDefeated: (state) =>
        Boolean(
          state.flags?.wardenStonebridgeDefeated ||
            state.flags?.wardenOssianDefeated ||
            state.flags?.ossianGreyDefeated ||
            (state.player?.badges?.crests?.length || 0) > 0
        ),
      moveTo: (state, destId) => {
        if (destId === 'lodge') return worldStub.enterLodge(state);
        return worldStub.enterTown(state, destId);
      },
      restAtHome: (state) => worldStub.restAtHome(state, engine),
      visitHealer: (state, townId) => worldStub.visitHealer(state, engine, townId),
      runLodgeTutorial: (state) => {
        if (state.flags?.lodgeTutorialSeen) return { ok: true, events: [] };
        state.flags.lodgeTutorialSeen = true;
        return {
          ok: true,
          events: [
            {
              type: 'narration',
              text: 'The Royal Bestiarist explains that an engraved Seal binds a wild monster, and every sealed monster earns its illuminated page in your Bestiary.',
            },
          ],
        };
      },
      chooseStarter: (state, speciesId) => {
        const res = worldStub.chooseStarter(state, engine, speciesId);
        if (res.ok) {
          state.flags.starterChosen = true;
          state.flags.starterSpeciesId = speciesId;
        }
        return res;
      },
      walkRoadStep: (state, direction, rng) => {
        const res = worldStub.walkRoad(state, direction, normalizeRng(rng));
        if (res.encounter) {
          const wild = engine.createMonster(res.encounter.speciesId, res.encounter.level, 'clay');
          res.encounter = {
            ...res.encounter,
            enemyTeam: [wild],
            battleOptions: { canFlee: true, canSeal: true, isWarden: false },
          };
        }
        return res;
      },
      buyFromMarket: (state, itemId) => worldStub.buyFromMarket(state, itemId),
      useSalve: (state, partyIndex) => {
        const mon = state.party[partyIndex];
        if (!mon || !mon.status || (state.items.salve || 0) <= 0) {
          return { ok: false, events: [{ type: 'error', text: 'You cannot use an Apothecary Salve on that monster right now.' }] };
        }
        const cured = mon.status;
        mon.status = null;
        state.items.salve -= 1;
        return { ok: true, curedStatus: cured, events: [{ type: 'heal', text: `You apply an Apothecary Salve, clearing ${cured}.` }] };
      },
      visitReedCuttersGuild: () => ({ ok: false, events: [] }),
      challengeWarden: (state) => {
        const w = worldStub.WARDEN_OSSIAN_GREY;
        if (state.player.location !== 'stonebridge') {
          return { ok: false, encounter: null, events: [{ type: 'error', text: 'You must stand in Stonebridge to challenge Warden Ossian Grey.' }] };
        }
        if (state.party.every((m) => m.hp <= 0)) {
          return { ok: false, encounter: null, events: [{ type: 'error', text: 'Heal your party at Stonebridge Healer\'s Hall before challenging the Warden.' }] };
        }
        return {
          ok: true,
          encounter: {
            kind: 'warden',
            warden: w,
            enemyTeam: w.team.map((t) => engine.createMonster(t.speciesId, t.level, 'iron')),
            battleOptions: { canFlee: false, canSeal: false, isWarden: true, warden: w },
          },
          events: [],
        };
      },
      depositToStorage: (state, partyIndex) => worldStub.depositToStorage(state, engine, partyIndex),
      withdrawFromStorage: (state, storageIndex) => worldStub.swapWithStorage(state, engine, -1, storageIndex),
      swapWithStorage: (state, partyIndex, storageIndex) => worldStub.swapWithStorage(state, engine, partyIndex, storageIndex),
    };
  }

  // Real ../world/index.js adapter
  const ROAD_LENGTH = 4;
  const wardenMeta = mod.WARDENS?.['ossian-grey'] || worldStub.WARDEN_OSSIAN_GREY;
  const wardenTeamSpec = worldStub.WARDEN_OSSIAN_GREY.team;

  if (typeof mod.configureEngine === 'function') {
    try {
      mod.configureEngine(engine);
    } catch {
      // Safe to continue; options.engine is also passed per call.
    }
  }

  return {
    isReal: true,
    ROAD_LENGTH,
    STARTER_IDS: ['sprig', 'cindernewt', 'merecolt'],
    WARDEN_INFO: {
      id: wardenMeta.id || 'ossian-grey',
      name: wardenMeta.name || 'Ossian Grey',
      title: wardenMeta.title || 'Warden of the North Wall',
      crestName: wardenMeta.crestName || 'Stone Crest',
      pageName: wardenMeta.pageName || 'First Binding Page',
      team: wardenTeamSpec,
    },
    getLocation: (locId) => {
      const place = mod.getPlace ? mod.getPlace(locId) : null;
      return place || worldStub.getLocation(locId);
    },
    getMarketCatalog: (locationId) => {
      const target = locationId || 'stonebridge';
      const list = mod.getMarketCatalog ? mod.getMarketCatalog(target) : [];
      if (list.length) return [...list];
      return target === 'hollowbrook' ? [] : worldStub.STONEBRIDGE_MARKET;
    },
    isRabbitJobCompleted: (state) =>
      typeof mod.isRabbitJobCompleted === 'function'
        ? mod.isRabbitJobCompleted(state)
        : Boolean(state.flags?.rabbitJobCompleted),
    runDemoEnding: (state) => {
      if (typeof mod.runDemoEnding !== 'function') {
        return { ok: false, shown: false, alreadySeen: false, events: [] };
      }
      const res = mod.runDemoEnding(state, { engine });
      return {
        ok: Boolean(res.ok),
        shown: Boolean(res.shown),
        alreadySeen: Boolean(res.alreadySeen),
        crests: res.crests || 0,
        pages: res.pages || 0,
        wardensLeft: res.wardensLeft || 0,
        boundCount: res.boundCount || 0,
        sealedCount: res.sealedCount || 0,
        events: res.events || [],
      };
    },
    talkToFarmer: (state) => mod.talkToFarmer(state, { engine }),
    startRabbitJob: (state) => {
      const res = mod.startRabbitJob(state, { engine });
      return { ok: res.ok, encounter: res.encounter || null, events: res.events || [] };
    },
    advanceRabbitJob: (state, outcome) => {
      const res = mod.advanceRabbitJob(state, outcome, { engine });
      return {
        ok: res.ok,
        done: res.done,
        completed: res.completed,
        encounter: res.encounter || null,
        events: res.events || [],
      };
    },
    hasStarter: (state) => Boolean(state.flags?.starterChosen || state.flags?.hasStarter || state.party.length > 0),
    isWardenDefeated: (state, wardenId = 'ossian-grey') => {
      if (typeof mod.isWardenDefeated === 'function' && mod.isWardenDefeated(state, wardenId)) {
        return true;
      }
      if (wardenId === 'ossian-grey') {
        return Boolean(
          state.flags?.wardenStonebridgeDefeated ||
            state.flags?.wardenOssianDefeated ||
            state.flags?.ossianGreyDefeated ||
            (state.player?.badges?.crests?.length || 0) > 0
        );
      }
      return false;
    },
    moveTo: (state, destId) => {
      const events = [];
      const origin = state.player.location;
      // Real world graph is hollowbrook <-> lodge <-> millers-road <-> stonebridge
      // <-> fenwick-forest <-> marshgate <-> thornwilds <-> thornbury,
      // with bramble-farm branching off millers-road.
      // If moving directly from hollowbrook to millers-road (or vice versa), step cleanly via lodge.
      if (state.player.location === 'hollowbrook' && destId === 'millers-road') {
        const step1 = mod.moveTo(state, 'lodge', { engine });
        if (!step1.ok) return step1;
        const step2 = mod.moveTo(state, 'millers-road', { engine });
        if (step2.ok) state.flags.roadStep = 1;
        return { ok: step2.ok, events: [...(step2.events || [])] };
      }
      const res = mod.moveTo(state, destId, { engine });
      if (res.ok) {
        if (destId === 'hollowbrook') {
          state.flags.lastSafeTown = 'hollowbrook';
          state.flags.roadStep = 0;
        } else if (destId === 'stonebridge') {
          state.flags.lastSafeTown = 'stonebridge';
          state.flags.roadStep = ROAD_LENGTH;
        } else if (destId === 'marshgate') {
          state.flags.lastSafeTown = 'marshgate';
          state.flags.roadStep = ROAD_LENGTH;
        } else if (destId === 'thornbury') {
          state.flags.lastSafeTown = 'thornbury';
          state.flags.roadStep = ROAD_LENGTH;
        } else if (destId === 'millers-road') {
          // Stepping back east from Bramble Farm rejoins the road midway, so
          // the current road position is kept rather than reset to an end.
          if (origin !== 'bramble-farm') {
            state.flags.roadStep = state.flags.lastSafeTown === 'stonebridge' ? ROAD_LENGTH - 1 : 1;
          }
        } else if (destId === 'fenwick-forest') {
          state.flags.roadStep = origin === 'marshgate' ? ROAD_LENGTH - 1 : 1;
        } else if (destId === 'thornwilds') {
          state.flags.roadStep = origin === 'thornbury' ? ROAD_LENGTH - 1 : 1;
        }
      }
      events.push(...(res.events || []));
      return { ok: res.ok, events };
    },
    restAtHome: (state) => {
      const res = mod.restAtHome(state, { engine });
      if (res.ok) state.flags.lastSafeTown = 'hollowbrook';
      return res;
    },
    visitHealer: (state, townId) => {
      const targetTown = townId || state.player.location;
      const res =
        targetTown === 'hollowbrook'
          ? mod.visitVillageHealer(state, { engine })
          : mod.visitHealersHall(state, { engine });
      if (res.ok) state.flags.lastSafeTown = targetTown;
      return res;
    },
    runLodgeTutorial: (state) => mod.runLodgeTutorial(state, { engine }),
    chooseStarter: (state, speciesId) => {
      const res = mod.chooseStarter(state, speciesId, { engine });
      if (res.ok) {
        state.flags.hasStarter = true;
        state.flags.starterChosen = true;
      }
      return res;
    },
    walkRoadStep: (state, direction, rng) => {
      const r = normalizeRng(rng);
      const rngFn = () => r.next();
      const loc = state.player.location;

      if (loc === 'hollowbrook' || loc === 'lodge') {
        if (loc === 'hollowbrook') {
          if (!state.flags?.starterChosen && !state.flags?.hasStarter && state.party.length === 0) {
            return {
              moved: false,
              encounter: null,
              arrivedTown: null,
              events: [
                {
                  type: 'warning',
                  text: "You cannot walk The Miller's Road without a bound partner; visit the Royal Bestiarist's Lodge first.",
                },
              ],
            };
          }
          mod.moveTo(state, 'lodge', { engine });
        }
        const enterRes = mod.moveTo(state, 'millers-road', { engine });
        if (!enterRes.ok) {
          return { moved: false, encounter: null, arrivedTown: null, events: enterRes.events || [] };
        }
        state.flags.roadStep = 1;
        const stepRes = mod.walkStep(state, { engine, rng: rngFn });
        return {
          moved: true,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: [...(enterRes.events || []), ...(stepRes.events || [])],
        };
      }

      if (loc === 'stonebridge') {
        const destZone = direction === 'north' ? 'fenwick-forest' : 'millers-road';
        const enterRes = mod.moveTo(state, destZone, { engine });
        if (!enterRes.ok) {
          return { moved: false, encounter: null, arrivedTown: null, events: enterRes.events || [] };
        }
        state.flags.roadStep = destZone === 'fenwick-forest' ? 1 : ROAD_LENGTH - 1;
        const stepRes = mod.walkStep(state, { engine, rng: rngFn });
        return {
          moved: true,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: [...(enterRes.events || []), ...(stepRes.events || [])],
        };
      }

      if (loc === 'marshgate') {
        const destZone = direction === 'north' ? 'thornwilds' : 'fenwick-forest';
        const enterRes = mod.moveTo(state, destZone, { engine });
        if (!enterRes.ok) {
          return { moved: false, encounter: null, arrivedTown: null, events: enterRes.events || [] };
        }
        state.flags.roadStep = destZone === 'thornwilds' ? 1 : ROAD_LENGTH - 1;
        const stepRes = mod.walkStep(state, { engine, rng: rngFn });
        return {
          moved: true,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: [...(enterRes.events || []), ...(stepRes.events || [])],
        };
      }

      if (loc === 'thornbury') {
        const enterRes = mod.moveTo(state, 'thornwilds', { engine });
        if (!enterRes.ok) {
          return { moved: false, encounter: null, arrivedTown: null, events: enterRes.events || [] };
        }
        state.flags.roadStep = ROAD_LENGTH - 1;
        const stepRes = mod.walkStep(state, { engine, rng: rngFn });
        return {
          moved: true,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: [...(enterRes.events || []), ...(stepRes.events || [])],
        };
      }

      // Already in a danger zone (millers-road, fenwick-forest, thornwilds)
      if (direction === 'patrol') {
        const stepRes = mod.walkStep(state, { engine, rng: rngFn, forceEncounter: true });
        return {
          moved: stepRes.ok,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: stepRes.events || [],
        };
      }

      const ZONE_ROUTES = {
        'millers-road': {
          name: "The Miller's Road",
          northTown: 'stonebridge',
          northLabel: 'Stonebridge',
          southTown: 'hollowbrook',
          southLabel: 'Hollowbrook',
        },
        'fenwick-forest': {
          name: 'Fenwick Forest',
          northTown: 'marshgate',
          northLabel: 'Marshgate',
          southTown: 'stonebridge',
          southLabel: 'Stonebridge',
        },
        thornwilds: {
          name: 'The Thornwilds',
          northTown: 'thornbury',
          northLabel: 'Thornbury',
          southTown: 'marshgate',
          southLabel: 'Marshgate',
        },
      };
      const route = ZONE_ROUTES[loc] || ZONE_ROUTES['millers-road'];

      if (direction === 'north') {
        const nextStep = (state.flags.roadStep || 1) + 1;
        if (nextStep >= ROAD_LENGTH) {
          const arr = mod.moveTo(state, route.northTown, { engine });
          if (arr.ok) {
            state.flags.roadStep = ROAD_LENGTH;
            state.flags.lastSafeTown = route.northTown;
          }
          return { moved: arr.ok, encounter: null, arrivedTown: arr.ok ? route.northTown : null, events: arr.events || [] };
        }
        state.flags.roadStep = nextStep;
        const stepRes = mod.walkStep(state, { engine, rng: rngFn });
        return {
          moved: stepRes.ok,
          encounter: stepRes.encountered ? stepRes.encounter : null,
          arrivedTown: null,
          events: [
            { type: 'narration', text: `You stride north along ${route.name}, milepost ${nextStep} of ${ROAD_LENGTH} toward ${route.northLabel}.` },
            ...(stepRes.events || []),
          ],
        };
      }

      // south
      const prevStep = (state.flags.roadStep || 1) - 1;
      if (prevStep <= 0) {
        if (loc === 'millers-road') {
          const arrLodge = mod.moveTo(state, 'lodge', { engine });
          const arrHome = mod.moveTo(state, 'hollowbrook', { engine });
          if (arrHome.ok) {
            state.flags.roadStep = 0;
            state.flags.lastSafeTown = 'hollowbrook';
          }
          return {
            moved: arrHome.ok,
            encounter: null,
            arrivedTown: arrHome.ok ? 'hollowbrook' : null,
            events: arrHome.ok ? arrHome.events : arrLodge.events || [],
          };
        }
        const arrSouth = mod.moveTo(state, route.southTown, { engine });
        if (arrSouth.ok) {
          state.flags.roadStep = 0;
          state.flags.lastSafeTown = route.southTown;
        }
        return {
          moved: arrSouth.ok,
          encounter: null,
          arrivedTown: arrSouth.ok ? route.southTown : null,
          events: arrSouth.events || [],
        };
      }
      state.flags.roadStep = prevStep;
      const stepRes = mod.walkStep(state, { engine, rng: rngFn });
      return {
        moved: stepRes.ok,
        encounter: stepRes.encountered ? stepRes.encounter : null,
        arrivedTown: null,
        events: [
          { type: 'narration', text: `You stride south along ${route.name}, milepost ${prevStep} of ${ROAD_LENGTH} toward ${route.southLabel}.` },
          ...(stepRes.events || []),
        ],
      };
    },
    buyFromMarket: (state, itemId) => mod.buyItem(state, itemId, 1, { engine }),
    useSalve: (state, partyIndex) =>
      typeof mod.useSalve === 'function'
        ? mod.useSalve(state, partyIndex, { engine })
        : { ok: false, events: [] },
    visitReedCuttersGuild: (state) =>
      typeof mod.visitReedCuttersGuild === 'function'
        ? mod.visitReedCuttersGuild(state, { engine })
        : { ok: false, events: [] },
    challengeWarden: (state, wardenId = null) => {
      const res = mod.challengeWarden(state, { engine, ...(wardenId ? { wardenId } : {}) });
      if (!res.ok || !res.encounter) {
        return { ok: false, encounter: null, events: res.events || [] };
      }
      const resolvedId = res.encounter.wardenId || wardenId || 'ossian-grey';
      const meta = mod.WARDENS?.[resolvedId] || wardenMeta;
      const enemyTeam =
        resolvedId === 'ossian-grey'
          ? wardenTeamSpec.map((t) => engine.createMonster(t.speciesId, t.level, 'iron'))
          : null;
      return {
        ok: true,
        encounter: {
          ...res.encounter,
          enemyTeam,
          battleOptions: {
            ...(res.encounter.battleOptions || {}),
            canFlee: false,
            canSeal: false,
            isWarden: true,
            wardenId: resolvedId,
            wardenName: `Warden ${meta.name || 'Ossian Grey'}`,
          },
        },
        events: res.events || [],
      };
    },
    depositToStorage: (state, partyIndex) => mod.depositToStorage(state, partyIndex, { engine }),
    withdrawFromStorage: (state, storageIndex) => mod.withdrawFromStorage(state, storageIndex, { engine }),
    swapWithStorage: (state, partyIndex, storageIndex) =>
      partyIndex === -1
        ? mod.withdrawFromStorage(state, storageIndex, { engine })
        : mod.swapPartyAndStorage(state, partyIndex, storageIndex, { engine }),
  };
}

function wrapBattle(mod, engine) {
  const isReal = Boolean(mod && typeof mod.createBattle === 'function');

  if (!isReal) {
    return {
      isReal: false,
      startBattle: (state, enemyTeam, options = {}, rng) => {
        const r = normalizeRng(rng);
        const session = battleStub.createBattleSession(state, enemyTeam, options, engine, r);
        return {
          initialEvents: session.initialEvents,
          getView: () => {
            const pMon = state.party[session.playerIndex] || null;
            const eMon = session.enemyTeam[session.enemyIndex] || null;
            return {
              turn: session.turn,
              isWarden: session.options.isWarden,
              wardenName: session.options.warden?.name || (session.options.isWarden ? 'Warden Ossian Grey' : null),
              canFlee: session.options.canFlee,
              canSeal: session.options.canSeal,
              needsSwap: false,
              isOver: session.finished,
              result: session.result,
              activePartyIndex: session.playerIndex,
              enemiesRemaining: session.enemyTeam.filter((m) => m.hp > 0).length,
              player: pMon
                ? {
                    ...pMon,
                    name:
                      typeof pMon.nickname === 'string' && pMon.nickname.trim()
                        ? pMon.nickname.trim()
                        : engine.getSpecies(pMon.speciesId)?.name || pMon.speciesId,
                    types: engine.getSpecies(pMon.speciesId)?.types || ['Normal'],
                    maxHp: engine.getMaxHp(pMon),
                    moves: engine.getMovesForMonster(pMon),
                  }
                : null,
              enemy: eMon
                ? {
                    ...eMon,
                    name: engine.getSpecies(eMon.speciesId)?.name || eMon.speciesId,
                    types: engine.getSpecies(eMon.speciesId)?.types || ['Normal'],
                    maxHp: engine.getMaxHp(eMon),
                  }
                : null,
              party: state.party.map((m, idx) => ({
                index: idx,
                speciesId: m.speciesId,
                name:
                  typeof m.nickname === 'string' && m.nickname.trim()
                    ? m.nickname.trim()
                    : engine.getSpecies(m.speciesId)?.name || m.speciesId,
                level: m.level,
                hp: m.hp,
                maxHp: engine.getMaxHp(m),
                status: m.status || null,
                active: idx === session.playerIndex,
              })),
            };
          },
          step: (action) => battleStub.stepBattleTurn(session, action),
        };
      },
      runBattle: (state, enemyTeam, options = {}, rng) =>
        battleStub.runBattle(state, enemyTeam, options, engine, normalizeRng(rng)),
    };
  }

  // Real ../battle/index.js adapter
  return {
    isReal: true,
    startBattle: (state, enemyTeam, options = {}, rng) => {
      const r = normalizeRng(rng);
      const teamToUse =
        Array.isArray(enemyTeam) && enemyTeam.length > 0
          ? enemyTeam
          : options.isWarden && typeof mod.createWardenTeam === 'function'
            ? mod.createWardenTeam(options.wardenId || 'ossian-grey', engine)
            : enemyTeam;
      const session = mod.createBattle(state, teamToUse, {
        ...options,
        engine,
        rng: () => r.next(),
      });
      const initialEvents = session.start() || [];
      return {
        initialEvents,
        getView: () => session.getView(),
        step: (action) => {
          const turnEvents = session.step(action) || [];
          const view = session.getView();
          const allTurnEvents = [...turnEvents];
          if (view.isOver && view.result === 'loss' && typeof mod.applyWhiteoutPenalty === 'function') {
            const safeTown = state.flags?.lastSafeTown || 'hollowbrook';
            const penalty = mod.applyWhiteoutPenalty(state, safeTown, { engine });
            if (penalty?.events) allTurnEvents.push(...penalty.events);
            state.flags.roadStep = safeTown === 'hollowbrook' ? 0 : 4;
          }
          if (view.isOver && view.result === 'win' && options.isWarden) {
            const wid = options.wardenId || 'ossian-grey';
            if (wid === 'maudlin-pyke') {
              state.flags.wardenMarshgateDefeated = true;
              state.flags.wardenPykeDefeated = true;
            } else if (wid === 'cassian-vole') {
              state.flags.wardenThornburyDefeated = true;
              state.flags.wardenVoleDefeated = true;
            } else {
              state.flags.wardenStonebridgeDefeated = true;
              state.flags.wardenOssianDefeated = true;
            }
          }
          return {
            finished: view.isOver,
            result: view.result,
            events: allTurnEvents,
          };
        },
      };
    },
    runBattle: (state, enemyTeam, options = {}, rng) => {
      const r = normalizeRng(rng);
      const res = mod.runBattle(state, enemyTeam, {
        ...options,
        engine,
        rng: () => r.next(),
      });
      if (res.result === 'loss' && typeof mod.applyWhiteoutPenalty === 'function') {
        const safeTown = state.flags?.lastSafeTown || 'hollowbrook';
        const penalty = mod.applyWhiteoutPenalty(state, safeTown, { engine });
        if (penalty?.events) res.events.push(...penalty.events);
      }
      return res;
    },
  };
}

async function loadAdapters({ forceStubs = false } = {}) {
  if (forceStubs) {
    const engine = wrapEngine(null, null);
    const world = wrapWorld(null, engine);
    const battle = wrapBattle(null, engine);
    return {
      engine,
      world,
      battle,
      sources: {
        engine: 'stub',
        world: 'stub',
        battle: 'stub',
      },
    };
  }

  const [engTry, engDataTry, worldTry, battleTry] = await Promise.all([
    tryImport(['../engine/index.js']),
    tryImport(['../engine/data.js']),
    tryImport(['../world/index.js']),
    tryImport(['../battle/index.js']),
  ]);

  const engine = wrapEngine(engTry.mod, engDataTry.mod);
  const world = wrapWorld(worldTry.mod, engine);
  const battle = wrapBattle(battleTry.mod, engine);

  return {
    engine,
    world,
    battle,
    sources: {
      engine: engTry.mod ? engTry.path : engDataTry.mod ? `${engDataTry.path} + stub` : 'stub',
      world: world.isReal ? worldTry.path : 'stub',
      battle: battle.isReal ? battleTry.path : 'stub',
    },
  };
}

__exports.loadAdapters = loadAdapters;

});

__define("ui/app.js", function (__exports, __require, __dynImport) {
// Browser Shell & Keyboard-First DOM Binding for SEALBOUND (Chunk 4).
// Pure ES module, zero external dependencies.

const { loadAdapters } = __require("ui/adapters.js");
const { SoundEngine, MOVE_SOUNDS } = __require("ui/sound.js");
const { MusicEngine } = __require("ui/music.js");
const { getSprite } = __require("ui/sprites.js");
const { getScene } = __require("ui/scenes.js");
const { NarrationBus } = __require("ui/narration.js");
const { GameController } = __require("ui/game-controller.js");

function createEl(doc, tag, className = '', text = null) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== null) el.textContent = text;
  return el;
}

function createMemoryStorageFallback() {
  const map = new Map();
  return {
    __sealboundSessionOnly: true,
    isMemoryFallback: true,
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
  };
}

function isSessionOnlyStorage(storage) {
  if (!storage) return true;
  if (storage.__sealboundSessionOnly || storage.isMemoryFallback) return true;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage && storage === globalThis.localStorage) {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

// Resolve a storage backend without ever letting a restricted frame kill
// the boot: merely reading globalThis.localStorage can throw a
// SecurityError in sandboxed or in-app browsers, and a writable-looking
// localStorage can still refuse every write. Probe the candidate with a
// real write/remove; if anything throws, fall back to an in-memory store
// so saves still work for the life of this open page (Continue after
// returning to the title included), and the title screen's save-file
// download/import remains the way to carry a chronicle between opens.
function resolveSafeStorage(candidate = null) {
  let candidateStorage = candidate;
  if (!candidateStorage) {
    try {
      candidateStorage = globalThis.localStorage;
    } catch {
      candidateStorage = null;
    }
  }
  if (candidateStorage) {
    try {
      const probeKey = '__sealbound_storage_probe__';
      candidateStorage.setItem(probeKey, '1');
      candidateStorage.removeItem(probeKey);
      return candidateStorage;
    } catch {
      // Fall through to the in-memory store.
    }
  }
  return createMemoryStorageFallback();
}

async function initApp({
  doc = globalThis.document,
  win = globalThis.window,
  storage = null,
  forceStubs = false,
  rng = null,
} = {}) {
  const safeStorage = resolveSafeStorage(storage);
  const adapters = await loadAdapters({ forceStubs });
  const sound = new SoundEngine(safeStorage);
  const music = new MusicEngine(sound);
  const narration = new NarrationBus(sound);
  const controller = new GameController({
    engine: adapters.engine,
    world: adapters.world,
    battle: adapters.battle,
    narration,
    sound,
    storage: safeStorage,
    rng,
    sources: adapters.sources,
  });

  if (!doc) {
    return { controller, narration, sound, adapters };
  }

  const els = {
    titleScreen: doc.getElementById('title-screen'),
    gameScreen: doc.getElementById('game-screen'),
    nameInput: doc.getElementById('player-name-input'),
    btnNewGame: doc.getElementById('btn-new-game'),
    btnContinue: doc.getElementById('btn-continue-game'),
    btnContinueDesc: doc.getElementById('btn-continue-desc'),
    titleStatus: doc.getElementById('title-status'),
    btnExportSave: doc.getElementById('btn-export-save'),
    btnImportSave: doc.getElementById('btn-import-save'),
    btnCopySave: doc.getElementById('btn-copy-save'),
    btnPasteSave: doc.getElementById('btn-paste-save'),
    titleStorageWarning: doc.getElementById('title-storage-warning'),
    titleSaveTextPanel: doc.getElementById('title-save-text-panel'),
    titleSaveTextArea: doc.getElementById('title-save-text-area'),
    titleSaveTextLabel: doc.getElementById('title-save-text-label'),
    btnTitlePasteConfirm: doc.getElementById('btn-title-paste-confirm'),
    btnTitleContinueAfterImport: doc.getElementById('btn-title-continue-after-import'),
    btnTitleSaveTextClose: doc.getElementById('btn-title-save-text-close'),
    importSaveFile: doc.getElementById('import-save-file'),
    btnTitleMute: doc.getElementById('btn-title-mute'),
    narrationLog: doc.getElementById('narration-log'),
    narrationCount: doc.getElementById('narration-count'),
    narrationLive: doc.getElementById('narration-live'),
    tabBar: doc.getElementById('tab-bar'),
    tabMonsters: doc.getElementById('tab-monsters'),
    tabItems: doc.getElementById('tab-items'),
    tabProfile: doc.getElementById('tab-profile'),
    tabTravel: doc.getElementById('tab-travel'),
    battleTicker: doc.getElementById('battle-ticker'),
    sceneStage: doc.getElementById('scene-stage'),
    battleStatus: doc.getElementById('battle-status'),
    endingPanel: doc.getElementById('demo-ending'),
    endingHeading: doc.getElementById('demo-ending-heading'),
    endingBody: doc.getElementById('demo-ending-body'),
    endingStats: doc.getElementById('demo-ending-stats'),
    btnEndingExplore: doc.getElementById('btn-ending-explore'),
    btnEndingTitle: doc.getElementById('btn-ending-title'),
    battleStage: doc.getElementById('battle-stage'),
    enemySprite: doc.getElementById('enemy-sprite'),
    playerSprite: doc.getElementById('player-sprite'),
    enemyPlateText: doc.getElementById('enemy-plate-text'),
    playerPlateText: doc.getElementById('player-plate-text'),
    enemyHpFill: doc.getElementById('enemy-hp-fill'),
    playerHpFill: doc.getElementById('player-hp-fill'),
    controlsHeading: doc.getElementById('controls-heading'),
    controlsList: doc.getElementById('controls-list'),
    partyList: doc.getElementById('party-list'),
    statusPanel: doc.getElementById('party-status'),
    statusHeading: doc.getElementById('party-status-heading'),
    statusBody: doc.getElementById('party-status-body'),
    btnStatusClose: doc.getElementById('btn-status-close'),
    btnStatusName: doc.getElementById('btn-status-name'),
    btnStatusClear: doc.getElementById('btn-status-clear'),
    btnStatusRepeat: doc.getElementById('btn-status-repeat'),
    btnStatusBack: doc.getElementById('btn-status-back'),
    namingForm: doc.getElementById('naming-form'),
    nicknameLabel: doc.getElementById('nickname-label'),
    nicknameInput: doc.getElementById('nickname-input'),
    btnNameConfirm: doc.getElementById('btn-name-confirm'),
    btnNameCancel: doc.getElementById('btn-name-cancel'),
    storageMeta: doc.getElementById('storage-meta'),
    purseList: doc.getElementById('purse-list'),
    playerMeta: doc.getElementById('player-meta'),
    bestiaryCounts: doc.getElementById('bestiary-counts'),
    bestiaryPage: doc.getElementById('bestiary-page'),
    bestiaryList: doc.getElementById('bestiary-list'),
  };

  let lastActionSignature = '';

  function syncMuteButtons() {
    const muted = sound.isMuted();
    const label = muted ? 'Sound: Muted (M)' : 'Sound: On (M)';
    for (const btn of [els.btnTitleMute]) {
      if (!btn) continue;
      btn.textContent = label;
      btn.setAttribute('aria-pressed', String(muted));
    }
  }

  function clearNarrationLog() {
    if (!els.narrationLog) return;
    clearChildren(els.narrationLog);
    if (typeof els.narrationLog.scrollTop === 'number') {
      els.narrationLog.scrollTop = 0;
    }
    if (els.narrationCount) {
      els.narrationCount.textContent = '0 lines';
    }
  }

  // Combat sounds (Nick's order, Dec 26, 2026): battle narration entries
  // are typed, so the impact sound resolves from the move + its outcome —
  // the move's own recording on a hit, heavy on super-effective, the
  // critical sting on a crit, a whoosh on a miss, a body-fall on a faint.
  let pendingMove = null;
  let pendingCrit = false;
  let pendingSuper = false;
  let pendingResist = false;
  function combatSound(entry) {
    if (!entry || typeof entry.type !== 'string') return;
    switch (entry.type) {
      case 'move_use': {
        const name = Object.keys(MOVE_SOUNDS).find((n) => entry.text.includes(n));
        if (!name) break;
        const spec = MOVE_SOUNDS[name];
        if (spec.status) {
          sound.playCombat(spec.file, spec.gain ?? 0.9);
          pendingMove = null;
        } else {
          pendingMove = name;
          pendingCrit = false;
          pendingSuper = false;
          pendingResist = false;
        }
        break;
      }
      case 'critical_hit':
        pendingCrit = true;
        break;
      case 'type_super':
        pendingSuper = true;
        break;
      case 'type_resist':
        pendingResist = true;
        break;
      case 'move_miss':
        sound.playCombat('sword-whoosh', 0.8);
        pendingMove = null;
        break;
      case 'type_immune':
        sound.playCombat('shield-block', 0.4);
        pendingMove = null;
        break;
      case 'damage':
        if (pendingMove) {
          sound.playImpact(pendingMove, {
            crit: pendingCrit,
            sup: pendingSuper,
            resist: pendingResist,
          });
        }
        pendingMove = null;
        break;
      case 'enemy_faint':
      case 'player_faint':
        sound.playCombat('body-fall', 0.9);
        break;
      case 'seal_throw':
        sound.playCombat('shuriken-throw', 0.8);
        break;
      case 'seal_crack':
        sound.playCombat('rock-hit', 0.7);
        break;
      default:
        break;
    }
  }

  // The battle ticker (Nick's screen law, Dec 26, 2026): while a battle
  // is live, the battle screen shows only the last two things that
  // happened. The ticker is rebuilt from the narration entries — during
  // a battle every new entry is a battle event (or a system line spoken
  // mid-fight), so the last two entries are the last two happenings.
  // Older lines leave the screen; the Chronicle in the profile keeps
  // the whole history, and the live region speaks every line as before.
  function updateBattleTicker() {
    if (!els.battleTicker) return;
    clearChildren(els.battleTicker);
    if (!controller.battleSession) return;
    const entries = narration.getEntries().slice(-2);
    for (const entry of entries) {
      els.battleTicker.appendChild(createEl(doc, 'p', 'ticker-line', entry.text));
    }
  }

  function appendNarrationEntry(entry) {
    combatSound(entry);
    if (els.narrationLog) {
      const p = createEl(doc, 'p', `log-entry type-${entry.type}`, entry.text);
      if (entry && entry.id != null) {
        p.dataset.entryId = String(entry.id);
      }
      els.narrationLog.appendChild(p);
      while (els.narrationLog.children.length > 250) {
        els.narrationLog.removeChild(els.narrationLog.firstChild);
      }
      if (typeof els.narrationLog.scrollTop === 'number' && typeof els.narrationLog.scrollHeight === 'number') {
        els.narrationLog.scrollTop = els.narrationLog.scrollHeight;
      }
      if (els.narrationCount) {
        const count = narration.getEntries().length;
        els.narrationCount.textContent = `${count} line${count === 1 ? '' : 's'}`;
      }
    }
    // Live speech (Nick's screen law): the Chronicle now lives inside
    // the profile, so the lines are spoken through this always-present
    // hidden live region instead. Every entry is mirrored here the
    // moment it happens — the spoken game is word-for-word the game it
    // was when the log stood on the main screen. Only the newest few
    // lines are kept in the region; the Chronicle holds the history.
    // While the game's own voice is on (Tab), the mirror is skipped —
    // the line is spoken by synthesis instead, just below, so the two
    // voices never speak the same line at once.
    if (els.narrationLive && !spokenNarrationOn) {
      const liveLine = createEl(doc, 'p', '', entry.text);
      if (entry && entry.id != null) {
        liveLine.dataset.entryId = String(entry.id);
      }
      els.narrationLive.appendChild(liveLine);
      while (els.narrationLive.children.length > 6) {
        els.narrationLive.removeChild(els.narrationLive.firstChild);
      }
    }
    if (spokenNarrationOn) {
      speakWithGameVoice(entry.text);
    }
    updateBattleTicker();
  }

  // Spoken narration mode (Nick's ruling, Dec 29, 2026): the game's
  // voice has always been the player's screen reader, speaking the
  // hidden live region's lines. Tab now offers the other route — the
  // game speaks for itself, voicing each narration line through
  // speech synthesis. While the game's own voice is on, lines are
  // NOT mirrored into the live region, so a player running a screen
  // reader as well never hears double speech; the Chronicle still
  // records every line either way. Tab again hands the telling back
  // to the screen reader and the live region resumes, word for word
  // as it has always worked. The mode starts OFF — the screen-reader
  // route is the default — and lasts for the session only; it is
  // never written to the save.
  let spokenNarrationOn = false;

  function speechSynth() {
    if (!win || (typeof win !== 'object' && typeof win !== 'function')) return null;
    const synth = win.speechSynthesis;
    if (!synth || typeof synth.speak !== 'function') return null;
    if (typeof win.SpeechSynthesisUtterance !== 'function') return null;
    return synth;
  }

  function speakWithGameVoice(text) {
    if (!spokenNarrationOn) return false;
    const synth = speechSynth();
    if (!synth) return false;
    try {
      synth.speak(new win.SpeechSynthesisUtterance(text));
      return true;
    } catch {
      return false;
    }
  }

  function cancelGameVoice() {
    const synth = speechSynth();
    if (!synth || typeof synth.cancel !== 'function') return;
    try {
      synth.cancel();
    } catch {
      // Best effort: a voice that will not stop is left to finish.
    }
  }

  // The mode switch announces itself through whichever channel is
  // active AFTER the switch: turning the game's voice on is spoken
  // by that voice; turning it off is spoken by the screen reader
  // through the live region. If this machine has no synthesis voice
  // to lend, the mode refuses to arm — the live region is never
  // muted into silence.
  function toggleSpokenNarration() {
    if (!spokenNarrationOn && !speechSynth()) {
      narration.emit({
        type: 'system',
        text: 'This machine has no voice of its own to lend, so your screen reader keeps the telling.',
      });
      render(controller.getSnapshot());
      return;
    }
    spokenNarrationOn = !spokenNarrationOn;
    if (!spokenNarrationOn) cancelGameVoice();
    narration.emit({
      type: 'system',
      text: spokenNarrationOn
        ? 'The game speaks for itself now. Press Tab again to hand the telling back to your screen reader.'
        : 'Your screen reader has the telling again. Press Tab if you want the game to speak for itself.',
    });
    // Lines spoken from a key press belong to the scene on screen
    // right now; the render pins the speech-queue boundary past
    // them, so a scene change that follows cannot mistake them for
    // the new scene's own opening lines and keep them alive in it.
    render(controller.getSnapshot());
  }

  // The game's own voice obeys the same scene discipline as the live
  // region: when the scene changes, synthesis still queued from the
  // old scene is dropped, and only the lines the boundary keeps —
  // the ones the scene-changing action itself just said — are
  // spoken again in the new scene.
  function flushGameVoiceQueue() {
    cancelGameVoice();
    for (const entry of narration.getEntries()) {
      if (entry.id > liveSceneBoundaryId) {
        speakWithGameVoice(entry.text);
      }
    }
  }

  // Scene-change speech discipline (Dec 29, 2026): a screen reader
  // speaks the live region's lines in the order they arrive, so lines
  // queued under one scene kept talking into the next — a finished
  // battle still narrating itself over the town, a shop's chatter
  // following the player onto the road. The bus keeps every line (the
  // Chronicle is untouched); what changes is the live region: when the
  // scene signature changes, lines that were already on the region
  // under the old scene are removed before the new scene's lines are
  // heard, so stale speech is cancelled instead of spilling over.
  // Lines emitted by the very action that changed the scene (the
  // outcome of a flee, the words of arrival) carry newer entry ids
  // than the boundary and are kept — they belong to the new scene.
  let liveSceneSig = null;
  let liveSceneBoundaryId = 0;

  function sceneSignatureFor(snap) {
    if (!snap || snap.screen === 'title') return 'title';
    if (snap.battle) return 'battle';
    return `field|${snap.location?.id || ''}|${snap.subview || 'main'}`;
  }

  function flushStaleLiveSpeech(snap) {
    const sig = sceneSignatureFor(snap);
    if (liveSceneSig === null) {
      liveSceneSig = sig;
      const last = narration.getLast();
      liveSceneBoundaryId = last && typeof last.id === 'number' ? last.id : 0;
      return;
    }
    if (sig !== liveSceneSig) {
      if (els.narrationLive) {
        for (const child of Array.from(els.narrationLive.children)) {
          const id = Number(child.dataset?.entryId || 0);
          if (id <= liveSceneBoundaryId) {
            els.narrationLive.removeChild(child);
          }
        }
      }
      if (spokenNarrationOn) {
        flushGameVoiceQueue();
      }
      liveSceneSig = sig;
    }
    const last = narration.getLast();
    if (last && typeof last.id === 'number') {
      liveSceneBoundaryId = last.id;
    }
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function controlsTitleFor(snap) {
    if (snap.battle) {
      if (snap.subview === 'battle_moves') return 'Battle — Choose a Move';
      if (snap.subview === 'battle_seals') return 'Battle — Choose a Seal';
      if (snap.subview === 'battle_swap') {
        return snap.battle.needsSwap ? 'Battle — Choose Your Next Monster' : 'Battle — Switch Monster';
      }
      return snap.battle.isWarden
        ? `Warden Trial — ${snap.battle.wardenName || 'Warden Ossian Grey'}`
        : 'Wild Encounter — Choose Your Action';
    }
    if (snap.subview === 'market') return `${snap.location?.name || 'Stonebridge'} — Market Square`;
    if (snap.subview === 'storage') return `${snap.location?.name || 'Town'} — Seal Vault`;
    if (snap.subview === 'storage_swap') return 'Seal Vault — Choose Party Seal to Trade';
    if (snap.subview === 'road_draught') return 'Choose a Monster for a Draught';
    if (snap.subview === 'road_salve') return 'Choose a Monster for an Apothecary Salve';
    return `${snap.location?.name || 'SEALBOUND'} — Choose an Action`;
  }

  function setStageSide(spriteEl, plateEl, fillEl, mon) {
    if (spriteEl) spriteEl.innerHTML = mon ? getSprite(mon.speciesId) || '' : '';
    if (plateEl) plateEl.textContent = mon ? `${mon.name} · Lv ${mon.level} · HP ${mon.hp}/${mon.maxHp}` : '';
    if (fillEl && mon) {
      const pct = Math.max(0, Math.min(100, Math.round((mon.hp / mon.maxHp) * 100)));
      fillEl.style.width = `${pct}%`;
      fillEl.className = `hp-fill${pct <= 25 ? ' hp-low' : pct <= 50 ? ' hp-mid' : ''}`;
    }
  }

  // Sprite life (Nick's order, Dec 26, 2026): each creature enters with
  // its own cry, lunges when it lands a hit, flashes when hurt, and sinks
  // when it faints. Driven by snapshot diffs — who is out, and whose HP
  // just fell. All cosmetic; the narration carries the facts.
  const stageState = { enemyKey: null, playerKey: null, enemyHp: null, playerHp: null };

  function animateSprite(el, keyframes, options) {
    if (!el || typeof el.animate !== 'function') return;
    try {
      el.animate(keyframes, options);
    } catch {
      // Headless / restricted environments: animation is a no-op.
    }
  }

  function clearSpriteFx(el) {
    if (!el) return;
    if (typeof el.getAnimations === 'function') {
      for (const a of el.getAnimations()) a.cancel();
    }
    el.style.opacity = '';
  }

  function renderBattleHud(snap) {
    if (!els.battleStatus) return;
    if (!snap.battle) {
      els.battleStatus.hidden = true;
      stageState.enemyKey = null;
      stageState.playerKey = null;
      stageState.enemyHp = null;
      stageState.playerHp = null;
      sound.stopLowHpBeep();
      return;
    }
    els.battleStatus.hidden = false;
    const { player, enemy, enemiesRemaining, isWarden, wardenName } = snap.battle;

    // Low-HP warning beep: below 15% of our monster's max health.
    if (player && player.maxHp) {
      const frac = player.hp / player.maxHp;
      if (frac > 0 && frac < 0.15) sound.startLowHpBeep();
      else sound.stopLowHpBeep();
    }

    // Visual stage (sighted mirror): enemy top-right, ours bottom-left.
    setStageSide(els.enemySprite, els.enemyPlateText, els.enemyHpFill, enemy);
    setStageSide(els.playerSprite, els.playerPlateText, els.playerHpFill, player);

    const enemyKey = enemy ? `${snap.battle.enemyIndex}:${enemy.speciesId}` : null;
    const playerKey = player ? `${snap.battle.activePartyIndex}:${player.speciesId}` : null;

    if (enemy && enemyKey !== stageState.enemyKey) {
      clearSpriteFx(els.enemySprite);
      animateSprite(els.enemySprite, [
        { transform: 'translateX(30px)', opacity: '0.2' },
        { transform: 'translateX(0)', opacity: '1' },
      ], { duration: 320, easing: 'ease-out' });
      sound.playCry(enemy.speciesId);
      stageState.enemyHp = enemy.hp;
    }
    if (player && playerKey !== stageState.playerKey) {
      clearSpriteFx(els.playerSprite);
      animateSprite(els.playerSprite, [
        { transform: 'translateX(-30px)', opacity: '0.2' },
        { transform: 'translateX(0)', opacity: '1' },
      ], { duration: 320, easing: 'ease-out' });
      sound.playCry(player.speciesId);
      stageState.playerHp = player.hp;
    }

    if (enemy && stageState.enemyHp !== null && enemy.hp < stageState.enemyHp) {
      // Enemy took a hit: ours lunges, the enemy flashes and shudders.
      animateSprite(els.playerSprite, [
        { transform: 'translate(0, 0)' },
        { transform: 'translate(16px, -8px)', offset: 0.35 },
        { transform: 'translate(0, 0)' },
      ], { duration: 300, easing: 'ease-in-out' });
      animateSprite(els.enemySprite, [
        { opacity: '1' }, { opacity: '0.25' }, { opacity: '1' },
        { opacity: '0.35' }, { opacity: '1' },
      ], { duration: 320 });
      if (enemy.hp <= 0) {
        animateSprite(els.enemySprite, [
          { transform: 'translateY(0)', opacity: '1' },
          { transform: 'translateY(16px)', opacity: '0' },
        ], { duration: 550, delay: 300, easing: 'ease-in', fill: 'forwards' });
      }
      stageState.enemyHp = enemy.hp;
    }
    if (player && stageState.playerHp !== null && player.hp < stageState.playerHp) {
      animateSprite(els.enemySprite, [
        { transform: 'translate(0, 0)' },
        { transform: 'translate(-16px, 8px)', offset: 0.35 },
        { transform: 'translate(0, 0)' },
      ], { duration: 300, easing: 'ease-in-out' });
      animateSprite(els.playerSprite, [
        { opacity: '1' }, { opacity: '0.25' }, { opacity: '1' },
        { opacity: '0.35' }, { opacity: '1' },
      ], { duration: 320 });
      if (player.hp <= 0) {
        animateSprite(els.playerSprite, [
          { transform: 'translateY(0)', opacity: '1' },
          { transform: 'translateY(16px)', opacity: '0' },
        ], { duration: 550, delay: 300, easing: 'ease-in', fill: 'forwards' });
      }
      stageState.playerHp = player.hp;
    }
    stageState.enemyKey = enemyKey;
    stageState.playerKey = playerKey;

    // Nick's screen law: the battle screen carries no text combatant
    // boxes any more — the plates on the stage carry name, level, and
    // hit points, the ticker carries the last two happenings, and
    // everything else about the fight is spoken as it happens.
  }

  // Scene stage (Nick's design, Dec 26, 2026): a hand-drawn backdrop of
  // the current place for sighted and low-vision players — Hollowbrook's
  // broken palisade, the wagon on the Miller's Road, Stonebridge's intact
  // walls. Pure decoration: the stage is aria-hidden, this function never
  // touches the narration bus, and the spoken game is unchanged. During a
  // battle the battle stage governs, so the scene steps aside and
  // returns when the fight ends. The SVG is swapped only when the place
  // actually changes, so re-renders never restart the picture.
  let lastSceneKey = null;
  function renderScene(snap) {
    if (!els.sceneStage) return;
    const placeId = !snap.battle && snap.location ? snap.location.id : null;
    const key = placeId || 'hidden';
    if (key === lastSceneKey) return;
    lastSceneKey = key;
    if (!placeId) {
      els.sceneStage.hidden = true;
      els.sceneStage.innerHTML = '';
      return;
    }
    els.sceneStage.innerHTML = getScene(placeId) || '';
    els.sceneStage.hidden = false;
  }

  // Small className-string helpers (the shell manipulates className
  // directly everywhere; these keep the spotlight code readable).
  function classHas(el, name) {
    return String(el.className || '').split(/\s+/).includes(name);
  }
  function classAdd(el, name) {
    if (!classHas(el, name)) el.className = `${String(el.className || '')} ${name}`.trim();
  }
  function classRemove(el, name) {
    el.className = String(el.className || '')
      .split(/\s+/)
      .filter((c) => c && c !== name)
      .join(' ');
  }

  // Starter spotlight (Nick's order, Dec 26, 2026): at the Lodge, the
  // starter choice under focus or hover stands in a pool of light —
  // the .spotlit button's sprite lifts inside a radial glow (a CSS
  // layer on the aria-hidden sprite span), the other two choices take
  // .spotlight-dimmed, and the room's backdrop dims a step with them.
  // Purely visual: no label, description, or narration line changes,
  // and at rest all three starters stand level and fully visible.
  function setSpotlight(btn) {
    if (!els.controlsList) return;
    for (const child of els.controlsList.children) {
      if (!child.dataset || !String(child.dataset.actionId || '').startsWith('choose_starter:')) continue;
      if (child === btn) {
        classAdd(child, 'spotlit');
        classRemove(child, 'spotlight-dimmed');
      } else {
        classRemove(child, 'spotlit');
        classAdd(child, 'spotlight-dimmed');
      }
    }
    if (els.sceneStage) classAdd(els.sceneStage, 'spotlight-on');
  }

  function clearSpotlight() {
    if (els.controlsList) {
      for (const child of els.controlsList.children) {
        classRemove(child, 'spotlit');
        classRemove(child, 'spotlight-dimmed');
      }
    }
    if (els.sceneStage) classRemove(els.sceneStage, 'spotlight-on');
  }

  // Desktop tab bar (Nick's design, Dec 29, 2026): on a computer the
  // field interface is four tabs — Monsters, Items, Profile, Travel —
  // moved through with the Left and Right Arrow keys. Up and Down
  // browse within the open tab; Enter chooses. Travel sits immediately
  // before Monsters when the cycle wraps, per Nick's placement. The
  // tabs are a lens over the panel area only: switching never touches
  // the controller's state, and every Enter lands on an existing door
  // (the party status popup, the road draught list, the Tamer Menu).
  // Inside a place (market, vault, draught list) the Travel tab owns
  // the panel until the player steps back out. In battle the bar steps
  // aside entirely — only the four battle squares exist. On a phone
  // nothing changes: the bar is hidden in touch layouts (styles.css)
  // and the keyboard layer below never engages without a fine pointer.
  const TAB_ORDER = ['monsters', 'items', 'profile', 'travel'];
  const TAB_HEADINGS = {
    monsters: 'Monsters — Your Party',
    items: 'Items — Seals and Draughts',
    profile: 'Profile — Your Standing',
  };
  let activeTab = 'travel';

  function tabButtonFor(id) {
    if (id === 'monsters') return els.tabMonsters;
    if (id === 'items') return els.tabItems;
    if (id === 'profile') return els.tabProfile;
    if (id === 'travel') return els.tabTravel;
    return null;
  }

  function tabBarEngaged() {
    if (!els.tabBar || els.tabBar.hidden) return false;
    if (win && typeof win.matchMedia === 'function') {
      try {
        return win.matchMedia('(pointer: fine)').matches;
      } catch {
        return true;
      }
    }
    return true;
  }

  function effectiveTab(snap) {
    if (!snap || snap.battle) return null;
    if (snap.subview && snap.subview !== 'main') return 'travel';
    return activeTab;
  }

  function renderTabs(snap) {
    if (!els.tabBar) return;
    const show = Boolean(snap) && snap.screen !== 'title' && !snap.battle;
    els.tabBar.hidden = !show;
    if (!show) return;
    const eff = effectiveTab(snap) || 'travel';
    for (const id of TAB_ORDER) {
      const btn = tabButtonFor(id);
      if (!btn) continue;
      const on = id === eff;
      btn.setAttribute('aria-selected', String(on));
      btn.className = 'tab-btn' + (on ? ' tab-active' : '');
    }
  }

  function switchTab(delta, moveFocus) {
    const idx = TAB_ORDER.indexOf(activeTab);
    activeTab = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length];
    render(controller.getSnapshot());
    if (moveFocus) {
      const btn = tabButtonFor(activeTab);
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
  }

  // Rows for the tab panels, in the same shape as the context actions
  // ({ key, badge, label, desc, disabled, sprite, run }) so one button
  // construction serves both. A row's label and description are its
  // accessible text: browsing onto a row is how its facts are heard,
  // so reference rows are never disabled — a disabled button cannot
  // be focused, and an unfocusable row would be a silent one.
  function tabPanelRows(snap) {
    if (activeTab === 'monsters') {
      if (!snap.party.length) {
        return [
          {
            key: 'monsters-empty',
            badge: '·',
            label: 'No bound monsters yet',
            desc: 'Your party is empty.',
            disabled: false,
            sprite: null,
            run: null,
          },
        ];
      }
      return snap.party.map((mon, idx) => ({
        key: `monsters-${idx}`,
        badge: String(idx + 1),
        label: `${mon.name} (Lv ${mon.level})`,
        desc: `HP ${mon.hp}/${mon.maxHp} · ${mon.types.join('/')} · ${mon.sealTier} seal${
          mon.status ? ` · Status: ${mon.status}` : mon.hp > 0 ? ' · Ready' : ' · Fallen'
        }`,
        disabled: false,
        sprite: null,
        run: () => controller.openPartyStatus(idx),
      }));
    }
    if (activeTab === 'items') {
      const rows = [
        ['Clay Seal', snap.seals?.clay || 0, 'For binding wild monsters.'],
        ['Iron Seal', snap.seals?.iron || 0, 'A stronger binding than clay.'],
        ['Silver Seal', snap.seals?.silver || 0, 'A stronger binding than iron.'],
        ['Sovereign Seal', snap.seals?.sovereign || 0, 'The strongest binding of all.'],
      ].map(([label, count, note]) => ({
        key: `items-${label}`,
        badge: '·',
        label: `${label} — ${count}`,
        desc: note,
        disabled: false,
        sprite: null,
        run: null,
      }));
      const draughts = snap.items?.draught || 0;
      const draughtAction = snap.actions.find((a) => a.id === 'road_draught');
      rows.push({
        key: 'items-draught',
        badge: '·',
        label: `Draught — ${draughts}`,
        desc:
          draughts > 0
            ? draughtAction
              ? 'Restores 25 health. Choose it to pick a monster to mend.'
              : 'Restores 25 health. Draughts are drunk on the road.'
            : 'None in your pouch.',
        disabled: false,
        sprite: null,
        run: draughtAction ? () => controller.invokeAction(draughtAction.id) : null,
      });
      const salves = snap.items?.salve || 0;
      const salveAction = snap.actions.find((a) => a.id === 'road_salve');
      rows.push({
        key: 'items-salve',
        badge: '·',
        label: `Apothecary Salve — ${salves}`,
        desc:
          salves > 0
            ? salveAction
              ? 'Clears poison, paralysis, sleep, frost, or burn. Choose it to pick a monster.'
              : 'Clears poison, paralysis, sleep, frost, or burn when a monster is afflicted.'
            : 'None in your pouch.',
        disabled: false,
        sprite: null,
        run: salveAction ? () => controller.invokeAction(salveAction.id) : null,
      });
      return rows;
    }
    if (activeTab === 'profile') {
      const crestCount = snap.player?.crests?.length || 0;
      const pageCount = snap.player?.pages?.length || 0;
      const boundCount = (snap.party?.length || 0) + (snap.storageCount || 0);
      const openMenuDoor = (btn) => () => {
        if (tamerEls.menu && tamerEls.menu.hidden && els.playerMeta) {
          els.playerMeta.click();
        }
        if (btn && typeof btn.click === 'function') btn.click();
      };
      return [
        {
          key: 'profile-standing',
          badge: '·',
          label: `Tamer ${snap.player?.name || ''}`,
          desc: `${snap.location?.name || ''} · ${snap.player?.coin || 0} coin · ${crestCount} crest${
            crestCount === 1 ? '' : 's'
          } · ${pageCount} torn page${pageCount === 1 ? '' : 's'} · ${boundCount} bound monster${
            boundCount === 1 ? '' : 's'
          }.`,
          disabled: false,
          sprite: null,
          run: () => {
            if (tamerEls.menu && tamerEls.menu.hidden && els.playerMeta) {
              els.playerMeta.click();
            }
          },
        },
        {
          key: 'profile-chronicle',
          badge: '·',
          label: 'Chronicle',
          desc: 'Every line spoken on your journey, kept in order.',
          disabled: false,
          sprite: null,
          run: openMenuDoor(tamerEls.btnChronicle),
        },
        {
          key: 'profile-purse',
          badge: '·',
          label: 'Purse & Seals',
          desc: 'Coin, draughts, seals, crests, and pages.',
          disabled: false,
          sprite: null,
          run: openMenuDoor(tamerEls.btnPurse),
        },
        {
          key: 'profile-bestiary',
          badge: '·',
          label: 'Bestiary',
          desc: 'The monsters you have met, and the pages you carry.',
          disabled: false,
          sprite: null,
          run: openMenuDoor(tamerEls.btnBestiary),
        },
      ];
    }
    return [];
  }

  function renderControls(snap) {
    if (!els.controlsList) return;
    const effTab = effectiveTab(snap);
    const panelMode = Boolean(effTab) && effTab !== 'travel';
    if (els.controlsHeading) {
      els.controlsHeading.textContent = panelMode ? TAB_HEADINGS[effTab] : controlsTitleFor(snap);
    }

    // Battle presentation (Nick's screen law): at the battle root the
    // commands are four large squares along the bottom — label and key
    // only, no descriptions, no other text. A sub-choice (moves, seals,
    // party) replaces the squares in the same bottom area as its own
    // set of large buttons. In town the list is the familiar one.
    const battleRoot = Boolean(snap.battle) && snap.subview === 'battle_root';
    els.controlsList.className =
      'controls-list' + (snap.battle ? (battleRoot ? ' battle-squares' : ' battle-subchoices') : '');

    // The spotlight belongs to the starter choice alone: any render
    // without sprite-carrying actions settles the room back to level.
    if (!snap.actions.some((a) => a.sprite) && els.sceneStage) {
      classRemove(els.sceneStage, 'spotlight-on');
    }

    // One row shape for both contents: the context actions (Travel,
    // and every battle list) and the desktop tab panels.
    const rows = panelMode
      ? tabPanelRows(snap)
      : snap.actions.map((act) => ({
          key: `act-${act.id}`,
          badge: act.key || '·',
          label: act.label,
          desc: act.description,
          disabled: act.disabled,
          sprite: act.sprite || null,
          actionId: act.id,
          actionIndex: act.index,
          run: () => controller.invokeAction(act.id),
        }));

    const activeEl = doc.activeElement;
    const focusWasInControls = Boolean(activeEl && els.controlsList.contains && els.controlsList.contains(activeEl));
    const focusKey = focusWasInControls ? activeEl.dataset?.rowKey || null : null;
    const sig = `${snap.screen}|${snap.subview}|${snap.location?.id}|${effTab || ''}|${rows
      .map((r) => `${r.key}:${r.label}:${r.desc || ''}:${r.disabled}`)
      .join(',')}`;

    // Rebuild only when what the list shows has actually changed
    // (Dec 29, 2026): the list used to be torn down and rebuilt on
    // every render, which destroyed a screen-reader player's place
    // mid-browse — in a fight, every turn landed them back on the
    // first square, hearing only that one described. An unchanged
    // signature leaves the standing buttons, and their focus, alone.
    if (sig === lastActionSignature) return;
    lastActionSignature = sig;

    clearChildren(els.controlsList);
    rows.forEach((row) => {
      const btn = createEl(doc, 'button', battleRoot ? 'action-btn battle-square' : 'action-btn');
      btn.type = 'button';
      btn.disabled = row.disabled;
      btn.dataset.rowKey = row.key;
      if (row.actionId) btn.dataset.actionId = row.actionId;
      if (row.actionIndex != null) btn.dataset.actionIndex = String(row.actionIndex);

      const badge = createEl(doc, 'span', 'key-badge', row.badge);
      badge.setAttribute('aria-hidden', 'true');

      const body = createEl(doc, 'span', 'btn-body');
      body.appendChild(createEl(doc, 'span', 'btn-label', row.label));
      if (row.desc && !battleRoot) {
        body.appendChild(createEl(doc, 'span', 'btn-desc', row.desc));
      }

      btn.appendChild(badge);
      if (row.sprite) {
        // Sighted-only artwork riding with the choice (the Lodge starter
        // selection): pure decoration for eyes — aria-hidden, and it
        // never touches the label, the description, or the narration.
        const art = createEl(doc, 'span', 'btn-sprite');
        art.setAttribute('aria-hidden', 'true');
        art.innerHTML = getSprite(row.sprite) || '';
        btn.appendChild(art);
        // Spotlight follows consideration: keyboard/screen-reader
        // focus and mouse/touch hover both light the starter up.
        btn.addEventListener('focus', () => setSpotlight(btn));
        btn.addEventListener('mouseenter', () => setSpotlight(btn));
        btn.addEventListener('blur', () => clearSpotlight());
        btn.addEventListener('mouseleave', () => {
          if (doc.activeElement !== btn) clearSpotlight();
        });
      }
      btn.appendChild(body);
      if (row.run) {
        btn.addEventListener('click', () => row.run());
      }
      els.controlsList.appendChild(btn);
    });

    if (focusWasInControls) {
      const children = Array.from(els.controlsList.children);
      const target =
        (focusKey && children.find((b) => b.dataset?.rowKey === focusKey && !b.disabled)) ||
        children.find((b) => !b.disabled);
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    }
  }

  // The party strip (Nick's design correction, Dec 26, 2026): the six
  // slots at the bottom of the screen are the party's home, exactly as
  // they were before the status feature — except each carried monster
  // is now a real button. Choosing one summons its status popup; the
  // strip itself never navigates anywhere. Button refs are kept per
  // slot so the popup can hand focus back to the entry that opened it.
  const partySlotButtons = [null, null, null, null, null, null];

  function renderParty(snap) {
    if (!els.partyList) return;
    clearChildren(els.partyList);
    if (els.storageMeta) {
      els.storageMeta.textContent = `Vault: ${snap.storageCount}`;
    }

    for (let i = 0; i < 6; i++) {
      const mon = snap.party[i];
      partySlotButtons[i] = null;
      if (!mon) {
        els.partyList.appendChild(createEl(doc, 'li', 'party-slot party-slot-empty', `Seal ${i + 1}: Empty`));
        continue;
      }
      const li = createEl(doc, 'li', 'party-slot');
      const btn = createEl(doc, 'button', 'party-slot-btn');
      btn.type = 'button';
      btn.dataset.partyIndex = String(i);
      btn.setAttribute('aria-haspopup', 'dialog');

      const top = createEl(doc, 'div', 'party-slot-top');
      top.appendChild(createEl(doc, 'span', '', `${i + 1}. ${mon.name} (Lv ${mon.level})`));
      top.appendChild(createEl(doc, 'span', '', `HP ${mon.hp}/${mon.maxHp}`));

      const sub = createEl(doc, 'div', 'party-slot-sub');
      sub.appendChild(
        createEl(
          doc,
          'span',
          '',
          `${mon.nickname ? `${mon.speciesName} · ` : ''}${mon.types.join('/')} · ${mon.sealTier} seal`
        )
      );
      sub.appendChild(createEl(doc, 'span', '', mon.status ? `Status: ${mon.status}` : mon.hp > 0 ? 'Ready' : 'Fallen'));

      btn.appendChild(top);
      btn.appendChild(sub);
      btn.addEventListener('click', () => controller.openPartyStatus(i));
      li.appendChild(btn);
      els.partyList.appendChild(li);
      partySlotButtons[i] = btn;
    }
  }

  // Monster status popup (Nick's design correction, Dec 26, 2026): the
  // status information exists only when summoned — choosing a monster
  // in the party strip opens this dialog over the screen, and closing
  // it hands focus back to the strip entry that opened it. Like the
  // panel it replaces, it is functional UI, never aria-hidden: every
  // value is plain text set through textContent (a nickname can never
  // become markup), and the same facts are spoken once on the
  // narration bus by the controller when the popup opens.
  let namingWasOpen = false;
  let partyPopupOpen = false;
  let partyPopupIndex = null;
  let partyPopupNaming = false;
  let partyPopupHasNickname = false;

  function renderPartyPopup(snap) {
    if (!els.statusPanel) return;
    const st = snap.partyStatus;
    if (!st) {
      if (partyPopupOpen) {
        const opener = partyPopupIndex !== null ? partySlotButtons[partyPopupIndex] : null;
        if (opener && typeof opener.focus === 'function') {
          opener.focus();
        }
      }
      els.statusPanel.hidden = true;
      namingWasOpen = false;
      partyPopupOpen = false;
      partyPopupIndex = null;
      partyPopupNaming = false;
      partyPopupHasNickname = false;
      return;
    }
    if (els.statusHeading) {
      els.statusHeading.textContent = st.nickname ? `${st.name} the ${st.speciesName}` : st.speciesName;
    }
    if (els.statusBody) {
      clearChildren(els.statusBody);
      const rows = [
        ['Name', st.name],
        ['Species', st.speciesName],
        ['Type', st.types.join(' / ')],
        ['Level', `${st.level}`],
        ['Health', `${st.hp} of ${st.maxHp}`],
        [
          'Experience',
          st.nextLevel === null
            ? 'The highest level has been reached.'
            : `${st.xpIntoLevel} of ${st.xpNeeded} toward level ${st.nextLevel}`,
        ],
        ['Condition', st.status ? st.status : st.hp > 0 ? 'Ready' : 'Fallen'],
        ['Seal', `${st.sealTier} Seal`],
      ];
      for (const [label, value] of rows) {
        const box = createEl(doc, 'div', 'purse-item');
        box.appendChild(createEl(doc, 'dt', '', label));
        box.appendChild(createEl(doc, 'dd', '', value));
        els.statusBody.appendChild(box);
      }
    }
    if (els.btnStatusName) {
      els.btnStatusName.textContent = st.nickname
        ? `Rename ${st.name}`
        : `Name this ${st.speciesName}`;
    }
    if (els.btnStatusClear) {
      els.btnStatusClear.hidden = !st.nickname;
      if (st.nickname) {
        els.btnStatusClear.textContent = `Clear the Name ${st.nickname}`;
      }
    }
    const namingJustClosed = namingWasOpen && !st.naming;
    if (els.namingForm) {
      els.namingForm.hidden = !st.naming;
      if (st.naming && !namingWasOpen) {
        if (els.nicknameLabel) {
          els.nicknameLabel.textContent = st.nickname
            ? `Rename ${st.name}`
            : `Name for ${st.speciesName}`;
        }
        if (els.nicknameInput) {
          els.nicknameInput.value = st.nickname || '';
          if (typeof els.nicknameInput.focus === 'function') {
            els.nicknameInput.focus();
          }
        }
      }
      namingWasOpen = Boolean(st.naming);
    }
    els.statusPanel.hidden = false;
    if (!partyPopupOpen || namingJustClosed) {
      // Freshly summoned (or the naming form just folded away inside
      // it): park focus on the heading so a keyboard or screen-reader
      // player lands inside the popup.
      if (els.statusHeading && typeof els.statusHeading.focus === 'function') {
        els.statusHeading.focus();
      }
    }
    partyPopupOpen = true;
    partyPopupIndex = st.index;
    partyPopupNaming = Boolean(st.naming);
    partyPopupHasNickname = Boolean(st.nickname);
  }

  function renderPurse(snap) {
    if (!els.purseList || !snap.player) return;
    if (els.playerMeta) {
      els.playerMeta.textContent = `Tamer ${snap.player.name}`;
    }
    clearChildren(els.purseList);
    const rows = [
      ['Coin', `${snap.player.coin}`],
      ['Draughts', `${snap.items.draught || 0}`],
      ['Apothecary Salves', `${snap.items.salve || 0}`],
      ['Clay Seals', `${snap.seals.clay || 0}`],
      ['Iron Seals', `${snap.seals.iron || 0}`],
      ['Silver Seals', `${snap.seals.silver || 0}`],
      ['Sovereign', `${snap.seals.sovereign || 0}`],
      ['Crests', `${snap.player.crests.length}`],
      ['Binding Pages', `${snap.player.pages.length}`],
    ];
    for (const [label, value] of rows) {
      const box = createEl(doc, 'div', 'purse-item');
      box.appendChild(createEl(doc, 'dt', '', label));
      box.appendChild(createEl(doc, 'dd', '', value));
      els.purseList.appendChild(box);
    }
  }

  function renderBestiary(snap) {
    if (!els.bestiaryList) return;
    const b = snap.bestiary;
    if (els.bestiaryCounts) {
      els.bestiaryCounts.textContent = `Seen ${b.seenCount}/${b.total} · Sealed ${b.sealedCount}/${b.total}`;
    }

    if (els.bestiaryPage) {
      clearChildren(els.bestiaryPage);
      if (b.activeEntry) {
        const entry = b.activeEntry;
        els.bestiaryPage.appendChild(createEl(doc, 'h3', 'bestiary-page-title', entry.name));
        els.bestiaryPage.appendChild(
          createEl(
            doc,
            'p',
            'bestiary-page-meta',
            `${entry.sealed ? 'Sealed Page' : 'Sighted Only'}${entry.types.length ? ` · ${entry.types.join('/')}` : ''}${
              entry.line ? ` · ${entry.line}` : ''
            }`
          )
        );
        els.bestiaryPage.appendChild(createEl(doc, 'p', 'bestiary-page-text', entry.pageText));
      } else {
        els.bestiaryPage.appendChild(
          createEl(
            doc,
            'p',
            'bestiary-page-text',
            'The Bestiary pages are blank. Seal monsters along your journey to earn their illuminated entries.'
          )
        );
      }
    }

    clearChildren(els.bestiaryList);
    for (const entry of b.entries) {
      const li = createEl(doc, 'li');
      const btn = createEl(doc, 'button', 'bestiary-btn');
      btn.type = 'button';
      btn.disabled = !entry.seen;
      if (b.activeEntry && b.activeEntry.id === entry.id) {
        btn.setAttribute('aria-current', 'true');
      }
      btn.appendChild(createEl(doc, 'span', '', entry.seen ? entry.name : '???'));
      btn.appendChild(createEl(doc, 'span', '', entry.sealed ? 'Sealed' : entry.seen ? 'Seen' : 'Unseen'));
      if (entry.seen) {
        btn.addEventListener('click', () => controller.selectBestiaryEntry(entry.id));
      }
      li.appendChild(btn);
      els.bestiaryList.appendChild(li);
    }
  }

  // Demo ending panel: appears once, right after the first Warden victory.
  // The ending's words are already on the narration bus (aria-live), so this
  // panel is the visible home for the same lines; when it first appears,
  // focus moves to its heading so a keyboard or screen-reader player lands
  // on it. Keep Exploring hands focus back to the action list.
  let endingWasShown = false;
  function renderDemoEnding(snap) {
    if (!els.endingPanel) return;
    const ending = snap.demoEnding;
    if (!ending) {
      els.endingPanel.hidden = true;
      endingWasShown = false;
      return;
    }
    if (els.endingHeading) {
      els.endingHeading.textContent = ending.heading || 'The First Crest';
    }
    if (els.endingBody) {
      clearChildren(els.endingBody);
      for (const line of ending.lines || []) {
        els.endingBody.appendChild(createEl(doc, 'p', 'demo-ending-line', line));
      }
    }
    if (els.endingStats) {
      els.endingStats.textContent =
        `Crests: ${ending.crests} of 8 · Binding Pages: ${ending.pages} of 8 · Bound monsters with you: ${ending.boundCount}`;
    }
    els.endingPanel.hidden = false;
    if (!endingWasShown) {
      endingWasShown = true;
      if (els.endingHeading && typeof els.endingHeading.focus === 'function') {
        els.endingHeading.focus();
      }
    }
  }

  function render(snap) {
    syncMuteButtons();
    flushStaleLiveSpeech(snap);
    renderTabs(snap);

    if (snap.screen === 'title') {
      music.stop();
      if (els.titleScreen) els.titleScreen.hidden = false;
      if (els.gameScreen) els.gameScreen.hidden = true;
      if (els.titleStorageWarning) {
        const sessionOnly = typeof snap.storageSessionOnly === 'boolean' ? snap.storageSessionOnly : isSessionOnlyStorage(safeStorage);
        els.titleStorageWarning.hidden = !sessionOnly;
      }
      // Continue is never hard-disabled. A disabled button is a silent
      // dead end — above all for a screen-reader player, who cannot tell
      // whether the save is missing or the button is broken. With a save
      // present it resumes the journey; without one it stays clickable
      // and its description (and the status line, when pressed) says so.
      if (els.btnContinue) els.btnContinue.disabled = false;
      if (els.btnContinueDesc) {
        els.btnContinueDesc.textContent = snap.hasSave
          ? 'Resume your chronicle from browser storage.'
          : 'No saved chronicle in this browser yet.';
      }
      return;
    }

    // Music (Nick's picks, Dec 26, 2026): in battle, "War Drum Hollow"
    // for ordinary fights and "The Warden's Bell" for Warden challenges;
    // out of battle, the road theme on the Miller's Road and the town
    // theme in every safe place.
    if (snap.battle) {
      music.play(snap.battle.isWarden ? 'warden' : 'battle');
    } else {
      music.play(snap.location && !snap.location.safe ? 'road' : 'town');
    }

    if (els.titleScreen) els.titleScreen.hidden = true;
    if (els.gameScreen) {
      els.gameScreen.hidden = false;
      // The shell carries the battle state as a class: in battle the
      // bottom bar steps aside, the stage grows, and the controls
      // become the four squares (styles.css holds the law's layout).
      els.gameScreen.className = 'game-shell' + (snap.battle ? ' in-battle' : '');
    }

    renderBattleHud(snap);
    updateBattleTicker();
    renderScene(snap);
    renderControls(snap);
    renderParty(snap);
    renderPartyPopup(snap);
    renderPurse(snap);
    renderBestiary(snap);
    // Last, so when the ending first appears its heading takes focus after
    // the controls have settled.
    renderDemoEnding(snap);
  }

  // Event bindings
  if (els.btnNewGame) {
    els.btnNewGame.addEventListener('click', () => {
      const name = els.nameInput ? els.nameInput.value : 'Alden';
      setTitleStatus('');
      controller.startNewGame(name);
      const firstBtn = els.controlsList && els.controlsList.firstElementChild;
      if (firstBtn && typeof firstBtn.focus === 'function') firstBtn.focus();
    });
  }

  function setTitleStatus(text) {
    if (els.titleStatus) els.titleStatus.textContent = text || '';
  }

  if (els.btnContinue) {
    els.btnContinue.addEventListener('click', () => {
      if (!controller.hasSave()) {
        setTitleStatus(
          'No saved chronicle was found in this browser. A save lives in the one browser that played it, so if you played in a different browser or app view, use Import Save File below with the save file you downloaded, or begin a new game.'
        );
        return;
      }
      setTitleStatus('');
      controller.continueGame();
      const firstBtn = els.controlsList && els.controlsList.firstElementChild;
      if (firstBtn && typeof firstBtn.focus === 'function') firstBtn.focus();
    });
  }

  // Save-file tools: browser storage is per-browser and in-app views can
  // clear it between opens, so a chronicle must also be carryable as a
  // file the player owns — download it after playing, import it on the
  // title screen whenever Continue cannot find it.
  function saveKey() {
    return (controller.engine && controller.engine.SAVE_KEY) || 'sealbound_save_v1';
  }

  function getStoredSaveText() {
    try {
      const raw = safeStorage.getItem(saveKey());
      if (raw) return raw;
    } catch {
      // Fall through to the live-state export below.
    }
    // If storage was bypassed to the adapter fallback, the live state
    // export is the same content the Tamer Menu download produces.
    if (controller.state) {
      try {
        return controller.exportSaveText();
      } catch {
        return null;
      }
    }
    return null;
  }

  function showTitleSaveText(mode, text) {
    if (els.titleSaveTextPanel) els.titleSaveTextPanel.hidden = false;
    if (els.titleSaveTextArea) {
      els.titleSaveTextArea.value = text || '';
      els.titleSaveTextArea.readOnly = mode === 'copy';
      if (typeof els.titleSaveTextArea.focus === 'function') els.titleSaveTextArea.focus();
      if (mode === 'copy' && typeof els.titleSaveTextArea.select === 'function') {
        try { els.titleSaveTextArea.select(); } catch { /* select is best-effort */ }
      }
    }
    if (els.titleSaveTextLabel) {
      els.titleSaveTextLabel.textContent = mode === 'copy' ? 'Save text — copy this into a note you keep' : 'Save text — paste your saved text here';
    }
    if (els.btnTitlePasteConfirm) els.btnTitlePasteConfirm.hidden = mode !== 'paste';
    if (els.btnTitleContinueAfterImport) els.btnTitleContinueAfterImport.hidden = true;
  }

  function hideTitleSaveText() {
    if (els.titleSaveTextPanel) els.titleSaveTextPanel.hidden = true;
    if (els.btnTitleContinueAfterImport) els.btnTitleContinueAfterImport.hidden = true;
  }

  async function copyTextToClipboard(text) {
    try {
      const nav = (win && win.navigator) || (typeof navigator !== 'undefined' ? navigator : null);
      if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        await nav.clipboard.writeText(text);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  if (els.btnExportSave) {
    els.btnExportSave.addEventListener('click', () => {
      const raw = getStoredSaveText();
      if (!raw) {
        setTitleStatus(
          'There is no saved chronicle in this browser to download yet. Begin a journey first — the game saves as you play — then return to the title and download its save file.'
        );
        return;
      }
      try {
        const blob = new Blob([raw], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = doc.createElement('a');
        link.href = url;
        link.download = 'sealbound-save.json';
        doc.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (isSessionOnlyStorage(safeStorage)) {
          setTitleStatus(
            'Your save file has been downloaded — this file is your durable copy. The copy in this browser view is session-only and will be gone when the page closes, so keep this file safe and import it here whenever Continue cannot find your chronicle.'
          );
        } else {
          setTitleStatus(
            'Your save file has been downloaded. This file is your durable copy — keep it safe and import it on this title screen whenever Continue cannot find your chronicle.'
          );
        }
      } catch {
        setTitleStatus('This browser would not download the save file. Use Copy Save Text instead and keep that text in a note.');
      }
    });
  }

  if (els.btnCopySave) {
    els.btnCopySave.addEventListener('click', async () => {
      const raw = getStoredSaveText();
      if (!raw) {
        setTitleStatus(
          'There is no saved chronicle in this browser to copy yet. Begin a journey first — the game saves as you play — then return to the title and copy its save text.'
        );
        return;
      }
      showTitleSaveText('copy', raw);
      const copied = await copyTextToClipboard(raw);
      setTitleStatus(
        copied
          ? 'Your save text has been copied to the clipboard and is also shown in the text box below. Paste it into a note you keep — that note is your durable copy you can paste back here any time.'
          : 'Copy the save text from the text box below and keep it in a note you keep — that note is your durable copy you can paste back here any time. This browser view would not let the game copy it automatically.'
      );
    });
  }

  if (els.btnPasteSave) {
    els.btnPasteSave.addEventListener('click', () => {
      showTitleSaveText('paste', '');
      setTitleStatus('Paste your save text into the text box below, then choose Import Pasted Save.');
    });
  }
  if (els.btnTitleSaveTextClose) {
    els.btnTitleSaveTextClose.addEventListener('click', hideTitleSaveText);
  }
  if (els.btnTitleContinueAfterImport) {
    els.btnTitleContinueAfterImport.addEventListener('click', () => {
      hideTitleSaveText();
      if (els.btnContinue && typeof els.btnContinue.click === 'function') els.btnContinue.click();
    });
  }

  function importSaveText(text, sourceLabel = 'file') {
    const result = typeof controller.importSaveText === 'function'
      ? controller.importSaveText(text)
      : (() => {
          let parsed;
          try { parsed = JSON.parse(text); } catch { parsed = null; }
          const candidate = parsed && typeof parsed === 'object' && parsed.state && typeof parsed.state === 'object' ? parsed.state : parsed;
          if (!candidate || !candidate.player || !Array.isArray(candidate.party)) {
            return { ok: false, name: null, error: `That ${sourceLabel} could not be read as a SEALBOUND save. Choose the save file you downloaded from this game.` };
          }
          try { safeStorage.setItem(saveKey(), JSON.stringify(candidate)); } catch {
            return { ok: false, name: null, error: 'This browser refused the imported save. Your previous chronicle, if any, is unchanged.' };
          }
          const verified = controller.hasSave() ? candidate : null;
          return verified ? { ok: true, name: candidate.player.name || 'your tamer', error: null } : { ok: false, name: null, error: 'The imported save could not be verified after writing.' };
        })();
    if (!result.ok) {
      setTitleStatus(result.error || 'That save could not be imported.');
      return result;
    }
    render(controller.getSnapshot());
    if (els.btnTitleContinueAfterImport) els.btnTitleContinueAfterImport.hidden = false;
    setTitleStatus(
      `Save imported for ${result.name}. Continue Saved Journey is ready — press Continue Now below or Continue Saved Journey to resume in this same session.`
    );
    return result;
  }

  if (els.btnTitlePasteConfirm) {
    els.btnTitlePasteConfirm.addEventListener('click', () => {
      const text = els.titleSaveTextArea ? els.titleSaveTextArea.value : '';
      const result = importSaveText(text, 'text');
      if (result.ok && els.btnTitleContinueAfterImport && typeof els.btnTitleContinueAfterImport.focus === 'function') {
        els.btnTitleContinueAfterImport.focus();
      }
    });
  }

  if (els.btnImportSave && els.importSaveFile) {
    els.btnImportSave.addEventListener('click', () => {
      if (typeof els.importSaveFile.click === 'function') els.importSaveFile.click();
    });
    els.importSaveFile.addEventListener('change', () => {
      const file = els.importSaveFile.files && els.importSaveFile.files[0];
      els.importSaveFile.value = '';
      if (!file) return;
      if (typeof file.text === 'function') {
        file
          .text()
          .then((text) => importSaveText(text))
          .catch(() => setTitleStatus('That save file could not be read.'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => importSaveText(String(reader.result || ''));
      reader.onerror = () => setTitleStatus('That save file could not be read.');
      reader.readAsText(file);
    });
  }

  function handleMuteToggle() {
    const muted = sound.toggleMute();
    syncMuteButtons();
    if (controller.screen === 'play') {
      narration.emit({ type: 'system', text: muted ? 'Sound cues muted.' : 'Sound cues enabled.' });
    }
  }

  if (els.btnTitleMute) els.btnTitleMute.addEventListener('click', handleMuteToggle);

  // Tamer Menu — the profile (Nick's screen law, Dec 26, 2026): the
  // "Tamer <name>" button at the bottom right is the door to everything
  // a player digs into — Save, the save-text bridge, Controls, the
  // Chronicle, the Purse & Seals, and the Bestiary — so none of it
  // stands on the main screen.
  const tamerEls = {
    menu: doc.getElementById('tamer-menu'),
    main: doc.getElementById('tamer-menu-main'),
    confirm: doc.getElementById('tamer-menu-confirm'),
    confirmText: doc.getElementById('tamer-menu-confirm-text'),
    btnSave: doc.getElementById('btn-menu-save'),
    btnDownload: doc.getElementById('btn-menu-download'),
    btnCopy: doc.getElementById('btn-menu-copy'),
    btnPaste: doc.getElementById('btn-menu-paste'),
    saveTextPanel: doc.getElementById('tamer-save-text-panel'),
    saveTextArea: doc.getElementById('tamer-save-text-area'),
    saveTextLabel: doc.getElementById('tamer-save-text-label'),
    btnPasteConfirm: doc.getElementById('btn-menu-paste-confirm'),
    btnSaveTextClose: doc.getElementById('btn-menu-save-text-close'),
    btnTitle: doc.getElementById('btn-menu-title'),
    btnDelete: doc.getElementById('btn-menu-delete'),
    btnClose: doc.getElementById('btn-menu-close'),
    btnDeleteConfirm: doc.getElementById('btn-menu-delete-confirm'),
    btnDeleteCancel: doc.getElementById('btn-menu-delete-cancel'),
    btnControls: doc.getElementById('btn-menu-controls'),
    controlsView: doc.getElementById('tamer-menu-controls'),
    controlsHeading: doc.getElementById('tamer-controls-heading'),
    btnControlsBack: doc.getElementById('btn-menu-controls-back'),
    btnChronicle: doc.getElementById('btn-menu-chronicle'),
    chronicleView: doc.getElementById('tamer-menu-chronicle'),
    chronicleHeading: doc.getElementById('tamer-chronicle-heading'),
    btnChronicleBack: doc.getElementById('btn-menu-chronicle-back'),
    btnPurse: doc.getElementById('btn-menu-purse'),
    purseView: doc.getElementById('tamer-menu-purse'),
    purseHeading: doc.getElementById('tamer-purse-heading'),
    btnPurseBack: doc.getElementById('btn-menu-purse-back'),
    btnBestiary: doc.getElementById('btn-menu-bestiary'),
    bestiaryView: doc.getElementById('tamer-menu-bestiary'),
    bestiaryHeading: doc.getElementById('tamer-bestiary-heading'),
    btnBestiaryBack: doc.getElementById('btn-menu-bestiary-back'),
  };

  // Every sub-view of the menu, so opening one hides the rest and
  // closing the menu resets to the main list. The save-text panel is
  // one of the views: the Copy/Paste entries open it from the main
  // list, and any view switch puts it away again.
  const tamerViews = [
    tamerEls.confirm,
    tamerEls.saveTextPanel,
    tamerEls.controlsView,
    tamerEls.chronicleView,
    tamerEls.purseView,
    tamerEls.bestiaryView,
  ];

  function showTamerView(view) {
    if (tamerEls.main) tamerEls.main.hidden = view !== null;
    for (const v of tamerViews) {
      if (v) v.hidden = v !== view;
    }
  }

  function closeTamerMenu() {
    if (tamerEls.menu) tamerEls.menu.hidden = true;
    showTamerView(null);
    if (els.playerMeta) els.playerMeta.setAttribute('aria-expanded', 'false');
  }

  function showTamerSaveText(mode, text) {
    if (tamerEls.saveTextPanel) tamerEls.saveTextPanel.hidden = false;
    if (tamerEls.saveTextArea) {
      tamerEls.saveTextArea.value = text || '';
      tamerEls.saveTextArea.readOnly = mode === 'copy';
      if (typeof tamerEls.saveTextArea.focus === 'function') tamerEls.saveTextArea.focus();
      if (mode === 'copy' && typeof tamerEls.saveTextArea.select === 'function') {
        try { tamerEls.saveTextArea.select(); } catch { /* best-effort */ }
      }
    }
    if (tamerEls.saveTextLabel) {
      tamerEls.saveTextLabel.textContent = mode === 'copy' ? 'Save text — copy this into a note you keep' : 'Save text — paste your saved text here';
    }
    if (tamerEls.btnPasteConfirm) tamerEls.btnPasteConfirm.hidden = mode !== 'paste';
  }
  function hideTamerSaveText() {
    if (tamerEls.saveTextPanel) tamerEls.saveTextPanel.hidden = true;
  }

  if (els.playerMeta && tamerEls.menu) {
    els.playerMeta.addEventListener('click', () => {
      const opening = tamerEls.menu.hidden;
      if (opening) {
        tamerEls.menu.hidden = false;
        showTamerView(null);
        els.playerMeta.setAttribute('aria-expanded', 'true');
        if (tamerEls.btnSave) tamerEls.btnSave.focus();
      } else {
        closeTamerMenu();
      }
    });
  }

  // Sub-view openers: each hides the main list, shows its view, and
  // lands focus on the view's heading; each Back returns to the main
  // list and puts focus back on the entry that opened the view.
  function wireTamerView(btn, view, heading, btnBack) {
    if (btn) {
      btn.addEventListener('click', () => {
        showTamerView(view);
        if (heading && typeof heading.focus === 'function') heading.focus();
      });
    }
    if (btnBack) {
      btnBack.addEventListener('click', () => {
        showTamerView(null);
        if (btn) btn.focus();
      });
    }
  }

  // Controls reference (Nick's design correction, Dec 26, 2026): the
  // keyboard help no longer stands on the main screen getting in the
  // way of choosing actions. It lives here, inside the Tamer Menu,
  // spoken on the narration bus and shown as text in the menu flow.
  const CONTROLS_SPOKEN_LINES = [
    'Here are the controls, gathered in one place.',
    'Press a number key from 1 to 9 to choose the action carrying that number.',
    'Use the Arrow keys to move between the actions, and press Enter to choose the one you are standing on.',
    'Press Escape to step back, or to close a panel you have opened.',
    'Press R to hear the last spoken line again.',
    'Press S to save your chronicle.',
    'Press M to turn the sound on or off.',
    'On a computer, the Left and Right Arrow keys move between the Monsters, Items, Profile, and Travel tabs at the bottom of the screen. The Up and Down Arrow keys move within the tab you are on, and Enter chooses.',
    'In battle, press the Right Shift key to hear the health of the enemy, and the Left Shift key to hear the health of the monster fighting for you. In the field, the Left Shift key speaks for the leader of your party.',
    'Press Tab to let the game speak for itself in its own voice, or to hand the telling back to your screen reader.',
  ];
  if (tamerEls.btnControls) {
    tamerEls.btnControls.addEventListener('click', () => {
      showTamerView(tamerEls.controlsView);
      for (const text of CONTROLS_SPOKEN_LINES) {
        narration.emit({ type: 'system', text });
      }
      if (tamerEls.controlsHeading && typeof tamerEls.controlsHeading.focus === 'function') {
        tamerEls.controlsHeading.focus();
      }
    });
  }
  if (tamerEls.btnControlsBack) {
    tamerEls.btnControlsBack.addEventListener('click', () => {
      showTamerView(null);
      if (tamerEls.btnControls) tamerEls.btnControls.focus();
    });
  }

  // The Chronicle (Nick's screen law): the full narration history,
  // opened from inside the profile. The entries are the same log the
  // main screen used to stand open; opening the view scrolls to the
  // newest line, exactly as the standing panel did.
  wireTamerView(tamerEls.btnChronicle, tamerEls.chronicleView, tamerEls.chronicleHeading, tamerEls.btnChronicleBack);
  if (tamerEls.btnChronicle) {
    tamerEls.btnChronicle.addEventListener('click', () => {
      if (els.narrationLog && typeof els.narrationLog.scrollTop === 'number' && typeof els.narrationLog.scrollHeight === 'number') {
        els.narrationLog.scrollTop = els.narrationLog.scrollHeight;
      }
    });
  }
  wireTamerView(tamerEls.btnPurse, tamerEls.purseView, tamerEls.purseHeading, tamerEls.btnPurseBack);
  wireTamerView(tamerEls.btnBestiary, tamerEls.bestiaryView, tamerEls.bestiaryHeading, tamerEls.btnBestiaryBack);
  // Bestiary entry sound (Nick's order, Dec 26, 2026): opening the
  // Bestiary sounds like walking into a room — five footsteps and a
  // door opening. It plays once per opening, on this entry alone: no
  // other menu view plays it, and Back never does.
  if (tamerEls.btnBestiary) {
    tamerEls.btnBestiary.addEventListener('click', () => {
      sound.playBestiaryEntry();
    });
  }
  if (tamerEls.btnSave) {
    tamerEls.btnSave.addEventListener('click', () => {
      controller.saveGame();
      closeTamerMenu();
    });
  }
  if (tamerEls.btnDownload) {
    tamerEls.btnDownload.addEventListener('click', () => {
      // Prefer the exact stored string so this file matches the title
      // screen download byte-for-byte; fall back to the live export.
      const text = getStoredSaveText() || controller.exportSaveText();
      if (text) {
        const blob = new Blob([text], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = doc.createElement('a');
        a.href = url;
        a.download = 'sealbound-save.json';
        doc.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        narration.emit({
          type: 'system',
          text: isSessionOnlyStorage(safeStorage)
            ? 'Your chronicle has been downloaded as a save file — this file is your durable copy. The copy in this browser view is session-only and will be gone when the page closes, so keep this file safe and import it from the title screen.'
            : 'Your chronicle has been downloaded as a save file. This file is your durable copy — keep it somewhere safe; you can import it from the title screen.',
        });
      }
      closeTamerMenu();
    });
  }
  if (tamerEls.btnCopy) {
    tamerEls.btnCopy.addEventListener('click', async () => {
      const text = getStoredSaveText() || controller.exportSaveText();
      if (!text) {
        narration.emit({ type: 'error', text: 'There is no saved chronicle to copy yet.' });
        return;
      }
      showTamerSaveText('copy', text);
      const copied = await copyTextToClipboard(text);
      narration.emit({
        type: 'system',
        text: copied
          ? 'Your save text has been copied to the clipboard and is also shown in the text box in the Tamer Menu. Paste it into a note you keep — that note is your durable copy you can paste back any time.'
          : 'Your save text is shown in the text box in the Tamer Menu. Copy it into a note you keep — that note is your durable copy you can paste back any time. This browser view would not let the game copy it automatically.',
      });
    });
  }
  if (tamerEls.btnPaste) {
    tamerEls.btnPaste.addEventListener('click', () => {
      showTamerSaveText('paste', '');
      narration.emit({ type: 'system', text: 'Paste your save text into the text box in the Tamer Menu, then choose Import Pasted Save.' });
    });
  }
  if (tamerEls.btnSaveTextClose) {
    tamerEls.btnSaveTextClose.addEventListener('click', hideTamerSaveText);
  }
  if (tamerEls.btnPasteConfirm) {
    tamerEls.btnPasteConfirm.addEventListener('click', () => {
      const text = tamerEls.saveTextArea ? tamerEls.saveTextArea.value : '';
      const result = typeof controller.importSaveText === 'function'
        ? controller.importSaveText(text)
        : { ok: false, name: null, error: 'That text could not be read as a SEALBOUND save.' };
      if (!result.ok) {
        narration.emit({ type: 'error', text: result.error || 'That save text could not be imported.' });
        return;
      }
      hideTamerSaveText();
      closeTamerMenu();
      narration.emit({
        type: 'system',
        text: `Save imported for ${result.name}. Continuing that chronicle now in this same session.`,
      });
      controller.continueGame();
    });
  }
  if (tamerEls.btnTitle) {
    tamerEls.btnTitle.addEventListener('click', () => {
      closeTamerMenu();
      controller.returnToTitle();
    });
  }
  if (tamerEls.btnDelete) {
    tamerEls.btnDelete.addEventListener('click', () => {
      const name = controller.state?.player?.name || 'your tamer';
      if (tamerEls.confirmText) {
        tamerEls.confirmText.textContent =
          `Delete the saved game for ${name}? The whole chronicle will be erased and cannot be undone.`;
      }
      if (tamerEls.main) tamerEls.main.hidden = true;
      if (tamerEls.confirm) tamerEls.confirm.hidden = false;
      if (tamerEls.btnDeleteCancel) tamerEls.btnDeleteCancel.focus();
    });
  }
  if (tamerEls.btnDeleteCancel) {
    tamerEls.btnDeleteCancel.addEventListener('click', () => {
      if (tamerEls.main) tamerEls.main.hidden = false;
      if (tamerEls.confirm) tamerEls.confirm.hidden = true;
      if (tamerEls.btnDelete) tamerEls.btnDelete.focus();
    });
  }
  if (tamerEls.btnDeleteConfirm) {
    tamerEls.btnDeleteConfirm.addEventListener('click', () => {
      closeTamerMenu();
      controller.deleteChronicle();
    });
  }
  if (tamerEls.btnClose) {
    tamerEls.btnClose.addEventListener('click', closeTamerMenu);
  }

  // Demo ending buttons: Keep Exploring closes the panel and returns
  // control to the world in Stonebridge; Return to Title uses the
  // existing title flow.
  if (els.btnEndingExplore) {
    els.btnEndingExplore.addEventListener('click', () => {
      controller.dismissDemoEnding();
      const firstBtn = els.controlsList && els.controlsList.firstElementChild;
      if (firstBtn && typeof firstBtn.focus === 'function') firstBtn.focus();
    });
  }
  if (els.btnEndingTitle) {
    els.btnEndingTitle.addEventListener('click', () => {
      controller.dismissDemoEnding();
      controller.returnToTitle();
    });
  }

  // Status popup wiring: the popup's own controls live inside it, not
  // in the action list. Close and Back both dismiss the popup (the
  // controller hands focus back to the strip entry that opened it);
  // Name opens the naming form in place; Hear Again re-speaks the
  // standing; Clear Name only shows for a monster that carries one.
  if (els.btnStatusClose) {
    els.btnStatusClose.addEventListener('click', () => controller.closePartyStatus());
  }
  if (els.btnStatusBack) {
    els.btnStatusBack.addEventListener('click', () => controller.closePartyStatus());
  }
  if (els.btnStatusName) {
    els.btnStatusName.addEventListener('click', () => {
      const st = controller.getSnapshot().partyStatus;
      if (st) controller.beginNaming(st.index);
    });
  }
  if (els.btnStatusClear) {
    els.btnStatusClear.addEventListener('click', () => {
      const st = controller.getSnapshot().partyStatus;
      if (st) controller.clearNickname(st.index);
    });
  }
  if (els.btnStatusRepeat) {
    els.btnStatusRepeat.addEventListener('click', () => controller.repeatPartyStatus());
  }

  // Naming form wiring: Set Name hands the input's raw value to the
  // controller (which normalizes and stores it); Cancel simply closes
  // the form. Enter inside the input confirms, Escape cancels — the
  // document-level key handler already ignores keys while typing.
  if (els.btnNameConfirm) {
    els.btnNameConfirm.addEventListener('click', () => {
      const st = controller.getSnapshot().partyStatus;
      if (st) {
        controller.setNickname(st.index, els.nicknameInput ? els.nicknameInput.value : '');
      }
    });
  }
  if (els.btnNameCancel) {
    els.btnNameCancel.addEventListener('click', () => controller.cancelNaming());
  }
  if (els.nicknameInput && typeof els.nicknameInput.addEventListener === 'function') {
    els.nicknameInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (els.btnNameConfirm) els.btnNameConfirm.click();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        controller.cancelNaming();
      }
    });
  }

  function handleKeyDown(ev) {
    const targetTag = ev.target && ev.target.tagName ? ev.target.tagName.toUpperCase() : '';
    const isTyping = targetTag === 'INPUT' || targetTag === 'TEXTAREA';

    // While the status popup is open it holds the keyboard: Tab cycles
    // through the popup's own controls and never wanders off into the
    // screen behind it. Escape still closes it (below, via goBack).
    if (ev.key === 'Tab' && partyPopupOpen) {
      const focusables = [els.btnStatusClose, els.btnStatusName];
      if (partyPopupHasNickname) focusables.push(els.btnStatusClear);
      focusables.push(els.btnStatusRepeat, els.btnStatusBack);
      if (partyPopupNaming) {
        focusables.push(els.nicknameInput, els.btnNameConfirm, els.btnNameCancel);
      }
      const list = focusables.filter(Boolean);
      if (list.length) {
        ev.preventDefault();
        const cur = list.indexOf(doc.activeElement);
        const delta = ev.shiftKey ? -1 : 1;
        const next =
          cur === -1
            ? delta > 0
              ? 0
              : list.length - 1
            : (cur + delta + list.length) % list.length;
        if (typeof list[next].focus === 'function') {
          list[next].focus();
        }
      }
      return;
    }

    if (isTyping) {
      // Only the tamer-name field submits on Enter. Save-text areas are
      // also text inputs, and Enter inside one must never start a game.
      if (ev.key === 'Enter' && ev.target === els.nameInput && controller.screen === 'title' && els.btnNewGame) {
        ev.preventDefault();
        els.btnNewGame.click();
      }
      return;
    }

    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;

    const key = ev.key;

    // Mute shortcut works on both Title and Play screens
    if (key === 'm' || key === 'M') {
      ev.preventDefault();
      handleMuteToggle();
      return;
    }

    // Tab hands the telling between the game and the screen reader
    // (Nick's ruling, Dec 29, 2026): the game's own spoken narration
    // on or off. Two places keep Tab's older job instead — the status
    // popup, whose Tab trap stands above, and any text field, whose
    // typing guard has already returned. A held Tab fires repeats;
    // only the first press switches, so the voice never flaps, but
    // every press is still claimed so focus never wanders off the
    // game surface mid-play.
    if (key === 'Tab') {
      ev.preventDefault();
      if (!ev.repeat) toggleSpokenNarration();
      return;
    }

    if (controller.screen === 'title') {
      if (key === '1' && els.btnNewGame) {
        ev.preventDefault();
        els.btnNewGame.click();
      } else if (key === '2' && els.btnContinue && !els.btnContinue.disabled) {
        ev.preventDefault();
        els.btnContinue.click();
      }
      return;
    }

    // Health on demand (Nick's ruling, Dec 29, 2026): Right Shift
    // speaks the enemy's health in battle; Left Shift speaks your
    // own monster's — the one fighting, or the party's leader in the
    // field. Typing never reaches here (the guard above returned),
    // and a held Shift speaks only on its first press.
    if (key === 'Shift' && !ev.repeat) {
      const snap = controller.getSnapshot();
      if (ev.code === 'ShiftRight' || ev.location === 2) {
        ev.preventDefault();
        if (snap.battle && snap.battle.enemy) {
          const foe = snap.battle.enemy;
          narration.emit({
            type: 'system',
            text: `${foe.name} has ${foe.hp} of ${foe.maxHp} health.`,
          });
        } else {
          narration.emit({ type: 'system', text: 'There is no enemy before you.' });
        }
        render(controller.getSnapshot());
        return;
      }
      if (ev.code === 'ShiftLeft' || ev.location === 1) {
        ev.preventDefault();
        const mine = (snap.battle && snap.battle.player) || (snap.party && snap.party[0]) || null;
        if (mine) {
          narration.emit({
            type: 'system',
            text: `${mine.name} has ${mine.hp} of ${mine.maxHp} health.`,
          });
        }
        render(controller.getSnapshot());
        return;
      }
    }

    // Play screen shortcuts
    if (key >= '1' && key <= '9') {
      const idx = Number(key) - 1;
      const invoked = controller.invokeAction(idx);
      if (invoked) ev.preventDefault();
      return;
    }

    if (key === 'Escape') {
      if (controller.goBack()) ev.preventDefault();
      return;
    }

    if (key === 'r' || key === 'R') {
      ev.preventDefault();
      narration.repeatLast();
      render(controller.getSnapshot());
      return;
    }

    if (key === 's' || key === 'S') {
      ev.preventDefault();
      controller.saveGame();
      return;
    }

    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'ArrowRight' || key === 'ArrowLeft') {
      if (!els.controlsList) return;
      const snap = controller.getSnapshot();
      const tabsLive =
        tabBarEngaged() && !snap.battle && (!snap.subview || snap.subview === 'main');
      const onTabButton = TAB_ORDER.some((id) => tabButtonFor(id) === doc.activeElement);
      const inControls = Boolean(
        els.controlsList.contains && els.controlsList.contains(doc.activeElement)
      );

      // Left and Right belong to the tabs on a desktop in the field:
      // they cycle Monsters, Items, Profile, Travel — and wrap from
      // Travel back around to Monsters. In battle, inside a place, or
      // without the tab layer engaged, they keep their older meaning
      // (movement within the list) in the fall-through below.
      if (
        tabsLive &&
        (key === 'ArrowRight' || key === 'ArrowLeft') &&
        (onTabButton || inControls || (doc.body && doc.activeElement === doc.body))
      ) {
        ev.preventDefault();
        switchTab(key === 'ArrowRight' ? 1 : -1, true);
        return;
      }

      // Down from a tab button steps into the open tab's rows.
      if (tabsLive && onTabButton && key === 'ArrowDown') {
        const first = Array.from(els.controlsList.children).find((b) => !b.disabled);
        if (first) {
          ev.preventDefault();
          if (typeof first.focus === 'function') first.focus();
        }
        return;
      }

      // Up from the panel's first row steps back onto its tab button.
      if (tabsLive && inControls && key === 'ArrowUp') {
        const panelButtons = Array.from(els.controlsList.children).filter((b) => !b.disabled);
        if (panelButtons.length && doc.activeElement === panelButtons[0]) {
          const btn = tabButtonFor(effectiveTab(snap) || 'travel');
          if (btn) {
            ev.preventDefault();
            if (typeof btn.focus === 'function') btn.focus();
            return;
          }
        }
      }

      const buttons = Array.from(els.controlsList.children).filter((b) => !b.disabled);
      if (!buttons.length) return;
      ev.preventDefault();
      const curIdx = buttons.indexOf(doc.activeElement);
      const delta = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + buttons.length) % buttons.length;
      if (typeof buttons[nextIdx].focus === 'function') {
        buttons[nextIdx].focus();
      }
    }
  }

  if (doc.addEventListener) {
    doc.addEventListener('keydown', handleKeyDown);
  } else if (win && win.addEventListener) {
    win.addEventListener('keydown', handleKeyDown);
  }

  // Tab bar wiring: choosing a tab swaps the panel beneath it. A
  // keyboard-born click (detail 0 — Enter or Space on the button)
  // also steps down into the panel's first row, so Enter on a tab is
  // a way in, not a dead stop.
  for (const id of TAB_ORDER) {
    const tabBtn = tabButtonFor(id);
    if (!tabBtn || typeof tabBtn.addEventListener !== 'function') continue;
    tabBtn.addEventListener('click', (ev) => {
      activeTab = id;
      render(controller.getSnapshot());
      if (ev && ev.detail === 0 && els.controlsList) {
        const first = Array.from(els.controlsList.children).find((b) => !b.disabled);
        if (first && typeof first.focus === 'function') first.focus();
      }
    });
  }

  narration.subscribe(appendNarrationEntry);
  if (typeof narration.subscribeClear === 'function') {
    narration.subscribeClear(clearNarrationLog);
  }
  controller.subscribe(render);

  // Initial render
  render(controller.getSnapshot());

  return {
    controller,
    narration,
    sound,
    music,
    adapters,
    handleKeyDown,
    isSpokenNarrationOn: () => spokenNarrationOn,
    storage: safeStorage,
    isSessionOnly: isSessionOnlyStorage(safeStorage),
    destroy: () => {
      music.stop();
      if (doc.removeEventListener) doc.removeEventListener('keydown', handleKeyDown);
    },
  };
}

// Auto-boot in a real browser environment
if (typeof document !== 'undefined' && document.getElementById && document.getElementById('title-screen')) {
  initApp().catch((err) => {
    const log = document.getElementById('narration-log');
    if (log) {
      const p = document.createElement('p');
      p.textContent = `Could not initialize SEALBOUND: ${err?.message || err}`;
      log.appendChild(p);
    }
    console.error(err);
  });
}

__exports.isSessionOnlyStorage = isSessionOnlyStorage;
__exports.resolveSafeStorage = resolveSafeStorage;
__exports.initApp = initApp;

});

__define("ui/game-controller.js", function (__exports, __require, __dynImport) {
// Headless UI & Scene Controller for SEALBOUND (Chunk 4).
// Drives Title, Overworld (Hollowbrook / Lodge / Miller's Road / Stonebridge),
// Market, Town Storage, and turn-by-turn Battle scenes.
// Emits every player-visible event as a full sentence via NarrationBus.

const SEAL_TIERS = [
  { id: 'clay', label: 'Clay Seal' },
  { id: 'iron', label: 'Iron Seal' },
  { id: 'silver', label: 'Silver Seal' },
  { id: 'sovereign', label: 'Sovereign Seal' },
];

// Spoken phrasing for the engine's tracked status conditions, used by
// the party status report. Only conditions the engine already tracks
// appear here; there is no separate status system.
const STATUS_PHRASES = {
  sleep: 'fast asleep',
  freeze: 'frozen fast in ice',
  paralysis: 'numbed by paralysis',
  poison: 'suffering from poison',
  burn: 'suffering from burns',
};

class GameController {
  constructor({ engine, world, battle, narration, sound = null, storage = globalThis.localStorage, rng = null, sources = null }) {
    this.engine = engine;
    this.world = world;
    this.battle = battle;
    this.narration = narration;
    this.sound = sound;
    this.storage = storage;
    this.rng = rng || engine.createRng(Date.now());
    this.sources = sources || { engine: 'unknown', world: 'unknown', battle: 'unknown' };

    this.state = null;
    this.screen = 'title'; // 'title' | 'play'
    this.subview = 'main'; // 'main' | 'market' | 'storage' | 'storage_swap' | 'road_draught' | 'battle_root' | 'battle_moves' | 'battle_seals' | 'battle_swap'
    this.battleSession = null;
    this.gauntlet = null; // { jobId } while a Bramble Farm rabbit-gauntlet battle is live
    this.demoEnding = null; // { heading, lines, crests, pages, boundCount } while the demo-ending panel is up
    this.pendingSwapStorageIndex = null;
    this.selectedBestiaryId = null;
    this.selectedPartyIndex = null; // party slot whose status popup is open (null = no popup)
    this.namingPartyIndex = null; // party slot whose naming form is open inside the popup
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _notify() {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) {
      fn(snap);
    }
  }

  _emit(type, text) {
    return this.narration.emit({ type, text });
  }

  _emitAll(events) {
    return this.narration.emitAll(events);
  }

  hasSave() {
    return this.engine.hasSave(this.storage);
  }

  saveGame({ quiet = false } = {}) {
    if (!this.state) return false;
    const ok = this.engine.saveState(this.state, this.storage);
    if (!quiet) {
      this._emit(
        ok ? 'system' : 'error',
        ok
          ? `Your chronicle for ${this.state.player.name} is inscribed and saved.`
          : 'The browser prevented saving your chronicle to storage.'
      );
      this._notify();
    }
    return ok;
  }

  exportSaveText() {
    if (!this.state) return null;
    return typeof this.engine.serializeState === 'function'
      ? this.engine.serializeState(this.state)
      : JSON.stringify(this.state);
  }

  deleteChronicle() {
    const name = this.state?.player?.name || null;
    let ok = false;
    if (typeof this.engine.deleteSave === 'function') {
      ok = this.engine.deleteSave(this.storage);
    } else if (this.storage) {
      try {
        this.storage.removeItem(this.engine.SAVE_KEY || 'sealbound_save_v1');
        ok = true;
      } catch {
        ok = false;
      }
    }
    this.state = null;
    this.battleSession = null;
    this.gauntlet = null;
    this.demoEnding = null;
    this.screen = 'title';
    this.subview = 'main';
    this.pendingSwapStorageIndex = null;
    this.selectedBestiaryId = null;
    this.selectedPartyIndex = null;
    this.namingPartyIndex = null;
    this._emit(
      'system',
      ok
        ? `The chronicle${name ? ` for ${name}` : ''} has been erased. It cannot be undone.`
        : 'The browser prevented erasing the chronicle from storage.'
    );
    this._notify();
    return ok;
  }

  returnToTitle() {
    if (this.state && !this.battleSession) {
      this.saveGame({ quiet: true });
    }
    this.battleSession = null;
    this.gauntlet = null;
    this.demoEnding = null;
    this.screen = 'title';
    this.subview = 'main';
    this.pendingSwapStorageIndex = null;
    this.selectedPartyIndex = null;
    this.namingPartyIndex = null;
    this._emit('system', 'You close the chronicle and return to the SEALBOUND title hall.');
    this._notify();
  }

  startNewGame(playerName = 'Alden') {
    if (typeof window !== 'undefined' && window.__countPlay) window.__countPlay('sealbound');
    const cleanName = (playerName || 'Alden').trim() || 'Alden';
    this.state = this.engine.createInitialState(cleanName);
    this.battleSession = null;
    this.gauntlet = null;
    this.demoEnding = null;
    this.screen = 'play';
    this.subview = 'main';
    this.pendingSwapStorageIndex = null;
    this.selectedBestiaryId = null;
    this.selectedPartyIndex = null;
    this.namingPartyIndex = null;

    const loc = this.world.getLocation(this.state.player.location);
    this._emit(
      'narration',
      `Welcome, ${this.state.player.name}. A century after the great Binding, the wilds are growing restless near your unwalled village of Hollowbrook.`
    );
    this._emit('narration', loc.description);
    this._emit(
      'narration',
      "Visit the Royal Bestiarist's Lodge to choose your first partner and receive the Bestiary before walking north toward Stonebridge."
    );
    this.saveGame({ quiet: true });
    this._notify();
    return this.state;
  }

  continueGame() {
    const loaded = this.engine.loadState(this.storage);
    if (!loaded) {
      this._emit('error', 'No saved chronicle was found; begin a new journey instead.');
      this._notify();
      return null;
    }
    this.state = loaded;
    if (typeof window !== 'undefined' && window.__countPlay) window.__countPlay('sealbound');
    this.battleSession = null;
    this.gauntlet = null;
    this.demoEnding = null;
    this.screen = 'play';
    this.subview = 'main';
    this.pendingSwapStorageIndex = null;
    this.selectedPartyIndex = null;
    this.namingPartyIndex = null;

    const loc = this.world.getLocation(this.state.player.location);
    this._emit(
      'system',
      `You reopen ${this.state.player.name}'s chronicle in ${loc.name}, carrying ${this.state.party.length} bound monster${this.state.party.length === 1 ? '' : 's'} and ${this.state.player.coin} coin.`
    );
    this._emit('narration', loc.description);
    // Veteran saves: a chronicle that beat the Warden before the demo
    // ending existed has the seen flag unset; if it wakes in Stonebridge,
    // the ending is owed and plays now (and the flag is saved at once).
    if (this.state.player.location === 'stonebridge' && this._maybeShowDemoEnding()) {
      this.saveGame({ quiet: true });
    }
    this._notify();
    return this.state;
  }

  // --- Demo ending ("The First Crest") ---

  // Ask the world layer whether the demo ending is owed. When it is, the
  // world marks state.flags.demoEndingSeen (persisted by the caller's next
  // save), the ending lines go out on the narration bus, and the panel
  // payload is held here for the snapshot until the player dismisses it.
  _maybeShowDemoEnding() {
    if (!this.state || this.demoEnding) return false;
    if (typeof this.world.runDemoEnding !== 'function') return false;
    const res = this.world.runDemoEnding(this.state);
    if (!res || !res.shown) return false;
    this._emitAll(res.events || []);
    this.demoEnding = {
      heading: 'The First Crest',
      lines: (res.events || []).map((e) => e.text),
      crests: res.crests || 0,
      pages: res.pages || 0,
      boundCount: res.boundCount || 0,
    };
    return true;
  }

  dismissDemoEnding() {
    if (!this.demoEnding) return;
    this.demoEnding = null;
    this._notify();
  }

  selectBestiaryEntry(speciesId) {
    this.selectedBestiaryId = speciesId || null;
    this._notify();
  }

  // --- Party status & naming (between fights) ---

  // The name a monster is called by in play: its nickname when the
  // player has given it one, otherwise its true species name.
  _displayName(mon) {
    if (!mon) return '';
    const sp = this.engine.getSpecies(mon.speciesId);
    const speciesName = sp?.name || mon.speciesId;
    return typeof mon.nickname === 'string' && mon.nickname.trim()
      ? mon.nickname.trim()
      : speciesName;
  }

  // Full standing of one party member, computed from the engine's real
  // numbers: HP, level, and XP progress along the species' own growth
  // curve (into-level / needed-for-next-level from xpForLevel).
  getPartyStatus(partyIndex) {
    if (!this.state) return null;
    const mon = this.state.party[partyIndex];
    if (!mon) return null;
    const sp = this.engine.getSpecies(mon.speciesId);
    const speciesName = sp?.name || mon.speciesId;
    const nickname =
      typeof mon.nickname === 'string' && mon.nickname.trim() ? mon.nickname.trim() : null;
    const level = mon.level;
    const atMax = level >= 100;
    const levelFloor = this.engine.xpForLevel(level, mon);
    const xpIntoLevel = atMax
      ? 0
      : Math.max(0, Math.min(Number(mon.xp) || 0, this.engine.xpForLevel(level + 1, mon)) - levelFloor);
    const xpNeeded = atMax ? 0 : Math.max(0, this.engine.xpForLevel(level + 1, mon) - levelFloor);
    return {
      index: partyIndex,
      speciesId: mon.speciesId,
      speciesName,
      nickname,
      name: nickname || speciesName,
      types: sp?.types || ['Normal'],
      level,
      hp: mon.hp,
      maxHp: this.engine.getMaxHp(mon),
      status: mon.status || null,
      sealTier: mon.sealTier || 'clay',
      xpIntoLevel,
      xpNeeded,
      nextLevel: atMax ? null : level + 1,
      naming: this.namingPartyIndex === partyIndex,
    };
  }

  _emitStatusLines(st) {
    if (!st) return;
    const sealLabel = `${st.sealTier.charAt(0).toUpperCase()}${st.sealTier.slice(1)}`;
    const typeText = st.types.join(' and ');
    if (st.nickname) {
      this._emit(
        'party_status',
        `${st.name} is your ${st.speciesName}, a ${typeText} monster at level ${st.level}, bound in a ${sealLabel} Seal.`
      );
    } else {
      this._emit(
        'party_status',
        `Your ${st.speciesName} is a ${typeText} monster at level ${st.level}, bound in a ${sealLabel} Seal.`
      );
    }
    this._emit('party_status', `${st.name} has ${st.hp} of ${st.maxHp} health.`);
    if (st.hp <= 0) {
      this._emit(
        'party_status',
        `${st.name} has fallen and needs a healer's care before it can fight again.`
      );
    } else if (st.status) {
      this._emit('party_status', `${st.name} is ${STATUS_PHRASES[st.status] || st.status}.`);
    }
    if (st.nextLevel === null) {
      this._emit(
        'party_status',
        `${st.name} has reached level 100, the highest a bound monster can grow.`
      );
    } else {
      this._emit(
        'party_status',
        `${st.name} has ${st.xpIntoLevel} of ${st.xpNeeded} experience toward level ${st.nextLevel}.`
      );
    }
  }

  // The status popup (Nick's design correction, Dec 26, 2026): there is
  // no party destination and no party-review action in the lists any more.
  // The party strip at the bottom of the screen is the party's home;
  // choosing a monster there summons its standing as a popup, spoken
  // once on the narration bus in the same full sentences as before.
  openPartyStatus(partyIndex) {
    const st = this.getPartyStatus(partyIndex);
    if (!st) return false;
    this.selectedPartyIndex = partyIndex;
    this.namingPartyIndex = null;
    this._emitStatusLines(st);
    this._notify();
    return true;
  }

  // Close the status popup. The strip never moved; the popup was only
  // ever a summoned overlay on top of it.
  closePartyStatus() {
    if (this.selectedPartyIndex === null && this.namingPartyIndex === null) return false;
    this.selectedPartyIndex = null;
    this.namingPartyIndex = null;
    this._notify();
    return true;
  }

  // Open the naming form inside the status popup for one monster.
  beginNaming(partyIndex) {
    const st = this.getPartyStatus(partyIndex);
    if (!st) return false;
    this.selectedPartyIndex = partyIndex;
    this.namingPartyIndex = partyIndex;
    this._emit(
      'party_status',
      `What name shall your ${st.speciesName} carry? Type or speak it, then choose Set Name to confirm.`
    );
    this._notify();
    return true;
  }

  // Hear the open monster's standing again (the popup's repeat control).
  repeatPartyStatus() {
    if (this.selectedPartyIndex === null) return false;
    const st = this.getPartyStatus(this.selectedPartyIndex);
    if (!st) return false;
    this._emitStatusLines(st);
    return true;
  }

  // Give a party monster a nickname of its own (or rename it). The name
  // is normalized by the engine's rules: trimmed, at most sixteen
  // characters, stored on the monster instance itself so it rides the
  // normal save. A blank name changes nothing.
  setNickname(partyIndex, rawName) {
    if (!this.state) return false;
    const mon = this.state.party[partyIndex];
    if (!mon) return false;
    const speciesName = this.engine.getSpecies(mon.speciesId)?.name || mon.speciesId;
    const nickname =
      typeof this.engine.normalizeNickname === 'function'
        ? this.engine.normalizeNickname(rawName)
        : null;
    this.namingPartyIndex = null;
    if (!nickname) {
      this._emit('error', `The name was left blank, so your ${speciesName} keeps its species name.`);
      this._notify();
      return false;
    }
    mon.nickname = nickname;
    this._emit('party_status', `Your ${speciesName} will now be known as ${nickname}.`);
    this.saveGame({ quiet: true });
    this._notify();
    return true;
  }

  clearNickname(partyIndex) {
    if (!this.state) return false;
    const mon = this.state.party[partyIndex];
    if (!mon || !mon.nickname) return false;
    const oldName = mon.nickname;
    const speciesName = this.engine.getSpecies(mon.speciesId)?.name || mon.speciesId;
    delete mon.nickname;
    this.namingPartyIndex = null;
    this._emit(
      'party_status',
      `The name ${oldName} is set aside; this monster is your ${speciesName} once more.`
    );
    this.saveGame({ quiet: true });
    this._notify();
    return true;
  }

  cancelNaming() {
    if (this.namingPartyIndex === null) return;
    this.namingPartyIndex = null;
    this._notify();
  }

  // --- Battle orchestration ---

  _beginBattle(enemyTeam, options = {}) {
    // A new battle starts with a clean battle log: prune the previous
    // battle's entries from the chronicle before this fight's first line.
    if (this.narration && typeof this.narration.startBattleScope === 'function') {
      this.narration.startBattleScope();
    }
    this.gauntlet = options && options.gauntlet ? { jobId: options.gauntlet.jobId || 'rabbit-problem' } : null;
    const session = this.battle.startBattle(this.state, enemyTeam, options, this.rng);
    this.battleSession = session;
    this.subview = 'battle_root';
    this._emitAll(session.initialEvents);

    const view = session.getView();
    if (view.isOver) {
      this._finishBattle(view.result);
    } else if (view.needsSwap) {
      this.subview = 'battle_swap';
    }
    this._notify();
  }

  _finishBattle(result) {
    const wasGauntlet = Boolean(this.gauntlet);
    this.gauntlet = null;
    this.battleSession = null;
    this.subview = 'main';
    if (this.narration && typeof this.narration.endBattleScope === 'function') {
      this.narration.endBattleScope();
    }

    if (result === 'sealed') {
      const sealedIds = Object.keys(this.state.bestiary?.sealed || {}).filter(
        (id) => this.state.bestiary.sealed[id]
      );
      if (sealedIds.length > 0) {
        this.selectedBestiaryId = sealedIds[sealedIds.length - 1];
      }
    }

    const loc = this.world.getLocation(this.state.player.location);
    if (result === 'loss') {
      this._emit('narration', `You catch your breath in ${loc.name}, your party restored and ready to try again.`);
    }

    // Bramble Farm rabbit gauntlet: a beaten or sealed Hare counts as dealt
    // with and the next one comes at once, with no healing between fights;
    // fleeing or falling ends the job unfinished for another day.
    if (wasGauntlet && typeof this.world.advanceRabbitJob === 'function') {
      const outcome =
        result === 'win' || result === 'sealed' ? 'dealt' : result === 'fled' ? 'fled' : 'loss';
      const adv = this.world.advanceRabbitJob(this.state, outcome);
      if (adv && adv.events) this._emitAll(adv.events);
      if (adv && adv.encounter) {
        this._beginBattle(adv.encounter.enemyTeam, adv.encounter.battleOptions);
        this.saveGame({ quiet: true });
        return;
      }
    }

    // The demo ending rides the first Warden victory: the battle's own
    // victory resolution has already settled the crest, page, and coin by
    // the time we get here, and the seen flag set by the world layer is
    // persisted by the save below.
    if (result === 'win') {
      this._maybeShowDemoEnding();
    }

    this.saveGame({ quiet: true });
  }

  _stepBattle(action) {
    if (!this.battleSession) return;
    const outcome = this.battleSession.step(action);
    this._emitAll(outcome.events);

    if (outcome.finished) {
      this._finishBattle(outcome.result);
    } else {
      const view = this.battleSession.getView();
      this.subview = view.needsSwap ? 'battle_swap' : 'battle_root';
    }
    this._notify();
  }

  // --- Back navigation (Escape) ---

  goBack() {
    if (this.screen !== 'play') return false;
    // The status popup floats above whatever else is on screen; Escape
    // closes it before Escape means "back" anywhere else.
    if (this.selectedPartyIndex !== null) {
      this.closePartyStatus();
      return true;
    }
    if (this.subview === 'battle_moves' || this.subview === 'battle_seals') {
      this.subview = 'battle_root';
      this._notify();
      return true;
    }
    if (this.subview === 'battle_swap') {
      const view = this.battleSession?.getView();
      if (view && !view.needsSwap) {
        this.subview = 'battle_root';
        this._notify();
        return true;
      }
      return false;
    }
    if (this.subview === 'storage_swap') {
      this.pendingSwapStorageIndex = null;
      this.subview = 'storage';
      this._notify();
      return true;
    }
    if (this.subview === 'market' || this.subview === 'storage' || this.subview === 'road_draught' || this.subview === 'road_salve') {
      this.subview = 'main';
      this._notify();
      return true;
    }
    return false;
  }

  // --- Context action list (drives buttons + keyboard 1-9 / Arrow + Enter) ---

  getActions() {
    if (this.screen === 'title') {
      const actions = [
        {
          id: 'new_game',
          label: 'Begin New Game',
          description: 'Start a fresh journey in Hollowbrook.',
          disabled: false,
          run: () => this.startNewGame(),
        },
      ];
      if (this.hasSave()) {
        actions.push({
          id: 'continue_game',
          label: 'Continue Saved Journey',
          description: 'Resume your saved chronicle from browser storage.',
          disabled: false,
          run: () => this.continueGame(),
        });
      }
      return actions;
    }

    if (!this.state) return [];

    // Battle subviews
    if (this.battleSession) {
      const view = this.battleSession.getView();
      if (this.subview === 'battle_moves') {
        const moves = view.player?.moves || [];
        const list = moves.map((move, idx) => ({
          id: `move:${move.id}`,
          label: `${move.name} (${move.type}${move.power ? `, Power ${move.power}` : ', Status'})`,
          description: move.description || `Use ${move.name}.`,
          disabled: false,
          run: () => this._stepBattle({ type: 'fight', moveId: move.id, moveIndex: idx }),
        }));
        list.push({
          id: 'battle_back',
          label: 'Back to Battle Choices',
          description: 'Return to the battle menu.',
          disabled: false,
          run: () => this.goBack(),
        });
        return list;
      }

      if (this.subview === 'battle_seals') {
        const list = SEAL_TIERS.map((tier) => {
          const count = this.state.seals[tier.id] || 0;
          return {
            id: `seal:${tier.id}`,
            label: `Cast ${tier.label} (${count} left)`,
            description: `Throw a ${tier.label} at the wild monster.`,
            disabled: count <= 0,
            run: () => this._stepBattle({ type: 'seal', tier: tier.id }),
          };
        });
        list.push({
          id: 'battle_back',
          label: 'Back to Battle Choices',
          description: 'Return to the battle menu.',
          disabled: false,
          run: () => this.goBack(),
        });
        return list;
      }

      if (this.subview === 'battle_swap') {
        const list = (view.party || []).map((mon) => ({
          id: `swap:${mon.index}`,
          label: `Send ${mon.name} (Lv ${mon.level}, HP ${mon.hp}/${mon.maxHp}${mon.status ? `, ${mon.status}` : ''})`,
          description: mon.active ? 'Currently on the field.' : mon.hp <= 0 ? 'Unable to fight.' : `Switch to ${mon.name}.`,
          disabled: mon.active || mon.hp <= 0,
          run: () => this._stepBattle({ type: 'swap', partyIndex: mon.index }),
        }));
        if (!view.needsSwap) {
          // The Draught rides inside the Party choices (Nick's screen
          // law, Dec 26, 2026): the battle root is four squares with
          // fixed homes, so the fifth command lives one step in, with
          // the party it serves. A forced swap offers no such detour —
          // the next monster must be chosen, exactly as before.
          const draughts = this.state.items.draught || 0;
          list.push({
            id: 'battle_draught',
            label: `Drink a Draught (${draughts} left)`,
            description: 'Restore health to your active monster.',
            disabled: draughts <= 0,
            run: () => this._stepBattle({ type: 'draught' }),
          });
          const salves = this.state.items.salve || 0;
          if (salves > 0 || view.player?.status) {
            list.push({
              id: 'battle_salve',
              label: `Use Apothecary Salve (${salves} left)`,
              description: view.player?.status
                ? `Clear ${view.player.status} from ${view.player.name}.`
                : 'Clears poison, paralysis, sleep, frost, or burn.',
              disabled: salves <= 0 || !view.player?.status,
              run: () => this._stepBattle({ type: 'salve' }),
            });
          }
          list.push({
            id: 'battle_back',
            label: 'Back to Battle Choices',
            description: 'Return to the battle menu.',
            disabled: false,
            run: () => this.goBack(),
          });
        }
        return list;
      }

      // battle_root — Nick's screen law (Dec 26, 2026): the battle's
      // commands are four squares with fixed homes — Strike, Seal,
      // Party, Flee — always present in that order, so the buttons and
      // their number keys never move between fights. A command the
      // fight forbids (sealing a Warden's monster, fleeing a Warden)
      // stays in its square, greyed, rather than vanishing and
      // shuffling the rest.
      const totalSeals =
        (this.state.seals.clay || 0) +
        (this.state.seals.iron || 0) +
        (this.state.seals.silver || 0) +
        (this.state.seals.sovereign || 0);
      const draughts = this.state.items.draught || 0;
      const salves = this.state.items.salve || 0;
      const canSwitch = this.state.party.some((m, idx) => idx !== view.activePartyIndex && m.hp > 0);
      const canUseSalve = salves > 0 && Boolean(view.player?.status);

      const list = [
        {
          id: 'battle_fight',
          label: 'Strike (Choose Move)',
          description: `Choose one of ${view.player?.name || 'your monster'}'s moves.`,
          disabled: false,
          run: () => {
            this.subview = 'battle_moves';
            this._notify();
          },
        },
        {
          id: 'battle_seal',
          label: `Cast a Seal (${totalSeals} in pouch)`,
          description: view.canSeal
            ? 'Choose a Seal tier to bind the wild monster.'
            : 'This monster cannot be sealed.',
          disabled: !view.canSeal || totalSeals <= 0,
          run: () => {
            this.subview = 'battle_seals';
            this._notify();
          },
        },
        {
          id: 'battle_switch',
          label: 'Switch Monster',
          description: 'Send another sealed monster from your belt, or drink a Draught.',
          disabled: !canSwitch && draughts <= 0 && !canUseSalve,
          run: () => {
            this.subview = 'battle_swap';
            this._notify();
          },
        },
        {
          id: 'battle_flee',
          label: 'Flee',
          description: view.canFlee
            ? 'Slip away from the wild encounter.'
            : 'There is no fleeing this fight.',
          disabled: !view.canFlee,
          run: () => this._stepBattle({ type: 'flee' }),
        },
      ];

      return list;
    }

    // Market subview (Hollowbrook village stall or walled town Market Square)
    if (this.subview === 'market') {
      const marketLocId = this.state.player.location;
      const atStall = marketLocId === 'hollowbrook';
      const loc = this.world.getLocation(marketLocId);
      const townName = loc ? loc.name : 'Stonebridge';
      const catalog = this.world.getMarketCatalog(marketLocId);
      const list = catalog.map((item) => ({
        id: `buy:${item.id}`,
        label: `Buy ${item.name} — ${item.price} coin`,
        description: item.description,
        disabled: this.state.player.coin < item.price,
        run: () => {
          const res = this.world.buyFromMarket(this.state, item.id);
          this._emitAll(res.events);
          if (res.ok) this.saveGame({ quiet: true });
          this._notify();
        },
      }));
      list.push({
        id: 'leave_market',
        label: atStall ? 'Leave the Village Stall' : 'Leave Market Square',
        description: atStall ? 'Return to Hollowbrook.' : `Return to ${townName}.`,
        disabled: false,
        run: () => {
          this.subview = 'main';
          this._emit(
            'narration',
            atStall
              ? 'You step back from the cottage stall into Hollowbrook.'
              : `You step back from the merchant stalls into ${townName}.`
          );
          this._notify();
        },
      });
      return list;
    }

    // Storage subviews
    if (this.subview === 'storage_swap' && this.pendingSwapStorageIndex !== null) {
      const storedMon = this.state.storage[this.pendingSwapStorageIndex];
      const storedName = storedMon ? this.engine.getSpecies(storedMon.speciesId)?.name || storedMon.speciesId : 'stored monster';
      const list = this.state.party.map((mon, idx) => {
        const sp = this.engine.getSpecies(mon.speciesId);
        return {
          id: `swap_party:${idx}`,
          label: `Replace ${sp?.name || mon.speciesId} (Lv ${mon.level}) with ${storedName}`,
          description: `Store ${sp?.name || mon.speciesId} in the vault and take ${storedName} onto your belt.`,
          disabled: false,
          run: () => {
            const res = this.world.swapWithStorage(this.state, idx, this.pendingSwapStorageIndex);
            this._emitAll(res.events);
            this.pendingSwapStorageIndex = null;
            this.subview = 'storage';
            if (res.ok) this.saveGame({ quiet: true });
            this._notify();
          },
        };
      });
      list.push({
        id: 'cancel_swap',
        label: 'Cancel Swap',
        description: 'Return to the town vault.',
        disabled: false,
        run: () => this.goBack(),
      });
      return list;
    }

    if (this.subview === 'storage') {
      const list = [];
      this.state.storage.forEach((mon, idx) => {
        const sp = this.engine.getSpecies(mon.speciesId);
        const name = sp?.name || mon.speciesId;
        if (this.state.party.length < 6) {
          list.push({
            id: `withdraw:${idx}`,
            label: `Withdraw ${name} (Lv ${mon.level})`,
            description: `Clip ${name}'s seal onto your belt.`,
            disabled: false,
            run: () => {
              const res = this.world.withdrawFromStorage(this.state, idx);
              this._emitAll(res.events);
              if (res.ok) this.saveGame({ quiet: true });
              this._notify();
            },
          });
        } else {
          list.push({
            id: `begin_swap:${idx}`,
            label: `Swap ${name} (Lv ${mon.level}) into Party`,
            description: `Exchange a monster on your belt for ${name}.`,
            disabled: false,
            run: () => {
              this.pendingSwapStorageIndex = idx;
              this.subview = 'storage_swap';
              this._emit('narration', `Choose which seal on your belt to trade for ${name}.`);
              this._notify();
            },
          });
        }
      });

      if (this.state.party.length > 1) {
        this.state.party.forEach((mon, idx) => {
          const sp = this.engine.getSpecies(mon.speciesId);
          const name = sp?.name || mon.speciesId;
          list.push({
            id: `deposit:${idx}`,
            label: `Store ${name} (Lv ${mon.level}) in Vault`,
            description: `Place ${name}'s seal into town storage.`,
            disabled: false,
            run: () => {
              const res = this.world.depositToStorage(this.state, idx);
              this._emitAll(res.events);
              if (res.ok) this.saveGame({ quiet: true });
              this._notify();
            },
          });
        });
      }

      list.push({
        id: 'leave_storage',
        label: 'Leave Town Vault',
        description: 'Return to town.',
        disabled: false,
        run: () => {
          this.subview = 'main';
          this._emit('narration', 'You close the iron-bound vault ledger and step back outside.');
          this._notify();
        },
      });
      return list;
    }

    // Out-of-battle draught submenu on road
    if (this.subview === 'road_draught') {
      const list = this.state.party.map((mon, idx) => {
        const sp = this.engine.getSpecies(mon.speciesId);
        const maxHp = this.engine.getMaxHp(mon);
        const full = mon.hp >= maxHp;
        const displayName = this._displayName(mon);
        return {
          id: `use_draught:${idx}`,
          label: `Give Draught to ${displayName} (HP ${mon.hp}/${maxHp})`,
          description: full ? 'Already at full health.' : 'Restore up to 25 health.',
          disabled: full || (this.state.items.draught || 0) <= 0,
          run: () => {
            if ((this.state.items.draught || 0) <= 0 || mon.hp >= maxHp) return;
            this.state.items.draught -= 1;
            const healed = Math.min(25, maxHp - mon.hp);
            mon.hp += healed;
            this._emit('heal', `You pour a Draught for ${displayName}, restoring ${healed} health to ${mon.hp} of ${maxHp}.`);
            this.subview = 'main';
            this.saveGame({ quiet: true });
            this._notify();
          },
        };
      });
      list.push({
        id: 'cancel_draught',
        label: 'Back to the Road',
        description: 'Keep your Draughts for later.',
        disabled: false,
        run: () => this.goBack(),
      });
      return list;
    }

    // Out-of-battle Apothecary Salve submenu
    if (this.subview === 'road_salve') {
      const list = this.state.party.map((mon, idx) => {
        const displayName = this._displayName(mon);
        const status = mon.status || null;
        return {
          id: `use_salve:${idx}`,
          label: `Apply Apothecary Salve to ${displayName} (${status ? status : 'hale'})`,
          description: status ? `Clear ${status} from ${displayName}.` : 'Free of any ailment.',
          disabled: !status || mon.hp <= 0 || (this.state.items.salve || 0) <= 0,
          run: () => {
            const res = this.world.useSalve(this.state, idx);
            this._emitAll(res.events || []);
            if (res.ok) {
              this.subview = 'main';
              this.saveGame({ quiet: true });
            }
            this._notify();
          },
        };
      });
      list.push({
        id: 'cancel_salve',
        label: 'Keep Apothecary Salves',
        description: 'Return without using a salve.',
        disabled: false,
        run: () => this.goBack(),
      });
      return list;
    }

    // Overworld locations
    const locId = this.state.player.location;
    const hasStarter = this.world.hasStarter(this.state);

    if (locId === 'hollowbrook') {
      const list = [
        {
          id: 'enter_lodge',
          label: "Enter the Royal Bestiarist's Lodge",
          description: hasStarter
            ? 'Visit the Royal Bestiarist and inspect your Bestiary.'
            : 'Meet the Royal Bestiarist to choose your first partner.',
          disabled: false,
          run: () => {
            const res = this.world.moveTo(this.state, 'lodge');
            this._emitAll(res.events);
            if (!this.world.hasStarter(this.state) && !this.state.flags.lodgeTutorialSeen) {
              const tut = this.world.runLodgeTutorial(this.state);
              this._emitAll(tut.events);
            }
            this._notify();
          },
        },
        {
          id: 'rest_home',
          label: 'Rest at Home',
          description: 'Sleep beside the hearth to restore your party to full health.',
          disabled: false,
          run: () => {
            const res = this.world.restAtHome(this.state);
            this._emitAll(res.events);
            this.saveGame({ quiet: true });
            this._notify();
          },
        },
        {
          id: 'village_healer',
          label: 'Visit the Village Healer',
          description: 'Have your sealed monsters tended free of charge.',
          disabled: false,
          run: () => {
            const res = this.world.visitHealer(this.state, 'hollowbrook');
            this._emitAll(res.events);
            this.saveGame({ quiet: true });
            this._notify();
          },
        },
        {
          id: 'walk_north_road',
          label: "Walk North onto The Miller's Road",
          description: hasStarter
            ? 'Step out of Hollowbrook onto the wild road toward Stonebridge.'
            : "Claim your first partner at the Lodge before venturing onto The Miller's Road.",
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'village_stall',
          label: 'Browse the Village Stall',
          description: 'Buy Clay Seals for 25 coin and Draughts for 15 coin at the little cottage stall.',
          disabled: false,
          run: () => {
            this.subview = 'market';
            this._emit(
              'narration',
              `You step up to the little cottage stall in Hollowbrook with ${this.state.player.coin} coin in your purse, where the keeper lays out Clay Seals and Draughts upon a plank counter.`
            );
            this._notify();
          },
        },
      ];

      if (this.state.storage.length > 0 || this.state.party.length > 1) {
        list.push({
          id: 'open_storage',
          label: `Open Town Vault (${this.state.storage.length} stored)`,
          description: 'Swap or store sealed monsters in Hollowbrook.',
          disabled: false,
          run: () => {
            this.subview = 'storage';
            this._emit('narration', `You open the Hollowbrook vault; ${this.state.storage.length} sealed monster${this.state.storage.length === 1 ? '' : 's'} rest inside.`);
            this._notify();
          },
        });
      }

      return list;
    }

    if (locId === 'lodge') {
      if (!hasStarter) {
        return this.world.STARTER_IDS.map((speciesId) => {
          const sp = this.engine.getSpecies(speciesId);
          return {
            id: `choose_starter:${speciesId}`,
            label: `Choose ${sp.name} (${sp.types.join('/')}, Level 5)`,
            description: sp.description,
            sprite: speciesId,
            disabled: false,
            run: () => {
              const res = this.world.chooseStarter(this.state, speciesId);
              this._emitAll(res.events);
              if (res.ok) {
                this.selectedBestiaryId = speciesId;
                this.saveGame({ quiet: true });
              }
              this._notify();
            },
          };
        }).concat([
          {
            id: 'leave_lodge',
            label: 'Step Outside to Hollowbrook',
            description: 'Return to the village lane.',
            disabled: false,
            run: () => {
              const res = this.world.moveTo(this.state, 'hollowbrook');
              this._emitAll(res.events);
              this._notify();
            },
          },
        ]);
      }

      const list = [
        {
          id: 'walk_north_road',
          label: "Walk North onto The Miller's Road",
          description: "Leave the Lodge and travel north along The Miller's Road toward Stonebridge.",
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'leave_lodge',
          label: 'Return to Hollowbrook',
          description: 'Step back out into Hollowbrook village.',
          disabled: false,
          run: () => {
            const res = this.world.moveTo(this.state, 'hollowbrook');
            this._emitAll(res.events);
            this._notify();
          },
        },
      ];

      if (this.state.storage.length > 0 || this.state.party.length > 1) {
        list.push({
          id: 'open_storage',
          label: `Open Lodge Vault (${this.state.storage.length} stored)`,
          description: 'Swap or store sealed monsters at the Lodge.',
          disabled: false,
          run: () => {
            this.subview = 'storage';
            this._emit('narration', `You open the Lodge seal chest; ${this.state.storage.length} sealed monster${this.state.storage.length === 1 ? '' : 's'} rest inside.`);
            this._notify();
          },
        });
      }
      return list;
    }

    if (locId === 'millers-road') {
      const step = this.state.flags.roadStep || 1;
      const total = this.world.ROAD_LENGTH || 4;
      const list = [
        {
          id: 'road_north',
          label: `Walk North toward Stonebridge (Milepost ${step}/${total})`,
          description: 'Continue north along The Miller\'s Road.',
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'road_patrol',
          label: 'Search the Roadside Grass',
          description: 'Hunt for wild monsters along The Miller\'s Road to train or seal.',
          disabled: false,
          run: () => this._handleRoadWalk('patrol'),
        },
        {
          id: 'road_south',
          label: 'Walk South toward Hollowbrook',
          description: 'Head back south along The Miller\'s Road.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
      ];

      const anyHurt = this.state.party.some((m) => m.hp < this.engine.getMaxHp(m));
      if ((this.state.items.draught || 0) > 0 && anyHurt) {
        list.push({
          id: 'road_draught',
          label: `Use a Draught (${this.state.items.draught} left)`,
          description: 'Heal an injured monster on the road.',
          disabled: false,
          run: () => {
            this.subview = 'road_draught';
            this._notify();
          },
        });
      }
      list.push({
        id: 'road_west_farm',
        label: 'Turn West to Bramble Farm',
        description: 'Leave the road at the midway stile and visit the tenant farm west of the road.',
        disabled: false,
        run: () => {
          const res = this.world.moveTo(this.state, 'bramble-farm');
          this._emitAll(res.events);
          this._notify();
        },
      });
      return list;
    }

    if (locId === 'bramble-farm') {
      const list = [];
      if (!this.world.isRabbitJobCompleted(this.state)) {
        const anyConscious = this.state.party.some((m) => m.hp > 0);
        list.push({
          id: 'rabbit_job',
          label: 'Help with the Rabbit Problem',
          description:
            'Farmer Tam Bramble begs you to drive five bold hares out of his cabbage rows, one after another, for a reward of one hundred coin.',
          disabled: !anyConscious,
          run: () => {
            const res = this.world.startRabbitJob(this.state);
            this._emitAll(res.events);
            if (res.ok && res.encounter) {
              this._beginBattle(res.encounter.enemyTeam, res.encounter.battleOptions);
            } else {
              this._notify();
            }
          },
        });
      } else {
        list.push({
          id: 'speak_farmer',
          label: 'Speak with Farmer Tam Bramble',
          description: 'The farmer whose cabbage rows you saved.',
          disabled: false,
          run: () => {
            const res = this.world.talkToFarmer(this.state);
            this._emitAll(res.events);
            this._notify();
          },
        });
      }
      list.push({
        id: 'return_to_road',
        label: "Return East to The Miller's Road",
        description: 'Climb back through the midway stile onto the road.',
        disabled: false,
        run: () => {
          const res = this.world.moveTo(this.state, 'millers-road');
          this._emitAll(res.events);
          this._notify();
        },
      });
      return list;
    }

    if (locId === 'stonebridge') {
      const wardenDefeated = this.world.isWardenDefeated(this.state);
      const list = [
        {
          id: 'healers_hall',
          label: "Visit Stonebridge Healer's Hall",
          description: 'Restore your whole party to full health for a fee of ten coin.',
          disabled: false,
          run: () => {
            const res = this.world.visitHealer(this.state, 'stonebridge');
            this._emitAll(res.events);
            this.saveGame({ quiet: true });
            this._notify();
          },
        },
        {
          id: 'market_square',
          label: 'Enter Market Square',
          description: 'Purchase Seals and Draughts with your coin.',
          disabled: false,
          run: () => {
            this.subview = 'market';
            this._emit(
              'narration',
              `You step into Stonebridge's Market Square with ${this.state.player.coin} coin in your purse. Merchants display Clay Seals, Iron Seals, and Draughts.`
            );
            this._notify();
          },
        },
        {
          id: 'challenge_warden',
          label: wardenDefeated
            ? 'Speak with Warden Ossian Grey (Victorious)'
            : 'Challenge Warden Ossian Grey',
          description: wardenDefeated
            ? 'You have already earned the Crest and First Binding Page.'
            : 'Face Warden Ossian Grey and his Rock-type team for the first crest and first binding page.',
          disabled: false,
          run: () => {
            const res = this.world.challengeWarden(this.state);
            this._emitAll(res.events);
            if (res.ok && res.encounter) {
              this._beginBattle(res.encounter.enemyTeam, res.encounter.battleOptions);
            } else {
              this._notify();
            }
          },
        },
        {
          id: 'road_south_from_stonebridge',
          label: "Walk South onto The Miller's Road",
          description: 'Leave Stonebridge heading south toward Hollowbrook.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
        {
          id: 'road_north_fenwick',
          label: 'Walk North into Fenwick Forest',
          description: 'Leave Stonebridge heading north through Fenwick Forest toward Marshgate.',
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'open_storage',
          label: `Open Town Vault (${this.state.storage.length} stored)`,
          description: 'Swap or store sealed monsters inside Stonebridge.',
          disabled: false,
          run: () => {
            this.subview = 'storage';
            this._emit(
              'narration',
              `You open Stonebridge's seal vault; ${this.state.storage.length} sealed monster${this.state.storage.length === 1 ? '' : 's'} rest inside.`
            );
            this._notify();
          },
        },
      ];
      return list;
    }

    if (locId === 'fenwick-forest') {
      const step = this.state.flags.roadStep || 1;
      const total = this.world.ROAD_LENGTH || 4;
      const list = [
        {
          id: 'road_north',
          label: `Walk North toward Marshgate (Milepost ${step}/${total})`,
          description: 'Continue north through Fenwick Forest toward Marshgate.',
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'road_patrol',
          label: 'Search the Forest Floor',
          description: 'Hunt for wild monsters across the mossy floor of Fenwick Forest.',
          disabled: false,
          run: () => this._handleRoadWalk('patrol'),
        },
        {
          id: 'road_south',
          label: 'Walk South toward Stonebridge',
          description: 'Head back south through Fenwick Forest toward Stonebridge.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
      ];
      const anyHurt = this.state.party.some((m) => m.hp < this.engine.getMaxHp(m));
      if ((this.state.items.draught || 0) > 0 && anyHurt) {
        list.push({
          id: 'road_draught',
          label: `Use a Draught (${this.state.items.draught} left)`,
          description: 'Heal an injured monster in the forest.',
          disabled: false,
          run: () => {
            this.subview = 'road_draught';
            this._notify();
          },
        });
      }
      const anyAfflicted = this.state.party.some((m) => m.hp > 0 && Boolean(m.status));
      if ((this.state.items.salve || 0) > 0 && anyAfflicted) {
        list.push({
          id: 'road_salve',
          label: `Use an Apothecary Salve (${this.state.items.salve} left)`,
          description: 'Clear an active status ailment from a party monster.',
          disabled: false,
          run: () => {
            this.subview = 'road_salve';
            this._notify();
          },
        });
      }
      return list;
    }

    if (locId === 'marshgate') {
      const wardenDefeated = this.world.isWardenDefeated(this.state, 'maudlin-pyke');
      const list = [
        {
          id: 'healers_hall',
          label: "Visit Marshgate Healer's Hall",
          description: 'Restore your whole party to full health for a fee of ten coin.',
          disabled: false,
          run: () => {
            const res = this.world.visitHealer(this.state, 'marshgate');
            this._emitAll(res.events);
            this.saveGame({ quiet: true });
            this._notify();
          },
        },
        {
          id: 'market_square',
          label: 'Enter Market Square',
          description: 'Purchase Seals and Draughts with your coin.',
          disabled: false,
          run: () => {
            this.subview = 'market';
            this._emit(
              'narration',
              `You step into Marshgate's Market Square with ${this.state.player.coin} coin in your purse. Merchants display Clay Seals, Iron Seals, and Draughts.`
            );
            this._notify();
          },
        },
        {
          id: 'reed_cutters_guild',
          label: "Visit the Reed-Cutters' Guild",
          description: 'Step beneath the awning of the fen cutters beside the gate.',
          disabled: false,
          run: () => {
            const res = this.world.visitReedCuttersGuild(this.state);
            this._emitAll(res.events || []);
            this._notify();
          },
        },
        {
          id: 'challenge_warden',
          label: wardenDefeated
            ? 'Speak with Warden Maudlin Pyke (Victorious)'
            : 'Challenge Warden Maudlin Pyke',
          description: wardenDefeated
            ? 'You have already earned the Fen Crest and Second Binding Page.'
            : 'Face Warden Maudlin Pyke and her Water and Poison team for the second crest and second binding page.',
          disabled: false,
          run: () => {
            const res = this.world.challengeWarden(this.state, 'maudlin-pyke');
            this._emitAll(res.events);
            if (res.ok && res.encounter) {
              this._beginBattle(res.encounter.enemyTeam, res.encounter.battleOptions);
            } else {
              this._notify();
            }
          },
        },
        {
          id: 'road_north_thornwilds',
          label: 'Walk North into The Thornwilds',
          description: 'Leave Marshgate heading north through The Thornwilds toward Thornbury.',
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'road_south_fenwick',
          label: 'Walk South into Fenwick Forest',
          description: 'Leave Marshgate heading south through Fenwick Forest toward Stonebridge.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
        {
          id: 'open_storage',
          label: `Open Town Vault (${this.state.storage.length} stored)`,
          description: 'Swap or store sealed monsters inside Marshgate.',
          disabled: false,
          run: () => {
            this.subview = 'storage';
            this._emit(
              'narration',
              `You open Marshgate's seal vault; ${this.state.storage.length} sealed monster${this.state.storage.length === 1 ? '' : 's'} rest inside.`
            );
            this._notify();
          },
        },
      ];
      const anyAfflicted = this.state.party.some((m) => m.hp > 0 && Boolean(m.status));
      if ((this.state.items.salve || 0) > 0 && anyAfflicted) {
        list.push({
          id: 'road_salve',
          label: `Use an Apothecary Salve (${this.state.items.salve} left)`,
          description: 'Clear an active status ailment from a party monster.',
          disabled: false,
          run: () => {
            this.subview = 'road_salve';
            this._notify();
          },
        });
      }
      return list;
    }

    if (locId === 'thornwilds') {
      const step = this.state.flags.roadStep || 1;
      const total = this.world.ROAD_LENGTH || 4;
      const list = [
        {
          id: 'road_north',
          label: `Walk North toward Thornbury (Milepost ${step}/${total})`,
          description: 'Continue north through The Thornwilds toward Thornbury.',
          disabled: false,
          run: () => this._handleRoadWalk('north'),
        },
        {
          id: 'road_patrol',
          label: 'Search the Bramble Thickets',
          description: 'Hunt for wild monsters among the tangled briars of The Thornwilds.',
          disabled: false,
          run: () => this._handleRoadWalk('patrol'),
        },
        {
          id: 'road_south',
          label: 'Walk South toward Marshgate',
          description: 'Head back south through The Thornwilds toward Marshgate.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
      ];
      const anyHurt = this.state.party.some((m) => m.hp < this.engine.getMaxHp(m));
      if ((this.state.items.draught || 0) > 0 && anyHurt) {
        list.push({
          id: 'road_draught',
          label: `Use a Draught (${this.state.items.draught} left)`,
          description: 'Heal an injured monster in the wilds.',
          disabled: false,
          run: () => {
            this.subview = 'road_draught';
            this._notify();
          },
        });
      }
      const anyAfflicted = this.state.party.some((m) => m.hp > 0 && Boolean(m.status));
      if ((this.state.items.salve || 0) > 0 && anyAfflicted) {
        list.push({
          id: 'road_salve',
          label: `Use an Apothecary Salve (${this.state.items.salve} left)`,
          description: 'Clear an active status ailment from a party monster.',
          disabled: false,
          run: () => {
            this.subview = 'road_salve';
            this._notify();
          },
        });
      }
      return list;
    }

    if (locId === 'thornbury') {
      const wardenDefeated = this.world.isWardenDefeated(this.state, 'cassian-vole');
      const list = [
        {
          id: 'healers_hall',
          label: "Visit Thornbury Healer's Hall",
          description: 'Restore your whole party to full health for a fee of ten coin.',
          disabled: false,
          run: () => {
            const res = this.world.visitHealer(this.state, 'thornbury');
            this._emitAll(res.events);
            this.saveGame({ quiet: true });
            this._notify();
          },
        },
        {
          id: 'market_square',
          label: 'Enter Market Square and Apothecary',
          description: 'Purchase Seals, Draughts, and Apothecary Salves with your coin.',
          disabled: false,
          run: () => {
            this.subview = 'market';
            this._emit(
              'narration',
              `You step into Thornbury's Market Square and Apothecary with ${this.state.player.coin} coin in your purse. Stalls display Clay Seals, Iron Seals, Draughts, and green Apothecary Salves for ailments.`
            );
            this._notify();
          },
        },
        {
          id: 'challenge_warden',
          label: wardenDefeated
            ? 'Speak with Warden Cassian Vole (Victorious)'
            : 'Challenge Warden Cassian Vole',
          description: wardenDefeated
            ? 'You have already earned the Thorn Crest and Third Binding Page.'
            : 'Face Warden Cassian Vole and his Grass and Poison team for the third crest and third binding page.',
          disabled: false,
          run: () => {
            const res = this.world.challengeWarden(this.state, 'cassian-vole');
            this._emitAll(res.events);
            if (res.ok && res.encounter) {
              this._beginBattle(res.encounter.enemyTeam, res.encounter.battleOptions);
            } else {
              this._notify();
            }
          },
        },
        {
          id: 'road_south_thornwilds',
          label: 'Walk South into The Thornwilds',
          description: 'Leave Thornbury heading south through The Thornwilds toward Marshgate.',
          disabled: false,
          run: () => this._handleRoadWalk('south'),
        },
        {
          id: 'open_storage',
          label: `Open Town Vault (${this.state.storage.length} stored)`,
          description: 'Swap or store sealed monsters inside Thornbury.',
          disabled: false,
          run: () => {
            this.subview = 'storage';
            this._emit(
              'narration',
              `You open Thornbury's seal vault; ${this.state.storage.length} sealed monster${this.state.storage.length === 1 ? '' : 's'} rest inside.`
            );
            this._notify();
          },
        },
      ];
      const anyAfflicted = this.state.party.some((m) => m.hp > 0 && Boolean(m.status));
      if ((this.state.items.salve || 0) > 0 && anyAfflicted) {
        list.push({
          id: 'road_salve',
          label: `Use an Apothecary Salve (${this.state.items.salve} left)`,
          description: 'Clear an active status ailment from a party monster.',
          disabled: false,
          run: () => {
            this.subview = 'road_salve';
            this._notify();
          },
        });
      }
      return list;
    }

    return [];
  }

  _handleRoadWalk(direction) {
    const res = this.world.walkRoadStep(this.state, direction, this.rng);
    this._emitAll(res.events);
    if (res.arrivedTown) {
      this.saveGame({ quiet: true });
    }
    if (res.encounter) {
      this._beginBattle(res.encounter.enemyTeam, res.encounter.battleOptions);
      return;
    }
    // Veteran saves again: arriving at Stonebridge with the Warden beaten
    // and the ending unseen surfaces it on arrival.
    if (res.arrivedTown === 'stonebridge' && this._maybeShowDemoEnding()) {
      this.saveGame({ quiet: true });
    }
    this._notify();
  }

  invokeAction(idOrIndex) {
    const actions = this.getActions();
    let target = null;
    if (typeof idOrIndex === 'number') {
      target = actions[idOrIndex] || null;
    } else {
      target = actions.find((a) => a.id === idOrIndex) || null;
    }
    if (!target || target.disabled) return false;
    target.run();
    return true;
  }

  getBestiarySummary() {
    const allSpecies = this.engine.listAllSpecies();
    const seenMap = this.state?.bestiary?.seen || {};
    const sealedMap = this.state?.bestiary?.sealed || {};

    const entries = allSpecies.map((sp) => {
      const sealed = Boolean(sealedMap[sp.id]);
      const seen = Boolean(seenMap[sp.id]) || sealed;
      return {
        id: sp.id,
        name: seen ? sp.name : 'Unknown Monster',
        types: sealed ? sp.types : seen ? sp.types : [],
        stage: sp.stage,
        line: sp.line,
        seen,
        sealed,
        // Per design-world.md: pages are earned by sealing, not by seeing.
        pageText: sealed
          ? sp.description
          : seen
            ? `${sp.name} has been sighted in the wild, but its page remains blank until you bind it in a Seal.`
            : 'No tamer notes yet.',
      };
    });

    const seenCount = entries.filter((e) => e.seen).length;
    const sealedCount = entries.filter((e) => e.sealed).length;
    const activeEntry =
      entries.find((e) => e.id === this.selectedBestiaryId && e.seen) ||
      entries.find((e) => e.sealed) ||
      entries.find((e) => e.seen) ||
      null;

    return {
      total: entries.length,
      seenCount,
      sealedCount,
      entries,
      activeEntry,
    };
  }

  getSnapshot() {
    const actions = this.getActions().map((a, idx) => ({
      index: idx,
      key: idx < 9 ? String(idx + 1) : null,
      id: a.id,
      label: a.label,
      description: a.description,
      sprite: a.sprite || null,
      disabled: Boolean(a.disabled),
    }));

    if (this.screen === 'title' || !this.state) {
      return {
        screen: 'title',
        subview: 'title',
        hasSave: this.hasSave(),
        muted: this.sound ? this.sound.isMuted() : false,
        sources: this.sources,
        location: null,
        player: null,
        party: [],
        storageCount: 0,
        seals: { clay: 0, iron: 0, silver: 0, sovereign: 0 },
        items: { draught: 0, salve: 0 },
        battle: null,
        demoEnding: null,
        partyStatus: null,
        bestiary: this.getBestiarySummary(),
        actions,
      };
    }

    const loc = this.world.getLocation(this.state.player.location);
    const party = this.state.party.map((mon, idx) => {
      const sp = this.engine.getSpecies(mon.speciesId);
      const speciesName = sp?.name || mon.speciesId;
      const nickname =
        typeof mon.nickname === 'string' && mon.nickname.trim() ? mon.nickname.trim() : null;
      return {
        slot: idx + 1,
        speciesId: mon.speciesId,
        name: nickname || speciesName,
        speciesName,
        nickname,
        types: sp?.types || ['Normal'],
        level: mon.level,
        hp: mon.hp,
        maxHp: this.engine.getMaxHp(mon),
        status: mon.status || null,
        sealTier: mon.sealTier || 'clay',
      };
    });

    const battleView = this.battleSession ? this.battleSession.getView() : null;

    return {
      screen: 'play',
      subview: this.subview,
      hasSave: this.hasSave(),
      muted: this.sound ? this.sound.isMuted() : false,
      sources: this.sources,
      location: {
        id: loc.id,
        name: loc.name,
        safe: Boolean(loc.safe),
        roadStep: this.state.flags.roadStep || 0,
        roadLength: this.world.ROAD_LENGTH || 4,
      },
      player: {
        name: this.state.player.name,
        coin: this.state.player.coin,
        crests: [...(this.state.player.badges?.crests || [])],
        pages: [...(this.state.player.badges?.pages || [])],
        wardenDefeated: this.world.isWardenDefeated(this.state),
      },
      party,
      storageCount: this.state.storage.length,
      seals: { ...this.state.seals },
      items: { draught: 0, salve: 0, ...this.state.items },
      battle: battleView,
      demoEnding: this.demoEnding ? { ...this.demoEnding } : null,
      partyStatus:
        this.selectedPartyIndex !== null ? this.getPartyStatus(this.selectedPartyIndex) : null,
      bestiary: this.getBestiarySummary(),
      actions,
    };
  }
}

__exports.GameController = GameController;

});

__define("ui/music.js", function (__exports, __require, __dynImport) {
// Background music for SEALBOUND — original compositions, synthesized live
// with WebAudio (zero binary assets), one theme per kind of place.
// Themes chosen by Nick, Dec 26, 2026, from Atlas's sound sketches:
//   town — "Hymn at Dusk" (town-d-hymn-at-dusk.wav): slow warm pads + a
//          single soft melody. Safe places: Hollowbrook, the Lodge,
//          Stonebridge.
//   road — "Pebble Path" (road-d-pebble-path.wav): bouncy plucked hops
//          over a light stepping bass. The Miller's Road.
//   battle — "War Drum Hollow" (battle-a-war-drum-hollow.wav, Nick's pick
//          Dec 26, 2026): sparse low drum + plucked notes, quiet under the
//          combat sounds. Ordinary fights.
//   warden — "The Warden's Bell" (battle-c-wardens-bell.wav, Nick's pick
//          Dec 26, 2026): slow bell tolls over a low drone. Warden
//          challenges only.

function midi(m) {
  return 440.0 * Math.pow(2, (m - 69) / 12);
}

// Note tables: [startBeat, durBeats, midiNote]
const THEMES = {
  town: {
    bpm: 60,
    loopBeats: 16,
    tracks: [
      {
        wave: 'sine',
        gain: 0.16,
        notes: [
          [0, 2, 69], [2, 2, 72], [4, 2, 76], [6, 2, 74],
          [8, 2, 72], [10, 2, 69], [12, 2, 67], [14, 2, 69],
        ],
      },
      {
        wave: 'pad',
        gain: 0.05,
        notes: [
          [0, 4, 57], [0, 4, 60], [0, 4, 64],
          [4, 4, 53], [4, 4, 57], [4, 4, 60],
          [8, 4, 55], [8, 4, 59], [8, 4, 62],
          [12, 4, 57], [12, 4, 60], [12, 4, 64],
        ],
      },
    ],
  },
  road: {
    bpm: 112,
    loopBeats: 16,
    tracks: [
      {
        wave: 'pluck',
        gain: 0.18,
        notes: [
          [0, 0.5, 72], [1, 0.5, 76], [1.5, 0.5, 79], [2.5, 0.5, 76],
          [3, 0.5, 81], [4, 0.5, 79], [5, 0.5, 76], [5.5, 0.5, 74],
          [6.5, 0.5, 76], [7, 0.5, 79], [8, 0.5, 81], [9, 0.5, 79],
          [9.5, 0.5, 76], [10.5, 0.5, 74], [11, 0.5, 72], [12, 0.5, 74],
          [13, 0.5, 76], [14, 0.5, 74], [15, 1, 72],
        ],
      },
      {
        wave: 'triangle',
        gain: 0.12,
        notes: [
          [0, 1, 48], [2, 1, 43], [4, 1, 45], [6, 1, 43],
          [8, 1, 48], [10, 1, 43], [12, 1, 45], [14, 1, 43],
        ],
      },
    ],
  },
  battle: {
    bpm: 92,
    loopBeats: 8,
    tracks: [
      {
        wave: 'drum',
        gain: 0.5,
        notes: [
          [0, 0.5, 38], [4, 0.5, 38],
        ],
      },
      {
        wave: 'drum',
        gain: 0.3,
        notes: [
          [2, 0.4, 36], [6, 0.4, 36], [7.5, 0.4, 36],
        ],
      },
      {
        wave: 'pluck',
        gain: 0.15,
        notes: [
          [0, 1.5, 50], [1.5, 1.5, 53], [3, 1.5, 57],
          [4, 1.5, 50], [5.5, 1.5, 53], [7, 1, 57],
        ],
      },
      {
        wave: 'sine',
        gain: 0.09,
        notes: [
          [0, 4, 38], [4, 4, 38],
        ],
      },
    ],
  },
  warden: {
    bpm: 76,
    loopBeats: 8,
    tracks: [
      {
        wave: 'bell',
        gain: 0.13,
        notes: [
          [0, 3, 50], [2, 3, 45], [4, 3, 50], [6, 3, 45],
        ],
      },
      {
        wave: 'sine',
        gain: 0.11,
        notes: [
          [0, 8, 38],
        ],
      },
      {
        wave: 'pluck',
        gain: 0.09,
        notes: [
          [5, 2, 53],
        ],
      },
      {
        wave: 'drum',
        gain: 0.16,
        notes: [
          [3, 0.5, 36], [7, 0.5, 36],
        ],
      },
    ],
  },
};

class MusicEngine {
  constructor(soundEngine = null) {
    this.sound = soundEngine;
    this.ctx = null;
    this.timer = null;
    this.themeName = null;
    this.nextNoteTime = 0;
    this.nextBeat = 0;
  }

  _ensureContext() {
    if (this.sound && typeof this.sound._ensureContext === 'function') {
      this.ctx = this.sound._ensureContext();
      return this.ctx;
    }
    if (this.ctx) return this.ctx;
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.ctx = new AudioCtx();
    } catch {
      this.ctx = null;
    }
    return this.ctx;
  }

  _isMuted() {
    return this.sound ? this.sound.isMuted() : false;
  }

  play(themeName) {
    if (!THEMES[themeName]) return false;
    if (this.themeName === themeName && this.timer) return true;
    this.stop();
    const ctx = this._ensureContext();
    if (!ctx) return false;
    this.themeName = themeName;
    this.nextBeat = 0;
    this.nextNoteTime = ctx.currentTime + 0.06;
    this.timer = setInterval(() => this._schedule(), 90);
    this._schedule();
    return true;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.themeName = null;
  }

  currentTheme() {
    return this.themeName;
  }

  _schedule() {
    const theme = THEMES[this.themeName];
    if (!theme) return;
    const ctx = this.ctx;
    if (!ctx) return;
    const beatDur = 60 / theme.bpm;
    while (this.nextNoteTime < ctx.currentTime + 0.25) {
      if (!this._isMuted()) {
        this._scheduleBeat(theme, this.nextBeat, this.nextNoteTime, beatDur);
      }
      this.nextBeat = (this.nextBeat + 1) % theme.loopBeats;
      this.nextNoteTime += beatDur;
    }
  }

  _scheduleBeat(theme, beat, when, beatDur) {
    for (const track of theme.tracks) {
      for (const [start, dur, note] of track.notes) {
        if (start < beat || start >= beat + 1) continue;
        this._playNote(
          midi(note),
          when + (start - beat) * beatDur,
          dur * beatDur,
          track.wave,
          track.gain
        );
      }
    }
  }

  _playNote(freq, when, dur, wave, gainPeak) {
    const ctx = this.ctx;
    if (wave === 'drum') {
      // Low thump: a sine that falls in pitch and dies fast.
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq * 3.2, when);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, freq * 1.1), when + 0.22);
      gainNode.gain.setValueAtTime(gainPeak, when);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, when + Math.max(0.25, dur));
      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.start(when);
      osc.stop(when + Math.max(0.25, dur) + 0.05);
      return;
    }
    if (wave === 'bell') {
      // Toll: fundamental + an inharmonic partial, both decaying slowly.
      for (const [mult, amp] of [[1, 1], [2.76, 0.35]]) {
        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq * mult, when);
        gainNode.gain.setValueAtTime(gainPeak * amp, when);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, when + dur);
        osc.connect(gainNode);
        gainNode.connect(ctx.destination);
        osc.start(when);
        osc.stop(when + dur + 0.05);
      }
      return;
    }
    const osc = ctx.createOscillator();
    const gainNode = ctx.createGain();
    if (wave === 'pad') {
      osc.type = 'sine';
      gainNode.gain.setValueAtTime(0.0001, when);
      gainNode.gain.linearRampToValueAtTime(gainPeak, when + dur * 0.3);
      gainNode.gain.linearRampToValueAtTime(0.0001, when + dur);
    } else if (wave === 'pluck') {
      osc.type = 'sine';
      gainNode.gain.setValueAtTime(gainPeak, when);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, when + Math.max(0.12, dur));
    } else {
      osc.type = wave;
      gainNode.gain.setValueAtTime(0.0001, when);
      gainNode.gain.linearRampToValueAtTime(gainPeak, when + Math.min(0.02, dur * 0.2));
      gainNode.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    }
    osc.frequency.setValueAtTime(freq, when);
    osc.connect(gainNode);
    gainNode.connect(ctx.destination);
    osc.start(when);
    osc.stop(when + dur + 0.05);
  }
}

__exports.MusicEngine = MusicEngine;
__exports.THEMES = THEMES;

});

__define("ui/narration.js", function (__exports, __require, __dynImport) {
// Narration Bus for SEALBOUND.
// Every player-visible event is emitted as { type, text } where text is a full spoken sentence.

const EVENT_TO_CUE = {
  catch_strain: 'catch_strain',
  seal_strain: 'catch_strain',
  seal_throw: 'seal_throw',
  seal_wrap: 'seal_throw',
  seal_set: 'seal_set',
  seal_crack: 'seal_crack',
  level_up: 'level_up',
  evolution: 'level_up',
  warden_win: 'warden_win',
  warden_defeat: 'warden_win',
  warden_reward: 'warden_win',
  encounter: 'encounter',
  battle_start: 'encounter',
  heal: 'heal',
  item_use: 'heal',
  hit: 'hit',
  damage: 'hit',
  critical_hit: 'hit',
  reward: 'reward',
  battle_win: 'reward',
  coin: 'reward',
  starter: 'reward',
  seal_party: 'reward',
  seal_storage: 'reward',
  loss: 'loss',
  battle_loss: 'loss',
  whiteout: 'loss',
};

class NarrationBus {
  constructor(soundEngine = null, { maxEntries = 250 } = {}) {
    this.soundEngine = soundEngine;
    this.maxEntries = maxEntries;
    this.entries = [];
    this.listeners = new Set();
    this.clearListeners = new Set();
    this._seq = 0;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeClear(listener) {
    this.clearListeners.add(listener);
    return () => this.clearListeners.delete(listener);
  }

  emit(event) {
    if (!event || typeof event.text !== 'string') return null;
    const text = event.text.trim();
    if (!text) return null;

    const normalized = {
      id: ++this._seq,
      type: event.type || 'narration',
      text,
      timestamp: Date.now(),
    };

    this.entries.push(normalized);
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }

    const cue = EVENT_TO_CUE[normalized.type];
    if (cue && this.soundEngine) {
      this.soundEngine.play(cue);
    }

    for (const fn of this.listeners) {
      fn(normalized);
    }
    return normalized;
  }

  emitAll(events) {
    if (!Array.isArray(events)) return [];
    const emitted = [];
    for (const ev of events) {
      const res = this.emit(ev);
      if (res) emitted.push(res);
    }
    return emitted;
  }

  clear() {
    this.entries = [];
    for (const fn of this.clearListeners) {
      fn();
    }
  }

  getEntries() {
    return [...this.entries];
  }

  getLast() {
    return this.entries.length ? this.entries[this.entries.length - 1] : null;
  }

  repeatLast() {
    const last = this.getLast();
    if (!last) {
      return this.emit({ type: 'system', text: 'There is nothing in the chronicle to repeat yet.' });
    }
    return this.emit({ type: 'system', text: `Repeated: ${last.text}` });
  }
}

__exports.NarrationBus = NarrationBus;

});

__define("ui/scenes.js", function (__exports, __require, __dynImport) {
// Place scenes for SEALBOUND — original hand-drawn inline SVG backdrops,
// one per place in the proof slice, in the same flat storybook style as
// ui/sprites.js. The scene stage is a sighted-player backdrop ONLY: it is
// aria-hidden, carries no words, and adds nothing to the narration — every
// fact about a place lives in the location banner and the spoken log.
//
// The visual arc is Nick's design (Dec 26, 2026): Hollowbrook is a poor,
// unwalled village with its defences broken down; the road is alive with
// small detail; Stonebridge is visibly a proper walled town. Poor village
// to walled town must read at a glance.

const SC = (placeId, inner) =>
  `<svg viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg" role="img" focusable="false" preserveAspectRatio="xMidYMid slice" data-scene="${placeId}">${inner}</svg>`;

// A small thatched cottage. x/y = ground point at the door's base centre.
function cottage(x, y, w, h, { wall = '#d9c39a', roof = '#8a6d3b', lit = true } = {}) {
  const hw = w / 2;
  const top = y - h;
  return `
    <rect x="${x - hw}" y="${top + h * 0.38}" width="${w}" height="${h * 0.62}" fill="${wall}"/>
    <path d="M${x - hw - 5} ${top + h * 0.42} L${x} ${top} L${x + hw + 5} ${top + h * 0.42} L${x + hw - 3} ${top + h * 0.42} L${x} ${top + 7} L${x - hw + 3} ${top + h * 0.42} Z" fill="${roof}"/>
    <rect x="${x - 4}" y="${y - h * 0.34}" width="8" height="${h * 0.34}" fill="#5d4630"/>
    <rect x="${x - hw + 6}" y="${top + h * 0.55}" width="7" height="7" fill="${lit ? '#ffd94d' : '#4a4238'}"/>
    <rect x="${x + hw - 13}" y="${top + h * 0.55}" width="7" height="7" fill="${lit ? '#ffd94d' : '#4a4238'}"/>`;
}

function grassTufts(points, color = '#6f9a52') {
  return points
    .map(([x, y]) => `<path d="M${x} ${y} q1.5 -7 3 -8 M${x + 3} ${y} q0 -8 2 -10 M${x + 6} ${y} q-0.5 -7 2 -8" stroke="${color}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`)
    .join('');
}

function tree(x, y, s = 1, leaf = '#5d8a46') {
  return `
    <rect x="${x - 2.5 * s}" y="${y - 26 * s}" width="${5 * s}" height="${26 * s}" fill="#6e4f30"/>
    <circle cx="${x}" cy="${y - 38 * s}" r="${17 * s}" fill="${leaf}"/>
    <circle cx="${x - 13 * s}" cy="${y - 28 * s}" r="${11 * s}" fill="${leaf}"/>
    <circle cx="${x + 13 * s}" cy="${y - 28 * s}" r="${11 * s}" fill="${leaf}"/>`;
}

// A simple perched raven silhouette (echoes the raven sprite's palette).
function raven(x, y, s = 1) {
  return `
    <ellipse cx="${x}" cy="${y}" rx="${7 * s}" ry="${5 * s}" fill="#2e2f38"/>
    <circle cx="${x - 6 * s}" cy="${y - 4 * s}" r="${3.6 * s}" fill="#35363f"/>
    <path d="M${x - 9 * s} ${y - 4 * s} L${x - 13 * s} ${y - 2.4 * s} L${x - 9 * s} ${y - 1 * s} Z" fill="#c9a227"/>
    <path d="M${x + 6 * s} ${y - 1 * s} L${x + 12 * s} ${y + 2 * s} L${x + 5 * s} ${y + 3 * s} Z" fill="#23242c"/>`;
}

const SCENES = {
  // Hollowbrook: a small, poor, UNWALLED village. Thatched cottages, the
  // village stall, and the old palisade broken down in the foreground —
  // gaps, a leaning post, fallen timbers, rubble. Canon: the village
  // earns real walls only at the story's end.
  hollowbrook: SC('hollowbrook', `
    <rect width="320" height="180" fill="#cfeaf5"/>
    <circle cx="282" cy="26" r="13" fill="#ffe9a3"/>
    <path d="M0 108 Q 60 84 130 100 Q 210 82 320 102 L320 132 L0 132 Z" fill="#9db98a"/>
    <rect y="126" width="320" height="54" fill="#a5cc83"/>
    <path d="M138 180 Q 152 152 160 128 L176 128 Q 170 154 172 180 Z" fill="#c9b083"/>
    ${cottage(66, 128, 54, 52)}
    ${cottage(238, 126, 44, 42, { wall: '#d3ba8d' })}
    ${cottage(292, 128, 38, 36, { wall: '#cdb488', lit: false })}
    <path d="M96 118 h6 M99 112 v12 M150 120 h6 M153 114 v12" stroke="#7a6248" stroke-width="2"/>
    <circle cx="99" cy="110" r="2.4" fill="#d84f3d"/><circle cx="153" cy="112" r="2.4" fill="#ffd94d"/>
    <g>
      <rect x="128" y="104" width="4" height="24" fill="#6e4f30"/>
      <rect x="168" y="104" width="4" height="24" fill="#6e4f30"/>
      <path d="M124 104 L150 94 L176 104 L176 110 L124 110 Z" fill="#b0512f"/>
      <path d="M138 104 L150 97 L162 104 L162 110 L138 110 Z" fill="#e8e2d4"/>
      <rect x="126" y="110" width="48" height="5" fill="#8a6d3b"/>
      <circle cx="136" cy="107" r="3" fill="#a06a42"/><circle cx="146" cy="107" r="3" fill="#8a8d84"/><circle cx="158" cy="107" r="3" fill="#a06a42"/>
      <rect x="130" y="118" width="10" height="8" fill="#96754a"/><rect x="160" y="118" width="10" height="8" fill="#96754a"/>
    </g>
    <g>
      <rect x="6" y="146" width="7" height="26" fill="#7a6248"/>
      <rect x="24" y="148" width="7" height="24" fill="#7a6248"/>
      <rect x="42" y="147" width="7" height="25" fill="#7a6248"/>
      <rect x="86" y="149" width="7" height="23" fill="#7a6248"/>
      <rect x="104" y="147" width="7" height="25" fill="#7a6248"/>
      <rect x="216" y="148" width="7" height="24" fill="#7a6248"/>
      <rect x="296" y="147" width="7" height="25" fill="#7a6248"/>
      <rect x="312" y="148" width="7" height="24" fill="#7a6248"/>
      <rect x="238" y="150" width="7" height="24" fill="#7a6248" transform="rotate(16 241 162)"/>
      <rect x="188" y="168" width="34" height="6" rx="3" fill="#6e4f30" transform="rotate(-4 205 171)"/>
      <ellipse cx="70" cy="172" rx="8" ry="4" fill="#8d8d84"/><ellipse cx="82" cy="174" rx="6" ry="3" fill="#a8a89e"/>
      <ellipse cx="258" cy="173" rx="7" ry="3.6" fill="#8d8d84"/><ellipse cx="272" cy="170" rx="5" ry="3" fill="#a8a89e"/>
      <rect x="0" y="152" width="130" height="4" fill="#8a7350" opacity="0.55"/>
      <rect x="206" y="152" width="114" height="4" fill="#8a7350" opacity="0.55"/>
    </g>
    ${grassTufts([[20, 140], [120, 142], [196, 140], [286, 142], [150, 166]])}
  `),

  // The Royal Bestiarist's Lodge: a sturdy timber lodge on the lane — log
  // walls, a hanging seal-disc sign, a kiln bench with fresh clay discs,
  // and a small pen for creatures under study.
  lodge: SC('lodge', `
    <rect width="320" height="180" fill="#d8ecdf"/>
    <circle cx="34" cy="24" r="12" fill="#ffe9a3"/>
    <path d="M0 106 Q 90 88 180 100 Q 260 90 320 104 L320 132 L0 132 Z" fill="#93b47e"/>
    <rect y="126" width="320" height="54" fill="#a0c47e"/>
    ${tree(292, 128, 1.05)}
    ${tree(24, 130, 0.85, '#527a3c')}
    <path d="M120 180 Q 138 154 148 130 L166 130 Q 160 156 164 180 Z" fill="#c9b083"/>
    <g>
      <rect x="102" y="66" width="116" height="62" fill="#9a7a52"/>
      <path d="M96 70 L160 34 L224 70 L214 70 L160 44 L106 70 Z" fill="#5d4630"/>
      <rect x="102" y="78" width="116" height="3" fill="#7d6240"/>
      <rect x="102" y="92" width="116" height="3" fill="#7d6240"/>
      <rect x="102" y="106" width="116" height="3" fill="#7d6240"/>
      <rect x="196" y="40" width="12" height="20" fill="#8d8d84"/>
      <path d="M202 36 q-4 -8 2 -12 q7 -4 4 -11" stroke="#e8e4da" stroke-width="3" fill="none" stroke-linecap="round" opacity="0.75"/>
      <rect x="150" y="94" width="20" height="34" fill="#3a2c1e"/>
      <rect x="150" y="94" width="20" height="34" fill="none" stroke="#5d4630" stroke-width="2"/>
      <circle cx="160" cy="106" r="5" fill="#ffd94d" opacity="0.85"/>
      <rect x="112" y="82" width="14" height="12" fill="#ffd94d"/>
      <rect x="112" y="82" width="14" height="12" fill="none" stroke="#5d4630" stroke-width="2"/>
      <rect x="194" y="82" width="14" height="12" fill="#ffd94d"/>
      <rect x="194" y="82" width="14" height="12" fill="none" stroke="#5d4630" stroke-width="2"/>
      <rect x="96" y="126" width="128" height="5" fill="#6e4f30"/>
      <rect x="86" y="58" width="34" height="4" fill="#5d4630"/>
      <path d="M118 62 v8" stroke="#5d4630" stroke-width="2"/>
      <circle cx="118" cy="76" r="6" fill="#a06a42"/>
      <circle cx="118" cy="76" r="3.4" fill="#c49a6d"/>
    </g>
    <g>
      <rect x="238" y="118" width="52" height="5" fill="#6e4f30"/>
      <rect x="240" y="123" width="4" height="9" fill="#6e4f30"/><rect x="284" y="123" width="4" height="9" fill="#6e4f30"/>
      <circle cx="248" cy="114" r="4.4" fill="#b57e52"/><circle cx="258" cy="114" r="4.4" fill="#a06a42"/>
      <circle cx="268" cy="114" r="4.4" fill="#b57e52"/><circle cx="278" cy="114" r="4.4" fill="#a06a42"/>
      <rect x="246" y="104" width="16" height="10" fill="#7a4a8c"/>
      <rect x="249" y="106" width="10" height="2" fill="#e8e2d4"/>
    </g>
    <g stroke="#7a6248" stroke-width="3" stroke-linecap="round">
      <path d="M28 138 h56 M28 148 h56"/>
      <path d="M28 132 v22 M56 132 v22 M84 132 v22" fill="none"/>
    </g>
    <ellipse cx="56" cy="144" rx="10" ry="4" fill="#7fb2d9"/>
    ${grassTufts([[110, 146], [206, 148], [262, 160], [44, 166]])}
  `),

  // The Miller's Road: a dirt road winding to the horizon — where the
  // tiny walls of Stonebridge wait — with a laden wagon resting at the
  // verge, ravens watching from its rail, hedges, fences and one big tree.
  'millers-road': SC('millers-road', `
    <rect width="320" height="180" fill="#bfe3f2"/>
    <circle cx="46" cy="24" r="12" fill="#ffe9a3"/>
    <path d="M196 96 L204 82 L212 96 Z" fill="#8d8d84"/>
    <rect x="188" y="94" width="32" height="8" fill="#a8a89e"/>
    <path d="M0 104 Q 80 90 170 98 Q 250 92 320 102 L320 132 L0 132 Z" fill="#93b47e"/>
    <rect y="124" width="320" height="56" fill="#a5cc83"/>
    <path d="M128 180 L168 104 L186 104 L212 180 Z" fill="#c9b083"/>
    <path d="M146 168 L182 112 M158 150 L188 118" stroke="#b39a6d" stroke-width="2" fill="none" opacity="0.7"/>
    <g fill="#5d8a46">
      <ellipse cx="26" cy="118" rx="26" ry="10"/><ellipse cx="66" cy="112" rx="22" ry="9"/>
      <ellipse cx="262" cy="112" rx="24" ry="9"/><ellipse cx="300" cy="118" rx="22" ry="10"/>
    </g>
    ${tree(282, 132, 1.2)}
    <g stroke="#7a6248" stroke-width="3" stroke-linecap="round">
      <path d="M6 140 h74 M6 150 h74" fill="none"/>
      <path d="M8 134 v22 M38 134 v22 M68 134 v22" fill="none"/>
    </g>
    <g>
      <rect x="86" y="112" width="62" height="16" fill="#96754a"/>
      <rect x="86" y="106" width="62" height="7" fill="#7d6240"/>
      <path d="M90 106 v22 M102 106 v22 M132 106 v22 M144 106 v22" stroke="#6e4f30" stroke-width="2"/>
      <ellipse cx="104" cy="102" rx="11" ry="7" fill="#d9c39a"/>
      <ellipse cx="126" cy="100" rx="12" ry="8" fill="#cdb488"/>
      <circle cx="98" cy="134" r="11" fill="none" stroke="#5d4630" stroke-width="4"/>
      <path d="M98 124 v20 M88 134 h20 M91 127 l14 14 M105 127 l-14 14" stroke="#5d4630" stroke-width="2"/>
      <circle cx="140" cy="134" r="11" fill="none" stroke="#5d4630" stroke-width="4"/>
      <path d="M140 124 v20 M130 134 h20 M133 127 l14 14 M147 127 l-14 14" stroke="#5d4630" stroke-width="2"/>
      <path d="M148 122 l20 8 M148 128 l18 10" stroke="#6e4f30" stroke-width="3" stroke-linecap="round"/>
      ${raven(112, 96, 0.9)}
      ${raven(94, 98, 0.75)}
    </g>
    <path d="M222 138 l4 -12 4 12 Z" fill="#8d8d84"/>
    <rect x="220" y="136" width="12" height="10" fill="#a8a89e"/>
    ${grassTufts([[36, 168], [96, 160], [238, 156], [268, 168], [150, 140]], '#5d8a46')}
  `),

  // Bramble Farm: a working tenant farm — farmhouse, barn, fenced crop
  // rows of cabbages and bean poles, and two of Farmer Bramble's problem
  // hares loose in the field.
  'bramble-farm': SC('bramble-farm', `
    <rect width="320" height="180" fill="#d5edf7"/>
    <circle cx="278" cy="24" r="12" fill="#ffe9a3"/>
    <path d="M0 104 Q 100 90 200 98 Q 270 92 320 102 L320 130 L0 130 Z" fill="#9db98a"/>
    <rect y="124" width="320" height="56" fill="#a5cc83"/>
    ${cottage(56, 126, 50, 46, { wall: '#e0cda3' })}
    <g>
      <rect x="238" y="84" width="58" height="42" fill="#9c4a34"/>
      <path d="M232 86 L267 62 L302 86 Z" fill="#6e4f30"/>
      <rect x="252" y="96" width="30" height="30" fill="#7d3a28"/>
      <path d="M252 96 L282 126 M282 96 L252 126" stroke="#5d2c1e" stroke-width="3"/>
      <rect x="260" y="70" width="14" height="10" fill="#d9c39a"/>
    </g>
    ${tree(196, 128, 0.9, '#527a3c')}
    <g stroke="#7a6248" stroke-width="3" stroke-linecap="round">
      <path d="M8 140 h150 M8 150 h150" fill="none"/>
      <path d="M10 134 v22 M48 134 v22 M86 134 v22 M124 134 v22 M156 134 v22" fill="none"/>
    </g>
    <g>
      <path d="M20 164 L150 158 M30 174 L152 168" stroke="#8a9a5b" stroke-width="2"/>
      <circle cx="44" cy="162" r="4" fill="#6f9a52"/><circle cx="76" cy="161" r="4" fill="#79a85a"/>
      <circle cx="108" cy="160" r="4" fill="#6f9a52"/><circle cx="58" cy="172" r="4" fill="#79a85a"/>
      <circle cx="92" cy="171" r="4" fill="#6f9a52"/><circle cx="124" cy="170" r="4" fill="#79a85a"/>
      <path d="M196 158 l6 -14 6 14 M196 158 l12 0 M228 160 l6 -14 6 14 M228 160 l12 0" stroke="#7a6248" stroke-width="2" fill="none"/>
      <path d="M202 144 q4 -6 8 -2 M234 146 q4 -6 8 -2" stroke="#5d8a46" stroke-width="2" fill="none"/>
    </g>
    <g>
      <ellipse cx="182" cy="166" rx="8" ry="5.4" fill="#b98d63"/>
      <path d="M176 158 q-1 -8 1 -11 M180 158 q1 -8 3 -10" stroke="#b98d63" stroke-width="2.4" fill="none" stroke-linecap="round"/>
      <circle cx="175" cy="162" r="3.6" fill="#c49a6d"/>
      <ellipse cx="268" cy="170" rx="8" ry="5.4" fill="#b98d63"/>
      <path d="M262 162 q-1 -8 1 -11 M266 162 q1 -8 3 -10" stroke="#b98d63" stroke-width="2.4" fill="none" stroke-linecap="round"/>
      <circle cx="261" cy="166" r="3.6" fill="#c49a6d"/>
    </g>
    <path d="M150 180 Q 158 156 164 132 L178 132 Q 172 158 176 180 Z" fill="#c9b083"/>
  `),

  // Stonebridge: a proper walled market town — tall intact stone walls,
  // twin towers, the North Gate, slate rooftops and market stalls, and
  // the stone bridge over the river in front. Everything Hollowbrook is
  // not, at a glance.
  stonebridge: SC('stonebridge', `
    <rect width="320" height="180" fill="#b8dcf0"/>
    <circle cx="36" cy="22" r="12" fill="#ffe9a3"/>
    <path d="M0 100 Q 90 88 190 96 Q 260 90 320 98 L320 118 L0 118 Z" fill="#8fae7c"/>
    <g>
      <path d="M28 96 L44 74 L60 96 Z" fill="#5d6e84"/>
      <rect x="34" y="94" width="20" height="14" fill="#cdb488"/>
      <path d="M120 92 L138 68 L156 92 Z" fill="#5d6e84"/>
      <rect x="128" y="90" width="20" height="16" fill="#d9c39a"/>
      <path d="M238 94 L254 72 L270 94 Z" fill="#5d6e84"/>
      <rect x="244" y="92" width="20" height="14" fill="#cdb488"/>
    </g>
    <g>
      <rect x="8" y="92" width="304" height="46" fill="#9a9a92"/>
      <path d="M8 106 h304 M8 120 h304 M40 92 v14 M84 92 v14 M128 92 v14 M192 92 v14 M236 92 v14 M280 92 v14 M62 106 v14 M106 106 v14 M214 106 v14 M258 106 v14" stroke="#7c7c72" stroke-width="1.6"/>
      <path d="M8 92 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h16 v-8 h14 v8 h8" fill="#9a9a92"/>
      <rect x="14" y="66" width="30" height="72" fill="#a8a89e"/>
      <path d="M10 68 L29 48 L48 68 Z" fill="#5d6e84"/>
      <path d="M29 50 v-8" stroke="#4a4438" stroke-width="2"/>
      <path d="M29 42 l12 3 -12 3 Z" fill="#d84f3d"/>
      <rect x="24" y="84" width="10" height="14" fill="#4a4438"/>
      <rect x="276" y="66" width="30" height="72" fill="#a8a89e"/>
      <path d="M272 68 L291 48 L310 68 Z" fill="#5d6e84"/>
      <path d="M291 50 v-8" stroke="#4a4438" stroke-width="2"/>
      <path d="M291 42 l12 3 -12 3 Z" fill="#e0b153"/>
      <rect x="286" y="84" width="10" height="14" fill="#4a4438"/>
      <path d="M138 138 v-26 a22 22 0 0 1 44 0 v26 Z" fill="#3a362e"/>
      <path d="M138 138 v-26 a22 22 0 0 1 44 0 v26" fill="none" stroke="#7c7c72" stroke-width="3"/>
      <path d="M146 112 v26 M154 106 v32 M162 104 v34 M170 106 v32 M178 112 v26" stroke="#55554e" stroke-width="2"/>
      <path d="M138 122 h44" stroke="#55554e" stroke-width="2"/>
    </g>
    <g>
      <rect x="56" y="118" width="4" height="18" fill="#6e4f30"/>
      <rect x="96" y="118" width="4" height="18" fill="#6e4f30"/>
      <path d="M52 118 L78 106 L104 118 L104 123 L52 123 Z" fill="#b0512f"/>
      <path d="M64 118 L78 109 L92 118 L92 123 L64 123 Z" fill="#e8e2d4"/>
      <rect x="54" y="123" width="48" height="4" fill="#8a6d3b"/>
      <rect x="216" y="118" width="4" height="18" fill="#6e4f30"/>
      <rect x="256" y="118" width="4" height="18" fill="#6e4f30"/>
      <path d="M212 118 L238 106 L264 118 L264 123 L212 123 Z" fill="#3f7d4e"/>
      <path d="M224 118 L238 109 L252 118 L252 123 L224 123 Z" fill="#e8e2d4"/>
      <rect x="214" y="123" width="48" height="4" fill="#8a6d3b"/>
      <rect x="60" y="128" width="9" height="8" fill="#96754a"/>
      <rect x="226" y="128" width="9" height="8" fill="#96754a"/>
      <ellipse cx="240" cy="131" rx="5" ry="6" fill="#7d3a28"/>
    </g>
    <rect y="140" width="320" height="40" fill="#7fb2d9"/>
    <path d="M0 148 q20 -4 40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0" stroke="#a8d4f0" stroke-width="2" fill="none" opacity="0.8"/>
    <path d="M0 164 q20 -4 40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0" stroke="#a8d4f0" stroke-width="2" fill="none" opacity="0.6"/>
    <g>
      <path d="M96 180 L104 146 a56 20 0 0 1 112 0 L224 180 Z" fill="#a8a89e"/>
      <path d="M104 148 a56 20 0 0 1 112 0" fill="none" stroke="#7c7c72" stroke-width="3"/>
      <path d="M96 156 h128 M100 166 h120" stroke="#7c7c72" stroke-width="1.6"/>
      <rect x="100" y="140" width="6" height="8" fill="#8d8d84"/><rect x="156" y="134" width="6" height="8" fill="#8d8d84"/><rect x="214" y="140" width="6" height="8" fill="#8d8d84"/>
    </g>
  `),

  // Fenwick Forest: a deep mossy wood of alder and birch, misty light
  // filtering between tall trunks, ferns, a fallen mossy log, and a pale
  // marsh wisp hovering in the green dusk.
  'fenwick-forest': SC('fenwick-forest', `
    <rect width="320" height="180" fill="#a8c7b8"/>
    <ellipse cx="164" cy="48" rx="90" ry="34" fill="#d7e8dc" opacity="0.55"/>
    <rect y="114" width="320" height="66" fill="#4f744a"/>
    <path d="M126 180 Q 154 146 164 114 L182 114 Q 174 148 196 180 Z" fill="#6f8058"/>
    <g fill="#46683f">
      <circle cx="32" cy="44" r="34"/><circle cx="88" cy="36" r="38"/><circle cx="152" cy="28" r="36"/>
      <circle cx="222" cy="34" r="38"/><circle cx="284" cy="42" r="36"/>
    </g>
    <g fill="#573f2a">
      <rect x="20" y="42" width="16" height="84"/><rect x="74" y="34" width="14" height="90"/>
      <rect x="226" y="36" width="15" height="92"/><rect x="278" y="40" width="18" height="88"/>
    </g>
    <g fill="#d8d4c5">
      <rect x="122" y="46" width="8" height="72"/><rect x="196" y="48" width="9" height="74"/>
    </g>
    <rect x="28" y="138" width="76" height="13" rx="6" fill="#644a32"/>
    <path d="M36 138 q12 -6 24 -2 q16 -5 30 0" stroke="#78a65a" stroke-width="4" fill="none" stroke-linecap="round"/>
    <circle cx="246" cy="108" r="6" fill="#b8e3eb" opacity="0.55"/>
    <circle cx="246" cy="108" r="3" fill="#eefafc"/>
    ${grassTufts([[18, 160], [64, 168], [116, 152], [218, 158], [272, 166], [294, 148]], '#3b5c34')}
  `),

  // Marshgate: a walled fen-town standing over the river ford, timbered
  // gatehouse, stone walls, thatched reed-cutters' guildhall with sheaves
  // of sedge and a moored punt on the black fen water.
  marshgate: SC('marshgate', `
    <rect width="320" height="180" fill="#b4d3de"/>
    <circle cx="280" cy="26" r="11" fill="#f7e7b4"/>
    <path d="M0 104 Q 90 92 190 100 Q 260 94 320 102 L320 122 L0 122 Z" fill="#779674"/>
    <g>
      <rect x="16" y="92" width="288" height="44" fill="#8b8e84"/>
      <path d="M16 92 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7 h18 v-7 h14 v7" fill="#8b8e84"/>
      <rect x="122" y="66" width="76" height="70" fill="#7f6a4e"/>
      <path d="M114 68 L160 44 L206 68 Z" fill="#4f5f68"/>
      <path d="M142 136 v-28 a18 18 0 0 1 36 0 v28 Z" fill="#322e28"/>
      <rect x="34" y="76" width="46" height="32" fill="#c7b58c"/>
      <path d="M28 78 L57 58 L86 78 Z" fill="#7d6439"/>
      <rect x="234" y="78" width="48" height="30" fill="#bfae86"/>
      <path d="M228 80 L258 60 L288 80 Z" fill="#6f5a34"/>
    </g>
    <rect y="136" width="320" height="44" fill="#5e8796"/>
    <path d="M0 148 q24 -3 48 0 t48 0 t48 0 t48 0 t48 0 t48 0" stroke="#8ab2bf" stroke-width="2" fill="none" opacity="0.7"/>
    <g>
      <path d="M138 180 L146 136 L174 136 L184 180 Z" fill="#8b7352"/>
      <path d="M142 146 h36 M140 158 h40 M138 170 h44" stroke="#685236" stroke-width="2"/>
    </g>
    <g>
      <path d="M36 164 L84 164 L78 172 L42 172 Z" fill="#4b3a28"/>
      <rect x="46" y="156" width="24" height="8" rx="3" fill="#b49a56"/>
    </g>
    ${grassTufts([[12, 166], [24, 170], [244, 168], [268, 162], [292, 170]], '#567a48')}
  `),

  // The Thornwilds: an overgrown, bramble-choked sunken road flanked by
  // dark knotted blackthorn walls and tangled vines under a hazy sky.
  thornwilds: SC('thornwilds', `
    <rect width="320" height="180" fill="#c7d8c2"/>
    <circle cx="52" cy="28" r="12" fill="#f5e3ab"/>
    <path d="M0 100 Q 80 86 160 98 Q 240 86 320 100 L320 128 L0 128 Z" fill="#6b8558"/>
    <rect y="120" width="320" height="60" fill="#77915c"/>
    <path d="M126 180 L158 106 L178 106 L210 180 Z" fill="#9c8a68"/>
    <g fill="#3f5934">
      <ellipse cx="44" cy="112" rx="54" ry="26"/><ellipse cx="104" cy="118" rx="36" ry="20"/>
      <ellipse cx="276" cy="112" rx="54" ry="26"/><ellipse cx="222" cy="118" rx="36" ry="20"/>
    </g>
    <g stroke="#2d3b24" stroke-width="2.6" fill="none" stroke-linecap="round">
      <path d="M0 144 Q 44 128 84 148 Q 108 158 128 148"/>
      <path d="M320 142 Q 272 126 236 146 Q 210 158 192 146"/>
      <path d="M18 164 Q 62 150 112 166"/>
      <path d="M302 164 Q 254 148 206 166"/>
    </g>
    <g fill="#6b2d44">
      <circle cx="48" cy="138" r="2.6"/><circle cx="76" cy="144" r="2.4"/><circle cx="256" cy="136" r="2.6"/><circle cx="282" cy="144" r="2.4"/>
    </g>
    ${grassTufts([[26, 172], [96, 168], [228, 170], [286, 172]], '#476638')}
  `),

  // Thornbury: a walled woodland town at the edge of the King's Wood,
  // thorn-carved stone arch, mossy walls, apothecary cottage hung with
  // herb bundles, and tall dark oaks rising behind the eaves.
  thornbury: SC('thornbury', `
    <rect width="320" height="180" fill="#bfd9d0"/>
    <circle cx="42" cy="24" r="12" fill="#fce8a9"/>
    <g fill="#42663c">
      <circle cx="38" cy="76" r="30"/><circle cx="96" cy="68" r="34"/><circle cx="228" cy="70" r="32"/><circle cx="284" cy="76" r="30"/>
    </g>
    <rect y="126" width="320" height="54" fill="#8bb06c"/>
    <path d="M134 180 L148 134 L172 134 L186 180 Z" fill="#b8a580"/>
    <g>
      <rect x="12" y="92" width="296" height="44" fill="#8f9186"/>
      <path d="M12 92 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h18 v-8 h14 v8 h16" fill="#8f9186"/>
      <path d="M136 136 v-28 a24 24 0 0 1 48 0 v28 Z" fill="#2f3229"/>
      <path d="M136 136 v-28 a24 24 0 0 1 48 0 v28" fill="none" stroke="#476638" stroke-width="4"/>
    </g>
    <g>
      ${cottage(72, 134, 52, 46, { wall: '#d8c8a2', roof: '#4e6344' })}
      <circle cx="58" cy="118" r="3" fill="#4f8248"/><circle cx="66" cy="118" r="3" fill="#7c508a"/><circle cx="84" cy="118" r="3" fill="#4f8248"/>
      ${cottage(248, 134, 52, 46, { wall: '#cfc09b', roof: '#5a4e3c' })}
    </g>
    ${grassTufts([[22, 160], [108, 158], [212, 160], [288, 164]], '#537a42')}
  `),
};

function getScene(placeId) {
  return SCENES[placeId] || null;
}

function listSceneIds() {
  return Object.keys(SCENES);
}

__exports.SCENES = SCENES;
__exports.getScene = getScene;
__exports.listSceneIds = listSceneIds;

});

__define("ui/sound.js", function (__exports, __require, __dynImport) {
// Pure WebAudio synthesized sound cues for SEALBOUND.
// Zero binary assets; safe no-op in headless/non-browser environments.

const MUTE_KEY = 'sealbound_muted_v1';

const CUE_RECIPES = {
  catch_strain: [
    { freq: 210, duration: 0.09, delay: 0, type: 'triangle', gain: 0.14 },
    { freq: 245, duration: 0.11, delay: 0.1, type: 'triangle', gain: 0.12 },
  ],
  seal_throw: [
    { freq: 280, endFreq: 490, duration: 0.14, delay: 0, type: 'sine', gain: 0.1 },
  ],
  seal_set: [
    { freq: 392.0, duration: 0.11, delay: 0, type: 'triangle', gain: 0.14 },
    { freq: 493.88, duration: 0.11, delay: 0.1, type: 'triangle', gain: 0.14 },
    { freq: 587.33, duration: 0.12, delay: 0.2, type: 'triangle', gain: 0.15 },
    { freq: 783.99, duration: 0.28, delay: 0.31, type: 'sine', gain: 0.16 },
  ],
  seal_crack: [
    { freq: 310, endFreq: 150, duration: 0.16, delay: 0, type: 'sawtooth', gain: 0.09 },
    { freq: 140, duration: 0.12, delay: 0.13, type: 'triangle', gain: 0.1 },
  ],
  level_up: [
    { freq: 523.25, duration: 0.1, delay: 0, type: 'triangle', gain: 0.14 },
    { freq: 659.25, duration: 0.1, delay: 0.09, type: 'triangle', gain: 0.14 },
    { freq: 783.99, duration: 0.12, delay: 0.18, type: 'triangle', gain: 0.15 },
    { freq: 1046.5, duration: 0.3, delay: 0.29, type: 'sine', gain: 0.16 },
  ],
  warden_win: [
    { freq: 293.66, duration: 0.12, delay: 0, type: 'triangle', gain: 0.15 },
    { freq: 369.99, duration: 0.12, delay: 0.11, type: 'triangle', gain: 0.15 },
    { freq: 440.0, duration: 0.14, delay: 0.22, type: 'triangle', gain: 0.16 },
    { freq: 587.33, duration: 0.18, delay: 0.36, type: 'triangle', gain: 0.17 },
    { freq: 659.25, duration: 0.16, delay: 0.54, type: 'sine', gain: 0.15 },
    { freq: 739.99, duration: 0.42, delay: 0.7, type: 'sine', gain: 0.17 },
  ],
  encounter: [
    { freq: 329.63, duration: 0.09, delay: 0, type: 'triangle', gain: 0.12 },
    { freq: 440.0, duration: 0.15, delay: 0.09, type: 'triangle', gain: 0.13 },
  ],
  heal: [
    { freq: 392.0, duration: 0.1, delay: 0, type: 'sine', gain: 0.11 },
    { freq: 493.88, duration: 0.1, delay: 0.08, type: 'sine', gain: 0.11 },
    { freq: 587.33, duration: 0.18, delay: 0.16, type: 'sine', gain: 0.12 },
  ],
  hit: [
    { freq: 185, endFreq: 85, duration: 0.08, delay: 0, type: 'triangle', gain: 0.12 },
  ],
  reward: [
    { freq: 587.33, duration: 0.09, delay: 0, type: 'sine', gain: 0.12 },
    { freq: 880.0, duration: 0.18, delay: 0.09, type: 'sine', gain: 0.13 },
  ],
  loss: [
    { freq: 293.66, duration: 0.16, delay: 0, type: 'triangle', gain: 0.12 },
    { freq: 261.63, duration: 0.16, delay: 0.16, type: 'triangle', gain: 0.12 },
    { freq: 220.0, duration: 0.32, delay: 0.32, type: 'sine', gain: 0.12 },
  ],
};

// Per-species cries (Nick's order, Dec 26, 2026): every creature gets a
// distinct synthesized voice, in the spirit of the original games' cries —
// original contours, no borrowed audio. Played when a creature is sent
// into battle (battle start, swaps, the Warden's next monster).
const CRY_RECIPES = {
  hare: [
    { freq: 620, duration: 0.07, delay: 0, type: 'triangle', gain: 0.13 },
    { freq: 745, duration: 0.09, delay: 0.09, type: 'triangle', gain: 0.13 },
  ],
  rat: [
    { freq: 1250, endFreq: 1650, duration: 0.06, delay: 0, type: 'sine', gain: 0.11 },
    { freq: 1350, endFreq: 1700, duration: 0.07, delay: 0.08, type: 'sine', gain: 0.11 },
  ],
  gob: [
    { freq: 230, endFreq: 175, duration: 0.09, delay: 0, type: 'square', gain: 0.08 },
    { freq: 260, endFreq: 200, duration: 0.1, delay: 0.11, type: 'square', gain: 0.08 },
  ],
  raven: [
    { freq: 470, endFreq: 290, duration: 0.16, delay: 0, type: 'sawtooth', gain: 0.07 },
    { freq: 450, endFreq: 270, duration: 0.15, delay: 0.2, type: 'sawtooth', gain: 0.07 },
  ],
  cockerel: [
    { freq: 520, endFreq: 880, duration: 0.12, delay: 0, type: 'square', gain: 0.07 },
    { freq: 700, endFreq: 640, duration: 0.05, delay: 0.15, type: 'square', gain: 0.07 },
    { freq: 760, endFreq: 990, duration: 0.13, delay: 0.23, type: 'square', gain: 0.07 },
  ],
  kid: [
    { freq: 700, duration: 0.05, delay: 0, type: 'triangle', gain: 0.12 },
    { freq: 765, duration: 0.05, delay: 0.05, type: 'triangle', gain: 0.12 },
    { freq: 700, duration: 0.05, delay: 0.1, type: 'triangle', gain: 0.12 },
    { freq: 765, duration: 0.08, delay: 0.15, type: 'triangle', gain: 0.12 },
  ],
  pip: [
    { freq: 1850, endFreq: 1400, duration: 0.05, delay: 0, type: 'sine', gain: 0.08 },
    { freq: 1850, endFreq: 1400, duration: 0.05, delay: 0.09, type: 'sine', gain: 0.06 },
    { freq: 1850, endFreq: 1400, duration: 0.05, delay: 0.18, type: 'sine', gain: 0.04 },
  ],
  shoat: [
    { freq: 165, endFreq: 110, duration: 0.09, delay: 0, type: 'triangle', gain: 0.15 },
    { freq: 175, endFreq: 115, duration: 0.11, delay: 0.12, type: 'triangle', gain: 0.15 },
  ],
  sprig: [
    { freq: 880, endFreq: 1180, duration: 0.12, delay: 0, type: 'sine', gain: 0.12 },
    { freq: 990, endFreq: 1320, duration: 0.12, delay: 0.14, type: 'sine', gain: 0.1 },
  ],
  cindernewt: [
    { freq: 210, endFreq: 95, duration: 0.14, delay: 0, type: 'sawtooth', gain: 0.06 },
    { freq: 1250, duration: 0.04, delay: 0.15, type: 'sine', gain: 0.09 },
  ],
  merecolt: [
    { freq: 640, endFreq: 930, duration: 0.13, delay: 0, type: 'sine', gain: 0.12 },
    { freq: 930, endFreq: 690, duration: 0.16, delay: 0.14, type: 'sine', gain: 0.12 },
  ],
  'clay-figure': [
    { freq: 145, endFreq: 70, duration: 0.16, delay: 0, type: 'sine', gain: 0.16 },
    { freq: 95, duration: 0.1, delay: 0.17, type: 'triangle', gain: 0.12 },
  ],
  trollkin: [
    { freq: 125, endFreq: 82, duration: 0.24, delay: 0, type: 'triangle', gain: 0.16 },
  ],
  gargoyle: [
    { freq: 920, endFreq: 480, duration: 0.26, delay: 0, type: 'sawtooth', gain: 0.07 },
    { freq: 700, endFreq: 420, duration: 0.14, delay: 0.27, type: 'sawtooth', gain: 0.06 },
  ],
  goblin: [
    { freq: 330, endFreq: 250, duration: 0.07, delay: 0, type: 'square', gain: 0.07 },
    { freq: 360, endFreq: 270, duration: 0.07, delay: 0.09, type: 'square', gain: 0.07 },
    { freq: 390, endFreq: 290, duration: 0.09, delay: 0.18, type: 'square', gain: 0.07 },
  ],
  jackalope: [
    { freq: 700, endFreq: 940, duration: 0.06, delay: 0, type: 'triangle', gain: 0.12 },
    { freq: 760, endFreq: 1010, duration: 0.06, delay: 0.08, type: 'triangle', gain: 0.12 },
    { freq: 700, endFreq: 940, duration: 0.08, delay: 0.16, type: 'triangle', gain: 0.11 },
  ],
};

// Move name -> combat recording (audio/combat/<file>.mp3), Nick's mapping,
// Dec 26, 2026. status:true sounds fire on the move_use line itself;
// damaging moves resolve at the damage event via playImpact.
const MOVE_SOUNDS = {
  'Shoulder Bash': { file: 'punch' },
  'Swift Lunge': { file: 'punch' },
  'Feral Maul': { file: 'heavy-punch' },
  'War Charge': { file: 'heavy-punch' },
  'Briar Lash': { file: 'swipe' },
  'Nettle Volley': { file: 'swipe' },
  'Forest Wrath': { file: 'swipe', gain: 1 },
  'Hearth Spark': { file: 'fire-spell' },
  'Cinder Jet': { file: 'fire-spell' },
  'Forge Blaze': { file: 'fire-spell', gain: 1 },
  'Brook Jet': { file: 'water-splash' },
  'Chill Surge': { file: 'water-splash' },
  'Abyssal Tide': { file: 'water-splash', gain: 1 },
  'Talon Rake': { file: 'sword-slash' },
  'Gale Dive': { file: 'dash-whoosh' },
  'Tempest Swoop': { file: 'dash-whoosh' },
  'Venom Nip': { file: 'sword-slash' },
  'Blight Fang': { file: 'sword-slash' },
  'Plague Bite': { file: 'sword-slash' },
  'Pestilent Crow': { file: 'sword-slash' },
  'Mire Clod': { file: 'punch' },
  'Tusk Furrow': { file: 'heavy-punch' },
  'Earth Rend': { file: 'heavy-punch' },
  'Grave Chill': { file: 'ghost-wail', gain: 0.6 },
  'Dread Wail': { file: 'ghost-wail', gain: 0.8 },
  'Soul Toll': { file: 'ghost-wail' },
  'Pebble Cast': { file: 'rock-hit' },
  'Quarry Crush': { file: 'rock-crumble' },
  'Bastion Fall': { file: 'rock-crumble' },
  'Savage Howl': { file: 'wolf-howl', status: true },
  'Bristle Guard': { file: 'shield-block', status: true },
  'Stone Brace': { file: 'shield-block', status: true },
  'Dread Gaze': { file: 'ghost-wail', gain: 0.7, status: true },
  'Shrill Screech': { file: 'sword-whoosh', gain: 0.6, status: true },
  'Drowsy Pollen': { file: 'swipe', gain: 0.35, status: true },
  'Numbing Spore': { file: 'swipe', gain: 0.35, status: true },
  'Ash Cloud': { file: 'swipe', gain: 0.35, status: true },
  'River Mist': { file: 'swipe', gain: 0.35, status: true },
  'Miasma Cloud': { file: 'swipe', gain: 0.35, status: true },
  'Hearth Lullaby': { file: 'swipe', gain: 0.35, status: true },
  'Cracked Crow': { file: 'swipe', gain: 0.35, status: true },
};

class SoundEngine {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
    this.ctx = null;
    this.muted = this._loadMute();
    this.playedCues = [];
  }

  _loadMute() {
    if (!this.storage) return false;
    try {
      return this.storage.getItem(MUTE_KEY) === 'true';
    } catch {
      return false;
    }
  }

  _ensureContext() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.ctx = new AudioCtx();
      return this.ctx;
    } catch {
      return null;
    }
  }

  isMuted() {
    return this.muted;
  }

  setMuted(flag) {
    this.muted = Boolean(flag);
    if (this.storage) {
      try {
        this.storage.setItem(MUTE_KEY, String(this.muted));
      } catch {
        // Ignore storage errors
      }
    }
    return this.muted;
  }

  toggleMute() {
    return this.setMuted(!this.muted);
  }

  // Real recorded cries (Nick's pick, Dec 26, 2026): GameSFX library
  // recordings matched per species and ear-approved by Nick (sampler v4),
  // stored as audio/cries/<species>.mp3. The file is tried first (both the
  // local and hosted asset layouts); the synthesized recipe below remains
  // as a fallback if no file can load. Goblin (GameSFX goblin-cackle) and
  // Jackalope (GameSFX enemy-squeal) were added Dec 26, 2026 from the same
  // library, pending Nick's ear verdict; alternates are saved with the
  // audition clips for a swap on his word.
  playCry(speciesId) {
    this.playedCues.push({ cue: `cry:${speciesId}`, muted: this.muted, time: Date.now() });
    if (this.muted) return false;
    if (typeof Audio !== 'undefined') {
      if (!this._cryCache) this._cryCache = new Map();
      const cached = this._cryCache.get(speciesId);
      if (cached) {
        try {
          cached.currentTime = 0;
          const p = cached.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
          return true;
        } catch {
          // fall through to a fresh element
        }
      }
      const bases = this._cryBase
        ? [this._cryBase]
        : ['audio/cries/', 'assets/audio/cries/'];
      let settled = false;
      const tryBase = (i) => {
        if (settled) return;
        if (i >= bases.length) {
          settled = true;
          this._synthCry(speciesId);
          return;
        }
        const a = new Audio(bases[i] + speciesId + '.mp3');
        a.addEventListener('canplaythrough', () => {
          this._cryBase = bases[i];
          this._cryCache.set(speciesId, a);
        }, { once: true });
        a.addEventListener('error', () => tryBase(i + 1), { once: true });
        try {
          const p = a.play();
          if (p && typeof p.catch === 'function') {
            p.catch(() => tryBase(i + 1));
          }
        } catch {
          tryBase(i + 1);
        }
      };
      tryBase(0);
      return true;
    }
    return this._synthCry(speciesId);
  }

  // Combat sounds (Nick's order, Dec 26, 2026): real GameSFX recordings
  // in audio/combat/, judged by Nick in-game. playCombat plays one file;
  // playImpact resolves a damaging move's sound from its outcome.
  playCombat(name, gain = 0.9) {
    this.playedCues.push({ cue: `combat:${name}`, muted: this.muted, time: Date.now() });
    if (this.muted) return false;
    if (typeof Audio === 'undefined') return false;
    if (!this._combatCache) this._combatCache = new Map();
    const cached = this._combatCache.get(name);
    if (cached) {
      try {
        cached.volume = gain;
        cached.currentTime = 0;
        const p = cached.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        return true;
      } catch {
        // fall through to a fresh element
      }
    }
    const bases = this._combatBase
      ? [this._combatBase]
      : ['audio/combat/', 'assets/audio/combat/'];
    let settled = false;
    const tryBase = (i) => {
      if (settled) return;
      if (i >= bases.length) {
        settled = true;
        return;
      }
      const a = new Audio(bases[i] + name + '.mp3');
      a.volume = gain;
      a.addEventListener('canplaythrough', () => {
        this._combatBase = bases[i];
        this._combatCache.set(name, a);
      }, { once: true });
      a.addEventListener('error', () => tryBase(i + 1), { once: true });
      try {
        const p = a.play();
        if (p && typeof p.catch === 'function') p.catch(() => tryBase(i + 1));
      } catch {
        tryBase(i + 1);
      }
    };
    tryBase(0);
    return true;
  }

  // UI sounds (Nick's order, Dec 26, 2026): real GameSFX recordings in
  // audio/ui/, one composed clip per interface moment. A clip is swapped
  // by replacing its file — no code change needed. bestiary-entry.mp3 is
  // five footsteps and a door opening (GameSFX footstep-hard ×5 at a
  // walking pace, then wooden-door-open): opening the Bestiary sounds
  // like walking into a room.
  playUi(name, gain = 0.9) {
    this.playedCues.push({ cue: `ui:${name}`, muted: this.muted, time: Date.now() });
    if (this.muted) return false;
    if (typeof Audio === 'undefined') return false;
    if (!this._uiCache) this._uiCache = new Map();
    const cached = this._uiCache.get(name);
    if (cached) {
      try {
        cached.volume = gain;
        cached.currentTime = 0;
        const p = cached.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        return true;
      } catch {
        // fall through to a fresh element
      }
    }
    const bases = this._uiBase
      ? [this._uiBase]
      : ['audio/ui/', 'assets/audio/ui/'];
    let settled = false;
    const tryBase = (i) => {
      if (settled) return;
      if (i >= bases.length) {
        settled = true;
        return;
      }
      const a = new Audio(bases[i] + name + '.mp3');
      a.volume = gain;
      a.addEventListener('canplaythrough', () => {
        this._uiBase = bases[i];
        this._uiCache.set(name, a);
      }, { once: true });
      a.addEventListener('error', () => tryBase(i + 1), { once: true });
      try {
        const p = a.play();
        if (p && typeof p.catch === 'function') p.catch(() => tryBase(i + 1));
      } catch {
        tryBase(i + 1);
      }
    };
    tryBase(0);
    return true;
  }

  // The Bestiary's door: played once each time the Bestiary view opens
  // from the Tamer Menu, and nowhere else.
  playBestiaryEntry() {
    return this.playUi('bestiary-entry');
  }

  // Low-HP warning (Nick's order, Dec 26, 2026): when our active monster
  // drops below 15% health, a very quiet two-note beep repeats every
  // ~2.4 seconds until health recovers, the monster swaps, or the battle
  // ends. Subtle on purpose — a warning, not an alarm. Respects mute.
  startLowHpBeep() {
    if (this._lowHpTimer) return;
    const beep = () => {
      if (this.muted) return;
      const ctx = this._ensureContext();
      if (!ctx) return;
      const t0 = ctx.currentTime;
      for (const [delay, freq] of [[0, 988], [0.22, 740]]) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t0 + delay);
        g.gain.setValueAtTime(0.0001, t0 + delay);
        g.gain.exponentialRampToValueAtTime(0.045, t0 + delay + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 0.16);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(t0 + delay);
        osc.stop(t0 + delay + 0.18);
      }
      this.playedCues.push({ cue: 'low-hp-beep', muted: this.muted, time: Date.now() });
    };
    beep();
    this._lowHpTimer = setInterval(beep, 2400);
  }

  stopLowHpBeep() {
    if (this._lowHpTimer) {
      clearInterval(this._lowHpTimer);
      this._lowHpTimer = null;
    }
  }

  playImpact(moveName, { crit = false, sup = false, resist = false } = {}) {
    if (crit) return this.playCombat('critical-hit', 1);
    const base = MOVE_SOUNDS[moveName];
    if (!base || base.status) return false;
    let file = base.file;
    let gain = base.gain ?? 0.9;
    if (sup) {
      if (file === 'punch') file = 'heavy-punch';
      else if (file === 'rock-hit') file = 'rock-crumble';
      gain = 1;
    }
    if (resist) gain *= 0.4;
    return this.playCombat(file, gain);
  }

  _synthCry(speciesId) {
    const recipe = CRY_RECIPES[speciesId];
    if (!recipe) return false;
    const ctx = this._ensureContext();
    if (!ctx) return false;
    const now = ctx.currentTime;
    for (const note of recipe) {
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = note.type || 'sine';
      const start = now + (note.delay || 0);
      const end = start + note.duration;
      osc.frequency.setValueAtTime(note.freq, start);
      if (note.endFreq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, note.endFreq), end);
      }
      const peak = note.gain ?? 0.12;
      gainNode.gain.setValueAtTime(0.0001, start);
      gainNode.gain.linearRampToValueAtTime(peak, start + Math.min(0.015, note.duration * 0.25));
      gainNode.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.02);
    }
    return true;
  }

  play(cueName) {
    const recipe = CUE_RECIPES[cueName];
    if (!recipe) return false;
    this.playedCues.push({ cue: cueName, muted: this.muted, time: Date.now() });
    if (this.muted) return false;

    const ctx = this._ensureContext();
    if (!ctx) return false;

    const now = ctx.currentTime;
    for (const note of recipe) {
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = note.type || 'sine';
      const start = now + (note.delay || 0);
      const end = start + note.duration;

      osc.frequency.setValueAtTime(note.freq, start);
      if (note.endFreq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, note.endFreq), end);
      }

      const peak = note.gain ?? 0.12;
      gainNode.gain.setValueAtTime(0.0001, start);
      gainNode.gain.linearRampToValueAtTime(peak, start + Math.min(0.015, note.duration * 0.25));
      gainNode.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.02);
    }
    return true;
  }
}

__exports.MOVE_SOUNDS = MOVE_SOUNDS;
__exports.SoundEngine = SoundEngine;

});

__define("ui/sprites.js", function (__exports, __require, __dynImport) {
// Original 2D sprites for SEALBOUND — hand-drawn inline SVG, one per
// species that can appear in a battle in the proof slice. Every design is
// drawn from the roster's own description of the creature (game/monsters.json)
// in a flat storybook style. No third-party art. The battle stage is a
// sighted-player mirror of the narration: the stage is aria-hidden and all
// battle information remains in the text HUD and the spoken log.

const S = (inner) =>
  `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" role="img" focusable="false">${inner}<ellipse cx="50" cy="92" rx="30" ry="4" fill="rgba(0,0,0,0.18)"/></svg>`;

const SPRITES = {
  // An ordinary long-eared hare of the first roads.
  hare: S(`
    <ellipse cx="38" cy="34" rx="6" ry="20" fill="#a9805a" transform="rotate(-14 38 34)"/>
    <ellipse cx="52" cy="32" rx="6" ry="21" fill="#b98d63" transform="rotate(6 52 32)"/>
    <ellipse cx="38" cy="34" rx="3" ry="14" fill="#e8c39a" transform="rotate(-14 38 34)"/>
    <ellipse cx="52" cy="32" rx="3" ry="15" fill="#e8c39a" transform="rotate(6 52 32)"/>
    <ellipse cx="50" cy="72" rx="24" ry="17" fill="#b98d63"/>
    <circle cx="46" cy="52" r="14" fill="#c49a6d"/>
    <circle cx="41" cy="50" r="2.4" fill="#26221e"/>
    <circle cx="51" cy="50" r="2.4" fill="#26221e"/>
    <ellipse cx="46" cy="57" rx="3" ry="2" fill="#e39a8b"/>
    <ellipse cx="72" cy="80" rx="9" ry="6" fill="#c49a6d"/>
    <circle cx="24" cy="78" r="6" fill="#e8dcc8"/>`),

  // Just a rat, living in every wall ever built.
  rat: S(`
    <path d="M70 78 Q 94 74 92 58 Q 91 48 82 50" fill="none" stroke="#d99a94" stroke-width="4" stroke-linecap="round"/>
    <ellipse cx="48" cy="72" rx="27" ry="15" fill="#7d7a78"/>
    <circle cx="26" cy="62" r="11" fill="#8a8784"/>
    <circle cx="20" cy="52" r="5" fill="#8a8784"/><circle cx="20" cy="52" r="2.6" fill="#d99a94"/>
    <circle cx="30" cy="51" r="5" fill="#7d7a78"/><circle cx="30" cy="51" r="2.6" fill="#d99a94"/>
    <circle cx="22" cy="61" r="2.2" fill="#1e1c1a"/>
    <ellipse cx="16" cy="66" rx="3.4" ry="2.4" fill="#d99a94"/>
    <path d="M14 68 L2 64 M14 70 L3 71 M15 72 L5 77" stroke="#cfc8bd" stroke-width="1.2" stroke-linecap="round"/>
    <path d="M40 84 L38 90 M58 84 L58 90" stroke="#6b6866" stroke-width="4" stroke-linecap="round"/>`),

  // A grubby little creature that steals one sock at a time.
  gob: S(`
    <ellipse cx="50" cy="68" rx="20" ry="22" fill="#7a7d46"/>
    <circle cx="50" cy="42" r="16" fill="#868951"/>
    <path d="M36 36 L24 26 L38 28 Z" fill="#868951"/>
    <path d="M64 36 L76 26 L62 28 Z" fill="#868951"/>
    <circle cx="44" cy="41" r="3" fill="#26221e"/>
    <circle cx="57" cy="41" r="3" fill="#26221e"/>
    <path d="M45 50 Q 50 54 56 50" fill="none" stroke="#4c4e2c" stroke-width="2" stroke-linecap="round"/>
    <path d="M68 62 q10 2 12 12 l-6 2 q-6 -6 -8 -10 Z" fill="#e8e4da"/>
    <path d="M74 64 l4 8 M78 63 l3 8" stroke="#b9b2a2" stroke-width="1.4"/>
    <ellipse cx="42" cy="90" rx="7" ry="3" fill="#5d5f38"/>
    <ellipse cx="59" cy="90" rx="7" ry="3" fill="#5d5f38"/>`),

  // A common black raven, clever and watching, collecting bright things.
  raven: S(`
    <path d="M62 62 L88 74 L64 76 Z" fill="#23242c"/>
    <ellipse cx="48" cy="64" rx="22" ry="17" fill="#2e2f38"/>
    <circle cx="32" cy="48" r="12" fill="#35363f"/>
    <path d="M22 48 L8 52 L22 56 Z" fill="#c9a227"/>
    <circle cx="29" cy="46" r="2.6" fill="#f2ead2"/>
    <circle cx="29" cy="46" r="1.3" fill="#101014"/>
    <path d="M40 76 q6 8 2 14 M54 78 q7 6 5 13" stroke="#23242c" stroke-width="3" fill="none" stroke-linecap="round"/>
    <circle cx="70" cy="86" r="3.4" fill="#ffd94d"/>
    <circle cx="76" cy="89" r="2.4" fill="#9fd8e8"/>`),

  // A scruffy little rooster chick whose crow comes out cracked.
  cockerel: S(`
    <ellipse cx="66" cy="46" rx="7" ry="15" fill="#3f7d4e" transform="rotate(38 66 46)"/>
    <ellipse cx="72" cy="52" rx="6" ry="13" fill="#4c9159" transform="rotate(62 72 52)"/>
    <ellipse cx="60" cy="40" rx="6" ry="14" fill="#357043" transform="rotate(18 60 40)"/>
    <ellipse cx="46" cy="68" rx="22" ry="17" fill="#e8e2d4"/>
    <circle cx="32" cy="52" r="12" fill="#efe9db"/>
    <path d="M26 42 q2 -8 7 -5 q1 -6 6 -4 q5 -3 6 3 q4 3 1 7 l-18 2 Z" fill="#d84f3d"/>
    <path d="M22 52 L10 55 L22 59 Z" fill="#e8a13a"/>
    <circle cx="29" cy="51" r="2.3" fill="#26221e"/>
    <path d="M28 60 q3 4 0 7" stroke="#d84f3d" stroke-width="2.4" fill="none" stroke-linecap="round"/>
    <path d="M42 84 L41 91 M52 84 L52 91" stroke="#e8a13a" stroke-width="2.6" stroke-linecap="round"/>`),

  // A bouncy little goat who headbutts the world hello.
  kid: S(`
    <ellipse cx="52" cy="68" rx="23" ry="16" fill="#e6ddcb"/>
    <circle cx="30" cy="54" r="12" fill="#efe7d5"/>
    <path d="M24 44 q-6 -8 -2 -13 q6 2 7 9" fill="#c9b896"/>
    <path d="M36 43 q0 -9 6 -12 q4 5 0 11" fill="#c9b896"/>
    <ellipse cx="19" cy="52" rx="6" ry="3.4" fill="#d9cbaa" transform="rotate(-24 19 52)"/>
    <ellipse cx="41" cy="50" rx="6" ry="3.4" fill="#d9cbaa" transform="rotate(20 41 50)"/>
    <circle cx="26" cy="53" r="2.3" fill="#26221e"/>
    <circle cx="36" cy="53" r="2.3" fill="#26221e"/>
    <path d="M28 62 q3 5 7 5 l-2 6 h-4 Z" fill="#d9cbaa"/>
    <path d="M40 82 L39 90 M62 82 L62 90" stroke="#c9b896" stroke-width="4" stroke-linecap="round"/>
    <path d="M74 60 q8 -4 9 3 q-4 5 -9 3" fill="#e6ddcb"/>`),

  // A little cave bat, no bigger than a mouse with wings.
  pip: S(`
    <path d="M38 52 L8 34 L16 52 L6 56 L20 62 L14 74 L36 64 Z" fill="#5d5470"/>
    <path d="M62 52 L92 34 L84 52 L94 56 L80 62 L86 74 L64 64 Z" fill="#5d5470"/>
    <ellipse cx="50" cy="64" rx="14" ry="13" fill="#7a7091"/>
    <circle cx="50" cy="48" r="10" fill="#847a9c"/>
    <path d="M43 40 L40 28 L48 36 Z" fill="#847a9c"/><path d="M43.5 38 L42 31 L47 35.5 Z" fill="#d9a0b4"/>
    <path d="M57 40 L60 28 L52 36 Z" fill="#847a9c"/><path d="M56.5 38 L58 31 L53 35.5 Z" fill="#d9a0b4"/>
    <circle cx="46" cy="47" r="1.9" fill="#14121c"/>
    <circle cx="54" cy="47" r="1.9" fill="#14121c"/>
    <ellipse cx="50" cy="52" rx="2.6" ry="1.8" fill="#d9a0b4"/>
    <path d="M45 84 l2 5 M55 84 l-2 5" stroke="#5d5470" stroke-width="2.4" stroke-linecap="round"/>`),

  // A bristly little pig with more confidence than mass.
  shoat: S(`
    <ellipse cx="50" cy="68" rx="25" ry="17" fill="#c99a86"/>
    <path d="M32 54 l3 -6 M42 51 l2 -6 M54 51 l3 -6 M64 54 l4 -5" stroke="#8a6a58" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="28" cy="62" r="12" fill="#d3a78f"/>
    <ellipse cx="19" cy="64" rx="6" ry="5" fill="#e0b49c"/>
    <circle cx="17" cy="63" r="1.4" fill="#8a5a48"/><circle cx="21.5" cy="63" r="1.4" fill="#8a5a48"/>
    <circle cx="30" cy="57" r="2.2" fill="#26221e"/>
    <path d="M74 60 q10 -6 8 2 q-2 6 -8 4" fill="none" stroke="#b3856e" stroke-width="2.4"/>
    <path d="M40 83 L39 90 M60 83 L60 90" stroke="#b3856e" stroke-width="4.4" stroke-linecap="round"/>`),

  // A small green shoot with feet and opinions.
  sprig: S(`
    <ellipse cx="50" cy="70" rx="17" ry="19" fill="#5da24f"/>
    <path d="M50 52 Q 50 36 42 28" fill="none" stroke="#4c8a41" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M42 28 q-12 -6 -16 2 q8 8 16 -2" fill="#6fb75e"/>
    <path d="M50 38 q2 -13 12 -14 q2 11 -12 14" fill="#79c168"/>
    <circle cx="44" cy="68" r="2.6" fill="#20301c"/>
    <circle cx="57" cy="68" r="2.6" fill="#20301c"/>
    <path d="M46 76 q5 3 9 0" fill="none" stroke="#38602f" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="41" cy="90" rx="6.4" ry="2.8" fill="#4c8a41"/>
    <ellipse cx="60" cy="90" rx="6.4" ry="2.8" fill="#4c8a41"/>
    <circle cx="38" cy="74" r="3" fill="#6fb75e" opacity="0.7"/>
    <circle cx="62" cy="74" r="3" fill="#6fb75e" opacity="0.7"/>`),

  // A soot-dark newt who sleeps in warm ashes.
  cindernewt: S(`
    <path d="M62 72 Q 90 78 88 62 Q 87 52 76 54 Q 86 64 74 68 Q 66 70 62 72" fill="#3a3733"/>
    <ellipse cx="46" cy="70" rx="24" ry="13" fill="#45423e"/>
    <circle cx="26" cy="63" r="10" fill="#4d4a45"/>
    <circle cx="22" cy="60" r="2.2" fill="#ffb347"/>
    <circle cx="31" cy="59" r="2.2" fill="#ffb347"/>
    <path d="M36 56 q10 -5 22 -2" stroke="#ff8a3d" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-dasharray="1 6"/>
    <ellipse cx="46" cy="76" rx="15" ry="6" fill="#c96f35" opacity="0.85"/>
    <path d="M34 80 l-5 7 M56 81 l4 7" stroke="#3a3733" stroke-width="3.6" stroke-linecap="round"/>
    <circle cx="52" cy="62" r="2" fill="#ff8a3d"/><circle cx="60" cy="66" r="1.6" fill="#ff8a3d"/>`),

  // A water colt who plays in the shallows.
  merecolt: S(`
    <path d="M66 66 q16 2 15 14 q-8 4 -15 -2 Z" fill="#3f7fae"/>
    <ellipse cx="48" cy="68" rx="24" ry="15" fill="#5b9bc4"/>
    <path d="M30 60 L20 34 q12 2 17 12 l4 10 Z" fill="#5b9bc4"/>
    <circle cx="24" cy="32" r="10" fill="#67a8cf"/>
    <path d="M18 24 q-3 -8 3 -11 q4 5 2 10 Z" fill="#3f7fae"/>
    <path d="M26 22 q6 -10 14 -8 q-2 8 -10 11 Z" fill="#7fc4de"/>
    <circle cx="21" cy="31" r="2.3" fill="#12242f"/>
    <ellipse cx="15" cy="36" rx="3" ry="2.2" fill="#3f7fae"/>
    <path d="M34 80 l-2 10 M58 80 l1 10" stroke="#4a8ab5" stroke-width="4.6" stroke-linecap="round"/>
    <path d="M28 88 q10 4 24 2 q16 -2 22 2" stroke="#9fd8e8" stroke-width="2.2" fill="none" stroke-linecap="round" opacity="0.8"/>`),

  // A lumpy little man of river clay, made to serve.
  'clay-figure': S(`
    <ellipse cx="50" cy="72" rx="19" ry="18" fill="#a06a42"/>
    <circle cx="50" cy="44" r="15" fill="#ab744a"/>
    <ellipse cx="38" cy="46" rx="4" ry="8" fill="#96613a" transform="rotate(12 38 46)"/>
    <ellipse cx="62" cy="47" rx="4" ry="9" fill="#96613a" transform="rotate(-10 62 47)"/>
    <circle cx="44" cy="43" r="2.5" fill="#33241a"/>
    <circle cx="56" cy="43" r="2.5" fill="#33241a"/>
    <path d="M45 52 q5 2 10 0" stroke="#6e4525" stroke-width="2" fill="none" stroke-linecap="round"/>
    <path d="M33 64 q-9 6 -6 16 M67 64 q9 6 6 16" stroke="#96613a" stroke-width="6" fill="none" stroke-linecap="round"/>
    <ellipse cx="42" cy="90" rx="7" ry="3" fill="#8a5732"/>
    <ellipse cx="59" cy="90" rx="7" ry="3" fill="#8a5732"/>
    <circle cx="57" cy="66" r="3.4" fill="#b57e52"/>`),

  // A lumpy stone-skinned child collecting pebbles and tolls.
  trollkin: S(`
    <ellipse cx="50" cy="70" rx="23" ry="19" fill="#8d8d84"/>
    <circle cx="50" cy="46" r="17" fill="#97978d"/>
    <ellipse cx="50" cy="52" rx="7" ry="5.4" fill="#a8a89e"/>
    <circle cx="47" cy="51" r="1.4" fill="#55554e"/><circle cx="53" cy="51" r="1.4" fill="#55554e"/>
    <circle cx="43" cy="43" r="2.6" fill="#26261f"/>
    <circle cx="57" cy="43" r="2.6" fill="#26261f"/>
    <path d="M44 60 q6 3 12 0" stroke="#55554e" stroke-width="2" fill="none" stroke-linecap="round"/>
    <circle cx="30" cy="36" r="4" fill="#7c7c72"/><circle cx="68" cy="33" r="5" fill="#83837a"/>
    <circle cx="72" cy="78" r="4.4" fill="#a8a89e"/><circle cx="79" cy="84" r="3.2" fill="#8d8d84"/>
    <ellipse cx="41" cy="90" rx="8" ry="3.2" fill="#7c7c72"/>
    <ellipse cx="60" cy="90" rx="8" ry="3.2" fill="#7c7c72"/>`),

  // A stone watcher from the cathedral roofs.
  gargoyle: S(`
    <path d="M36 44 L10 26 L18 50 L8 54 L26 62 Z" fill="#6e6e78"/>
    <path d="M64 44 L90 26 L82 50 L92 54 L74 62 Z" fill="#6e6e78"/>
    <ellipse cx="50" cy="66" rx="19" ry="21" fill="#7d7d88"/>
    <circle cx="50" cy="40" r="15" fill="#86868f"/>
    <path d="M40 28 L36 14 L46 24 Z" fill="#5d5d66"/>
    <path d="M60 28 L64 14 L54 24 Z" fill="#5d5d66"/>
    <circle cx="44" cy="39" r="2.8" fill="#ffd94d"/>
    <circle cx="56" cy="39" r="2.8" fill="#ffd94d"/>
    <path d="M43 50 q7 4 14 0 l-2 5 h-10 Z" fill="#5d5d66"/>
    <path d="M38 84 l-3 7 M62 84 l3 7" stroke="#6e6e78" stroke-width="4" stroke-linecap="round"/>
    <path d="M30 88 h40 l3 5 H27 Z" fill="#5d5d66"/>`),

  // The hare of the tall tales: antlered, impossible to corner, and too fast to argue with.
  jackalope: S(`
    <path d="M31 38 Q 22 24 16 14 M22 25 L11 23 M26 30 L27 16" fill="none" stroke="#7d6044" stroke-width="3" stroke-linecap="round"/>
    <path d="M40 36 Q 46 21 53 12 M46 23 L57 20 M43 29 L41 15" fill="none" stroke="#8e6f50" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="44" cy="36" rx="4.5" ry="15" fill="#a9805a" transform="rotate(28 44 36)"/>
    <ellipse cx="44" cy="36" rx="2.2" ry="10" fill="#e8c39a" transform="rotate(28 44 36)"/>
    <ellipse cx="52" cy="70" rx="23" ry="15" fill="#b98d63" transform="rotate(-10 52 70)"/>
    <ellipse cx="64" cy="77" rx="13" ry="9" fill="#a9805a"/>
    <ellipse cx="67" cy="87" rx="11" ry="4.2" fill="#c49a6d"/>
    <circle cx="77" cy="65" r="7" fill="#e8dcc8"/>
    <path d="M38 78 L34 89 M45 79 L44 89" stroke="#a9805a" stroke-width="4.2" stroke-linecap="round"/>
    <circle cx="33" cy="50" r="13" fill="#c49a6d"/>
    <ellipse cx="23" cy="54" rx="5.5" ry="4.2" fill="#cfa67a"/>
    <circle cx="29" cy="48" r="2.4" fill="#26221e"/>
    <circle cx="29.7" cy="47.3" r="0.8" fill="#f5ede0"/>
    <ellipse cx="19" cy="53" rx="2.6" ry="2" fill="#e39a8b"/>
    <ellipse cx="40" cy="39" rx="4.5" ry="16" fill="#b98d63" transform="rotate(14 40 39)"/>
    <ellipse cx="40" cy="39" rx="2.2" ry="11" fill="#e8c39a" transform="rotate(14 40 39)"/>`),

  // The Goblin proper: mine-haunting, tool-breaking, giggling in the dark at things that aren't jokes.
  goblin: S(`
    <path d="M35 34 L12 24 L31 44 Z" fill="#7a7d46"/>
    <path d="M65 34 L88 24 L69 44 Z" fill="#7a7d46"/>
    <path d="M33 36 L19 29 L31 41 Z" fill="#9ca063"/>
    <path d="M67 36 L81 29 L69 41 Z" fill="#9ca063"/>
    <ellipse cx="50" cy="68" rx="18" ry="20" fill="#717440"/>
    <path d="M33 74 L67 74 L63 85 L37 85 Z" fill="#5e4a38"/>
    <path d="M34 62 Q 22 68 25 78" fill="none" stroke="#7a7d46" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M66 60 Q 77 63 79 54" fill="none" stroke="#7a7d46" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M75 63 L85 38" stroke="#8a6042" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M73 35 Q 84 31 92 41 L88 43 Q 83 37 74 39 Z" fill="#6f737d"/>
    <circle cx="50" cy="40" r="16" fill="#868951"/>
    <path d="M39 36 L47 39 M61 36 L53 39" stroke="#4c4e2c" stroke-width="2.2" stroke-linecap="round"/>
    <circle cx="43" cy="41" r="3" fill="#e8d25a"/>
    <circle cx="57" cy="41" r="3" fill="#e8d25a"/>
    <circle cx="43" cy="41" r="1.5" fill="#1e1c1a"/>
    <circle cx="57" cy="41" r="1.5" fill="#1e1c1a"/>
    <path d="M41 48 Q 50 55 59 48 Z" fill="#3a3c20"/>
    <path d="M44 49 L45.5 52 L47 49 M53 49 L54.5 52 L56 49" fill="#efe9db"/>
    <ellipse cx="42" cy="89" rx="7.5" ry="3.2" fill="#5d5f38"/>
    <ellipse cx="58" cy="89" rx="7.5" ry="3.2" fill="#5d5f38"/>`),

  // A fat, harmless grub who dreams of wings and wakes before every disaster in the parish.
  'moth-grub': S(`
    <circle cx="76" cy="76" r="11" fill="#cfc8b0"/>
    <circle cx="64" cy="73" r="13.5" fill="#dcd6c0"/>
    <circle cx="49" cy="71" r="15" fill="#e4dec9"/>
    <circle cx="34" cy="71" r="13.5" fill="#ece7d5"/>
    <ellipse cx="48" cy="56" rx="7" ry="4" fill="#f5f1e4" opacity="0.75" transform="rotate(-18 48 56)"/>
    <ellipse cx="56" cy="57" rx="6" ry="3.4" fill="#f5f1e4" opacity="0.6" transform="rotate(14 56 57)"/>
    <circle cx="24" cy="65" r="11" fill="#e8e2ce"/>
    <path d="M20 55 Q 15 47 11 49 M27 54 Q 26 46 22 45" fill="none" stroke="#a69e86" stroke-width="2" stroke-linecap="round"/>
    <circle cx="19" cy="64" r="2.5" fill="#c94b42"/>
    <circle cx="27" cy="63" r="2.2" fill="#c94b42"/>
    <path d="M18 70 Q 22 72 26 70" fill="none" stroke="#8f8772" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="34" cy="84" r="3" fill="#bdb59c"/>
    <circle cx="46" cy="85" r="3" fill="#bdb59c"/>
    <circle cx="58" cy="85" r="3" fill="#bdb59c"/>
    <circle cx="70" cy="85" r="2.8" fill="#bdb59c"/>
    <circle cx="50" cy="67" r="2" fill="#c7bfa6"/><circle cx="64" cy="69" r="2" fill="#c7bfa6"/>`),

  // A thread of a spider who builds her first web across your doorway.
  spinnet: S(`
    <line x1="50" y1="6" x2="50" y2="38" stroke="#c8c2b4" stroke-width="1.4"/>
    <path d="M38 56 L22 44 L13 54 M37 61 L19 57 L12 69 M38 66 L22 70 L18 82 M41 70 L29 79 L27 88" fill="none" stroke="#362d42" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M62 56 L78 44 L87 54 M63 61 L81 57 L88 69 M62 66 L78 70 L82 82 M59 70 L71 79 L73 88" fill="none" stroke="#362d42" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
    <ellipse cx="50" cy="52" rx="15" ry="14" fill="#4a3e59"/>
    <path d="M50 43 L56 51 L50 59 L44 51 Z" fill="#9a6fb8"/>
    <circle cx="50" cy="69" r="10.5" fill="#3c324a"/>
    <circle cx="46" cy="70" r="2.4" fill="#f0e8f5"/>
    <circle cx="54" cy="70" r="2.4" fill="#f0e8f5"/>
    <circle cx="46" cy="70" r="1.3" fill="#181220"/>
    <circle cx="54" cy="70" r="1.3" fill="#181220"/>
    <circle cx="42" cy="67" r="1.3" fill="#d4b8e8"/>
    <circle cx="58" cy="67" r="1.3" fill="#d4b8e8"/>
    <path d="M47 78 L46 82 M53 78 L54 82" stroke="#9a6fb8" stroke-width="2" stroke-linecap="round"/>`),

  // A bright fox cub with one tail and a hundred small illusions it has not yet learned to control.
  'fox-cub': S(`
    <path d="M62 68 Q 84 68 88 46 Q 90 36 80 38 Q 72 41 68 54 Q 65 62 62 68 Z" fill="#d6733b"/>
    <path d="M88 46 Q 90 36 80 38 Q 76 40 74 45 Q 82 47 88 46 Z" fill="#f2e6d0"/>
    <ellipse cx="50" cy="70" rx="20" ry="14" fill="#d6733b"/>
    <ellipse cx="36" cy="72" rx="9" ry="10" fill="#f2e6d0"/>
    <path d="M36 80 L35 89 M44 81 L44 89 M60 80 L61 89" stroke="#52372b" stroke-width="3.8" stroke-linecap="round"/>
    <path d="M25 46 L19 22 L38 39 Z" fill="#c4622d"/>
    <path d="M37 43 L46 21 L49 44 Z" fill="#d6733b"/>
    <path d="M26 42 L22 28 L34 39 Z" fill="#f2e6d0"/>
    <path d="M39 41 L45 28 L47 41 Z" fill="#f2e6d0"/>
    <circle cx="33" cy="50" r="13" fill="#e08046"/>
    <ellipse cx="26" cy="56" rx="7.5" ry="4.5" fill="#f2e6d0"/>
    <circle cx="28" cy="49" r="2.4" fill="#241c18"/>
    <circle cx="37" cy="49" r="2.2" fill="#241c18"/>
    <ellipse cx="20" cy="54" rx="2.6" ry="2" fill="#2b221e"/>
    <circle cx="15" cy="36" r="2.8" fill="#b996e0" opacity="0.85"/>
    <circle cx="57" cy="34" r="2.2" fill="#f5dc78" opacity="0.9"/>
    <circle cx="67" cy="27" r="1.8" fill="#b996e0" opacity="0.75"/>`),

  // A shaggy cub who walks upright when he thinks nobody is watching, and on all fours when they are.
  'timber-cub': S(`
    <circle cx="37" cy="31" r="5" fill="#6e5038"/>
    <circle cx="63" cy="31" r="5" fill="#6e5038"/>
    <path d="M32 54 Q 20 65 24 81" fill="none" stroke="#6e5038" stroke-width="8.5" stroke-linecap="round"/>
    <path d="M68 54 Q 80 65 76 81" fill="none" stroke="#6e5038" stroke-width="8.5" stroke-linecap="round"/>
    <ellipse cx="50" cy="67" rx="20" ry="21" fill="#7c5b40"/>
    <path d="M30 62 L25 65 L31 69 M70 62 L75 65 L69 69" fill="#7c5b40"/>
    <ellipse cx="50" cy="69" rx="11" ry="12" fill="#b59470"/>
    <path d="M40 28 L44 21 L49 26 L54 20 L58 28 Z" fill="#886548"/>
    <ellipse cx="50" cy="40" rx="16" ry="14.5" fill="#886548"/>
    <path d="M35 42 L31 46 L37 48 M65 42 L69 46 L63 48" fill="#886548"/>
    <ellipse cx="50" cy="45" rx="9" ry="6.2" fill="#c4a47e"/>
    <circle cx="44" cy="38" r="2.5" fill="#241c16"/>
    <circle cx="56" cy="38" r="2.5" fill="#241c16"/>
    <ellipse cx="50" cy="43" rx="3.2" ry="2" fill="#3a2a1e"/>
    <path d="M47 47 Q 50 50 53 47" fill="none" stroke="#5e432e" stroke-width="1.8" stroke-linecap="round"/>
    <ellipse cx="41" cy="89" rx="7.5" ry="3.5" fill="#5e432e"/>
    <ellipse cx="59" cy="89" rx="7.5" ry="3.5" fill="#5e432e"/>`),

  // A leafy sprout with a root shaped almost like a man. It whimpers when the soil is disturbed.
  'mandrake-sprout': S(`
    <ellipse cx="50" cy="89" rx="22" ry="4.5" fill="#6b513b"/>
    <path d="M50 38 Q 34 20 22 28 Q 32 42 50 42 Z" fill="#4f8f47"/>
    <path d="M50 38 Q 66 20 78 28 Q 68 42 50 42 Z" fill="#5ca152"/>
    <path d="M50 40 Q 46 18 50 12 Q 56 18 50 40 Z" fill="#6db560"/>
    <path d="M36 30 L48 39 M64 30 L52 39" stroke="#855a91" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M37 64 Q 28 69 30 76 M63 64 Q 72 69 70 76" fill="none" stroke="#b59a6e" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M42 78 L39 89 M58 78 L61 89" stroke="#b59a6e" stroke-width="5" stroke-linecap="round"/>
    <path d="M37 54 Q 36 42 50 42 Q 64 42 63 54 Q 65 76 50 81 Q 35 76 37 54 Z" fill="#c9af84"/>
    <path d="M44 74 Q 50 77 56 74" fill="none" stroke="#a68a5e" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="44" cy="56" r="2.7" fill="#26201a"/>
    <circle cx="56" cy="56" r="2.7" fill="#26201a"/>
    <ellipse cx="50" cy="64" rx="2.6" ry="3.4" fill="#594330"/>
    <circle cx="34" cy="88" r="2.6" fill="#57402e"/><circle cx="67" cy="87" r="2.2" fill="#57402e"/>`),

  // A small wandering wisp of a ghost, more lost than frightening, drifting toward graveyards like a moth to a lamp.
  wispling: S(`
    <path d="M50 18 Q 62 36 68 54 Q 70 74 50 78 Q 30 74 32 54 Q 38 36 50 18 Z" fill="#8fd0d6" opacity="0.35"/>
    <path d="M50 24 Q 56 36 62 49 Q 66 68 50 73 Q 34 68 38 49 Q 44 36 50 24 Z" fill="#b4e4e8"/>
    <path d="M50 36 Q 55 47 57 57 Q 58 67 50 69 Q 42 67 43 57 Q 45 47 50 36 Z" fill="#e2f7f7"/>
    <path d="M50 24 Q 46 16 53 12" fill="none" stroke="#9fdbe0" stroke-width="3" stroke-linecap="round"/>
    <circle cx="45" cy="55" r="2.7" fill="#2b3d42"/>
    <circle cx="55" cy="55" r="2.7" fill="#2b3d42"/>
    <circle cx="45.8" cy="54" r="0.9" fill="#ffffff"/>
    <circle cx="55.8" cy="54" r="0.9" fill="#ffffff"/>
    <path d="M48 62 Q 50 60.5 52 62" fill="none" stroke="#537880" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="29" cy="44" r="2.4" fill="#c7eef0" opacity="0.8"/>
    <circle cx="71" cy="39" r="2" fill="#c7eef0" opacity="0.75"/>
    <circle cx="67" cy="68" r="1.6" fill="#9fdbe0" opacity="0.7"/>`),

  // A round ball of down with enormous eyes, who can turn his head all the way around and does it at the worst moments.
  owlet: S(`
    <ellipse cx="29" cy="64" rx="7" ry="15" fill="#9c9388" transform="rotate(14 29 64)"/>
    <ellipse cx="71" cy="64" rx="7" ry="15" fill="#9c9388" transform="rotate(-14 71 64)"/>
    <circle cx="50" cy="62" r="23" fill="#bdb4a7"/>
    <ellipse cx="50" cy="68" rx="14" ry="14" fill="#ddd6c8"/>
    <path d="M42 66 q2 3 4 0 M50 68 q2 3 4 0 M54 65 q2 3 4 0 M45 73 q2 3 4 0 M52 74 q2 3 4 0" fill="none" stroke="#a69d90" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M35 34 L27 23 L42 30 Z" fill="#9c9388"/>
    <path d="M65 34 L73 23 L58 30 Z" fill="#9c9388"/>
    <ellipse cx="50" cy="43" rx="18" ry="15" fill="#cbc2b4"/>
    <circle cx="42" cy="43" r="6.8" fill="#f5e6a3"/>
    <circle cx="58" cy="43" r="6.8" fill="#f5e6a3"/>
    <circle cx="42" cy="43" r="3.8" fill="#1e1b24"/>
    <circle cx="58" cy="43" r="3.8" fill="#1e1b24"/>
    <circle cx="43.5" cy="41.5" r="1.2" fill="#ffffff"/>
    <circle cx="59.5" cy="41.5" r="1.2" fill="#ffffff"/>
    <path d="M47 47 L53 47 L50 53 Z" fill="#d9a145"/>
    <path d="M42 84 L40 90 M45 84 L45 90 M55 84 L55 90 M58 84 L60 90" stroke="#d9a145" stroke-width="2.4" stroke-linecap="round"/>`),

  // A harmless green ribbon in the grass who plays dead when he's caught, tongue out and everything.
  'grass-snake': S(`
    <path d="M84 82 Q 74 88 62 82 Q 50 76 66 68 Q 78 62 66 54 Q 52 46 38 56 Q 28 63 26 70" fill="none" stroke="#539444" stroke-width="11" stroke-linecap="round"/>
    <path d="M84 82 Q 74 88 62 82 Q 50 76 66 68 Q 78 62 66 54 Q 52 46 38 56 Q 28 63 26 70" fill="none" stroke="#6cb359" stroke-width="7.5" stroke-linecap="round"/>
    <path d="M77 84 Q 68 87 60 83 M62 72 Q 70 67 66 60 M46 54 Q 38 56 34 62" fill="none" stroke="#b5d99c" stroke-width="2.2" stroke-linecap="round"/>
    <ellipse cx="26" cy="70" rx="11" ry="8" fill="#6cb359" transform="rotate(-12 26 70)"/>
    <path d="M16 74 L7 79 M11 77 L8 82 M11 77 L6 76" stroke="#d95c55" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="24" cy="67" r="2.4" fill="#f0e8c2"/>
    <circle cx="23.5" cy="67" r="1.4" fill="#1e2418"/>
    <path d="M18 72 Q 24 75 30 72" fill="none" stroke="#3c6e30" stroke-width="1.5" stroke-linecap="round"/>
    <path d="M78 88 L82 77 M85 88 L88 80 M15 88 L19 80" stroke="#4c8a41" stroke-width="2.2" stroke-linecap="round" opacity="0.65"/>`),

  // A sooty hound pup with one head, warm paws, and a growl like a struck match.
  whelp: S(`
    <path d="M68 64 Q 82 58 84 48" fill="none" stroke="#3d3836" stroke-width="5" stroke-linecap="round"/>
    <circle cx="85" cy="46" r="3.4" fill="#ff8a3d"/>
    <ellipse cx="50" cy="68" rx="22" ry="15" fill="#423d3b"/>
    <ellipse cx="36" cy="72" rx="9" ry="8" fill="#c96f35" opacity="0.85"/>
    <path d="M36 78 L34 89 M45 79 L45 89 M58 79 L58 89 M66 78 L67 89" stroke="#3d3836" stroke-width="4.4" stroke-linecap="round"/>
    <circle cx="34" cy="89" r="3.2" fill="#e87836"/>
    <circle cx="45" cy="89" r="3.2" fill="#e87836"/>
    <circle cx="58" cy="89" r="3.2" fill="#e87836"/>
    <circle cx="67" cy="89" r="3.2" fill="#e87836"/>
    <circle cx="29" cy="52" r="13" fill="#4d4745"/>
    <ellipse cx="38" cy="54" rx="5" ry="9" fill="#363130" transform="rotate(-14 38 54)"/>
    <ellipse cx="18" cy="56" rx="6" ry="4.5" fill="#45403e"/>
    <circle cx="25" cy="50" r="2.5" fill="#ffb347"/>
    <circle cx="25" cy="50" r="1.2" fill="#241610"/>
    <circle cx="14" cy="54" r="2" fill="#24201f"/>
    <path d="M16 59 Q 20 62 24 59" fill="none" stroke="#ff8a3d" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="10" cy="60" r="1.8" fill="#ffb347"/><circle cx="7" cy="56" r="1.4" fill="#ff8a3d"/>`),

  // A tiny black kitten with one white spot on its chest, which falls asleep in the middle of battles. The white spot is the tell.
  soot: S(`
    <path d="M64 81 Q 84 82 84 64 Q 84 54 75 56" fill="none" stroke="#292830" stroke-width="5" stroke-linecap="round"/>
    <ellipse cx="50" cy="72" rx="18" ry="17" fill="#2b2a33"/>
    <ellipse cx="50" cy="69" rx="6.5" ry="6" fill="#f5f1e6"/>
    <path d="M36 44 L31 27 L46 39 Z" fill="#2b2a33"/>
    <path d="M64 44 L69 27 L54 39 Z" fill="#2b2a33"/>
    <path d="M37 41 L34 32 L43 39 Z" fill="#9c727e"/>
    <path d="M63 41 L66 32 L57 39 Z" fill="#9c727e"/>
    <circle cx="50" cy="49" r="14" fill="#32313b"/>
    <path d="M40 49 Q 44 52 47 49 M53 49 Q 56 52 60 49" fill="none" stroke="#c8c2cc" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="50" cy="54" rx="2.2" ry="1.5" fill="#d99aa4"/>
    <path d="M35 53 L25 51 M35 56 L26 58 M65 53 L75 51 M65 56 L74 58" stroke="#6f6d7a" stroke-width="1.3" stroke-linecap="round"/>
    <ellipse cx="42" cy="88" rx="5.5" ry="3.4" fill="#23222a"/>
    <ellipse cx="58" cy="88" rx="5.5" ry="3.4" fill="#23222a"/>`),

  // A baby kraken the size of a teacup that cannot live out of water, so its tamer carries it in a bucket. Its only move is an ink sneeze.
  driblet: S(`
    <path d="M27 50 Q 50 18 73 50" fill="none" stroke="#6b707a" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M27 50 L33 88 L67 88 L73 50 Z" fill="#946c47"/>
    <path d="M38 50 L41 88 M50 50 L50 88 M62 50 L59 88" stroke="#785535" stroke-width="1.6"/>
    <path d="M28 57 L72 57 M31 78 L69 78" stroke="#5f646e" stroke-width="3.2"/>
    <ellipse cx="50" cy="50" rx="23" ry="6" fill="#785535"/>
    <ellipse cx="50" cy="50" rx="20" ry="4.5" fill="#8bc7de"/>
    <ellipse cx="50" cy="40" rx="13" ry="12" fill="#4f93ad"/>
    <ellipse cx="46" cy="36" rx="5" ry="4" fill="#68acc4" opacity="0.7"/>
    <path d="M38 48 Q 30 55 32 64 Q 35 67 38 62 M62 48 Q 70 55 68 64 Q 65 67 62 62" fill="none" stroke="#4f93ad" stroke-width="4.2" stroke-linecap="round"/>
    <circle cx="44" cy="42" r="2.6" fill="#f2eedd"/>
    <circle cx="56" cy="42" r="2.6" fill="#f2eedd"/>
    <circle cx="44" cy="42" r="1.4" fill="#182229"/>
    <circle cx="56" cy="42" r="1.4" fill="#182229"/>
    <circle cx="31" cy="42" r="2.4" fill="#292c38"/>
    <circle cx="24" cy="38" r="1.6" fill="#292c38"/>
    <circle cx="27" cy="47" r="1.2" fill="#292c38"/>`),

  // Just a goldfish. Bowl-sized, golden, forgetful, no use in a fight on land at all.
  goldfish: S(`
    <path d="M62 60 Q 82 42 89 48 Q 84 60 76 62 Q 86 68 88 78 Q 76 80 62 66 Z" fill="#f29d3f" opacity="0.85"/>
    <path d="M40 46 Q 48 33 61 44 Q 54 50 40 48 Z" fill="#f5aa4e"/>
    <ellipse cx="44" cy="60" rx="22" ry="14" fill="#eb8c34"/>
    <ellipse cx="42" cy="65" rx="16" ry="7" fill="#f7cf86"/>
    <path d="M42 66 Q 48 76 56 74 Q 53 67 46 64 Z" fill="#f5aa4e" opacity="0.9"/>
    <circle cx="30" cy="57" r="4.2" fill="#faf5e6"/>
    <circle cx="29" cy="57" r="2.2" fill="#1f1c1a"/>
    <ellipse cx="22" cy="62" rx="2.4" ry="3" fill="#c96b20"/>
    <circle cx="15" cy="49" r="3.2" fill="none" stroke="#9ad4e8" stroke-width="1.8"/>
    <circle cx="19" cy="39" r="2" fill="none" stroke="#9ad4e8" stroke-width="1.6"/>`),

  // A seal pup on a grey shore with eyes like a person who has heard the joke before.
  'sleek-pup': S(`
    <path d="M68 78 Q 82 82 89 72 Q 86 66 78 72 Q 88 86 78 88 Q 72 88 66 84 Z" fill="#7c8794"/>
    <ellipse cx="50" cy="72" rx="24" ry="15" fill="#929da8" transform="rotate(8 50 72)"/>
    <ellipse cx="44" cy="77" rx="16" ry="9" fill="#c8d1da"/>
    <path d="M36 78 Q 28 84 22 86 Q 28 90 40 85 Z" fill="#7c8794"/>
    <path d="M53 79 Q 57 86 63 87 Q 58 91 49 85 Z" fill="#7c8794"/>
    <circle cx="30" cy="52" r="13.5" fill="#9ea9b5"/>
    <ellipse cx="22" cy="56" rx="6" ry="4.5" fill="#bcc6d0"/>
    <ellipse cx="17" cy="54" rx="2.5" ry="1.8" fill="#2d333b"/>
    <circle cx="28" cy="50" r="3" fill="#232830"/>
    <circle cx="29" cy="49" r="0.9" fill="#eef3f7"/>
    <path d="M24 47 L32 48" stroke="#9ea9b5" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M18 58 L9 57 M19 60 L11 63" stroke="#6c7682" stroke-width="1.2" stroke-linecap="round"/>
    <ellipse cx="18" cy="89" rx="7" ry="4" fill="#737980"/>`),

  // It doesn't transform — it just gets big and fat, a round orange pond-ball too heavy for any bowl, whose one real attack is the belly slam.
  fatfish: S(`
    <path d="M72 56 Q 89 43 93 52 Q 87 61 81 63 Q 90 70 89 79 Q 79 81 71 69 Z" fill="#f0983c"/>
    <path d="M40 30 Q 50 18 63 29 Q 56 36 42 35 Z" fill="#f0983c"/>
    <ellipse cx="47" cy="60" rx="33" ry="30" fill="#e6822b"/>
    <ellipse cx="45" cy="70" rx="28" ry="19" fill="#f7cf86"/>
    <path d="M42 66 Q 51 78 60 75 Q 57 65 48 62 Z" fill="#f29d3f"/>
    <circle cx="28" cy="50" r="5" fill="#faf5e6"/>
    <circle cx="27" cy="50" r="2.6" fill="#1f1c1a"/>
    <ellipse cx="16" cy="59" rx="3.4" ry="4.4" fill="#bf6019"/>
    <path d="M48 44 Q 54 46 57 42 M56 52 Q 62 54 65 50" fill="none" stroke="#c96b20" stroke-width="2" stroke-linecap="round" opacity="0.6"/>`),

  // A sleek mere-horse, beautiful and wrong; its coat is always wet and its eyes follow riders.
  merehorse: S(`
    <path d="M68 56 Q 89 52 91 72 Q 86 84 74 79 Q 81 71 77 64 Q 71 62 68 56 Z" fill="#3b78a6"/>
    <path d="M72 60 Q 86 60 86 73" fill="none" stroke="#7fc4de" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M34 22 Q 49 23 53 38 Q 48 43 44 49 Q 54 49 55 58 Q 44 60 39 54 Z" fill="#7fc4de"/>
    <ellipse cx="52" cy="61" rx="23" ry="13.5" fill="#4f8fba"/>
    <path d="M33 58 L26 26 Q 37 25 43 38 L46 56 Z" fill="#5b9bc4"/>
    <path d="M34 70 L30 89 M42 71 L41 89 M60 70 L61 89 M68 69 L72 89" stroke="#3f7fae" stroke-width="4.4" stroke-linecap="round"/>
    <ellipse cx="25" cy="27" rx="11" ry="8.5" fill="#67a8cf" transform="rotate(-18 25 27)"/>
    <path d="M26 19 Q 27 10 33 11 Q 34 17 31 21 Z" fill="#3f7fae"/>
    <path d="M21 20 Q 17 12 22 10 Q 26 14 25 19 Z" fill="#4f8fba"/>
    <ellipse cx="15" cy="31" rx="4.5" ry="3.2" fill="#5b9bc4"/>
    <circle cx="24" cy="25" r="3" fill="#e6f5fa"/>
    <circle cx="23.2" cy="25" r="1.7" fill="#10212b"/>
    <path d="M22 88 Q 36 92 52 89 Q 68 86 78 90" stroke="#9fd8e8" stroke-width="2.4" fill="none" stroke-linecap="round" opacity="0.85"/>
    <circle cx="38" cy="59" r="1.8" fill="#9fd8e8" opacity="0.75"/><circle cx="56" cy="56" r="1.6" fill="#9fd8e8" opacity="0.75"/>`),

  // The biggest thing in the sea, the ship-killer, the reason sailors pray.
  kraken: S(`
    <path d="M34 68 Q 14 64 11 46 Q 10 38 17 42 Q 16 52 30 58" fill="none" stroke="#28586e" stroke-width="7" stroke-linecap="round"/>
    <path d="M66 68 Q 86 64 89 46 Q 90 38 83 42 Q 84 52 70 58" fill="none" stroke="#28586e" stroke-width="7" stroke-linecap="round"/>
    <path d="M38 76 Q 16 82 14 70 Q 14 63 22 67" fill="none" stroke="#356e87" stroke-width="6.5" stroke-linecap="round"/>
    <path d="M62 76 Q 84 82 86 70 Q 86 63 78 67" fill="none" stroke="#356e87" stroke-width="6.5" stroke-linecap="round"/>
    <path d="M44 78 Q 34 89 24 85 M56 78 Q 66 89 76 85" fill="none" stroke="#42829c" stroke-width="6" stroke-linecap="round"/>
    <path d="M32 42 Q 28 16 50 12 Q 72 16 68 42 Q 67 66 50 74 Q 33 66 32 42 Z" fill="#356e87"/>
    <path d="M30 34 L20 26 L34 24 Z M70 34 L80 26 L66 24 Z" fill="#28586e"/>
    <ellipse cx="44" cy="27" rx="6" ry="9" fill="#4f93ad" opacity="0.6" transform="rotate(-12 44 27)"/>
    <path d="M38 49 L46 53 M62 49 L54 53" stroke="#1b3c4d" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="42" cy="54" r="3.4" fill="#f2d56e"/>
    <circle cx="58" cy="54" r="3.4" fill="#f2d56e"/>
    <circle cx="42" cy="54" r="1.5" fill="#182229"/>
    <circle cx="58" cy="54" r="1.5" fill="#182229"/>
    <circle cx="15" cy="48" r="1.7" fill="#7ab6cc"/><circle cx="85" cy="48" r="1.7" fill="#7ab6cc"/>
    <circle cx="20" cy="75" r="1.7" fill="#7ab6cc"/><circle cx="80" cy="75" r="1.7" fill="#7ab6cc"/>
    <path d="M16 88 Q 28 83 39 88 Q 50 83 61 88 Q 72 83 84 88" fill="none" stroke="#a6dce8" stroke-width="3" stroke-linecap="round"/>`),

  // A sea-serpent of impossible length coiling through a storm, ships in the distance sailing the other way.
  leviathan: S(`
    <path d="M84 82 Q 87 56 76 50 Q 65 45 63 82" fill="none" stroke="#234459" stroke-width="11" stroke-linecap="round"/>
    <path d="M84 82 Q 87 56 76 50 Q 65 45 63 82" fill="none" stroke="#315d75" stroke-width="7.5" stroke-linecap="round"/>
    <path d="M58 82 Q 55 40 43 40 Q 32 40 31 82" fill="none" stroke="#234459" stroke-width="12" stroke-linecap="round"/>
    <path d="M58 82 Q 55 40 43 40 Q 32 40 31 82" fill="none" stroke="#315d75" stroke-width="8.5" stroke-linecap="round"/>
    <path d="M40 34 L44 25 L49 34 M72 45 L77 37 L81 46 M50 45 L55 37 L58 46" fill="#4c8299"/>
    <path d="M26 82 Q 21 48 25 27" fill="none" stroke="#315d75" stroke-width="10.5" stroke-linecap="round"/>
    <path d="M26 27 L37 15 L32 27 Z M22 23 L29 11 L27 23 Z" fill="#4c8299"/>
    <ellipse cx="21" cy="27" rx="11" ry="7.5" fill="#3a6c87" transform="rotate(-10 21 27)"/>
    <path d="M10 29 L21 33 L27 30" fill="#234459"/>
    <circle cx="20" cy="25" r="2.6" fill="#a8eef5"/>
    <circle cx="19.5" cy="25" r="1.2" fill="#10212b"/>
    <path d="M79 75 L89 75 L87 79 L81 79 Z" fill="#6b513b"/>
    <path d="M84 75 L84 67 L89 72 L84 73 Z" fill="#ebe4d5"/>
    <path d="M10 81 Q 24 75 37 81 Q 50 75 63 81 Q 76 75 90 81 L88 89 L12 89 Z" fill="#4c8299"/>
    <path d="M12 82 Q 24 77 37 82 Q 50 77 63 82 Q 76 77 88 82" fill="none" stroke="#b5e5f0" stroke-width="2.5" stroke-linecap="round"/>`),

  // A dented old breastplate and helmet that wobbles around under its own power and falls over getting up — there is nobody inside it.
  clank: S(`
    <g transform="rotate(-6 50 70)">
      <path d="M34 55 Q 23 61 24 72" fill="none" stroke="#646973" stroke-width="6.5" stroke-linecap="round"/>
      <path d="M66 56 Q 76 64 73 75" fill="none" stroke="#646973" stroke-width="6.5" stroke-linecap="round"/>
      <path d="M34 52 Q 50 47 66 52 L63 80 Q 50 85 37 80 Z" fill="#737882"/>
      <path d="M40 56 Q 50 53 60 56 L58 74 Q 50 77 42 74 Z" fill="#848a94"/>
      <path d="M55 62 L61 66 L57 69" fill="none" stroke="#535761" stroke-width="2" stroke-linecap="round"/>
      <ellipse cx="42" cy="87" rx="6.5" ry="3.8" fill="#5a5e69"/>
      <ellipse cx="58" cy="88" rx="6.5" ry="3.8" fill="#5a5e69"/>
    </g>
    <g transform="rotate(8 50 36)">
      <path d="M36 42 Q 36 21 50 20 Q 64 21 64 42 Z" fill="#7d838e"/>
      <path d="M44 21 Q 50 15 56 21" fill="none" stroke="#9aa0ab" stroke-width="3" stroke-linecap="round"/>
      <rect x="39" y="31" width="22" height="5.5" rx="2.5" fill="#23252e"/>
      <circle cx="45" cy="33.8" r="1.9" fill="#9ec4e8"/>
      <circle cx="55" cy="33.8" r="1.9" fill="#9ec4e8"/>
      <path d="M37 28 L42 30" stroke="#535761" stroke-width="1.8" stroke-linecap="round"/>
    </g>`),

  // A tiny soot-covered mine-sprite who knocks on the tunnel walls.
  knocker: S(`
    <ellipse cx="50" cy="70" rx="18" ry="18" fill="#59524c"/>
    <path d="M34 62 Q 23 68 27 78" fill="none" stroke="#524b46" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M65 60 Q 76 58 79 48" fill="none" stroke="#524b46" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M78 58 L81 36" stroke="#8a6042" stroke-width="3.2" stroke-linecap="round"/>
    <rect x="73" y="30" width="15" height="8" rx="2.5" fill="#6f737d" transform="rotate(-12 80 34)"/>
    <circle cx="50" cy="46" r="14.5" fill="#696059"/>
    <path d="M33 44 Q 36 22 52 24 Q 68 25 67 44 Q 58 37 50 37 Q 42 37 33 44 Z" fill="#8f6340"/>
    <circle cx="50" cy="30" r="4.5" fill="#ffe680" opacity="0.45"/>
    <circle cx="50" cy="30" r="2.6" fill="#ffd966"/>
    <circle cx="44" cy="47" r="2.7" fill="#e8e2b8"/>
    <circle cx="56" cy="47" r="2.7" fill="#e8e2b8"/>
    <circle cx="44" cy="47" r="1.4" fill="#1f1c1a"/>
    <circle cx="56" cy="47" r="1.4" fill="#1f1c1a"/>
    <ellipse cx="39" cy="52" rx="3" ry="1.8" fill="#6b7a4a" opacity="0.65"/>
    <ellipse cx="61" cy="52" rx="3" ry="1.8" fill="#6b7a4a" opacity="0.65"/>
    <ellipse cx="42" cy="89" rx="7" ry="3.2" fill="#423d38"/>
    <ellipse cx="58" cy="89" rx="7" ry="3.2" fill="#423d38"/>`),

  // A stubby little dagger that hops point-first where it wants to go and is mostly a tripping hazard.
  nail: S(`
    <g transform="rotate(-14 50 64)">
      <path d="M40 46 L60 46 L57 72 L50 88 L43 72 Z" fill="#9ca4b0"/>
      <path d="M50 46 L60 46 L57 72 L50 88 Z" fill="#bec6d1"/>
      <rect x="31" y="40" width="38" height="8" rx="3.5" fill="#575c66"/>
      <rect x="44.5" y="24" width="11" height="17" rx="3" fill="#8a5b3c"/>
      <path d="M44.5 29 L55.5 29 M44.5 34 L55.5 34" stroke="#69432a" stroke-width="1.8"/>
      <circle cx="50" cy="20" r="6" fill="#c99c49"/>
      <circle cx="45" cy="54" r="2.4" fill="#1e2229"/>
      <circle cx="55" cy="54" r="2.4" fill="#1e2229"/>
      <path d="M42 50 L48 52 M58 50 L52 52" stroke="#454a54" stroke-width="1.8" stroke-linecap="round"/>
    </g>
    <path d="M36 86 Q 43 90 50 86 M64 84 Q 68 88 72 84" fill="none" stroke="#9c9484" stroke-width="2" stroke-linecap="round" opacity="0.7"/>`),

  // A plain old storage chest that sat somewhere a hundred years and woke up hungry.
  latchling: S(`
    <rect x="22" y="54" width="56" height="34" rx="4" fill="#855e3c"/>
    <rect x="26" y="54" width="6" height="34" fill="#4f535c"/>
    <rect x="68" y="54" width="6" height="34" fill="#4f535c"/>
    <rect x="22" y="81" width="56" height="7" rx="2" fill="#4f535c"/>
    <path d="M23 54 L77 54 L75 43 L25 43 Z" fill="#241c19"/>
    <path d="M26 54 L30 48 L34 54 L38 48 L42 54 L46 48 L50 54 L54 48 L58 54 L62 48 L66 54 L70 48 L74 54 Z" fill="#e8dec8"/>
    <circle cx="40" cy="48" r="2.7" fill="#f0c850"/>
    <circle cx="60" cy="48" r="2.7" fill="#f0c850"/>
    <circle cx="40" cy="48" r="1.2" fill="#1f1814"/>
    <circle cx="60" cy="48" r="1.2" fill="#1f1814"/>
    <g transform="rotate(-10 22 46)">
      <path d="M21 44 Q 21 26 50 26 Q 79 26 79 44 Z" fill="#966c47"/>
      <rect x="26" y="28" width="6" height="16" fill="#575c66"/>
      <rect x="68" y="28" width="6" height="16" fill="#575c66"/>
      <rect x="21" y="40" width="58" height="5" fill="#4f535c"/>
    </g>
    <rect x="44" y="54" width="12" height="12" rx="2.5" fill="#c99c49"/>
    <circle cx="50" cy="60" r="2" fill="#3a2c16"/>`),

  // A thorny young tree-thing, taller and stranger, whose roots already listen to the whole wood.
  'briar-sapling': S(`
    <circle cx="50" cy="27" r="16" fill="#4c8a41"/>
    <circle cx="35" cy="31" r="12" fill="#5da24f"/>
    <circle cx="65" cy="31" r="12" fill="#5da24f"/>
    <circle cx="50" cy="21" r="11" fill="#6fb75e"/>
    <path d="M36 52 Q 21 48 16 38 M64 52 Q 79 48 84 38" fill="none" stroke="#6b523b" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M24 46 L21 41 M76 46 L79 41 M29 50 L27 55 M71 50 L73 55" stroke="#4f3b29" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M39 38 Q 50 36 61 38 L64 78 Q 50 83 36 78 Z" fill="#755a41"/>
    <path d="M39 76 Q 28 85 20 89 M45 79 Q 41 87 38 90 M55 79 Q 59 87 62 90 M61 76 Q 72 85 80 89" fill="none" stroke="#634b35" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M38 56 L32 54 M62 60 L68 58 M37 68 L31 67" stroke="#4f3b29" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="44" cy="54" r="2.7" fill="#d9f088"/>
    <circle cx="56" cy="54" r="2.7" fill="#d9f088"/>
    <circle cx="44" cy="54" r="1.2" fill="#20301c"/>
    <circle cx="56" cy="54" r="1.2" fill="#20301c"/>
    <path d="M46 64 Q 50 62 54 64" fill="none" stroke="#453323" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="22" cy="36" rx="5" ry="2.8" fill="#79c168" transform="rotate(-24 22 36)"/>
    <ellipse cx="78" cy="36" rx="5" ry="2.8" fill="#79c168" transform="rotate(24 78 36)"/>`),

  // Its back glows like a banked coal; it is happiest sleeping in the forge while the smith works around it.
  coalback: S(`
    <path d="M64 70 Q 92 78 90 56 Q 89 44 76 47 Q 86 58 74 64 Z" fill="#363330"/>
    <path d="M38 50 L44 39 L51 48 L58 37 L64 49 L71 42 L74 55 Z" fill="#ff7326"/>
    <path d="M41 51 L45 43 L51 50 L58 41 L63 51 L69 46 L72 56 Z" fill="#ffba42"/>
    <ellipse cx="50" cy="66" rx="26" ry="17" fill="#423f3b"/>
    <ellipse cx="48" cy="75" rx="18" ry="8" fill="#c96f35" opacity="0.9"/>
    <path d="M35 78 L31 89 M44 80 L43 89 M59 80 L61 89 M67 77 L71 89" stroke="#33302d" stroke-width="5.2" stroke-linecap="round"/>
    <ellipse cx="24" cy="56" rx="13" ry="10.5" fill="#4c4944"/>
    <path d="M27 46 L34 39 L33 49 Z" fill="#363330"/>
    <circle cx="20" cy="54" r="2.8" fill="#ffb347"/>
    <circle cx="19.5" cy="54" r="1.2" fill="#241610"/>
    <path d="M12 60 Q 19 64 27 60" fill="none" stroke="#292623" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="48" cy="59" r="3" fill="#ff8a3d" opacity="0.85"/>
    <circle cx="57" cy="58" r="2.6" fill="#ffb347" opacity="0.85"/>
    <circle cx="65" cy="62" r="2.2" fill="#ff7326" opacity="0.85"/>
    <circle cx="84" cy="49" r="2.6" fill="#ff8a3d"/>`),

  // A mimic grown to the size of a strongroom. Its stomach is a vault where the gear of everyone it ever ate is still stacked in the dark.
  'the-hoard': S(`
    <path d="M14 48 Q 14 14 50 14 Q 86 14 86 48 Z" fill="#63452a"/>
    <rect x="22" y="16" width="7" height="32" fill="#454952"/>
    <rect x="71" y="16" width="7" height="32" fill="#454952"/>
    <rect x="14" y="42" width="72" height="6" fill="#3f434d"/>
    <rect x="14" y="64" width="72" height="25" rx="3" fill="#593e25"/>
    <rect x="22" y="64" width="7" height="25" fill="#454952"/>
    <rect x="71" y="64" width="7" height="25" fill="#454952"/>
    <rect x="14" y="83" width="72" height="6" rx="2" fill="#3f434d"/>
    <rect x="17" y="45" width="66" height="24" fill="#1c1614"/>
    <ellipse cx="38" cy="64" rx="8" ry="6" fill="#7a808c"/>
    <path d="M53 67 L66 54" stroke="#c99c49" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M57 59 L63 65" stroke="#c99c49" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="48" cy="65" r="3" fill="#e8be4a"/><circle cx="53" cy="66" r="2.6" fill="#ffd966"/><circle cx="67" cy="65" r="3" fill="#e8be4a"/>
    <path d="M18 46 L23 54 L28 46 L33 54 L38 46 L43 54 L48 46 L53 54 L58 46 L63 54 L68 46 L73 54 L78 46 L82 54 L82 46 Z" fill="#e8dec8"/>
    <path d="M18 69 L23 61 L28 69 L33 61 L38 69 L43 61 L48 69 L53 61 L58 69 L63 61 L68 69 L73 61 L78 69 L82 61 L82 69 Z" fill="#dfd5be"/>
    <circle cx="35" cy="54" r="2.8" fill="#f0c850"/><circle cx="50" cy="52" r="3.2" fill="#f0c850"/><circle cx="65" cy="54" r="2.8" fill="#f0c850"/>
    <rect x="42" y="69" width="16" height="14" rx="2.5" fill="#c99c49"/>
    <circle cx="50" cy="76" r="2.4" fill="#2e220e"/>`),

  // The black dog of ill omen, seen on lonely roads before a death in the parish; its eyes are coals and it does not bark.
  hellhound: S(`
    <path d="M70 58 Q 86 64 89 79 Q 86 84 81 80" fill="none" stroke="#1e1d24" stroke-width="4.4" stroke-linecap="round"/>
    <ellipse cx="51" cy="61" rx="24" ry="13" fill="#23222a" transform="rotate(-6 51 61)"/>
    <path d="M35 66 L32 89 M42 67 L42 89 M61 66 L61 89 M69 65 L73 89" stroke="#1c1b22" stroke-width="4.2" stroke-linecap="round"/>
    <path d="M28 50 L40 44 L46 57 L32 62 Z" fill="#2d2b36"/>
    <path d="M36 45 L46 42 L44 51 M33 58 L41 64 L35 65" fill="#2d2b36"/>
    <path d="M23 36 L20 20 L31 32 Z" fill="#1e1d24"/>
    <path d="M31 35 L35 20 L39 34 Z" fill="#2b2933"/>
    <ellipse cx="26" cy="42" rx="11.5" ry="9.5" fill="#292730"/>
    <path d="M17 42 L8 46 L11 50 L23 49 Z" fill="#23222a"/>
    <circle cx="22" cy="40" r="3.4" fill="#ff5a36" opacity="0.45"/>
    <circle cx="22" cy="40" r="2.2" fill="#ff5a36"/>
    <circle cx="22" cy="40" r="1" fill="#ffe080"/>`),

  // A little book that flies by flapping its covers, bashes into windows like a moth, and cannot be read because it will not sit still.
  flutterbook: S(`
    <path d="M50 48 L14 26 L12 60 L48 76 Z" fill="#7a4654"/>
    <path d="M50 48 L86 26 L88 60 L52 76 Z" fill="#6b3c49"/>
    <path d="M50 46 L19 29 L18 57 L48 72 Z" fill="#f0e7d3"/>
    <path d="M50 46 L81 29 L82 57 L52 72 Z" fill="#e5dbc5"/>
    <path d="M24 38 L42 48 M24 45 L42 55 M24 52 L38 60" stroke="#9e927c" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M76 38 L58 48 M76 45 L58 55 M76 52 L62 60" stroke="#9e927c" stroke-width="1.6" stroke-linecap="round"/>
    <rect x="46.5" y="45" width="7" height="31" rx="2" fill="#c99c49"/>
    <circle cx="43" cy="56" r="3.4" fill="#d9c8f0"/>
    <circle cx="57" cy="56" r="3.4" fill="#d9c8f0"/>
    <circle cx="43" cy="56" r="1.6" fill="#241c30"/>
    <circle cx="57" cy="56" r="1.6" fill="#241c30"/>
    <path d="M14 20 Q 10 26 12 32 M86 20 Q 90 26 88 32" fill="none" stroke="#b996e0" stroke-width="2" stroke-linecap="round" opacity="0.75"/>`),

  // Two heads, two tempers, one body; it guards whatever it is standing in front of, gate or not.
  'two-headed-hound': S(`
    <path d="M70 60 Q 86 52 87 40" fill="none" stroke="#36312f" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M87 40 Q 92 33 85 29 Q 81 35 84 41 Z" fill="#ff8a3d"/>
    <ellipse cx="54" cy="65" rx="23" ry="15.5" fill="#423d3b"/>
    <ellipse cx="42" cy="70" rx="10" ry="9" fill="#c96f35" opacity="0.85"/>
    <path d="M39 76 L37 89 M48 77 L48 89 M61 77 L61 89 M69 76 L72 89" stroke="#36312f" stroke-width="4.8" stroke-linecap="round"/>
    <circle cx="37" cy="89" r="3.4" fill="#e87836"/><circle cx="48" cy="89" r="3.4" fill="#e87836"/>
    <circle cx="61" cy="89" r="3.4" fill="#e87836"/><circle cx="72" cy="89" r="3.4" fill="#e87836"/>
    <path d="M41 55 L35 34 L46 37 L49 55 Z" fill="#3a3533"/>
    <path d="M34 32 L32 21 L40 29 Z M41 31 L45 20 L47 31 Z" fill="#302b2a"/>
    <circle cx="38" cy="36" r="10.5" fill="#4a4442"/>
    <ellipse cx="28" cy="39" rx="5.5" ry="3.8" fill="#423d3b"/>
    <circle cx="35" cy="34" r="2.4" fill="#ffb347"/><circle cx="35" cy="34" r="1.1" fill="#241610"/>
    <path d="M35 60 L24 53 L30 66 L41 68 Z" fill="#423d3b"/>
    <path d="M23 48 L20 38 L28 45 Z M29 48 L33 39 L34 49 Z" fill="#36312f"/>
    <circle cx="26" cy="54" r="10.5" fill="#524c49"/>
    <ellipse cx="16" cy="57" rx="5.5" ry="4" fill="#474240"/>
    <path d="M12 59 L21 59 L18 63 L13 62 Z" fill="#241c1a"/>
    <path d="M14 59 L15.5 62 L17 59" fill="#efe9db"/>
    <circle cx="23" cy="52" r="2.4" fill="#ff6a33"/><circle cx="23" cy="52" r="1.1" fill="#241610"/>`),

  // A longsword that has been in wars and hums at the start of a fight like it remembers them fondly.
  warbrand: S(`
    <path d="M24 38 Q 16 54 24 70 M76 38 Q 84 54 76 70" fill="none" stroke="#f0d378" stroke-width="2.2" stroke-linecap="round" opacity="0.7"/>
    <path d="M17 44 Q 12 54 17 64 M83 44 Q 88 54 83 64" fill="none" stroke="#f0d378" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>
    <g transform="rotate(-10 50 54)">
      <path d="M43 32 L57 32 L56 68 L50 86 L44 68 L44 58 L47 56 L44 54 Z" fill="#9ca4b0"/>
      <path d="M50 32 L57 32 L56 68 L50 86 Z" fill="#c4ccd6"/>
      <line x1="50" y1="36" x2="50" y2="74" stroke="#7d8591" stroke-width="1.6"/>
      <path d="M24 27 Q 50 34 76 27 L73 36 Q 50 41 27 36 Z" fill="#525763"/>
      <rect x="46" y="12" width="8" height="19" rx="2.5" fill="#7d4f32"/>
      <path d="M46 16 L54 16 M46 21 L54 21 M46 26 L54 26" stroke="#5c3821" stroke-width="1.6"/>
      <circle cx="50" cy="10" r="5.5" fill="#c99c49"/>
      <circle cx="44" cy="34" r="2.3" fill="#ffd966"/>
      <circle cx="56" cy="34" r="2.3" fill="#ffd966"/>
      <circle cx="44" cy="34" r="1.1" fill="#1e2229"/>
      <circle cx="56" cy="34" r="1.1" fill="#1e2229"/>
    </g>`),

  // A stooped, scrawny grave-vermin that collects bones the way a magpie collects string.
  bonepicker: S(`
    <path d="M62 48 L79 34" stroke="#ebe4d5" stroke-width="4" stroke-linecap="round"/>
    <circle cx="79" cy="32" r="2.8" fill="#ebe4d5"/><circle cx="81" cy="36" r="2.8" fill="#ebe4d5"/>
    <ellipse cx="54" cy="66" rx="18" ry="18" fill="#4a4952"/>
    <path d="M38 78 L42 89 M58 79 L60 89" stroke="#75747a" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M41 56 Q 34 44 42 36 Q 53 33 60 44 Q 62 56 50 61 Z" fill="#89888f"/>
    <path d="M36 44 L26 39 L35 50 Z" fill="#7d7c82"/>
    <path d="M55 40 L63 32 L60 44 Z" fill="#7d7c82"/>
    <circle cx="41" cy="46" r="3.4" fill="#e8ebdf"/>
    <circle cx="50" cy="46" r="3.4" fill="#e8ebdf"/>
    <circle cx="40.5" cy="46" r="1.4" fill="#242429"/>
    <circle cx="49.5" cy="46" r="1.4" fill="#242429"/>
    <path d="M38 62 Q 30 68 35 76" fill="none" stroke="#89888f" stroke-width="3.8" stroke-linecap="round"/>
    <path d="M27 72 L47 68" stroke="#ebe4d5" stroke-width="4.4" stroke-linecap="round"/>
    <circle cx="26" cy="70" r="2.8" fill="#ebe4d5"/><circle cx="27" cy="75" r="2.8" fill="#ebe4d5"/>
    <circle cx="48" cy="66" r="2.8" fill="#ebe4d5"/><circle cx="48" cy="71" r="2.8" fill="#ebe4d5"/>`),

  // A hyena-backed pup-thing that lives in graveyards and eats what the ground gives up. All jaw and patience.
  gravegnaw: S(`
    <path d="M68 68 Q 81 74 84 82" fill="none" stroke="#5c574f" stroke-width="4" stroke-linecap="round"/>
    <path d="M32 45 L39 38 L44 45 L51 40 L55 48 L62 46 L65 55 Z" fill="#47443d"/>
    <path d="M32 52 Q 52 46 72 60 Q 74 74 62 78 L36 74 Z" fill="#787267"/>
    <circle cx="52" cy="61" r="3" fill="#524e46"/><circle cx="62" cy="66" r="2.6" fill="#524e46"/><circle cx="46" cy="68" r="2.4" fill="#524e46"/>
    <path d="M38 72 L36 89 M46 73 L46 89 M60 75 L61 89 M67 74 L70 89" stroke="#5c574f" stroke-width="4.6" stroke-linecap="round"/>
    <circle cx="26" cy="36" r="5.5" fill="#5c574f"/>
    <circle cx="38" cy="36" r="5.5" fill="#5c574f"/>
    <ellipse cx="29" cy="50" rx="14" ry="12.5" fill="#827b6f"/>
    <path d="M12 51 L26 48 L29 61 L14 61 Z" fill="#6b655b"/>
    <path d="M14 58 L26 57 L24 62 L15 61 Z" fill="#292420"/>
    <path d="M15 58 L17 61 L19 58 L21 61 L23 58" fill="#ebe4d5"/>
    <circle cx="25" cy="46" r="2.7" fill="#d3de8e"/>
    <circle cx="24.5" cy="46" r="1.2" fill="#1e2218"/>
    <ellipse cx="14" cy="52" rx="2.4" ry="1.8" fill="#2b2824"/>`),

  // A fresh corpse that got up wrong. Grave-dirt still under its nails, confused, clumsy.
  'fledgling-vampire': S(`
    <path d="M35 48 L12 42 L20 62 L14 70 L34 68 Z" fill="#463b4d"/>
    <path d="M65 48 L88 42 L80 62 L86 70 L66 68 Z" fill="#463b4d"/>
    <path d="M36 52 Q 50 48 64 52 L67 84 Q 50 88 33 84 Z" fill="#372e3d"/>
    <path d="M37 56 Q 22 62 20 55 M63 58 Q 78 65 81 58" fill="none" stroke="#c2bcc7" stroke-width="4.4" stroke-linecap="round"/>
    <circle cx="19" cy="54" r="3" fill="#634d3c"/><circle cx="82" cy="57" r="3" fill="#634d3c"/>
    <path d="M44 82 L41 90 M56 82 L59 90" stroke="#524659" stroke-width="4.2" stroke-linecap="round"/>
    <circle cx="50" cy="39" r="14.5" fill="#cbc5d0"/>
    <path d="M35 36 Q 38 20 52 22 Q 65 23 65 36 L60 31 L54 34 L48 29 L41 34 Z" fill="#2c2633"/>
    <path d="M36 41 L30 37 L35 45 Z M64 41 L70 37 L65 45 Z" fill="#cbc5d0"/>
    <circle cx="44" cy="40" r="3.4" fill="#d96259"/>
    <circle cx="56" cy="40" r="3.4" fill="#d96259"/>
    <circle cx="44" cy="40" r="1.5" fill="#1e1824"/>
    <circle cx="56" cy="40" r="1.5" fill="#1e1824"/>
    <path d="M44 48 Q 50 51 56 48" fill="none" stroke="#4a3f52" stroke-width="2" stroke-linecap="round"/>
    <path d="M45 48 L46.5 52 L48 49 M52 49 L53.5 52 L55 48" fill="#f5f1e6"/>
    <circle cx="40" cy="46" r="1.8" fill="#634d3c" opacity="0.65"/>`),

  // A corpse that walked back for ONE unfinished thing — a debt, a betrayal, a name it never got to say.
  revenant: S(`
    <path d="M38 42 Q 52 38 66 44 L72 86 L62 82 L55 88 L46 83 L36 88 L38 42 Z" fill="#464f57"/>
    <path d="M40 48 L64 45 L66 76 L41 78 Z" fill="#59636b"/>
    <path d="M41 52 L64 56 M40 62 L65 65 M41 71 L64 73" stroke="#9ea8a8" stroke-width="2.4" stroke-linecap="round" opacity="0.7"/>
    <circle cx="51" cy="59" r="5" fill="#98dce6" opacity="0.35"/>
    <circle cx="51" cy="59" r="2.6" fill="#b8f0f7"/>
    <path d="M42 47 L16 44" stroke="#b5c0c2" stroke-width="5" stroke-linecap="round"/>
    <path d="M16 44 L10 43 M16 45 L12 47" stroke="#c6cfd1" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M62 49 Q 72 59 69 72" fill="none" stroke="#59636b" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M38 36 Q 38 15 53 16 Q 68 17 67 38 Q 60 32 52 32 Q 44 32 38 36 Z" fill="#3a424a"/>
    <ellipse cx="51" cy="31" rx="11" ry="12" fill="#c4cdcf"/>
    <ellipse cx="46" cy="30" rx="2.8" ry="3.2" fill="#252c33"/>
    <ellipse cx="55" cy="30" rx="2.8" ry="3.2" fill="#252c33"/>
    <circle cx="46" cy="30" r="1.3" fill="#98dce6"/>
    <circle cx="55" cy="30" r="1.3" fill="#98dce6"/>
    <path d="M47 38 L54 38" stroke="#59636b" stroke-width="2" stroke-linecap="round"/>
    <path d="M45 84 L44 90 M59 84 L60 90" stroke="#3a424a" stroke-width="4.4" stroke-linecap="round"/>`),

  // The desert and graveyard corpse-eater: hunched, long-armed, jaw that unhinges, and it can mimic a human voice — badly.
  ghoul: S(`
    <path d="M46 28 L55 21 L59 30 L67 26 L68 37 Z" fill="#47443d"/>
    <ellipse cx="54" cy="56" rx="20" ry="22" fill="#6b665c" transform="rotate(14 54 56)"/>
    <path d="M44 74 L42 89 M60 74 L63 89" stroke="#545047" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M40 50 Q 22 64 20 84" fill="none" stroke="#787267" stroke-width="5.4" stroke-linecap="round"/>
    <path d="M68 54 Q 80 68 78 86" fill="none" stroke="#615c52" stroke-width="5.4" stroke-linecap="round"/>
    <path d="M20 84 L15 88 M20 84 L20 89 M78 86 L83 89 M78 86 L76 90" stroke="#47443d" stroke-width="2.2" stroke-linecap="round"/>
    <ellipse cx="38" cy="40" rx="14" ry="12" fill="#80796d"/>
    <path d="M26 42 L24 58 Q 35 63 45 55 L46 44 Z" fill="#736c61"/>
    <path d="M28 45 L42 46 L41 55 Q 34 58 27 54 Z" fill="#24201c"/>
    <path d="M29 45 L31 50 L33 45 L36 50 L38 45 L40 49 L41 46" fill="#ebe4d5"/>
    <path d="M29 54 L31 51 L34 55 L37 51 L39 55" fill="#ebe4d5"/>
    <circle cx="33" cy="36" r="2.8" fill="#d3de8e"/>
    <circle cx="43" cy="36" r="2.8" fill="#d3de8e"/>
    <circle cx="33" cy="36" r="1.2" fill="#1c2116"/>
    <circle cx="43" cy="36" r="1.2" fill="#1c2116"/>
    <path d="M46 31 L53 26 L50 35 Z" fill="#6b665c"/>`),

  // Human-shaped, but wrong the way a coat on a fencepost is wrong: grey, dried out, eyes gone the color of old milk.
  necromancer: S(`
    <path d="M77 24 L74 89" stroke="#d9d0be" stroke-width="3.6" stroke-linecap="round"/>
    <circle cx="77" cy="21" r="6" fill="#b59be0" opacity="0.4"/>
    <path d="M77 14 Q 82 20 77 25 Q 72 20 77 14 Z" fill="#d5c4f0"/>
    <path d="M35 39 L20 55 L26 60 L37 50 Z" fill="#3d3c45"/>
    <path d="M65 39 L78 52 L73 57 L63 49 Z" fill="#3d3c45"/>
    <path d="M35 38 Q 50 34 65 38 L71 88 L58 84 L50 89 L42 84 L29 88 Z" fill="#464550"/>
    <path d="M43 48 L57 48 M42 54 L58 54 M44 60 L56 60" stroke="#dfd8c8" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M36 39 L30 27 L42 33 Z M64 39 L70 27 L58 33 Z" fill="#36353e"/>
    <ellipse cx="50" cy="27" rx="10.5" ry="12.5" fill="#919096"/>
    <path d="M42 34 L58 34 L54 39 L46 39 Z" fill="#7d7c82"/>
    <circle cx="45.5" cy="26" r="3" fill="#f0f2e4"/>
    <circle cx="54.5" cy="26" r="3" fill="#f0f2e4"/>
    <circle cx="45.5" cy="26" r="1" fill="#c7c9bc"/>
    <circle cx="54.5" cy="26" r="1" fill="#c7c9bc"/>
    <path d="M47 34 L53 34" stroke="#464550" stroke-width="1.6" stroke-linecap="round"/>`),

  // One that has eaten the dead for a hundred years and remembers them. It speaks in the voices of everyone it has ever eaten.
  'elder-ghoul': S(`
    <path d="M35 20 L45 12 L52 22 L62 14 L67 26 L77 22 L75 37 Z" fill="#36332d"/>
    <path d="M24 44 L80 42 L84 74 L74 68 L67 78 L56 70 L46 79 L36 70 L24 76 Z" fill="#424542"/>
    <ellipse cx="52" cy="54" rx="22" ry="23" fill="#545049"/>
    <path d="M44 54 L61 52 M43 61 L60 59 M45 68 L59 66" stroke="#cfc7b4" stroke-width="2.4" stroke-linecap="round" opacity="0.75"/>
    <path d="M41 74 L39 89 M61 74 L64 89" stroke="#3b3832" stroke-width="5.6" stroke-linecap="round"/>
    <path d="M34 48 Q 14 59 13 83" fill="none" stroke="#635e56" stroke-width="6" stroke-linecap="round"/>
    <path d="M70 50 Q 87 61 85 83" fill="none" stroke="#4b4740" stroke-width="6" stroke-linecap="round"/>
    <path d="M13 83 L8 87 M13 83 L13 89 M13 83 L18 88 M85 83 L90 87 M85 83 L84 89" stroke="#33302b" stroke-width="2.2" stroke-linecap="round"/>
    <ellipse cx="44" cy="34" rx="15" ry="13" fill="#6b665d"/>
    <path d="M31 36 L29 56 Q 43 63 54 53 L55 38 Z" fill="#5e5951"/>
    <path d="M33 39 L51 40 L50 53 Q 42 57 33 52 Z" fill="#1c1916"/>
    <path d="M34 39 L36.5 45 L39 39 L42 45 L44.5 39 L47.5 45 L50 40" fill="#ebe4d5"/>
    <path d="M35 52 L37.5 47 L40.5 53 L43.5 47 L46.5 53 L49 48" fill="#ebe4d5"/>
    <circle cx="38" cy="30" r="3" fill="#e0ed9a"/>
    <circle cx="50" cy="30" r="3" fill="#e0ed9a"/>
    <circle cx="38" cy="30" r="1.2" fill="#1c2116"/>
    <circle cx="50" cy="30" r="1.2" fill="#1c2116"/>
    <path d="M18 33 Q 15 26 20 22 Q 24 27 21 34 Z" fill="#b8e3db" opacity="0.75"/>
    <path d="M26 20 Q 24 14 28 11 Q 31 15 28 21 Z" fill="#b8e3db" opacity="0.65"/>
    <path d="M81 36 Q 79 29 84 26 Q 87 31 84 37 Z" fill="#b8e3db" opacity="0.7"/>`),

  // The wild man of the high snows, who leaves footprints bigger than a sledge and is gone before the wind covers them.
  yeti: S(`
    <path d="M27 48 Q 13 62 17 82" fill="none" stroke="#c8d6e0" stroke-width="11" stroke-linecap="round"/>
    <path d="M73 48 Q 87 62 83 82" fill="none" stroke="#c8d6e0" stroke-width="11" stroke-linecap="round"/>
    <ellipse cx="50" cy="60" rx="27" ry="26" fill="#dce6ed"/>
    <path d="M25 54 L20 60 L27 64 M75 54 L80 60 L73 64" fill="#dce6ed"/>
    <path d="M30 34 Q 36 14 50 15 Q 64 14 70 34 Q 73 48 50 50 Q 27 48 30 34 Z" fill="#ebf1f5"/>
    <ellipse cx="50" cy="36" rx="13" ry="10.5" fill="#5e7285"/>
    <path d="M37 32 Q 50 28 63 32 L61 35 Q 50 32 39 35 Z" fill="#ebf1f5"/>
    <circle cx="44.5" cy="36" r="2.7" fill="#a2ebf5"/>
    <circle cx="55.5" cy="36" r="2.7" fill="#a2ebf5"/>
    <circle cx="44.5" cy="36" r="1.2" fill="#182633"/>
    <circle cx="55.5" cy="36" r="1.2" fill="#182633"/>
    <path d="M45 43 Q 50 41 55 43" fill="none" stroke="#3c4c5c" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="36" cy="87" rx="12" ry="5" fill="#9fb4c4"/>
    <ellipse cx="64" cy="87" rx="12" ry="5" fill="#9fb4c4"/>
    <circle cx="17" cy="82" r="5.5" fill="#5e7285"/>
    <circle cx="83" cy="82" r="5.5" fill="#5e7285"/>
    <circle cx="20" cy="90" r="2.5" fill="#ebf1f5" opacity="0.8"/><circle cx="81" cy="89" r="2.2" fill="#ebf1f5" opacity="0.8"/>`),

  // A great ape of the deep timber, strong enough to uproot the trees he hides behind.
  'woods-ape': S(`
    <path d="M78 72 L86 24" stroke="#5e432e" stroke-width="5" stroke-linecap="round"/>
    <path d="M86 14 L77 30 L95 30 Z M85 22 L75 37 L94 37 Z" fill="#4c8a41"/>
    <path d="M27 50 Q 15 65 20 82" fill="none" stroke="#6b4d35" stroke-width="10.5" stroke-linecap="round"/>
    <path d="M71 50 Q 82 57 81 66" fill="none" stroke="#6b4d35" stroke-width="10" stroke-linecap="round"/>
    <ellipse cx="48" cy="62" rx="25" ry="24" fill="#7c5b40"/>
    <ellipse cx="48" cy="64" rx="15" ry="15" fill="#a88865"/>
    <circle cx="35" cy="29" r="5" fill="#6b4d35"/><circle cx="61" cy="29" r="5" fill="#6b4d35"/>
    <ellipse cx="48" cy="34" rx="15.5" ry="14" fill="#75553b"/>
    <ellipse cx="48" cy="39" rx="11" ry="8.5" fill="#b89872"/>
    <path d="M38 33 L46 35 M58 33 L50 35" stroke="#45301f" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="43" cy="36" r="2.5" fill="#241c16"/>
    <circle cx="53" cy="36" r="2.5" fill="#241c16"/>
    <path d="M43 43 Q 48 41 53 43" fill="none" stroke="#5c402a" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="36" cy="48" rx="6" ry="3.5" fill="#5da24f" transform="rotate(-18 36 48)"/>
    <ellipse cx="60" cy="48" rx="5.5" ry="3.2" fill="#4c8a41" transform="rotate(18 60 48)"/>
    <ellipse cx="37" cy="88" rx="9.5" ry="4.2" fill="#523925"/>
    <ellipse cx="59" cy="88" rx="9.5" ry="4.2" fill="#523925"/>`),

  // Three tails now, and its tricks have stopped being funny to the villages it haunts.
  'three-tail-fox': S(`
    <path d="M58 64 Q 78 44 74 22 Q 67 24 63 36 Q 59 49 58 64 Z" fill="#c4622d"/>
    <path d="M74 22 Q 67 24 65 31 Q 71 31 74 22 Z" fill="#f2e6d0"/>
    <path d="M62 66 Q 89 56 91 34 Q 82 34 75 45 Q 67 55 62 66 Z" fill="#d6733b"/>
    <path d="M91 34 Q 82 34 79 42 Q 86 43 91 34 Z" fill="#f2e6d0"/>
    <path d="M62 70 Q 86 76 92 60 Q 84 56 76 62 Q 69 66 62 70 Z" fill="#e08046"/>
    <path d="M92 60 Q 84 56 81 62 Q 87 65 92 60 Z" fill="#f2e6d0"/>
    <ellipse cx="47" cy="68" rx="20" ry="13.5" fill="#d6733b"/>
    <ellipse cx="34" cy="67" rx="9" ry="11" fill="#f2e6d0"/>
    <path d="M35 76 L33 89 M43 78 L42 89 M57 77 L58 89 M64 76 L66 89" stroke="#4a3328" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M24 41 L17 16 L36 37 Z" fill="#c4622d"/>
    <path d="M35 41 L44 16 L47 41 Z" fill="#d6733b"/>
    <path d="M25 38 L20 22 L33 36 Z" fill="#f2e6d0"/>
    <path d="M37 39 L43 22 L45 38 Z" fill="#f2e6d0"/>
    <ellipse cx="32" cy="44" rx="12.5" ry="11" fill="#e08046"/>
    <path d="M13 48 L24 44 L34 52 Q 24 55 15 51 Z" fill="#f2e6d0"/>
    <ellipse cx="14" cy="48" rx="2.4" ry="1.8" fill="#241c18"/>
    <path d="M23 41 L31 43" stroke="#4a3328" stroke-width="2" stroke-linecap="round"/>
    <circle cx="27" cy="44" r="2.5" fill="#d9a8f0"/>
    <circle cx="27" cy="44" r="1.2" fill="#24182e"/>
    <circle cx="58" cy="24" r="3" fill="#b996e0" opacity="0.85"/>
    <circle cx="81" cy="25" r="2.4" fill="#f5dc78" opacity="0.9"/>
    <circle cx="15" cy="34" r="2.2" fill="#b996e0" opacity="0.8"/>`),

  // A still, pale cocoon. Inside, something is rearranging itself around a pair of red eyes.
  'pale-cocoon': S(`
    <line x1="50" y1="6" x2="50" y2="20" stroke="#c8c2b4" stroke-width="2"/>
    <path d="M50 16 Q 71 22 72 52 Q 71 80 50 86 Q 29 80 28 52 Q 29 22 50 16 Z" fill="#dfd9c7"/>
    <path d="M50 19 Q 66 25 67 52 Q 66 76 50 82 Q 34 76 33 52 Q 34 25 50 19 Z" fill="#ece7d8"/>
    <path d="M31 36 Q 50 43 69 34 M29 50 Q 50 58 71 49 M31 66 Q 50 74 69 65 M36 27 Q 50 32 64 26 M36 76 Q 50 81 64 76" fill="none" stroke="#c7bfa8" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M38 44 Q 50 40 62 44 L60 55 Q 50 59 40 55 Z" fill="#241c1f"/>
    <circle cx="44" cy="49.5" r="3.4" fill="#d9443d" opacity="0.45"/>
    <circle cx="56" cy="49.5" r="3.4" fill="#d9443d" opacity="0.45"/>
    <circle cx="44" cy="49.5" r="2.2" fill="#e64e45"/>
    <circle cx="56" cy="49.5" r="2.2" fill="#e64e45"/>
    <circle cx="44" cy="49.5" r="0.9" fill="#ffe6d9"/>
    <circle cx="56" cy="49.5" r="0.9" fill="#ffe6d9"/>`),

  // A wingless dragonet, all appetite and smoke, small enough to be underestimated exactly once.
  wyrmling: S(`
    <path d="M64 70 Q 86 74 90 56 Q 89 48 80 51 Q 84 60 72 64 Z" fill="#993b32"/>
    <path d="M40 53 L45 47 L50 53 L56 47 L61 54 L67 50 L70 58 Z" fill="#e3c27d"/>
    <ellipse cx="50" cy="69" rx="22" ry="15" fill="#b3473d"/>
    <ellipse cx="46" cy="75" rx="15" ry="7.5" fill="#e3c27d"/>
    <path d="M36 78 L34 89 M45 79 L45 89 M58 79 L59 89 M65 78 L68 89" stroke="#8f342c" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M30 42 L34 31 L37 42 Z M24 43 L25 33 L30 42 Z" fill="#e3c27d"/>
    <ellipse cx="26" cy="54" rx="13" ry="10.5" fill="#bf5045"/>
    <ellipse cx="16" cy="57" rx="6" ry="4.5" fill="#b3473d"/>
    <circle cx="23" cy="52" r="2.7" fill="#ffd966"/>
    <circle cx="22.5" cy="52" r="1.3" fill="#1e1814"/>
    <path d="M12 60 L22 61" stroke="#6e241d" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="11" cy="51" r="2.6" fill="#9c9894" opacity="0.7"/>
    <circle cx="8" cy="45" r="3.4" fill="#b5b0aa" opacity="0.55"/>
    <circle cx="14" cy="42" r="2.2" fill="#b5b0aa" opacity="0.45"/>`),

  // A young drake, wings grown, fire coming in; it has started, in a small way, to hoard.
  drake: S(`
    <path d="M46 50 L62 18 L86 24 L76 42 L84 52 L60 56 Z" fill="#7d2c25"/>
    <path d="M51 48 L63 24 L80 28 L72 42 L77 49 L60 53 Z" fill="#c9684d"/>
    <path d="M68 68 Q 88 76 92 56 Q 89 48 82 54 Q 84 64 72 64 Z" fill="#8f342c"/>
    <ellipse cx="52" cy="67" rx="22" ry="15" fill="#a84036"/>
    <ellipse cx="47" cy="73" rx="15" ry="8" fill="#e3c27d"/>
    <path d="M36 58 L26 32 Q 36 31 42 42 L45 58 Z" fill="#a84036"/>
    <path d="M34 59 L27 38 L34 38 L39 59 Z" fill="#e3c27d"/>
    <path d="M38 77 L35 89 M47 78 L47 89 M60 77 L61 89 M68 76 L71 89" stroke="#852e27" stroke-width="4.6" stroke-linecap="round"/>
    <path d="M27 25 L36 14 L34 27 Z M22 25 L26 14 L28 26 Z" fill="#e3c27d"/>
    <ellipse cx="24" cy="31" rx="12" ry="9" fill="#bd4c40"/>
    <ellipse cx="14" cy="34" rx="5.5" ry="3.8" fill="#a84036"/>
    <circle cx="21" cy="29" r="2.7" fill="#ffd966"/>
    <circle cx="20.5" cy="29" r="1.2" fill="#1e1814"/>
    <path d="M10 35 Q 4 36 5 30 Q 9 30 11 33 Z" fill="#ff8a3d"/>
    <circle cx="77" cy="87" r="3.4" fill="#e8be4a"/><circle cx="83" cy="88" r="3" fill="#ffd966"/><circle cx="72" cy="89" r="2.8" fill="#d9a638"/><circle cx="80" cy="84" r="2.6" fill="#e8be4a"/>`),

  // The full suit, standing at its post, saluting visitors a century dead.
  'suit-of-armor': S(`
    <path d="M50 15 Q 64 9 72 19 Q 64 25 56 21 Z" fill="#9e4c4c"/>
    <path d="M68 44 Q 76 56 74 70" fill="none" stroke="#646973" stroke-width="7" stroke-linecap="round"/>
    <path d="M74 68 L74 88" stroke="#9ca4b0" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M69 70 L79 70" stroke="#525763" stroke-width="2.8" stroke-linecap="round"/>
    <path d="M35 42 Q 50 37 65 42 L62 67 Q 50 71 38 67 Z" fill="#737882"/>
    <path d="M40 46 Q 50 43 60 46 L58 63 Q 50 66 42 63 Z" fill="#878d99"/>
    <circle cx="34" cy="45" r="7.5" fill="#646973"/>
    <circle cx="66" cy="45" r="7.5" fill="#646973"/>
    <path d="M31 46 Q 21 44 26 30 L38 26" fill="none" stroke="#7d838e" stroke-width="6.4" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M43 68 L41 88 M57 68 L59 88" stroke="#646973" stroke-width="7.5" stroke-linecap="round"/>
    <ellipse cx="40" cy="89" rx="6.5" ry="3.4" fill="#525763"/>
    <ellipse cx="60" cy="89" rx="6.5" ry="3.4" fill="#525763"/>
    <path d="M38 36 Q 38 15 50 15 Q 62 15 62 36 Q 50 40 38 36 Z" fill="#7d838e"/>
    <rect x="41" y="25" width="18" height="5" rx="2" fill="#23252e"/>
    <circle cx="46" cy="27.5" r="1.8" fill="#9ec4e8"/>
    <circle cx="54" cy="27.5" r="1.8" fill="#9ec4e8"/>`),

  // Heavy, chained shut, and whispering; it reads its reader back.
  grimoire: S(`
    <g transform="rotate(-5 50 52)">
      <rect x="27" y="20" width="49" height="62" rx="4" fill="#d9cfba"/>
      <rect x="23" y="17" width="50" height="64" rx="4" fill="#592d3d"/>
      <rect x="23" y="17" width="10" height="64" rx="3" fill="#42202d"/>
      <path d="M62 17 L73 17 L73 28 Z M62 81 L73 81 L73 70 Z" fill="#c99c49"/>
      <path d="M23 28 L76 68 M23 68 L76 28" stroke="#5a606b" stroke-width="4.4" stroke-dasharray="6 3" stroke-linecap="round"/>
      <ellipse cx="50" cy="49" rx="14" ry="9" fill="#2b1824"/>
      <ellipse cx="50" cy="49" rx="11.5" ry="7" fill="#e2d4f5"/>
      <circle cx="50" cy="49" r="5" fill="#8254ba"/>
      <circle cx="50" cy="49" r="2.2" fill="#1e132b"/>
      <circle cx="51.6" cy="47.4" r="1" fill="#ffffff"/>
      <rect x="66" y="45" width="11" height="11" rx="2.5" fill="#4f545e"/>
      <circle cx="71.5" cy="50.5" r="2" fill="#c99c49"/>
    </g>
    <path d="M80 34 Q 87 30 85 23 M82 54 Q 90 52 89 45 M16 40 Q 10 36 13 29" fill="none" stroke="#b996e0" stroke-width="2" stroke-linecap="round" opacity="0.75"/>`),

  // The true dragon of the stories: old, winged, fire-hearted, and rich beyond the dreams of kings.
  dragon: S(`
    <path d="M40 44 L16 14 L8 32 L18 46 L34 50 Z" fill="#631f1a"/>
    <path d="M36 44 L18 20 L13 33 L21 43 L34 47 Z" fill="#b3533d"/>
    <path d="M54 44 L76 10 L94 26 L86 45 L92 55 L64 56 Z" fill="#752620"/>
    <path d="M58 44 L76 17 L88 29 L81 43 L85 50 L64 53 Z" fill="#cf6b4e"/>
    <path d="M68 68 Q 92 76 94 56 Q 91 48 84 55 Q 86 65 72 66 Z" fill="#752620"/>
    <path d="M94 56 L96 49 L89 53 Z" fill="#e3c27d"/>
    <ellipse cx="55" cy="65" rx="23" ry="16" fill="#8f3129"/>
    <ellipse cx="48" cy="70" rx="16" ry="9.5" fill="#e3c27d"/>
    <circle cx="43" cy="61" r="7" fill="#ff8a3d" opacity="0.55"/>
    <circle cx="43" cy="61" r="3.6" fill="#ffd966" opacity="0.7"/>
    <path d="M38 56 Q 31 38 35 22 L46 28 Q 44 42 49 56 Z" fill="#9e3a32"/>
    <path d="M36 56 Q 32 41 36 28 L41 30 Q 39 42 42 56 Z" fill="#e3c27d"/>
    <path d="M39 76 L37 87 M48 77 L48 87 M62 76 L63 87 M70 75 L73 87" stroke="#6e231d" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M39 17 L53 8 L45 21 Z M32 18 L39 7 L39 20 Z" fill="#e3c27d"/>
    <ellipse cx="34" cy="23" rx="13" ry="9" fill="#ad4238"/>
    <path d="M18 24 L30 21 L32 30 L20 31 Z" fill="#94342c"/>
    <path d="M18 29 L9 27 Q 10 22 16 23 Z" fill="#ff8a3d"/>
    <path d="M14 27 L7 25 Q 9 23 14 25 Z" fill="#ffd966"/>
    <circle cx="31" cy="21" r="2.8" fill="#ffd966"/>
    <circle cx="30.5" cy="21" r="1.2" fill="#1e1814"/>
    <path d="M18 89 Q 50 76 86 89 Z" fill="#d49e32"/>
    <circle cx="29" cy="87" r="3.2" fill="#ffd966"/><circle cx="44" cy="84" r="3.4" fill="#ffd966"/><circle cx="60" cy="85" r="3.2" fill="#ffd966"/><circle cx="75" cy="87" r="3" fill="#ffd966"/>
    <path d="M51 82 L53 74 L56 78 L59 73 L61 82 Z" fill="#ffe17d"/>`),

  // A land-beast like a living hill with cedars for ribs, standing in a river that parts around its legs.
  behemoth: S(`
    <path d="M44 36 L50 16 L56 36 Z M60 39 L66 20 L72 39 Z M72 44 L77 29 L82 44 Z" fill="#3a6b35"/>
    <path d="M48 34 L50 22 L52 34 M64 37 L66 26 L68 37" stroke="#558a48" stroke-width="1.6"/>
    <path d="M24 68 Q 26 30 56 32 Q 86 34 86 68 L84 78 L26 78 Z" fill="#7d7465"/>
    <path d="M31 44 Q 56 28 82 46 Q 74 52 56 49 Q 39 51 31 44 Z" fill="#588f4a"/>
    <path d="M31 74 L30 89 M44 74 L44 89 M64 74 L64 89 M77 74 L78 89" stroke="#696153" stroke-width="9" stroke-linecap="round"/>
    <path d="M84 62 Q 92 66 91 75" fill="none" stroke="#696153" stroke-width="4" stroke-linecap="round"/>
    <path d="M18 46 Q 8 36 16 28 Q 18 35 24 42 Z" fill="#dfd7c5"/>
    <path d="M28 45 Q 24 33 34 29 Q 34 36 33 43 Z" fill="#cfc7b4"/>
    <ellipse cx="22" cy="54" rx="13.5" ry="12" fill="#8c8373"/>
    <ellipse cx="14" cy="59" rx="6.5" ry="5.5" fill="#756d5f"/>
    <circle cx="21" cy="51" r="2.6" fill="#f0cf6e"/>
    <circle cx="20.5" cy="51" r="1.2" fill="#26221a"/>
    <path d="M10 86 Q 24 81 36 86 Q 54 91 70 86 Q 82 82 91 87" fill="none" stroke="#6fb0cc" stroke-width="4" stroke-linecap="round"/>
    <path d="M14 86 Q 26 83 37 86 Q 54 90 70 86 Q 81 83 89 87" fill="none" stroke="#b5e5f0" stroke-width="1.8" stroke-linecap="round"/>`),

  // The fairy cat of Celtic lore, grown to the size of a hound, walking upright at crossroads. The spot stays through the evolution.
  'cait-sith': S(`
    <path d="M64 76 Q 88 76 88 52 Q 88 38 77 41" fill="none" stroke="#25242e" stroke-width="6.5" stroke-linecap="round"/>
    <ellipse cx="50" cy="64" rx="20" ry="23" fill="#282733"/>
    <ellipse cx="50" cy="59" rx="8.2" ry="7.4" fill="#f7f3e8" opacity="0.25"/>
    <ellipse cx="50" cy="59" rx="6.5" ry="5.8" fill="#f7f3e8"/>
    <path d="M34 55 Q 24 62 28 70 M66 55 Q 76 62 72 70" fill="none" stroke="#282733" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M41 81 L39 89 M59 81 L61 89" stroke="#22212b" stroke-width="6.5" stroke-linecap="round"/>
    <ellipse cx="38" cy="89" rx="6" ry="3.2" fill="#1e1d26"/>
    <ellipse cx="62" cy="89" rx="6" ry="3.2" fill="#1e1d26"/>
    <path d="M35 32 L29 12 L46 25 Z" fill="#282733"/>
    <path d="M65 32 L71 12 L54 25 Z" fill="#282733"/>
    <path d="M36 28 L33 18 L43 25 Z" fill="#8f6270"/>
    <path d="M64 28 L67 18 L57 25 Z" fill="#8f6270"/>
    <circle cx="50" cy="34" r="14.5" fill="#302f3d"/>
    <circle cx="44" cy="33" r="3.4" fill="#f0d878"/>
    <circle cx="56" cy="33" r="3.4" fill="#f0d878"/>
    <ellipse cx="44" cy="33" rx="1.1" ry="2.6" fill="#1c1924"/>
    <ellipse cx="56" cy="33" rx="1.1" ry="2.6" fill="#1c1924"/>
    <ellipse cx="50" cy="39" rx="2.4" ry="1.6" fill="#d99aa4"/>
    <path d="M46 42 Q 50 45 54 42" fill="none" stroke="#7a7585" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M34 37 L22 35 M34 40 L23 43 M66 37 L78 35 M66 40 L77 43" stroke="#6f6c7d" stroke-width="1.4" stroke-linecap="round"/>
    <circle cx="20" cy="48" r="3.4" fill="#b8e3eb" opacity="0.7"/><circle cx="20" cy="48" r="1.6" fill="#eefafc"/>
    <circle cx="81" cy="28" r="2.8" fill="#c7b5eb" opacity="0.75"/><circle cx="81" cy="28" r="1.3" fill="#f4effc"/>`),

  // --- Sprite Run 2 (Dec 30, 2026): Z2+Z3 evolved forms & Warden teams ---
  // An ancient raven who has watched a hundred years of roads and remembers every traveler on them.
  'elder-raven': S(`
    <path d="M58 58 L91 66 L74 74 L89 77 L61 78 Z" fill="#1e1f26"/>
    <path d="M62 64 L85 71" stroke="#4f5260" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M30 80 Q 48 76 66 80 L70 90 L26 90 Z" fill="#8d8a80"/>
    <path d="M35 83 Q 48 80 61 83" stroke="#6e6b62" stroke-width="1.6" fill="none" stroke-linecap="round"/>
    <ellipse cx="50" cy="54" rx="22" ry="20" fill="#282933" transform="rotate(-14 50 54)"/>
    <path d="M40 44 Q 60 40 72 56 Q 63 69 44 65 Z" fill="#323440"/>
    <path d="M48 49 Q 59 48 68 56 M46 56 Q 57 56 66 62" stroke="#5c5f70" stroke-width="1.8" fill="none" stroke-linecap="round"/>
    <path d="M30 46 L24 53 L31 54 L26 60 L35 59 L32 64 L41 61 Z" fill="#23242c"/>
    <circle cx="34" cy="33" r="13.5" fill="#2e2f3a"/>
    <path d="M26 23 Q 36 18 46 25 Q 38 25 28 28 Z" fill="#707382"/>
    <path d="M22 30 Q 12 31 6 38 Q 14 40 23 39 Z" fill="#c9a227"/>
    <path d="M10 37 Q 16 35 23 36" stroke="#997818" stroke-width="1.5" fill="none" stroke-linecap="round"/>
    <path d="M27 28 L35 29" stroke="#5c5f70" stroke-width="2.2" stroke-linecap="round"/>
    <circle cx="31" cy="32" r="3" fill="#f2ead2"/>
    <circle cx="30.6" cy="32" r="1.4" fill="#101014"/>
    <path d="M41 70 L39 81 M39 81 L34 83 M39 81 L43 83 M53 71 L55 81 M55 81 L51 83 M55 81 L60 83" stroke="#1e1f26" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="75" cy="87" r="3.4" fill="#ffd94d"/>
    <circle cx="82" cy="89" r="2.4" fill="#9fd8e8"/>
    <circle cx="22" cy="88" r="2.6" fill="#d9a843"/>`),
  // The forest lord of Slavic lore, who leads travelers astray and guards the deep woods as his own hall.
  leshy: S(`
    <circle cx="50" cy="24" r="17" fill="#3f7536"/>
    <circle cx="30" cy="28" r="13" fill="#4c8a41"/>
    <circle cx="70" cy="28" r="13" fill="#4c8a41"/>
    <circle cx="50" cy="17" r="11" fill="#5da24f"/>
    <path d="M41 34 Q 30 20 18 14 M31 24 L25 11 M59 34 Q 70 20 82 14 M69 24 L75 11" fill="none" stroke="#59432f" stroke-width="4" stroke-linecap="round"/>
    <path d="M22 18 L15 20 M78 18 L85 20" stroke="#4f3b29" stroke-width="2" stroke-linecap="round"/>
    <path d="M81 26 L79 89" stroke="#5e4631" stroke-width="4.2" stroke-linecap="round"/>
    <path d="M81 30 Q 88 22 92 27 Q 87 34 81 32 Z" fill="#6fb75e"/>
    <path d="M33 44 Q 20 49 18 62" fill="none" stroke="#6b523b" stroke-width="6.5" stroke-linecap="round"/>
    <path d="M34 42 Q 19 46 15 68 L24 65 L27 72 L34 55 Z" fill="#4c8a41"/>
    <path d="M68 42 Q 80 48 82 58" fill="none" stroke="#6b523b" stroke-width="6.5" stroke-linecap="round"/>
    <path d="M33 38 Q 50 34 67 38 L71 78 Q 50 84 29 78 Z" fill="#6b523b"/>
    <path d="M34 40 Q 50 36 66 40 L63 54 Q 50 57 37 54 Z" fill="#755a41"/>
    <path d="M34 52 Q 50 55 66 52 L60 76 L54 69 L50 80 L45 70 L39 76 Z" fill="#5da24f"/>
    <path d="M42 56 L40 69 M50 57 L50 74 M58 56 L60 68" stroke="#457d3b" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M36 76 Q 25 84 18 89 M44 79 L40 90 M56 79 L60 90 M64 76 Q 74 84 82 89" fill="none" stroke="#59432f" stroke-width="4.8" stroke-linecap="round"/>
    <path d="M40 42 L47 44 M60 42 L53 44" stroke="#453323" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="43.5" cy="46" r="3" fill="#d9f088"/>
    <circle cx="56.5" cy="46" r="3" fill="#d9f088"/>
    <circle cx="43.5" cy="46" r="1.2" fill="#20301c"/>
    <circle cx="56.5" cy="46" r="1.2" fill="#20301c"/>
    <ellipse cx="22" cy="52" rx="5" ry="2.8" fill="#6fb75e" transform="rotate(-24 22 52)"/>
    <ellipse cx="73" cy="45" rx="5" ry="2.8" fill="#79c168" transform="rotate(20 73 45)"/>`),
  // The salamander of legend, born in fire and at home in the heart of the furnace, unburned by any flame.
  'great-salamander': S(`
    <path d="M34 48 L41 25 L49 41 L57 18 L65 39 L74 24 L80 44 L88 32 L87 54 L66 58 L38 54 Z" fill="#e8581e"/>
    <path d="M38 50 L43 33 L50 44 L57 27 L64 43 L73 32 L78 47 L84 39 L83 55 L40 55 Z" fill="#ff962e"/>
    <path d="M44 50 L56 35 L64 46 L72 38 L78 51 Z" fill="#ffd966"/>
    <path d="M64 68 Q 92 78 91 50 Q 90 36 77 41 Q 86 54 73 61 Z" fill="#33302d"/>
    <path d="M84 40 Q 93 30 88 21 Q 81 28 80 38 Z" fill="#ff7326"/>
    <ellipse cx="52" cy="64" rx="26" ry="16" fill="#3d3a36"/>
    <ellipse cx="48" cy="72" rx="19" ry="8" fill="#d97532"/>
    <ellipse cx="46" cy="74" rx="12" ry="4.5" fill="#ffab47" opacity="0.85"/>
    <path d="M36 75 L31 89 M46 77 L45 89 M61 77 L62 89 M70 74 L75 89" stroke="#2e2b29" stroke-width="5.4" stroke-linecap="round"/>
    <path d="M34 55 Q 28 38 23 36 L34 35 Q 41 44 43 56 Z" fill="#423f3b"/>
    <path d="M27 29 L36 18 L34 31 Z M21 30 L27 19 L28 32 Z" fill="#2e2b29"/>
    <path d="M26 28 L33 21 L32 30 Z" fill="#ff8a3d"/>
    <ellipse cx="23" cy="39" rx="13.5" ry="10.5" fill="#4a4641"/>
    <ellipse cx="13" cy="43" rx="6" ry="4.5" fill="#423f3b"/>
    <circle cx="20" cy="37" r="3" fill="#ffd966"/>
    <circle cx="19.5" cy="37" r="1.2" fill="#241610"/>
    <path d="M10 46 Q 17 49 26 45" fill="none" stroke="#262320" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="48" cy="59" r="3.2" fill="#ff8a3d"/><circle cx="58" cy="58" r="2.8" fill="#ffba42"/><circle cx="67" cy="62" r="2.4" fill="#ff7326"/>
    <path d="M15 89 Q 20 79 25 89 Q 31 81 36 89 M68 89 Q 73 79 79 89 Q 84 82 88 89" fill="#ff8a3d" opacity="0.85"/>
    <path d="M18 89 Q 21 83 24 89 M71 89 Q 74 83 78 89" fill="#ffd966" opacity="0.9"/>`),
  // The drowning horse of Scottish lore. Whoever mounts it cannot let go, and the water is never far.
  kelpie: S(`
    <path d="M68 54 Q 90 46 93 68 Q 90 82 76 80 Q 84 69 78 61 Z" fill="#275373"/>
    <path d="M72 58 Q 89 54 88 73 Q 84 79 78 76 M76 62 Q 92 64 90 79" fill="none" stroke="#3d7d6e" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M35 19 Q 55 16 61 34 Q 53 40 50 47 Q 63 45 66 57 Q 51 60 43 52 Z" fill="#32695e"/>
    <path d="M38 23 Q 52 22 56 35 M46 43 Q 58 45 61 55 M56 34 Q 63 39 61 48" fill="none" stroke="#7fc4de" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="53" cy="60" rx="23" ry="14" fill="#346c94" transform="rotate(-8 53 60)"/>
    <path d="M33 56 L26 22 Q 39 20 46 36 L47 55 Z" fill="#3f7fae"/>
    <path d="M35 66 Q 23 70 19 82 M43 68 L40 86 M61 68 L62 86 M70 65 L75 86" stroke="#29597a" stroke-width="4.8" stroke-linecap="round"/>
    <ellipse cx="19" cy="83" rx="3.4" ry="2.4" fill="#193345"/>
    <ellipse cx="40" cy="86" rx="3.4" ry="2.4" fill="#193345"/>
    <ellipse cx="62" cy="86" rx="3.4" ry="2.4" fill="#193345"/>
    <ellipse cx="75" cy="86" rx="3.4" ry="2.4" fill="#193345"/>
    <ellipse cx="25" cy="24" rx="12" ry="8.5" fill="#4f8fba" transform="rotate(-22 25 24)"/>
    <path d="M27 16 Q 29 7 35 9 Q 35 15 31 19 Z" fill="#29597a"/>
    <path d="M21 17 Q 18 9 23 7 Q 27 12 25 16 Z" fill="#346c94"/>
    <path d="M12 29 L21 24 L25 32 L14 35 Z" fill="#3f7fae"/>
    <path d="M13 33 L21 31" stroke="#e6f5fa" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="24" cy="22" r="3.2" fill="#e6f5fa"/>
    <circle cx="23" cy="22" r="1.6" fill="#10212b"/>
    <path d="M20 19 L28 21" stroke="#275373" stroke-width="2" stroke-linecap="round"/>
    <path d="M44 58 Q 48 67 45 73 M58 56 Q 62 65 60 72" fill="none" stroke="#3d7d6e" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M12 85 Q 25 79 38 85 Q 50 79 63 85 Q 76 79 88 85 L86 90 L14 90 Z" fill="#3b78a6" opacity="0.9"/>
    <path d="M14 85 Q 26 81 38 85 Q 50 81 63 85 Q 75 81 86 85" fill="none" stroke="#9fd8e8" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="15" cy="77" r="2" fill="#9fd8e8" opacity="0.8"/><circle cx="25" cy="74" r="1.5" fill="#9fd8e8" opacity="0.75"/>`),
  // The omen himself: red eyes in the dark before disaster, gone before anyone can ask what he saw.
  mothman: S(`
    <path d="M44 42 L10 18 Q 5 38 14 54 L8 68 Q 24 76 42 64 Z" fill="#2d2730"/>
    <path d="M56 42 L90 18 Q 95 38 86 54 L92 68 Q 76 76 58 64 Z" fill="#2d2730"/>
    <path d="M42 44 L16 25 Q 13 38 20 50 L39 58 Z" fill="#3f3745"/>
    <path d="M58 44 L84 25 Q 87 38 80 50 L61 58 Z" fill="#3f3745"/>
    <circle cx="24" cy="39" r="5.5" fill="#dfd9c7" opacity="0.85"/>
    <circle cx="76" cy="39" r="5.5" fill="#dfd9c7" opacity="0.85"/>
    <circle cx="24" cy="39" r="2.5" fill="#241c1f"/>
    <circle cx="76" cy="39" r="2.5" fill="#241c1f"/>
    <path d="M16 62 Q 25 65 36 58 M84 62 Q 75 65 64 58" fill="none" stroke="#c7bfa8" stroke-width="2" stroke-linecap="round" opacity="0.75"/>
    <path d="M43 24 Q 36 11 27 12 M57 24 Q 64 11 73 12" fill="none" stroke="#4a404f" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M35 16 L31 19 M31 13 L28 16 M65 16 L69 19 M69 13 L72 16" stroke="#4a404f" stroke-width="1.6" stroke-linecap="round"/>
    <ellipse cx="50" cy="60" rx="13" ry="23" fill="#241c1f"/>
    <path d="M36 42 Q 50 36 64 42 L61 51 Q 50 56 39 51 Z" fill="#ece7d8"/>
    <path d="M40 48 L44 54 L50 50 L56 54 L60 48" fill="#dfd9c7"/>
    <ellipse cx="50" cy="33" rx="11.5" ry="10.5" fill="#241c1f"/>
    <circle cx="44" cy="33" r="4.4" fill="#d9443d" opacity="0.45"/>
    <circle cx="56" cy="33" r="4.4" fill="#d9443d" opacity="0.45"/>
    <circle cx="44" cy="33" r="2.7" fill="#e64e45"/>
    <circle cx="56" cy="33" r="2.7" fill="#e64e45"/>
    <circle cx="44" cy="33" r="1" fill="#ffe6d9"/>
    <circle cx="56" cy="33" r="1" fill="#ffe6d9"/>
    <path d="M44 80 L42 89 M56 80 L58 89" stroke="#241c1f" stroke-width="3.4" stroke-linecap="round"/>`),
  // The nine-tailed fox of Japanese lore: illusionist, trickster, and very, very old.
  'nine-tailed-kitsune': S(`
    <path d="M46 61 Q 22 44 13 24 Q 21 20 30 30 Q 39 43 46 61 Z" fill="#c4622d"/>
    <path d="M13 24 Q 21 20 25 26 Q 18 30 13 24 Z" fill="#f2e6d0"/>
    <path d="M48 59 Q 33 34 28 13 Q 36 12 42 25 Q 46 41 48 59 Z" fill="#d6733b"/>
    <path d="M28 13 Q 36 12 38 19 Q 31 21 28 13 Z" fill="#f2e6d0"/>
    <path d="M51 58 Q 44 28 45 9 Q 53 10 55 25 Q 55 41 51 58 Z" fill="#e08046"/>
    <path d="M45 9 Q 53 10 54 17 Q 47 18 45 9 Z" fill="#f2e6d0"/>
    <path d="M54 58 Q 59 29 63 11 Q 71 14 67 29 Q 62 44 54 58 Z" fill="#c4622d"/>
    <path d="M63 11 Q 71 14 69 21 Q 63 20 63 11 Z" fill="#f2e6d0"/>
    <path d="M56 60 Q 71 35 79 20 Q 85 26 77 38 Q 68 50 56 60 Z" fill="#d6733b"/>
    <path d="M79 20 Q 85 26 81 32 Q 75 29 79 20 Z" fill="#f2e6d0"/>
    <path d="M58 62 Q 80 44 90 33 Q 93 41 82 50 Q 71 58 58 62 Z" fill="#e08046"/>
    <path d="M90 33 Q 93 41 86 45 Q 83 39 90 33 Z" fill="#f2e6d0"/>
    <path d="M59 65 Q 84 56 94 49 Q 94 57 83 63 Q 71 66 59 65 Z" fill="#c4622d"/>
    <path d="M94 49 Q 94 57 87 59 Q 86 53 94 49 Z" fill="#f2e6d0"/>
    <path d="M58 69 Q 83 67 93 64 Q 91 72 80 73 Q 68 73 58 69 Z" fill="#d6733b"/>
    <path d="M93 64 Q 91 72 84 72 Q 84 66 93 64 Z" fill="#f2e6d0"/>
    <path d="M56 72 Q 79 77 88 79 Q 83 85 73 82 Q 64 78 56 72 Z" fill="#e08046"/>
    <path d="M88 79 Q 83 85 77 82 Q 79 77 88 79 Z" fill="#f2e6d0"/>
    <ellipse cx="46" cy="70" rx="18" ry="13" fill="#d6733b"/>
    <ellipse cx="35" cy="69" rx="9" ry="10.5" fill="#f2e6d0"/>
    <path d="M35 78 L33 89 M42 79 L42 89 M54 79 L55 89 M60 78 L62 89" stroke="#4a3328" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M28 45 L22 26 L37 42 Z" fill="#c4622d"/>
    <path d="M38 45 L46 26 L48 45 Z" fill="#d6733b"/>
    <path d="M29 43 L25 31 L35 41 Z" fill="#f2e6d0"/>
    <path d="M40 43 L45 31 L46 42 Z" fill="#f2e6d0"/>
    <ellipse cx="35" cy="49" rx="11.5" ry="10" fill="#e08046"/>
    <path d="M17 52 L27 48 L37 56 Q 27 59 19 55 Z" fill="#f2e6d0"/>
    <ellipse cx="18" cy="52" rx="2.2" ry="1.6" fill="#241c18"/>
    <path d="M27 46 L34 48" stroke="#4a3328" stroke-width="2" stroke-linecap="round"/>
    <circle cx="30.5" cy="49" r="2.4" fill="#d9a8f0"/>
    <circle cx="30.5" cy="49" r="1.1" fill="#24182e"/>
    <circle cx="13" cy="40" r="2.6" fill="#b996e0" opacity="0.85"/>
    <circle cx="75" cy="13" r="2.6" fill="#f5dc78" opacity="0.9"/>
    <circle cx="56" cy="7" r="2.2" fill="#b996e0" opacity="0.8"/>`),
  // The three-headed hound who guards the gate of the dead, and lets nothing past in either direction.
  cerberus: S(`
    <path d="M72 60 Q 89 51 89 35" fill="none" stroke="#302b2a" stroke-width="5.6" stroke-linecap="round"/>
    <path d="M89 35 Q 95 27 87 22 Q 82 29 86 36 Z" fill="#ff7326"/>
    <path d="M88 33 Q 92 28 87 25 Q 85 29 87 33 Z" fill="#ffd966"/>
    <ellipse cx="55" cy="65" rx="24" ry="16" fill="#3a3533"/>
    <ellipse cx="43" cy="70" rx="11" ry="9" fill="#c96f35" opacity="0.9"/>
    <path d="M39 76 L37 89 M49 77 L49 89 M62 77 L63 89 M71 76 L74 89" stroke="#302b2a" stroke-width="5.2" stroke-linecap="round"/>
    <circle cx="37" cy="89" r="3.6" fill="#e87836"/><circle cx="49" cy="89" r="3.6" fill="#e87836"/>
    <circle cx="63" cy="89" r="3.6" fill="#e87836"/><circle cx="74" cy="89" r="3.6" fill="#e87836"/>
    <path d="M51 54 L59 32 L68 37 L63 56 Z" fill="#332e2c"/>
    <path d="M59 29 L59 19 L65 27 Z M66 30 L72 20 L72 31 Z" fill="#2b2625"/>
    <circle cx="64" cy="35" r="9.5" fill="#45403e"/>
    <ellipse cx="73" cy="38" rx="5" ry="3.6" fill="#3d3836"/>
    <circle cx="67" cy="33" r="2.2" fill="#ffd966"/><circle cx="67" cy="33" r="1" fill="#241610"/>
    <path d="M40 53 L34 26 L46 29 L49 53 Z" fill="#3a3533"/>
    <path d="M34 24 L31 13 L39 21 Z M41 23 L45 12 L47 23 Z" fill="#302b2a"/>
    <circle cx="39" cy="28" r="10.5" fill="#4a4442"/>
    <ellipse cx="28" cy="31" rx="5.5" ry="3.8" fill="#423d3b"/>
    <path d="M24 33 L32 33 L30 36 L25 36 Z" fill="#241c1a"/>
    <path d="M26 33 L27.5 35.5 L29 33" fill="#efe9db"/>
    <circle cx="36" cy="26" r="2.4" fill="#ffb347"/><circle cx="36" cy="26" r="1.1" fill="#241610"/>
    <path d="M34 58 L22 50 L28 65 L40 67 Z" fill="#423d3b"/>
    <path d="M21 45 L18 35 L26 42 Z M28 45 L32 36 L33 46 Z" fill="#36312f"/>
    <circle cx="24" cy="51" r="10.5" fill="#524c49"/>
    <ellipse cx="14" cy="54" rx="5.8" ry="4.2" fill="#474240"/>
    <path d="M10 56 L20 56 L17 61 L11 60 Z" fill="#241c1a"/>
    <path d="M12 56 L13.8 59.5 L15.5 56 L17 59.5 L18.5 56" fill="#efe9db"/>
    <circle cx="21" cy="49" r="2.4" fill="#ff6a33"/><circle cx="21" cy="49" r="1.1" fill="#241610"/>
    <path d="M34 56 Q 48 61 63 54" fill="none" stroke="#24201f" stroke-width="3.6" stroke-linecap="round"/>
    <circle cx="42" cy="58" r="1.6" fill="#8c8682"/><circle cx="50" cy="59" r="1.6" fill="#8c8682"/><circle cx="58" cy="56" r="1.6" fill="#8c8682"/>`),
  // The golem of the old stories: stone, tireless, and obedient to the word written for it — exactly that word, no other.
  'stone-golem': S(`
    <path d="M29 47 Q 15 57 19 79" fill="none" stroke="#7d7061" stroke-width="11" stroke-linecap="round"/>
    <path d="M71 47 Q 85 57 81 79" fill="none" stroke="#7d7061" stroke-width="11" stroke-linecap="round"/>
    <circle cx="19" cy="80" r="6" fill="#6e6255"/>
    <circle cx="81" cy="80" r="6" fill="#6e6255"/>
    <circle cx="29" cy="47" r="8" fill="#87796a"/>
    <circle cx="71" cy="47" r="8" fill="#87796a"/>
    <path d="M28 43 Q 50 38 72 43 L68 78 Q 50 83 32 78 Z" fill="#918373"/>
    <path d="M33 48 Q 50 44 67 48 L64 72 Q 50 75 36 72 Z" fill="#a39584"/>
    <path d="M34 59 L44 62 L40 68 M63 54 L56 59" fill="none" stroke="#665a4d" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M40 77 L38 89 M60 77 L62 89" stroke="#75685a" stroke-width="9.5" stroke-linecap="round"/>
    <ellipse cx="37" cy="90" rx="8.5" ry="3.4" fill="#665a4d"/>
    <ellipse cx="63" cy="90" rx="8.5" ry="3.4" fill="#665a4d"/>
    <path d="M35 38 Q 34 15 50 15 Q 66 15 65 38 Q 50 42 35 38 Z" fill="#9c8e7d"/>
    <rect x="43" y="19" width="14" height="6.5" rx="1.8" fill="#665a4d"/>
    <line x1="46" y1="22.3" x2="54" y2="22.3" stroke="#e8c47a" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="50" cy="22.3" r="1.4" fill="#f7dea3"/>
    <circle cx="43.5" cy="30" r="2.7" fill="#2b241d"/>
    <circle cx="56.5" cy="30" r="2.7" fill="#2b241d"/>
    <circle cx="43.5" cy="30" r="1.1" fill="#e8c47a"/>
    <circle cx="56.5" cy="30" r="1.1" fill="#e8c47a"/>
    <path d="M44 36 L56 36" stroke="#594e43" stroke-width="2" stroke-linecap="round"/>`),
  // The wild man of the North American woods, seen a thousand times and caught, before you, never.
  sasquatch: S(`
    <path d="M8 86 L15 62 L22 86 Z M80 86 L87 62 L94 86 Z" fill="#3f7536" opacity="0.8"/>
    <path d="M10 75 L15 57 L20 75 Z M82 75 L87 57 L92 75 Z" fill="#4c8a41" opacity="0.85"/>
    <path d="M58 46 Q 74 54 78 72" fill="none" stroke="#5e412c" stroke-width="10.5" stroke-linecap="round"/>
    <path d="M43 68 L34 86 M57 68 L67 86" stroke="#573c28" stroke-width="10" stroke-linecap="round"/>
    <ellipse cx="30" cy="88" rx="10" ry="4" fill="#47301f"/>
    <ellipse cx="69" cy="88" rx="10" ry="4" fill="#47301f"/>
    <ellipse cx="50" cy="54" rx="22" ry="24" fill="#735239" transform="rotate(-6 50 54)"/>
    <path d="M29 48 L24 53 L30 57 M71 46 L77 51 L70 56 M31 62 L26 67 L33 69" fill="#735239"/>
    <ellipse cx="47" cy="55" rx="12" ry="13" fill="#9c7c5b" transform="rotate(-6 47 55)"/>
    <path d="M36 44 Q 25 56 29 73" fill="none" stroke="#694a33" stroke-width="10.5" stroke-linecap="round"/>
    <circle cx="29" cy="74" r="5" fill="#523925"/>
    <circle cx="78" cy="73" r="5" fill="#523925"/>
    <path d="M36 28 Q 39 13 50 13 Q 61 13 64 28 Q 66 40 50 41 Q 34 40 36 28 Z" fill="#6b4c34"/>
    <ellipse cx="47" cy="29" rx="10.5" ry="8.5" fill="#b0906c"/>
    <path d="M37 24 Q 47 21 57 24 L56 27 Q 47 25 38 27 Z" fill="#5e412c"/>
    <circle cx="43" cy="28" r="2.2" fill="#241c16"/>
    <circle cx="51" cy="28" r="2.2" fill="#241c16"/>
    <path d="M43 34 Q 47 33 51 34" fill="none" stroke="#5c402a" stroke-width="1.8" stroke-linecap="round"/>`),
  // The screaming root of folklore. Pull it from the earth bare-handed and its cry is the last thing you hear.
  mandrake: S(`
    <path d="M50 38 Q 26 14 12 24 Q 24 44 50 42 Z" fill="#417a3a"/>
    <path d="M50 38 Q 74 14 88 24 Q 76 44 50 42 Z" fill="#4f8f47"/>
    <path d="M50 40 Q 38 14 42 8 Q 52 16 50 40 Z" fill="#5ca152"/>
    <path d="M50 40 Q 62 14 58 8 Q 48 16 50 40 Z" fill="#6db560"/>
    <path d="M26 26 L46 39 M74 26 L54 39 M46 18 L50 38" stroke="#855a91" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="38" cy="34" r="3" fill="#7d4b8c"/><circle cx="62" cy="34" r="3" fill="#7d4b8c"/><circle cx="50" cy="31" r="2.6" fill="#9a64ab"/>
    <path d="M22 48 Q 16 55 21 63 M16 45 Q 10 55 15 66 M78 48 Q 84 55 79 63 M84 45 Q 90 55 85 66" fill="none" stroke="#a97db8" stroke-width="2" stroke-linecap="round" opacity="0.8"/>
    <path d="M35 61 Q 20 55 19 44 M65 61 Q 80 55 81 44" fill="none" stroke="#a68a5e" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M19 44 L15 39 M19 44 L23 39 M81 44 L85 39 M81 44 L77 39" stroke="#967a50" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M40 76 L35 89 M45 78 L42 90 M55 78 L58 90 M60 76 L65 89" stroke="#a68a5e" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M34 52 Q 33 38 50 38 Q 67 38 66 52 Q 68 76 50 82 Q 32 76 34 52 Z" fill="#bfa377"/>
    <path d="M38 68 Q 50 73 62 68 M40 75 Q 50 78 60 75" fill="none" stroke="#967a50" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M39 48 L47 52 M61 48 L53 52" stroke="#594330" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="43" cy="53" r="2.8" fill="#26201a"/>
    <circle cx="57" cy="53" r="2.8" fill="#26201a"/>
    <circle cx="43" cy="53" r="1" fill="#d9c0e0"/>
    <circle cx="57" cy="53" r="1" fill="#d9c0e0"/>
    <ellipse cx="50" cy="64" rx="6.5" ry="8.5" fill="#3b281c"/>
    <ellipse cx="50" cy="66" rx="4" ry="4.5" fill="#6b3e52"/>
    <ellipse cx="50" cy="89" rx="20" ry="4" fill="#6b513b"/>
    <circle cx="31" cy="86" r="2.6" fill="#57402e"/><circle cx="70" cy="87" r="2.2" fill="#57402e"/>`),
  // In the stories, a rooster's egg hatched by a serpent makes a Cockatrice: a serpent-bodied rooster whose crow kills, whose breath withers the crops, and whose gaze turns the living to stone.
  cockatrice: S(`
    <path d="M56 66 Q 90 79 93 52 Q 94 35 81 37 Q 89 51 74 59 Q 65 62 56 66 Z" fill="#2e5e3a"/>
    <path d="M60 66 Q 89 74 90 52 Q 90 40 82 40" fill="none" stroke="#4c9159" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M81 37 L74 28 L85 33 Z" fill="#d84f3d"/>
    <path d="M44 53 L56 17 L75 24 L67 40 L73 49 L53 56 Z" fill="#35613b"/>
    <path d="M48 51 L57 23 L70 28 L63 40 L67 47 L53 53 Z" fill="#4c8a56"/>
    <ellipse cx="46" cy="64" rx="20" ry="15" fill="#e8e2d4"/>
    <path d="M51 54 Q 64 56 65 69 Q 56 74 48 71 Z" fill="#3f7d4e"/>
    <path d="M39 76 L36 89 M36 89 L30 90 M36 89 L41 90 M50 77 L52 89 M52 89 L47 90 M52 89 L57 90" stroke="#d9922e" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M33 55 L27 38 L41 41 L45 57 Z" fill="#efe9db"/>
    <path d="M22 30 Q 24 18 30 23 Q 32 15 38 20 Q 44 16 44 25 Q 48 28 42 34 L24 35 Z" fill="#d84f3d"/>
    <circle cx="31" cy="40" r="12" fill="#efe9db"/>
    <path d="M20 38 L7 41 L18 45 Z" fill="#e8a13a"/>
    <path d="M19 43 L9 47 L21 48 Z" fill="#cf8927"/>
    <path d="M25 48 Q 29 54 24 58 Q 21 54 24 48 Z" fill="#d84f3d"/>
    <path d="M24 35 L33 37" stroke="#8a7e6e" stroke-width="2" stroke-linecap="round"/>
    <circle cx="28" cy="39" r="3" fill="#ffd94d"/>
    <ellipse cx="28" cy="39" rx="1" ry="2.2" fill="#1e1c1a"/>
    <path d="M11 45 Q 5 48 8 54 M6 44 Q 2 47 4 51" fill="none" stroke="#9ec458" stroke-width="2" stroke-linecap="round" opacity="0.85"/>`),
  // The armor of a king's guard-captain, still defending a throne room that is now a ruin and sheep pasture. It cannot be told the king is dead. It will hold the door against an army, politely, forever.
  'the-kingsguard': S(`
    <path d="M32 42 L20 84 L32 80 L40 86 L62 86 L72 80 L80 84 L68 42 Z" fill="#7d353a"/>
    <path d="M50 11 Q 67 6 76 17 Q 67 24 57 19 Z" fill="#9e4c4c"/>
    <path d="M81 12 L81 89" stroke="#6b513b" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M81 11 L90 21 L81 32 L76 23 Z" fill="#9ca4b0"/>
    <path d="M81 11 L90 21 L81 26 Z" fill="#bec6d1"/>
    <path d="M68 44 Q 78 48 80 56" fill="none" stroke="#646973" stroke-width="7.2" stroke-linecap="round"/>
    <path d="M33 41 Q 50 35 67 41 L64 68 Q 50 73 36 68 Z" fill="#696f7a"/>
    <path d="M39 45 Q 50 42 61 45 L59 64 Q 50 67 41 64 Z" fill="#828996"/>
    <path d="M50 48 L55 54 L50 60 L45 54 Z" fill="#c99c49"/>
    <line x1="39" y1="63" x2="61" y2="63" stroke="#c99c49" stroke-width="2" stroke-linecap="round"/>
    <circle cx="33" cy="44" r="8.5" fill="#5a606b"/>
    <circle cx="67" cy="44" r="8.5" fill="#5a606b"/>
    <path d="M27 40 Q 33 36 39 40 M61 40 Q 67 36 73 40" fill="none" stroke="#c99c49" stroke-width="2" stroke-linecap="round"/>
    <path d="M16 48 L36 48 L35 72 Q 26 82 17 72 Z" fill="#5a606b"/>
    <path d="M19 51 L33 51 L32 70 Q 26 77 20 70 Z" fill="#737882"/>
    <path d="M26 55 L30 62 L26 69 L22 62 Z" fill="#c99c49"/>
    <path d="M42 69 L40 88 M58 69 L60 88" stroke="#5a606b" stroke-width="8" stroke-linecap="round"/>
    <ellipse cx="39" cy="89" rx="7" ry="3.5" fill="#484d57"/>
    <ellipse cx="61" cy="89" rx="7" ry="3.5" fill="#484d57"/>
    <path d="M37 35 Q 37 14 50 14 Q 63 14 63 35 Q 50 39 37 35 Z" fill="#7d838e"/>
    <path d="M38 19 L41 12 L46 17 L50 10 L54 17 L59 12 L62 19 Z" fill="#c99c49"/>
    <rect x="40" y="24" width="20" height="5.5" rx="2" fill="#23252e"/>
    <circle cx="45.5" cy="26.8" r="2" fill="#a8dcf5"/>
    <circle cx="54.5" cy="26.8" r="2" fill="#a8dcf5"/>
    <path d="M31 89 L34 83 L37 89 M63 89 L66 84 L69 89" fill="#5c874a"/>`),
  // The big one, the one the others stand up straight for, who has taken charge of the whole warren and runs it like a small, filthy kingdom.
  hobgoblin: S(`
    <path d="M33 32 L8 22 L28 43 Z" fill="#6b6e3c"/>
    <path d="M67 32 L92 22 L72 43 Z" fill="#6b6e3c"/>
    <path d="M31 34 L15 27 L29 40 Z" fill="#8f9459"/>
    <path d="M69 34 L85 27 L71 40 Z" fill="#8f9459"/>
    <path d="M77 62 L88 26" stroke="#755238" stroke-width="4.4" stroke-linecap="round"/>
    <ellipse cx="89" cy="24" rx="7" ry="10" fill="#5d616b" transform="rotate(16 89 24)"/>
    <path d="M82 22 L78 20 M95 20 L98 18 M94 29 L98 30" stroke="#454852" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M29 52 Q 16 62 21 77" fill="none" stroke="#6b6e3c" stroke-width="8.5" stroke-linecap="round"/>
    <path d="M71 52 Q 82 58 79 65" fill="none" stroke="#6b6e3c" stroke-width="8.5" stroke-linecap="round"/>
    <ellipse cx="50" cy="65" rx="23" ry="22" fill="#686b3a"/>
    <path d="M28 70 L72 70 L68 83 L32 83 Z" fill="#594433"/>
    <path d="M31 53 L69 75" stroke="#4a3728" stroke-width="5" stroke-linecap="round"/>
    <rect x="45" y="68" width="10" height="7" rx="1.5" fill="#9c8848"/>
    <circle cx="30" cy="52" r="7.5" fill="#5d616b"/>
    <circle cx="50" cy="36" r="17.5" fill="#7a7d46"/>
    <path d="M37 22 L40 12 L46 18 L51 10 L56 18 L61 13 L63 22 Z" fill="#9c8848"/>
    <path d="M38 31 L47 35 M62 31 L53 35" stroke="#3f4222" stroke-width="2.8" stroke-linecap="round"/>
    <circle cx="43" cy="36" r="3.2" fill="#e8d25a"/>
    <circle cx="57" cy="36" r="3.2" fill="#e8d25a"/>
    <circle cx="43" cy="36" r="1.5" fill="#1e1c1a"/>
    <circle cx="57" cy="36" r="1.5" fill="#1e1c1a"/>
    <path d="M40 44 Q 50 49 60 44 Q 50 53 40 44 Z" fill="#32341b"/>
    <path d="M42 46 L44 41 L46 46 M54 46 L56 41 L58 46" fill="#efe9db"/>
    <ellipse cx="40" cy="89" rx="9" ry="3.8" fill="#525430"/>
    <ellipse cx="60" cy="89" rx="9" ry="3.8" fill="#525430"/>`),
  // The old folk name for a bat, grown great: a leather-winged night hunter the size of a hawk, who has heard everything ever said in the dark.
  leatherwing: S(`
    <path d="M40 46 L12 18 L5 46 L16 54 L9 68 L26 64 L32 76 L43 62 Z" fill="#4b435c"/>
    <path d="M60 46 L88 18 L95 46 L84 54 L91 68 L74 64 L68 76 L57 62 Z" fill="#4b435c"/>
    <path d="M38 48 L12 18 M38 51 L16 54 M40 56 L26 64 M62 48 L88 18 M62 51 L84 54 M60 56 L74 64" stroke="#362f45" stroke-width="2" stroke-linecap="round"/>
    <path d="M12 18 L15 13 M88 18 L85 13" stroke="#7a7091" stroke-width="2.2" stroke-linecap="round"/>
    <ellipse cx="50" cy="60" rx="15" ry="18" fill="#6b6182"/>
    <ellipse cx="50" cy="62" rx="9" ry="11" fill="#7f7596"/>
    <path d="M41 34 L32 10 L47 28 Z" fill="#7a7091"/>
    <path d="M59 34 L68 10 L53 28 Z" fill="#7a7091"/>
    <path d="M41 31 L35 16 L46 28 Z" fill="#c48a9e"/>
    <path d="M59 31 L65 16 L54 28 Z" fill="#c48a9e"/>
    <circle cx="50" cy="39" r="12" fill="#7a7091"/>
    <path d="M41 35 L48 38 M59 35 L52 38" stroke="#383145" stroke-width="2" stroke-linecap="round"/>
    <circle cx="45" cy="39" r="2.6" fill="#f0e2a8"/>
    <circle cx="55" cy="39" r="2.6" fill="#f0e2a8"/>
    <circle cx="45" cy="39" r="1.3" fill="#14121c"/>
    <circle cx="55" cy="39" r="1.3" fill="#14121c"/>
    <path d="M47 44 L50 40 L53 44 Q 50 46 47 44 Z" fill="#c48a9e"/>
    <path d="M45 47 L46.5 51 L48 47 M52 47 L53.5 51 L55 47" fill="#f0eadc"/>
    <path d="M43 76 L41 85 L38 87 M41 85 L44 87 M57 76 L59 85 L56 87 M59 85 L62 87" stroke="#4b435c" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`),
  // Out of Roman lore: the screech-owl of ill omen who comes to windows at night, and what she feeds on the stories only say in daylight.
  strix: S(`
    <path d="M36 46 L10 22 Q 8 44 18 62 L36 68 Z" fill="#7a7578"/>
    <path d="M64 46 L90 22 Q 92 44 82 62 L64 68 Z" fill="#7a7578"/>
    <path d="M34 50 L16 32 Q 16 46 24 59 L36 63 Z" fill="#9c9794"/>
    <path d="M66 50 L84 32 Q 84 46 76 59 L64 63 Z" fill="#9c9794"/>
    <path d="M35 72 Q 42 86 50 88 Q 58 86 65 72 Z" fill="#b8c4cc" opacity="0.55"/>
    <ellipse cx="50" cy="58" rx="18" ry="22" fill="#9c9794"/>
    <ellipse cx="50" cy="64" rx="11" ry="14" fill="#d4cfc7"/>
    <path d="M43 60 q2 3 4 0 M51 62 q2 3 4 0 M45 68 q2 3 4 0 M52 70 q2 3 4 0" fill="none" stroke="#857f7a" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M36 27 L25 11 L43 22 Z" fill="#7a7578"/>
    <path d="M64 27 L75 11 L57 22 Z" fill="#7a7578"/>
    <ellipse cx="50" cy="36" rx="17" ry="15" fill="#b8b2ac"/>
    <path d="M35 34 Q 36 24 46 28 L50 32 L54 28 Q 64 24 65 34 Q 65 46 50 48 Q 35 46 35 34 Z" fill="#ddd9d2"/>
    <circle cx="43" cy="35" r="6" fill="#f5e6a3"/>
    <circle cx="57" cy="35" r="6" fill="#f5e6a3"/>
    <circle cx="43" cy="35" r="3.4" fill="#1e1b24"/>
    <circle cx="57" cy="35" r="3.4" fill="#1e1b24"/>
    <circle cx="44.2" cy="33.8" r="1.1" fill="#ffffff"/>
    <circle cx="58.2" cy="33.8" r="1.1" fill="#ffffff"/>
    <path d="M37 29 L48 33 M63 29 L52 33" stroke="#6e6a6e" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M47 40 L53 40 L50 47 Z" fill="#c78d36"/>
    <path d="M42 78 L39 87 M45 78 L45 87 M55 78 L55 87 M58 78 L61 87" stroke="#c78d36" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M24 82 Q 36 86 48 84 M56 85 Q 68 87 77 81" fill="none" stroke="#c8dce3" stroke-width="2.2" stroke-linecap="round" opacity="0.75"/>
    <path d="M16 17 Q 14 11 19 8 Q 22 12 19 18 Z" fill="#b8e3db" opacity="0.7"/>
    <path d="M84 18 Q 82 12 87 9 Q 90 13 87 19 Z" fill="#b8e3db" opacity="0.7"/>`),
  // Fat on bad years, whose fleas carry the sickness from town to town.
  'plague-rat': S(`
    <path d="M72 74 Q 95 72 93 52 Q 92 40 80 44 Q 87 53 77 58" fill="none" stroke="#b88280" stroke-width="5" stroke-linecap="round"/>
    <path d="M35 47 L42 39 L47 46 L55 39 L60 48 L68 44 L70 54 Z" fill="#595650"/>
    <ellipse cx="51" cy="67" rx="28" ry="19" fill="#6b6963"/>
    <ellipse cx="57" cy="62" rx="7" ry="4.5" fill="#7d8c54" opacity="0.75"/>
    <ellipse cx="44" cy="69" rx="5.5" ry="3.8" fill="#8ea65b" opacity="0.7"/>
    <circle cx="64" cy="70" r="3" fill="#7d8c54" opacity="0.75"/>
    <circle cx="26" cy="59" r="12.5" fill="#7a7770"/>
    <path d="M18 48 Q 16 40 24 43 L22 46 L25 49 Z" fill="#7a7770"/>
    <path d="M29 47 Q 31 39 37 43 L34 46 L36 49 Z" fill="#6b6963"/>
    <circle cx="22" cy="46" r="2.2" fill="#b88280"/>
    <circle cx="32" cy="46" r="2.2" fill="#b88280"/>
    <path d="M17 55 L26 57" stroke="#45433e" stroke-width="2" stroke-linecap="round"/>
    <circle cx="22" cy="58" r="2.7" fill="#d9e072"/>
    <circle cx="21.5" cy="58" r="1.3" fill="#1e1c1a"/>
    <ellipse cx="14" cy="64" rx="4" ry="2.8" fill="#b88280"/>
    <path d="M16 67 L17 72 L19.5 67 M20 67 L21 71 L22.5 67" fill="#ebe4c8"/>
    <path d="M12 66 L2 62 M12 69 L3 71 M14 71 L5 77" stroke="#bfb8aa" stroke-width="1.3" stroke-linecap="round"/>
    <path d="M36 82 L33 90 M46 84 L46 90 M60 84 L61 90 M69 81 L72 90" stroke="#595650" stroke-width="4.4" stroke-linecap="round"/>
    <circle cx="48" cy="34" r="1.6" fill="#3b3532"/><circle cx="62" cy="36" r="1.5" fill="#3b3532"/><circle cx="36" cy="38" r="1.4" fill="#3b3532"/>
    <circle cx="54" cy="31" r="2.8" fill="#95a662" opacity="0.55"/><circle cx="69" cy="38" r="2.4" fill="#95a662" opacity="0.5"/>`),
  // A knot of rats whose tails grew together into one crowned, many-bodied thing that thinks with twenty brains and is an omen of the worst year of your life. A real folklore phenomenon — museums keep them.
  'the-rat-king': S(`
    <path d="M46 42 Q 20 26 14 40 Q 10 50 24 52 M54 42 Q 80 26 86 40 Q 90 50 76 52" fill="none" stroke="#c9918c" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M44 50 Q 18 68 18 79 Q 21 86 32 82 M56 50 Q 82 68 82 79 Q 79 86 68 82" fill="none" stroke="#b88280" stroke-width="4" stroke-linecap="round"/>
    <circle cx="50" cy="56" r="19" fill="#9e6d6c"/>
    <path d="M34 46 Q 50 32 66 46 Q 74 62 50 72 Q 26 62 34 46 Z" fill="none" stroke="#c9918c" stroke-width="4.6" stroke-linecap="round"/>
    <path d="M38 64 Q 50 42 64 62 M36 52 Q 52 66 64 48" fill="none" stroke="#b88280" stroke-width="4" stroke-linecap="round"/>
    <ellipse cx="50" cy="60" rx="23" ry="18" fill="#595650"/>
    <ellipse cx="26" cy="57" rx="14.5" ry="11.5" fill="#6b6963"/>
    <ellipse cx="74" cy="57" rx="14.5" ry="11.5" fill="#6b6963"/>
    <circle cx="19" cy="46" r="4" fill="#6b6963"/><circle cx="19" cy="46" r="2" fill="#b88280"/>
    <circle cx="81" cy="46" r="4" fill="#6b6963"/><circle cx="81" cy="46" r="2" fill="#b88280"/>
    <ellipse cx="12" cy="59" rx="3.4" ry="2.4" fill="#b88280"/>
    <ellipse cx="88" cy="59" rx="3.4" ry="2.4" fill="#b88280"/>
    <circle cx="20" cy="55" r="2.3" fill="#d9e072"/><circle cx="19.5" cy="55" r="1.1" fill="#1e1c1a"/>
    <circle cx="80" cy="55" r="2.3" fill="#d9e072"/><circle cx="80.5" cy="55" r="1.1" fill="#1e1c1a"/>
    <circle cx="35" cy="74" r="11" fill="#7a7770"/>
    <circle cx="65" cy="74" r="11" fill="#7a7770"/>
    <circle cx="27" cy="64" r="3.6" fill="#7a7770"/><circle cx="73" cy="64" r="3.6" fill="#7a7770"/>
    <circle cx="31" cy="73" r="2.3" fill="#d9e072"/><circle cx="31" cy="73" r="1.1" fill="#1e1c1a"/>
    <circle cx="69" cy="73" r="2.3" fill="#d9e072"/><circle cx="69" cy="73" r="1.1" fill="#1e1c1a"/>
    <ellipse cx="30" cy="80" rx="3" ry="2.2" fill="#b88280"/>
    <ellipse cx="70" cy="80" rx="3" ry="2.2" fill="#b88280"/>
    <path d="M40 60 Q 50 53 60 60 Q 50 67 40 60 Z" fill="#c9918c"/>
    <path d="M44 57 Q 50 64 56 57 M45 63 Q 50 56 55 63" fill="none" stroke="#9e6d6c" stroke-width="2" stroke-linecap="round"/>
    <circle cx="50" cy="40" r="12.5" fill="#827f78"/>
    <circle cx="40" cy="29" r="4.5" fill="#7a7770"/><circle cx="40" cy="29" r="2.2" fill="#b88280"/>
    <circle cx="60" cy="29" r="4.5" fill="#7a7770"/><circle cx="60" cy="29" r="2.2" fill="#b88280"/>
    <path d="M40 25 L42 13 L47 19 L50 11 L53 19 L58 13 L60 25 Z" fill="#d4a644"/>
    <circle cx="50" cy="20" r="2" fill="#8ea65b"/>
    <circle cx="45" cy="39" r="2.5" fill="#d9e072"/><circle cx="45" cy="39" r="1.2" fill="#1e1c1a"/>
    <circle cx="55" cy="39" r="2.5" fill="#d9e072"/><circle cx="55" cy="39" r="1.2" fill="#1e1c1a"/>
    <ellipse cx="50" cy="45" rx="3.2" ry="2.2" fill="#b88280"/>
    <path d="M47 48 L48.5 52 L50 48 L51.5 52 L53 48" fill="#ebe4c8"/>
    <path d="M36 84 L34 90 M46 84 L46 90 M54 84 L54 90 M64 84 L66 90" stroke="#595650" stroke-width="4" stroke-linecap="round"/>
    <circle cx="26" cy="26" r="2.4" fill="#95a662" opacity="0.55"/><circle cx="74" cy="26" r="2.4" fill="#95a662" opacity="0.55"/>`),
  // Glossy black and patient, who eats one husband and is content to wait in the woodpile for the rest of her life to come to her.
  'the-widow': S(`
    <line x1="50" y1="4" x2="50" y2="30" stroke="#c8c2b4" stroke-width="1.5"/>
    <path d="M12 14 Q 30 22 50 18 Q 70 22 88 14" fill="none" stroke="#c8c2b4" stroke-width="1.2" opacity="0.7"/>
    <path d="M36 52 L17 31 L8 46 M35 58 L12 49 L7 66 M36 64 L16 67 L13 83 M40 69 L24 79 L23 90" fill="none" stroke="#221d29" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M64 52 L83 31 L92 46 M65 58 L88 49 L93 66 M64 64 L84 67 L87 83 M60 69 L76 79 L77 90" fill="none" stroke="#221d29" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    <ellipse cx="50" cy="45" rx="19" ry="18" fill="#1d1a24"/>
    <path d="M37 36 Q 41 30 48 30" fill="none" stroke="#4d465c" stroke-width="2.6" stroke-linecap="round" opacity="0.75"/>
    <path d="M44 37 L56 37 L51.5 45 L56 53 L44 53 L48.5 45 Z" fill="#c93847"/>
    <circle cx="50" cy="67" r="12" fill="#262130"/>
    <circle cx="45.5" cy="68" r="2.6" fill="#d94c57"/>
    <circle cx="54.5" cy="68" r="2.6" fill="#d94c57"/>
    <circle cx="45.5" cy="68" r="1.2" fill="#14101a"/>
    <circle cx="54.5" cy="68" r="1.2" fill="#14101a"/>
    <circle cx="41" cy="64" r="1.5" fill="#f0e8f5"/>
    <circle cx="59" cy="64" r="1.5" fill="#f0e8f5"/>
    <circle cx="43.5" cy="62" r="1.1" fill="#d4b8e8"/>
    <circle cx="56.5" cy="62" r="1.1" fill="#d4b8e8"/>
    <path d="M46 77 L44.5 83 M54 77 L55.5 83" stroke="#9a6fb8" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="44.5" cy="84" r="1.4" fill="#c93847"/><circle cx="55.5" cy="84" r="1.4" fill="#c93847"/>`),
  // Of American tall tales: he bites his own tail, stiffens into a wheel, and rolls downhill after his prey faster than a horse can run — and the sting is in the tail, so the wheel is a weapon coming at you hub-first.
  'hoop-snake': S(`
    <path d="M77 24 Q 90 34 92 50 M83 68 Q 92 60 93 48 M70 84 Q 84 82 91 72" fill="none" stroke="#9ec488" stroke-width="2.2" stroke-linecap="round" opacity="0.75"/>
    <circle cx="48" cy="52" r="30" fill="none" stroke="#3e7a34" stroke-width="14"/>
    <circle cx="48" cy="52" r="30" fill="none" stroke="#5ca34c" stroke-width="9.5"/>
    <circle cx="48" cy="52" r="26" fill="none" stroke="#b5d99c" stroke-width="2.4" stroke-dasharray="14 10"/>
    <path d="M48 16 L48 25 M78 36 L70 40 M78 68 L70 64 M48 88 L48 79 M18 68 L26 64" stroke="#2a5724" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M35 23 L21 24 L11 19 L17 30 L28 29 Z" fill="#4f3554"/>
    <path d="M18 24 L10 19 L15 28 Z" fill="#8f4b7a"/>
    <circle cx="10" cy="19" r="2.2" fill="#a8d468"/>
    <ellipse cx="26" cy="35" rx="12.5" ry="9.5" fill="#5ca34c" transform="rotate(-48 26 35)"/>
    <path d="M21 26 L29 24 L31 32 L21 31 Z" fill="#3e7a34"/>
    <path d="M22 30 L24 27 L26 30" fill="#f2ead8"/>
    <path d="M21 33 L29 31" stroke="#2a5724" stroke-width="2" stroke-linecap="round"/>
    <circle cx="25.5" cy="34.5" r="2.7" fill="#f0e8c2"/>
    <ellipse cx="25.5" cy="34.5" rx="1" ry="2.1" fill="#1e2418"/>
    <path d="M22 86 L46 89 M58 89 L76 87" stroke="#7d9e6b" stroke-width="2" stroke-linecap="round" opacity="0.65"/>`),
  // The wild hog of the southern woods, shoulders high as a fence rail, hide like boiled leather, who fears nothing that walks because nothing that walks has ever given him a reason to.
  razorback: S(`
    <path d="M77 56 Q 89 51 90 61 Q 88 67 82 65" fill="none" stroke="#664a3b" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M89 61 L94 64 L88 66 Z" fill="#4f392e"/>
    <path d="M26 39 L33 27 L41 37 L49 26 L56 38 L64 31 L69 42 L77 39 L78 52 L28 50 Z" fill="#4f392e"/>
    <path d="M25 56 Q 30 34 55 37 Q 79 40 82 62 Q 80 78 60 79 L32 76 Z" fill="#8f6552"/>
    <ellipse cx="44" cy="56" rx="18" ry="16" fill="#9c705b"/>
    <path d="M35 73 L32 88 M45 74 L45 88 M63 75 L64 88 M72 73 L76 88" stroke="#6e4d3d" stroke-width="5.6" stroke-linecap="round"/>
    <ellipse cx="32" cy="89" rx="3.8" ry="2.4" fill="#382922"/>
    <ellipse cx="45" cy="89" rx="3.8" ry="2.4" fill="#382922"/>
    <ellipse cx="64" cy="89" rx="3.8" ry="2.4" fill="#382922"/>
    <ellipse cx="76" cy="89" rx="3.8" ry="2.4" fill="#382922"/>
    <path d="M26 42 L20 31 L32 37 Z M33 41 L37 31 L40 42 Z" fill="#755040"/>
    <ellipse cx="26" cy="55" rx="14.5" ry="13.5" fill="#a37660"/>
    <ellipse cx="14" cy="60" rx="7" ry="6" fill="#c99a86"/>
    <circle cx="11.5" cy="59" r="1.5" fill="#6e4436"/><circle cx="16.5" cy="59" r="1.5" fill="#6e4436"/>
    <path d="M19 63 Q 11 58 10 47 Q 15 51 22 59 Z" fill="#f2ead8"/>
    <path d="M25 65 Q 19 62 18 52 Q 23 55 28 61 Z" fill="#e5dcc8"/>
    <path d="M21 47 L31 50" stroke="#4f392e" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="26" cy="51" r="2.5" fill="#26221e"/>
    <circle cx="25.3" cy="50.3" r="0.8" fill="#f2ead8"/>`),
  // The goat the old villages loaded with all their sins, in ceremony, and drove into the desert to carry them away. He carries them still — everybody's, a whole countryside of them, heavier every year — and some nights he comes back to the edge of the lights and stands there, looking in, with all of it on his back.
  scapegoat: S(`
    <path d="M35 45 Q 42 18 60 22 Q 78 26 78 46 Q 82 58 68 62 L38 58 Z" fill="#3c3845" opacity="0.92"/>
    <circle cx="52" cy="30" r="12" fill="#4f485c" opacity="0.85"/>
    <circle cx="67" cy="36" r="10.5" fill="#3c3845" opacity="0.9"/>
    <path d="M46 21 Q 44 12 51 9 Q 55 15 51 22 Z M66 25 Q 69 15 76 16 Q 76 23 70 28 Z" fill="#6d6480" opacity="0.7"/>
    <circle cx="54" cy="31" r="2" fill="#b8d4d9" opacity="0.75"/><circle cx="66" cy="37" r="1.8" fill="#b8d4d9" opacity="0.7"/>
    <path d="M74 58 Q 84 54 84 62 Q 79 65 74 63" fill="#d4cbb8"/>
    <ellipse cx="55" cy="64" rx="22" ry="15" fill="#d4cbb8"/>
    <path d="M40 52 L72 52 M42 58 L71 58" stroke="#8c3636" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M41 75 L39 89 M49 77 L49 89 M63 77 L64 89 M71 75 L73 89" stroke="#b3aa98" stroke-width="4.2" stroke-linecap="round"/>
    <ellipse cx="39" cy="89" rx="3" ry="2" fill="#5c5347"/>
    <ellipse cx="49" cy="89" rx="3" ry="2" fill="#5c5347"/>
    <ellipse cx="64" cy="89" rx="3" ry="2" fill="#5c5347"/>
    <ellipse cx="73" cy="89" rx="3" ry="2" fill="#5c5347"/>
    <path d="M35 58 L26 39 L38 40 L44 58 Z" fill="#e2d9c6"/>
    <path d="M29 52 Q 40 54 44 64 Q 40 68 35 64" fill="none" stroke="#a84242" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M24 33 Q 13 22 15 11 Q 20 15 24 22 Q 27 27 29 32 Z" fill="#a69578"/>
    <path d="M32 32 Q 33 17 44 12 Q 42 20 38 26 L36 33 Z" fill="#968568"/>
    <ellipse cx="16" cy="40" rx="6.5" ry="3.2" fill="#c7bda8" transform="rotate(-28 16 40)"/>
    <ellipse cx="39" cy="39" rx="6.5" ry="3.2" fill="#c7bda8" transform="rotate(24 39 39)"/>
    <ellipse cx="27" cy="42" rx="11.5" ry="12" fill="#efe7d5"/>
    <path d="M23 51 Q 27 62 32 51 L29 64 L25 62 Z" fill="#c7bda8"/>
    <circle cx="22.5" cy="41" r="2.8" fill="#d9f0f2"/>
    <circle cx="32" cy="41" r="2.8" fill="#d9f0f2"/>
    <rect x="20.7" y="40.2" width="3.6" height="1.6" rx="0.6" fill="#1c2124"/>
    <rect x="30.2" y="40.2" width="3.6" height="1.6" rx="0.6" fill="#1c2124"/>`),
  // A crown of blue flames dancing over black marsh water, laying a road of reflections that isn't there. Follow it and you walk all night and arrive at the same ditch, older. That is the whole trick, and it never fails.
  'will-o-the-wisp': S(`
    <ellipse cx="50" cy="83" rx="39" ry="9" fill="#1c272e"/>
    <ellipse cx="50" cy="83" rx="31" ry="6" fill="#263842"/>
    <path d="M26 83 L42 83 M58 83 L74 83 M36 86 L64 86 M42 80 L58 80" stroke="#7ccfe0" stroke-width="2.2" stroke-linecap="round" opacity="0.7"/>
    <path d="M44 83 L56 83" stroke="#e6fcfc" stroke-width="2" stroke-linecap="round" opacity="0.85"/>
    <path d="M24 38 Q 31 50 32 61 Q 32 69 24 70 Q 16 69 16 61 Q 17 50 24 38 Z" fill="#52b8d6" opacity="0.75"/>
    <path d="M24 46 Q 28 54 28 62 Q 28 67 24 68 Q 20 67 20 62 Q 20 54 24 46 Z" fill="#c7f5fa"/>
    <path d="M76 38 Q 83 50 84 61 Q 84 69 76 70 Q 68 69 68 61 Q 69 50 76 38 Z" fill="#52b8d6" opacity="0.75"/>
    <path d="M76 46 Q 80 54 80 62 Q 80 67 76 68 Q 72 67 72 62 Q 72 54 76 46 Z" fill="#c7f5fa"/>
    <path d="M36 22 Q 44 37 45 50 Q 45 59 36 60 Q 27 59 27 50 Q 28 37 36 22 Z" fill="#6ccce6" opacity="0.8"/>
    <path d="M36 31 Q 41 42 41 51 Q 41 56 36 57 Q 31 56 31 51 Q 31 42 36 31 Z" fill="#d9f9fc"/>
    <path d="M64 22 Q 72 37 73 50 Q 73 59 64 60 Q 55 59 55 50 Q 56 37 64 22 Z" fill="#6ccce6" opacity="0.8"/>
    <path d="M64 31 Q 69 42 69 51 Q 69 56 64 57 Q 59 56 59 51 Q 59 42 64 31 Z" fill="#d9f9fc"/>
    <path d="M50 10 Q 64 30 67 50 Q 68 68 50 72 Q 32 68 33 50 Q 36 30 50 10 Z" fill="#52b8d6" opacity="0.45"/>
    <path d="M50 16 Q 60 33 62 49 Q 63 65 50 68 Q 37 65 38 49 Q 40 33 50 16 Z" fill="#9be8f2"/>
    <path d="M50 28 Q 56 41 57 52 Q 57 62 50 64 Q 43 62 43 52 Q 44 41 50 28 Z" fill="#e6fcfc"/>
    <circle cx="44.5" cy="51" r="2.9" fill="#20333b"/>
    <circle cx="55.5" cy="51" r="2.9" fill="#20333b"/>
    <circle cx="45.3" cy="50" r="1" fill="#ffffff"/>
    <circle cx="56.3" cy="50" r="1" fill="#ffffff"/>
    <path d="M29 33 L32 28 L35 32 M65 32 L68 27 L71 33 M46 15 L50 9 L53 15" fill="none" stroke="#ffe680" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="20" cy="31" r="2" fill="#ffe680" opacity="0.9"/><circle cx="80" cy="31" r="2" fill="#ffe680" opacity="0.9"/>`),
  // A hulking troll caught by dawn light at the frame's edge, already half stone, one arm still raised to argue. Sunlight settles every argument he starts. He starts one every night anyway.
  troll: S(`
    <path d="M62 4 L96 4 L96 62 L44 90 Z" fill="#f5d98a" opacity="0.32"/>
    <path d="M76 4 L96 4 L96 40 L58 66 Z" fill="#fce9b0" opacity="0.38"/>
    <path d="M31 46 Q 16 37 15 20" fill="none" stroke="#7d7d74" stroke-width="11" stroke-linecap="round"/>
    <circle cx="15" cy="18" r="6" fill="#7d7d74"/>
    <path d="M11 14 L9 9 M15 13 L15 8 M19 14 L22 10" stroke="#6b6b63" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M71 48 Q 84 59 80 78" fill="none" stroke="#a6a69e" stroke-width="11" stroke-linecap="round"/>
    <circle cx="80" cy="79" r="6" fill="#9c9c94"/>
    <ellipse cx="50" cy="62" rx="27" ry="24" fill="#85857c"/>
    <path d="M55 39 Q 76 42 77 62 Q 76 84 50 86 L46 86 Z" fill="#adad9e"/>
    <path d="M54 46 L63 51 L58 58 L70 62 M58 70 L68 75" fill="none" stroke="#66665e" stroke-width="1.8" stroke-linecap="round"/>
    <ellipse cx="36" cy="52" rx="7" ry="4" fill="#5e7a48" transform="rotate(-18 36 52)"/>
    <circle cx="30" cy="64" r="4" fill="#75756c"/>
    <circle cx="50" cy="34" r="18" fill="#8d8d84"/>
    <path d="M57 18 A 18 18 0 0 1 51 52 L53 38 Z" fill="#b3b3a8"/>
    <path d="M55 23 L62 28 L57 35" fill="none" stroke="#66665e" stroke-width="1.6" stroke-linecap="round"/>
    <ellipse cx="50" cy="38" rx="8.5" ry="6" fill="#a8a89e"/>
    <circle cx="46.5" cy="37" r="1.6" fill="#55554e"/><circle cx="53.5" cy="37" r="1.6" fill="#55554e"/>
    <path d="M36 27 L46 31" stroke="#4d4d46" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="42" cy="31" r="2.8" fill="#26261f"/>
    <circle cx="58" cy="31" r="2.8" fill="#73736b"/>
    <path d="M40 46 Q 50 53 59 47 Q 50 44 40 46 Z" fill="#3a3a34"/>
    <path d="M42 48 L44 44 L46 49 M54 48 L56 44 L58 48" fill="#e8e4d5"/>
    <ellipse cx="39" cy="88" rx="10" ry="4.2" fill="#707067"/>
    <ellipse cx="62" cy="88" rx="10" ry="4.2" fill="#9c9c94"/>`),
  // A one-headed marsh serpent sliding between reeds, only the eyes and the crown of its head above black water. One head is a fair fight. The fen is patient about arithmetic, and so is she.
  'fen-serpent': S(`
    <path d="M16 74 L12 24 M23 76 L24 30 M78 76 L80 26 M86 74 L90 34" stroke="#425e3b" stroke-width="2.6" stroke-linecap="round"/>
    <ellipse cx="12.5" cy="32" rx="2.8" ry="7" fill="#5e4532" transform="rotate(-6 12.5 32)"/>
    <ellipse cx="80" cy="34" rx="2.8" ry="7" fill="#5e4532" transform="rotate(4 80 34)"/>
    <path d="M19 72 Q 15 54 9 48 M83 72 Q 87 56 93 48" fill="none" stroke="#537349" stroke-width="2.4" stroke-linecap="round"/>
    <ellipse cx="50" cy="78" rx="42" ry="12" fill="#1f2c30"/>
    <path d="M74 74 Q 68 54 57 58 Q 48 61 48 76" fill="none" stroke="#274a42" stroke-width="11" stroke-linecap="round"/>
    <path d="M74 74 Q 68 54 57 58 Q 48 61 48 76" fill="none" stroke="#3e7568" stroke-width="7.5" stroke-linecap="round"/>
    <circle cx="62" cy="59" r="2.2" fill="#8ca859"/><circle cx="70" cy="65" r="2" fill="#8ca859"/>
    <path d="M38 76 Q 34 55 37 44" fill="none" stroke="#2f5c52" stroke-width="10" stroke-linecap="round"/>
    <path d="M34 36 L38 27 L41 36 L45 29 L47 38 Z" fill="#274a42"/>
    <ellipse cx="35" cy="43" rx="13" ry="8.5" fill="#3e7568" transform="rotate(-8 35 43)"/>
    <path d="M22 45 L33 48 L43 45" fill="none" stroke="#274a42" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M22 46 L13 49 M17 48 L14 52 M17 48 L13 46" stroke="#a85c7a" stroke-width="1.7" stroke-linecap="round"/>
    <circle cx="32" cy="40" r="2.8" fill="#d8e878"/>
    <ellipse cx="32" cy="40" rx="1" ry="2.2" fill="#18241d"/>
    <path d="M12 77 Q 28 73 44 77 Q 62 81 88 76 L86 85 Q 50 91 14 85 Z" fill="#1f2c30"/>
    <path d="M15 79 Q 30 75 46 79 Q 62 83 84 78 M24 84 Q 44 81 66 84" fill="none" stroke="#537570" stroke-width="2" stroke-linecap="round" opacity="0.8"/>`),
  // A many-headed serpent of the burning marsh, two heads watching a cauterized stump, the rest doing sums. Cut off one head and two grow back — unless somebody on your side owns a torch and a grudge. Bring both.
  hydra: S(`
    <ellipse cx="50" cy="83" rx="40" ry="9" fill="#1f2c30"/>
    <path d="M72 78 Q 92 78 90 58 Q 89 48 80 54 Q 84 65 70 69" fill="none" stroke="#274a42" stroke-width="8" stroke-linecap="round"/>
    <ellipse cx="50" cy="74" rx="26" ry="13" fill="#2f5c52"/>
    <ellipse cx="48" cy="78" rx="18" ry="6.5" fill="#8ca859" opacity="0.7"/>
    <path d="M36 66 Q 19 56 15 36" fill="none" stroke="#2f5c52" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M43 62 Q 37 32 42 16" fill="none" stroke="#274a42" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M59 62 Q 67 34 65 18" fill="none" stroke="#274a42" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M64 66 Q 81 56 85 38" fill="none" stroke="#2f5c52" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M41 64 Q 29 50 34 38" fill="none" stroke="#36695d" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M59 64 Q 71 50 66 38" fill="none" stroke="#36695d" stroke-width="7.4" stroke-linecap="round"/>
    <path d="M50 67 L50 51" stroke="#2b3d37" stroke-width="8" stroke-linecap="round"/>
    <ellipse cx="50" cy="50" rx="5.5" ry="3" fill="#2b2422"/>
    <ellipse cx="50" cy="50" rx="3.8" ry="1.8" fill="#ff7a2e"/>
    <ellipse cx="50" cy="50" rx="2" ry="0.9" fill="#ffd966"/>
    <circle cx="50" cy="43" r="2.2" fill="#9c9a94" opacity="0.65"/>
    <circle cx="52" cy="38" r="2.8" fill="#b5b2aa" opacity="0.5"/>
    <path d="M12 30 L15 22 L19 30 Z" fill="#274a42"/>
    <ellipse cx="14" cy="35" rx="8.8" ry="5.8" fill="#3e7568" transform="rotate(-14 14 35)"/>
    <circle cx="11.5" cy="33.5" r="2" fill="#d8e878"/><circle cx="11.2" cy="33.5" r="0.9" fill="#18241d"/>
    <path d="M5 37 L2 40" stroke="#a85c7a" stroke-width="1.4" stroke-linecap="round"/>
    <path d="M38 11 L42 4 L46 11 Z" fill="#274a42"/>
    <ellipse cx="42" cy="16" rx="9" ry="6" fill="#448072" transform="rotate(-8 42 16)"/>
    <circle cx="39" cy="15" r="2" fill="#d8e878"/><circle cx="39" cy="15" r="0.9" fill="#18241d"/>
    <path d="M61 13 L65 6 L69 13 Z" fill="#274a42"/>
    <ellipse cx="65" cy="18" rx="9" ry="6" fill="#448072" transform="rotate(8 65 18)"/>
    <circle cx="68" cy="17" r="2" fill="#d8e878"/><circle cx="68" cy="17" r="0.9" fill="#18241d"/>
    <path d="M30 33 L33 26 L37 33 Z" fill="#274a42"/>
    <ellipse cx="36" cy="38" rx="8.8" ry="5.8" fill="#3e7568" transform="rotate(28 36 38)"/>
    <circle cx="39.5" cy="39" r="2" fill="#d8e878"/><circle cx="40" cy="39.5" r="0.9" fill="#18241d"/>
    <path d="M63 33 L67 26 L70 33 Z" fill="#274a42"/>
    <ellipse cx="64" cy="38" rx="8.8" ry="5.8" fill="#3e7568" transform="rotate(-28 64 38)"/>
    <circle cx="60.5" cy="39" r="2" fill="#d8e878"/><circle cx="60" cy="39.5" r="0.9" fill="#18241d"/>
    <path d="M82 32 L86 24 L89 32 Z" fill="#274a42"/>
    <ellipse cx="86" cy="37" rx="8.8" ry="5.8" fill="#3e7568" transform="rotate(14 86 37)"/>
    <circle cx="88.5" cy="35.5" r="2" fill="#d8e878"/><circle cx="88.8" cy="35.5" r="0.9" fill="#18241d"/>
    <path d="M95 39 L98 42" stroke="#a85c7a" stroke-width="1.4" stroke-linecap="round"/>
    <path d="M16 84 Q 34 79 50 84 Q 68 88 84 83" fill="none" stroke="#537570" stroke-width="2.2" stroke-linecap="round"/>`),
  // A skinless horse-and-rider fused into one shape, raw muscle, breathing pestilence over the shore fields. It has no skin and no mercy. Fresh water stops it; nothing else is even an argument.
  nuckelavee: S(`
    <path d="M72 56 Q 89 56 88 74 Q 82 78 76 72" fill="none" stroke="#5c2228" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M4 47 Q 12 42 20 48 Q 14 55 5 52 Z" fill="#8fa868" opacity="0.65"/>
    <path d="M10 43 Q 18 39 23 44" fill="none" stroke="#adc482" stroke-width="2" stroke-linecap="round" opacity="0.8"/>
    <path d="M35 72 L30 88 M45 73 L44 88 M62 73 L63 88 M72 71 L76 88" stroke="#69282e" stroke-width="4.6" stroke-linecap="round"/>
    <ellipse cx="30" cy="88" rx="3.4" ry="2.2" fill="#33252e"/>
    <ellipse cx="44" cy="88" rx="3.4" ry="2.2" fill="#33252e"/>
    <ellipse cx="63" cy="88" rx="3.4" ry="2.2" fill="#33252e"/>
    <ellipse cx="76" cy="88" rx="3.4" ry="2.2" fill="#33252e"/>
    <ellipse cx="54" cy="64" rx="23" ry="13.5" fill="#7a3136"/>
    <path d="M40 59 L40 69 M47 58 L47 70 M54 58 L54 70 M61 59 L61 69" stroke="#d6c4b8" stroke-width="2" stroke-linecap="round" opacity="0.75"/>
    <path d="M34 61 L24 38 Q 33 36 39 47 L42 60 Z" fill="#8a383d"/>
    <path d="M24 33 L27 25 L31 33 Z M19 34 L21 26 L25 34 Z" fill="#69282e"/>
    <ellipse cx="22" cy="40" rx="11" ry="7.5" fill="#944044" transform="rotate(-18 22 40)"/>
    <path d="M10 45 L20 40 L23 47 L12 49 Z" fill="#7a3136"/>
    <path d="M12 47 L19 46" stroke="#d6c4b8" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="21" cy="38" r="3.4" fill="#e8d66b"/>
    <circle cx="20.5" cy="38" r="1.4" fill="#24181a"/>
    <path d="M46 54 Q 44 33 54 27 Q 65 27 65 44 L64 56 Z" fill="#8a383d"/>
    <path d="M49 36 L61 36 M48 42 L62 42 M49 48 L61 48" stroke="#d6c4b8" stroke-width="1.8" stroke-linecap="round" opacity="0.8"/>
    <path d="M47 34 Q 36 52 38 78" fill="none" stroke="#69282e" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M64 35 Q 76 52 71 78" fill="none" stroke="#5c2228" stroke-width="4.4" stroke-linecap="round"/>
    <path d="M38 78 L35 83 M38 78 L41 83 M71 78 L68 83 M71 78 L74 83" stroke="#33252e" stroke-width="1.8" stroke-linecap="round"/>
    <ellipse cx="49" cy="20" rx="10.5" ry="11.5" fill="#944044" transform="rotate(-16 49 20)"/>
    <path d="M43 13 Q 50 9 57 14" fill="none" stroke="#d6c4b8" stroke-width="1.6" stroke-linecap="round" opacity="0.65"/>
    <circle cx="44.5" cy="20" r="2.7" fill="#24181a"/>
    <circle cx="53" cy="20" r="2.7" fill="#24181a"/>
    <circle cx="44.5" cy="20" r="1.3" fill="#d9e38a"/>
    <circle cx="53" cy="20" r="1.3" fill="#d9e38a"/>
    <path d="M45 27 L53 27" stroke="#d6c4b8" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M16 88 Q 34 84 52 88 Q 68 91 84 87" fill="none" stroke="#5a808c" stroke-width="2.6" stroke-linecap="round" opacity="0.8"/>`),
};

function getSprite(speciesId) {
  return SPRITES[speciesId] || null;
}

function listSpriteIds() {
  return Object.keys(SPRITES);
}

__exports.getSprite = getSprite;
__exports.listSpriteIds = listSpriteIds;
__exports.SPRITES = SPRITES;

});

__define("ui/stubs/battle-stub.js", function (__exports, __require, __dynImport) {
// PLAN.md-compliant Battle Adapter Stub (used when ../battle/ is absent or incomplete).
// Supports both interactive turn-by-turn UI battles and the PLAN.md batch contract runBattle(state, enemyTeam, options).

const TYPE_CHART = {
  Normal: { Rock: 0.5, Ghost: 0 },
  Fire: { Grass: 2, Ice: 2, Water: 0.5, Fire: 0.5, Rock: 0.5 },
  Water: { Fire: 2, Ground: 2, Rock: 2, Water: 0.5, Grass: 0.5 },
  Grass: { Water: 2, Ground: 2, Rock: 2, Fire: 0.5, Grass: 0.5, Poison: 0.5, Flying: 0.5 },
  Ice: { Grass: 2, Ground: 2, Flying: 2, Water: 0.5, Ice: 0.5 },
  Poison: { Grass: 2, Poison: 0.5, Ground: 0.5, Rock: 0.5, Ghost: 0.5 },
  Ground: { Fire: 2, Poison: 2, Rock: 2, Grass: 0.5, Flying: 0 },
  Flying: { Grass: 2, Rock: 0.5 },
  Rock: { Fire: 2, Ice: 2, Flying: 2, Ground: 0.5 },
  Ghost: { Ghost: 2, Normal: 0 },
};

const SEAL_LABELS = {
  clay: 'Clay Seal',
  iron: 'Iron Seal',
  silver: 'Silver Seal',
  sovereign: 'Sovereign Seal',
};

function typeMultiplier(moveType, defenderTypes = []) {
  const row = TYPE_CHART[moveType] || {};
  let mult = 1;
  for (const dt of defenderTypes) {
    if (dt in row) mult *= row[dt];
  }
  return mult;
}

function firstHealthyIndex(team) {
  return team.findIndex((m) => m.hp > 0);
}

// A player's monster is called by its nickname when it has one; wild and
// Warden monsters carry none, so they keep their species names.
function playerMonName(engine, mon) {
  if (mon && typeof mon.nickname === 'string' && mon.nickname.trim()) {
    return mon.nickname.trim();
  }
  return engine.getSpecies(mon.speciesId)?.name || mon.speciesId;
}

function calculateDamage(engine, attacker, defender, move, rng) {
  const atkSp = engine.getSpecies(attacker.speciesId);
  const defSp = engine.getSpecies(defender.speciesId);
  const atkStats = engine.calcStats(atkSp, attacker.level);
  const defStats = engine.calcStats(defSp, defender.level);

  const mult = typeMultiplier(move.type, defSp?.types || []);
  if (mult === 0) return { damage: 0, mult: 0 };

  const stab = atkSp?.types?.includes(move.type) ? 1.5 : 1;
  const base = (((2 * attacker.level) / 5 + 2) * move.power * (atkStats.atk / Math.max(1, defStats.def))) / 50 + 2;
  const variance = 0.85 + rng.next() * 0.15;
  const damage = Math.max(1, Math.floor(base * stab * mult * variance));
  return { damage, mult };
}

function checkCanAct(engine, actor, label, rng, events) {
  if (actor.status === 'sleep') {
    if (rng.next() < 0.35) {
      actor.status = null;
      events.push({ type: 'battle', text: `${label} shakes off its drowsiness and wakes!` });
      return true;
    }
    events.push({ type: 'battle', text: `${label} is fast asleep and cannot strike.` });
    return false;
  }
  if (actor.status === 'freeze') {
    if (rng.next() < 0.25) {
      actor.status = null;
      events.push({ type: 'battle', text: `${label} breaks free of the frost!` });
      return true;
    }
    events.push({ type: 'battle', text: `${label} is frozen solid and cannot move.` });
    return false;
  }
  if (actor.status === 'paralyze') {
    if (rng.next() < 0.25) {
      events.push({ type: 'battle', text: `${label} stiffens with paralysis and loses its opening.` });
      return false;
    }
  }
  return true;
}

function applyEndOfTurnStatus(engine, actor, label, events) {
  if (actor.hp > 0 && actor.status === 'poison') {
    const maxHp = engine.getMaxHp(actor);
    const tick = Math.max(1, Math.floor(maxHp / 8));
    actor.hp = Math.max(0, actor.hp - tick);
    events.push({ type: 'hit', text: `${label} suffers ${tick} poison damage.` });
  }
}

function performAttack(engine, attacker, defender, attackerLabel, defenderLabel, move, rng, events) {
  if (!checkCanAct(engine, attacker, attackerLabel, rng, events)) return;

  if (rng.next() * 100 > move.accuracy) {
    events.push({ type: 'battle', text: `${attackerLabel} uses ${move.name}, but the strike goes wide!` });
    return;
  }

  if (move.power === 0 && move.effect) {
    if (defender.status) {
      events.push({ type: 'battle', text: `${attackerLabel} uses ${move.name}, but ${defenderLabel} is already afflicted.` });
    } else {
      defender.status = move.effect;
      const statusPhrase =
        move.effect === 'sleep'
          ? 'falls into a deep sleep'
          : move.effect === 'freeze'
            ? 'is encased in bitter frost'
            : move.effect === 'paralyze'
              ? 'is struck with numbing paralysis'
              : 'is tainted by venom';
      events.push({ type: 'battle', text: `${attackerLabel} uses ${move.name}, and ${defenderLabel} ${statusPhrase}!` });
    }
    return;
  }

  const { damage, mult } = calculateDamage(engine, attacker, defender, move, rng);
  if (mult === 0) {
    events.push({ type: 'battle', text: `${attackerLabel} uses ${move.name}, but it passes harmlessly through ${defenderLabel}.` });
    return;
  }

  defender.hp = Math.max(0, defender.hp - damage);
  let effectNote = '';
  if (mult > 1) effectNote = ' It strikes true and hits hard!';
  else if (mult < 1) effectNote = ' The blow is muted against its hide.';

  events.push({
    type: 'hit',
    text: `${attackerLabel} uses ${move.name}, dealing ${damage} damage to ${defenderLabel}.${effectNote}`,
  });

  if (defender.hp > 0 && move.effect && !defender.status && rng.next() < 0.25) {
    defender.status = move.effect;
    const statusWord =
      move.effect === 'freeze'
        ? 'frozen'
        : move.effect === 'poison'
          ? 'poisoned'
          : move.effect === 'paralyze'
            ? 'paralyzed'
            : 'asleep';
    events.push({ type: 'battle', text: `${defenderLabel} is left ${statusWord}!` });
  }
}

// Implements Gen 1 capture math per design-seals.md (keeping the Iron Seal factor strictly silent).
function attemptSealCapture(engine, target, sealTier, rng) {
  const sp = engine.getSpecies(target.speciesId);
  const name = sp?.name || target.speciesId;
  const sealLabel = SEAL_LABELS[sealTier] || 'Seal';
  const events = [
    {
      type: 'seal_throw',
      text: `You cast a ${sealLabel} at the wild ${name}; binding script flares in a bright ring around it.`,
    },
  ];

  if (sealTier === 'sovereign') {
    events.push({ type: 'catch_strain', text: `The ${sealLabel} hums once with royal authority.` });
    events.push({ type: 'seal_set', text: `The engraving flares and goes still. Wild ${name} is sealed!` });
    return { caught: true, events };
  }

  const maxRoll = sealTier === 'silver' ? 150 : sealTier === 'iron' ? 200 : 255;
  const hpFactorDivisor = sealTier === 'iron' ? 8 : 12;
  const statusBonus =
    target.status === 'sleep' || target.status === 'freeze'
      ? 25
      : target.status === 'paralyze' || target.status === 'poison'
        ? 12
        : 0;

  const r1 = Math.floor(rng.next() * (maxRoll + 1));
  const catchRate = sp?.catchRate ?? 150;
  const maxHp = engine.getMaxHp(target);
  const hpQuarter = Math.max(1, Math.floor(target.hp / 4));
  const f = Math.min(255, Math.floor((maxHp * 255) / hpFactorDivisor / hpQuarter));

  let caught = false;
  if (r1 < statusBonus) {
    caught = true;
  } else {
    const adjusted = r1 - statusBonus;
    if (adjusted <= catchRate) {
      const r2 = Math.floor(rng.next() * 256);
      if (r2 <= f) caught = true;
    }
  }

  if (caught) {
    events.push({ type: 'catch_strain', text: `The ${sealLabel} shudders once in the grass.` });
    events.push({ type: 'catch_strain', text: `The ${sealLabel} strains a second time as the script tightens.` });
    events.push({ type: 'catch_strain', text: `The ${sealLabel} trembles a final time.` });
    events.push({ type: 'seal_set', text: `The engraving flares and goes still. Wild ${name} is sealed!` });
    return { caught: true, events };
  }

  const strains = Math.max(1, Math.min(3, Math.floor((f / 255) * 3)));
  for (let i = 0; i < strains; i++) {
    events.push({
      type: 'catch_strain',
      text: i === 0
        ? `The ${sealLabel} rocks hard against the earth.`
        : i === 1
          ? `The ${sealLabel} shudders again under the wild monster's weight.`
          : `The ${sealLabel} nearly holds, trembling on its rim.`,
    });
  }
  events.push({
    type: 'seal_crack',
    text: `The ${sealLabel} cracks apart! Wild ${name} bursts back into the open!`,
  });
  return { caught: false, events };
}

function createBattleSession(state, enemyTeamInput, options = {}, engine, rng) {
  const enemyTeam = enemyTeamInput.map((e) =>
    e.hp !== undefined ? { ...e } : engine.createMonster(e.speciesId, e.level, 'iron')
  );
  const playerIndex = firstHealthyIndex(state.party);
  const events = [];

  for (const foe of enemyTeam) {
    engine.markSeen(state, foe.speciesId);
  }

  const leadFoe = enemyTeam[0];
  const leadFoeName = engine.getSpecies(leadFoe.speciesId)?.name || leadFoe.speciesId;
  const leadPlayer = state.party[playerIndex];
  const leadPlayerName = leadPlayer ? playerMonName(engine, leadPlayer) : 'your partner';

  if (options.isWarden && options.warden?.intro) {
    events.push({ type: 'encounter', text: options.warden.intro });
    events.push({
      type: 'battle',
      text: `${options.warden.name} unclips a seal and calls forth ${leadFoeName} at Level ${leadFoe.level}! You send out ${leadPlayerName} at Level ${leadPlayer.level}.`,
    });
  } else {
    events.push({
      type: 'encounter',
      text: `A wild ${leadFoeName} at Level ${leadFoe.level} lunges from the roadside brush! You unclip ${leadPlayerName}'s seal at Level ${leadPlayer.level}.`,
    });
  }

  return {
    state,
    engine,
    rng,
    enemyTeam,
    enemyIndex: 0,
    playerIndex: Math.max(0, playerIndex),
    options: {
      canFlee: options.canFlee ?? !options.isWarden,
      canSeal: options.canSeal ?? !options.isWarden,
      isWarden: Boolean(options.isWarden),
      warden: options.warden || null,
    },
    turn: 1,
    finished: playerIndex === -1,
    result: playerIndex === -1 ? 'loss' : null,
    initialEvents: events,
  };
}

function handleEnemyDefeated(session, events) {
  const { state, engine, enemyTeam } = session;
  const defeated = enemyTeam[session.enemyIndex];
  const defeatedName = engine.getSpecies(defeated.speciesId)?.name || defeated.speciesId;
  events.push({ type: 'battle', text: `${session.options.isWarden ? "Warden's " : 'Wild '}${defeatedName} collapses, unable to fight on!` });

  const activePlayer = state.party[session.playerIndex];
  if (activePlayer && activePlayer.hp > 0) {
    const xpGain = Math.max(18, defeated.level * (session.options.isWarden ? 24 : 16));
    events.push(...engine.awardXp(state, activePlayer, xpGain));
  }

  const nextEnemy = firstHealthyIndex(enemyTeam);
  if (nextEnemy === -1) {
    session.finished = true;
    session.result = 'win';
    if (session.options.isWarden && session.options.warden) {
      const w = session.options.warden;
      state.player.coin += w.rewardCoin;
      if (!state.player.badges.crests.includes(w.crestId)) {
        state.player.badges.crests.push(w.crestId);
      }
      if (!state.player.badges.pages.includes(w.pageId)) {
        state.player.badges.pages.push(w.pageId);
      }
      state.flags.wardenStonebridgeDefeated = true;
      try { if (window.__countMilestone) window.__countMilestone('sealbound-warden'); } catch (e) {}
      events.push({ type: 'warden_win', text: w.outro });
      events.push({
        type: 'warden_win',
        text: `You receive the ${w.crestName}, the ${w.pageName}, and ${w.rewardCoin} coin!`,
      });
    } else {
      const coinGain = Math.max(12, defeated.level * 8);
      state.player.coin += coinGain;
      events.push({
        type: 'reward',
        text: `The road falls quiet again, and you gather ${coinGain} coin worth of road bounty.`,
      });
    }
    return true;
  }

  session.enemyIndex = nextEnemy;
  const incoming = enemyTeam[nextEnemy];
  const inName = engine.getSpecies(incoming.speciesId)?.name || incoming.speciesId;
  events.push({
    type: 'battle',
    text: `${session.options.warden?.name || 'Your foe'} calls forth ${inName} at Level ${incoming.level}!`,
  });
  return false;
}

function handlePlayerDefeated(session, events) {
  const { state, engine } = session;
  const fallen = state.party[session.playerIndex];
  const fallenName = playerMonName(engine, fallen);
  events.push({ type: 'battle', text: `Your ${fallenName} falls and returns to its seal!` });

  const nextAlive = firstHealthyIndex(state.party);
  if (nextAlive === -1) {
    session.finished = true;
    session.result = 'loss';
    const coinLost = Math.min(30, Math.floor(state.player.coin * 0.15));
    state.player.coin = Math.max(0, state.player.coin - coinLost);
    const safeTown = state.flags.lastSafeTown || 'hollowbrook';
    state.player.location = safeTown;
    state.flags.roadStep = safeTown === 'stonebridge' ? 6 : 0;
    engine.healParty(state);
    const townLabel = safeTown === 'stonebridge' ? 'Stonebridge' : 'Hollowbrook';
    events.push({
      type: 'loss',
      text: `All your seals have fallen silent. You hurry back to ${townLabel} for healing${coinLost > 0 ? `, losing ${coinLost} coin along the road` : ''}.`,
    });
    return true;
  }

  session.playerIndex = nextAlive;
  const replacement = state.party[nextAlive];
  const repName = playerMonName(engine, replacement);
  events.push({
    type: 'battle',
    text: `You unclip ${repName}'s seal and send it into the fray at Level ${replacement.level}!`,
  });
  return false;
}

function stepBattleTurn(session, action) {
  if (session.finished) {
    return { finished: true, result: session.result, events: [] };
  }

  const { state, engine, rng, enemyTeam } = session;
  const events = [];
  const playerMon = state.party[session.playerIndex];
  const enemyMon = enemyTeam[session.enemyIndex];
  const playerName = playerMonName(engine, playerMon);
  const enemyName = engine.getSpecies(enemyMon.speciesId)?.name || enemyMon.speciesId;
  const foePrefix = session.options.isWarden ? `${session.options.warden?.name || 'Warden'}'s ${enemyName}` : `Wild ${enemyName}`;

  const enemyMoves = engine.getMovesForMonster(enemyMon);
  const enemyMove = enemyMoves[Math.floor(rng.next() * enemyMoves.length)] || enemyMoves[0];

  if (action.type === 'flee') {
    if (!session.options.canFlee) {
      events.push({ type: 'error', text: 'You cannot turn your back on a Warden challenge.' });
      return { finished: false, result: null, events };
    }
    session.finished = true;
    session.result = 'fled';
    events.push({ type: 'battle', text: `You pull ${playerName} back into its seal and slip safely down the road.` });
    return { finished: true, result: 'fled', events };
  }

  if (action.type === 'seal') {
    if (!session.options.canSeal) {
      events.push({ type: 'error', text: 'You cannot cast a blank seal at another tamer\'s bound monster.' });
      return { finished: false, result: null, events };
    }
    const tier = action.tier || 'clay';
    if ((state.seals[tier] || 0) <= 0) {
      events.push({ type: 'error', text: `You reach for a ${SEAL_LABELS[tier] || tier}, but your pouch has none left.` });
      return { finished: false, result: null, events };
    }
    state.seals[tier] -= 1;
    const attempt = attemptSealCapture(engine, enemyMon, tier, rng);
    events.push(...attempt.events);

    if (attempt.caught) {
      const captured = {
        speciesId: enemyMon.speciesId,
        level: enemyMon.level,
        xp: engine.xpForLevel(enemyMon.level),
        hp: enemyMon.hp,
        status: enemyMon.status,
        sealTier: tier,
      };
      engine.markSealed(state, captured.speciesId);
      if (state.party.length < 6) {
        state.party.push(captured);
        events.push({
          type: 'reward',
          text: `${enemyName}'s seal joins your belt (party slot ${state.party.length} of 6), and its page is written into your Bestiary.`,
        });
      } else {
        state.storage.push(captured);
        events.push({
          type: 'reward',
          text: `Your belt holds all six seals, so ${enemyName} is sent safely to town storage, and its page is written into your Bestiary.`,
        });
      }
      session.finished = true;
      session.result = 'sealed';
      return { finished: true, result: 'sealed', events };
    }

    // Enemy retaliates after seal crack
    performAttack(engine, enemyMon, playerMon, foePrefix, `Your ${playerName}`, enemyMove, rng, events);
    if (playerMon.hp <= 0) {
      handlePlayerDefeated(session, events);
    }
    session.turn += 1;
    return { finished: session.finished, result: session.result, events };
  }

  if (action.type === 'draught') {
    if ((state.items.draught || 0) <= 0) {
      events.push({ type: 'error', text: 'You search your satchel, but no Draughts remain.' });
      return { finished: false, result: null, events };
    }
    const maxHp = engine.getMaxHp(playerMon);
    if (playerMon.hp >= maxHp) {
      events.push({ type: 'narration', text: `${playerName} is already at full health.` });
      return { finished: false, result: null, events };
    }
    state.items.draught -= 1;
    const healed = Math.min(25, maxHp - playerMon.hp);
    playerMon.hp += healed;
    events.push({ type: 'heal', text: `You pour a Draught for ${playerName}, restoring ${healed} health.` });

    performAttack(engine, enemyMon, playerMon, foePrefix, `Your ${playerName}`, enemyMove, rng, events);
    if (playerMon.hp <= 0) {
      handlePlayerDefeated(session, events);
    }
    session.turn += 1;
    return { finished: session.finished, result: session.result, events };
  }

  if (action.type === 'swap') {
    const idx = action.partyIndex;
    if (idx === session.playerIndex || !state.party[idx] || state.party[idx].hp <= 0) {
      events.push({ type: 'error', text: 'Choose a different healthy monster on your belt to send forth.' });
      return { finished: false, result: null, events };
    }
    session.playerIndex = idx;
    const nextMon = state.party[idx];
    const nextName = engine.getSpecies(nextMon.speciesId)?.name || nextMon.speciesId;
    events.push({ type: 'battle', text: `You recall ${playerName} and unclip ${nextName}'s seal into battle!` });

    performAttack(engine, enemyMon, nextMon, foePrefix, `Your ${nextName}`, enemyMove, rng, events);
    if (nextMon.hp <= 0) {
      handlePlayerDefeated(session, events);
    }
    session.turn += 1;
    return { finished: session.finished, result: session.result, events };
  }

  // Default: fight with chosen move
  const playerMoves = engine.getMovesForMonster(playerMon);
  const chosenMove = playerMoves.find((m) => m.id === action.moveId) || playerMoves[0];

  const pSpd = engine.calcStats(playerMon.speciesId, playerMon.level).spd * (playerMon.status === 'paralyze' ? 0.5 : 1);
  const eSpd = engine.calcStats(enemyMon.speciesId, enemyMon.level).spd * (enemyMon.status === 'paralyze' ? 0.5 : 1);
  const playerFirst = pSpd >= eSpd;

  if (playerFirst) {
    performAttack(engine, playerMon, enemyMon, `Your ${playerName}`, foePrefix, chosenMove, rng, events);
    if (enemyMon.hp <= 0) {
      handleEnemyDefeated(session, events);
      session.turn += 1;
      return { finished: session.finished, result: session.result, events };
    }
    performAttack(engine, enemyMon, playerMon, foePrefix, `Your ${playerName}`, enemyMove, rng, events);
    if (playerMon.hp <= 0) {
      handlePlayerDefeated(session, events);
      session.turn += 1;
      return { finished: session.finished, result: session.result, events };
    }
  } else {
    performAttack(engine, enemyMon, playerMon, foePrefix, `Your ${playerName}`, enemyMove, rng, events);
    if (playerMon.hp <= 0) {
      handlePlayerDefeated(session, events);
      session.turn += 1;
      return { finished: session.finished, result: session.result, events };
    }
    performAttack(engine, playerMon, enemyMon, `Your ${playerName}`, foePrefix, chosenMove, rng, events);
    if (enemyMon.hp <= 0) {
      handleEnemyDefeated(session, events);
      session.turn += 1;
      return { finished: session.finished, result: session.result, events };
    }
  }

  applyEndOfTurnStatus(engine, playerMon, `Your ${playerName}`, events);
  if (playerMon.hp <= 0) {
    handlePlayerDefeated(session, events);
  } else {
    applyEndOfTurnStatus(engine, enemyMon, foePrefix, events);
    if (enemyMon.hp <= 0) {
      handleEnemyDefeated(session, events);
    }
  }

  session.turn += 1;
  return { finished: session.finished, result: session.result, events };
}

// PLAN.md shared contract: runBattle(state, enemyTeam, options) -> { result, events }
function runBattle(state, enemyTeam, options = {}, engine, rng) {
  const session = createBattleSession(state, enemyTeam, options, engine, rng);
  const allEvents = [...session.initialEvents];
  let safety = 0;
  while (!session.finished && safety < 100) {
    safety += 1;
    const active = state.party[session.playerIndex];
    const moves = engine.getMovesForMonster(active);
    const strongest = moves.reduce((best, m) => (m.power > best.power ? m : best), moves[0]);
    const step = stepBattleTurn(session, { type: 'fight', moveId: strongest.id });
    allEvents.push(...step.events);
  }
  return { result: session.result || 'loss', events: allEvents };
}

__exports.typeMultiplier = typeMultiplier;
__exports.createBattleSession = createBattleSession;
__exports.stepBattleTurn = stepBattleTurn;
__exports.runBattle = runBattle;

});

__define("ui/stubs/engine-stub.js", function (__exports, __require, __dynImport) {
// PLAN.md-compliant Engine Adapter Stub (used when ../engine/ is absent or incomplete).
// Pure ES module, zero external dependencies. Original medieval-fantasy content only.

const SAVE_KEY = 'sealbound_save_v1';

const MOVES = {
  // Normal
  'quick-strike': { id: 'quick-strike', name: 'Quick Strike', type: 'Normal', power: 40, accuracy: 100, effect: null },
  'iron-headbutt': { id: 'iron-headbutt', name: 'Headbutt', type: 'Normal', power: 55, accuracy: 95, effect: null },
  'feral-bite': { id: 'feral-bite', name: 'Feral Bite', type: 'Normal', power: 50, accuracy: 100, effect: null },
  'squeak-crow': { id: 'squeak-crow', name: 'Cracked Crow', type: 'Normal', power: 25, accuracy: 100, effect: null },
  // Grass
  'briar-lash': { id: 'briar-lash', name: 'Briar Lash', type: 'Grass', power: 45, accuracy: 100, effect: null },
  'thorn-volley': { id: 'thorn-volley', name: 'Thorn Volley', type: 'Grass', power: 60, accuracy: 95, effect: null },
  'drowsy-spores': { id: 'drowsy-spores', name: 'Drowsy Spores', type: 'Grass', power: 0, accuracy: 80, effect: 'sleep' },
  // Fire
  'hearth-ember': { id: 'hearth-ember', name: 'Hearth Ember', type: 'Fire', power: 45, accuracy: 100, effect: null },
  'ash-flare': { id: 'ash-flare', name: 'Ash Flare', type: 'Fire', power: 60, accuracy: 95, effect: null },
  'cinder-glare': { id: 'cinder-glare', name: 'Cinder Glare', type: 'Fire', power: 0, accuracy: 85, effect: 'paralyze' },
  // Water
  'brook-surge': { id: 'brook-surge', name: 'Brook Surge', type: 'Water', power: 45, accuracy: 100, effect: null },
  'undertow': { id: 'undertow', name: 'Undertow', type: 'Water', power: 60, accuracy: 95, effect: null },
  'rime-mist': { id: 'rime-mist', name: 'Rime Mist', type: 'Ice', power: 35, accuracy: 90, effect: 'freeze' },
  // Flying
  'wing-gust': { id: 'wing-gust', name: 'Wing Gust', type: 'Flying', power: 45, accuracy: 100, effect: null },
  'screech-dive': { id: 'screech-dive', name: 'Screech Dive', type: 'Flying', power: 55, accuracy: 95, effect: null },
  // Poison
  'blight-fang': { id: 'blight-fang', name: 'Blight Fang', type: 'Poison', power: 45, accuracy: 95, effect: 'poison' },
  'mire-spit': { id: 'mire-spit', name: 'Mire Spit', type: 'Poison', power: 55, accuracy: 90, effect: null },
  // Ground
  'hoof-quake': { id: 'hoof-quake', name: 'Hoof Quake', type: 'Ground', power: 50, accuracy: 95, effect: null },
  'mud-flail': { id: 'mud-flail', name: 'Mud Flail', type: 'Ground', power: 40, accuracy: 100, effect: null },
  // Ghost
  'grave-chill': { id: 'grave-chill', name: 'Grave Chill', type: 'Ghost', power: 45, accuracy: 100, effect: null },
  'dread-bleat': { id: 'dread-bleat', name: 'Dread Bleat', type: 'Ghost', power: 0, accuracy: 80, effect: 'paralyze' },
  // Rock
  'quarry-hurl': { id: 'quarry-hurl', name: 'Quarry Hurl', type: 'Rock', power: 50, accuracy: 90, effect: null },
  'stone-crush': { id: 'stone-crush', name: 'Stone Crush', type: 'Rock', power: 65, accuracy: 85, effect: null },
  'pebble-pelting': { id: 'pebble-pelting', name: 'Pebble Pelt', type: 'Rock', power: 40, accuracy: 95, effect: null },
};

const SLICE_SPECIES = {
  // Starters & evolution lines
  'sprig': {
    id: 'sprig',
    name: 'Sprig',
    stage: 'base',
    line: 'The Forest Lord',
    evolvesFrom: null,
    evolvesTo: 'briar-sapling',
    evolveLevel: 15,
    types: ['Grass'],
    catchRate: 45,
    baseStats: { hp: 46, atk: 49, def: 49, spd: 45 },
    moves: ['quick-strike', 'briar-lash', 'drowsy-spores', 'thorn-volley'],
    description: 'A small green shoot with feet and opinions. One of the three partners the Royal Bestiarist offers a new tamer.',
  },
  'briar-sapling': {
    id: 'briar-sapling',
    name: 'Briar Sapling',
    stage: 'mid',
    line: 'The Forest Lord',
    evolvesFrom: 'sprig',
    evolvesTo: 'leshy',
    evolveLevel: 45,
    types: ['Grass'],
    catchRate: 45,
    baseStats: { hp: 62, atk: 64, def: 65, spd: 58 },
    moves: ['quick-strike', 'briar-lash', 'drowsy-spores', 'thorn-volley'],
    description: 'A thorny young tree-thing, taller and stranger, whose roots already listen to the whole wood.',
  },
  'leshy': {
    id: 'leshy',
    name: 'Leshy',
    stage: 'final',
    line: 'The Forest Lord',
    evolvesFrom: 'briar-sapling',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Grass'],
    catchRate: 45,
    baseStats: { hp: 82, atk: 85, def: 86, spd: 76 },
    moves: ['iron-headbutt', 'briar-lash', 'drowsy-spores', 'thorn-volley'],
    description: 'The forest lord of Slavic lore, who leads travelers astray and guards the deep woods as his own hall.',
  },
  'cindernewt': {
    id: 'cindernewt',
    name: 'Cindernewt',
    stage: 'base',
    line: 'The Fire-Lizard',
    evolvesFrom: null,
    evolvesTo: 'coalback',
    evolveLevel: 15,
    types: ['Fire'],
    catchRate: 45,
    baseStats: { hp: 42, atk: 54, def: 44, spd: 55 },
    moves: ['quick-strike', 'hearth-ember', 'cinder-glare', 'ash-flare'],
    description: 'A soot-dark newt who sleeps in warm ashes. One of the three partners the Royal Bestiarist offers a new tamer.',
  },
  'coalback': {
    id: 'coalback',
    name: 'Coalback',
    stage: 'mid',
    line: 'The Fire-Lizard',
    evolvesFrom: 'cindernewt',
    evolvesTo: 'great-salamander',
    evolveLevel: 45,
    types: ['Fire'],
    catchRate: 45,
    baseStats: { hp: 58, atk: 70, def: 58, spd: 72 },
    moves: ['quick-strike', 'hearth-ember', 'cinder-glare', 'ash-flare'],
    description: 'Its back glows like a banked coal; it is happiest sleeping in the forge while the smith works around it.',
  },
  'great-salamander': {
    id: 'great-salamander',
    name: 'Great Salamander',
    stage: 'final',
    line: 'The Fire-Lizard',
    evolvesFrom: 'coalback',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Fire'],
    catchRate: 45,
    baseStats: { hp: 78, atk: 90, def: 78, spd: 92 },
    moves: ['feral-bite', 'hearth-ember', 'cinder-glare', 'ash-flare'],
    description: 'The salamander of legend, born in fire and at home in the heart of the furnace, unburned by any flame.',
  },
  'merecolt': {
    id: 'merecolt',
    name: 'Merecolt',
    stage: 'base',
    line: 'The Drowning Horse',
    evolvesFrom: null,
    evolvesTo: 'merehorse',
    evolveLevel: 15,
    types: ['Water'],
    catchRate: 45,
    baseStats: { hp: 48, atk: 48, def: 52, spd: 46 },
    moves: ['quick-strike', 'brook-surge', 'rime-mist', 'undertow'],
    description: 'A water colt who plays in the shallows and means no harm — yet. One of the three partners the Royal Bestiarist offers a new tamer.',
  },
  'merehorse': {
    id: 'merehorse',
    name: 'Merehorse',
    stage: 'mid',
    line: 'The Drowning Horse',
    evolvesFrom: 'merecolt',
    evolvesTo: 'kelpie',
    evolveLevel: 45,
    types: ['Water'],
    catchRate: 45,
    baseStats: { hp: 64, atk: 64, def: 68, spd: 60 },
    moves: ['quick-strike', 'brook-surge', 'rime-mist', 'undertow'],
    description: 'A sleek mere-horse, beautiful and wrong; its coat is always wet and its eyes follow riders.',
  },
  'kelpie': {
    id: 'kelpie',
    name: 'Kelpie',
    stage: 'final',
    line: 'The Drowning Horse',
    evolvesFrom: 'merehorse',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Water'],
    catchRate: 45,
    baseStats: { hp: 85, atk: 84, def: 88, spd: 78 },
    moves: ['iron-headbutt', 'brook-surge', 'rime-mist', 'undertow'],
    description: 'The drowning horse of Scottish lore. Whoever mounts it cannot let go, and the water is never far.',
  },

  // Z1: The Miller's Road species & their evolution lines
  'hare': {
    id: 'hare',
    name: 'Hare',
    stage: 'base',
    line: "The Hare's Story",
    evolvesFrom: null,
    evolvesTo: 'jackalope',
    evolveLevel: 15,
    types: ['Normal'],
    catchRate: 255,
    baseStats: { hp: 36, atk: 44, def: 35, spd: 58 },
    moves: ['quick-strike', 'iron-headbutt', 'feral-bite', 'mud-flail'],
    description: 'An ordinary long-eared hare of the first roads — the animal before the story.',
  },
  'jackalope': {
    id: 'jackalope',
    name: 'Jackalope',
    stage: 'final',
    line: "The Hare's Story",
    evolvesFrom: 'hare',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal'],
    catchRate: 120,
    baseStats: { hp: 64, atk: 76, def: 58, spd: 95 },
    moves: ['quick-strike', 'iron-headbutt', 'feral-bite', 'hoof-quake'],
    description: 'The hare of the tall tales: antlered, impossible to corner, and too fast to argue with.',
  },
  'rat': {
    id: 'rat',
    name: 'Rat',
    stage: 'base',
    line: 'The Rat',
    evolvesFrom: null,
    evolvesTo: 'plague-rat',
    evolveLevel: 15,
    types: ['Normal', 'Poison'],
    catchRate: 255,
    baseStats: { hp: 34, atk: 46, def: 34, spd: 54 },
    moves: ['quick-strike', 'feral-bite', 'blight-fang', 'mire-spit'],
    description: 'Just a rat, the most successful monster in the world, living in every wall ever built.',
  },
  'plague-rat': {
    id: 'plague-rat',
    name: 'Plague Rat',
    stage: 'mid',
    line: 'The Rat',
    evolvesFrom: 'rat',
    evolvesTo: 'the-rat-king',
    evolveLevel: 45,
    types: ['Normal', 'Poison'],
    catchRate: 127,
    baseStats: { hp: 56, atk: 68, def: 52, spd: 72 },
    moves: ['quick-strike', 'feral-bite', 'blight-fang', 'mire-spit'],
    description: 'Fat on bad years, whose fleas carry the sickness from town to town.',
  },
  'the-rat-king': {
    id: 'the-rat-king',
    name: 'The Rat King',
    stage: 'final',
    line: 'The Rat',
    evolvesFrom: 'plague-rat',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal', 'Poison'],
    catchRate: 60,
    baseStats: { hp: 82, atk: 88, def: 74, spd: 78 },
    moves: ['iron-headbutt', 'feral-bite', 'blight-fang', 'mire-spit'],
    description: 'A knot of rats whose tails grew together into one crowned, many-bodied thing that thinks with twenty brains and is an omen of the worst year of your life.',
  },
  'gob': {
    id: 'gob',
    name: 'Gob',
    stage: 'base',
    line: 'The Goblin Line',
    evolvesFrom: null,
    evolvesTo: 'goblin',
    evolveLevel: 15,
    types: ['Normal'],
    catchRate: 235,
    baseStats: { hp: 38, atk: 45, def: 38, spd: 48 },
    moves: ['quick-strike', 'feral-bite', 'pebble-pelting', 'mud-flail'],
    description: 'A grubby little creature that lives in walls and steals one sock at a time.',
  },
  'goblin': {
    id: 'goblin',
    name: 'Goblin',
    stage: 'mid',
    line: 'The Goblin Line',
    evolvesFrom: 'gob',
    evolvesTo: 'hobgoblin',
    evolveLevel: 45,
    types: ['Normal'],
    catchRate: 120,
    baseStats: { hp: 58, atk: 66, def: 54, spd: 66 },
    moves: ['quick-strike', 'iron-headbutt', 'pebble-pelting', 'hoof-quake'],
    description: 'The Goblin proper: mine-haunting, tool-breaking, giggling in the dark at things that are not jokes.',
  },
  'hobgoblin': {
    id: 'hobgoblin',
    name: 'Hobgoblin',
    stage: 'final',
    line: 'The Goblin Line',
    evolvesFrom: 'goblin',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal'],
    catchRate: 60,
    baseStats: { hp: 84, atk: 88, def: 78, spd: 70 },
    moves: ['iron-headbutt', 'feral-bite', 'quarry-hurl', 'hoof-quake'],
    description: 'The big one, the one the others stand up straight for, who has taken charge of the whole warren and runs it like a small, filthy kingdom.',
  },
  'raven': {
    id: 'raven',
    name: 'Raven',
    stage: 'base',
    line: 'The Raven',
    evolvesFrom: null,
    evolvesTo: 'elder-raven',
    evolveLevel: 15,
    types: ['Normal', 'Flying'],
    catchRate: 225,
    baseStats: { hp: 38, atk: 46, def: 36, spd: 56 },
    moves: ['quick-strike', 'wing-gust', 'screech-dive', 'feral-bite'],
    description: 'A common black raven, clever and watching, who collects bright things and secrets.',
  },
  'elder-raven': {
    id: 'elder-raven',
    name: 'Elder Raven',
    stage: 'final',
    line: 'The Raven',
    evolvesFrom: 'raven',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal', 'Flying'],
    catchRate: 90,
    baseStats: { hp: 70, atk: 78, def: 64, spd: 88 },
    moves: ['iron-headbutt', 'wing-gust', 'screech-dive', 'grave-chill'],
    description: 'An ancient raven who has watched a hundred years of roads and remembers every traveler on them.',
  },
  'cockerel': {
    id: 'cockerel',
    name: 'Cockerel',
    stage: 'base',
    line: 'The Egg Nobody Checked',
    evolvesFrom: null,
    evolvesTo: 'cockatrice',
    evolveLevel: 15,
    types: ['Normal'],
    catchRate: 255,
    baseStats: { hp: 28, atk: 24, def: 26, spd: 42 },
    moves: ['squeak-crow', 'quick-strike', 'wing-gust', 'mud-flail'],
    description: 'A scruffy little rooster chick whose crow comes out cracked and squeaking, when it comes out at all. Nobody checks what kind of egg it hatched from. They should.',
  },
  'cockatrice': {
    id: 'cockatrice',
    name: 'Cockatrice',
    stage: 'final',
    line: 'The Egg Nobody Checked',
    evolvesFrom: 'cockerel',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Poison', 'Flying'],
    catchRate: 45,
    baseStats: { hp: 80, atk: 96, def: 72, spd: 92 },
    moves: ['screech-dive', 'blight-fang', 'mire-spit', 'dread-bleat'],
    description: 'In the stories, a rooster egg hatched by a serpent makes a Cockatrice: a serpent-bodied rooster whose crow kills, whose breath withers the crops, and whose gaze turns the living to stone.',
  },
  'kid': {
    id: 'kid',
    name: 'Kid',
    stage: 'base',
    line: 'The Goat',
    evolvesFrom: null,
    evolvesTo: 'scapegoat',
    evolveLevel: 15,
    types: ['Normal', 'Ghost'],
    catchRate: 200,
    baseStats: { hp: 42, atk: 44, def: 42, spd: 48 },
    moves: ['quick-strike', 'iron-headbutt', 'grave-chill', 'dread-bleat'],
    description: 'A bouncy little goat who eats the washing and headbutts the world hello.',
  },
  'scapegoat': {
    id: 'scapegoat',
    name: 'Scapegoat',
    stage: 'final',
    line: 'The Goat',
    evolvesFrom: 'kid',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal', 'Ghost'],
    catchRate: 75,
    baseStats: { hp: 78, atk: 74, def: 82, spd: 66 },
    moves: ['iron-headbutt', 'grave-chill', 'dread-bleat', 'hoof-quake'],
    description: 'The goat the old villages loaded with all their sins, in ceremony, and drove into the desert to carry them away. He carries them still.',
  },
  'pip': {
    id: 'pip',
    name: 'Pip',
    stage: 'base',
    line: 'The Bat',
    evolvesFrom: null,
    evolvesTo: 'leatherwing',
    evolveLevel: 15,
    types: ['Flying'],
    catchRate: 220,
    baseStats: { hp: 36, atk: 42, def: 34, spd: 62 },
    moves: ['wing-gust', 'feral-bite', 'screech-dive', 'dread-bleat'],
    description: 'A little cave bat no bigger than a mouse with wings, who navigates by shouting and listening to the walls answer.',
  },
  'leatherwing': {
    id: 'leatherwing',
    name: 'Leatherwing',
    stage: 'final',
    line: 'The Bat',
    evolvesFrom: 'pip',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Flying'],
    catchRate: 90,
    baseStats: { hp: 72, atk: 78, def: 64, spd: 94 },
    moves: ['wing-gust', 'feral-bite', 'screech-dive', 'blight-fang'],
    description: 'The old folk name for a bat, grown great: a leather-winged night hunter the size of a hawk, who has heard everything ever said in the dark.',
  },
  'shoat': {
    id: 'shoat',
    name: 'Shoat',
    stage: 'base',
    line: 'The Hog',
    evolvesFrom: null,
    evolvesTo: 'razorback',
    evolveLevel: 15,
    types: ['Normal', 'Ground'],
    catchRate: 190,
    baseStats: { hp: 48, atk: 52, def: 46, spd: 40 },
    moves: ['quick-strike', 'iron-headbutt', 'mud-flail', 'hoof-quake'],
    description: 'A bristly little pig with more confidence than mass.',
  },
  'razorback': {
    id: 'razorback',
    name: 'Razorback',
    stage: 'final',
    line: 'The Hog',
    evolvesFrom: 'shoat',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Normal', 'Ground'],
    catchRate: 75,
    baseStats: { hp: 86, atk: 90, def: 82, spd: 62 },
    moves: ['iron-headbutt', 'feral-bite', 'mud-flail', 'hoof-quake'],
    description: 'The wild hog of the southern woods, shoulders high as a fence rail, hide like boiled leather, who fears nothing that walks.',
  },

  // Stonebridge Warden (Ossian Grey) Rock species & evolution lines
  'clay-figure': {
    id: 'clay-figure',
    name: 'Clay Figure',
    stage: 'base',
    line: 'The Stone Servant',
    evolvesFrom: null,
    evolvesTo: 'stone-golem',
    evolveLevel: 15,
    types: ['Rock'],
    catchRate: 180,
    baseStats: { hp: 48, atk: 50, def: 66, spd: 25 },
    moves: ['pebble-pelting', 'quarry-hurl', 'mud-flail', 'iron-headbutt'],
    description: 'A lumpy little man of river clay, made to serve, waiting for instructions it half understands.',
  },
  'stone-golem': {
    id: 'stone-golem',
    name: 'Stone Golem',
    stage: 'final',
    line: 'The Stone Servant',
    evolvesFrom: 'clay-figure',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Rock'],
    catchRate: 60,
    baseStats: { hp: 86, atk: 88, def: 104, spd: 32 },
    moves: ['pebble-pelting', 'quarry-hurl', 'stone-crush', 'hoof-quake'],
    description: 'The golem of the old stories: stone, tireless, and obedient to the word written for it — exactly that word, no other.',
  },
  'trollkin': {
    id: 'trollkin',
    name: 'Trollkin',
    stage: 'base',
    line: 'The Troll',
    evolvesFrom: null,
    evolvesTo: 'troll',
    evolveLevel: 15,
    types: ['Rock', 'Ground'],
    catchRate: 150,
    baseStats: { hp: 54, atk: 56, def: 64, spd: 30 },
    moves: ['pebble-pelting', 'mud-flail', 'quarry-hurl', 'hoof-quake'],
    description: 'A lumpy stone-skinned child sitting under a bridge, collecting pebbles and tolls of one button each. The toll is one button.',
  },
  'troll': {
    id: 'troll',
    name: 'Troll',
    stage: 'final',
    line: 'The Troll',
    evolvesFrom: 'trollkin',
    evolvesTo: null,
    evolveLevel: null,
    types: ['Rock', 'Ground'],
    catchRate: 45,
    baseStats: { hp: 92, atk: 96, def: 94, spd: 42 },
    moves: ['quarry-hurl', 'stone-crush', 'hoof-quake', 'iron-headbutt'],
    description: 'A hulking troll caught by dawn light at the frame edge, already half stone, one arm still raised to argue.',
  },
  'gargoyle': {
    id: 'gargoyle',
    name: 'Gargoyle',
    stage: 'standalone',
    line: null,
    evolvesFrom: null,
    evolvesTo: null,
    evolveLevel: null,
    types: ['Rock', 'Flying'],
    catchRate: 75,
    baseStats: { hp: 62, atk: 64, def: 72, spd: 58 },
    moves: ['pebble-pelting', 'wing-gust', 'quarry-hurl', 'stone-crush'],
    description: 'A stone watcher from the cathedral roofs, patient as the rain it channels, who steps down only when the town below is threatened.',
  },
};

function createRng(seed = Date.now()) {
  let s = seed >>> 0;
  return {
    next() {
      s = (1664525 * s + 1013904223) >>> 0;
      return s / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
  };
}

function getSpecies(speciesId) {
  return SLICE_SPECIES[speciesId] || null;
}

function listAllSpecies() {
  return Object.values(SLICE_SPECIES);
}

function calcStats(speciesOrId, level) {
  const sp = typeof speciesOrId === 'string' ? getSpecies(speciesOrId) : speciesOrId;
  const base = sp?.baseStats || { hp: 40, atk: 45, def: 40, spd: 45 };
  const lv = Math.max(1, Math.min(100, Number(level) || 1));
  return {
    maxHp: Math.floor((base.hp * 2 * lv) / 100) + lv + 10,
    atk: Math.floor((base.atk * 2 * lv) / 100) + 5,
    def: Math.floor((base.def * 2 * lv) / 100) + 5,
    spd: Math.floor((base.spd * 2 * lv) / 100) + 5,
  };
}

function getMaxHp(monster) {
  return calcStats(monster.speciesId, monster.level).maxHp;
}

function getMovesForMonster(monster) {
  const sp = getSpecies(monster.speciesId);
  const moveIds = sp?.moves || ['quick-strike'];
  return moveIds.map((id) => MOVES[id]).filter(Boolean);
}

// Mirrors engine/math.js: total cumulative XP to reach `level` under a
// Gen 1 growth curve. Accepts (level) or (level, curveName | species |
// speciesId | monster); stub species carry no curve, so they resolve to
// medium_fast exactly as this stub has always computed it.
function xpForLevel(level, curveOrSpecies = 'medium_fast') {
  const n = Math.max(1, Math.min(100, Math.floor(Number(level) || 1)));
  if (n <= 1) return 0;
  let curve = 'medium_fast';
  if (typeof curveOrSpecies === 'string') {
    if (['fast', 'medium_fast', 'medium_slow', 'slow'].includes(curveOrSpecies)) {
      curve = curveOrSpecies;
    } else {
      curve = getSpecies(curveOrSpecies)?.xpCurve || 'medium_fast';
    }
  } else if (curveOrSpecies && typeof curveOrSpecies === 'object') {
    if (curveOrSpecies.xpCurve) curve = curveOrSpecies.xpCurve;
    else if (curveOrSpecies.speciesId) {
      curve = getSpecies(curveOrSpecies.speciesId)?.xpCurve || 'medium_fast';
    }
  }
  const n2 = n * n;
  const n3 = n2 * n;
  switch (curve) {
    case 'fast':
      return Math.floor((4 * n3) / 5);
    case 'medium_slow':
      return Math.max(0, Math.floor((6 * n3) / 5 - 15 * n2 + 100 * n - 140));
    case 'slow':
      return Math.floor((5 * n3) / 4);
    default:
      return n3;
  }
}

function xpToNextLevel(monster) {
  if (!monster) return 0;
  const level = Math.max(1, Math.min(100, Math.floor(Number(monster.level) || 1)));
  if (level >= 100) return 0;
  const currentXp = Number.isFinite(monster.xp) ? monster.xp : xpForLevel(level, monster);
  return Math.max(0, xpForLevel(level + 1, monster) - currentXp);
}

// Same contract as engine/state.js normalizeNickname.
const MAX_NICKNAME_LENGTH = 16;

function normalizeNickname(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NICKNAME_LENGTH)
    .trim();
  return cleaned ? cleaned : null;
}

function createMonster(speciesId, level = 5, sealTier = 'clay') {
  const lv = Math.max(1, Math.min(100, Math.floor(Number(level) || 1)));
  const stats = calcStats(speciesId, lv);
  return {
    speciesId,
    level: lv,
    xp: xpForLevel(lv),
    hp: stats.maxHp,
    status: null,
    sealTier,
  };
}

function markSeen(state, speciesId) {
  if (!state.bestiary) state.bestiary = { seen: {}, sealed: {} };
  state.bestiary.seen[speciesId] = (state.bestiary.seen[speciesId] || 0) + 1;
}

function markSealed(state, speciesId) {
  markSeen(state, speciesId);
  state.bestiary.sealed[speciesId] = (state.bestiary.sealed[speciesId] || 0) + 1;
}

function awardXp(state, monster, amount) {
  const events = [];
  const sp = getSpecies(monster.speciesId);
  const speciesName = sp ? sp.name : monster.speciesId;
  const name =
    typeof monster.nickname === 'string' && monster.nickname.trim()
      ? monster.nickname.trim()
      : speciesName;
  monster.xp = (monster.xp || xpForLevel(monster.level)) + amount;
  events.push({ type: 'xp', text: `${name} gains ${amount} experience.` });

  while (monster.level < 100 && monster.xp >= xpForLevel(monster.level + 1)) {
    const oldMax = getMaxHp(monster);
    monster.level += 1;
    const newMax = getMaxHp(monster);
    monster.hp = Math.min(newMax, monster.hp + Math.max(1, newMax - oldMax));
    events.push({
      type: 'level_up',
      text: `${name} rises to Level ${monster.level}!`,
    });

    const curSp = getSpecies(monster.speciesId);
    if (curSp && curSp.evolvesTo && curSp.evolveLevel && monster.level >= curSp.evolveLevel) {
      const nextSp = getSpecies(curSp.evolvesTo);
      if (nextSp) {
        const oldName = curSp.name;
        const preMax = getMaxHp(monster);
        monster.speciesId = nextSp.id;
        const postMax = getMaxHp(monster);
        monster.hp = Math.min(postMax, monster.hp + Math.max(0, postMax - preMax));
        markSealed(state, nextSp.id);
        events.push({
          type: 'level_up',
          text:
            typeof monster.nickname === 'string' && monster.nickname.trim()
              ? `${monster.nickname.trim()} transforms in a flare of binding light — ${oldName} becomes ${nextSp.name}!`
              : `${oldName} transforms in a flare of binding light and becomes ${nextSp.name}!`,
        });
      }
    }
  }
  return events;
}

function createInitialState(playerName = 'Alden') {
  return {
    player: {
      name: (playerName || 'Alden').trim() || 'Alden',
      coin: 100,
      location: 'hollowbrook',
      badges: {
        crests: [],
        pages: [],
      },
    },
    party: [],
    storage: [],
    seals: {
      clay: 0,
      iron: 0,
      silver: 0,
      sovereign: 0,
    },
    items: {
      draught: 0,
    },
    bestiary: {
      seen: {},
      sealed: {},
    },
    flags: {
      hasStarter: false,
      hasBestiary: false,
      roadStep: 0,
      lastSafeTown: 'hollowbrook',
      wardenStonebridgeDefeated: false,
    },
  };
}

function healParty(state) {
  for (const mon of state.party) {
    mon.hp = getMaxHp(mon);
    mon.status = null;
  }
}

function saveState(state, storage = globalThis.localStorage) {
  if (!storage) return false;
  try {
    storage.setItem(SAVE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function loadState(storage = globalThis.localStorage) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.player || !Array.isArray(parsed.party)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function hasSave(storage = globalThis.localStorage) {
  return loadState(storage) !== null;
}

function deleteSave(storage = globalThis.localStorage) {
  if (!storage) return false;
  try {
    storage.removeItem(SAVE_KEY);
    return true;
  } catch {
    return false;
  }
}

function serializeState(state) {
  return JSON.stringify(state);
}

function narrate(type, text) {
  return { type, text };
}

__exports.SAVE_KEY = SAVE_KEY;
__exports.MOVES = MOVES;
__exports.SLICE_SPECIES = SLICE_SPECIES;
__exports.createRng = createRng;
__exports.getSpecies = getSpecies;
__exports.listAllSpecies = listAllSpecies;
__exports.calcStats = calcStats;
__exports.getMaxHp = getMaxHp;
__exports.getMovesForMonster = getMovesForMonster;
__exports.xpForLevel = xpForLevel;
__exports.xpToNextLevel = xpToNextLevel;
__exports.MAX_NICKNAME_LENGTH = MAX_NICKNAME_LENGTH;
__exports.normalizeNickname = normalizeNickname;
__exports.createMonster = createMonster;
__exports.markSeen = markSeen;
__exports.markSealed = markSealed;
__exports.awardXp = awardXp;
__exports.createInitialState = createInitialState;
__exports.healParty = healParty;
__exports.saveState = saveState;
__exports.loadState = loadState;
__exports.hasSave = hasSave;
__exports.deleteSave = deleteSave;
__exports.serializeState = serializeState;
__exports.narrate = narrate;

});

__define("ui/stubs/world-stub.js", function (__exports, __require, __dynImport) {
// PLAN.md-compliant World Adapter Stub (used when ../world/ is absent or incomplete).
// Covers the proof slice: Hollowbrook, Royal Bestiarist's Lodge, The Miller's Road (Z1), Stonebridge.

const STARTER_IDS = ['sprig', 'cindernewt', 'merecolt'];

const ROAD_LENGTH = 6; // Strides between Hollowbrook and Stonebridge

// Exact Z1 table from ../game/encounters.json (step_rate_per_256 = 25, weights sum to 256)
const Z1_MILLERS_ROAD = {
  id: 'millers-road',
  name: "The Miller's Road",
  stepRatePer256: 25,
  slots: [
    { speciesId: 'hare', level: 5, weight: 51 },
    { speciesId: 'rat', level: 5, weight: 51 },
    { speciesId: 'gob', level: 6, weight: 39 },
    { speciesId: 'raven', level: 7, weight: 25 },
    { speciesId: 'shoat', level: 10, weight: 25 },
    { speciesId: 'cockerel', level: 9, weight: 25 },
    { speciesId: 'rat', level: 11, weight: 13 },
    { speciesId: 'kid', level: 13, weight: 13 },
    { speciesId: 'jackalope', level: 15, weight: 11 },
    { speciesId: 'goblin', level: 17, weight: 3 },
  ],
};

// Nick's prices for Hollowbrook's village stall (Dec 26, 2026).
const HOLLOWBROOK_MARKET = [
  {
    id: 'clay',
    kind: 'seal',
    name: 'Clay Seal',
    price: 25,
    description: 'A humble baked-clay binding disc sold from a cottage stall in Hollowbrook.',
  },
  {
    id: 'draught',
    kind: 'item',
    name: 'Draught',
    price: 15,
    description: 'A stoppered herbal draught that restores 20 health to a wounded monster.',
  },
];

// Note: Market descriptions NEVER mention any hidden catch-rate quirks.
const STONEBRIDGE_MARKET = [
  {
    id: 'clay',
    kind: 'seal',
    name: 'Clay Seal',
    price: 40,
    description: 'An engraved clay disc used by tamers to bind wild monsters.',
  },
  {
    id: 'iron',
    kind: 'seal',
    name: 'Iron Seal',
    price: 100,
    description: 'A sturdy engraved iron disc forged for stronger wild monsters.',
  },
  {
    id: 'silver',
    kind: 'seal',
    name: 'Silver Seal',
    price: 200,
    description: 'A finely inscribed silver disc sold for the hardest hunts.',
  },
  {
    id: 'draught',
    kind: 'item',
    name: 'Draught',
    price: 50,
    description: 'A bitter apothecary draught that restores 25 health to an injured monster.',
  },
];

const WARDEN_OSSIAN_GREY = {
  id: 'ossian-grey',
  name: 'Warden Ossian Grey',
  title: 'Warden of the North Wall',
  town: 'stonebridge',
  crestId: 'stonebridge-crest',
  crestName: 'Crest of the North Wall',
  pageId: 'first-binding-page',
  pageName: 'First Binding Page',
  rewardCoin: 250,
  intro:
    'Warden Ossian Grey rises from his stone chair and taps three heavy seals against his gauntlet. "Hollowbrook sent a child to keep the wall? Show me whether your seals hold when the stone pushes back."',
  outro:
    'Warden Ossian Grey lowers his hand and nods once. "Your binding holds. Take the Crest of the North Wall and the First Binding Page — Hollowbrook may yet stand if the other wardens hear what I just saw."',
  team: [
    { speciesId: 'clay-figure', level: 18 },
    { speciesId: 'trollkin', level: 19 },
    { speciesId: 'gargoyle', level: 19 },
  ],
};

const LOCATIONS = {
  hollowbrook: {
    id: 'hollowbrook',
    name: 'Hollowbrook',
    safe: true,
    description:
      'You stand in Hollowbrook, a small unwalled village tucked beneath the dark hills. Smoke curls from thatched roofs while the wind brings the smell of pine and damp earth from the north road.',
  },
  lodge: {
    id: 'lodge',
    name: "The Royal Bestiarist's Lodge",
    safe: true,
    description:
      'Inside the Royal Bestiarist\'s Lodge, tall shelves groan under iron-clasped folios and drying herbs. On the oak table rest three warm seals.',
  },
  'millers-road': {
    id: 'millers-road',
    name: "The Miller's Road",
    safe: false,
    description:
      'You walk along the Miller\'s Road, where tall roadside grass rustles beside cart ruts and the stone battlements of Stonebridge wait to the north.',
  },
  'bramble-farm': {
    id: 'bramble-farm',
    name: 'Bramble Farm',
    safe: true,
    description:
      'Bramble Farm is a small tenant farm west of the road, where cabbage rows and bean poles run down to a hawthorn hedge.',
  },
  stonebridge: {
    id: 'stonebridge',
    name: 'Stonebridge',
    safe: true,
    description:
      'You stand inside the grey walls of Stonebridge, where the King\'s peace holds. Bells toll from the Healer\'s Hall, merchants call across the Market Square, and Warden Ossian Grey keeps court in the Warden\'s Hall.',
  },
};

function getLocation(locationId) {
  return LOCATIONS[locationId] || LOCATIONS.hollowbrook;
}

function chooseStarter(state, engine, speciesId) {
  const events = [];
  if (state.flags.hasStarter) {
    events.push({ type: 'narration', text: 'The Royal Bestiarist smiles and tells you to care well for the partner already at your belt.' });
    return { ok: false, events };
  }
  if (!STARTER_IDS.includes(speciesId)) {
    events.push({ type: 'error', text: 'That seal is not among the three resting on the Bestiarist table.' });
    return { ok: false, events };
  }
  const sp = engine.getSpecies(speciesId);
  const starter = engine.createMonster(speciesId, 5, 'clay');
  state.party.push(starter);
  engine.markSealed(state, speciesId);
  state.flags.hasStarter = true;
  state.flags.hasBestiary = true;
  state.seals.clay += 5;
  state.seals.clay += 1; // The Bestiarist's free lesson Seal (Dec 26, 2026).
  state.items.draught += 2;

  events.push({
    type: 'reward',
    text: `You lift the warm seal of ${sp.name}, and it settles comfortably against your palm.`,
  });
  events.push({
    type: 'narration',
    text: `The Royal Bestiarist hands you a leather-bound Bestiary, five Clay Seals, and two Draughts. "Walk the Miller's Road north to Stonebridge, earn Warden Ossian Grey's crest and binding page, and fill these blank leaves as you go."`,
  });
  events.push({
    type: 'tutorial',
    text: 'Then he presses one more Clay Seal into your palm and tells you this one is a free teaching gift, given so that you may learn the binding craft by doing it.',
  });
  events.push({
    type: 'tutorial',
    text: 'He bids you first weaken a wild monster in battle and bring its health low, and only then throw your Seal at it.',
  });
  events.push({
    type: 'tutorial',
    text: 'A monster worn down and weary is far easier to bind than one still fresh and full of fight, he explains with a knowing tap of his finger.',
  });
  events.push({
    type: 'tutorial',
    text: 'Once the Seal closes and holds, the monster is truly yours, and it will take its place in your party at your side.',
  });
  return { ok: true, events };
}

function restAtHome(state, engine) {
  engine.healParty(state);
  state.flags.lastSafeTown = 'hollowbrook';
  return {
    ok: true,
    events: [
      {
        type: 'heal',
        text: 'You rest beside the hearth at home until dawn, and every sealed monster in your party wakes at full strength.',
      },
    ],
  };
}

function visitHealer(state, engine, townId) {
  // Nick's design (Dec 26, 2026): Stonebridge's hall charges a flat ten-coin
  // fee for deliberate healing; Hollowbrook healing stays free. The whiteout
  // rescue in the battle stub heals on its own path and is never charged.
  if (townId === 'stonebridge') {
    const needsHealing = state.party.some((m) => m.hp < engine.getMaxHp(m) || m.status);
    if (needsHealing && state.player.coin < 10) {
      // Charity rule (mirrors world/world.js): a belt with every monster
      // fallen is never turned away, or the save would be bricked.
      if (state.party.length > 0 && state.party.every((m) => m.hp <= 0)) {
        engine.healParty(state);
        state.flags.lastSafeTown = 'stonebridge';
        return {
          ok: true,
          events: [
            {
              type: 'heal',
              text: "The attendants of Stonebridge's Healer's Hall look upon your belt, where every monster lies fallen, and they wave your purse aside and tend your monsters back to full health for nothing, for the hall takes no coin from a tamer whose partners cannot stand.",
            },
          ],
        };
      }
      return {
        ok: false,
        events: [
          {
            type: 'heal',
            text: "The attendants of Stonebridge's Healer's Hall shake their heads kindly and explain that the hall cannot tend your party for free, for its candles, herbs, and bandages must all be bought, and the fee is ten coin.",
          },
          {
            type: 'heal',
            text: 'They urge you to carry your monsters home to Hollowbrook instead, where your own hearth and the village healer will always take you in at no charge.',
          },
        ],
      };
    }
    engine.healParty(state);
    state.flags.lastSafeTown = 'stonebridge';
    if (needsHealing) {
      state.player.coin -= 10;
      return {
        ok: true,
        events: [
          {
            type: 'heal',
            text: `The attendants of Stonebridge's Healer's Hall tend your Seals and restore every monster in your party to full health, and you pay the hall's fee of ten coin, leaving ${state.player.coin} coin in your purse.`,
          },
        ],
      };
    }
    return {
      ok: true,
      events: [
        {
          type: 'heal',
          text: "The attendants of Stonebridge's Healer's Hall check your Seals and find your entire party already hale, so they ask no fee at all.",
        },
      ],
    };
  }
  engine.healParty(state);
  state.flags.lastSafeTown = 'hollowbrook';
  return {
    ok: true,
    events: [
      {
        type: 'heal',
        text: 'At the Hollowbrook village healer, the attendant tends your seals without asking a coin, restoring every monster in your party to full health.',
      },
    ],
  };
}

function enterLodge(state) {
  state.player.location = 'lodge';
  const events = [{ type: 'narration', text: LOCATIONS.lodge.description }];
  if (!state.flags.hasStarter) {
    events.push({
      type: 'narration',
      text: 'The Royal Bestiarist beckons you forward. "Choose your first companion: Sprig of the green wood, Cindernewt of the warm ash, or Merecolt of the shallow brook."',
    });
  } else {
    events.push({
      type: 'narration',
      text: 'The Royal Bestiarist inspects your Bestiary and nods approvingly at your progress.',
    });
  }
  return { ok: true, events };
}

function enterTown(state, townId) {
  const loc = LOCATIONS[townId] || LOCATIONS.hollowbrook;
  state.player.location = loc.id;
  if (loc.safe && (loc.id === 'hollowbrook' || loc.id === 'stonebridge')) {
    state.flags.lastSafeTown = loc.id;
  }
  if (loc.id === 'hollowbrook') state.flags.roadStep = 0;
  if (loc.id === 'stonebridge') state.flags.roadStep = ROAD_LENGTH;
  return {
    ok: true,
    events: [{ type: 'narration', text: loc.description }],
  };
}

function rollZ1Slot(rng) {
  let roll = Math.floor(rng.next() * 256);
  for (const slot of Z1_MILLERS_ROAD.slots) {
    roll -= slot.weight;
    if (roll < 0) return { speciesId: slot.speciesId, level: slot.level };
  }
  const last = Z1_MILLERS_ROAD.slots[Z1_MILLERS_ROAD.slots.length - 1];
  return { speciesId: last.speciesId, level: last.level };
}

// Each stride checks 3 paces at exact Gen 1 25/256 rate (~26.5% per stride)
function checkRoadEncounter(rng, paces = 3) {
  for (let i = 0; i < paces; i++) {
    if (Math.floor(rng.next() * 256) < Z1_MILLERS_ROAD.stepRatePer256) {
      return rollZ1Slot(rng);
    }
  }
  return null;
}

function walkRoad(state, direction, rng) {
  const events = [];
  if (!state.flags.hasStarter || state.party.length === 0) {
    events.push({
      type: 'narration',
      text: 'The village watch stops you at the northern stile. "Do not walk the Miller\'s Road unarmed — visit the Royal Bestiarist\'s Lodge first to claim your partner."',
    });
    return { moved: false, encounter: null, arrivedTown: null, events };
  }

  // Entering road from Hollowbrook or the Royal Bestiarist's Lodge
  if (state.player.location === 'hollowbrook' || state.player.location === 'lodge') {
    state.player.location = 'millers-road';
    state.flags.roadStep = 1;
    events.push({
      type: 'narration',
      text: `You leave the quiet lane of Hollowbrook and step onto the Miller's Road, milepost 1 of ${ROAD_LENGTH} toward Stonebridge.`,
    });
    const encounter = checkRoadEncounter(rng, 3);
    return { moved: true, encounter, arrivedTown: null, events };
  }

  if (state.player.location === 'stonebridge') {
    state.player.location = 'millers-road';
    state.flags.roadStep = ROAD_LENGTH - 1;
    events.push({
      type: 'narration',
      text: `You pass out through the south gate of Stonebridge onto the Miller's Road, milepost ${state.flags.roadStep} of ${ROAD_LENGTH}.`,
    });
    const encounter = checkRoadEncounter(rng, 3);
    return { moved: true, encounter, arrivedTown: null, events };
  }

  // Already on the road
  if (direction === 'patrol') {
    const encounter = rollZ1Slot(rng);
    events.push({
      type: 'narration',
      text: 'You step into the swaying roadside reeds, listening for movement in the brush.',
    });
    return { moved: true, encounter, arrivedTown: null, events };
  }

  if (direction === 'north') {
    const nextStep = (state.flags.roadStep || 0) + 1;
    if (nextStep >= ROAD_LENGTH) {
      state.flags.roadStep = ROAD_LENGTH;
      state.player.location = 'stonebridge';
      try { if (window.__countMilestone) window.__countMilestone('sealbound-stonebridge'); } catch (e) {}
      state.flags.lastSafeTown = 'stonebridge';
      events.push({
        type: 'narration',
        text: 'The cobblestones widen beneath your boots as you pass beneath the iron portcullis into Stonebridge.',
      });
      events.push({ type: 'narration', text: LOCATIONS.stonebridge.description });
      return { moved: true, encounter: null, arrivedTown: 'stonebridge', events };
    }
    state.flags.roadStep = nextStep;
    events.push({
      type: 'narration',
      text: `You press north along the Miller's Road, passing milepost ${nextStep} of ${ROAD_LENGTH} with Stonebridge's watchtower growing clearer ahead.`,
    });
    const encounter = checkRoadEncounter(rng, 3);
    return { moved: true, encounter, arrivedTown: null, events };
  }

  // direction === 'south'
  const prevStep = (state.flags.roadStep || 1) - 1;
  if (prevStep <= 0) {
    state.flags.roadStep = 0;
    state.player.location = 'hollowbrook';
    state.flags.lastSafeTown = 'hollowbrook';
    events.push({
      type: 'narration',
      text: 'The tall grass gives way to familiar fences as you return home to Hollowbrook.',
    });
    events.push({ type: 'narration', text: LOCATIONS.hollowbrook.description });
    return { moved: true, encounter: null, arrivedTown: 'hollowbrook', events };
  }
  state.flags.roadStep = prevStep;
  events.push({
    type: 'narration',
    text: `You turn south along the Miller's Road, passing milepost ${prevStep} of ${ROAD_LENGTH} back toward Hollowbrook.`,
  });
  const encounter = checkRoadEncounter(rng, 3);
  return { moved: true, encounter, arrivedTown: null, events };
}

function buyFromMarket(state, itemId) {
  const catalog = state.player.location === 'hollowbrook' ? HOLLOWBROOK_MARKET : STONEBRIDGE_MARKET;
  const item = catalog.find((entry) => entry.id === itemId);
  if (!item) {
    return { ok: false, events: [{ type: 'error', text: 'The merchant shakes his head; no such ware sits on his stall.' }] };
  }
  if (state.player.coin < item.price) {
    return {
      ok: false,
      events: [
        {
          type: 'error',
          text: `You count your purse, but ${item.name} costs ${item.price} coin and you carry only ${state.player.coin}.`,
        },
      ],
    };
  }
  state.player.coin -= item.price;
  if (item.kind === 'seal') {
    state.seals[item.id] = (state.seals[item.id] || 0) + 1;
  } else {
    state.items[item.id] = (state.items[item.id] || 0) + 1;
  }
  return {
    ok: true,
    events: [
      {
        type: 'reward',
        text: `You pay ${item.price} coin and stow one ${item.name} in your satchel, leaving ${state.player.coin} coin in your purse.`,
      },
    ],
  };
}

function swapWithStorage(state, engine, partyIndex, storageIndex) {
  if (!LOCATIONS[state.player.location]?.safe) {
    return {
      ok: false,
      events: [{ type: 'error', text: 'You may only swap stored seals inside a safe town.' }],
    };
  }
  if (storageIndex < 0 || storageIndex >= state.storage.length) {
    return { ok: false, events: [{ type: 'error', text: 'There is no stored seal in that vault slot.' }] };
  }

  // If party has room (<6) and partyIndex === -1, withdraw directly
  if (partyIndex === -1 && state.party.length < 6) {
    const [withdrawn] = state.storage.splice(storageIndex, 1);
    state.party.push(withdrawn);
    const sp = engine.getSpecies(withdrawn.speciesId);
    return {
      ok: true,
      events: [{ type: 'narration', text: `You clip ${sp?.name || withdrawn.speciesId}'s seal onto your belt from storage.` }],
    };
  }

  if (partyIndex < 0 || partyIndex >= state.party.length) {
    return { ok: false, events: [{ type: 'error', text: 'Choose a valid party seal to exchange.' }] };
  }

  const outMon = state.party[partyIndex];
  const inMon = state.storage[storageIndex];
  state.party[partyIndex] = inMon;
  state.storage[storageIndex] = outMon;
  const outName = engine.getSpecies(outMon.speciesId)?.name || outMon.speciesId;
  const inName = engine.getSpecies(inMon.speciesId)?.name || inMon.speciesId;
  return {
    ok: true,
    events: [
      {
        type: 'narration',
        text: `You place ${outName} into the town vault and fasten ${inName}'s seal to your belt.`,
      },
    ],
  };
}

// The Farmer's Rabbit Problem (Nick's design, Dec 26, 2026): five wild Hares
// in a row at levels 9, 9, 9, 9, 15; one-time reward of 100 coin.
const RABBIT_JOB_LEVELS = [9, 9, 9, 9, 15];
const RABBIT_JOB_REWARD = 100;

const RABBIT_PROGRESS_LINES = [
  null,
  'One hare is dealt with, and Farmer Tam calls from the fence that four more still raid his cabbages.',
  'Two hares are dealt with, and Farmer Tam calls that three more still lurk among the green rows.',
  'Three hares are dealt with, and Farmer Tam calls that only two remain hiding in the rows.',
  'Four hares are dealt with, and Farmer Tam warns that the great old buck still waits at the far hedge.',
];

function isRabbitJobCompleted(state) {
  return Boolean(state.flags?.rabbitJobCompleted);
}

function talkToFarmer(state) {
  if (state.player.location !== 'bramble-farm') {
    return { ok: false, events: [{ type: 'error', text: 'Farmer Tam Bramble waits at Bramble Farm, not here.' }] };
  }
  if (state.flags.rabbitJobCompleted) {
    return {
      ok: true,
      events: [
        {
          type: 'narration',
          text: 'Farmer Tam Bramble raises his cap to you and declares that his cabbages have never grown so peaceful as since the day you cleared his fields.',
        },
      ],
    };
  }
  return {
    ok: true,
    events: [
      {
        type: 'narration',
        text: `Farmer Tam Bramble leans on his fence and tells you that five bold hares have taken his cabbage rows for their own, and he offers ${RABBIT_JOB_REWARD} coin to any tamer who drives them all off.`,
      },
    ],
  };
}

function buildRabbitEncounter(state, engine, index) {
  const level = RABBIT_JOB_LEVELS[index];
  const monster = engine.createMonster('hare', level, 'clay');
  engine.markSeen(state, 'hare');
  const text =
    index === RABBIT_JOB_LEVELS.length - 1
      ? `The great old buck himself bursts from the cabbage rows, a wild Hare of level ${level}, scarred and fearless.`
      : `A wild Hare of level ${level} bursts from the cabbage rows of Bramble Farm.`;
  return {
    encounter: {
      kind: 'gauntlet',
      jobId: 'rabbit-problem',
      index,
      total: RABBIT_JOB_LEVELS.length,
      speciesId: 'hare',
      speciesName: 'Hare',
      level,
      monster,
      enemyTeam: [monster],
      battleOptions: {
        canFlee: true,
        canSeal: true,
        isWarden: false,
        zoneId: 'bramble-farm',
        gauntlet: { jobId: 'rabbit-problem', index },
      },
    },
    events: [{ type: 'encounter', text }],
  };
}

function startRabbitJob(state, engine) {
  const events = [];
  if (state.player.location !== 'bramble-farm') {
    events.push({ type: 'error', text: 'Farmer Tam Bramble and his rabbit problem wait at Bramble Farm, not here.' });
    return { ok: false, encounter: null, events };
  }
  if (state.flags.rabbitJobCompleted) {
    events.push({
      type: 'narration',
      text: 'Farmer Tam Bramble raises his cap to you and declares that his cabbages have never grown so peaceful as since the day you cleared his fields.',
    });
    return { ok: false, encounter: null, events };
  }
  if (!state.party.some((m) => m.hp > 0)) {
    events.push({
      type: 'warning',
      text: 'Farmer Tam Bramble shakes his head and tells you to mend your party before facing the hares in his fields.',
    });
    return { ok: false, encounter: null, events };
  }
  state.flags.rabbitJobAccepted = true;
  state.flags.rabbitJobActive = true;
  state.flags.rabbitJobProgress = 0;
  events.push({
    type: 'job',
    text: 'Farmer Tam Bramble wrings his cap in both hands and tells you that five bold hares have taken his cabbage rows for their own, growing fat and fearless on his winter stores.',
  });
  events.push({
    type: 'job',
    text: 'He begs you to drive them off one after another, warning that the last and greatest of them is an old buck who fears neither dog nor fence.',
  });
  const first = buildRabbitEncounter(state, engine, 0);
  events.push(...first.events);
  return { ok: true, encounter: first.encounter, events };
}

function advanceRabbitJob(state, engine, outcome) {
  const events = [];
  if (!state.flags.rabbitJobActive) {
    return { ok: false, done: true, completed: false, encounter: null, events };
  }
  if (outcome === 'dealt') {
    const doneCount = (state.flags.rabbitJobProgress || 0) + 1;
    if (doneCount >= RABBIT_JOB_LEVELS.length) {
      state.flags.rabbitJobActive = false;
      state.flags.rabbitJobProgress = 0;
      state.flags.rabbitJobCompleted = true;
      state.player.coin += RABBIT_JOB_REWARD;
      events.push({
        type: 'job',
        text: 'The last hare is dealt with, and a cheer goes up from the farmhouse door as the cabbage rows stand quiet at last.',
      });
      events.push({
        type: 'coin',
        text: `Farmer Tam Bramble presses ${RABBIT_JOB_REWARD} coin into your hand with tears in his eyes, swearing that Bramble Farm will never forget the tamer who saved its harvest.`,
      });
      return { ok: true, done: true, completed: true, encounter: null, events };
    }
    state.flags.rabbitJobProgress = doneCount;
    events.push({ type: 'job', text: RABBIT_PROGRESS_LINES[doneCount] });
    const next = buildRabbitEncounter(state, engine, doneCount);
    events.push(...next.events);
    return { ok: true, done: false, completed: false, encounter: next.encounter, events };
  }
  state.flags.rabbitJobActive = false;
  state.flags.rabbitJobProgress = 0;
  events.push({
    type: 'job',
    text: 'The remaining hares keep the cabbage rows for now, and the rabbit problem at Bramble Farm waits for another day.',
  });
  events.push({
    type: 'job',
    text: 'Farmer Tam clasps your shoulder and tells you there is no shame in it, for the hares will still be there when you are ready to return.',
  });
  return { ok: true, done: true, completed: false, encounter: null, events };
}

// The Demo Ending — "The First Crest" (parity with ../world/world.js).
// Fires exactly once after the first victory over Warden Ossian Grey; the
// seen flag rides the normal JSON save in state.flags.demoEndingSeen.
function runDemoEnding(state) {
  state.flags = state.flags || {};
  state.player.badges = state.player.badges || { crests: [], pages: [] };
  state.player.badges.crests = state.player.badges.crests || [];
  state.player.badges.pages = state.player.badges.pages || [];

  if (state.flags.demoEndingSeen) {
    return { ok: false, shown: false, alreadySeen: true, events: [] };
  }
  const defeated = Boolean(
    state.flags.wardenStonebridgeDefeated ||
      state.flags.wardenOssianDefeated ||
      state.flags.ossianGreyDefeated ||
      state.player.badges.crests.length > 0
  );
  if (!defeated) {
    return { ok: false, shown: false, alreadySeen: false, events: [] };
  }

  state.flags.demoEndingSeen = true;

  const crestCount = state.player.badges.crests.length;
  const pageCount = state.player.badges.pages.length;
  const wardensLeft = Math.max(0, 8 - crestCount);
  const boundCount = state.party.length + state.storage.length;
  const sealedCount = Object.values(state.bestiary?.sealed || {}).filter(Boolean).length;

  const events = [
    {
      type: 'warden',
      text: 'Warden Ossian Grey unclasps the iron ring at his belt and presses the Crest of Stone into your open hands, and it is cold and heavy, like the wall he keeps.',
    },
    {
      type: 'warden',
      text: 'Then he lifts the lid of a cedar box bound in brass and draws out a single torn leaf, laying it across the crest — the first page of the Bestiary, ripped from its binding a hundred years ago and guarded at this gate ever since.',
    },
    {
      type: 'narration',
      text: `You now hold ${crestCount} of the eight crests and ${pageCount} of the eight torn pages, and ${wardensLeft} more ${wardensLeft === 1 ? 'warden stands' : 'wardens stand'} between you and the Court of Four at Crownspire.`,
    },
    {
      type: 'narration',
      text: 'Deep beneath the gate stones, far under the earth, something vast and ancient shifts in its sleep, and the dust along the road trembles — the Bound One has felt the first page come home.',
    },
    {
      type: 'narration',
      text: "Here the demo ends and the full road is still being built, but nothing is closed to you: Stonebridge, the Miller's Road, and Bramble Farm remain yours to wander, to train in, and to fill with bound monsters for as long as you wish.",
    },
    {
      type: 'narration',
      text: `You travel with ${boundCount} bound ${boundCount === 1 ? 'monster' : 'monsters'} at your belt and in the vault, and your Bestiary already holds ${sealedCount} sealed ${sealedCount === 1 ? 'page' : 'pages'}.`,
    },
  ];

  return {
    ok: true,
    shown: true,
    alreadySeen: false,
    crests: crestCount,
    pages: pageCount,
    wardensLeft,
    boundCount,
    sealedCount,
    events,
  };
}

function depositToStorage(state, engine, partyIndex) {
  if (!LOCATIONS[state.player.location]?.safe) {
    return { ok: false, events: [{ type: 'error', text: 'You may only store seals inside a safe town.' }] };
  }
  if (state.party.length <= 1) {
    return { ok: false, events: [{ type: 'error', text: 'You cannot leave yourself without a single monster at your belt.' }] };
  }
  if (partyIndex < 0 || partyIndex >= state.party.length) {
    return { ok: false, events: [{ type: 'error', text: 'Choose a valid party seal to store.' }] };
  }
  const [stored] = state.party.splice(partyIndex, 1);
  state.storage.push(stored);
  const name = engine.getSpecies(stored.speciesId)?.name || stored.speciesId;
  return {
    ok: true,
    events: [{ type: 'narration', text: `You leave ${name}'s seal safely in the town vault.` }],
  };
}

__exports.STARTER_IDS = STARTER_IDS;
__exports.ROAD_LENGTH = ROAD_LENGTH;
__exports.Z1_MILLERS_ROAD = Z1_MILLERS_ROAD;
__exports.HOLLOWBROOK_MARKET = HOLLOWBROOK_MARKET;
__exports.STONEBRIDGE_MARKET = STONEBRIDGE_MARKET;
__exports.WARDEN_OSSIAN_GREY = WARDEN_OSSIAN_GREY;
__exports.LOCATIONS = LOCATIONS;
__exports.getLocation = getLocation;
__exports.chooseStarter = chooseStarter;
__exports.restAtHome = restAtHome;
__exports.visitHealer = visitHealer;
__exports.enterLodge = enterLodge;
__exports.enterTown = enterTown;
__exports.rollZ1Slot = rollZ1Slot;
__exports.walkRoad = walkRoad;
__exports.buyFromMarket = buyFromMarket;
__exports.swapWithStorage = swapWithStorage;
__exports.RABBIT_JOB_LEVELS = RABBIT_JOB_LEVELS;
__exports.RABBIT_JOB_REWARD = RABBIT_JOB_REWARD;
__exports.isRabbitJobCompleted = isRabbitJobCompleted;
__exports.talkToFarmer = talkToFarmer;
__exports.startRabbitJob = startRabbitJob;
__exports.advanceRabbitJob = advanceRabbitJob;
__exports.runDemoEnding = runDemoEnding;
__exports.depositToStorage = depositToStorage;

});

__define("world/encounters-z1.js", function (__exports, __require, __dynImport) {
// Z1 Encounter Table — The Miller's Road.
// Mirrors ../../game/encounters.json (zone id: "millers-road") with exact
// species, levels, slot numbers, percent weights, and step_rate_per_256.
// Embedded as an ES module so the browser build works offline / file:// / itch.io
// with zero build step; loadZ1FromEncountersJson() is also provided for Node/HTTP verification.

const { normalizeSpeciesId } = __require("world/engine-bridge.js");

const Z1_MILLERS_ROAD = Object.freeze({
  id: 'millers-road',
  kind: 'grass',
  name: "The Miller's Road",
  step_rate_per_256: 25,
  slots: Object.freeze([
    Object.freeze({ slot: 1, species: 'Hare', speciesId: 'hare', level: 5, percent: 20 }),
    Object.freeze({ slot: 2, species: 'Rat', speciesId: 'rat', level: 5, percent: 20 }),
    Object.freeze({ slot: 3, species: 'Gob', speciesId: 'gob', level: 6, percent: 15 }),
    Object.freeze({ slot: 4, species: 'Raven', speciesId: 'raven', level: 7, percent: 10 }),
    Object.freeze({ slot: 5, species: 'Shoat', speciesId: 'shoat', level: 10, percent: 10 }),
    Object.freeze({ slot: 6, species: 'Cockerel', speciesId: 'cockerel', level: 9, percent: 10 }),
    Object.freeze({ slot: 7, species: 'Rat', speciesId: 'rat', level: 11, percent: 5 }),
    Object.freeze({ slot: 8, species: 'Kid', speciesId: 'kid', level: 13, percent: 5 }),
    Object.freeze({ slot: 9, species: 'Jackalope', speciesId: 'jackalope', level: 15, percent: 4 }),
    Object.freeze({ slot: 10, species: 'Goblin', speciesId: 'goblin', level: 17, percent: 1 }),
  ]),
});

/**
 * Normalize a zone entry parsed from ../../game/encounters.json into the shape used by the roller.
 */
function normalizeEncounterZone(rawZone) {
  if (!rawZone || !Array.isArray(rawZone.slots) || rawZone.slots.length === 0) {
    throw new Error('Encounter zone must contain a non-empty slots array.');
  }
  return {
    id: rawZone.id,
    kind: rawZone.kind,
    name: rawZone.name,
    step_rate_per_256: Number(rawZone.step_rate_per_256),
    slots: rawZone.slots.map((s) => ({
      slot: Number(s.slot),
      species: s.species,
      speciesId: s.speciesId || normalizeSpeciesId(s.species),
      level: Number(s.level),
      percent: Number(s.percent),
    })),
  };
}

/**
 * Load the Z1 ("millers-road") encounter table directly from ../../game/encounters.json.
 * Works in Node.js (via fs/promises) and in browser HTTP contexts (via fetch).
 * Falls back to Z1_MILLERS_ROAD if unavailable (e.g., standalone itch.io bundle or file://).
 */
async function loadZ1Table(options = {}) {
  const fallback = options.fallback !== false;
  const jsonUrl = new URL('../../game/encounters.json', location.href);

  try {
    let rawText;
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
      const { readFile } = await __dynImport('node:fs/promises');
      rawText = await readFile(jsonUrl, 'utf8');
    } else if (typeof fetch === 'function') {
      const resp = await fetch(jsonUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      rawText = await resp.text();
    } else {
      throw new Error('No file or fetch loader available.');
    }

    const parsed = JSON.parse(rawText);
    const z1 = (parsed.zones || []).find((z) => z.id === 'millers-road');
    if (!z1) throw new Error('Zone "millers-road" not found in encounters.json.');
    return normalizeEncounterZone(z1);
  } catch (err) {
    if (fallback) return Z1_MILLERS_ROAD;
    throw err;
  }
}

/**
 * Check whether a single walk step triggers a wild encounter under Gen 1 n/256 math.
 */
function rollStepTriggersEncounter(zone = Z1_MILLERS_ROAD, rng = Math.random, stepRateOverride = null) {
  const rate = stepRateOverride != null ? Number(stepRateOverride) : Number(zone.step_rate_per_256);
  if (rate <= 0) return false;
  if (rate >= 256) return true;
  const roll256 = Math.floor(rng() * 256);
  return roll256 < rate;
}

/**
 * Roll a single encounter slot from a zone table using its exact `percent` weights.
 */
function rollEncounterSlot(zone = Z1_MILLERS_ROAD, rng = Math.random) {
  const slots = zone.slots;
  const totalWeight = slots.reduce((sum, s) => sum + Number(s.percent), 0);
  if (totalWeight <= 0) {
    throw new Error(`Encounter table "${zone.id}" has non-positive total weight.`);
  }
  const target = rng() * totalWeight;
  let cumulative = 0;
  for (const entry of slots) {
    cumulative += Number(entry.percent);
    if (target < cumulative) {
      return entry;
    }
  }
  return slots[slots.length - 1];
}

__exports.Z1_MILLERS_ROAD = Z1_MILLERS_ROAD;
__exports.normalizeEncounterZone = normalizeEncounterZone;
__exports.loadZ1Table = loadZ1Table;
__exports.rollStepTriggersEncounter = rollStepTriggersEncounter;
__exports.rollEncounterSlot = rollEncounterSlot;

});

__define("world/encounters-z2.js", function (__exports, __require, __dynImport) {
// Z2 Encounter Table — Fenwick Forest.
// Mirrors ../../game/encounters.json (zone id: "fenwick-forest") with exact
// species, levels, slot numbers, percent weights, and step_rate_per_256 (8).
// Embedded as an ES module so the browser build works offline / file:// / itch.io
// with zero build step; loadZ2Table() is also provided for Node/HTTP verification.

const { normalizeEncounterZone } = __require("world/encounters-z1.js");

const Z2_FENWICK_FOREST = Object.freeze({
  id: 'fenwick-forest',
  kind: 'forest',
  name: 'Fenwick Forest',
  step_rate_per_256: 8,
  slots: Object.freeze([
    Object.freeze({ slot: 1, species: 'Moth Grub', speciesId: 'moth-grub', level: 20, percent: 20 }),
    Object.freeze({ slot: 2, species: 'Spinnet', speciesId: 'spinnet', level: 20, percent: 20 }),
    Object.freeze({ slot: 3, species: 'Sprig', speciesId: 'sprig', level: 21, percent: 15 }),
    Object.freeze({ slot: 4, species: 'Moth Grub', speciesId: 'moth-grub', level: 22, percent: 10 }),
    Object.freeze({ slot: 5, species: 'Fox Cub', speciesId: 'fox-cub', level: 22, percent: 10 }),
    Object.freeze({ slot: 6, species: 'Timber Cub', speciesId: 'timber-cub', level: 23, percent: 10 }),
    Object.freeze({ slot: 7, species: 'Raven', speciesId: 'raven', level: 24, percent: 5 }),
    Object.freeze({ slot: 8, species: 'Mandrake Sprout', speciesId: 'mandrake-sprout', level: 24, percent: 5 }),
    Object.freeze({ slot: 9, species: 'Wispling', speciesId: 'wispling', level: 25, percent: 4 }),
    Object.freeze({ slot: 10, species: 'Owlet', speciesId: 'owlet', level: 26, percent: 1 }),
  ]),
});

/**
 * Load the Z2 ("fenwick-forest") encounter table directly from ../../game/encounters.json.
 * Falls back to Z2_FENWICK_FOREST if unavailable.
 */
async function loadZ2Table(options = {}) {
  const fallback = options.fallback !== false;
  const jsonUrl = new URL('../../game/encounters.json', location.href);

  try {
    let rawText;
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
      const { readFile } = await __dynImport('node:fs/promises');
      rawText = await readFile(jsonUrl, 'utf8');
    } else if (typeof fetch === 'function') {
      const resp = await fetch(jsonUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      rawText = await resp.text();
    } else {
      throw new Error('No file or fetch loader available.');
    }

    const parsed = JSON.parse(rawText);
    const z2 = (parsed.zones || []).find((z) => z.id === 'fenwick-forest');
    if (!z2) throw new Error('Zone "fenwick-forest" not found in encounters.json.');
    return normalizeEncounterZone(z2);
  } catch (err) {
    if (fallback) return Z2_FENWICK_FOREST;
    throw err;
  }
}

__exports.Z2_FENWICK_FOREST = Z2_FENWICK_FOREST;
__exports.loadZ2Table = loadZ2Table;

});

__define("world/encounters-z3.js", function (__exports, __require, __dynImport) {
// Z3 Encounter Table — The Thornwilds.
// Mirrors ../../game/encounters.json (zone id: "thornwilds") with exact
// species, levels, slot numbers, percent weights, and step_rate_per_256 (25).
// Embedded as an ES module so the browser build works offline / file:// / itch.io
// with zero build step; loadZ3Table() is also provided for Node/HTTP verification.

const { normalizeEncounterZone } = __require("world/encounters-z1.js");

const Z3_THORNWILDS = Object.freeze({
  id: 'thornwilds',
  kind: 'grass',
  name: 'The Thornwilds',
  step_rate_per_256: 25,
  slots: Object.freeze([
    Object.freeze({ slot: 1, species: 'Sprig', speciesId: 'sprig', level: 27, percent: 20 }),
    Object.freeze({ slot: 2, species: 'Mandrake Sprout', speciesId: 'mandrake-sprout', level: 27, percent: 20 }),
    Object.freeze({ slot: 3, species: 'Timber Cub', speciesId: 'timber-cub', level: 28, percent: 15 }),
    Object.freeze({ slot: 4, species: 'Grass Snake', speciesId: 'grass-snake', level: 29, percent: 10 }),
    Object.freeze({ slot: 5, species: 'Gob', speciesId: 'gob', level: 30, percent: 10 }),
    Object.freeze({ slot: 6, species: 'Whelp', speciesId: 'whelp', level: 31, percent: 10 }),
    Object.freeze({ slot: 7, species: 'Fox Cub', speciesId: 'fox-cub', level: 32, percent: 5 }),
    Object.freeze({ slot: 8, species: 'Cindernewt', speciesId: 'cindernewt', level: 32, percent: 5 }),
    Object.freeze({ slot: 9, species: 'Soot', speciesId: 'soot', level: 33, percent: 4 }),
    Object.freeze({ slot: 10, species: 'Mandrake Sprout', speciesId: 'mandrake-sprout', level: 34, percent: 1 }),
  ]),
});

/**
 * Load the Z3 ("thornwilds") encounter table directly from ../../game/encounters.json.
 * Falls back to Z3_THORNWILDS if unavailable.
 */
async function loadZ3Table(options = {}) {
  const fallback = options.fallback !== false;
  const jsonUrl = new URL('../../game/encounters.json', location.href);

  try {
    let rawText;
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
      const { readFile } = await __dynImport('node:fs/promises');
      rawText = await readFile(jsonUrl, 'utf8');
    } else if (typeof fetch === 'function') {
      const resp = await fetch(jsonUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      rawText = await resp.text();
    } else {
      throw new Error('No file or fetch loader available.');
    }

    const parsed = JSON.parse(rawText);
    const z3 = (parsed.zones || []).find((z) => z.id === 'thornwilds');
    if (!z3) throw new Error('Zone "thornwilds" not found in encounters.json.');
    return normalizeEncounterZone(z3);
  } catch (err) {
    if (fallback) return Z3_THORNWILDS;
    throw err;
  }
}

__exports.Z3_THORNWILDS = Z3_THORNWILDS;
__exports.loadZ3Table = loadZ3Table;

});

__define("world/engine-bridge.js", function (__exports, __require, __dynImport) {
// Engine bridge & contract-compliant fallback stubs for Chunk 2 (World).
// Obeys ../PLAN.md shared contracts so world/ works standalone (Node & browser)
// and seamlessly delegates to ../engine/ once wired via configureEngine() or tryLoadEngine().

const SLICE_SPECIES = Object.freeze({
  sprig: { id: 'sprig', name: 'Sprig', types: ['Grass'], baseHp: 45 },
  'briar-sapling': { id: 'briar-sapling', name: 'Briar Sapling', types: ['Grass'], baseHp: 60 },
  leshy: { id: 'leshy', name: 'Leshy', types: ['Grass'], baseHp: 80 },

  cindernewt: { id: 'cindernewt', name: 'Cindernewt', types: ['Fire'], baseHp: 42 },
  coalback: { id: 'coalback', name: 'Coalback', types: ['Fire'], baseHp: 58 },
  'great-salamander': { id: 'great-salamander', name: 'Great Salamander', types: ['Fire'], baseHp: 78 },

  merecolt: { id: 'merecolt', name: 'Merecolt', types: ['Water'], baseHp: 46 },
  merehorse: { id: 'merehorse', name: 'Merehorse', types: ['Water'], baseHp: 62 },
  kelpie: { id: 'kelpie', name: 'Kelpie', types: ['Water'], baseHp: 82 },

  hare: { id: 'hare', name: 'Hare', types: ['Normal'], baseHp: 38 },
  jackalope: { id: 'jackalope', name: 'Jackalope', types: ['Normal'], baseHp: 68 },

  rat: { id: 'rat', name: 'Rat', types: ['Normal', 'Poison'], baseHp: 35 },
  'plague-rat': { id: 'plague-rat', name: 'Plague Rat', types: ['Normal', 'Poison'], baseHp: 55 },
  'the-rat-king': { id: 'the-rat-king', name: 'The Rat King', types: ['Normal', 'Poison'], baseHp: 80 },

  gob: { id: 'gob', name: 'Gob', types: ['Normal'], baseHp: 36 },
  goblin: { id: 'goblin', name: 'Goblin', types: ['Normal'], baseHp: 54 },
  hobgoblin: { id: 'hobgoblin', name: 'Hobgoblin', types: ['Normal'], baseHp: 76 },

  raven: { id: 'raven', name: 'Raven', types: ['Normal', 'Flying'], baseHp: 40 },
  'elder-raven': { id: 'elder-raven', name: 'Elder Raven', types: ['Normal', 'Flying'], baseHp: 72 },

  cockerel: { id: 'cockerel', name: 'Cockerel', types: ['Normal'], baseHp: 34 },
  cockatrice: { id: 'cockatrice', name: 'Cockatrice', types: ['Poison', 'Flying'], baseHp: 70 },

  kid: { id: 'kid', name: 'Kid', types: ['Normal', 'Ghost'], baseHp: 42 },
  scapegoat: { id: 'scapegoat', name: 'Scapegoat', types: ['Normal', 'Ghost'], baseHp: 78 },

  pip: { id: 'pip', name: 'Pip', types: ['Flying'], baseHp: 38 },
  leatherwing: { id: 'leatherwing', name: 'Leatherwing', types: ['Flying'], baseHp: 72 },

  shoat: { id: 'shoat', name: 'Shoat', types: ['Normal', 'Ground'], baseHp: 48 },
  razorback: { id: 'razorback', name: 'Razorback', types: ['Normal', 'Ground'], baseHp: 82 },

  'clay-figure': { id: 'clay-figure', name: 'Clay Figure', types: ['Rock'], baseHp: 50 },
  'stone-golem': { id: 'stone-golem', name: 'Stone Golem', types: ['Rock'], baseHp: 88 },
  gargoyle: { id: 'gargoyle', name: 'Gargoyle', types: ['Rock', 'Flying'], baseHp: 75 },

  'moth-grub': { id: 'moth-grub', name: 'Moth Grub', types: ['Bug'], baseHp: 40 },
  'pale-cocoon': { id: 'pale-cocoon', name: 'Pale Cocoon', types: ['Bug'], baseHp: 56 },
  mothman: { id: 'mothman', name: 'Mothman', types: ['Bug', 'Psychic'], baseHp: 78 },

  spinnet: { id: 'spinnet', name: 'Spinnet', types: ['Bug', 'Poison'], baseHp: 38 },
  'the-widow': { id: 'the-widow', name: 'The Widow', types: ['Bug', 'Poison'], baseHp: 68 },

  'fox-cub': { id: 'fox-cub', name: 'Fox Cub', types: ['Psychic'], baseHp: 42 },
  'three-tail-fox': { id: 'three-tail-fox', name: 'Three-Tail Fox', types: ['Psychic'], baseHp: 60 },
  'nine-tailed-kitsune': { id: 'nine-tailed-kitsune', name: 'Nine-Tailed Kitsune', types: ['Psychic'], baseHp: 82 },

  'timber-cub': { id: 'timber-cub', name: 'Timber Cub', types: ['Normal'], baseHp: 52 },
  'woods-ape': { id: 'woods-ape', name: 'Woods Ape', types: ['Fighting'], baseHp: 74 },
  sasquatch: { id: 'sasquatch', name: 'Sasquatch', types: ['Fighting'], baseHp: 102 },

  'mandrake-sprout': { id: 'mandrake-sprout', name: 'Mandrake Sprout', types: ['Grass', 'Poison'], baseHp: 46 },
  mandrake: { id: 'mandrake', name: 'Mandrake', types: ['Grass', 'Poison'], baseHp: 76 },

  wispling: { id: 'wispling', name: 'Wispling', types: ['Ghost'], baseHp: 36 },
  'will-o-the-wisp': { id: 'will-o-the-wisp', name: "Will-o'-the-Wisp", types: ['Ghost', 'Electric'], baseHp: 64 },

  owlet: { id: 'owlet', name: 'Owlet', types: ['Flying', 'Ghost'], baseHp: 44 },
  strix: { id: 'strix', name: 'Strix', types: ['Flying', 'Ghost'], baseHp: 76 },

  'grass-snake': { id: 'grass-snake', name: 'Grass Snake', types: ['Poison'], baseHp: 40 },
  'hoop-snake': { id: 'hoop-snake', name: 'Hoop Snake', types: ['Poison'], baseHp: 70 },

  whelp: { id: 'whelp', name: 'Whelp', types: ['Fire'], baseHp: 46 },
  'two-headed-hound': { id: 'two-headed-hound', name: 'Two-Headed Hound', types: ['Fire'], baseHp: 66 },
  cerberus: { id: 'cerberus', name: 'Cerberus', types: ['Fire'], baseHp: 90 },

  soot: { id: 'soot', name: 'Soot', types: ['Normal'], baseHp: 44 },
  'cait-sith': { id: 'cait-sith', name: 'Cait Sìth', types: ['Ghost', 'Psychic'], baseHp: 78 },

  'fen-serpent': { id: 'fen-serpent', name: 'Fen Serpent', types: ['Water', 'Poison'], baseHp: 54 },
  hydra: { id: 'hydra', name: 'Hydra', types: ['Poison'], baseHp: 92 },
  nuckelavee: { id: 'nuckelavee', name: 'Nuckelavee', types: ['Poison', 'Water'], baseHp: 74 },
});

let configuredEngine = null;

/**
 * Connect the real engine chunk exports at runtime.
 * Accepted optional functions on engineApi:
 *   createInitialState / createState, createMonster / createMonsterInstance,
 *   getMaxHp / getStats / calcStats, healMonster / healParty,
 *   getSpecies / getSpeciesById / speciesById, createRng, createEvent / makeEvent.
 */
function configureEngine(engineApi) {
  configuredEngine = engineApi || null;
}

function getConfiguredEngine() {
  return configuredEngine;
}

/**
 * Optionally attempt to dynamically load the engine chunk if present.
 * Safe no-op returning null if ../engine/index.js does not exist yet.
 */
async function tryLoadEngine(modulePath = '../engine/index.js') {
  try {
    const mod = await __dynImport(modulePath);
    configureEngine(mod);
    return mod;
  } catch {
    return null;
  }
}

/**
 * Deterministic Mulberry32 PRNG returning floats in [0, 1).
 */
function createSeededRng(seed = 1) {
  if (configuredEngine && typeof configuredEngine.createRng === 'function') {
    return configuredEngine.createRng(seed);
  }
  let a = (Number(seed) >>> 0) || 1;
  return function nextFloat() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Resolve an RNG function from options (supports function, { next() }, or numeric seed).
 */
function resolveRng(options = {}) {
  if (typeof options.rng === 'function') return options.rng;
  if (options.rng && typeof options.rng.next === 'function') {
    return () => options.rng.next();
  }
  if (typeof options.seed === 'number') {
    return createSeededRng(options.seed);
  }
  return Math.random;
}

function normalizeSpeciesId(input) {
  if (!input || typeof input !== 'string') return '';
  return input
    .trim()
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getSpeciesData(speciesId, engine = configuredEngine) {
  const id = normalizeSpeciesId(speciesId);
  if (engine) {
    if (typeof engine.getSpecies === 'function') {
      const found = engine.getSpecies(id);
      if (found) return found;
    }
    if (typeof engine.getSpeciesById === 'function') {
      const found = engine.getSpeciesById(id);
      if (found) return found;
    }
    if (engine.SPECIES && engine.SPECIES[id]) return engine.SPECIES[id];
    if (engine.speciesById && engine.speciesById[id]) return engine.speciesById[id];
  }
  return SLICE_SPECIES[id] || null;
}

function getSpeciesName(speciesId, engine = configuredEngine) {
  const sp = getSpeciesData(speciesId, engine);
  if (sp && sp.name) return sp.name;
  const id = normalizeSpeciesId(speciesId);
  if (!id) return 'Unknown Beast';
  return id
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function computeFallbackMaxHp(speciesId, level, engine = configuredEngine) {
  const sp = getSpeciesData(speciesId, engine);
  const baseHp = (sp && (sp.baseHp ?? sp.stats?.hp ?? sp.baseStats?.hp)) || 40;
  const lvl = Math.max(1, Math.floor(Number(level) || 1));
  return Math.floor((baseHp * 2 * lvl) / 100) + lvl + 10;
}

function getMaxHp(monster, engine = configuredEngine) {
  if (!monster) return 1;
  if (engine) {
    if (typeof engine.getMaxHp === 'function') {
      return engine.getMaxHp(monster);
    }
    if (typeof engine.getStats === 'function') {
      const stats = engine.getStats(monster.speciesId, monster.level);
      if (stats && typeof stats.hp === 'number') return stats.hp;
    }
    if (typeof engine.calcStats === 'function') {
      const stats = engine.calcStats(monster.speciesId, monster.level);
      if (stats && typeof stats.hp === 'number') return stats.hp;
    }
    if (typeof engine.computeStats === 'function') {
      const stats = engine.computeStats(monster.speciesId, monster.level);
      if (stats && typeof stats.hp === 'number') return stats.hp;
    }
  }
  if (typeof monster.maxHp === 'number' && monster.maxHp > 0) {
    return monster.maxHp;
  }
  return computeFallbackMaxHp(monster.speciesId, monster.level, engine);
}

/**
 * Create a PLAN.md-compliant MonsterInstance:
 *   { speciesId, level, xp, hp, status, sealTier }
 */
function createMonsterInstance(speciesId, level, options = {}) {
  const engine = options.engine || configuredEngine;
  const id = normalizeSpeciesId(speciesId);
  const lvl = Math.max(1, Math.floor(Number(level) || 1));
  const sealTier = options.sealTier === undefined ? null : options.sealTier;

  if (engine) {
    if (typeof engine.createMonsterInstance === 'function') {
      const inst = engine.createMonsterInstance(id, lvl, { sealTier });
      if (inst) return inst;
    }
    if (typeof engine.createMonster === 'function') {
      const inst = engine.createMonster(id, lvl, sealTier);
      if (inst) return inst;
    }
  }

  const maxHp = computeFallbackMaxHp(id, lvl, engine);
  const xp = lvl * lvl * lvl;
  return {
    speciesId: id,
    level: lvl,
    xp,
    hp: maxHp,
    status: null,
    sealTier,
  };
}

/**
 * Heal a single monster to full HP and clear status.
 * Returns true if HP or status actually changed.
 */
function healMonster(monster, engine = configuredEngine) {
  if (!monster) return false;
  const prevHp = monster.hp;
  const prevStatus = monster.status;
  if (engine && typeof engine.healMonster === 'function') {
    engine.healMonster(monster);
    return monster.hp !== prevHp || monster.status !== prevStatus;
  }
  const maxHp = getMaxHp(monster, engine);
  monster.hp = maxHp;
  monster.status = null;
  return monster.hp !== prevHp || monster.status !== prevStatus;
}

/**
 * Create a PLAN.md-compliant initial state object.
 */
function createInitialState(playerName = 'Tamer', options = {}) {
  const engine = options.engine || configuredEngine;
  if (engine) {
    if (typeof engine.createInitialState === 'function') {
      return ensureWorldStateShape(engine.createInitialState(playerName));
    }
    if (typeof engine.createState === 'function') {
      return ensureWorldStateShape(engine.createState(playerName));
    }
    if (typeof engine.newGameState === 'function') {
      return ensureWorldStateShape(engine.newGameState(playerName));
    }
  }

  return ensureWorldStateShape({
    player: {
      name: playerName || 'Tamer',
      coin: 0,
      location: 'hollowbrook',
      badges: { crests: [], pages: [] },
    },
    party: [],
    storage: [],
    seals: { clay: 0, iron: 0, silver: 0, sovereign: 0 },
    items: { draught: 0, salve: 0 },
    bestiary: { seen: {}, sealed: {} },
    flags: {
      visitedHollowbrook: true,
      lastSafeTown: 'hollowbrook',
    },
  });
}

/**
 * Defensive normalizer ensuring every contract sub-object exists on state.
 */
function ensureWorldStateShape(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('World actions require a valid game state object.');
  }
  state.player ||= { name: 'Tamer', coin: 0, location: 'hollowbrook', badges: { crests: [], pages: [] } };
  state.player.name ||= 'Tamer';
  state.player.coin = Number.isFinite(state.player.coin) ? state.player.coin : 0;
  state.player.location ||= 'hollowbrook';
  state.player.badges ||= { crests: [], pages: [] };
  state.player.badges.crests ||= [];
  state.player.badges.pages ||= [];

  state.party ||= [];
  state.storage ||= [];

  state.seals ||= { clay: 0, iron: 0, silver: 0, sovereign: 0 };
  for (const tier of ['clay', 'iron', 'silver', 'sovereign']) {
    state.seals[tier] = Number.isFinite(state.seals[tier]) ? state.seals[tier] : 0;
  }

  state.items ||= { draught: 0, salve: 0 };
  state.items.draught = Number.isFinite(state.items.draught) ? state.items.draught : 0;
  state.items.salve = Number.isFinite(state.items.salve) ? state.items.salve : 0;

  state.bestiary ||= { seen: {}, sealed: {} };
  state.bestiary.seen ||= {};
  state.bestiary.sealed ||= {};

  state.flags ||= {};
  return state;
}

/**
 * Build a narration event `{ type, text }` guaranteed to be a complete sentence.
 */
function makeNarrationEvent(type, text) {
  const cleanType = String(type || 'narration');
  let cleanText = String(text || '').trim();
  if (cleanText && !/[.!?]$/.test(cleanText)) {
    cleanText += '.';
  }
  return { type: cleanType, text: cleanText };
}

/**
 * Lightweight narration bus for callers who prefer push-style subscriptions
 * in addition to reading returned `{ events }` arrays.
 */
function createNarrationBus() {
  const listeners = new Set();
  const log = [];

  function emit(type, text) {
    const event = typeof type === 'object' && type !== null
      ? makeNarrationEvent(type.type, type.text)
      : makeNarrationEvent(type, text);
    log.push(event);
    for (const listener of listeners) {
      listener(event);
    }
    return event;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getLog() {
    return log.slice();
  }

  function clear() {
    log.length = 0;
  }

  return { emit, subscribe, getLog, clear };
}

/**
 * Helper used internally by world actions to collect events and optionally
 * forward them to `options.bus` or `options.emit`.
 */
function createEventCollector(options = {}) {
  const events = [];
  const bus = options.bus || null;
  const emitFn = typeof options.emit === 'function' ? options.emit : null;

  function emit(type, text) {
    const event = makeNarrationEvent(type, text);
    events.push(event);
    if (bus && typeof bus.emit === 'function') {
      bus.emit(event);
    }
    if (emitFn) {
      emitFn(event);
    }
    return event;
  }

  return { events, emit };
}

__exports.SLICE_SPECIES = SLICE_SPECIES;
__exports.configureEngine = configureEngine;
__exports.getConfiguredEngine = getConfiguredEngine;
__exports.tryLoadEngine = tryLoadEngine;
__exports.createSeededRng = createSeededRng;
__exports.resolveRng = resolveRng;
__exports.normalizeSpeciesId = normalizeSpeciesId;
__exports.getSpeciesData = getSpeciesData;
__exports.getSpeciesName = getSpeciesName;
__exports.computeFallbackMaxHp = computeFallbackMaxHp;
__exports.getMaxHp = getMaxHp;
__exports.createMonsterInstance = createMonsterInstance;
__exports.healMonster = healMonster;
__exports.createInitialState = createInitialState;
__exports.ensureWorldStateShape = ensureWorldStateShape;
__exports.makeNarrationEvent = makeNarrationEvent;
__exports.createNarrationBus = createNarrationBus;
__exports.createEventCollector = createEventCollector;

});

__define("world/index.js", function (__exports, __require, __dynImport) {
// Public entry point for Chunk 2 — WORLD (SEALBOUND).

const __re112 = __require("world/engine-bridge.js");
__exports.SLICE_SPECIES = __re112.SLICE_SPECIES;
__exports.configureEngine = __re112.configureEngine;
__exports.getConfiguredEngine = __re112.getConfiguredEngine;
__exports.tryLoadEngine = __re112.tryLoadEngine;
__exports.createSeededRng = __re112.createSeededRng;
__exports.resolveRng = __re112.resolveRng;
__exports.normalizeSpeciesId = __re112.normalizeSpeciesId;
__exports.getSpeciesData = __re112.getSpeciesData;
__exports.getSpeciesName = __re112.getSpeciesName;
__exports.computeFallbackMaxHp = __re112.computeFallbackMaxHp;
__exports.getMaxHp = __re112.getMaxHp;
__exports.createMonsterInstance = __re112.createMonsterInstance;
__exports.healMonster = __re112.healMonster;
__exports.createInitialState = __re112.createInitialState;
__exports.ensureWorldStateShape = __re112.ensureWorldStateShape;
__exports.makeNarrationEvent = __re112.makeNarrationEvent;
__exports.createNarrationBus = __re112.createNarrationBus;

const __re113 = __require("world/encounters-z1.js");
__exports.Z1_MILLERS_ROAD = __re113.Z1_MILLERS_ROAD;
__exports.normalizeEncounterZone = __re113.normalizeEncounterZone;
__exports.loadZ1Table = __re113.loadZ1Table;
__exports.rollStepTriggersEncounter = __re113.rollStepTriggersEncounter;
__exports.rollEncounterSlot = __re113.rollEncounterSlot;

const __re114 = __require("world/encounters-z2.js");
__exports.Z2_FENWICK_FOREST = __re114.Z2_FENWICK_FOREST;
__exports.loadZ2Table = __re114.loadZ2Table;

const __re115 = __require("world/encounters-z3.js");
__exports.Z3_THORNWILDS = __re115.Z3_THORNWILDS;
__exports.loadZ3Table = __re115.loadZ3Table;

const __re116 = __require("world/places.js");
__exports.MAX_PARTY_SIZE = __re116.MAX_PARTY_SIZE;
__exports.STARTER_LEVEL = __re116.STARTER_LEVEL;
__exports.LODGE_GIFT = __re116.LODGE_GIFT;
__exports.LESSON_GIFT = __re116.LESSON_GIFT;
__exports.HEALERS_HALL_FEE = __re116.HEALERS_HALL_FEE;
__exports.RABBIT_JOB = __re116.RABBIT_JOB;
__exports.STARTERS = __re116.STARTERS;
__exports.MARKET_CATALOG = __re116.MARKET_CATALOG;
__exports.WARDENS = __re116.WARDENS;
__exports.PLACES = __re116.PLACES;
__exports.PLACE_ORDER = __re116.PLACE_ORDER;
__exports.getPlace = __re116.getPlace;
__exports.isSafeLocation = __re116.isSafeLocation;
__exports.getNeighbors = __re116.getNeighbors;
__exports.getMarketCatalog = __re116.getMarketCatalog;

const __re117 = __require("world/world.js");
__exports.ENCOUNTER_TABLES = __re117.ENCOUNTER_TABLES;
__exports.getEncounterTable = __re117.getEncounterTable;
__exports.isWardenDefeated = __re117.isWardenDefeated;
__exports.markWardenDefeated = __re117.markWardenDefeated;
__exports.describeLocation = __re117.describeLocation;
__exports.getAvailableActions = __re117.getAvailableActions;
__exports.moveTo = __re117.moveTo;
__exports.restAtHome = __re117.restAtHome;
__exports.visitVillageHealer = __re117.visitVillageHealer;
__exports.runLodgeTutorial = __re117.runLodgeTutorial;
__exports.chooseStarter = __re117.chooseStarter;
__exports.walkStep = __re117.walkStep;
__exports.walkUntilEncounter = __re117.walkUntilEncounter;
__exports.visitHealersHall = __re117.visitHealersHall;
__exports.healAtLocation = __re117.healAtLocation;
__exports.buyItem = __re117.buyItem;
__exports.sellItem = __re117.sellItem;
__exports.useDraught = __re117.useDraught;
__exports.useSalve = __re117.useSalve;
__exports.visitReedCuttersGuild = __re117.visitReedCuttersGuild;
__exports.inspectWardenGate = __re117.inspectWardenGate;
__exports.challengeWarden = __re117.challengeWarden;
__exports.runDemoEnding = __re117.runDemoEnding;
__exports.isRabbitJobCompleted = __re117.isRabbitJobCompleted;
__exports.talkToFarmer = __re117.talkToFarmer;
__exports.startRabbitJob = __re117.startRabbitJob;
__exports.advanceRabbitJob = __re117.advanceRabbitJob;
__exports.depositToStorage = __re117.depositToStorage;
__exports.withdrawFromStorage = __re117.withdrawFromStorage;
__exports.swapPartyAndStorage = __re117.swapPartyAndStorage;
__exports.describeStorage = __re117.describeStorage;

});

__define("world/places.js", function (__exports, __require, __dynImport) {
// Place definitions, node graph, starters, Stonebridge market catalog,
// and Warden Ossian Grey gate metadata for SEALBOUND (Chunk 2: World).
//
// Design rule: NEVER mention or hint at the hidden Iron Seal vs Silver Seal quirk
// in any player-facing string. Medieval fantasy register only.

const MAX_PARTY_SIZE = 6;

const STARTER_LEVEL = 5;

const LODGE_GIFT = Object.freeze({
  claySeals: 5,
  coin: 300,
});

// Nick's design (Dec 26, 2026): on top of the lodge gift, the Bestiarist gives
// ONE extra Clay Seal as a free teaching gift while he explains capturing.
const LESSON_GIFT = Object.freeze({
  claySeals: 1,
});

// Nick's design (Dec 26, 2026): deliberate healing at Stonebridge's Healer's
// Hall costs a flat fee for the whole party. Hollowbrook healing stays free.
const HEALERS_HALL_FEE = 10;

// Nick's design (Dec 26, 2026): the Farmer's Rabbit Problem at Bramble Farm —
// five wild Hares in a row (four at one level, the great old buck a clear jump
// above them at 15 — the first-evolution level itself), party damage carries
// between fights, one-time reward of 100 coin. Levels re-based Dec 26, 2026
// to the 15/45/75 staircase ladder (see game/zones.md).
const RABBIT_JOB = Object.freeze({
  id: 'rabbit-problem',
  farmId: 'bramble-farm',
  farmerName: 'Tam Bramble',
  speciesId: 'hare',
  speciesName: 'Hare',
  levels: Object.freeze([9, 9, 9, 9, 15]),
  rewardCoin: 100,
});

const STARTERS = Object.freeze({
  sprig: Object.freeze({
    speciesId: 'sprig',
    name: 'Sprig',
    types: ['Grass'],
    level: STARTER_LEVEL,
    sealTier: 'clay',
    pitch: 'A lively green shoot of Grass type with stubborn roots and quick leaves.',
  }),
  cindernewt: Object.freeze({
    speciesId: 'cindernewt',
    name: 'Cindernewt',
    types: ['Fire'],
    level: STARTER_LEVEL,
    sealTier: 'clay',
    pitch: 'A soot-dark Fire-type newt that sleeps in warm embers and strikes with spark.',
  }),
  merecolt: Object.freeze({
    speciesId: 'merecolt',
    name: 'Merecolt',
    types: ['Water'],
    level: STARTER_LEVEL,
    sealTier: 'clay',
    pitch: 'A swift Water-type river colt born of the shallows, cool-tempered and steady.',
  }),
});

const MARKET_CATALOG = Object.freeze({
  // Nick's design (Dec 26, 2026): Hollowbrook's humble village stall sells
  // only Clay Seals (25 coin) and Draughts (15 coin) at village prices.
  hollowbrook: Object.freeze([
    Object.freeze({
      id: 'clay',
      aliases: ['clay', 'clay-seal', 'clay seal'],
      name: 'Clay Seal',
      pluralName: 'Clay Seals',
      kind: 'seal',
      sealTier: 'clay',
      price: 25,
      description: 'A humble baked-clay binding disc sold from a cottage stall in Hollowbrook.',
    }),
    Object.freeze({
      id: 'draught',
      aliases: ['draught', 'healing-draught', 'healing draught'],
      name: 'Draught',
      pluralName: 'Draughts',
      kind: 'item',
      itemKey: 'draught',
      healAmount: 20,
      price: 15,
      description: 'A stoppered herbal draught that restores 20 health to a wounded monster.',
    }),
  ]),
  stonebridge: Object.freeze([
    Object.freeze({
      id: 'clay',
      aliases: ['clay', 'clay-seal', 'clay seal'],
      name: 'Clay Seal',
      pluralName: 'Clay Seals',
      kind: 'seal',
      sealTier: 'clay',
      price: 100,
      description: 'A humble baked-clay binding disc carried by every travelling tamer.',
    }),
    Object.freeze({
      id: 'iron',
      aliases: ['iron', 'iron-seal', 'iron seal'],
      name: 'Iron Seal',
      pluralName: 'Iron Seals',
      kind: 'seal',
      sealTier: 'iron',
      price: 250,
      description: 'A sturdy engraved iron binding disc forged for tougher wild monsters.',
    }),
    Object.freeze({
      id: 'draught',
      aliases: ['draught', 'healing-draught', 'healing draught'],
      name: 'Draught',
      pluralName: 'Draughts',
      kind: 'item',
      itemKey: 'draught',
      healAmount: 20,
      price: 100,
      description: 'A stoppered herbal draught that restores 20 health to a wounded monster.',
    }),
  ]),
  marshgate: Object.freeze([
    Object.freeze({
      id: 'clay',
      aliases: ['clay', 'clay-seal', 'clay seal'],
      name: 'Clay Seal',
      pluralName: 'Clay Seals',
      kind: 'seal',
      sealTier: 'clay',
      price: 100,
      description: 'A humble baked-clay binding disc carried by every travelling tamer.',
    }),
    Object.freeze({
      id: 'iron',
      aliases: ['iron', 'iron-seal', 'iron seal'],
      name: 'Iron Seal',
      pluralName: 'Iron Seals',
      kind: 'seal',
      sealTier: 'iron',
      price: 250,
      description: 'A sturdy engraved iron binding disc forged for tougher wild monsters.',
    }),
    Object.freeze({
      id: 'draught',
      aliases: ['draught', 'healing-draught', 'healing draught'],
      name: 'Draught',
      pluralName: 'Draughts',
      kind: 'item',
      itemKey: 'draught',
      healAmount: 20,
      price: 100,
      description: 'A stoppered herbal draught that restores 20 health to a wounded monster.',
    }),
  ]),
  thornbury: Object.freeze([
    Object.freeze({
      id: 'clay',
      aliases: ['clay', 'clay-seal', 'clay seal'],
      name: 'Clay Seal',
      pluralName: 'Clay Seals',
      kind: 'seal',
      sealTier: 'clay',
      price: 100,
      description: 'A humble baked-clay binding disc carried by every travelling tamer.',
    }),
    Object.freeze({
      id: 'iron',
      aliases: ['iron', 'iron-seal', 'iron seal'],
      name: 'Iron Seal',
      pluralName: 'Iron Seals',
      kind: 'seal',
      sealTier: 'iron',
      price: 250,
      description: 'A sturdy engraved iron binding disc forged for tougher wild monsters.',
    }),
    Object.freeze({
      id: 'draught',
      aliases: ['draught', 'healing-draught', 'healing draught'],
      name: 'Draught',
      pluralName: 'Draughts',
      kind: 'item',
      itemKey: 'draught',
      healAmount: 20,
      price: 100,
      description: 'A stoppered herbal draught that restores 20 health to a wounded monster.',
    }),
    Object.freeze({
      id: 'salve',
      aliases: ['salve', 'apothecary-salve', 'apothecary salve', 'remedy', 'status-remedy', 'status remedy'],
      name: 'Apothecary Salve',
      pluralName: 'Apothecary Salves',
      kind: 'item',
      itemKey: 'salve',
      curesStatus: true,
      price: 120,
      description: 'A bitter green apothecary salve that clears poison, paralysis, sleep, frost, or burn from a conscious monster.',
    }),
  ]),
});

const WARDENS = Object.freeze({
  'ossian-grey': Object.freeze({
    id: 'ossian-grey',
    name: 'Ossian Grey',
    title: 'Warden of the North Wall',
    townId: 'stonebridge',
    specialty: 'Rock',
    crestId: 'stone',
    crestName: 'Stone Crest',
    pageId: 'page-1',
    pageName: 'First Binding Page',
    defeatedFlag: 'wardenOssianDefeated',
    // Also recognize reasonable flag aliases the battle chunk might write.
    defeatedFlagAliases: Object.freeze([
      'wardenOssianDefeated',
      'ossianGreyDefeated',
      'wardenStonebridgeDefeated',
      'stonebridgeWardenDefeated',
      'warden_ossian_grey_defeated',
      'warden_stonebridge_defeated',
    ]),
  }),
  'maudlin-pyke': Object.freeze({
    id: 'maudlin-pyke',
    name: 'Maudlin Pyke',
    title: 'Warden of the River Ford',
    townId: 'marshgate',
    specialty: 'Water/Poison',
    crestId: 'fen',
    crestName: 'Fen Crest',
    pageId: 'page-2',
    pageName: 'Second Binding Page',
    defeatedFlag: 'wardenPykeDefeated',
    defeatedFlagAliases: Object.freeze([
      'wardenPykeDefeated',
      'maudlinPykeDefeated',
      'wardenMarshgateDefeated',
      'marshgateWardenDefeated',
      'warden_maudlin_pyke_defeated',
      'warden_marshgate_defeated',
    ]),
  }),
  'cassian-vole': Object.freeze({
    id: 'cassian-vole',
    name: 'Cassian Vole',
    title: "Warden of the King's Wood",
    townId: 'thornbury',
    specialty: 'Grass/Poison',
    crestId: 'thorn',
    crestName: 'Thorn Crest',
    pageId: 'page-3',
    pageName: 'Third Binding Page',
    defeatedFlag: 'wardenVoleDefeated',
    defeatedFlagAliases: Object.freeze([
      'wardenVoleDefeated',
      'cassianVoleDefeated',
      'wardenThornburyDefeated',
      'thornburyWardenDefeated',
      'warden_cassian_vole_defeated',
      'warden_thornbury_defeated',
    ]),
  }),
});

// Node graph: Hollowbrook <-> Lodge <-> Miller's Road <-> Stonebridge,
// with Bramble Farm branching west off The Miller's Road.
const PLACES = Object.freeze({
  hollowbrook: Object.freeze({
    id: 'hollowbrook',
    name: 'Hollowbrook',
    safe: true,
    isTown: true,
    dangerZone: false,
    hasStorage: true,
    hasMarket: true,
    marketName: 'the Hollowbrook village stall',
    neighbors: Object.freeze(['lodge']),
    services: Object.freeze(['home-rest', 'village-healer', 'storage', 'market']),
    description:
      'Hollowbrook is your small, unwalled home village nestled beneath the hills where the Binding Hollow lies, where a single cottage stall sells seals and draughts to travellers.',
    arrivalText:
      'You stand in Hollowbrook, where thatched roofs huddle without walls beneath the quiet hills.',
  }),
  lodge: Object.freeze({
    id: 'lodge',
    name: "The Royal Bestiarist's Lodge",
    safe: true,
    isTown: false,
    dangerZone: false,
    hasStorage: true,
    hasMarket: false,
    neighbors: Object.freeze(['hollowbrook', 'millers-road']),
    services: Object.freeze(['tutorial', 'starter-choice', 'storage']),
    description:
      "The Royal Bestiarist's timber lodge stands beside the lane out of Hollowbrook, stacked high with illuminated codices and clay discs.",
    arrivalText:
      "You enter the Royal Bestiarist's Lodge, smelling of parchment, tallow, and kiln-baked clay.",
  }),
  'millers-road': Object.freeze({
    id: 'millers-road',
    name: "The Miller's Road",
    safe: false,
    isTown: false,
    dangerZone: true,
    hasStorage: false,
    hasMarket: false,
    encounterZoneId: 'millers-road',
    neighbors: Object.freeze(['lodge', 'stonebridge', 'bramble-farm']),
    services: Object.freeze(['walk']),
    description:
      "The Miller's Road winds through high grass and hawthorn hedges between Hollowbrook's lane and the stone walls of Stonebridge.",
    arrivalText:
      "You step onto The Miller's Road, where tall grass rustles and no watchman keeps the peace.",
  }),
  'bramble-farm': Object.freeze({
    id: 'bramble-farm',
    name: 'Bramble Farm',
    safe: true,
    isTown: false,
    dangerZone: false,
    hasStorage: false,
    hasMarket: false,
    neighbors: Object.freeze(['millers-road']),
    services: Object.freeze(['rabbit-job']),
    description:
      'Bramble Farm is a small tenant farm west of the road, where cabbage rows and bean poles run down to a hawthorn hedge.',
    arrivalText:
      'You duck through the midway stile west of the road and come to Bramble Farm, where the smell of turned earth and cabbage hangs in the air.',
  }),
  stonebridge: Object.freeze({
    id: 'stonebridge',
    name: 'Stonebridge',
    safe: true,
    isTown: true,
    dangerZone: false,
    hasStorage: true,
    hasMarket: true,
    marketName: 'Stonebridge Market Square',
    wardenId: 'ossian-grey',
    neighbors: Object.freeze(['millers-road', 'fenwick-forest']),
    services: Object.freeze(['healers-hall', 'market-square', 'warden-gate', 'storage']),
    description:
      "Stonebridge is a walled market town guarding the river crossing, home to a healer's hall, a bustling market square, and Warden Ossian Grey's gate.",
    arrivalText:
      'You pass under the North Gate into Stonebridge, safe within its stone walls and the King\'s peace.',
  }),
  'fenwick-forest': Object.freeze({
    id: 'fenwick-forest',
    name: 'Fenwick Forest',
    safe: false,
    isTown: false,
    dangerZone: true,
    hasStorage: false,
    hasMarket: false,
    encounterZoneId: 'fenwick-forest',
    neighbors: Object.freeze(['stonebridge', 'marshgate']),
    services: Object.freeze(['walk']),
    description:
      'Fenwick Forest is a deep, mossy wood of alder and birch stretching between Stonebridge and Marshgate, where wild monsters stir quietly across the whole forest floor.',
    arrivalText:
      'You step beneath the dripping boughs of Fenwick Forest, where moss muffles your boots and no watchman walks.',
  }),
  marshgate: Object.freeze({
    id: 'marshgate',
    name: 'Marshgate',
    safe: true,
    isTown: true,
    dangerZone: false,
    hasStorage: true,
    hasMarket: true,
    marketName: 'Marshgate Market Square',
    wardenId: 'maudlin-pyke',
    neighbors: Object.freeze(['fenwick-forest', 'thornwilds']),
    services: Object.freeze(['healers-hall', 'market-square', 'reed-cutters-guild', 'warden-gate', 'storage']),
    description:
      "Marshgate is a walled fen-town standing over the river ford, home to a healer's hall, a market square, the reed-cutters' guild, and Warden Maudlin Pyke's gate.",
    arrivalText:
      "You pass through the timbered fen gate into Marshgate, where stone walls and torchlight hold the King's peace above the reeds.",
  }),
  thornwilds: Object.freeze({
    id: 'thornwilds',
    name: 'The Thornwilds',
    safe: false,
    isTown: false,
    dangerZone: true,
    hasStorage: false,
    hasMarket: false,
    encounterZoneId: 'thornwilds',
    neighbors: Object.freeze(['marshgate', 'thornbury']),
    services: Object.freeze(['walk']),
    description:
      'The Thornwilds are a tangled stretch of blackthorn and bramble between Marshgate and Thornbury where the untamed wilds push hard against the road.',
    arrivalText:
      'You step into The Thornwilds, where dense briars crowd the cart track and wild monsters watch from the thorns.',
  }),
  thornbury: Object.freeze({
    id: 'thornbury',
    name: 'Thornbury',
    safe: true,
    isTown: true,
    dangerZone: false,
    hasStorage: true,
    hasMarket: true,
    marketName: 'Thornbury Market Square and Apothecary',
    wardenId: 'cassian-vole',
    neighbors: Object.freeze(['thornwilds']),
    services: Object.freeze(['healers-hall', 'market-square', 'apothecary', 'warden-gate', 'storage']),
    description:
      "Thornbury is a walled town at the edge of the King's Wood, home to a healer's hall, a market square with its apothecary of status remedies, the hedge courts, and Warden Cassian Vole's gate.",
    arrivalText:
      "You pass beneath the thorn-carved arch into Thornbury, safe within its walls and the scent of the apothecary's drying herbs.",
  }),
});

const PLACE_ORDER = Object.freeze([
  'hollowbrook',
  'lodge',
  'millers-road',
  'bramble-farm',
  'stonebridge',
  'fenwick-forest',
  'marshgate',
  'thornwilds',
  'thornbury',
]);

function getPlace(locationId) {
  if (!locationId) return null;
  return PLACES[locationId] || null;
}

function isSafeLocation(locationId) {
  const place = getPlace(locationId);
  return Boolean(place && place.safe);
}

function getNeighbors(locationId) {
  const place = getPlace(locationId);
  if (!place) return [];
  return place.neighbors.map((id) => PLACES[id]).filter(Boolean);
}

function getMarketCatalog(locationId = 'stonebridge') {
  return MARKET_CATALOG[locationId] || [];
}

__exports.MAX_PARTY_SIZE = MAX_PARTY_SIZE;
__exports.STARTER_LEVEL = STARTER_LEVEL;
__exports.LODGE_GIFT = LODGE_GIFT;
__exports.LESSON_GIFT = LESSON_GIFT;
__exports.HEALERS_HALL_FEE = HEALERS_HALL_FEE;
__exports.RABBIT_JOB = RABBIT_JOB;
__exports.STARTERS = STARTERS;
__exports.MARKET_CATALOG = MARKET_CATALOG;
__exports.WARDENS = WARDENS;
__exports.PLACES = PLACES;
__exports.PLACE_ORDER = PLACE_ORDER;
__exports.getPlace = getPlace;
__exports.isSafeLocation = isSafeLocation;
__exports.getNeighbors = getNeighbors;
__exports.getMarketCatalog = getMarketCatalog;

});

__define("world/world.js", function (__exports, __require, __dynImport) {
// Core world actions for SEALBOUND (Chunk 2: World).
// Places, travel node graph, Lodge tutorial + starter choice, Miller's Road Z1
// step encounters, Stonebridge healer/market/warden gate, and safe-zone storage.
//
// Every player-visible event is emitted as a full spoken sentence { type, text }.
// Original medieval-fantasy register only; never reveals the Iron Seal secret.

const {
  createEventCollector,
  createMonsterInstance,
  ensureWorldStateShape,
  getMaxHp,
  getSpeciesName,
  healMonster,
  normalizeSpeciesId,
  resolveRng,
} = __require("world/engine-bridge.js");
const {
  Z1_MILLERS_ROAD,
  rollEncounterSlot,
  rollStepTriggersEncounter,
} = __require("world/encounters-z1.js");
const { Z2_FENWICK_FOREST } = __require("world/encounters-z2.js");
const { Z3_THORNWILDS } = __require("world/encounters-z3.js");

const ENCOUNTER_TABLES = Object.freeze({
  'millers-road': Z1_MILLERS_ROAD,
  'fenwick-forest': Z2_FENWICK_FOREST,
  thornwilds: Z3_THORNWILDS,
});

function getEncounterTable(zoneId) {
  if (!zoneId) return null;
  return ENCOUNTER_TABLES[zoneId] || null;
}
const {
  HEALERS_HALL_FEE,
  LESSON_GIFT,
  LODGE_GIFT,
  MARKET_CATALOG,
  MAX_PARTY_SIZE,
  PLACES,
  RABBIT_JOB,
  STARTER_LEVEL,
  STARTERS,
  WARDENS,
  getMarketCatalog,
  getNeighbors,
  getPlace,
  isSafeLocation,
} = __require("world/places.js");

const ROAD_QUIET_LINES = Object.freeze([
  "You walk along The Miller's Road while wind bends the tall hawthorn grass.",
  'Crows scatter from a dry-stone wall ahead, leaving the cart track quiet.',
  'Your boots crunch over loose gravel as the road dips past an old millstone.',
  'Tall reeds rustle in the ditch beside the road, though nothing steps forth.',
  'You pause to listen to the hedgerow, hearing only distant water and wind.',
]);

const FOREST_QUIET_LINES = Object.freeze([
  'You step quietly across the mossy floor of Fenwick Forest beneath dripping alder boughs.',
  'Pale moths lift from a rotting log as you pass deeper into the green dusk of the wood.',
  'Water seeps from black fern roots beside the trail, though nothing stirs from the trees.',
  'A distant owl calls through the birch canopy, leaving the forest floor hushed around you.',
  'Fine cobwebs catch the mist between two fallen oaks while the path ahead stays quiet.',
]);

const THORNWILDS_QUIET_LINES = Object.freeze([
  'You push past knotted blackthorn hedges along the sunken cart track of The Thornwilds.',
  'Briars tug at your cloak as wind rattles dry husks across the overgrown wilds.',
  'You pause at a bend choked with bramble, listening closely as the brush settles back into silence.',
  'Dark berries glisten inside the thorn wall while the path ahead stays clear for now.',
  'Dry leaves skitter over cracked flagstones half-swallowed by creeping roots.',
]);

const VISIT_FLAGS = Object.freeze({
  hollowbrook: 'visitedHollowbrook',
  lodge: 'visitedLodge',
  'millers-road': 'visitedMillersRoad',
  'bramble-farm': 'visitedBrambleFarm',
  stonebridge: 'visitedStonebridge',
  'fenwick-forest': 'visitedFenwickForest',
  marshgate: 'visitedMarshgate',
  thornwilds: 'visitedThornwilds',
  thornbury: 'visitedThornbury',
});

function hasConsciousMonster(state) {
  return state.party.some((m) => m && Number(m.hp) > 0);
}

// In play a monster is called by its nickname when the player has given
// it one; the true species name is only the fallback. (The Bestiary and
// species data always keep the true species name.)
function displayNameOf(monster, engine) {
  if (monster && typeof monster.nickname === 'string' && monster.nickname.trim()) {
    return monster.nickname.trim();
  }
  return getSpeciesName(monster.speciesId, engine);
}

function healWholeParty(state, engine) {
  let healedCount = 0;
  for (const monster of state.party) {
    if (healMonster(monster, engine)) {
      healedCount += 1;
    }
  }
  return healedCount;
}

function resolveCatalogItem(locationId, itemInput) {
  const catalog = getMarketCatalog(locationId);
  if (!itemInput || typeof itemInput !== 'string') return null;
  const key = itemInput.trim().toLowerCase();
  return (
    catalog.find(
      (entry) =>
        entry.id === key ||
        entry.name.toLowerCase() === key ||
        entry.aliases.includes(key),
    ) || null
  );
}

/**
 * Check whether a warden has been defeated, honoring flags written by the battle chunk
 * as well as awarded crests in state.player.badges.crests.
 */
function isWardenDefeated(state, wardenId = 'ossian-grey') {
  ensureWorldStateShape(state);
  const warden = WARDENS[wardenId];
  if (!warden) return false;

  for (const flagName of warden.defeatedFlagAliases) {
    if (state.flags[flagName]) return true;
  }

  const crests = state.player.badges.crests || [];
  const lowered = crests.map((c) => String(c).toLowerCase());
  if (
    lowered.includes(warden.crestId) ||
    lowered.includes(warden.crestName.toLowerCase()) ||
    lowered.includes(warden.townId) ||
    lowered.includes(warden.id)
  ) {
    return true;
  }

  return false;
}

/**
 * Mark a warden as defeated in state flags (helper for battle chunk or tests).
 */
function markWardenDefeated(state, wardenId = 'ossian-grey') {
  ensureWorldStateShape(state);
  const warden = WARDENS[wardenId];
  if (!warden) return false;
  state.flags[warden.defeatedFlag] = true;
  return true;
}

/**
 * Emit a full-sentence description of the player's current location, services, and exits.
 */
function describeLocation(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const place = getPlace(state.player.location);

  if (!place) {
    emit('error', 'You seem lost beyond the charted roads of the realm.');
    return { ok: false, place: null, events };
  }

  emit('narration', place.description);

  if (place.safe) {
    emit('narration', `${place.name} is a safe place where no wild monsters attack.`);
  } else {
    emit('warning', `${place.name} lies in the untamed wilds, where wild monsters roam the grass.`);
  }

  const exits = getNeighbors(place.id).map((n) => n.name);
  if (exits.length === 1) {
    emit('narration', `From here, the road leads to ${exits[0]}.`);
  } else if (exits.length > 1) {
    const last = exits[exits.length - 1];
    const head = exits.slice(0, -1).join(', ');
    emit('narration', `From here, roads lead to ${head} and ${last}.`);
  }

  return { ok: true, place, events };
}

/**
 * Return structured actions available at the player's current location for UI menus.
 */
function getAvailableActions(state) {
  ensureWorldStateShape(state);
  const place = getPlace(state.player.location);
  if (!place) return [];

  const actions = [];

  if (place.id === 'hollowbrook') {
    actions.push({ id: 'home-rest', label: 'Rest at home', kind: 'service' });
    actions.push({ id: 'village-healer', label: 'Visit the village healer', kind: 'service' });
    actions.push({ id: 'village-stall', label: 'Browse the village stall', kind: 'shop' });
  }

  if (place.id === 'bramble-farm') {
    if (!state.flags.rabbitJobCompleted) {
      actions.push({
        id: 'rabbit-job',
        label: 'Help with the rabbit problem',
        kind: 'job',
        enabled: hasConsciousMonster(state),
      });
    } else {
      actions.push({ id: 'talk-farmer', label: 'Speak with Farmer Tam Bramble', kind: 'story' });
    }
  }

  if (place.id === 'lodge') {
    if (!state.flags.lodgeTutorialSeen) {
      actions.push({ id: 'lodge-tutorial', label: 'Speak with the Royal Bestiarist', kind: 'story' });
    }
    if (!state.flags.starterChosen) {
      for (const starter of Object.values(STARTERS)) {
        actions.push({
          id: `choose-starter:${starter.speciesId}`,
          label: `Choose ${starter.name} (${starter.types.join('/')}, Level ${starter.level})`,
          kind: 'starter',
          speciesId: starter.speciesId,
        });
      }
    } else {
      actions.push({ id: 'lodge-tutorial', label: 'Speak with the Royal Bestiarist', kind: 'story' });
    }
  }

  if (place.id === 'millers-road') {
    actions.push({
      id: 'walk-road',
      label: "Walk along The Miller's Road",
      kind: 'explore',
      enabled: hasConsciousMonster(state),
    });
  }

  if (place.id === 'stonebridge') {
    actions.push({ id: 'healers-hall', label: "Visit the Healer's Hall", kind: 'service' });
    actions.push({ id: 'market-square', label: 'Browse the Market Square', kind: 'shop' });
    const defeated = isWardenDefeated(state, 'ossian-grey');
    actions.push({
      id: 'warden-gate',
      label: defeated
        ? 'Speak with Warden Ossian Grey at the Warden Gate'
        : 'Challenge Warden Ossian Grey at the Warden Gate',
      kind: 'warden',
      defeated,
    });
  }

  if (place.id === 'fenwick-forest') {
    actions.push({
      id: 'walk-forest',
      label: 'Walk through Fenwick Forest',
      kind: 'explore',
      enabled: hasConsciousMonster(state),
    });
  }

  if (place.id === 'marshgate') {
    actions.push({ id: 'healers-hall', label: "Visit the Healer's Hall", kind: 'service' });
    actions.push({ id: 'market-square', label: 'Browse the Market Square', kind: 'shop' });
    actions.push({ id: 'reed-cutters-guild', label: "Visit the Reed-Cutters' Guild", kind: 'story' });
    const defeated = isWardenDefeated(state, 'maudlin-pyke');
    actions.push({
      id: 'warden-gate',
      label: defeated
        ? 'Speak with Warden Maudlin Pyke at the Warden Gate'
        : 'Challenge Warden Maudlin Pyke at the Warden Gate',
      kind: 'warden',
      defeated,
    });
  }

  if (place.id === 'thornwilds') {
    actions.push({
      id: 'walk-thornwilds',
      label: 'Walk through The Thornwilds',
      kind: 'explore',
      enabled: hasConsciousMonster(state),
    });
  }

  if (place.id === 'thornbury') {
    actions.push({ id: 'healers-hall', label: "Visit the Healer's Hall", kind: 'service' });
    actions.push({ id: 'market-square', label: 'Browse the Market Square and Apothecary', kind: 'shop' });
    const defeated = isWardenDefeated(state, 'cassian-vole');
    actions.push({
      id: 'warden-gate',
      label: defeated
        ? 'Speak with Warden Cassian Vole at the Warden Gate'
        : 'Challenge Warden Cassian Vole at the Warden Gate',
      kind: 'warden',
      defeated,
    });
  }

  if (place.hasStorage) {
    actions.push({
      id: 'storage',
      label: 'Manage party and Seal storage',
      kind: 'storage',
      partyCount: state.party.length,
      storageCount: state.storage.length,
    });
  }

  for (const neighbor of getNeighbors(place.id)) {
    const blockedByStarter = neighbor.dangerZone && state.party.length === 0;
    actions.push({
      id: `travel:${neighbor.id}`,
      label: `Travel to ${neighbor.name}`,
      kind: 'travel',
      destinationId: neighbor.id,
      enabled: !blockedByStarter,
    });
  }

  return actions;
}

/**
 * Move along an adjacent edge of the node graph:
 *   hollowbrook <-> lodge <-> millers-road <-> stonebridge,
 *   with bramble-farm branching off millers-road.
 */
function moveTo(state, destinationId, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const current = getPlace(state.player.location);
  const target = getPlace(destinationId);

  if (!target) {
    emit('error', `There is no known place called ${String(destinationId)}.`);
    return { ok: false, moved: false, location: state.player.location, events };
  }

  if (current && current.id === target.id) {
    emit('narration', `You are already at ${target.name}.`);
    return { ok: true, moved: false, location: target.id, place: target, events };
  }

  if (!current || !current.neighbors.includes(target.id)) {
    const reachable = current
      ? getNeighbors(current.id).map((n) => n.name).join(' or ')
      : 'nowhere';
    emit(
      'error',
      `You cannot travel directly to ${target.name} from ${current ? current.name : 'here'}; you may travel to ${reachable}.`,
    );
    return { ok: false, moved: false, location: state.player.location, events };
  }

  if (target.dangerZone && state.party.length === 0) {
    emit(
      'warning',
      "The Royal Bestiarist calls you back before you reach The Miller's Road, warning that no tamer walks the wilds without a bound partner.",
    );
    return { ok: false, moved: false, location: state.player.location, blocked: 'no-starter', events };
  }

  if (target.dangerZone && !hasConsciousMonster(state)) {
    emit(
      'warning',
      'Every monster on your belt is spent and cannot fight; rest or visit a healer before entering the wilds.',
    );
    return { ok: false, moved: false, location: state.player.location, blocked: 'party-fainted', events };
  }

  state.player.location = target.id;
  if (VISIT_FLAGS[target.id]) {
    state.flags[VISIT_FLAGS[target.id]] = true;
  }
  if (target.isTown) {
    state.flags.lastSafeTown = target.id;
  }

  emit('travel', `You leave ${current.name} and take the road to ${target.name}.`);
  emit('travel', target.arrivalText);

  if (target.id === 'lodge' && !state.flags.lodgeTutorialSeen && !options.skipTutorial) {
    const tut = runLodgeTutorial(state, options);
    events.push(...tut.events);
  }

  return { ok: true, moved: true, location: target.id, place: target, events };
}

/**
 * Hollowbrook: rest at home for a free full heal.
 */
function restAtHome(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== 'hollowbrook') {
    emit('error', 'Your home lies back in Hollowbrook, not here.');
    return { ok: false, healedCount: 0, events };
  }

  state.flags.restedAtHome = true;
  state.flags.lastSafeTown = 'hollowbrook';

  if (state.party.length === 0) {
    emit(
      'heal',
      "You rest beside the hearth at home in Hollowbrook, gathering your strength before walking to the Royal Bestiarist's Lodge.",
    );
    return { ok: true, healedCount: 0, events };
  }

  const healedCount = healWholeParty(state, options.engine);
  if (healedCount > 0) {
    emit(
      'heal',
      'You rest through the night at home in Hollowbrook, and every monster in your party wakes hale and at full health.',
    );
  } else {
    emit(
      'heal',
      'You share a quiet rest by the hearth at home in Hollowbrook, keeping your party hale and ready for the road.',
    );
  }

  return { ok: true, healedCount, events };
}

/**
 * Hollowbrook: visit the village healer for a free full heal.
 */
function visitVillageHealer(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== 'hollowbrook') {
    emit('error', 'Hollowbrook\'s village healer tends only those inside Hollowbrook.');
    return { ok: false, healedCount: 0, events };
  }

  state.flags.usedHollowbrookHealer = true;
  state.flags.lastSafeTown = 'hollowbrook';

  if (state.party.length === 0) {
    emit(
      'heal',
      'The village healer offers you a warm blessing and tells you to return whenever your future partners need mending.',
    );
    return { ok: true, healedCount: 0, events };
  }

  const healedCount = healWholeParty(state, options.engine);
  if (healedCount > 0) {
    emit(
      'heal',
      'The village healer binds wounds with poultice and herb at no charge, restoring your entire party to full health.',
    );
  } else {
    emit(
      'heal',
      'The village healer inspects your Seals at no charge and confirms that every monster in your party is already at full strength.',
    );
  }

  return { ok: true, healedCount, events };
}

/**
 * The Royal Bestiarist's Lodge: one-time tutorial sequence on the narration bus.
 */
function runLodgeTutorial(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== 'lodge') {
    emit('error', "The Royal Bestiarist waits inside the Royal Bestiarist's Lodge, not here.");
    return { ok: false, replayed: false, events };
  }

  if (state.flags.lodgeTutorialSeen) {
    if (!state.flags.starterChosen) {
      emit(
        'tutorial',
        'The Royal Bestiarist gestures toward the three resting Seals on the oak table and asks whether you will choose Sprig, Cindernewt, or Merecolt.',
      );
    } else {
      const partnerName = getSpeciesName(state.flags.starterSpeciesId, options.engine);
      emit(
        'tutorial',
        `The Royal Bestiarist nods warmly at you and your ${partnerName}, urging you onward toward Stonebridge and Warden Ossian Grey.`,
      );
    }
    return { ok: true, firstTime: false, events };
  }

  state.flags.lodgeTutorialSeen = true;

  emit(
    'tutorial',
    'An elderly scholar in ink-stained wool rises from a lectern and introduces himself as the Royal Bestiarist, keeper of the realm\'s codex.',
  );
  emit(
    'tutorial',
    'He speaks in a low voice of the Bound One stirring beneath the hills behind Hollowbrook, warning that the distant Crown has quietly written your unwalled village off.',
  );
  emit(
    'tutorial',
    'To renew the ancient binding, you must walk the warden ladder and win each warden\'s crest and torn binding page, starting with Warden Ossian Grey in Stonebridge.',
  );
  emit(
    'tutorial',
    'A tamer carries at most six filled Seals on their belt; any extra monsters you seal are sent to safe storage, where you may swap them in any safe place.',
  );
  emit(
    'tutorial',
    'Every wild monster you bind earns its illuminated page in the Bestiary, and three young partners await on the table before you.',
  );
  emit(
    'tutorial',
    `You may choose Sprig the Grass shoot, Cindernewt the Fire newt, or Merecolt the Water colt, each ready to begin at level ${STARTER_LEVEL}.`,
  );

  return { ok: true, firstTime: true, events };
}

/**
 * The Royal Bestiarist's Lodge: choose starter (Sprig, Cindernewt, or Merecolt at L5)
 * and receive the Bestiary, 5 Clay Seals, 300 coin, and ONE extra Clay Seal as a
 * free teaching gift while the Bestiarist explains capturing through play.
 */
function chooseStarter(state, starterInput, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== 'lodge') {
    emit('error', "You may choose your first partner only inside the Royal Bestiarist's Lodge.");
    return { ok: false, starter: null, events };
  }

  if (state.flags.starterChosen) {
    const existingName = getSpeciesName(state.flags.starterSpeciesId, options.engine);
    emit(
      'error',
      `You have already bound ${existingName} as your first partner and may not take another from the table.`,
    );
    return { ok: false, starter: null, events };
  }

  const normalized = normalizeSpeciesId(starterInput);
  const starterDef = STARTERS[normalized];
  if (!starterDef) {
    emit(
      'error',
      'The Royal Bestiarist holds out only three Seals: Sprig, Cindernewt, or Merecolt.',
    );
    return { ok: false, starter: null, events };
  }

  const starterInstance = createMonsterInstance(starterDef.speciesId, STARTER_LEVEL, {
    sealTier: starterDef.sealTier,
    engine: options.engine,
  });

  state.party.push(starterInstance);
  state.bestiary.seen[starterDef.speciesId] = true;
  state.bestiary.sealed[starterDef.speciesId] = true;

  state.flags.lodgeTutorialSeen = true;
  state.flags.starterChosen = true;
  state.flags.starterSpeciesId = starterDef.speciesId;
  state.flags.hasBestiary = true;

  state.seals.clay += LODGE_GIFT.claySeals + LESSON_GIFT.claySeals;
  state.player.coin += LODGE_GIFT.coin;

  emit(
    'starter',
    `You lift the warm Clay Seal of ${starterDef.name}, and the level ${STARTER_LEVEL} ${starterDef.types.join('/')} monster answers your mark and joins your party.`,
  );
  emit(
    'item',
    'The Royal Bestiarist places the leather-bound Bestiary into your hands, its first illuminated page already gleaming with your partner\'s likeness.',
  );
  emit(
    'item',
    `He counts ${LODGE_GIFT.claySeals} empty Clay Seals onto the table for your belt so you may bind wild monsters along The Miller's Road.`,
  );
  emit(
    'coin',
    `He adds a purse of ${LODGE_GIFT.coin} coin to see you to Stonebridge, bringing your purse to ${state.player.coin} coin.`,
  );
  // The teaching beat (Nick's design, Dec 26, 2026): one free lesson Seal,
  // and the capture lesson taught in the moment the player gains a partner.
  emit(
    'tutorial',
    'Then he presses one more Clay Seal into your palm and tells you this one is a free teaching gift, given so that you may learn the binding craft by doing it.',
  );
  emit(
    'tutorial',
    'He bids you first weaken a wild monster in battle and bring its health low, and only then throw your Seal at it.',
  );
  emit(
    'tutorial',
    'A monster worn down and weary is far easier to bind than one still fresh and full of fight, he explains with a knowing tap of his finger.',
  );
  emit(
    'tutorial',
    'Once the Seal closes and holds, the monster is truly yours, and it will take its place in your party at your side.',
  );

  return {
    ok: true,
    starter: starterInstance,
    granted: {
      bestiary: true,
      claySeals: LODGE_GIFT.claySeals,
      lessonClaySeals: LESSON_GIFT.claySeals,
      coin: LODGE_GIFT.coin,
    },
    events,
  };
}

/**
 * The Miller's Road (danger zone Z1): take one walk step and roll the exact Z1
 * encounter table from ../../game/encounters.json.
 * Returns an encounter payload ready for battle's runBattle(state, enemyTeam, options).
 */
function walkStep(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const place = getPlace(state.player.location);

  if (!place || !place.dangerZone) {
    const safeName = place ? place.name : 'this place';
    emit(
      'narration',
      `You stroll through ${safeName} in peace, for wild monsters do not attack inside safe places.`,
    );
    return { ok: false, encountered: false, encounter: null, events };
  }

  if (state.party.length === 0) {
    emit(
      'warning',
      "You have no bound partner to guard you on The Miller's Road; return to the Royal Bestiarist's Lodge.",
    );
    return { ok: false, encountered: false, encounter: null, events };
  }

  if (!hasConsciousMonster(state)) {
    emit(
      'warning',
      'Your party has no strength left to press forward; return to Hollowbrook or Stonebridge to heal.',
    );
    return { ok: false, encountered: false, encounter: null, events };
  }

  const table =
    options.encounterTable ||
    getEncounterTable(place.encounterZoneId) ||
    Z1_MILLERS_ROAD;
  const rng = resolveRng(options);

  state.flags.roadSteps = (state.flags.roadSteps || 0) + 1;

  const triggered =
    options.forceEncounter === true ||
    rollStepTriggersEncounter(table, rng, options.stepRate ?? null);

  if (!triggered) {
    const quietPool =
      table.id === 'fenwick-forest'
        ? FOREST_QUIET_LINES
        : table.id === 'thornwilds'
          ? THORNWILDS_QUIET_LINES
          : ROAD_QUIET_LINES;
    const lineIndex = Math.floor(rng() * quietPool.length);
    emit('narration', quietPool[lineIndex] || quietPool[0]);
    return {
      ok: true,
      encountered: false,
      encounter: null,
      stepCount: state.flags.roadSteps,
      events,
    };
  }

  const slot = rollEncounterSlot(table, rng);
  const wildMonster = createMonsterInstance(slot.speciesId, slot.level, {
    sealTier: null,
    engine: options.engine,
  });

  state.bestiary.seen[slot.speciesId] = true;

  const encounter = {
    kind: 'wild',
    zoneId: table.id,
    zoneName: table.name,
    slot: slot.slot,
    speciesId: slot.speciesId,
    speciesName: slot.species,
    level: slot.level,
    monster: wildMonster,
    enemyTeam: [wildMonster],
    battleOptions: {
      canFlee: true,
      canSeal: true,
      isWarden: false,
      zoneId: table.id,
    },
  };

  if (table.id === 'fenwick-forest') {
    emit(
      'encounter',
      `A wild ${slot.species} of level ${slot.level} emerges from the mossy undergrowth of ${table.name}!`,
    );
  } else if (table.id === 'thornwilds') {
    emit(
      'encounter',
      `A wild ${slot.species} of level ${slot.level} lunges from the tangled briars of ${table.name}!`,
    );
  } else {
    emit(
      'encounter',
      `A wild ${slot.species} of level ${slot.level} bursts from the roadside grass along ${table.name}!`,
    );
  }

  return {
    ok: true,
    encountered: true,
    encounter,
    stepCount: state.flags.roadSteps,
    events,
  };
}

/**
 * Convenience helper: take walk steps on The Miller's Road until a wild encounter triggers
 * (or maxSteps is reached). Preserves exact per-step Z1 probabilities.
 */
function walkUntilEncounter(state, options = {}) {
  const maxSteps = Math.max(1, Number(options.maxSteps) || 100);
  const rng = resolveRng(options);
  const collectedEvents = [];
  let stepsTaken = 0;

  for (let i = 0; i < maxSteps; i += 1) {
    const res = walkStep(state, { ...options, rng, seed: undefined });
    collectedEvents.push(...res.events);
    if (!res.ok) {
      return {
        ok: false,
        encountered: false,
        encounter: null,
        stepsTaken,
        events: collectedEvents,
      };
    }
    stepsTaken += 1;
    if (res.encountered) {
      return {
        ok: true,
        encountered: true,
        encounter: res.encounter,
        stepsTaken,
        events: collectedEvents,
      };
    }
  }

  return {
    ok: true,
    encountered: false,
    encounter: null,
    stepsTaken,
    events: collectedEvents,
  };
}

/**
 * Stonebridge: visit the Healer's Hall for full party healing.
 * Nick's design (Dec 26, 2026): deliberate healing here costs a flat fee of
 * HEALERS_HALL_FEE coin for the whole party. A party that needs no tending is
 * checked for free; a purse short of the fee is refused kindly and healed not
 * at all. Hollowbrook healing (home rest and the village healer) stays free,
 * and the whiteout rescue never routes through this function, so it is never
 * charged.
 *
 * Charity rule (release must-fix, Dec 26, 2026): the one exception to the
 * fee is a belt with EVERY monster fallen. Such a tamer cannot pay the fee
 * by fighting, cannot walk the road home, and cannot face the Warden, so a
 * refusal would brick the chronicle outright. The hall therefore tends a
 * fully-fallen belt for nothing, whatever the purse holds.
 */
function visitHealersHall(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const place = getPlace(state.player.location);
  const hasHall = Boolean(place && place.services && place.services.includes('healers-hall'));

  if (!hasHall) {
    emit('error', "Stonebridge's Healer's Hall stands inside the walls of Stonebridge, not here.");
    return { ok: false, healedCount: 0, charged: 0, events };
  }

  const townId = place.id;
  const townName = place.name;
  const usedFlag =
    townId === 'stonebridge'
      ? 'usedStonebridgeHealer'
      : townId === 'marshgate'
        ? 'usedMarshgateHealer'
        : townId === 'thornbury'
          ? 'usedThornburyHealer'
          : `used_${townId}_healer`;

  if (state.party.length === 0) {
    state.flags[usedFlag] = true;
    state.flags.lastSafeTown = townId;
    emit(
      'heal',
      `The attendants of ${townName}'s Healer's Hall welcome you and explain that the hall asks a fee of ${HEALERS_HALL_FEE} coin for its tending, though your own hearth in Hollowbrook will always take you in for free.`,
    );
    return { ok: true, healedCount: 0, charged: 0, events };
  }

  const needsHealing = state.party.some(
    (monster) => monster.hp < getMaxHp(monster, options.engine) || Boolean(monster.status),
  );

  if (needsHealing && state.player.coin < HEALERS_HALL_FEE) {
    // Charity rule: a belt with every monster fallen is never turned away.
    // Such a tamer has no way to earn the fee, reach Hollowbrook, or face
    // the Warden, so refusing here would permanently brick the save.
    const wholeBeltFallen = state.party.every((monster) => monster.hp <= 0);
    if (wholeBeltFallen) {
      state.flags[usedFlag] = true;
      state.flags.lastSafeTown = townId;
      const charityHealedCount = healWholeParty(state, options.engine);
      emit(
        'heal',
        `The attendants of ${townName}'s Healer's Hall look upon your belt, where every monster lies fallen, and they wave your purse aside and tend your monsters back to full health for nothing, for the hall takes no coin from a tamer whose partners cannot stand.`,
      );
      return { ok: true, healedCount: charityHealedCount, charged: 0, charity: true, events };
    }

    emit(
      'heal',
      `The attendants of ${townName}'s Healer's Hall shake their heads kindly and explain that the hall cannot tend your party for free, for its candles, herbs, and bandages must all be bought, and the fee is ${HEALERS_HALL_FEE} coin.`,
    );
    emit(
      'heal',
      'They urge you to carry your monsters home to Hollowbrook instead, where your own hearth and the village healer will always take you in at no charge.',
    );
    return { ok: false, healedCount: 0, charged: 0, refused: true, events };
  }

  state.flags[usedFlag] = true;
  state.flags.lastSafeTown = townId;

  const healedCount = healWholeParty(state, options.engine);
  if (healedCount > 0) {
    state.player.coin -= HEALERS_HALL_FEE;
    emit(
      'heal',
      `The attendants of ${townName}'s Healer's Hall tend your Seals and restore every monster in your party to full health, and you pay the hall's fee of ${HEALERS_HALL_FEE} coin, leaving ${state.player.coin} coin in your purse.`,
    );
    return { ok: true, healedCount, charged: HEALERS_HALL_FEE, events };
  }

  emit(
    'heal',
    `The attendants of ${townName}'s Healer's Hall check your Seals and find your entire party already hale, so they ask no fee at all.`,
  );

  return { ok: true, healedCount, charged: 0, events };
}

/**
 * Unified healing dispatcher for the current safe location.
 */
function healAtLocation(state, options = {}) {
  ensureWorldStateShape(state);
  if (state.player.location === 'hollowbrook') {
    return options.source === 'home'
      ? restAtHome(state, options)
      : visitVillageHealer(state, options);
  }
  const place = getPlace(state.player.location);
  if (place && place.services && place.services.includes('healers-hall')) {
    return visitHealersHall(state, options);
  }
  const { events, emit } = createEventCollector(options);
  emit(
    'error',
    `There is no healer stationed at ${place ? place.name : 'this location'}; travel to Hollowbrook or Stonebridge to mend your party.`,
  );
  return { ok: false, healedCount: 0, events };
}

/**
 * Buy from the market at the player's current location: the Hollowbrook
 * village stall (Clay Seals 25, Draughts 15) or Stonebridge Market Square
 * (Clay Seals 100, Iron Seals 250, Draughts 100).
 */
function buyItem(state, itemInput, quantity = 1, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const place = getPlace(state.player.location);

  if (!place || !place.hasMarket) {
    emit(
      'error',
      `There is no market at ${place ? place.name : 'this location'}; supplies are sold at the village stall in Hollowbrook and at the Market Square in Stonebridge.`,
    );
    return { ok: false, purchased: null, events };
  }

  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    emit('error', 'Tell the stallkeeper a whole number of items you wish to buy.');
    return { ok: false, purchased: null, events };
  }

  const item = resolveCatalogItem(place.id, itemInput);
  if (!item) {
    const stock = MARKET_CATALOG[place.id]
      .map((entry) => `${entry.name} for ${entry.price} coin`)
      .join(', ');
    emit(
      'error',
      `That ware is not sold here; today they sell ${stock}.`,
    );
    return { ok: false, purchased: null, events };
  }

  const totalCost = item.price * qty;
  if (state.player.coin < totalCost) {
    const label = qty === 1 ? item.name : `${qty} ${item.pluralName}`;
    emit(
      'error',
      `You need ${totalCost} coin to buy ${label}, but your purse holds only ${state.player.coin} coin.`,
    );
    return { ok: false, purchased: null, totalCost, events };
  }

  state.player.coin -= totalCost;
  if (item.kind === 'seal') {
    state.seals[item.sealTier] += qty;
  } else if (item.kind === 'item') {
    state.items[item.itemKey] += qty;
  }

  const boughtLabel = qty === 1 ? `one ${item.name}` : `${qty} ${item.pluralName}`;
  emit(
    'shop',
    `You buy ${boughtLabel} at ${place.marketName || place.name} for ${totalCost} coin, leaving ${state.player.coin} coin in your purse.`,
  );

  return {
    ok: true,
    purchased: {
      id: item.id,
      name: item.name,
      quantity: qty,
      unitPrice: item.price,
      totalCost,
    },
    remainingCoin: state.player.coin,
    events,
  };
}

/**
 * Stonebridge Market Square: selling is disabled in the proof slice.
 */
function sellItem(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  emit(
    'shop',
    'The merchants of Stonebridge Market Square are not buying goods today.',
  );
  return { ok: false, events };
}

/**
 * Use a Draught outside battle to heal up to 20 HP on a party monster.
 */
function useDraught(state, partyIndex = 0, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.items.draught <= 0) {
    emit('error', 'You reach into your satchel, but you have no Draughts left.');
    return { ok: false, healed: 0, events };
  }

  const monster = state.party[partyIndex];
  if (!monster) {
    emit('error', 'There is no monster in that slot of your party.');
    return { ok: false, healed: 0, events };
  }

  const name = displayNameOf(monster, options.engine);
  if (monster.hp <= 0) {
    emit(
      'error',
      `A Draught cannot rouse a fallen ${name}; bring it to a healer in Hollowbrook or Stonebridge.`,
    );
    return { ok: false, healed: 0, events };
  }

  const maxHp = getMaxHp(monster, options.engine);
  if (monster.hp >= maxHp) {
    emit('narration', `Your ${name} is already at full health, so you save the Draught.`);
    return { ok: false, healed: 0, events };
  }

  const prevHp = monster.hp;
  monster.hp = Math.min(maxHp, monster.hp + 20);
  const healed = monster.hp - prevHp;
  state.items.draught -= 1;

  emit(
    'heal',
    `You unstopper a Draught for your ${name}, restoring ${healed} health to ${monster.hp} of ${maxHp}.`,
  );

  return { ok: true, healed, hp: monster.hp, maxHp, events };
}

/**
 * Use an Apothecary Salve outside battle to cure any active status ailment
 * (poison, paralysis, sleep, freeze, or burn) on a conscious party monster.
 */
function useSalve(state, partyIndex = 0, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if ((state.items.salve || 0) <= 0) {
    emit('error', 'You reach into your satchel, but you have no Apothecary Salves left.');
    return { ok: false, curedStatus: null, events };
  }

  const monster = state.party[partyIndex];
  if (!monster) {
    emit('error', 'There is no monster in that slot of your party.');
    return { ok: false, curedStatus: null, events };
  }

  const name = displayNameOf(monster, options.engine);
  if (monster.hp <= 0) {
    emit(
      'error',
      `An Apothecary Salve cannot rouse a fallen ${name}; bring it to a healer's hall first.`,
    );
    return { ok: false, curedStatus: null, events };
  }

  if (!monster.status) {
    emit('narration', `Your ${name} is free of any ailment, so you save the Apothecary Salve.`);
    return { ok: false, curedStatus: null, events };
  }

  const curedStatus = monster.status;
  monster.status = null;
  state.items.salve -= 1;

  emit(
    'heal',
    `You apply an Apothecary Salve to your ${name}, clearing its ${curedStatus} and restoring its steady breath.`,
  );

  return { ok: true, curedStatus, events };
}

/**
 * Marshgate: visit the Reed-Cutters' Guild beside the fen gate (place beat).
 */
function visitReedCuttersGuild(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== 'marshgate') {
    emit('error', "The reed-cutters' guildhall stands beside the fen gate in Marshgate, not here.");
    return { ok: false, events };
  }

  emit(
    'narration',
    'Beneath the thatched awning of the reed-cutters\' guildhall, wet sheaves of sedge dry beside tarred fen punts and long iron scythes.',
  );
  if (isWardenDefeated(state, 'maudlin-pyke')) {
    emit(
      'narration',
      'The guild-master raises a bundled reed in salute to the victor of the River Ford and warns that the briars of The Thornwilds grow thicker every week to the north.',
    );
  } else {
    emit(
      'narration',
      'An older cutter whets his blade and murmurs that Warden Maudlin Pyke\'s fen beasts carry both water and venom, and that travellers bound north for Thornbury swear by the apothecary\'s remedies.',
    );
  }

  return { ok: true, events };
}

function resolveTownWarden(state, options = {}) {
  if (options.wardenId && WARDENS[options.wardenId]) {
    return WARDENS[options.wardenId];
  }
  const place = getPlace(state.player.location);
  if (place && place.wardenId && WARDENS[place.wardenId]) {
    return WARDENS[place.wardenId];
  }
  return WARDENS['ossian-grey'];
}

/**
 * Warden Gate: inspect the current town's Warden availability.
 */
function inspectWardenGate(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const warden = resolveTownWarden(state, options);

  if (state.player.location !== warden.townId) {
    emit('error', 'The Warden Gate of Ossian Grey stands in Stonebridge, not here.');
    return { ok: false, available: false, defeated: false, events };
  }

  const place = getPlace(warden.townId);
  const townName = place ? place.name : warden.townId;
  const defeated = isWardenDefeated(state, warden.id);
  if (defeated) {
    if (warden.id === 'ossian-grey') {
      emit(
        'warden',
        `${warden.name}, ${warden.title}, salutes you at the Stonebridge gate as victor of the North Wall and bearer of the ${warden.crestName}.`,
      );
    } else {
      emit(
        'warden',
        `${warden.name}, ${warden.title}, nods in salute at the ${townName} gate as bearer of the ${warden.crestName}.`,
      );
    }
    return { ok: true, available: false, defeated: true, warden, events };
  }

  emit(
    'warden',
    `${warden.name}, ${warden.title}, waits beside the ${townName} Warden Gate with ${warden.id === 'maudlin-pyke' ? 'her' : 'his'} ${warden.specialty}-type monsters ready to test any challenger for the ${warden.crestName} and the ${warden.pageName}.`,
  );
  return { ok: true, available: true, defeated: false, warden, events };
}

/**
 * Warden Gate: initiate a challenge against the current town's Warden.
 * Returns a warden encounter descriptor that the battle chunk / UI passes to runBattle().
 */
function challengeWarden(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const warden = resolveTownWarden(state, options);

  if (state.player.location !== warden.townId) {
    emit('error', 'You must stand before the Warden Gate in Stonebridge to challenge Ossian Grey.');
    return { ok: false, available: false, defeated: false, encounter: null, events };
  }

  const place = getPlace(warden.townId);
  const townName = place ? place.name : warden.townId;

  if (isWardenDefeated(state, warden.id)) {
    emit(
      'warden',
      `${warden.name} clasps your shoulder and declares that you have already proven yourself worthy of the ${warden.crestName} and the ${warden.pageName}.`,
    );
    return { ok: true, available: false, defeated: true, encounter: null, events };
  }

  if (state.party.length === 0 || !hasConsciousMonster(state)) {
    emit(
      'warning',
      `${warden.name} lowers ${warden.id === 'maudlin-pyke' ? 'her' : 'his'} staff and tells you to mend your party at ${townName}'s Healer's Hall before seeking the ${warden.crestName}.`,
    );
    return { ok: false, available: false, defeated: false, encounter: null, events };
  }

  if (warden.id === 'ossian-grey') {
    emit(
      'warden',
      `${warden.name}, ${warden.title}, steps before the stone arch and declares that only a tamer who endures his rock-hewn line may claim the ${warden.crestName} and the ${warden.pageName}!`,
    );
  } else if (warden.id === 'maudlin-pyke') {
    emit(
      'warden',
      `${warden.name}, ${warden.title}, raises her iron lantern beside the fen gate and declares that only a tamer who endures her venomous river brood may claim the ${warden.crestName} and the ${warden.pageName}!`,
    );
  } else {
    emit(
      'warden',
      `${warden.name}, ${warden.title}, steps forward beneath the thorn arch and declares that only a tamer who endures his briar-crowned line may claim the ${warden.crestName} and the ${warden.pageName}!`,
    );
  }

  const encounter = {
    kind: 'warden',
    wardenId: warden.id,
    wardenName: warden.name,
    wardenTitle: warden.title,
    townId: warden.townId,
    specialty: warden.specialty,
    defeatedFlag: warden.defeatedFlag,
    battleOptions: {
      canFlee: false,
      canSeal: false,
      isWarden: true,
      wardenId: warden.id,
    },
  };

  return {
    ok: true,
    available: true,
    defeated: false,
    encounter,
    events,
  };
}

/**
 * The Demo Ending — "The First Crest" (Nick's design, Dec 26, 2026).
 * Fires exactly once, the first time the player stands victorious over
 * Warden Ossian Grey: Ossian yields the Crest of Stone and the first torn
 * page of the Bestiary, the counts are spoken plainly, and the road ahead
 * is named. The seen flag lives in state.flags (demoEndingSeen), so it
 * rides the normal JSON save; a veteran save that beat the warden before
 * this ending existed simply has the flag unset, and the caller's checks
 * (load in Stonebridge, arrival at Stonebridge) surface it then instead.
 * Returns shown:false with no events when there is nothing to show.
 */
function runDemoEnding(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);
  const warden = WARDENS['ossian-grey'];

  if (state.flags.demoEndingSeen) {
    return { ok: false, shown: false, alreadySeen: true, events };
  }
  if (!isWardenDefeated(state, warden.id)) {
    return { ok: false, shown: false, alreadySeen: false, events };
  }

  state.flags.demoEndingSeen = true;

  const crestCount = (state.player.badges.crests || []).length;
  const pageCount = (state.player.badges.pages || []).length;
  const wardensLeft = Math.max(0, 8 - crestCount);
  const boundCount = state.party.length + state.storage.length;
  const sealedCount = Object.values(state.bestiary.sealed || {}).filter(Boolean).length;

  emit(
    'warden',
    'Warden Ossian Grey unclasps the iron ring at his belt and presses the Crest of Stone into your open hands, and it is cold and heavy, like the wall he keeps.',
  );
  emit(
    'warden',
    'Then he lifts the lid of a cedar box bound in brass and draws out a single torn leaf, laying it across the crest — the first page of the Bestiary, ripped from its binding a hundred years ago and guarded at this gate ever since.',
  );
  emit(
    'narration',
    `You now hold ${crestCount} of the eight crests and ${pageCount} of the eight torn pages, and ${wardensLeft} more ${wardensLeft === 1 ? 'warden stands' : 'wardens stand'} between you and the Court of Four at Crownspire.`,
  );
  emit(
    'narration',
    'Deep beneath the gate stones, far under the earth, something vast and ancient shifts in its sleep, and the dust along the road trembles — the Bound One has felt the first page come home.',
  );
  emit(
    'narration',
    "Here the demo ends and the full road is still being built, but nothing is closed to you: Stonebridge, the Miller's Road, and Bramble Farm remain yours to wander, to train in, and to fill with bound monsters for as long as you wish.",
  );
  emit(
    'narration',
    `You travel with ${boundCount} bound ${boundCount === 1 ? 'monster' : 'monsters'} at your belt and in the vault, and your Bestiary already holds ${sealedCount} sealed ${sealedCount === 1 ? 'page' : 'pages'}.`,
  );

  return {
    ok: true,
    shown: true,
    alreadySeen: false,
    crests: crestCount,
    pages: pageCount,
    wardensLeft,
    boundCount,
    sealedCount,
    events,
  };
}

/**
 * Bramble Farm: whether the Farmer's Rabbit Problem has been completed.
 * The completion flag lives in state.flags, so it survives save/load.
 */
function isRabbitJobCompleted(state) {
  ensureWorldStateShape(state);
  return Boolean(state.flags.rabbitJobCompleted);
}

/**
 * Bramble Farm: speak with Farmer Tam Bramble without taking the job.
 */
function talkToFarmer(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== RABBIT_JOB.farmId) {
    emit('error', 'Farmer Tam Bramble waits at Bramble Farm, not here.');
    return { ok: false, events };
  }

  if (state.flags.rabbitJobCompleted) {
    emit(
      'narration',
      'Farmer Tam Bramble raises his cap to you and declares that his cabbages have never grown so peaceful as since the day you cleared his fields.',
    );
  } else {
    emit(
      'narration',
      `Farmer Tam Bramble leans on his fence and tells you that five bold hares have taken his cabbage rows for their own, and he offers ${RABBIT_JOB.rewardCoin} coin to any tamer who drives them all off.`,
    );
  }

  return { ok: true, events };
}

function buildRabbitEncounter(state, index, options = {}) {
  const { events, emit } = createEventCollector(options);
  const level = RABBIT_JOB.levels[index];
  const monster = createMonsterInstance(RABBIT_JOB.speciesId, level, {
    sealTier: null,
    engine: options.engine,
  });

  state.bestiary.seen[RABBIT_JOB.speciesId] = true;

  if (index === RABBIT_JOB.levels.length - 1) {
    emit(
      'encounter',
      `The great old buck himself bursts from the cabbage rows, a wild ${RABBIT_JOB.speciesName} of level ${level}, scarred and fearless!`,
    );
  } else {
    emit(
      'encounter',
      `A wild ${RABBIT_JOB.speciesName} of level ${level} bursts from the cabbage rows of Bramble Farm!`,
    );
  }

  const encounter = {
    kind: 'gauntlet',
    jobId: RABBIT_JOB.id,
    index,
    total: RABBIT_JOB.levels.length,
    speciesId: RABBIT_JOB.speciesId,
    speciesName: RABBIT_JOB.speciesName,
    level,
    monster,
    enemyTeam: [monster],
    battleOptions: {
      canFlee: true,
      canSeal: true,
      isWarden: false,
      zoneId: RABBIT_JOB.farmId,
      gauntlet: { jobId: RABBIT_JOB.id, index },
    },
  };

  return { encounter, events };
}

/**
 * Bramble Farm: accept the Farmer's Rabbit Problem and face the first Hare.
 * Returns the first gauntlet encounter for the battle chunk / UI, in the same
 * shape as challengeWarden. Progress lives in state.flags (rabbitJobProgress),
 * and party damage is never healed between fights.
 */
function startRabbitJob(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (state.player.location !== RABBIT_JOB.farmId) {
    emit('error', 'Farmer Tam Bramble and his rabbit problem wait at Bramble Farm, not here.');
    return { ok: false, encounter: null, events };
  }

  if (state.flags.rabbitJobCompleted) {
    emit(
      'narration',
      'Farmer Tam Bramble raises his cap to you and declares that his cabbages have never grown so peaceful as since the day you cleared his fields.',
    );
    return { ok: false, encounter: null, events };
  }

  if (state.party.length === 0 || !hasConsciousMonster(state)) {
    emit(
      'warning',
      'Farmer Tam Bramble shakes his head and tells you to mend your party before facing the hares in his fields.',
    );
    return { ok: false, encounter: null, events };
  }

  state.flags.rabbitJobAccepted = true;
  state.flags.rabbitJobActive = true;
  state.flags.rabbitJobProgress = 0;

  emit(
    'job',
    'Farmer Tam Bramble wrings his cap in both hands and tells you that five bold hares have taken his cabbage rows for their own, growing fat and fearless on his winter stores.',
  );
  emit(
    'job',
    'He begs you to drive them off one after another, warning that the last and greatest of them is an old buck who fears neither dog nor fence.',
  );

  const first = buildRabbitEncounter(state, 0, options);
  events.push(...first.events);

  return { ok: true, encounter: first.encounter, events };
}

const RABBIT_PROGRESS_LINES = Object.freeze([
  null,
  'One hare is dealt with, and Farmer Tam calls from the fence that four more still raid his cabbages.',
  'Two hares are dealt with, and Farmer Tam calls that three more still lurk among the green rows.',
  'Three hares are dealt with, and Farmer Tam calls that only two remain hiding in the rows.',
  'Four hares are dealt with, and Farmer Tam warns that the great old buck still waits at the far hedge.',
]);

/**
 * Bramble Farm: advance the rabbit gauntlet after a battle ends.
 * outcome 'dealt' (the Hare was beaten or sealed) moves to the next Hare, or
 * completes the job on the fifth; outcomes 'fled' and 'loss' end the job
 * unfinished, and it may be attempted again. No healing happens here: party
 * state carries between fights exactly as the battle left it.
 */
function advanceRabbitJob(state, outcome, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (!state.flags.rabbitJobActive) {
    return { ok: false, done: true, completed: false, encounter: null, events };
  }

  if (outcome === 'dealt') {
    const doneCount = (state.flags.rabbitJobProgress || 0) + 1;

    if (doneCount >= RABBIT_JOB.levels.length) {
      state.flags.rabbitJobActive = false;
      state.flags.rabbitJobProgress = 0;
      state.flags.rabbitJobCompleted = true;
      state.player.coin += RABBIT_JOB.rewardCoin;

      emit(
        'job',
        'The last hare is dealt with, and a cheer goes up from the farmhouse door as the cabbage rows stand quiet at last.',
      );
      emit(
        'coin',
        `Farmer Tam Bramble presses ${RABBIT_JOB.rewardCoin} coin into your hand with tears in his eyes, swearing that Bramble Farm will never forget the tamer who saved its harvest.`,
      );

      return { ok: true, done: true, completed: true, encounter: null, events };
    }

    state.flags.rabbitJobProgress = doneCount;
    emit('job', RABBIT_PROGRESS_LINES[doneCount]);

    const next = buildRabbitEncounter(state, doneCount, options);
    events.push(...next.events);

    return { ok: true, done: false, completed: false, encounter: next.encounter, events };
  }

  // 'fled' or 'loss': the job ends unfinished and can be attempted again.
  state.flags.rabbitJobActive = false;
  state.flags.rabbitJobProgress = 0;

  emit(
    'job',
    'The remaining hares keep the cabbage rows for now, and the rabbit problem at Bramble Farm waits for another day.',
  );
  emit(
    'job',
    'Farmer Tam clasps your shoulder and tells you there is no shame in it, for the hares will still be there when you are ready to return.',
  );

  return { ok: true, done: true, completed: false, encounter: null, events };
}

/**
 * Storage (any safe place): deposit a monster from party into storage.
 * Must retain at least 1 monster in the party.
 */
function depositToStorage(state, partyIndex, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (!isSafeLocation(state.player.location)) {
    emit('error', 'You may open Seal storage only in a safe place, never out in the wilds.');
    return { ok: false, monster: null, events };
  }

  if (!Number.isInteger(partyIndex) || partyIndex < 0 || partyIndex >= state.party.length) {
    emit('error', 'There is no monster in that party slot to place into storage.');
    return { ok: false, monster: null, events };
  }

  if (state.party.length <= 1) {
    emit(
      'error',
      'You must keep at least one bound monster at your belt and cannot store your last partner.',
    );
    return { ok: false, monster: null, events };
  }

  const [monster] = state.party.splice(partyIndex, 1);
  state.storage.push(monster);
  const name = displayNameOf(monster, options.engine);
  const place = getPlace(state.player.location);

  emit(
    'storage',
    `You place your level ${monster.level} ${name} into safe storage at ${place.name}, leaving ${state.party.length} of ${MAX_PARTY_SIZE} Seals on your belt.`,
  );

  return { ok: true, monster, events };
}

/**
 * Storage (any safe place): withdraw a monster from storage into the party (max 6).
 */
function withdrawFromStorage(state, storageIndex, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (!isSafeLocation(state.player.location)) {
    emit('error', 'You may open Seal storage only in a safe place, never out in the wilds.');
    return { ok: false, monster: null, events };
  }

  if (!Number.isInteger(storageIndex) || storageIndex < 0 || storageIndex >= state.storage.length) {
    emit('error', 'There is no monster in that storage slot to withdraw.');
    return { ok: false, monster: null, events };
  }

  if (state.party.length >= MAX_PARTY_SIZE) {
    emit(
      'error',
      `Your belt already holds ${MAX_PARTY_SIZE} filled Seals; store or swap a party monster before withdrawing another.`,
    );
    return { ok: false, monster: null, events };
  }

  const [monster] = state.storage.splice(storageIndex, 1);
  state.party.push(monster);
  const name = displayNameOf(monster, options.engine);
  const place = getPlace(state.player.location);

  emit(
    'storage',
    `You withdraw your level ${monster.level} ${name} from storage at ${place.name}, bringing your party to ${state.party.length} of ${MAX_PARTY_SIZE} Seals.`,
  );

  return { ok: true, monster, events };
}

/**
 * Storage (any safe place): swap a party monster with a stored monster directly.
 */
function swapPartyAndStorage(state, partyIndex, storageIndex, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (!isSafeLocation(state.player.location)) {
    emit('error', 'You may swap Seals with storage only in a safe place, never out in the wilds.');
    return { ok: false, swapped: null, events };
  }

  if (!Number.isInteger(partyIndex) || partyIndex < 0 || partyIndex >= state.party.length) {
    emit('error', 'There is no monster in that party slot to swap.');
    return { ok: false, swapped: null, events };
  }

  if (!Number.isInteger(storageIndex) || storageIndex < 0 || storageIndex >= state.storage.length) {
    emit('error', 'There is no monster in that storage slot to swap.');
    return { ok: false, swapped: null, events };
  }

  const outMonster = state.party[partyIndex];
  const inMonster = state.storage[storageIndex];

  state.party[partyIndex] = inMonster;
  state.storage[storageIndex] = outMonster;

  const outName = displayNameOf(outMonster, options.engine);
  const inName = displayNameOf(inMonster, options.engine);
  const place = getPlace(state.player.location);

  emit(
    'storage',
    `At ${place.name}, you place your level ${outMonster.level} ${outName} into storage and clip your level ${inMonster.level} ${inName} onto your belt.`,
  );

  return {
    ok: true,
    swapped: { deposited: outMonster, withdrawn: inMonster },
    events,
  };
}

/**
 * Narrate a voice-friendly summary of party and storage contents at a safe place.
 */
function describeStorage(state, options = {}) {
  ensureWorldStateShape(state);
  const { events, emit } = createEventCollector(options);

  if (!isSafeLocation(state.player.location)) {
    emit('error', 'Seal storage is available only inside safe places.');
    return { ok: false, party: [], storage: [], events };
  }

  const partyDesc =
    state.party.length === 0
      ? 'no monsters'
      : state.party
          .map((m) => `${displayNameOf(m, options.engine)} at level ${m.level}`)
          .join(', ');
  const storageDesc =
    state.storage.length === 0
      ? 'no monsters'
      : state.storage
          .map((m) => `${displayNameOf(m, options.engine)} at level ${m.level}`)
          .join(', ');

  emit(
    'storage',
    `Your belt carries ${state.party.length} of ${MAX_PARTY_SIZE} Seals: ${partyDesc}.`,
  );
  emit(
    'storage',
    `Safe storage currently holds ${state.storage.length} Seals: ${storageDesc}.`,
  );

  return {
    ok: true,
    party: state.party.slice(),
    storage: state.storage.slice(),
    events,
  };
}

__exports.ENCOUNTER_TABLES = ENCOUNTER_TABLES;
__exports.getEncounterTable = getEncounterTable;
__exports.isWardenDefeated = isWardenDefeated;
__exports.markWardenDefeated = markWardenDefeated;
__exports.describeLocation = describeLocation;
__exports.getAvailableActions = getAvailableActions;
__exports.moveTo = moveTo;
__exports.restAtHome = restAtHome;
__exports.visitVillageHealer = visitVillageHealer;
__exports.runLodgeTutorial = runLodgeTutorial;
__exports.chooseStarter = chooseStarter;
__exports.walkStep = walkStep;
__exports.walkUntilEncounter = walkUntilEncounter;
__exports.visitHealersHall = visitHealersHall;
__exports.healAtLocation = healAtLocation;
__exports.buyItem = buyItem;
__exports.sellItem = sellItem;
__exports.useDraught = useDraught;
__exports.useSalve = useSalve;
__exports.visitReedCuttersGuild = visitReedCuttersGuild;
__exports.inspectWardenGate = inspectWardenGate;
__exports.challengeWarden = challengeWarden;
__exports.runDemoEnding = runDemoEnding;
__exports.isRabbitJobCompleted = isRabbitJobCompleted;
__exports.talkToFarmer = talkToFarmer;
__exports.startRabbitJob = startRabbitJob;
__exports.advanceRabbitJob = advanceRabbitJob;
__exports.depositToStorage = depositToStorage;
__exports.withdrawFromStorage = withdrawFromStorage;
__exports.swapPartyAndStorage = swapPartyAndStorage;
__exports.describeStorage = describeStorage;

});
__require('ui/app.js');
if (typeof globalThis !== 'undefined') { globalThis.__SEALBOUND_BUNDLE__ = { require: __require }; }
})();
