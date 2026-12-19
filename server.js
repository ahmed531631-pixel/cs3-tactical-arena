'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const MAX_PLAYERS = 10;
const MAX_TEAM = 5;
const COUNTDOWN_SECONDS = 3;
const ROUND_TIME_SECONDS = 180;
const RESPAWN_MS = 2500;
const STATE_TICK_MS = 66; // ~15 Hz optimized broadcast
const HEARTBEAT_MS = 25000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Same 16x16 CS3 Tactical Arena map used by index.html
const MAP = [
  '1111111111111111',
  '1000000000000001',
  '1020000100000201',
  '1000000100000001',
  '1000110000011001',
  '1000100000010001',
  '1000000000000001',
  '1000002000000001',
  '1110110000110111',
  '1000000000000001',
  '1000011001100001',
  '1000010000100001',
  '1000000000000001',
  '1020000000000201',
  '1000000000000001',
  '1111111111111111'
].map((row) => row.split('').map(Number));

// Authoritative weapon table (matches index.html)
const WEAPONS = {
  pistol:  { id: 'pistol',  short: 'TABANCA', dmg: 28,  pellets: 1, cdMs: 260,  spread: 0.065, range: 22 },
  deagle:  { id: 'deagle',  short: 'DEAGLE',  dmg: 62,  pellets: 1, cdMs: 390,  spread: 0.048, range: 24 },
  mp5:     { id: 'mp5',     short: 'MP5',     dmg: 24,  pellets: 1, cdMs: 95,   spread: 0.085, range: 18 },
  shotgun: { id: 'shotgun', short: 'POMPALI', dmg: 21,  pellets: 5, cdMs: 780,  spread: 0.16,  range: 10 },
  p90:     { id: 'p90',     short: 'P90',     dmg: 22,  pellets: 1, cdMs: 80,   spread: 0.095, range: 19 },
  famas:   { id: 'famas',   short: 'FAMAS',   dmg: 33,  pellets: 1, cdMs: 125,  spread: 0.068, range: 24 },
  m4:      { id: 'm4',      short: 'M4',      dmg: 38,  pellets: 1, cdMs: 140,  spread: 0.06,  range: 26 },
  ak47:    { id: 'ak47',    short: 'AK-47',   dmg: 48,  pellets: 1, cdMs: 175,  spread: 0.08,  range: 26 },
  aug:     { id: 'aug',     short: 'AUG',     dmg: 42,  pellets: 1, cdMs: 155,  spread: 0.045, range: 28 },
  sniper:  { id: 'sniper',  short: 'SNIPER',  dmg: 125, pellets: 1, cdMs: 1200, spread: 0.018, range: 34 }
};

const CT_SPAWNS = [
  { x: 2.2, y: 1.8, a: 0.6 },
  { x: 3.4, y: 1.8, a: 0.6 },
  { x: 4.8, y: 1.8, a: 0.7 },
  { x: 2.2, y: 3.4, a: 0.5 },
  { x: 3.5, y: 3.5, a: 0.6 }
];

const TR_SPAWNS = [
  { x: 13.8, y: 14.2, a: -2.5 },
  { x: 12.6, y: 14.2, a: -2.5 },
  { x: 11.2, y: 14.2, a: -2.4 },
  { x: 13.8, y: 12.6, a: -2.6 },
  { x: 12.5, y: 12.5, a: -2.5 }
];

const ALLOWED_AVATARS = new Set(['🎯', '🛡️', '⚡', '🔥', '🐺', '🦅', '💀', '🎖️']);

/** @type {Map<string, object>} */
const rooms = new Map();
/** @type {Map<WebSocket, object>} */
const clients = new Map();

function r2(n) {
  return Math.round(n * 100) / 100;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function isWall(x, y) {
  const ax = Math.floor(x);
  const ay = Math.floor(y);
  return !MAP[ay] || MAP[ay][ax] === undefined || MAP[ay][ax] !== 0;
}

function hasLineOfSight(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.05) return true;
  const step = 0.14;
  for (let t = 0.2; t < dist; t += step) {
    if (isWall(x1 + (dx / dist) * t, y1 + (dy / dist) * t)) return false;
  }
  return true;
}

