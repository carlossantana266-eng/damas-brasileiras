require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// === CONFIGURAÇÕES DE AMBIENTE ===
const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const DATABASE_URL = process.env.DATABASE_URL || "";

// PagBank / PagSeguro Pix API
const PAGBANK_ENV = (process.env.PAGBANK_ENV || "sandbox").toLowerCase();
const PAGBANK_TOKEN = process.env.PAGBANK_TOKEN || "";
const PAGBANK_BASE_URL =
  PAGBANK_ENV === "production"
    ? "https://api.pagseguro.com"
    : "https://sandbox.api.pagseguro.com";

// Pi Network App Studio Auth (server-side exchange only)
const PI_APPSTUDIO_LOGIN_URL =
  "https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login";

// === CSP E SEGURANÇA PARA PI NETWORK / PINET ===
app.disable("x-powered-by");
app.use((_req, res, next) => {
  // Não definir X-Frame-Options para permitir embed no PiNet iframe
  res.removeHeader("X-Frame-Options");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://sdk.minepi.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' https://socialchain.app",
          "frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.pi.app"

    ].join("; ")
  );
  next();
});

app.use(express.json());
// Servir arquivos estáticos da raiz (inclui index.html e pi-app-validation.txt sem rota catch-all)
const fs = require("fs");
app.get(["/", "/index.html"], (_req, res) => {
  let html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const patch = `<script>
  (function(){
    window.addEventListener("DOMContentLoaded", function(){
      var oldBtn = document.getElementById("piAuthBtn");
      if (!oldBtn) return;
      var btn = oldBtn.cloneNode(true);
      oldBtn.parentNode.replaceChild(btn, oldBtn);
      btn.addEventListener("click", async function(){
        if (!window.Pi) { alert("window.Pi não carregou!"); return; }
        try {
          btn.textContent = "π ...";
          await window.Pi.init({ version: "2.0" });
          var r = await window.Pi.authenticate(["username", "payments"]:, function(){});
          if (!r || !r.accessToken) { alert("Sem accessToken do Pi."); btn.textContent = "π Entrar"; return; }
          var resp = await fetch("/api/pi/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ accessToken: r.accessToken })
          });
          var d = await resp.json().catch(function(){ return {}; });
          if (!resp.ok || !d.user) { alert("Servidor recusou (" + resp.status + "): " + (d.error || "")); btn.textContent = "π Entrar"; return; }
          btn.textContent = "π @" + d.user.username;
                    if (!document.getElementById("piBuyBtn")) {
            var buyBtn = document.createElement("button");
            buyBtn.id = "piBuyBtn";
            buyBtn.type = "button";
            buyBtn.className = "icon-btn";
            buyBtn.textContent = "π +Moedas";
            buyBtn.style.cssText = "border-color:rgba(168,85,247,0.6);background:rgba(126,34,206,0.28);color:#f3e8ff;font-weight:800;";
            buyBtn.onclick = function() {
              var choice = prompt("Escolha o pacote com Pi:\n1 - +200 moedas (1 Pi)\n2 - +600 moedas (2.5 Pi)\n3 - +1500 moedas (5 Pi)", "1");
              var packs = {
                "1": { id: "pi_s", amount: 1, coins: 200, memo: "Damas Brasileiras +200 moedas" },
                "2": { id: "pi_m", amount: 2.5, coins: 600, memo: "Damas Brasileiras +600 moedas" },
                "3": { id: "pi_l", amount: 5, coins: 1500, memo: "Damas Brasileiras +1500 moedas" }
              };
              var p = packs[choice];
              if (!p) return;
              window.Pi.createPayment(
                { amount: p.amount, memo: p.memo, metadata: { packId: p.id, coins: p.coins } },
                {
                  onReadyForServerApproval: function(paymentId) {
                    fetch("/api/pi/payments/approve", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ paymentId: paymentId })
                    });
                  },
                  onReadyForServerCompletion: function(paymentId, txid) {
                    fetch("/api/pi/payments/complete", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      credentials: "include",
                      body: JSON.stringify({ paymentId: paymentId, txid: txid, packId: p.id })
                    }).then(function(rr){ return rr.json(); }).then(function(dd){
                      if (dd && dd.ok) {
                        var cv = document.getElementById("coinVal");
                        if (cv) cv.textContent = String((Number(cv.textContent) || 0) + p.coins);
                        alert("Pagamento aprovado! +" + p.coins + " moedas adicionadas!");
                      }
                    });
                  },
                  onCancel: function() {},
                  onError: function(err) { alert("Erro Pi: " + (err && err.message ? err.message : err)); }
                }
              );
            };
            btn.parentNode.insertBefore(buyBtn, btn.nextSibling);
          }

        } catch (err) {
          alert("Erro Pi: " + (err && err.message ? err.message : String(err)));
          btn.textContent = "π Entrar";
        }
      });
    });
  })();
  </script>`;
  html = html.replace("</body>", patch + "\n</body>");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

app.use(express.static(path.join(__dirname)));

// === BANCO DE DADOS POSTGRESQL (com fallback automático em memória) ===
let dbPool = null;
let databaseConnected = false;
const memoryOrders = new Map();

async function initDatabase() {
  if (!DATABASE_URL) {
    console.log("Aviso: DATABASE_URL não definida - usando armazenamento temporário em memória.");
    return;
  }
  try {
    dbPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("localhost") || DATABASE_URL.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false }
    });
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS pix_orders (
        order_id TEXT PRIMARY KEY,
        pagbank_order_id TEXT,
        pack_id TEXT NOT NULL,
        coins INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'WAITING',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
            CREATE TABLE IF NOT EXISTS player_profiles (
        pi_uid TEXT PRIMARY KEY,
        pi_username TEXT NOT NULL,
        coins INTEGER NOT NULL DEFAULT 100,
        rank_pts INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

    `);
    databaseConnected = true;
    console.log("Banco PostgreSQL conectado e tabela pix_orders pronta.");
  } catch (err) {
    console.error("Erro ao conectar ao PostgreSQL (usando fallback em memória):", err.message);
    databaseConnected = false;
  }
}

async function dbSaveOrder(order) {
  memoryOrders.set(order.orderId, order);
  if (!databaseConnected || !dbPool) return;
  try {
    await dbPool.query(
      `INSERT INTO pix_orders (order_id, pagbank_order_id, pack_id, coins, amount_cents, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (order_id) DO UPDATE SET
         pagbank_order_id = EXCLUDED.pagbank_order_id,
         status = EXCLUDED.status,
         updated_at = NOW()`,
      [order.orderId, order.pagbankOrderId || null, order.packId, order.coins, order.amountCents, order.status]
    );
  } catch (err) {
    console.error("Erro dbSaveOrder:", err.message);
  }
}

async function dbGetOrder(orderId) {
  if (databaseConnected && dbPool) {
    try {
      const r = await dbPool.query(
        `SELECT order_id, pagbank_order_id, pack_id, coins, amount_cents, status
         FROM pix_orders WHERE order_id = $1`,
        [orderId]
      );
      if (r.rows.length > 0) {
        const row = r.rows[0];
        return {
          orderId: row.order_id,
          pagbankOrderId: row.pagbank_order_id,
          packId: row.pack_id,
          coins: row.coins,
          amountCents: row.amount_cents,
          status: row.status
        };
      }
    } catch (err) {
      console.error("Erro dbGetOrder:", err.message);
    }
  }
  return memoryOrders.get(orderId) || null;
}

async function dbUpdateOrderStatus(orderId, status) {
  const existing = memoryOrders.get(orderId);
  if (existing) {
    existing.status = status;
    memoryOrders.set(orderId, existing);
  }
  if (!databaseConnected || !dbPool) return;
  try {
    await dbPool.query(
      `UPDATE pix_orders SET status = $2, updated_at = NOW() WHERE order_id = $1`,
      [orderId, status]
    );
  } catch (err) {
    console.error("Erro dbUpdateOrderStatus:", err.message);
  }
}

// === AUTENTICAÇÃO PI NETWORK (SERVER-SIDE EXCHANGE) ===
const piSessions = new Map(); // sessionToken -> { uid, username, appStudioSessionToken, createdAt }

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function getAuthenticatedPiUser(req) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && piSessions.has(token)) {
      return { token, ...piSessions.get(token) };
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.pi_session && piSessions.has(cookies.pi_session)) {
    return { token: cookies.pi_session, ...piSessions.get(cookies.pi_session) };
  }
  return null;
}

// STEP 2 & 3: Troca o accessToken com o App Studio no servidor.
// Ignora qualquer uid ou username enviado pelo navegador.
app.post("/api/pi/auth", async (req, res) => {
  try {
        console.log("Recebido /api/pi/auth");

    const accessToken = typeof req.body?.accessToken === "string" ? req.body.accessToken.trim() : "";
    if (!accessToken) {
      return res.status(400).json({ error: "accessToken é obrigatório." });
    }

    const appStudioRes = await fetch(PI_APPSTUDIO_LOGIN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken })
    });

    const data = await appStudioRes.json().catch(() => ({}));
    if (!appStudioRes.ok || !data?.user?.uid || !data?.user?.username) {
      console.error("Erro Pi App Studio auth:", appStudioRes.status, data);
      return res.status(401).json({ error: "Falha ao validar token do Pi Network." });
    }

    // Somente a identidade retornada pelo App Studio é confiável
    const verifiedUser = {
      uid: String(data.user.uid),
      username: String(data.user.username)
    };
    const localSessionToken = crypto.randomBytes(32).toString("hex");
    piSessions.set(localSessionToken, {
      uid: verifiedUser.uid,
      username: verifiedUser.username,
      appStudioSessionToken: data.sessionToken || null,
      createdAt: Date.now()
    });

    res.setHeader(
      "Set-Cookie",
      `pi_session=${encodeURIComponent(localSessionToken)}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=604800`
    );

    return res.json({
      sessionToken: localSessionToken,
      user: verifiedUser
    });
  } catch (err) {
    console.error("Erro interno /api/pi/auth:", err);
    return res.status(500).json({ error: "Erro interno ao autenticar com Pi Network." });
  }
});

app.get("/api/pi/me", (req, res) => {
  const session = getAuthenticatedPiUser(req);
  if (!session) {
    return res.status(401).json({ authenticated: false });
  }
  return res.json({
    authenticated: true,
    user: { uid: session.uid, username: session.username }
  });
});

app.post("/api/pi/logout", (req, res) => {
  const session = getAuthenticatedPiUser(req);
  if (session) {
    piSessions.delete(session.token);
  }
  res.setHeader(
    "Set-Cookie",
    "pi_session=; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=0"
  );
  return res.json({ ok: true });
});
// === PERFIL DO JOGADOR (MOEDAS E RANK POR CONTA PI) ===
app.get("/api/player/profile", async (req, res) => {
  const session = getAuthenticatedPiUser(req);
  if (!session) return res.status(401).json({ error: "Faça login com Pi primeiro." });
  if (!databaseConnected || !dbPool) {
    return res.json({ uid: session.uid, username: session.username, coins: 100, rankPts: 0, persisted: false });
  }
  try {
    await dbPool.query(
      `INSERT INTO player_profiles (pi_uid, pi_username)
       VALUES ($1, $2)
       ON CONFLICT (pi_uid) DO UPDATE SET pi_username = EXCLUDED.pi_username`,
      [session.uid, session.username]
    );
    const r = await dbPool.query(
      `SELECT coins, rank_pts FROM player_profiles WHERE pi_uid = $1`,
      [session.uid]
    );
    const row = r.rows[0] || { coins: 100, rank_pts: 0 };
    return res.json({
      uid: session.uid,
      username: session.username,
      coins: Number(row.coins) || 0,
      rankPts: Number(row.rank_pts) || 0,
      persisted: true
    });
  } catch (err) {
    console.error("Erro GET /api/player/profile:", err.message);
    return res.status(500).json({ error: "Erro ao carregar perfil." });
  }
});

app.post("/api/player/profile", async (req, res) => {
  // === PAGAMENTOS EM PI NETWORK (APPROVE & COMPLETE) ===
const PI_API_KEY = process.env.PI_API_KEY || "";
const PI_PACKS = {
  pi_s: { coins: 200, amount: 1, title: "Punhado (+200 moedas)" },
  pi_m: { coins: 600, amount: 2.5, title: "Bolsa (+600 moedas)" },
  pi_l: { coins: 1500, amount: 5, title: "Baú do Mestre (+1500 moedas)" }
};

app.post("/api/pi/payments/approve", async (req, res) => {
  try {
    const paymentId = String(req.body?.paymentId || "").trim();
    if (!paymentId) return res.status(400).json({ error: "paymentId obrigatório." });
    if (!PI_API_KEY) return res.status(500).json({ error: "PI_API_KEY não configurada." });

    const r = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/approve`, {
      method: "POST",
      headers: { Authorization: `Key ${PI_API_KEY}` }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("Erro approve Pi:", r.status, data);
      return res.status(502).json({ error: "Falha ao aprovar pagamento Pi." });
    }
    return res.json({ ok: true, paymentId });
  } catch (err) {
    console.error("Erro /api/pi/payments/approve:", err);
    return res.status(500).json({ error: "Erro interno ao aprovar pagamento." });
  }
});

app.post("/api/pi/payments/complete", async (req, res) => {
  try {
    const session = getAuthenticatedPiUser(req);
    const paymentId = String(req.body?.paymentId || "").trim();
    const txid = String(req.body?.txid || "").trim();
    const pack = PI_PACKS[req.body?.packId];
    if (!paymentId || !txid) return res.status(400).json({ error: "paymentId e txid obrigatórios." });
    if (!PI_API_KEY) return res.status(500).json({ error: "PI_API_KEY não configurada." });

    const r = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`, {
      method: "POST",
      headers: {
        Authorization: `Key ${PI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ txid })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("Erro complete Pi:", r.status, data);
      return res.status(502).json({ error: "Falha ao concluir pagamento Pi." });
    }

    const coins = pack ? pack.coins : 0;
    if (coins > 0 && session && databaseConnected && dbPool) {
      await dbPool.query(
        `INSERT INTO player_profiles (pi_uid, pi_username, coins, rank_pts, updated_at)
         VALUES ($1, $2, 100 + $3, 0, NOW())
         ON CONFLICT (pi_uid) DO UPDATE SET
           coins = player_profiles.coins + $3,
           pi_username = EXCLUDED.pi_username,
           updated_at = NOW()`,
        [session.uid, session.username, coins]
      );
    }
    return res.json({ ok: true, coins });
  } catch (err) {
    console.error("Erro /api/pi/payments/complete:", err);
    return res.status(500).json({ error: "Erro interno ao concluir pagamento." });
  }
});

  const session = getAuthenticatedPiUser(req);
  if (!session) return res.status(401).json({ error: "Faça login com Pi primeiro." });
  const coins = Math.max(0, Math.min(10000000, Math.floor(Number(req.body?.coins) || 0)));
  const rankPts = Math.max(0, Math.min(1000000, Math.floor(Number(req.body?.rankPts) || 0)));
  if (!databaseConnected || !dbPool) {
    return res.json({ ok: true, coins, rankPts, persisted: false });
  }
  try {
    await dbPool.query(
      `INSERT INTO player_profiles (pi_uid, pi_username, coins, rank_pts, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (pi_uid) DO UPDATE SET
         pi_username = EXCLUDED.pi_username,
         coins = EXCLUDED.coins,
         rank_pts = EXCLUDED.rank_pts,
         updated_at = NOW()`,
      [session.uid, session.username, coins, rankPts]
    );
    return res.json({ ok: true, coins, rankPts, persisted: true });
  } catch (err) {
    console.error("Erro POST /api/player/profile:", err.message);
    return res.status(500).json({ error: "Erro ao salvar perfil." });
  }
});


