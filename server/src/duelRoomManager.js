// ==========================================================================
// ENGLISH FIGHTER — 1v1 Duel Room Manager
// Handles room creation, share codes/QR, Ready-check, Bo3 launch, and Rematch.
// ==========================================================================

const crypto = require('crypto');
const { DuelEngine } = require('./duelEngine');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const VALID_HEROES = new Set(['arthur', 'sylvana', 'magnus', 'morgana']);
const VALID_DIFFS = new Set(['all', 'easy_medium', 'medium_hard', 'hard']);
const ROOM_IDLE_TTL_MS = 15 * 60 * 1000;

function generateCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  }
  return out;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function sanitizeName(name, fallback = 'Duelist') {
  const clean = String(name || '').replace(/[\r\n\t<>]/g, '').trim().slice(0, 16);
  return clean || fallback;
}

function sanitizeHero(heroId) {
  const h = String(heroId || 'arthur').toLowerCase();
  return VALID_HEROES.has(h) ? h : 'arthur';
}

function sanitizeDiff(diff) {
  const d = String(diff || 'all').toLowerCase();
  return VALID_DIFFS.has(d) ? d : 'all';
}

class DuelRoomManager {
  constructor(io, questionStore, matchRegistry) {
    this.io = io;
    this.questionStore = questionStore;
    this.matchRegistry = matchRegistry;
    this.rooms = new Map(); // code -> room
  }

  _newUniqueCode() {
    let code = generateCode(6);
    while (this.rooms.has(code)) {
      code = generateCode(6);
    }
    return code;
  }

  _roomChannel(code) {
    return `duel:${code}`;
  }

  _touch(room) {
    room.updatedAt = Date.now();
  }

  _serialize(room) {
    const players = Array.from(room.players.values()).map((p) => ({
      id: p.id,
      slot: p.slot,
      name: p.name,
      heroId: p.heroId,
      profileReady: p.profileReady !== false,
      ready: !!p.ready,
      connected: !!p.connected,
      isHost: p.id === room.hostId
    }));
    players.sort((a, b) => (a.slot === 'A' ? 0 : 1) - (b.slot === 'A' ? 0 : 1));
    return {
      code: room.code,
      difficulty: room.difficulty,
      status: room.status, // 'lobby' | 'countdown' | 'playing' | 'finished'
      matchId: room.engine ? room.engine.matchId : null,
      countdownEndsAt: room.countdownEndsAt || null,
      players,
      lastWinnerId: room.lastResult ? room.lastResult.winnerId : null,
      serverNow: Date.now()
    };
  }

  _broadcast(room) {
    this.io.to(this._roomChannel(room.code)).emit('duel:state', this._serialize(room));
  }

  _findPlayerByToken(room, token) {
    if (!token) return null;
    for (const p of room.players.values()) {
      if (p.token === token) return p;
    }
    return null;
  }

  _attachSocket(socket, room, player) {
    player.socketId = socket.id;
    player.connected = true;
    socket.data.duelCode = room.code;
    socket.data.playerId = player.id;
    socket.join(this._roomChannel(room.code));

    if (room.engine) {
      socket.join(room.engine.roomName);
      room.engine.setPlayerConnected(player.id, true);
    }
  }

  createRoom(socket, payload = {}, cb) {
    const code = this._newUniqueCode();
    const playerId = `p_${generateCode(8)}`;
    const token = generateToken();
    const heroId = sanitizeHero(payload.heroId);
    const name = sanitizeName(payload.name, heroId.charAt(0).toUpperCase() + heroId.slice(1));
    const difficulty = sanitizeDiff(payload.difficulty);

    const player = {
      id: playerId,
      slot: 'A',
      name,
      heroId,
      profileReady: true,
      token,
      socketId: socket.id,
      ready: false,
      connected: true
    };

    const room = {
      code,
      hostId: playerId,
      difficulty,
      status: 'lobby',
      players: new Map([[playerId, player]]),
      countdownTimer: null,
      countdownEndsAt: null,
      engine: null,
      lastResult: null,
      updatedAt: Date.now()
    };

    this.rooms.set(code, room);
    this._attachSocket(socket, room, player);
    this._broadcast(room);

    if (typeof cb === 'function') {
      cb({
        ok: true,
        code,
        playerId,
        token,
        state: this._serialize(room)
      });
    }
  }

