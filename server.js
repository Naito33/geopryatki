// Геопрятки — сервер. Запуск: MAPILLARY_TOKEN=... node server.js
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.MAPILLARY_TOKEN || '';

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.get('/config.js', (req, res) => {
  res.type('application/javascript').send(`window.MLY_TOKEN=${JSON.stringify(TOKEN)};`);
});
const lib = (p) => express.static(path.join(__dirname, 'node_modules', p));
app.use('/lib/leaflet', lib('leaflet/dist'));
app.use('/lib/mapillary', lib('mapillary-js/dist'));
app.use('/lib/vectorgrid', lib('leaflet.vectorgrid/dist'));
app.use(express.static(path.join(__dirname, 'public')));

const TEAMS = [
  { name: 'Красные', color: '#e63946' },
  { name: 'Синие', color: '#1d6fd8' },
  { name: 'Зелёные', color: '#2a9d4b' },
  { name: 'Жёлтые', color: '#e9b400' },
  { name: 'Фиолетовые', color: '#8e44ad' },
  { name: 'Оранжевые', color: '#f07818' },
  { name: 'Бирюзовые', color: '#13a3a3' },
  { name: 'Розовые', color: '#e0559b' },
];

const rooms = new Map();

const newCode = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join(''); } while (rooms.has(c));
  return c;
};