function sanitizeText(str, maxLen, fallback = '') {
  if (typeof str !== 'string') return fallback;
  const cleaned = str.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeAvatar(av) {
  return typeof av === 'string' && ALLOWED_AVATARS.has(av) ? av : '🎯';
}

function sanitizeTeam(team) {
  return team === 'TR' ? 'TR' : 'CT';
}

function sanitizeWeapon(wid) {
  return typeof wid === 'string' && WEAPONS[wid] ? wid : 'pistol';
}

function generateRoomCode() {
  for (let tries = 0; tries < 500; tries++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_CHARS[crypto.randomInt(0, CODE_CHARS.length)];
    }
    if (!rooms.has(code)) return code;
  }
  // Fallback if somehow exhausted
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function generateId(prefix = 'p') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function send(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcastRoom(room, obj, exceptId = null) {
  const raw = JSON.stringify(obj);
  for (const player of room.players.values()) {
    if (exceptId && player.id === exceptId) continue;
    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(raw);
    }
  }
}

function teamCounts(room) {
  let ct = 0;
  let tr = 0;
  for (const p of room.players.values()) {
    if (p.team === 'CT') ct++;
    else tr++;
  }
  return { ct, tr, total: ct + tr };
}

function getSpawn(team, idx) {
  const list = team === 'CT' ? CT_SPAWNS : TR_SPAWNS;
  const s = list[idx % list.length];
  return { x: s.x, y: s.y, a: s.a };
}

function serializeRoomLobby(room) {
  const counts = teamCounts(room);
  const players = [];
  for (const p of room.players.values()) {
    players.push({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      team: p.team,
      ready: p.ready,
      isHost: p.id === room.hostId,
      kills: p.kills,
      deaths: p.deaths,
      score: p.score
    });
  }
  return {
    type: 'room_state',
    code: room.code,
    name: room.name,
    hostId: room.hostId,
    status: room.status, // 'waiting' | 'starting' | 'playing'
    countdown: room.countdown,
    maxPlayers: MAX_PLAYERS,
    maxTeam: MAX_TEAM,
    counts,
    timeLeft: room.timeLeft,
    players
  };
}

function serializeRoomSummary(room) {
  const counts = teamCounts(room);
  const host = room.players.get(room.hostId);
  return {
    code: room.code,
    name: room.name,
    hostName: host ? host.name : 'Bilinmiyor',
    status: room.status,
    ct: counts.ct,
    tr: counts.tr,
    total: counts.total,
    maxPlayers: MAX_PLAYERS
  };
}

function sendRoomList(ws) {
  const list = [];
  for (const room of rooms.values()) {
    if (room.players.size > 0) {
      list.push(serializeRoomSummary(room));
    }
  }
  list.sort((a, b) => (a.status === 'waiting' ? -1 : 1) - (b.status === 'waiting' ? -1 : 1));
  send(ws, { type: 'room_list', rooms: list });
}

function broadcastRoomState(room) {
  broadcastRoom(room, serializeRoomLobby(room));
}

function broadcastSystemChat(room, text) {
  broadcastRoom(room, {
    type: 'chat',
    system: true,
    name: 'SİSTEM',
    team: 'CT',
    text,
    ts: Date.now()
  });
}

function cancelCountdown(room, reasonText) {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  if (room.status === 'starting') {
    room.status = 'waiting';
    room.countdown = 0;
    if (reasonText) broadcastSystemChat(room, reasonText);
    broadcastRoomState(room);
  }
}

function checkAutoStart(room) {
  if (room.status !== 'waiting') return;
  const counts = teamCounts(room);
  const allReady = room.players.size === MAX_PLAYERS &&
    Array.from(room.players.values()).every((p) => p.ready);

  if (allReady && counts.ct <= MAX_TEAM && counts.tr <= MAX_TEAM) {
    room.status = 'starting';
    room.countdown = COUNTDOWN_SECONDS;
    broadcastSystemChat(room, '10/10 oyuncu hazır! Maç 3 saniye içinde başlıyor...');
    broadcastRoomState(room);

    room.countdownTimer = setInterval(() => {
      const stillReady = room.players.size === MAX_PLAYERS &&
        Array.from(room.players.values()).every((p) => p.ready);
      if (!stillReady) {
        cancelCountdown(room, 'Bir oyuncu ayrıldı veya hazır durumunu kaldırdı. Başlatma iptal edildi.');
        return;
      }
      room.countdown -= 1;
      if (room.countdown <= 0) {
        clearInterval(room.countdownTimer);
        room.countdownTimer = null;
        startMatch(room);
      } else {
        broadcastRoomState(room);
      }
    }, 1000);
  }
}

function startMatch(room) {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  room.status = 'playing';
  room.countdown = 0;
  room.timeLeft = ROUND_TIME_SECONDS;
  room.lastTickAt = Date.now();
  room.dirty = true;

  let ctIdx = 0;
  let trIdx = 0;
  const spawns = [];

  for (const p of room.players.values()) {
    const sp = p.team === 'CT' ? getSpawn('CT', ctIdx++) : getSpawn('TR', trIdx++);
    p.x = sp.x;
    p.y = sp.y;
    p.a = sp.a;
    p.pitch = 0;
    p.z = 0;
    p.hp = 100;
    p.armor = 50;
    p.alive = true;
    p.respawnAt = 0;
    p.kills = 0;
    p.deaths = 0;
    p.score = 0;
    p.lastShotAt = 0;
    spawns.push({ id: p.id, x: p.x, y: p.y, a: p.a, team: p.team });
  }

  broadcastRoomState(room);
  broadcastRoom(room, {
    type: 'match_start',
    code: room.code,
    timeLeft: room.timeLeft,
    spawns
  });
  broadcastSystemChat(room, 'Maç başladı! İyi oyunlar.');
}

function returnRoomToLobby(room, reasonText) {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  room.status = 'waiting';
  room.countdown = 0;
  room.timeLeft = ROUND_TIME_SECONDS;
  room.dirty = false;

  for (const p of room.players.values()) {
    p.ready = false;
    p.hp = 100;
    p.armor = 50;
    p.alive = true;
    p.respawnAt = 0;
  }

  broadcastRoom(room, {
    type: 'match_cancelled',
    code: room.code,
    reason: reasonText || 'Maç iptal edildi. Bekleme odasına dönüldü.'
  });
  if (reasonText) broadcastSystemChat(room, reasonText);
  broadcastRoomState(room);
}

function finishMatchByTime(room) {
  let ctScore = 0;
  let trScore = 0;
  for (const p of room.players.values()) {
    if (p.team === 'CT') ctScore += p.score;
    else trScore += p.score;
  }
  const winner = ctScore === trScore ? 'DRAW' : (ctScore > trScore ? 'CT' : 'TR');

  // Authoritative match bonus credits
  for (const p of room.players.values()) {
    if (winner !== 'DRAW' && p.team === winner) {
      send(p.ws, {
        type: 'reward',
        credits: 300,
        points: 500,
        reason: 'match_win'
      });
    }
  }

  broadcastRoom(room, {
    type: 'match_end',
    winner,
    ctScore,
    trScore,
    scoreboard: Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      team: p.team,
      kills: p.kills,
      deaths: p.deaths,
      score: p.score
    }))
  });

  // Move room back to waiting lobby
  room.status = 'waiting';
  room.countdown = 0;
  room.timeLeft = ROUND_TIME_SECONDS;
  room.dirty = false;
  for (const p of room.players.values()) {
    p.ready = false;
    p.hp = 100;
    p.armor = 50;
    p.alive = true;
    p.respawnAt = 0;
  }
  broadcastRoomState(room);
}

