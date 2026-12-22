// ==========================================================================
// ENGLISH FIGHTER — Authoritative Bo3 Duel Engine
// Shared by 1v1 Online Duels, Tournament Group Matches, Grand Final,
// and Live Spectators. Zero trust on clients; server resolves timing & HP.
// ==========================================================================

const { shuffleInPlace } = require('./questionStore');

const BEST_OF_WINS = 2;
const MAX_ROUNDS = 5;
const ROUND_DURATION_SEC = 60;
const BASE_DAMAGE = 14;

const REVEAL_LEAD_MS = 300;
const CAST_WINDUP_MS = 240;
const SPEAR_FLIGHT_MS = 1050; // Total block window = CAST_WINDUP_MS + SPEAR_FLIGHT_MS = 1290ms
const QUESTION_TIMEOUT_MS = 14000;
const MAX_LATENCY_COMP_MS = 150;
const DISCONNECT_GRACE_MS = 30000;

const ARENA_IDS = [
  'academy_courtyard',
  'grand_library',
  'astral_observatory',
  'enchanted_forest',
  'volcanic_citadel',
  'frozen_sanctuary',
  'sunken_atlantis',
  'desert_citadel',
  'shadow_cathedral',
  'sky_bastion'
];

function getSpeedMultiplier(elapsedSec) {
  if (elapsedSec <= 0.9) return 2.5;
  if (elapsedSec <= 3.0) {
    const f = (elapsedSec - 0.9) / 2.1;
    return 2.5 - 0.8 * f;
  }
  if (elapsedSec <= 6.5) {
    const f = (elapsedSec - 3.0) / 3.5;
    return 1.7 - 0.55 * f;
  }
  const f = Math.min(1, (elapsedSec - 6.5) / 3.5);
  return 1.15 - 0.15 * f;
}

function emptyStats() {
  return {
    totalAttempts: 0,
    correctAttempts: 0,
    answerTimes: [],
    blocks: 0,
    guardBreaks: 0,
    mistakes: []
  };
}

class DuelEngine {
  constructor({
    matchId,
    roomType, // 'duel' | 'tournament'
    tournamentCode = null,
    stage = 'DUEL', // 'DUEL' | 'GROUP' | 'FINAL'
    playerA,
    playerB,
    difficulty = 'all',
    questionStore,
    io,
    onRoundUpdate = null,
    onFinish = null
  }) {
    this.matchId = matchId;
    this.roomName = `match:${matchId}`;
    this.roomType = roomType;
    this.tournamentCode = tournamentCode;
    this.stage = stage;
    this.difficulty = difficulty;
    this.questionStore = questionStore;
    this.io = io;
    this.onRoundUpdate = onRoundUpdate;
    this.onFinish = onFinish;

    this.arenaId = ARENA_IDS[Math.floor(Math.random() * ARENA_IDS.length)];

    this.slots = {
      A: {
        id: playerA.id,
        name: playerA.name,
        heroId: playerA.heroId,
        connected: playerA.connected !== false
      },
      B: {
        id: playerB.id,
        name: playerB.name,
        heroId: playerB.heroId,
        connected: playerB.connected !== false
      }
    };

    this.slotByPlayerId = {
      [playerA.id]: 'A',
      [playerB.id]: 'B'
    };

    this.round = 1;
    this.roundWins = { A: 0, B: 0 };
    this.hp = { A: 100, B: 100 };
    this.hpDiffAcc = { A: 0, B: 0 };
    this.streaks = { A: 0, B: 0 };
    this.combos = { A: 0, B: 0 };
    this.attackCycles = { A: 0, B: 0 };
    this.blockCycles = { A: 0, B: 0 };
    this.stats = { A: emptyStats(), B: emptyStats() };

    this.roundEndsAt = 0;
    this.phase = 'countdown'; // 'countdown' | 'open' | 'flying' | 'resolving' | 'between_rounds' | 'finished'
    this.qSeq = 0;
    this.currentQuestion = null;
    this.activeShot = null;
    this.answers = { A: null, B: null };
    this.lastResolution = null;

    this.deck = [];
    this.usedQuestionIds = new Set();
    this.timers = new Set();
    this.roundTimerHandle = null;
    this.questionTimerHandle = null;
    this.shotTimerHandle = null;
    this.disconnectTimers = { A: null, B: null };
    this.destroyed = false;
    this.finished = false;
  }

