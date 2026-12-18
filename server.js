require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json());

// Serve o jogo (public/index.html)
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || "";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";

// Catálogo oficial validado no servidor (o cliente nunca escolhe o preço)
const PACKS = {
  pack_s: { coins: 200, amount: 4.9, title: "Punhado de Moedas (+200)" },
  pack_m: { coins: 600, amount: 9.9, title: "Bolsa de Moedas (+600)" },
  pack_l: { coins: 1500, amount: 19.9, title: "Baú do Mestre (+1500)" }
};

// Armazenamento em memória (para produção real, troque por SQLite/PostgreSQL/Firestore)
const orders = new Map();

// 1. Criar cobrança Pix real no Mercado Pago
app.post("/api/pix/create", async (req, res) => {
  try {
    const { packId, payerEmail } = req.body || {};
    const pack = PACKS[packId];
    if (!pack) {
      return res.status(400).json({ error: "Pacote inválido." });
    }
    if (!MP_ACCESS_TOKEN) {
      return res.status(500).json({ error: "Configure MP_ACCESS_TOKEN no servidor." });
    }

    const orderId = crypto.randomUUID();
    const idempotencyKey = orderId;

    const payload = {
      transaction_amount: pack.amount,
      description: `Damas Brasileiras - ${pack.title}`,
      payment_method_id: "pix",
      external_reference: orderId,
      notification_url: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/api/pix/webhook` : undefined,
      payer: {
        email: payerEmail || "jogador@exemplo.com"
      }
    };

    const mpRes = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": idempotencyKey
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
      status: data.status || "pending",
      claimed: false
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

// 2. Consultar status de um pedido (polling do frontend)
app.get("/api/pix/status/:orderId", (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order) {
    return res.status(404).json({ error: "Pedido não encontrado." });
  }
  return res.json({
    orderId: order.orderId,
    status: order.status,
    approved: order.status === "approved",
    coins: order.coins
  });
});

// 3. Webhook chamado automaticamente pelo Mercado Pago quando o Pix é pago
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

app.listen(PORT, () => {
  console.log(`Damas Brasileiras rodando em http://localhost:${PORT}`);
});