// === 1. ESTADO ONLINE, CHAT GLOBAL E AMIGOS ===
const rooms = new Map();
const usersBySocket = new Map();
const socketByTag = new Map();
const chatHistory = [];
let waitingSocketId = null;

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function broadcastStats() {
  io.emit("online_stats", {
    onlineCount: io.engine.clientsCount,
    activeRooms: rooms.size
  });
}

function broadcastOnlineTags() {
  io.emit("online_tags_update", Array.from(socketByTag.keys()));
}

function cleanupSocketRoom(socketId) {
  if (waitingSocketId === socketId) waitingSocketId = null;
  for (const [code, room] of rooms.entries()) {
    if (room.players.w === socketId || room.players.b === socketId) {
      const otherId = room.players.w === socketId ? room.players.b : room.players.w;
      if (otherId) io.to(otherId).emit("opponent_left", { code });
      rooms.delete(code);
    }
  }
  broadcastStats();
}

app.get("/api/online/stats", (_req, res) => {
  res.json({
    onlineCount: io.engine.clientsCount,
    activeRooms: rooms.size,
    databaseConnected
  });
});

io.on("connection", (socket) => {
  broadcastStats();
  socket.emit("global_chat_history", chatHistory);
  socket.emit("online_tags_update", Array.from(socketByTag.keys()));

  socket.on("register_profile", ({ tag, name }) => {
    const cleanTag = String(tag || "").trim().toUpperCase().slice(0, 22);
    const cleanName = String(name || "Jogador").trim().slice(0, 16) || "Jogador";
    if (!cleanTag) return;

    const prev = usersBySocket.get(socket.id);
    if (prev && socketByTag.get(prev.tag) === socket.id) {
      socketByTag.delete(prev.tag);
    }
    usersBySocket.set(socket.id, { tag: cleanTag, name: cleanName });
    socketByTag.set(cleanTag, socket.id);
    broadcastOnlineTags();
  });

  socket.on("global_chat_send", ({ text }) => {
    const user = usersBySocket.get(socket.id) || {
      tag: `JOGADOR#${socket.id.slice(0, 4).toUpperCase()}`,
      name: "Jogador"
    };
    const cleanText = String(text || "").trim().slice(0, 200);
    if (!cleanText) return;

    const msg = {
      id: crypto.randomUUID(),
      tag: user.tag,
      name: user.name,
      text: cleanText,
      time: new Date().toLocaleTimeString("pt-BR", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "America/Sao_Paulo"
      })
    };
    chatHistory.push(msg);
    if (chatHistory.length > 40) chatHistory.shift();
    io.emit("global_chat_msg", msg);
  });

  socket.on("challenge_friend", ({ targetTag }) => {
    const cleanTarget = String(targetTag || "").trim().toUpperCase();
    const targetSocketId = socketByTag.get(cleanTarget);
    const fromUser = usersBySocket.get(socket.id);
    if (!targetSocketId || targetSocketId === socket.id) {
      socket.emit("room_error", { message: "Esse amigo não está online agora." });
      return;
    }

    cleanupSocketRoom(socket.id);
    const code = generateRoomCode();
    rooms.set(code, { code, players: { w: socket.id, b: null } });
    socket.join(code);
    socket.emit("room_created", { code, color: "w" });

    io.to(targetSocketId).emit("friend_challenge", {
      code,
      fromTag: fromUser?.tag || "AMIGO",
      fromName: fromUser?.name || "Um amigo"
    });
    broadcastStats();
  });

  socket.on("create_room", () => {
    cleanupSocketRoom(socket.id);
    const code = generateRoomCode();
    rooms.set(code, { code, players: { w: socket.id, b: null } });
    socket.join(code);
    socket.emit("room_created", { code, color: "w" });
    broadcastStats();
  });

  socket.on("join_room", ({ code }) => {
    const clean = String(code || "").trim().toUpperCase();
    const room = rooms.get(clean);
    if (!room) {
      socket.emit("room_error", { message: "Sala não encontrada. Confira o código." });
      return;
    }
    if (room.players.b) {
      socket.emit("room_error", { message: "Essa sala já está cheia." });
      return;
    }
    if (room.players.w === socket.id) return;

    cleanupSocketRoom(socket.id);
    room.players.b = socket.id;
    socket.join(clean);

    io.to(room.players.w).emit("match_start", { code: clean, color: "w" });
    io.to(room.players.b).emit("match_start", { code: clean, color: "b" });
    broadcastStats();
  });

  socket.on("quick_match", () => {
    cleanupSocketRoom(socket.id);
    if (waitingSocketId && waitingSocketId !== socket.id && io.sockets.sockets.has(waitingSocketId)) {
      const wId = waitingSocketId;
      waitingSocketId = null;
      const code = generateRoomCode();
      rooms.set(code, { code, players: { w: wId, b: socket.id } });
      const wSocket = io.sockets.sockets.get(wId);
      if (wSocket) wSocket.join(code);
      socket.join(code);
      io.to(wId).emit("match_start", { code, color: "w" });
      io.to(socket.id).emit("match_start", { code, color: "b" });
      broadcastStats();
    } else {
      waitingSocketId = socket.id;
      socket.emit("queue_waiting");
    }
  });

  socket.on("cancel_queue", () => {
    if (waitingSocketId === socket.id) waitingSocketId = null;
  });

  socket.on("make_move", ({ code, move }) => {
    const room = rooms.get(code);
    if (!room) return;
    socket.to(code).emit("opponent_move", { move });
  });

  socket.on("resign_match", ({ code }) => {
    const room = rooms.get(code);
    if (!room) return;
    socket.to(code).emit("opponent_resigned");
  });

  socket.on("offer_draw", ({ code }) => {
    const room = rooms.get(code);
    if (!room) return;
    socket.to(code).emit("draw_offered");
  });

  socket.on("accept_draw", ({ code }) => {
    const room = rooms.get(code);
    if (!room) return;
    io.to(code).emit("draw_accepted");
  });

  socket.on("request_rematch", ({ code }) => {
    const room = rooms.get(code);
    if (!room) return;
    socket.to(code).emit("rematch_offered");
  });

  socket.on("accept_rematch", ({ code }) => {
    const room = rooms.get(code);
    if (!room) return;
    io.to(code).emit("rematch_start", { code });
  });

  socket.on("leave_room", () => cleanupSocketRoom(socket.id));

  socket.on("disconnect", () => {
    const user = usersBySocket.get(socket.id);
    if (user && socketByTag.get(user.tag) === socket.id) {
      socketByTag.delete(user.tag);
    }
    usersBySocket.delete(socket.id);
    cleanupSocketRoom(socket.id);
    broadcastOnlineTags();
  });
});