function removePlayerFromRoom(player, reason = 'left') {
  if (!player || !player.roomCode) return;
  const room = rooms.get(player.roomCode);
  const code = player.roomCode;
  player.roomCode = null;
  player.ready = false;
  if (!room) return;

  room.players.delete(player.id);
  if (room.players.size === 0) {
    if (room.countdownTimer) clearInterval(room.countdownTimer);
    rooms.delete(code);
    return;
  }

  // Host migration if host left
  if (room.hostId === player.id) {
    const nextHost = room.players.values().next().value;
    room.hostId = nextHost.id;
    broadcastSystemChat(room, `${nextHost.name} yeni oda sahibi oldu.`);
  }

  if (room.status === 'starting') {
    cancelCountdown(room, `${player.name} ayrıldı. Boş yer açıldı, maç başlatma durduruldu.`);
  } else {
    const msg = reason === 'kicked'
      ? `${player.name} oda sahibi tarafından odadan çıkarıldı.`
      : (reason === 'disconnect' ? `${player.name} bağlantısı koptuğu için odadan çıkarıldı.` : `${player.name} odadan ayrıldı.`);
    broadcastSystemChat(room, msg);
  }

  room.dirty = true;
  broadcastRoomState(room);
}

function handleCreateRoom(ws, session, msg) {
  if (session.roomCode) {
    removePlayerFromRoom(session, 'left');
  }
  const code = generateRoomCode();
  const roomName = sanitizeText(msg.roomName, 24, `${session.name} Odası`);
  const preferredTeam = sanitizeTeam(msg.team);

  const room = {
    code,
    name: roomName,
    hostId: session.id,
    status: 'waiting',
    countdown: 0,
    countdownTimer: null,
    timeLeft: ROUND_TIME_SECONDS,
    lastTickAt: Date.now(),
    dirty: false,
    players: new Map()
  };

  session.roomCode = code;
  session.team = preferredTeam;
  session.ready = false;
  session.kills = 0;
  session.deaths = 0;
  session.score = 0;
  session.hp = 100;
  session.armor = 50;
  session.alive = true;
  session.respawnAt = 0;

  room.players.set(session.id, session);
  rooms.set(code, room);

  send(ws, { type: 'joined_room', code, isHost: true });
  broadcastRoomState(room);
  broadcastSystemChat(room, `Oda oluşturuldu! Kod: ${code}. Maç, 10/10 oyuncu hazır olduğunda otomatik başlar.`);
}