  _setTimer(fn, ms) {
    const handle = setTimeout(() => {
      this.timers.delete(handle);
      if (this.destroyed || this.finished) return;
      fn();
    }, Math.max(0, ms));
    this.timers.add(handle);
    return handle;
  }

  _clearHandle(handle) {
    if (handle) {
      clearTimeout(handle);
      this.timers.delete(handle);
    }
    return null;
  }

  _clearQuestionTimers() {
    this.questionTimerHandle = this._clearHandle(this.questionTimerHandle);
    this.shotTimerHandle = this._clearHandle(this.shotTimerHandle);
  }

  _clearAllTimers() {
    for (const h of this.timers) {
      clearTimeout(h);
    }
    this.timers.clear();
    this.roundTimerHandle = null;
    this.questionTimerHandle = null;
    this.shotTimerHandle = null;
    this._clearDisconnectTimer('A');
    this._clearDisconnectTimer('B');
  }

  _clearDisconnectTimer(slot) {
    if (this.disconnectTimers[slot]) {
      clearTimeout(this.disconnectTimers[slot]);
      this.disconnectTimers[slot] = null;
    }
  }

  _refillDeck() {
    const pool = this.questionStore.getPool(this.difficulty);
    const fresh = pool.filter((q) => !this.usedQuestionIds.has(q.id));
    if (fresh.length >= 4) {
      this.deck = shuffleInPlace(fresh);
    } else {
      this.usedQuestionIds.clear();
      this.deck = shuffleInPlace(pool.slice());
    }
  }

  _drawQuestion() {
    if (this.deck.length < 1) {
      this._refillDeck();
    }
    const raw = this.deck.pop();
    this.usedQuestionIds.add(raw.id);
    return this.questionStore.prepareQuestion(raw);
  }

  _emit(event, payload) {
    this.io.to(this.roomName).emit(event, payload);
  }

  _emitPerSocket(event, buildPayload) {
    const adapterRoom = this.io.sockets
      && this.io.sockets.adapter
      && this.io.sockets.adapter.rooms
      && this.io.sockets.adapter.rooms.get(this.roomName);

    if (adapterRoom && this.io.sockets.sockets) {
      for (const sid of adapterRoom) {
        const sock = this.io.sockets.sockets.get(sid);
        if (!sock) continue;
        const recipientId = (sock.data && sock.data.playerId) || null;
        sock.emit(event, buildPayload(recipientId));
      }
      return;
    }

    this._emit(event, buildPayload(null));
  }

  _otherSlot(slot) {
    return slot === 'A' ? 'B' : 'A';
  }

  _nextAttackVariant(slot, isGuardBreak, mult) {
    if (isGuardBreak || mult >= 2.25) return 3;
    this.attackCycles[slot] = (this.attackCycles[slot] % 2) + 1;
    return this.attackCycles[slot];
  }

  _nextBlockVariant(slot) {
    this.blockCycles[slot] = (this.blockCycles[slot] % 2) + 1;
    return this.blockCycles[slot];
  }

  _getPublicMeta() {
    return {
      matchId: this.matchId,
      roomType: this.roomType,
      tournamentCode: this.tournamentCode,
      stage: this.stage,
      arenaId: this.arenaId,
      difficulty: this.difficulty,
      bestOfWins: BEST_OF_WINS,
      roundDurationSec: ROUND_DURATION_SEC,
      slots: {
        A: { id: this.slots.A.id, name: this.slots.A.name, heroId: this.slots.A.heroId, connected: this.slots.A.connected },
        B: { id: this.slots.B.id, name: this.slots.B.name, heroId: this.slots.B.heroId, connected: this.slots.B.connected }
      }
    };
  }

  getEnterPayload() {
    return this._getPublicMeta();
  }

  start() {
    if (this.destroyed || this.finished) return;
    this._startRound(1);
  }

