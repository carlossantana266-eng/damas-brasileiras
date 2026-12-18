require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || "";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";

// === 1. MULTIPLAYER ONLINE (Socket.IO) ===
const rooms = new Map();
let waitingSocketId = null;

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function broadcastStats() {
  io.emit("online_stats", {
    onlineCount: io.engine.clientsCount,
    activeRooms: rooms.size
  });
}

function cleanupSocketRoom(socketId) {
  if (waitingSocketId === socketId) {
    waitingSocketId = null;
  }
  for (const [code, room] of rooms.entries()) {
    if (room.players.w === socketId || room.players.b === socketId) {
      const otherId = room.players.w === socketId ? room.players.b : room.players.w;
      if (otherId) {
        io.to(otherId).emit("opponent_left", { code });
      }
      rooms.delete(code);
    }
  }
  broadcastStats();
}

app.get("/api/online/stats", (_req, res) => {
  res.json({
    onlineCount: io.engine.clientsCount,
    activeRooms: rooms.size
  });
});

io.on("connection", (socket) => {
  broadcastStats();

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

  socket.on("leave_room", () => {
    cleanupSocketRoom(socket.id);
  });

  socket.on("disconnect", () => {
    cleanupSocketRoom(socket.id);
  });
});

// === 2. PAGAMENTOS PIX (MERCADO PAGO) ===
const PACKS = {
  pack_s: { coins: 200, amount: 4.9, title: "Punhado de Moedas (+200)" },
  pack_m: { coins: 600, amount: 9.9, title: "Bolsa de Moedas (+600)" },
  pack_l: { coins: 1500, amount: 19.9, title: "Baú do Mestre (+1500)" }
};

const orders = new Map();

app.post("/api/pix/create", async (req, res) => {
  try {
    const { packId, payerEmail } = req.body || {};
    const pack = PACKS[packId];
    if (!pack) return res.status(400).json({ error: "Pacote inválido." });
    if (!MP_ACCESS_TOKEN) {
      return res.status(500).json({ error: "Configure MP_ACCESS_TOKEN no servidor." });
    }

    const orderId = crypto.randomUUID();
    const payload = {
      transaction_amount: pack.amount,
      description: `Damas Brasileiras - ${pack.title}`,
      payment_method_id: "pix",
      external_reference: orderId,
      notification_url: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/api/pix/webhook` : undefined,
      payer: { email: payerEmail || "jogador@exemplo.com" }
    };

    const mpRes = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": orderId
      },
      body: JSON.stringify(payload)
    });

    const data = await mpRes.json();
    if (!mpRes.ok) {
      console.error("Erro Mercado Pago:", data);
      return res.status(502).json({ error: "Falha ao gerar cobrança Pix.", detail: data.message });
    }

    const txData = data.point_of_interaction?.transaction_data || {};
    orders.set(orderId, {
      orderId,
      paymentId: String(data.id),
      packId,
      coins: pack.coins,
      status: data.status || "pending"
    });

    return res.json({
      orderId,
      paymentId: String(data.id),
      status: data.status,
      coins: pack.coins,
      amount: pack.amount,
      qrCode: txData.qr_code || "",
      qrCodeBase64: txData.qr_code_base64 || ""
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Erro interno ao criar Pix." });
  }
});

app.get("/api/pix/status/:orderId", (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order) return res.status(404).json({ error: "Pedido não encontrado." });
  return res.json({
    orderId: order.orderId,
    status: order.status,
    approved: order.status === "approved",
    coins: order.coins
  });
});

app.post("/api/pix/webhook", async (req, res) => {
  try {
    const paymentId = req.body?.data?.id || req.query?.["data.id"];
    if (paymentId && MP_ACCESS_TOKEN) {
      const checkRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` }
      });
      if (checkRes.ok) {
        const payment = await checkRes.json();
        const orderId = payment.external_reference;
        if (orderId && orders.has(orderId)) {
          const order = orders.get(orderId);
          order.status = payment.status;
          orders.set(orderId, order);
        }
      }
    }
    return res.sendStatus(200);
  } catch (err) {
    console.error("Erro webhook:", err);
    return res.sendStatus(500);
  }
});

server.listen(PORT, () => {
  console.log(`Damas Brasileiras Online rodando em http://localhost:${PORT}`);
});