function handleJoinRoom(ws, session, msg) {
  const code = sanitizeText(msg.code, 6, '').toUpperCase();
  if (!code || code.length !== 6) {
    send(ws, { type: 'error', code: 'INVALID_CODE', message: 'Lütfen 6 karakterli geçerli bir oda kodu girin.' });
    return;
  }
  const room = rooms.get(code);
  if (!room) {
    send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: `Oda bulunamadı: ${code}` });
    return;
  }
  if (session.roomCode && session.roomCode !== code) {
    removePlayerFromRoom(session, 'left');
  }
  if (room.players.has(session.id)) {
    send(ws, { type: 'joined_room', code, isHost: room.hostId === session.id });
    send(ws, serializeRoomLobby(room));
    return;
  }
  if (room.players.size >= MAX_PLAYERS) {
    send(ws, { type: 'error', code: 'ROOM_FULL', message: 'Bu oda dolu (10/10).' });
    return;
  }
  if (room.status === 'playing') {
    send(ws, { type: 'error', code: 'MATCH_IN_PROGRESS', message: 'Bu odada maç zaten başladı. Lütfen bitmesini bekleyin.' });
    return;
  }

  const counts = teamCounts(room);
  let targetTeam = sanitizeTeam(msg.team);
  if (targetTeam === 'CT' && counts.ct >= MAX_TEAM) {
    targetTeam = counts.tr < MAX_TEAM ? 'TR' : null;
  } else if (targetTeam === 'TR' && counts.tr >= MAX_TEAM) {
    targetTeam = counts.ct < MAX_TEAM ? 'CT' : null;
  }
  if (!targetTeam) {
    send(ws, { type: 'error', code: 'TEAM_FULL', message: 'Her iki takım da dolu.' });
    return;
  }

  session.roomCode = code;
  session.team = targetTeam;
  session.ready = false;
  session.kills = 0;
  session.deaths = 0;
  session.score = 0;
  session.hp = 100;
  session.armor = 50;
  session.alive = true;
  session.respawnAt = 0;

  room.players.set(session.id, session);
  send(ws, { type: 'joined_room', code, isHost: false });
  broadcastSystemChat(room, `${session.name} odaya katıldı (${targetTeam}).`);
  broadcastRoomState(room);
}

