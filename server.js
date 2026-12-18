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

app.use(express.json());
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");

// === CONFIGURAÇÃO PAGBANK / PAGSEGURO ===
const PAGBANK_TOKEN = process.env.PAGBANK_TOKEN || "";
const PAGBANK_ENV = (process.env.PAGBANK_ENV || "sandbox").toLowerCase();
const PAGBANK_BASE_URL =
  PAGBANK_ENV === "production"
    ? "https://api.pagseguro.com"
    : "https://sandbox.api.pagseguro.com";

// === BANCO DE DADOS (PostgreSQL com fallback em memória) ===
const DATABASE_URL = process.env.DATABASE_URL || "";
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;
const memoryOrders = new Map();

async function initDatabase() {
  if (!pool) {
    console.log("Aviso: DATABASE_URL não definida — usando armazenamento temporário em memória.");
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pix_orders (
      order_id TEXT PRIMARY KEY,
      pagbank_order_id TEXT,
      pack_id TEXT NOT NULL,
      coins INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'WAITING',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("Banco PostgreSQL conectado e tabela pix_orders pronta.");
}

async function dbSaveOrder(order) {
  if (!pool) {
    memoryOrders.set(order.orderId, order);
    return;
  }
  await pool.query(
    `INSERT INTO pix_orders (order_id, pagbank_order_id, pack_id, coins, status)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (order_id) DO UPDATE
     SET status = EXCLUDED.status, updated_at = NOW();`,
    [order.orderId, order.pagbankOrderId || "", order.packId, order.coins, order.status]
  );
}

async function dbGetOrder(orderId) {
  if (!pool) {
    return memoryOrders.get(orderId) || null;
  }
  const { rows } = await pool.query(
    `SELECT order_id, pagbank_order_id, pack_id, coins, status FROM pix_orders WHERE order_id = $1`,
    [orderId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    orderId: r.order_id,
    pagbankOrderId: r.pagbank_order_id,
    packId: r.pack_id,
    coins: r.coins,
    status: r.status
  };
}

async function dbUpdateOrderStatus(orderId, status) {
  if (!pool) {
    const o = memoryOrders.get(orderId);
    if (o) {
      o.status = status;
      memoryOrders.set(orderId, o);
    }
    return;
  }
  await pool.query(
    `UPDATE pix_orders SET status = $2, updated_at = NOW() WHERE order_id = $1`,
    [orderId, status]
  );
}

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
    databaseConnected: Boolean(pool)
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

// === 2. PAGAMENTOS PIX (PAGBANK / PAGSEGURO) ===
const PACKS = {
  pack_s: { coins: 200, amountCents: 490, title: "Punhado de Moedas (+200)" },
  pack_m: { coins: 600, amountCents: 990, title: "Bolsa de Moedas (+600)" },
  pack_l: { coins: 1500, amountCents: 1990, title: "Baú do Mestre (+1500)" }
};

app.post("/api/pix/create", async (req, res) => {
  try {
    const { packId, payerName, payerEmail, payerCpf } = req.body || {};
    const pack = PACKS[packId];
    if (!pack) return res.status(400).json({ error: "Pacote inválido." });
    if (!PAGBANK_TOKEN) return res.status(500).json({ error: "Configure PAGBANK_TOKEN no Render." });

    const cleanCpf = String(payerCpf || "").replace(/\D/g, "");
    if (cleanCpf.length !== 11 && cleanCpf.length !== 14) {
      return res.status(400).json({ error: "Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido." });
    }

    const orderId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    const payload = {
      reference_id: orderId,
      customer: {
        name: String(payerName || "Jogador Damas").trim().slice(0, 60),
        email: String(payerEmail || "jogador@exemplo.com").trim(),
        tax_id: cleanCpf
      },
      items: [{ reference_id: packId, name: pack.title, quantity: 1, unit_amount: pack.amountCents }],
      charges: [
        {
          reference_id: orderId,
          description: `Damas Brasileiras - ${pack.title}`,
          amount: { value: pack.amountCents, currency: "BRL" },
          payment_method: { type: "PIX", pix: { expiration_date: expiresAt } }
        }
      ],
      notification_urls: PUBLIC_BASE_URL ? [`${PUBLIC_BASE_URL}/api/pix/webhook`] : undefined
    };

    const pbRes = await fetch(`${PAGBANK_BASE_URL}/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAGBANK_TOKEN}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const data = await pbRes.json();
    if (!pbRes.ok) {
      console.error("Erro PagBank:", data);
      return res.status(502).json({
        error: "Falha ao gerar cobrança Pix no PagBank.",
        detail: data.error_messages || data
      });
    }

    const charge = data.charges?.[0] || {};
    const links = Array.isArray(charge.links) ? charge.links : [];
    const qrPngLink = links.find((l) => l.rel === "QRCODE.PNG")?.href || "";
    const qrBase64Link = links.find((l) => l.rel === "QRCODE.BASE64")?.href || "";
    const qrCodeText = charge.qr_code?.text || "";

    await dbSaveOrder({
      orderId,
      pagbankOrderId: data.id || "",
      packId,
      coins: pack.coins,
      status: charge.status || "WAITING"
    });

    return res.json({
      orderId,
      pagbankOrderId: data.id || "",
      status: charge.status || "WAITING",
      coins: pack.coins,
      amount: pack.amountCents / 100,
      qrCode: qrCodeText,
      qrPngUrl: qrPngLink,
      qrBase64Url: qrBase64Link,
      expirationDate: expiresAt
    });
  } catch (err) {
    console.error("Erro ao criar Pix PagBank:", err);
    return res.status(500).json({ error: "Erro interno ao criar cobrança Pix." });
  }
});

app.get("/api/pix/status/:orderId", async (req, res) => {
  try {
    const order = await dbGetOrder(req.params.orderId);
    if (!order) return res.status(404).json({ error: "Pedido não encontrado." });
    return res.json({
      orderId: order.orderId,
      status: order.status,
      approved: order.status === "PAID",
      coins: order.coins
    });
  } catch (err) {
    console.error("Erro consultar status:", err);
    return res.status(500).json({ error: "Erro ao consultar pedido." });
  }
});

app.post("/api/pix/webhook", async (req, res) => {
  try {
    const body = req.body || {};
    const orderId = body.reference_id || body.charges?.[0]?.reference_id;
    const chargeStatus = body.charges?.[0]?.status;

    if (orderId && chargeStatus) {
      await dbUpdateOrderStatus(orderId, chargeStatus);
    } else if (body.id && PAGBANK_TOKEN) {
      const checkRes = await fetch(`${PAGBANK_BASE_URL}/orders/${body.id}`, {
        headers: {
          Authorization: `Bearer ${PAGBANK_TOKEN}`,
          Accept: "application/json"
        }
      });
      if (checkRes.ok) {
        const remote = await checkRes.json();
        const ref = remote.reference_id;
        const st = remote.charges?.[0]?.status;
        if (ref && st) {
          await dbUpdateOrderStatus(ref, st);
        }
      }
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error("Erro webhook PagBank:", err);
    return res.sendStatus(500);
  }
});

initDatabase()
  .catch((err) => console.error("Erro ao iniciar banco:", err))
  .finally(() => {
    server.listen(PORT, () => {
      console.log(`Damas Brasileiras Online + PagBank (${PAGBANK_ENV}) na porta ${PORT}`);
    });
  });