  _startRound(roundNum) {
    if (this.destroyed || this.finished) return;
    this._clearQuestionTimers();
    this.roundTimerHandle = this._clearHandle(this.roundTimerHandle);

    this.round = roundNum;
    this.hp = { A: 100, B: 100 };
    this.streaks = { A: 0, B: 0 };
    this.combos = { A: 0, B: 0 };
    this.activeShot = null;
    this.answers = { A: null, B: null };
    this.lastResolution = null;
    this.phase = 'countdown';

    const titleText = (this.roundWins.A === 1 && this.roundWins.B === 1)
      ? 'FINAL ROUND'
      : (this.round > 3 ? `OVERTIME ${this.round}` : `ROUND ${this.round}`);

    const startFightAt = Date.now() + 1150;
    this.roundEndsAt = startFightAt + ROUND_DURATION_SEC * 1000;

    this._emit('match:round_start', {
      matchId: this.matchId,
      round: this.round,
      titleText,
      hp: { ...this.hp },
      roundWins: { ...this.roundWins },
      streaks: { ...this.streaks },
      combos: { ...this.combos },
      startFightAt,
      roundEndsAt: this.roundEndsAt,
      serverNow: Date.now()
    });

    this._setTimer(() => {
      if (this.phase !== 'countdown') return;
      this.roundTimerHandle = this._setTimer(() => {
        if (this.phase === 'between_rounds' || this.phase === 'finished') return;
        const winnerSlot = this.hp.A > this.hp.B ? 'A' : (this.hp.B > this.hp.A ? 'B' : null);
        this._endRound(winnerSlot, 'TIME');
      }, ROUND_DURATION_SEC * 1000);
      this._dealQuestion();
    }, 1150);
  }

  _dealQuestion() {
    if (this.destroyed || this.finished) return;
    this._clearQuestionTimers();

    this.qSeq += 1;
    const prepared = this._drawQuestion();
    const now = Date.now();
    const revealAt = now + REVEAL_LEAD_MS;
    const timeoutAt = revealAt + QUESTION_TIMEOUT_MS;

    this.currentQuestion = {
      qSeq: this.qSeq,
      publicQuestion: prepared.publicQuestion,
      correctIndex: prepared.correctIndex,
      tip: prepared.tip,
      revealAt,
      timeoutAt
    };

    this.answers = { A: null, B: null };
    this.activeShot = null;
    this.phase = 'open';

    this._emit('match:question', {
      matchId: this.matchId,
      qSeq: this.qSeq,
      question: prepared.publicQuestion,
      revealAt,
      timeoutAt,
      streaks: { ...this.streaks },
      combos: { ...this.combos },
      serverNow: now
    });

    this.questionTimerHandle = this._setTimer(() => {
      if (this.phase !== 'open' || !this.currentQuestion || this.currentQuestion.qSeq !== this.qSeq) return;
      this.phase = 'resolving';
      const q = this.currentQuestion;
      this.streaks.A = this.answers.A && this.answers.A.isCorrect ? this.streaks.A : 0;
      this.streaks.B = this.answers.B && this.answers.B.isCorrect ? this.streaks.B : 0;
      this._emit('match:question_timeout', {
        matchId: this.matchId,
        qSeq: q.qSeq,
        correctIndex: q.correctIndex,
        tip: q.tip,
        streaks: { ...this.streaks },
        serverNow: Date.now()
      });
      this._setTimer(() => this._dealQuestion(), 950);
    }, Math.max(200, timeoutAt - now));
  }

  _recordMistake(slot, q) {
    const list = this.stats[slot].mistakes;
    if (!list.some((m) => m.id === q.publicQuestion.id)) {
      list.push({
        id: q.publicQuestion.id,
        category: q.publicQuestion.category,
        prompt: q.publicQuestion.prompt,
        answer: q.publicQuestion.options[q.correctIndex],
        tip: q.tip
      });
    }
  }

