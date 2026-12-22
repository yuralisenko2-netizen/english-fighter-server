// ==========================================================================
// ENGLISH FIGHTER — Tournament Manager (Round-Robin + Top-2 Grand Final)
// Features:
// - Berger Circle Method balanced scheduling
// - Schedule mode toggle: 'parallel' | 'sequential'
// - All matches Bo3 (first to 2 round wins)
// - Host plays by default (optional host-as-spectator toggle)
// - Mandatory per-match Ready Check with countdown & host AFK controls
// - Live Spectator streaming & Standings tie-breakers
// ==========================================================================

const { DuelEngine, BEST_OF_WINS } = require('./duelEngine');
const {
  generateCode,
  generateToken,
  sanitizeName,
  sanitizeHero,
  sanitizeDiff
} = require('./duelRoomManager');

const DEFAULT_READY_TIMEOUT_SEC = 90;
const TOURNEY_IDLE_TTL_MS = 45 * 60 * 1000;

/**
 * Generates balanced round-robin pairings using the Berger / Circle Method.
 * Each round pairs players so nobody waits multiple consecutive rounds unnecessarily.
 */
function generateRoundRobinSchedule(playerIds) {
  const list = playerIds.slice();
  if (list.length < 2) return [];
  if (list.length % 2 === 1) list.push(null); // BYE

  const n = list.length;
  const totalRounds = n - 1;
  const half = n / 2;
  const matches = [];
  let queueOrder = 1;

  for (let r = 0; r < totalRounds; r++) {
    for (let i = 0; i < half; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (!a || !b) continue;
      // Alternate home/away each round for fairness
      const playerA = r % 2 === 0 ? a : b;
      const playerB = r % 2 === 0 ? b : a;
      matches.push({
        tourneyRound: r + 1,
        queueOrder: queueOrder++,
        playerAId: playerA,
        playerBId: playerB
      });
    }
    // Rotate all elements except index 0
    const last = list.pop();
    list.splice(1, 0, last);
  }
  return matches;
}

class TournamentManager {
  constructor(io, questionStore, matchRegistry) {
    this.io = io;
    this.questionStore = questionStore;
    this.matchRegistry = matchRegistry;
    this.tournaments = new Map(); // code -> tournament
  }

  _newUniqueCode() {
    let code = generateCode(6);
    while (this.tournaments.has(code)) {
      code = generateCode(6);
    }
    return code;
  }

  _channel(code) {
    return `tourney:${code}`;
  }

  _touch(t) {
    t.updatedAt = Date.now();
  }

  _findByToken(t, token) {
    if (!token) return null;
    for (const p of t.participants.values()) {
      if (p.token === token) return p;
    }
    return null;
  }

  _attachSocket(socket, t, participant) {
    participant.socketId = socket.id;
    participant.connected = true;
    socket.data.tourneyCode = t.code;
    socket.data.playerId = participant.id;
    socket.join(this._channel(t.code));

    // Re-attach to live match room if participant is currently playing
    const liveMatch = this._findLiveMatchForPlayer(t, participant.id);
    if (liveMatch && liveMatch.engine) {
      socket.join(liveMatch.engine.roomName);
      liveMatch.engine.setPlayerConnected(participant.id, true);
    }
  }

  _findLiveMatchForPlayer(t, playerId) {
    for (const m of t.matches) {
      if (m.status === 'LIVE' && (m.playerAId === playerId || m.playerBId === playerId)) {
        return m;
      }
    }
    return null;
  }

  _playerBusyInActiveMatch(t, playerId) {
    return t.matches.some(
      (m) =>
        (m.status === 'READY_CHECK' || m.status === 'LIVE') &&
        (m.playerAId === playerId || m.playerBId === playerId)
    );
  }