function handleSetTeam(ws, session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room) return;
  if (room.status === 'playing') {
    send(ws, { type: 'error', code: 'TEAM_LOCKED', message: 'Maç başladıktan sonra takım değiştirilemez.' });
    return;
  }
  const desired = msg.team === 'TR' ? 'TR' : (msg.team === 'CT' ? 'CT' : null);
  if (!desired) {
    send(ws, { type: 'error', code: 'INVALID_TEAM', message: 'Geçersiz takım seçimi.' });
    return;
  }
  if (session.team === desired) return;

  const counts = teamCounts(room);
  if (desired === 'CT' && counts.ct >= MAX_TEAM) {
    send(ws, { type: 'error', code: 'TEAM_FULL', message: 'CT takımı dolu (5/5).' });
    return;
  }
  if (desired === 'TR' && counts.tr >= MAX_TEAM) {
    send(ws, { type: 'error', code: 'TEAM_FULL', message: 'TERÖRİST takımı dolu (5/5).' });
    return;
  }

  session.team = desired;
  broadcastSystemChat(room, `${session.name}, ${desired === 'CT' ? 'CT' : 'TERÖRİST'} takımına geçti.`);
  broadcastRoomState(room);
}

function handleSetReady(ws, session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room || room.status === 'playing') return;

  const nextReady = !!msg.ready;
  if (session.ready === nextReady) return;
  session.ready = nextReady;

  if (!nextReady && room.status === 'starting') {
    cancelCountdown(room, `${session.name} hazır durumunu kaldırdı. Başlatma iptal edildi.`);
    return;
  }

  broadcastRoomState(room);
  if (nextReady) checkAutoStart(room);
}

function handleCancelMatch(ws, session) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room) return;
  if (room.hostId !== session.id) {
    send(ws, { type: 'error', code: 'NOT_HOST', message: 'Bu işlemi yalnızca oda sahibi yapabilir.' });
    return;
  }
  if (room.status === 'starting') {
    for (const pl of room.players.values()) pl.ready = false;
    cancelCountdown(room, 'Oda sahibi maç başlatmayı iptal etti.');
  } else if (room.status === 'playing') {
    returnRoomToLobby(room, 'Oda sahibi maçı iptal etti. Bekleme odasına dönüldü.');
  }
}

function handleKickPlayer(ws, session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room) return;
  if (room.hostId !== session.id) {
    send(ws, { type: 'error', code: 'NOT_HOST', message: 'Oyuncu atma yetkisi yalnızca oda sahibindedir.' });
    return;
  }
  const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
  if (!targetId || targetId === session.id) return;
  const target = room.players.get(targetId);
  if (!target) return;

  send(target.ws, { type: 'kicked', code: room.code, message: 'Oda sahibi tarafından odadan çıkarıldınız.' });
  removePlayerFromRoom(target, 'kicked');
}

function handleChat(ws, session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room) return;
  const now = Date.now();
  if (now - session.lastChatAt < 350) return; // Anti-spam
  const text = sanitizeText(msg.text, 100, '');
  if (!text) return;
  session.lastChatAt = now;
  broadcastRoom(room, {
    type: 'chat',
    system: false,
    id: session.id,
    name: session.name,
    team: session.team,
    text,
    ts: now
  });
}

function handleMove(session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room || room.status !== 'playing' || !session.alive) return;

  // Accept ONLY movement/aim state; ignore any spoofed hp/score/credits/kills!
  const nx = Number(msg.x);
  const ny = Number(msg.y);
  const na = Number(msg.a);
  const np = Number(msg.p);
  const nz = Number(msg.z);

  if (Number.isFinite(nx) && Number.isFinite(ny)) {
    const cx = clamp(nx, 1.05, 14.95);
    const cy = clamp(ny, 1.05, 14.95);
    const dist = Math.hypot(cx - session.x, cy - session.y);
    // Reject impossible teleport hacks while allowing normal lag compensation
    if (dist <= 2.6 && !isWall(cx, cy)) {
      session.x = cx;
      session.y = cy;
    }
  }
  if (Number.isFinite(na)) session.a = na;
  if (Number.isFinite(np)) session.pitch = clamp(np, -0.68, 0.68);
  if (Number.isFinite(nz)) session.z = clamp(nz, 0, 1.5);
  if (typeof msg.w === 'string' && WEAPONS[msg.w]) {
    session.weapon = msg.w;
  }
  room.dirty = true;
}