  joinRoom(socket, payload = {}, cb) {
    const code = String(payload.code || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      return cb && cb({ ok: false, error: 'Room not found. Check the duel code.' });
    }
    this._touch(room);

    // Seamless reconnect by token
    const existing = this._findPlayerByToken(room, payload.reconnectToken);
    if (existing) {
      const reconName = String(payload.name || '').trim();
      if (reconName) {
        existing.name = sanitizeName(reconName, existing.name);
        existing.profileReady = true;
      }
      if (payload.heroId && room.status === 'lobby') existing.heroId = sanitizeHero(payload.heroId);
      this._attachSocket(socket, room, existing);
      this._broadcast(room);
      const snapshot = room.engine && room.status === 'playing'
        ? room.engine.getSnapshot(existing.id)
        : null;
      return cb && cb({
        ok: true,
        code,
        playerId: existing.id,
        token: existing.token,
        reconnected: true,
        state: this._serialize(room),
        snapshot
      });
    }

    if (room.players.size >= 2) {
      return cb && cb({ ok: false, error: 'This 1v1 room is already full.' });
    }

    const usedSlots = new Set(Array.from(room.players.values()).map((p) => p.slot));
    const slot = usedSlots.has('A') ? 'B' : 'A';
    const playerId = `p_${generateCode(8)}`;
    const token = generateToken();
    const heroId = sanitizeHero(payload.heroId);
    const rawName = String(payload.name || '').trim();
    const profileReady = rawName.length > 0;
    const name = profileReady ? sanitizeName(rawName, 'Duelist') : 'Choosing name...';

    const player = {
      id: playerId,
      slot,
      name,
      heroId,
      profileReady,
      token,
      socketId: socket.id,
      ready: false,
      connected: true
    };

    room.players.set(playerId, player);
    this._attachSocket(socket, room, player);
    this._broadcast(room);

    if (typeof cb === 'function') {
      cb({
        ok: true,
        code,
        playerId,
        token,
        state: this._serialize(room)
      });
    }
  }

  updateProfile(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.duelCode || '').toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found.' });
    const player = room.players.get(socket.data.playerId);
    if (!player) return cb && cb({ ok: false, error: 'Player not in room.' });