// === 2. PAGAMENTOS PIX (PAGBANK / PAGSEGURO API) ===
const PACKS = {
  pack_s: { coins: 200, amountCents: 490, title: "Punhado de Moedas (+200)" },
  pack_m: { coins: 600, amountCents: 990, title: "Bolsa de Moedas (+600)" },
  pack_l: { coins: 1500, amountCents: 1990, title: "Baú do Mestre (+1500)" }
};

function getExpirationISO(minutes = 30) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

app.post("/api/pix/create", async (req, res) => {
  try {
    const { packId, customerName, customerEmail, customerTaxId } = req.body || {};
    const pack = PACKS[packId];
    if (!pack) return res.status(400).json({ error: "Pacote inválido." });
    if (!PAGBANK_TOKEN) {
      return res.status(500).json({ error: "Configure PAGBANK_TOKEN no servidor." });
    }

    const name = String(customerName || "").trim();
    const email = String(customerEmail || "").trim();
    const taxId = String(customerTaxId || "").replace(/\D/g, "");
    if (!name || !email || (taxId.length !== 11 && taxId.length !== 14)) {
      return res.status(400).json({ error: "Informe nome, e-mail e CPF (11 dígitos) ou CNPJ (14 dígitos)." });
    }

    const orderId = crypto.randomUUID();
    const payload = {
      reference_id: orderId,
      customer: { name, email, tax_id: taxId },
      items: [
        {
          reference_id: packId,
          name: `Damas Brasileiras - ${pack.title}`,
          quantity: 1,
          unit_amount: pack.amountCents
        }
      ],
      qr_codes: [
        {
          amount: { value: pack.amountCents },
          expiration_date: getExpirationISO(30)
        }
      ],
      notification_urls: PUBLIC_BASE_URL ? [`${PUBLIC_BASE_URL}/api/pix/webhook`] : undefined
    };

    const pbRes = await fetch(`${PAGBANK_BASE_URL}/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAGBANK_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    const data = await pbRes.json().catch(() => ({}));
    if (!pbRes.ok) {
      console.error("Erro PagBank:", data);
      return res.status(502).json({
        error: "Falha ao gerar cobrança Pix no PagBank.",
        detail: data?.error_messages?.[0]?.description || data?.message || ""
      });
    }

    const qr = data.qr_codes?.[0] || {};
    const pngLink = (qr.links || []).find((l) => l.rel === "QRCODE.PNG")?.href || "";
    const base64Link = (qr.links || []).find((l) => l.rel === "QRCODE.BASE64")?.href || "";

    await dbSaveOrder({
      orderId,
      pagbankOrderId: data.id || null,
      packId,
      coins: pack.coins,
      amountCents: pack.amountCents,
      status: "WAITING"
    });

    return res.json({
      orderId,
      pagbankOrderId: data.id || null,
      status: "WAITING",
      coins: pack.coins,
      amount: pack.amountCents / 100,
      qrCode: qr.text || "",
      qrCodeUrl: pngLink,
      qrCodeBase64Url: base64Link
    });
  } catch (err) {
    console.error("Erro interno /api/pix/create:", err);
    return res.status(500).json({ error: "Erro interno ao criar Pix." });
  }
});

app.get("/api/pix/status/:orderId", async (req, res) => {
  try {
    const order = await dbGetOrder(req.params.orderId);
    if (!order) return res.status(404).json({ error: "Pedido não encontrado." });

    let status = order.status;
    if (status !== "PAID" && order.pagbankOrderId && PAGBANK_TOKEN) {
      const checkRes = await fetch(`${PAGBANK_BASE_URL}/orders/${order.pagbankOrderId}`, {
        headers: { Authorization: `Bearer ${PAGBANK_TOKEN}` }
      });
      if (checkRes.ok) {
        const pbData = await checkRes.json();
        const chargeStatus = pbData.charges?.[0]?.status;
        if (chargeStatus && chargeStatus !== status) {
          status = chargeStatus;
          await dbUpdateOrderStatus(order.orderId, status);
        }
      }
    }

    return res.json({
      orderId: order.orderId,
      status,
      approved: status === "PAID",
      coins: order.coins
    });
  } catch (err) {
    console.error("Erro /api/pix/status:", err);
    return res.status(500).json({ error: "Erro ao consultar status do pedido." });
  }
});

app.post("/api/pix/webhook", async (req, res) => {
  try {
    const body = req.body || {};
    const orderId = body.reference_id;
    const chargeStatus = body.charges?.[0]?.status;
    if (orderId && chargeStatus) {
      await dbUpdateOrderStatus(orderId, chargeStatus);
    }
    return res.sendStatus(200);
  } catch (err) {
    console.error("Erro webhook PagBank:", err);
    return res.sendStatus(500);
  }
});

initDatabase().finally(() => {
  server.listen(PORT, () => {
    console.log(`Damas Brasileiras Online + PagBank Pix (${PAGBANK_ENV}) + Pi Auth na porta ${PORT}`);
  });
});