  handleAnswer(playerId, payload = {}) {
    if (this.destroyed || this.finished) return;
    const slot = this.slotByPlayerId[playerId];
    if (!slot || !this.currentQuestion) return;

    const { qSeq, optionIndex, rttMs = 0 } = payload;
    if (qSeq !== this.currentQuestion.qSeq) return;
    if (this.phase !== 'open' && this.phase !== 'flying') return;
    if (this.answers[slot] !== null) return;
    if (typeof optionIndex !== 'number' || optionIndex < 0 || optionIndex > 3) return;

    const now = Date.now();
    const q = this.currentQuestion;
    if (now < q.revealAt - 120) return; // Ignore premature spam before reveal

    const compMs = Math.min(Math.max(0, Number(rttMs) || 0) / 2, MAX_LATENCY_COMP_MS);
    const effectiveNow = now - compMs;
    const elapsedSec = Math.max(0.15, (effectiveNow - q.revealAt) / 1000);
    const isCorrect = optionIndex === q.correctIndex;

    // If a shot is flying, only the defender can answer to block
    if (this.phase === 'flying') {
      if (!this.activeShot || slot !== this.activeShot.defenderSlot) return;
      if (effectiveNow > this.activeShot.impactAt) return; // Arrived too late
    }

    this.answers[slot] = { optionIndex, isCorrect, elapsedSec, at: now };
    this.stats[slot].totalAttempts += 1;

    if (!isCorrect) {
      this.streaks[slot] = 0;
      this.combos[slot] = 0;
      this._recordMistake(slot, q);

      const oppSlot = this._otherSlot(slot);
      const oppId = this.slots[oppSlot].id;
      const bothMissed = this.phase === 'open' && this.answers[oppSlot] && !this.answers[oppSlot].isCorrect;

      const wrongPayloadBase = {
        matchId: this.matchId,
        qSeq: q.qSeq,
        slot,
        playerId,
        bothMissed: !!bothMissed,
        correctIndex: bothMissed ? q.correctIndex : null,
        tip: bothMissed ? q.tip : null,
        streaks: { ...this.streaks },
        combos: { ...this.combos },
        serverNow: now
      };
      this._emitPerSocket('match:wrong_answer', (recipientId) => ({
        ...wrongPayloadBase,
        optionIndex: (!bothMissed && recipientId === oppId) ? null : optionIndex
      }));

      if (bothMissed) {
        this._clearQuestionTimers();
        this.phase = 'resolving';
        this._setTimer(() => this._dealQuestion(), 1100);
      }
      return;
    }

    // CORRECT ANSWER
    this.stats[slot].correctAttempts += 1;
    this.stats[slot].answerTimes.push(elapsedSec);
    this.combos[slot] += 1;
    this.streaks[slot] += 1;

    // CASE 1: Answering in time while opponent's projectile is flying -> BLOCK!
    if (this.phase === 'flying' && this.activeShot && slot === this.activeShot.defenderSlot) {
      this.activeShot.defenderBlocked = true;
      this.activeShot.defenderOptionIndex = optionIndex;
      this.activeShot.blockVariant = this._nextBlockVariant(slot);

      this._emit('match:shield_armed', {
        matchId: this.matchId,
        qSeq: q.qSeq,
        defenderSlot: slot,
        defenderId: playerId,
        optionIndex,
        blockVariant: this.activeShot.blockVariant,
        streaks: { ...this.streaks },
        combos: { ...this.combos },
        serverNow: now
      });
      return;
    }

    // CASE 2: First correct answer -> FIRE PROJECTILE!
    this._clearQuestionTimers();
    this.phase = 'flying';

    const mult = getSpeedMultiplier(elapsedSec);
    const isGuardBreak = this.streaks[slot] >= 3;
    const isFastCrit = mult >= 1.85;
    const rawDamage = Math.round(BASE_DAMAGE * mult);

    if (isGuardBreak) {
      this.stats[slot].guardBreaks += 1;
      this.streaks[slot] = 0;
    }

    const attackVariant = this._nextAttackVariant(slot, isGuardBreak, mult);
    const defenderSlot = this._otherSlot(slot);
    const fireAt = now + CAST_WINDUP_MS;
    const impactAt = fireAt + SPEAR_FLIGHT_MS;

    this.activeShot = {
      qSeq: q.qSeq,
      attackerSlot: slot,
      defenderSlot,
      attackerId: playerId,
      optionIndex,
      elapsedSec,
      mult,
      isFastCrit,
      isGuardBreak,
      rawDamage,
      attackVariant,
      blockVariant: 1,
      fireAt,
      impactAt,
      defenderBlocked: false,
      defenderOptionIndex: null
    };

    const defenderId = this.slots[defenderSlot].id;
    const shotPayloadBase = {
      matchId: this.matchId,
      qSeq: q.qSeq,
      attackerSlot: slot,
      defenderSlot,
      attackerId: playerId,
      elapsedSec,
      mult,
      isFastCrit,
      isGuardBreak,
      rawDamage,
      attackVariant,
      fireAt,
      impactAt,
      streaks: { ...this.streaks },
      combos: { ...this.combos },
      serverNow: now
    };
    this._emitPerSocket('match:shot_fired', (recipientId) => ({
      ...shotPayloadBase,
      optionIndex: recipientId === defenderId ? null : optionIndex
    }));

    this.shotTimerHandle = this._setTimer(() => {
      this._resolveActiveShot();
    }, Math.max(50, impactAt - Date.now()));
  }