    if (room.status !== 'lobby' && room.status !== 'finished') {
      return cb && cb({ ok: false, error: 'Cannot change hero during battle.' });
    }
    if (typeof payload.name === 'string') {
      const trimmed = payload.name.replace(/[\r\n\t<>]/g, '').trim().slice(0, 16);
      if (trimmed) {
        player.name = trimmed;
        player.profileReady = true;
      } else {
        player.name = 'Choosing name...';
        player.profileReady = false;
        if (player.ready) {
          player.ready = false;
          if (room.status === 'countdown') this._cancelCountdown(room);
        }
      }
    }
    if (payload.heroId) player.heroId = sanitizeHero(payload.heroId);
    if (payload.difficulty && player.id === room.hostId) {
      room.difficulty = sanitizeDiff(payload.difficulty);
    }
    this._touch(room);
    this._broadcast(room);
    if (cb) cb({ ok: true, state: this._serialize(room) });
  }

  setReady(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.duelCode || '').toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found.' });
    const player = room.players.get(socket.data.playerId);
    if (!player) return cb && cb({ ok: false, error: 'Player not in room.' });

    if (room.status === 'finished') {
      room.status = 'lobby';
    }
    if (room.status !== 'lobby' && room.status !== 'countdown') {
      return cb && cb({ ok: false, error: 'Match already in progress.' });
    }
    if (payload.ready && player.profileReady === false) {
      return cb && cb({ ok: false, error: 'Please enter your duelist name first!' });
    }

    player.ready = !!payload.ready;
    this._touch(room);

    const list = Array.from(room.players.values());
    const bothReady = list.length === 2 && list.every((p) => p.ready && p.connected);

    if (bothReady && room.status === 'lobby') {
      this._startCountdown(room);
    } else if (!bothReady && room.status === 'countdown') {
      this._cancelCountdown(room);
    }

    this._broadcast(room);
    if (cb) cb({ ok: true, state: this._serialize(room) });
  }

  _cancelCountdown(room) {
    if (room.countdownTimer) {
      clearTimeout(room.countdownTimer);
      room.countdownTimer = null;
    }
    room.countdownEndsAt = null;
    room.status = 'lobby';
  }

  _startCountdown(room) {
    room.status = 'countdown';
    room.countdownEndsAt = Date.now() + 2400;
    this.io.to(this._roomChannel(room.code)).emit('duel:countdown', {
      code: room.code,
      countdownEndsAt: room.countdownEndsAt,
      serverNow: Date.now()
    });

    room.countdownTimer = setTimeout(() => {
      room.countdownTimer = null;
      const list = Array.from(room.players.values());
      if (list.length < 2 || !list.every((p) => p.ready)) {
        this._cancelCountdown(room);
        this._broadcast(room);
        return;
      }
      this._launchMatch(room);
    }, 2400);
  }

  _launchMatch(room) {
    if (room.engine) {
      this.matchRegistry.delete(room.engine.matchId);
      room.engine.destroy();
      room.engine = null;
    }

    const list = Array.from(room.players.values());
    const playerA = list.find((p) => p.slot === 'A') || list[0];
    const playerB = list.find((p) => p.slot === 'B') || list[1];
    const matchId = `d_${room.code}_${Date.now().toString(36)}`;

    const engine = new DuelEngine({
      matchId,
      roomType: 'duel',
      stage: 'DUEL',
      playerA,
      playerB,
      difficulty: room.difficulty,
      questionStore: this.questionStore,
      io: this.io,
      onFinish: (result) => {
        room.lastResult = result;
        room.status = 'finished';
        for (const p of room.players.values()) p.ready = false;
        this._touch(room);
        this.matchRegistry.delete(matchId);
        this._broadcast(room);
      }
    });

    room.engine = engine;
    room.status = 'playing';
    room.countdownEndsAt = null;
    this.matchRegistry.set(matchId, engine);

    for (const p of room.players.values()) {
      const s = this.io.sockets.sockets.get(p.socketId);
      if (s) s.join(engine.roomName);
    }

    this._broadcast(room);
    this.io.to(this._roomChannel(room.code)).emit('duel:enter_match', {
      code: room.code,
      match: engine.getEnterPayload(),
      serverNow: Date.now()
    });

    setTimeout(() => {
      if (room.engine === engine && !engine.destroyed) {
        engine.start();
      }
    }, 350);
  }

  requestRematch(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.duelCode || '').toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return cb && cb({ ok: false, error: 'Room not found.' });
    const player = room.players.get(socket.data.playerId);
    if (!player) return cb && cb({ ok: false, error: 'Player not in room.' });

    if (room.engine && !room.engine.finished) {
      return cb && cb({ ok: false, error: 'Match is still running.' });
    }
    if (room.engine) {
      socket.leave(room.engine.roomName);
    }
    room.status = 'lobby';
    player.ready = true;
    this._touch(room);

    const list = Array.from(room.players.values());
    if (list.length === 2 && list.every((p) => p.ready && p.connected)) {
      this._startCountdown(room);
    }
    this._broadcast(room);
    if (cb) cb({ ok: true, state: this._serialize(room) });
  }

  leaveRoom(socket, payload = {}, cb) {
    const code = String(payload.code || socket.data.duelCode || '').toUpperCase();
    const room = this.rooms.get(code);
    if (!room) return cb && cb({ ok: true });
    const playerId = socket.data.playerId;
    const player = room.players.get(playerId);

    socket.leave(this._roomChannel(code));
    if (room.engine) socket.leave(room.engine.roomName);
    delete socket.data.duelCode;

    if (!player) return cb && cb({ ok: true });

    if (room.engine && !room.engine.finished) {
      const slot = room.engine.slotByPlayerId[playerId];
      if (slot) room.engine.forfeit(slot, 'FORFEIT');
    }

    this._cancelCountdown(room);
    room.players.delete(playerId);
    this._touch(room);

    if (room.players.size === 0) {
      if (room.engine) {
        this.matchRegistry.delete(room.engine.matchId);
        room.engine.destroy();
      }
      this.rooms.delete(code);
    } else {
      const next = Array.from(room.players.values())[0];
      if (room.hostId === playerId) room.hostId = next.id;
      next.ready = false;
      this._broadcast(room);
    }
    if (cb) cb({ ok: true });
  }

  handleDisconnect(socket) {
    const code = socket.data.duelCode;
    if (!code) return;
    const room = this.rooms.get(code);
    if (!room) return;
    const player = room.players.get(socket.data.playerId);
    if (!player || player.socketId !== socket.id) return;

    player.connected = false;
    this._touch(room);

    if (room.status === 'countdown') {
      this._cancelCountdown(room);
    }
    if (room.engine && !room.engine.finished) {
      room.engine.setPlayerConnected(player.id, false);
    }
    this._broadcast(room);
  }

  cleanupStale() {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      const anyConnected = Array.from(room.players.values()).some((p) => p.connected);
      if (!anyConnected && now - room.updatedAt > ROOM_IDLE_TTL_MS) {
        this._cancelCountdown(room);
        if (room.engine) {
          this.matchRegistry.delete(room.engine.matchId);
          room.engine.destroy();
        }
        this.rooms.delete(code);
      }
    }
  }

  count() {
    return this.rooms.size;
  }
}

module.exports = {
  DuelRoomManager,
  generateCode,
  generateToken,
  sanitizeName,
  sanitizeHero,
  sanitizeDiff
};
