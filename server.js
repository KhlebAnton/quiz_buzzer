const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
app.use(express.static("public"));

const rooms = new Map();
const makeCode = () => crypto.randomBytes(3).toString("hex").toUpperCase();

function publicState(room) {
  return {
    code: room.code,
    status: room.status,
    teams: room.teams.map(t => ({
      id: t.id, name: t.name, color: t.color, score: t.score,
      connected: t.connected, scoreHistory: t.scoreHistory
    })),
    winner: room.winner,
    round: room.round,
    attemptedTeamIds: room.attemptedTeamIds,
    history: room.history.slice(-100)
  };
}
function emitState(room) { io.to(room.code).emit("state", publicState(room)); }
function getRoom(socket) { return socket.data.roomCode ? rooms.get(socket.data.roomCode) : null; }
function isHost(socket, room) { return room && socket.data.role === "host" && room.hostId === socket.id; }

io.on("connection", socket => {
  socket.on("host:create", (_, cb) => {
    let code;
    do { code = makeCode(); } while (rooms.has(code));
    const room = {
      code, status: "waiting", teams: [], winner: null, round: 1,
      attemptedTeamIds: [], history: [], hostId: socket.id
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = "host";
    cb?.({ ok: true, code, state: publicState(room) });
  });

  socket.on("host:reconnect", (code, cb) => {
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return cb?.({ ok: false, error: "Игра не найдена. Создайте новую." });
    room.hostId = socket.id;
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.role = "host";
    cb?.({ ok: true, state: publicState(room) });
  });

  socket.on("team:join", ({ code, name, color }, cb) => {
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return cb?.({ ok: false, error: "Игра с таким кодом не найдена." });
    const cleanName = String(name || "").trim().slice(0, 24);
    if (!cleanName) return cb?.({ ok: false, error: "Введите название команды." });
    const id = crypto.randomUUID();
    room.teams.push({
      id, name: cleanName,
      color: /^#[0-9a-f]{6}$/i.test(color) ? color : "#3978e8",
      score: 0, connected: true, scoreHistory: []
    });
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.role = "team";
    socket.data.teamId = id;
    cb?.({ ok: true, teamId: id, state: publicState(room) });
    emitState(room);
  });

  socket.on("team:reconnect", ({ code, teamId }, cb) => {
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return cb?.({ ok: false, error: "Игра не найдена. Попросите ведущего создать новую." });
    const team = room.teams.find(t => t.id === teamId);
    if (!team) return cb?.({ ok: false, error: "Команда не найдена. Подключитесь заново." });
    team.connected = true;
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.role = "team";
    socket.data.teamId = team.id;
    cb?.({ ok: true, state: publicState(room) });
    emitState(room);
  });

  socket.on("team:leave", (_, cb) => {
    const room = getRoom(socket);
    if (room && socket.data.role === "team") {
      const team = room.teams.find(t => t.id === socket.data.teamId);
      if (team) team.connected = false;
      socket.leave(room.code);
      emitState(room);
    }
    socket.data.roomCode = null;
    socket.data.role = null;
    socket.data.teamId = null;
    cb?.({ ok: true });
  });

  socket.on("team:buzz", cb => {
    const room = getRoom(socket);
    if (!room || socket.data.role !== "team") return cb?.({ ok: false, error: "Сначала подключитесь к игре." });
    if (room.status !== "live" || room.winner) return cb?.({ ok: false, error: "Сейчас нельзя нажать кнопку." });
    const team = room.teams.find(t => t.id === socket.data.teamId);
    if (!team) return cb?.({ ok: false, error: "Команда не найдена." });
    if (room.attemptedTeamIds.includes(team.id)) return cb?.({ ok: false, error: "Ваша команда уже отвечала на этот вопрос." });
    room.attemptedTeamIds.push(team.id);
    room.winner = { teamId: team.id, name: team.name, at: Date.now() };
    room.history.push({
      id: crypto.randomUUID(), round: room.round, teamId: team.id,
      name: team.name, type: "buzz", label: "Получила право ответа", at: Date.now()
    });
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:start", (_, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    if (!room.teams.length) return cb?.({ ok: false, error: "Сначала подключите хотя бы одну команду." });
    if (room.status !== "waiting") return cb?.({ ok: false, error: "Сначала перейдите к следующему раунду." });
    room.winner = null;
    room.attemptedTeamIds = [];
    room.status = "live";
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:wrong", ({ points }, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    if (room.status !== "live" || !room.winner) return cb?.({ ok: false, error: "Сейчас нет команды, ожидающей оценки." });
    const amount = Math.max(0, Math.min(100000, Math.trunc(Number(points) || 0)));
    if (!amount) return cb?.({ ok: false, error: "Укажите количество штрафных баллов больше нуля." });
    const team = room.teams.find(t => t.id === room.winner.teamId);
    if (!team) return cb?.({ ok: false, error: "Команда не найдена." });
    team.score -= amount;
    const event = {
      id: crypto.randomUUID(), round: room.round, teamId: team.id,
      name: team.name, type: "wrong", label: "Штраф за неверный ответ",
      points: -amount, scoreAfter: team.score, at: Date.now()
    };
    team.scoreHistory.push(event);
    room.history.push(event);
    room.winner = null;
    if (room.attemptedTeamIds.length >= room.teams.length) room.status = "locked";
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:correct", ({ points }, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    if (room.status !== "live" || !room.winner) return cb?.({ ok: false, error: "Сейчас нет команды, ожидающей оценки." });
    const amount = Math.max(0, Math.min(100000, Math.trunc(Number(points) || 0)));
    if (!amount) return cb?.({ ok: false, error: "Укажите количество баллов больше нуля." });
    const team = room.teams.find(t => t.id === room.winner.teamId);
    if (!team) return cb?.({ ok: false, error: "Команда не найдена." });
    team.score += amount;
    const event = {
      id: crypto.randomUUID(), round: room.round, teamId: team.id,
      name: team.name, type: "correct", label: "Правильный ответ",
      points: amount, scoreAfter: team.score, at: Date.now()
    };
    team.scoreHistory.push(event);
    room.history.push(event);
    room.winner = null;
    room.status = "locked";
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:next", (_, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    room.round += 1;
    room.winner = null;
    room.attemptedTeamIds = [];
    room.status = "waiting";
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:adjust-score", ({ teamId, delta }, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    const team = room.teams.find(t => t.id === teamId);
    const amount = Math.trunc(Number(delta));
    if (!team || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 100000)
      return cb?.({ ok: false, error: "Некорректное изменение счёта." });
    team.score += amount;
    const event = {
      id: crypto.randomUUID(), round: room.round, teamId: team.id,
      name: team.name, type: "adjust", label: "Ручная корректировка",
      points: amount, scoreAfter: team.score, at: Date.now()
    };
    team.scoreHistory.push(event);
    room.history.push(event);
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("host:reset-scores", (_, cb) => {
    const room = getRoom(socket);
    if (!isHost(socket, room)) return cb?.({ ok: false, error: "Нет доступа." });
    room.teams.forEach(team => {
      const delta = -team.score;
      if (delta) {
        const event = {
          id: crypto.randomUUID(), round: room.round, teamId: team.id,
          name: team.name, type: "reset", label: "Сброс счёта",
          points: delta, scoreAfter: 0, at: Date.now()
        };
        team.scoreHistory.push(event);
        room.history.push(event);
      }
      team.score = 0;
    });
    emitState(room);
    cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket);
    if (room && socket.data.role === "team") {
      const team = room.teams.find(t => t.id === socket.data.teamId);
      if (team) team.connected = false;
      emitState(room);
    }
  });
});

server.listen(PORT, () => console.log(`Quiz buzzer listening on ${PORT}`));