function handleShoot(session, msg) {
  if (!session.roomCode) return;
  const room = rooms.get(session.roomCode);
  if (!room || room.status !== 'playing' || !session.alive) return;

  const w = WEAPONS[sanitizeWeapon(msg.w)];
  const now = Date.now();
  // Authoritative fire rate check
  if (now - session.lastShotAt < w.cdMs * 0.85) return;
  session.lastShotAt = now;
  session.weapon = w.id;

  const aimAng = Number.isFinite(Number(msg.a)) ? Number(msg.a) : session.a;
  const aimPitch = Number.isFinite(Number(msg.p)) ? clamp(Number(msg.p), -0.68, 0.68) : session.pitch;
  const scoped = !!msg.s;

  // Broadcast visual/audio shot event to other players
  broadcastRoom(room, {
    type: 'shot',
    id: session.id,
    w: w.id
  }, session.id);

  let anyHit = false;
  const spreadMult = scoped ? 0.35 : 1.0;

  for (let p = 0; p < w.pellets; p++) {
    const shotAng = aimAng + (Math.random() - 0.5) * w.spread * spreadMult * (w.pellets > 1 ? 1.8 : 0.35);
    let bestTarget = null;
    let bestDist = w.range;

    for (const target of room.players.values()) {
      if (target.id === session.id || !target.alive || target.team === session.team) continue;
      const dx = target.x - session.x;
      const dy = target.y - session.y;
      const d = Math.hypot(dx, dy);
      if (d > bestDist) continue;
      let rel = Math.atan2(dy, dx) - shotAng;
      rel = Math.atan2(Math.sin(rel), Math.cos(rel));
      const hitCone = (0.075 + 0.38 / (d + 0.8)) * (w.pellets > 1 ? 1.25 : 1.0);
      const pitchMiss = Math.abs(aimPitch) > 0.38 + (0.28 / (d + 0.8));
      if (Math.abs(rel) < hitCone && !pitchMiss && hasLineOfSight(session.x, session.y, target.x, target.y)) {
        bestTarget = target;
        bestDist = d;
      }
    }

    if (bestTarget) {
      anyHit = true;
      const isHeadshot = aimPitch > 0.06 && aimPitch < 0.28;
      let dmg = isHeadshot ? Math.round(w.dmg * 1.5) : w.dmg;

      // Authoritative armor absorption
      if (bestTarget.armor > 0) {
        const absorbed = Math.min(bestTarget.armor, Math.ceil(dmg * 0.6));
        bestTarget.armor -= absorbed;
        dmg = Math.max(2, dmg - absorbed);
      }
      bestTarget.hp = Math.max(0, bestTarget.hp - dmg);
      room.dirty = true;

      send(bestTarget.ws, {
        type: 'hit_taken',
        dmg,
        hp: bestTarget.hp,
        armor: bestTarget.armor,
        fromId: session.id,
        fromName: session.name,
        fromTeam: session.team
      });

      if (bestTarget.hp <= 0) {
        bestTarget.alive = false;
        bestTarget.deaths += 1;
        bestTarget.respawnAt = now + RESPAWN_MS;

        session.kills += 1;
        session.score += 100;

        // Authoritative kill reward (client cannot spoof)
        send(session.ws, {
          type: 'reward',
          credits: 50,
          points: 100,
          reason: 'kill',
          weaponId: w.id
        });

        broadcastRoom(room, {
          type: 'kill',
          killerId: session.id,
          killerName: session.name,
          killerTeam: session.team,
          victimId: bestTarget.id,
          victimName: bestTarget.name,
          victimTeam: bestTarget.team,
          weapon: w.short,
          headshot: isHeadshot
        });
      }
    }
  }

  if (anyHit) {
    send(session.ws, { type: 'hit_confirm' });
  }
}

