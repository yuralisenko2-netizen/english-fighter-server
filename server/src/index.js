// ==========================================================================
// ENGLISH FIGHTER — Multiplayer WebSocket Server Entrypoint
// Express (/health) + Socket.IO authoritative arena server.
// ==========================================================================

const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { QuestionStore } = require('./questionStore');
const { DuelRoomManager } = require('./duelRoomManager');
const { TournamentManager } = require('./tournamentManager');

const PORT = Number(process.env.PORT) || 3001;
const startedAt = Date.now();

const questionStore = new QuestionStore();
console.log(`[QuestionStore] Loaded ${questionStore.totalCount()} questions from ${questionStore.sourceDir}`);

const app = express();
app.use(cors());
app.use(express.json());

// Registry of active DuelEngine instances keyed by matchId
const matchRegistry = new Map();

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingInterval: 10000,
  pingTimeout: 20000
});

const duelManager = new DuelRoomManager(io, questionStore, matchRegistry);
const tourneyManager = new TournamentManager(io, questionStore, matchRegistry);

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'english-fighter-server',
    questions: questionStore.totalCount(),
    categories: questionStore.getCategoryCounts(),
    activeMatches: matchRegistry.size,
    duelRooms: duelManager.count(),
    tournaments: tourneyManager.count(),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
  });
});

// Serve static frontend on single port during local dev (skipped inside Docker /app)
const localFrontendDir = path.resolve(__dirname, '../..');
if (fs.existsSync(path.join(localFrontendDir, 'index.html'))) {
  app.use(express.static(localFrontendDir));
}

io.on('connection', (socket) => {
  // Clock synchronization endpoint
  socket.on('net:ping', (clientSentAt, cb) => {
    if (typeof cb === 'function') {
      cb({ clientSentAt, serverNow: Date.now() });
    }
  });

  // ==================== MODE 1: 1v1 DUELS ====================
  socket.on('duel:create', (payload, cb) => duelManager.createRoom(socket, payload, cb));
  socket.on('duel:join', (payload, cb) => duelManager.joinRoom(socket, payload, cb));
  socket.on('duel:update_profile', (payload, cb) => duelManager.updateProfile(socket, payload, cb));
  socket.on('duel:set_ready', (payload, cb) => duelManager.setReady(socket, payload, cb));
  socket.on('duel:rematch', (payload, cb) => duelManager.requestRematch(socket, payload, cb));
  socket.on('duel:leave', (payload, cb) => duelManager.leaveRoom(socket, payload, cb));

  // ==================== MODE 2: TOURNAMENTS ====================
  socket.on('tourney:create', (payload, cb) => tourneyManager.createTournament(socket, payload, cb));
  socket.on('tourney:join', (payload, cb) => tourneyManager.joinTournament(socket, payload, cb));
  socket.on('tourney:update_profile', (payload, cb) => tourneyManager.updateProfile(socket, payload, cb));
  socket.on('tourney:start', (payload, cb) => tourneyManager.startTournament(socket, payload, cb));
  socket.on('tourney:match_ready', (payload, cb) => tourneyManager.setMatchReady(socket, payload, cb));
  socket.on('tourney:host_action', (payload, cb) => tourneyManager.hostAction(socket, payload, cb));
  socket.on('tourney:spectate', (payload, cb) => tourneyManager.spectateMatch(socket, payload, cb));
  socket.on('tourney:stop_spectate', (payload, cb) => tourneyManager.stopSpectate(socket, payload, cb));
  socket.on('tourney:leave', (payload, cb) => tourneyManager.leaveTournament(socket, payload, cb));

  // ==================== SHARED AUTHORITATIVE MATCH EVENTS ====================
  socket.on('match:answer', (payload = {}) => {
    const engine = matchRegistry.get(payload.matchId);
    if (!engine) return;
    engine.handleAnswer(socket.data.playerId, payload);
  });

  socket.on('match:request_snapshot', (payload = {}, cb) => {
    const engine = matchRegistry.get(payload.matchId);
    if (!engine) return cb && cb({ ok: false, error: 'Match not found.' });
    const snapshot = engine.getSnapshot(socket.data.playerId);
    socket.emit('match:snapshot', snapshot);
    if (cb) cb({ ok: true, snapshot });
  });

  socket.on('disconnect', () => {
    duelManager.handleDisconnect(socket);
    tourneyManager.handleDisconnect(socket);
  });
});

// Periodic cleanup of stale empty rooms
setInterval(() => {
  duelManager.cleanupStale();
  tourneyManager.cleanupStale();
}, 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[ENGLISH FIGHTER] Server listening on http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`[ENGLISH FIGHTER] LAN (${name}): http://${net.address}:${PORT}`);
      }
    }
  }
});