  _resolveActiveShot() {
    if (this.destroyed || this.finished || this.phase !== 'flying' || !this.activeShot || !this.currentQuestion) {
      return;
    }
    this.phase = 'resolving';
    const shot = this.activeShot;
    const q = this.currentQuestion;
    const def = shot.defenderSlot;

    let outcome = 'HIT';
    let appliedDamage = shot.rawDamage;

    if (shot.defenderBlocked && shot.isGuardBreak) {
      outcome = 'GUARD_BREAK';
      appliedDamage = shot.rawDamage;
    } else if (shot.defenderBlocked) {
      outcome = 'BLOCKED';
      appliedDamage = Math.max(3, Math.round(shot.rawDamage * 0.2));
      this.stats[def].blocks += 1;
    } else if (!this.answers[def]) {
      this.streaks[def] = 0;
      this.combos[def] = 0;
    }

    this.hp[def] = Math.max(0, this.hp[def] - appliedDamage);
    this.lastResolution = {
      qSeq: q.qSeq,
      outcome,
      appliedDamage,
      attackerSlot: shot.attackerSlot,
      defenderSlot: def
    };

    this._emit('match:shot_resolved', {
      matchId: this.matchId,
      qSeq: q.qSeq,
      outcome,
      attackerSlot: shot.attackerSlot,
      defenderSlot: def,
      rawDamage: shot.rawDamage,
      appliedDamage,
      mult: shot.mult,
      isFastCrit: shot.isFastCrit,
      isGuardBreak: shot.isGuardBreak,
      blockVariant: shot.blockVariant,
      correctIndex: q.correctIndex,
      tip: q.tip,
      hp: { ...this.hp },
      streaks: { ...this.streaks },
      combos: { ...this.combos },
      serverNow: Date.now()
    });

    if (this.hp[def] <= 0) {
      this._endRound(shot.attackerSlot, 'KO');
    } else {
      this._setTimer(() => this._dealQuestion(), 700);
    }
  }

  _avgSpeed(slot) {
    const arr = this.stats[slot].answerTimes;
    if (!arr.length) return 9.99;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }

  _summarizeStats(slot) {
    const s = this.stats[slot];
    const acc = s.totalAttempts > 0 ? Math.round((s.correctAttempts / s.totalAttempts) * 100) : 0;
    const avg = s.answerTimes.length > 0
      ? Number((s.answerTimes.reduce((a, b) => a + b, 0) / s.answerTimes.length).toFixed(2))
      : 0;
    return {
      totalAttempts: s.totalAttempts,
      correctAttempts: s.correctAttempts,
      accuracy: acc,
      avgSpeedSec: avg,
      blocks: s.blocks,
      guardBreaks: s.guardBreaks,
      mistakes: s.mistakes.slice(0, 12)
    };
  }

  _endRound(winnerSlot, reason) {
    if (this.destroyed || this.finished) return;
    this._clearQuestionTimers();
    this.roundTimerHandle = this._clearHandle(this.roundTimerHandle);
    this.phase = 'between_rounds';

    this.hpDiffAcc.A += this.hp.A - this.hp.B;
    this.hpDiffAcc.B += this.hp.B - this.hp.A;

    if (winnerSlot === 'A' || winnerSlot === 'B') {
      this.roundWins[winnerSlot] += 1;
    }

    this._emit('match:round_end', {
      matchId: this.matchId,
      round: this.round,
      winnerSlot,
      winnerId: winnerSlot ? this.slots[winnerSlot].id : null,
      reason,
      hp: { ...this.hp },
      roundWins: { ...this.roundWins },
      serverNow: Date.now()
    });

    if (typeof this.onRoundUpdate === 'function') {
      this.onRoundUpdate({
        matchId: this.matchId,
        round: this.round,
        scoreA: this.roundWins.A,
        scoreB: this.roundWins.B,
        hpA: this.hp.A,
        hpB: this.hp.B
      });
    }

    this._setTimer(() => {
      if (this.roundWins.A >= BEST_OF_WINS) {
        this._finishMatch('A', reason);
      } else if (this.roundWins.B >= BEST_OF_WINS) {
        this._finishMatch('B', reason);
      } else if (this.round >= MAX_ROUNDS) {
        let finalWinner = this.roundWins.A > this.roundWins.B ? 'A' : (this.roundWins.B > this.roundWins.A ? 'B' : null);
        if (!finalWinner) {
          finalWinner = this._avgSpeed('A') <= this._avgSpeed('B') ? 'A' : 'B';
        }
        this._finishMatch(finalWinner, 'TIEBREAK');
      } else {
        this._startRound(this.round + 1);
      }
    }, 2400);
  }