// Authoritative simulation tick (~15 Hz)
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.status !== 'playing') continue;

    // Timer update
    const dt = (now - room.lastTickAt) / 1000;
    room.lastTickAt = now;
    const prevSec = Math.ceil(room.timeLeft);
    room.timeLeft = Math.max(0, room.timeLeft - dt);
    const curSec = Math.ceil(room.timeLeft);

    if (room.timeLeft <= 0) {
      finishMatchByTime(room);
      continue;
    }

    // Handle respawns
    let ctIdx = 0;
    let trIdx = 0;
    for (const p of room.players.values()) {
      if (!p.alive && p.respawnAt > 0 && now >= p.respawnAt) {
        const sp = p.team === 'CT' ? getSpawn('CT', ctIdx++) : getSpawn('TR', trIdx++);
        p.x = sp.x;
        p.y = sp.y;
        p.a = sp.a;
        p.hp = 100;
        p.armor = 50;
        p.alive = true;
        p.respawnAt = 0;
        room.dirty = true;
        send(p.ws, { type: 'respawn', x: p.x, y: p.y, a: p.a, hp: 100, armor: 50 });
      }
    }

    // Send compact state snapshot only when changed or every second
    if (room.dirty || curSec !== prevSec) {
      room.dirty = false;
      const players = [];
      for (const p of room.players.values()) {
        players.push({
          id: p.id,
          n: p.name,
          t: p.team,
          x: r2(p.x),
          y: r2(p.y),
          a: r2(p.a),
          p: r2(p.pitch),
          h: p.hp,
          ar: p.armor,
          w: p.weapon,
          al: p.alive ? 1 : 0,
          k: p.kills,
          d: p.deaths,
          s: p.score
        });
      }
      broadcastRoom(room, { type: 'state', tl: curSec, pl: players });
    }
  }
}, STATE_TICK_MS);

// HTTP server serving index.html & health endpoint
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      rooms: rooms.size,
      players: clients.size,
      uptime: Math.floor(process.uptime())
    }));
    return;
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    const htmlPath = path.join(__dirname, 'index.html');
    fs.readFile(htmlPath, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html bulunamadı.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bulunamadı');
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  const session = {
    ws,
    id: generateId('p'),
    name: 'Oyuncu',
    avatar: '🎯',
    team: 'CT',
    roomCode: null,
    ready: false,
    x: 3.5,
    y: 3.5,
    a: 0.6,
    pitch: 0,
    z: 0,
    hp: 100,
    armor: 50,
    weapon: 'pistol',
    alive: true,
    respawnAt: 0,
    kills: 0,
    deaths: 0,
    score: 0,
    lastShotAt: 0,
    lastChatAt: 0,
    isAlive: true
  };

  clients.set(ws, session);
  send(ws, { type: 'welcome', id: session.id, maxPlayers: MAX_PLAYERS, maxTeam: MAX_TEAM });

  ws.on('pong', () => {
    session.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'hello':
      case 'update_profile':
        session.name = sanitizeText(msg.name, 18, session.name);
        session.avatar = sanitizeAvatar(msg.avatar);
        if (!session.roomCode) {
          session.team = sanitizeTeam(msg.team);
        } else {
          const room = rooms.get(session.roomCode);
          if (room) broadcastRoomState(room);
        }
        send(ws, { type: 'profile_ok', name: session.name, avatar: session.avatar });
        break;
      case 'ping':
        send(ws, { type: 'pong', t: Date.now() });
        break;
      case 'list_rooms':
        sendRoomList(ws);
        break;
      case 'create_room':
        handleCreateRoom(ws, session, msg);
        break;
      case 'join_room':
        handleJoinRoom(ws, session, msg);
        break;
      case 'leave_room':
        removePlayerFromRoom(session, 'left');
        send(ws, { type: 'left_room' });
        break;
      case 'set_team':
        handleSetTeam(ws, session, msg);
        break;
      case 'set_ready':
        handleSetReady(ws, session, msg);
        break;
      case 'cancel_match':
        handleCancelMatch(ws, session);
        break;
      case 'kick_player':
        handleKickPlayer(ws, session, msg);
        break;
      case 'chat':
        handleChat(ws, session, msg);
        break;
      case 'move':
        handleMove(session, msg);
        break;
      case 'shoot':
        handleShoot(session, msg);
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    removePlayerFromRoom(session, 'disconnect');
    clients.delete(ws);
  });

  ws.on('error', () => {
    removePlayerFromRoom(session, 'disconnect');
    clients.delete(ws);
  });
});

// Clean up dead/ghost connections
const heartbeatInterval = setInterval(() => {
  for (const [ws, session] of clients.entries()) {
    if (!session.isAlive) {
      removePlayerFromRoom(session, 'disconnect');
      clients.delete(ws);
      ws.terminate();
      continue;
    }
    session.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);

wss.on('close', () => clearInterval(heartbeatInterval));

server.listen(PORT, HOST, () => {
  console.log(`CS3 Tactical Arena server running at http://localhost:${PORT}`);
  console.log(`WebSocket endpoint: ws://localhost:${PORT}`);
});