const clampInt = (v, lo, hi, def) => {
  v = parseInt(v, 10);
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def;
};
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function haversineKm(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const pointsFor = (km) => Math.round(5000 * Math.exp(-km / 1500));

function createRoom(hostId) {
  const room = {
    code: newCode(),
    hostId,
    settings: { teamCount: 2, rounds: 3, hideTime: 180, seekTime: 180, allowMove: true },
    players: {},
    phase: 'lobby',
    round: 0,
    deadline: null,
    timer: null,
    activeTeams: [],
    hides: {},
    guesses: {},
    ready: {},
    scores: {},
    lastResult: null,
    history: [],
  };
  rooms.set(room.code, room);
  return room;
}

const teamPlayers = (room, t) => Object.values(room.players).filter((p) => p.team === t);

function setPhase(room, phase, seconds) {
  clearTimeout(room.timer);
  room.phase = phase;
  room.ready = {};
  room.deadline = seconds ? Date.now() + seconds * 1000 : null;
  if (seconds) room.timer = setTimeout(() => onDeadline(room), seconds * 1000 + 500);
}

function onDeadline(room) {
  if (room.phase === 'hide') startSeek(room);
  else if (room.phase === 'seek') reveal(room);
}

function startRound(room) {
  room.round += 1;
  room.hides = {};
  room.guesses = {};
  room.lastResult = null;
  setPhase(room, 'hide', room.settings.hideTime);
  broadcast(room);
}

function startSeek(room) {
  // Команды, которые не успели спрятаться, в этом раунде не ищут их, но сами ищут.
  const hidden = room.activeTeams.filter((t) => room.hides[t]);
  if (hidden.length === 0) return reveal(room);
  room.activeTeams.forEach((t) => (room.guesses[t] = {}));
  setPhase(room, 'seek', room.settings.seekTime);
  broadcast(room);
}

function reveal(room) {
  const rows = [];
  const roundScore = {};
  room.activeTeams.forEach((t) => (roundScore[t] = 0));
  for (const target of room.activeTeams) {
    const hide = room.hides[target];
    if (!hide) continue;
    const seekers = room.activeTeams.filter((s) => s !== target);
    let missSum = 0;
    for (const s of seekers) {
      const g = room.guesses[s]?.[target];
      const km = g ? haversineKm(hide, g) : null;
      const pts = g ? pointsFor(km) : 0;
      roundScore[s] += pts;
      missSum += 5000 - pts;
      rows.push({ target, seeker: s, km, pts, guess: g ? { lat: g.lat, lng: g.lng } : null });
    }
    const hidePts = seekers.length ? Math.round(missSum / seekers.length / 2) : 0;
    roundScore[target] += hidePts;
    rows.push({ target, hideBonus: hidePts });
  }
  for (const t of room.activeTeams) room.scores[t] = (room.scores[t] || 0) + roundScore[t];
  room.lastResult = {
    round: room.round,
    rows,
    roundScore,
    hides: Object.fromEntries(Object.entries(room.hides).map(([t, h]) => [t, { lat: h.lat, lng: h.lng, imageId: h.imageId, by: h.by }])),
  };
  room.history.push(room.lastResult);
  setPhase(room, room.round >= room.settings.rounds ? 'final' : 'reveal', 0);
  broadcast(room);
}

function allReady(room) {
  return room.activeTeams.every((t) => room.ready[t] || teamPlayers(room, t).every((p) => !p.connected));
}

function viewFor(room, player) {
  const my = player.team;
  const v = {
    code: room.code,
    me: player.id,
    isHost: room.hostId === player.id,
    settings: room.settings,
    teams: TEAMS.slice(0, room.settings.teamCount),
    players: Object.values(room.players).map((p) => ({ id: p.id, name: p.name, team: p.team, connected: p.connected })),
    phase: room.phase,
    round: room.round,
    deadline: room.deadline,
    serverNow: Date.now(),
    activeTeams: room.activeTeams,
    ready: room.ready,
    scores: room.scores,
    hiddenTeams: Object.keys(room.hides).map(Number),
  };
  if (room.phase === 'hide' && my != null) v.myHide = room.hides[my] || null;
  if (room.phase === 'seek') {
    // Координаты не отправляем: только id панорамы и направление взгляда.
    v.targets = room.activeTeams
      .filter((t) => t !== my && room.hides[t])
      .map((t) => ({ team: t, imageId: room.hides[t].imageId, center: room.hides[t].center, zoom: room.hides[t].zoom }));
    v.myGuesses = my != null ? room.guesses[my] || {} : {};
  }
  if (room.phase === 'reveal' || room.phase === 'final') {
    v.result = room.lastResult;
    v.history = room.history.map((h) => ({ round: h.round, roundScore: h.roundScore }));
  }
  return v;
}

function broadcast(room) {
  for (const p of Object.values(room.players)) {
    if (p.socketId) io.to(p.socketId).emit('state', viewFor(room, p));
  }
}

function backToLobby(room) {
  setPhase(room, 'lobby', 0);
  room.round = 0;
  room.scores = {};
  room.history = [];
  room.hides = {};
  room.guesses = {};
  room.lastResult = null;
  broadcast(room);
}

io.on('connection', (socket) => {
  let room = null;
  let player = null;

  const fail = (msg) => socket.emit('fail', msg);
  const inTeam = () => room && player && player.team != null && room.activeTeams.includes(player.team);

  function attach(r, p) {
    room = r; player = p;
    p.socketId = socket.id;
    p.connected = true;
    socket.emit('joined', { code: r.code, playerId: p.id });
    broadcast(r);
  }

  socket.on('create', ({ name } = {}) => {
    name = String(name || '').trim().slice(0, 20);
    if (!name) return fail('Введи имя');
    const id = crypto.randomUUID();
    const r = createRoom(id);
    r.players[id] = { id, name, team: 0 };
    attach(r, r.players[id]);
  });

  socket.on('join', ({ code, name, playerId } = {}) => {
    const r = rooms.get(String(code || '').trim().toUpperCase());
    if (!r) return fail('Комната не найдена');
    if (playerId && r.players[playerId]) return attach(r, r.players[playerId]);
    name = String(name || '').trim().slice(0, 20);
    if (!name) return fail('Введи имя');
    const id = crypto.randomUUID();
    // Новичок попадает в самую маленькую команду
    const counts = TEAMS.slice(0, r.settings.teamCount).map((_, t) => teamPlayers(r, t).length);
    const team = r.phase === 'lobby' ? counts.indexOf(Math.min(...counts)) : null;
    r.players[id] = { id, name, team };
    attach(r, r.players[id]);
  });

  socket.on('setTeam', ({ team, playerId } = {}) => {
    if (!room || room.phase !== 'lobby') return;
    const target = playerId && room.hostId === player.id ? room.players[playerId] : player;
    if (!target) return;
    team = clampInt(team, 0, room.settings.teamCount - 1, 0);
    target.team = team;
    broadcast(room);
  });

  socket.on('settings', (s = {}) => {
    if (!room || room.hostId !== player.id || room.phase !== 'lobby') return;
    const st = room.settings;
    st.teamCount = clampInt(s.teamCount, 2, TEAMS.length, st.teamCount);
    st.rounds = clampInt(s.rounds, 1, 10, st.rounds);
    st.hideTime = clampInt(s.hideTime, 30, 900, st.hideTime);
    st.seekTime = clampInt(s.seekTime, 30, 900, st.seekTime);
    if (typeof s.allowMove === 'boolean') st.allowMove = s.allowMove;
    for (const p of Object.values(room.players)) if (p.team != null && p.team >= st.teamCount) p.team = 0;
    broadcast(room);
  });

  socket.on('start', () => {
    if (!room || room.hostId !== player.id || room.phase !== 'lobby') return;
    const active = TEAMS.slice(0, room.settings.teamCount).map((_, t) => t).filter((t) => teamPlayers(room, t).length);
    if (active.length < 2) return fail('Нужно хотя бы 2 команды с игроками');
    room.activeTeams = active;
    room.scores = Object.fromEntries(active.map((t) => [t, 0]));
    room.history = [];
    room.round = 0;
    startRound(room);
  });

  socket.on('hide:set', (h = {}) => {
    if (!inTeam() || room.phase !== 'hide' || room.ready[player.team]) return;
    const lat = num(h.lat), lng = num(h.lng);
    if (lat == null || lng == null || typeof h.imageId !== 'string' || !/^\d{1,30}$/.test(h.imageId)) return;
    const c = Array.isArray(h.center) ? h.center.map(num) : [];
    room.hides[player.team] = {
      imageId: h.imageId, lat, lng,
      center: c.length === 2 && c.every((x) => x != null) ? c : [0.5, 0.5],
      zoom: num(h.zoom) ?? 0,
      by: player.name,
    };
    broadcast(room);
  });

  socket.on('guess:set', ({ target, lat, lng } = {}) => {
    if (!inTeam() || room.phase !== 'seek' || room.ready[player.team]) return;
    target = Number(target);
    lat = num(lat); lng = num(lng);
    if (target === player.team || !room.hides[target] || lat == null || lng == null) return;
    room.guesses[player.team][target] = { lat, lng, by: player.name };
    broadcast(room);
  });

  socket.on('ready', ({ value } = {}) => {
    if (!inTeam() || !['hide', 'seek'].includes(room.phase)) return;
    if (room.phase === 'hide' && value && !room.hides[player.team]) return fail('Сначала выберите место');
    room.ready[player.team] = !!value;
    if (allReady(room)) return room.phase === 'hide' ? startSeek(room) : reveal(room);
    broadcast(room);
  });

  socket.on('next', () => {
    if (!room || room.hostId !== player.id) return;
    if (room.phase === 'reveal') startRound(room);
    else if (room.phase === 'final') backToLobby(room);
  });

  socket.on('skip', () => {
    if (!room || room.hostId !== player.id) return;
    onDeadline(room);
  });

  socket.on('lobby', () => {
    if (room && room.hostId === player.id) backToLobby(room);
  });

  socket.on('disconnect', () => {
    if (!room || !player || player.socketId !== socket.id) return;
    player.connected = false;
    player.socketId = null;
    const r = room;
    // Ведущий ушёл — передаём роль тому, кто онлайн
    if (r.hostId === player.id) {
      const next = Object.values(r.players).find((p) => p.connected);
      if (next) r.hostId = next.id;
    }
    if (Object.values(r.players).every((p) => !p.connected)) {
      setTimeout(() => {
        if (Object.values(r.players).every((p) => !p.connected)) { clearTimeout(r.timer); rooms.delete(r.code); }
      }, 30 * 60 * 1000);
    } else if (['hide', 'seek'].includes(r.phase) && allReady(r)) {
      onDeadline(r);
      return;
    }
    broadcast(r);
  });
});

server.listen(PORT, () => {
  console.log(`Геопрятки: http://localhost:${PORT}`);
  if (!TOKEN) console.log('⚠ MAPILLARY_TOKEN не задан — панорамы не загрузятся.');
});

module.exports = { server, haversineKm, pointsFor };