  forfeit(loserSlot, reason = 'FORFEIT') {
    if (this.destroyed || this.finished) return;
    const winnerSlot = this._otherSlot(loserSlot);
    if (this.roundWins[winnerSlot] < BEST_OF_WINS) {
      this.roundWins[winnerSlot] = BEST_OF_WINS;
    }
    this._finishMatch(winnerSlot, reason);
  }

  _finishMatch(winnerSlot, reason) {
    if (this.destroyed || this.finished) return;
    this.finished = true;
    this.phase = 'finished';
    this._clearAllTimers();

    const loserSlot = this._otherSlot(winnerSlot);
    const result = {
      matchId: this.matchId,
      roomType: this.roomType,
      tournamentCode: this.tournamentCode,
      stage: this.stage,
      winnerSlot,
      winnerId: this.slots[winnerSlot].id,
      loserId: this.slots[loserSlot].id,
      scoreA: this.roundWins.A,
      scoreB: this.roundWins.B,
      hpDiffA: this.hpDiffAcc.A,
      hpDiffB: this.hpDiffAcc.B,
      reason,
      stats: {
        A: this._summarizeStats('A'),
        B: this._summarizeStats('B')
      },
      slots: this._getPublicMeta().slots
    };

    this._emit('match:end', {
      ...result,
      serverNow: Date.now()
    });

    if (typeof this.onFinish === 'function') {
      this.onFinish(result);
    }
  }

  setPlayerConnected(playerId, connected) {
    const slot = this.slotByPlayerId[playerId];
    if (!slot || this.destroyed || this.finished) return;

    this.slots[slot].connected = connected;
    const deadlineAt = connected ? null : Date.now() + DISCONNECT_GRACE_MS;

    this._emit('match:opponent_connection', {
      matchId: this.matchId,
      slot,
      playerId,
      connected,
      deadlineAt,
      serverNow: Date.now()
    });

    if (connected) {
      this._clearDisconnectTimer(slot);
    } else if (!this.disconnectTimers[slot]) {
      this.disconnectTimers[slot] = setTimeout(() => {
        this.disconnectTimers[slot] = null;
        if (!this.destroyed && !this.finished && !this.slots[slot].connected) {
          this.forfeit(slot, 'FORFEIT');
        }
      }, DISCONNECT_GRACE_MS);
    }
  }

  getSnapshot(forPlayerId = null) {
    const isSpectator = !forPlayerId || !this.slotByPlayerId[forPlayerId];
    const q = this.currentQuestion;
    const revealAnswer = q && (this.phase === 'resolving' || this.phase === 'between_rounds' || this.phase === 'finished');

    return {
      ...this._getPublicMeta(),
      isSpectator,
      phase: this.phase,
      round: this.round,
      roundWins: { ...this.roundWins },
      hp: { ...this.hp },
      streaks: { ...this.streaks },
      combos: { ...this.combos },
      roundEndsAt: this.roundEndsAt,
      question: q ? {
        qSeq: q.qSeq,
        question: q.publicQuestion,
        revealAt: q.revealAt,
        timeoutAt: q.timeoutAt,
        correctIndex: revealAnswer ? q.correctIndex : null,
        tip: revealAnswer ? q.tip : null
      } : null,
      myAnswer: (!isSpectator && this.slotByPlayerId[forPlayerId])
        ? this.answers[this.slotByPlayerId[forPlayerId]]
        : null,
      activeShot: this.activeShot ? {
        attackerSlot: this.activeShot.attackerSlot,
        defenderSlot: this.activeShot.defenderSlot,
        mult: this.activeShot.mult,
        isFastCrit: this.activeShot.isFastCrit,
        isGuardBreak: this.activeShot.isGuardBreak,
        rawDamage: this.activeShot.rawDamage,
        fireAt: this.activeShot.fireAt,
        impactAt: this.activeShot.impactAt,
        defenderBlocked: this.activeShot.defenderBlocked
      } : null,
      serverNow: Date.now()
    };
  }

  destroy() {
    this.destroyed = true;
    this._clearAllTimers();
  }
}

module.exports = {
  DuelEngine,
  BEST_OF_WINS,
  ROUND_DURATION_SEC,
  ARENA_IDS
};