  _getStandings(t) {
    const rows = new Map();
    for (const p of t.participants.values()) {
      if (!p.isPlayer) continue;
      rows.set(p.id, {
        id: p.id,
        name: p.name,
        heroId: p.heroId,
        connected: !!p.connected,
        played: 0,
        wins: 0,
        losses: 0,
        points: 0,
        roundsWon: 0,
        roundsLost: 0,
        roundDiff: 0,
        hpDiff: 0,
        totalAttempts: 0,
        correctAttempts: 0,
        answerTimes: []
      });
    }

    const headToHead = new Map(); // "id1|id2" -> winnerId
    for (const m of t.matches) {
      if (m.stage !== 'GROUP') continue;
      if (m.status !== 'FINISHED' && m.status !== 'WALKOVER') continue;
      const rA = rows.get(m.playerAId);
      const rB = rows.get(m.playerBId);
      if (!rA || !rB) continue;

      rA.played += 1;
      rB.played += 1;
      rA.roundsWon += m.scoreA;
      rA.roundsLost += m.scoreB;
      rB.roundsWon += m.scoreB;
      rB.roundsLost += m.scoreA;
      rA.roundDiff = rA.roundsWon - rA.roundsLost;
      rB.roundDiff = rB.roundsWon - rB.roundsLost;
      rA.hpDiff += m.hpDiffA || 0;
      rB.hpDiff += m.hpDiffB || 0;

      if (m.winnerId === m.playerAId) {
        rA.wins += 1;
        rA.points += 3;
        rB.losses += 1;
      } else if (m.winnerId === m.playerBId) {
        rB.wins += 1;
        rB.points += 3;
        rA.losses += 1;
      }

      if (m.winnerId) {
        const key = [m.playerAId, m.playerBId].sort().join('|');
        headToHead.set(key, m.winnerId);
      }

      if (m.stats && m.stats.A) {
        rA.totalAttempts += m.stats.A.totalAttempts || 0;
        rA.correctAttempts += m.stats.A.correctAttempts || 0;
        if (m.stats.A.avgSpeedSec > 0) rA.answerTimes.push(m.stats.A.avgSpeedSec);
      }
      if (m.stats && m.stats.B) {
        rB.totalAttempts += m.stats.B.totalAttempts || 0;
        rB.correctAttempts += m.stats.B.correctAttempts || 0;
        if (m.stats.B.avgSpeedSec > 0) rB.answerTimes.push(m.stats.B.avgSpeedSec);
      }
    }

    const list = Array.from(rows.values()).map((r) => ({
      ...r,
      accuracy: r.totalAttempts > 0 ? Math.round((r.correctAttempts / r.totalAttempts) * 100) : 0,
      avgSpeedSec: r.answerTimes.length > 0
        ? Number((r.answerTimes.reduce((a, b) => a + b, 0) / r.answerTimes.length).toFixed(2))
        : null
    }));

    list.sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points;
      if (b.wins !== a.wins) return b.wins - a.wins;
      const key = [a.id, b.id].sort().join('|');
      const h2h = headToHead.get(key);
      if (h2h === a.id) return -1;
      if (h2h === b.id) return 1;
      if (b.roundDiff !== a.roundDiff) return b.roundDiff - a.roundDiff;
      if (b.hpDiff !== a.hpDiff) return b.hpDiff - a.hpDiff;
      const spdA = a.avgSpeedSec == null ? 99 : a.avgSpeedSec;
      const spdB = b.avgSpeedSec == null ? 99 : b.avgSpeedSec;
      return spdA - spdB;
    });

    return list.map((r, i) => ({
      rank: i + 1,
      ...r,
      answerTimes: undefined
    }));
  }

  _serialize(t) {
    const standings = this._getStandings(t);
    const participants = Array.from(t.participants.values()).map((p) => ({
      id: p.id,
      name: p.name,
      heroId: p.heroId,
      profileReady: p.profileReady !== false,
      isHost: p.id === t.hostId,
      isPlayer: !!p.isPlayer,
      connected: !!p.connected
    }));

    const matches = t.matches
      .slice()
      .sort((a, b) => {
        if (a.stage === 'FINAL' && b.stage !== 'FINAL') return -1;
        if (b.stage === 'FINAL' && a.stage !== 'FINAL') return 1;
        return a.queueOrder - b.queueOrder;
      })
      .map((m) => {
        const pA = t.participants.get(m.playerAId);
        const pB = t.participants.get(m.playerBId);
        return {
          matchId: m.matchId,
          stage: m.stage,
          tourneyRound: m.tourneyRound,
          queueOrder: m.queueOrder,
          status: m.status, // 'QUEUED' | 'READY_CHECK' | 'LIVE' | 'FINISHED' | 'WALKOVER'
          playerA: pA ? { id: pA.id, name: pA.name, heroId: pA.heroId } : null,
          playerB: pB ? { id: pB.id, name: pB.name, heroId: pB.heroId } : null,
          readyA: !!m.readyA,
          readyB: !!m.readyB,
          readyDeadlineAt: m.readyDeadlineAt || null,
          readyTimedOut: !!m.readyTimedOut,
          scoreA: m.scoreA || 0,
          scoreB: m.scoreB || 0,
          hpA: m.hpA != null ? m.hpA : 100,
          hpB: m.hpB != null ? m.hpB : 100,
          winnerId: m.winnerId || null,
          reason: m.reason || null
        };
      });

    return {
      code: t.code,
      name: t.name,
      hostId: t.hostId,
      difficulty: t.difficulty,
      scheduleMode: t.scheduleMode,
      hostPlays: t.hostPlays,
      readyTimeoutSec: t.readyTimeoutSec,
      bestOf: 3,
      bestOfWins: BEST_OF_WINS,
      status: t.status, // 'LOBBY' | 'GROUP_STAGE' | 'FINAL' | 'COMPLETED'
      participants,
      standings,
      matches,
      podium: t.podium || null,
      awards: t.awards || null,
      serverNow: Date.now()
    };
  }

  _broadcast(t) {
    this.io.to(this._channel(t.code)).emit('tourney:state', this._serialize(t));
  }

  _clearReadyTimer(m) {
    if (m.readyTimer) {
      clearTimeout(m.readyTimer);
      m.readyTimer = null;
    }
  }

  _armReadyCheck(t, m) {
    this._clearReadyTimer(m);
    m.status = 'READY_CHECK';
    m.readyA = false;
    m.readyB = false;
    m.readyTimedOut = false;
    m.readyDeadlineAt = Date.now() + t.readyTimeoutSec * 1000;

    m.readyTimer = setTimeout(() => {
      m.readyTimer = null;
      if (m.status === 'READY_CHECK') {
        m.readyTimedOut = true;
        this._broadcast(t);
      }
    }, t.readyTimeoutSec * 1000);

    const pA = t.participants.get(m.playerAId);
    const pB = t.participants.get(m.playerBId);
    this.io.to(this._channel(t.code)).emit('tourney:ready_check', {
      code: t.code,
      matchId: m.matchId,
      stage: m.stage,
      playerA: pA ? { id: pA.id, name: pA.name, heroId: pA.heroId } : null,
      playerB: pB ? { id: pB.id, name: pB.name, heroId: pB.heroId } : null,
      readyDeadlineAt: m.readyDeadlineAt,
      serverNow: Date.now()
    });
  }

  _advanceQueue(t) {
    if (t.status === 'LOBBY' || t.status === 'COMPLETED') return;

    const groupMatches = t.matches.filter((m) => m.stage === 'GROUP');
    const unfinishedGroup = groupMatches.filter(
      (m) => m.status !== 'FINISHED' && m.status !== 'WALKOVER'
    );

    // If all group matches are done, launch Grand Final (Top 2)!
    if (unfinishedGroup.length === 0) {
      let finalMatch = t.matches.find((m) => m.stage === 'FINAL');
      if (!finalMatch) {
        const standings = this._getStandings(t);
        if (standings.length < 2) {
          this._completeTournament(t);
          return;
        }
        const f1 = standings[0];
        const f2 = standings[1];
        finalMatch = {
          matchId: `t_${t.code}_FINAL`,
          stage: 'FINAL',
          tourneyRound: 99,
          queueOrder: 999,
          status: 'QUEUED',
          playerAId: f1.id,
          playerBId: f2.id,
          readyA: false,
          readyB: false,
          readyDeadlineAt: null,
          readyTimedOut: false,
          readyTimer: null,
          scoreA: 0,
          scoreB: 0,
          hpA: 100,
          hpB: 100,
          hpDiffA: 0,
          hpDiffB: 0,
          winnerId: null,
          reason: null,
          stats: null,
          engine: null
        };
        t.matches.push(finalMatch);
        t.status = 'FINAL';
        this._armReadyCheck(t, finalMatch);
        this.io.to(this._channel(t.code)).emit('tourney:grand_final_ready', {
          code: t.code,
          matchId: finalMatch.matchId,
          finalist1: { id: f1.id, name: f1.name, heroId: f1.heroId },
          finalist2: { id: f2.id, name: f2.name, heroId: f2.heroId },
          serverNow: Date.now()
        });
      }
      return;
    }

    // Sequential mode: at most 1 match in READY_CHECK or LIVE at a time
    if (t.scheduleMode === 'sequential') {
      const anyActive = unfinishedGroup.some((m) => m.status === 'READY_CHECK' || m.status === 'LIVE');
      if (anyActive) return;
      const next = unfinishedGroup
        .filter((m) => m.status === 'QUEUED')
        .sort((a, b) => a.queueOrder - b.queueOrder)[0];
      if (next) this._armReadyCheck(t, next);
      return;
    }

    // Parallel mode: promote every queued match whose players are both idle
    const queued = unfinishedGroup
      .filter((m) => m.status === 'QUEUED')
      .sort((a, b) => a.queueOrder - b.queueOrder);

    for (const m of queued) {
      if (
        !this._playerBusyInActiveMatch(t, m.playerAId) &&
        !this._playerBusyInActiveMatch(t, m.playerBId)
      ) {
        this._armReadyCheck(t, m);
      }
    }
  }

  _launchMatch(t, m) {
    this._clearReadyTimer(m);
    const pA = t.participants.get(m.playerAId);
    const pB = t.participants.get(m.playerBId);
    if (!pA || !pB) return;

    m.status = 'LIVE';
    m.readyTimedOut = false;
    m.readyDeadlineAt = null;
    m.scoreA = 0;
    m.scoreB = 0;
    m.hpA = 100;
    m.hpB = 100;

    const engine = new DuelEngine({
      matchId: m.matchId,
      roomType: 'tournament',
      tournamentCode: t.code,
      stage: m.stage,
      playerA: pA,
      playerB: pB,
      difficulty: t.difficulty,
      questionStore: this.questionStore,
      io: this.io,
      onRoundUpdate: (upd) => {
        m.scoreA = upd.scoreA;
        m.scoreB = upd.scoreB;
        m.hpA = upd.hpA;
        m.hpB = upd.hpB;
        this._broadcast(t);
      },
      onFinish: (result) => {
        this.matchRegistry.delete(m.matchId);
        m.status = result.reason === 'FORFEIT' ? 'WALKOVER' : 'FINISHED';
        m.scoreA = result.scoreA;
        m.scoreB = result.scoreB;
        m.hpDiffA = result.hpDiffA;
        m.hpDiffB = result.hpDiffB;
        m.winnerId = result.winnerId;
        m.reason = result.reason;
        m.stats = result.stats;
        m.engine = null;
        this._touch(t);

        if (m.stage === 'FINAL') {
          this._completeTournament(t, result);
        } else {
          this._advanceQueue(t);
        }
        this._broadcast(t);
      }
    });

    m.engine = engine;
    this.matchRegistry.set(m.matchId, engine);

    // Join both players' sockets to the match room
    const sA = this.io.sockets.sockets.get(pA.socketId);
    const sB = this.io.sockets.sockets.get(pB.socketId);
    if (sA) sA.join(engine.roomName);
    if (sB) sB.join(engine.roomName);

    const enterPayload = {
      code: t.code,
      match: engine.getEnterPayload(),
      serverNow: Date.now()
    };

    if (sA) sA.emit('tourney:enter_match', enterPayload);
    if (sB) sB.emit('tourney:enter_match', enterPayload);

    this._broadcast(t);

    setTimeout(() => {
      if (m.engine === engine && !engine.destroyed) {
        engine.start();
      }
    }, 350);
  }

  _completeTournament(t, finalResult = null) {
    t.status = 'COMPLETED';
    const standings = this._getStandings(t);

    let champion = null;
    let runnerUp = null;
    if (finalResult) {
      const cP = t.participants.get(finalResult.winnerId);
      const rP = t.participants.get(finalResult.loserId);
      if (cP) champion = { id: cP.id, name: cP.name, heroId: cP.heroId, place: 1 };
      if (rP) runnerUp = { id: rP.id, name: rP.name, heroId: rP.heroId, place: 2 };
    } else if (standings.length >= 2) {
      champion = { id: standings[0].id, name: standings[0].name, heroId: standings[0].heroId, place: 1 };
      runnerUp = { id: standings[1].id, name: standings[1].name, heroId: standings[1].heroId, place: 2 };
    }

    const used = new Set([champion && champion.id, runnerUp && runnerUp.id].filter(Boolean));
    const thirdRow = standings.find((r) => !used.has(r.id)) || null;
    const third = thirdRow
      ? { id: thirdRow.id, name: thirdRow.name, heroId: thirdRow.heroId, place: 3 }
      : null;

    const withSpeed = standings.filter((r) => r.avgSpeedSec != null);
    const fastest = withSpeed.length
      ? withSpeed.slice().sort((a, b) => a.avgSpeedSec - b.avgSpeedSec)[0]
      : null;
    const withAcc = standings.filter((r) => r.totalAttempts > 0);
    const mostAccurate = withAcc.length
      ? withAcc.slice().sort((a, b) => b.accuracy - a.accuracy)[0]
      : null;

    t.podium = [champion, runnerUp, third].filter(Boolean);
    t.awards = {
      fastest: fastest ? { name: fastest.name, heroId: fastest.heroId, value: `${fastest.avgSpeedSec.toFixed(2)}s` } : null,
      mostAccurate: mostAccurate ? { name: mostAccurate.name, heroId: mostAccurate.heroId, value: `${mostAccurate.accuracy}%` } : null
    };
  }

  // ==================== PUBLIC SOCKET HANDLERS ====================

  createTournament(socket, payload = {}, cb) {
    const code = this._newUniqueCode();
    const playerId = `p_${generateCode(8)}`;
    const token = generateToken();
    const heroId = sanitizeHero(payload.heroId);
    const hostName = sanitizeName(payload.name, heroId.charAt(0).toUpperCase() + heroId.slice(1));
    const tourneyName = sanitizeName(payload.tournamentName, `${hostName}'s Arena`).slice(0, 28);
    const difficulty = sanitizeDiff(payload.difficulty);
    const scheduleMode = payload.scheduleMode === 'sequential' ? 'sequential' : 'parallel';
    const hostPlays = payload.hostPlays !== false; // default true

    const host = {
      id: playerId,
      name: hostName,
      heroId,
      profileReady: true,
      isPlayer: hostPlays,
      token,
      socketId: socket.id,
      connected: true
    };

    const t = {
      code,
      name: tourneyName,
      hostId: playerId,
      difficulty,
      scheduleMode,
      hostPlays,
      readyTimeoutSec: DEFAULT_READY_TIMEOUT_SEC,
      status: 'LOBBY',
      participants: new Map([[playerId, host]]),
      matches: [],
      podium: null,
      awards: null,
      updatedAt: Date.now()
    };

    this.tournaments.set(code, t);
    this._attachSocket(socket, t, host);
    this._broadcast(t);

    if (cb) {
      cb({
        ok: true,
        code,
        playerId,
        token,
        state: this._serialize(t)
      });
    }
  }

  joinTournament(socket, payload = {}, cb) {
    const code = String(payload.code || '').trim().toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found. Check the code.' });
    this._touch(t);

    const existing = this._findByToken(t, payload.reconnectToken);
    if (existing) {
      const reconName = String(payload.name || '').trim();
      if (reconName) {
        existing.name = sanitizeName(reconName, existing.name);
        existing.profileReady = true;
      }
      if (payload.heroId && t.status === 'LOBBY') existing.heroId = sanitizeHero(payload.heroId);
      this._attachSocket(socket, t, existing);
      this._broadcast(t);
      const liveMatch = this._findLiveMatchForPlayer(t, existing.id);
      const snapshot = liveMatch && liveMatch.engine
        ? liveMatch.engine.getSnapshot(existing.id)
        : null;
      return cb && cb({
        ok: true,
        code,
        playerId: existing.id,
        token: existing.token,
        reconnected: true,
        state: this._serialize(t),
        snapshot
      });
    }

    const playerId = `p_${generateCode(8)}`;
    const token = generateToken();
    const heroId = sanitizeHero(payload.heroId);
    // Late joiners after tournament started enter as spectators
    const isPlayer = t.status === 'LOBBY';
    const rawName = String(payload.name || '').trim();
    const profileReady = rawName.length > 0 || !isPlayer;
    const name = rawName.length > 0
      ? sanitizeName(rawName, 'Duelist')
      : (isPlayer ? 'Choosing name...' : 'Spectator');

    if (isPlayer && Array.from(t.participants.values()).filter((p) => p.isPlayer).length >= 16) {
      return cb && cb({ ok: false, error: 'Tournament is full (max 16 players).' });
    }

    const participant = {
      id: playerId,
      name,
      heroId,
      profileReady,
      isPlayer,
      token,
      socketId: socket.id,
      connected: true
    };

    t.participants.set(playerId, participant);
    this._attachSocket(socket, t, participant);
    this._broadcast(t);

    if (cb) {
      cb({
        ok: true,
        code,
        playerId,
        token,
        joinedAsSpectator: !isPlayer,
        state: this._serialize(t)
      });
    }
  }

  updateProfile(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found.' });
    const p = t.participants.get(socket.data.playerId);
    if (!p) return cb && cb({ ok: false, error: 'Participant not found.' });

    if (t.status !== 'LOBBY') {
      return cb && cb({ ok: false, error: 'Profiles are locked after tournament start.' });
    }
    if (typeof payload.name === 'string') {
      const trimmed = payload.name.replace(/[\r\n\t<>]/g, '').trim().slice(0, 16);
      if (trimmed) {
        p.name = trimmed;
        p.profileReady = true;
      } else {
        p.name = p.isPlayer ? 'Choosing name...' : 'Spectator';
        p.profileReady = !p.isPlayer;
      }
    }
    if (payload.heroId) p.heroId = sanitizeHero(payload.heroId);
    if (p.id === t.hostId && typeof payload.hostPlays === 'boolean') {
      p.isPlayer = payload.hostPlays;
      t.hostPlays = payload.hostPlays;
    }
    if (p.id === t.hostId && payload.scheduleMode) {
      t.scheduleMode = payload.scheduleMode === 'sequential' ? 'sequential' : 'parallel';
    }
    this._touch(t);
    this._broadcast(t);
    if (cb) cb({ ok: true, state: this._serialize(t) });
  }

  startTournament(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found.' });
    if (socket.data.playerId !== t.hostId) {
      return cb && cb({ ok: false, error: 'Only the tournament host can start.' });
    }
    if (t.status !== 'LOBBY') {
      return cb && cb({ ok: false, error: 'Tournament already started.' });
    }

    const players = Array.from(t.participants.values()).filter((p) => p.isPlayer);
    const pendingConnected = players.find((p) => p.connected && p.profileReady === false);
    if (pendingConnected) {
      return cb && cb({ ok: false, error: 'Waiting for all players to enter their name!' });
    }
    for (const p of players) {
      if (p.profileReady === false) {
        p.name = 'Duelist';
        p.profileReady = true;
      }
    }
    const playerIds = players.map((p) => p.id);

    if (playerIds.length < 2) {
      return cb && cb({ ok: false, error: 'At least 2 players are needed to start.' });
    }

    const pairings = generateRoundRobinSchedule(playerIds);
    t.matches = pairings.map((pair, idx) => ({
      matchId: `t_${t.code}_G${idx + 1}`,
      stage: 'GROUP',
      tourneyRound: pair.tourneyRound,
      queueOrder: pair.queueOrder,
      status: 'QUEUED',
      playerAId: pair.playerAId,
      playerBId: pair.playerBId,
      readyA: false,
      readyB: false,
      readyDeadlineAt: null,
      readyTimedOut: false,
      readyTimer: null,
      scoreA: 0,
      scoreB: 0,
      hpA: 100,
      hpB: 100,
      hpDiffA: 0,
      hpDiffB: 0,
      winnerId: null,
      reason: null,
      stats: null,
      engine: null
    }));

    t.status = 'GROUP_STAGE';
    this._touch(t);
    this._advanceQueue(t);
    this._broadcast(t);

    if (cb) cb({ ok: true, state: this._serialize(t) });
  }

  setMatchReady(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found.' });
    const m = t.matches.find((x) => x.matchId === payload.matchId);
    if (!m || m.status !== 'READY_CHECK') {
      return cb && cb({ ok: false, error: 'Match is not in ready check.' });
    }

    const playerId = socket.data.playerId;
    if (m.playerAId === playerId) m.readyA = !!payload.ready;
    else if (m.playerBId === playerId) m.readyB = !!payload.ready;
    else return cb && cb({ ok: false, error: 'You are not a player in this match.' });

    this._touch(t);

    if (m.readyA && m.readyB) {
      this._launchMatch(t, m);
    } else {
      this._broadcast(t);
    }
    if (cb) cb({ ok: true, state: this._serialize(t) });
  }

  hostAction(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found.' });
    if (socket.data.playerId !== t.hostId) {
      return cb && cb({ ok: false, error: 'Only the host can perform this action.' });
    }
    const m = t.matches.find((x) => x.matchId === payload.matchId);
    if (!m || m.status !== 'READY_CHECK') {
      return cb && cb({ ok: false, error: 'Match is not in ready check.' });
    }

    const { action, winnerId } = payload;
    this._touch(t);

    if (action === 'extend') {
      this._clearReadyTimer(m);
      m.readyTimedOut = false;
      m.readyDeadlineAt = Date.now() + 45000;
      m.readyTimer = setTimeout(() => {
        m.readyTimer = null;
        if (m.status === 'READY_CHECK') {
          m.readyTimedOut = true;
          this._broadcast(t);
        }
      }, 45000);
    } else if (action === 'defer') {
      if (m.stage === 'FINAL') {
        return cb && cb({ ok: false, error: 'Cannot defer the Grand Final.' });
      }
      this._clearReadyTimer(m);
      const maxOrder = t.matches.reduce((acc, x) => Math.max(acc, x.queueOrder), 0);
      m.status = 'QUEUED';
      m.readyA = false;
      m.readyB = false;
      m.readyTimedOut = false;
      m.readyDeadlineAt = null;
      m.queueOrder = maxOrder + 1;
      this._advanceQueue(t);
    } else if (action === 'walkover') {
      this._clearReadyTimer(m);
      let winId = winnerId;
      if (winId !== m.playerAId && winId !== m.playerBId) {
        winId = m.readyA ? m.playerAId : (m.readyB ? m.playerBId : m.playerAId);
      }
      m.status = 'WALKOVER';
      m.winnerId = winId;
      m.scoreA = winId === m.playerAId ? BEST_OF_WINS : 0;
      m.scoreB = winId === m.playerBId ? BEST_OF_WINS : 0;
      m.hpDiffA = winId === m.playerAId ? 100 : -100;
      m.hpDiffB = winId === m.playerBId ? 100 : -100;
      m.reason = 'WALKOVER';
      m.readyTimedOut = false;
      m.readyDeadlineAt = null;
      if (m.stage === 'FINAL') {
        this._completeTournament(t, {
          winnerId: winId,
          loserId: winId === m.playerAId ? m.playerBId : m.playerAId
        });
      } else {
        this._advanceQueue(t);
      }
    } else {
      return cb && cb({ ok: false, error: 'Unknown host action.' });
    }

    this._broadcast(t);
    if (cb) cb({ ok: true, state: this._serialize(t) });
  }

  spectateMatch(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: false, error: 'Tournament not found.' });
    const m = t.matches.find((x) => x.matchId === payload.matchId);
    if (!m || m.status !== 'LIVE' || !m.engine) {
      return cb && cb({ ok: false, error: 'Match is not live right now.' });
    }

    if (socket.data.spectatingMatchId) {
      socket.leave(`match:${socket.data.spectatingMatchId}`);
    }
    socket.data.spectatingMatchId = m.matchId;
    socket.join(m.engine.roomName);

    const snapshot = m.engine.getSnapshot(null);
    socket.emit('match:snapshot', snapshot);
    if (cb) cb({ ok: true, snapshot });
  }

  stopSpectate(socket, payload = {}, cb) {
    const matchId = payload.matchId || socket.data.spectatingMatchId;
    if (matchId) {
      socket.leave(`match:${matchId}`);
    }
    delete socket.data.spectatingMatchId;
    if (cb) cb({ ok: true });
  }

  leaveTournament(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.tourneyCode || '').toUpperCase();
    const t = this.tournaments.get(code);
    if (!t) return cb && cb({ ok: true });
    const playerId = socket.data.playerId;

    socket.leave(this._channel(code));
    if (socket.data.spectatingMatchId) {
      socket.leave(`match:${socket.data.spectatingMatchId}`);
      delete socket.data.spectatingMatchId;
    }
    delete socket.data.tourneyCode;

    const p = t.participants.get(playerId);
    if (!p) return cb && cb({ ok: true });

    if (t.status === 'LOBBY') {
      t.participants.delete(playerId);
      if (t.participants.size === 0) {
        this.tournaments.delete(code);
        return cb && cb({ ok: true });
      }
      if (t.hostId === playerId) {
        t.hostId = Array.from(t.participants.keys())[0];
      }
    } else {
      p.connected = false;
      const live = this._findLiveMatchForPlayer(t, playerId);
      if (live && live.engine) {
        const slot = live.engine.slotByPlayerId[playerId];
        if (slot) live.engine.setPlayerConnected(playerId, false);
      }
    }
    this._touch(t);
    this._broadcast(t);
    if (cb) cb({ ok: true });
  }

  handleDisconnect(socket) {
    const code = socket.data.tourneyCode;
    if (!code) return;
    const t = this.tournaments.get(code);
    if (!t) return;
    const p = t.participants.get(socket.data.playerId);
    if (!p || p.socketId !== socket.id) return;

    p.connected = false;
    this._touch(t);

    const live = this._findLiveMatchForPlayer(t, p.id);
    if (live && live.engine && !live.engine.finished) {
      live.engine.setPlayerConnected(p.id, false);
    }
    this._broadcast(t);
  }

  cleanupStale() {
    const now = Date.now();
    for (const [code, t] of this.tournaments.entries()) {
      const anyConnected = Array.from(t.participants.values()).some((p) => p.connected);
      if (!anyConnected && now - t.updatedAt > TOURNEY_IDLE_TTL_MS) {
        for (const m of t.matches) {
          this._clearReadyTimer(m);
          if (m.engine) {
            this.matchRegistry.delete(m.matchId);
            m.engine.destroy();
          }
        }
        this.tournaments.delete(code);
      }
    }
  }

  count() {
    return this.tournaments.size;
  }
}

module.exports = {
  TournamentManager,
  generateRoundRobinSchedule
};
