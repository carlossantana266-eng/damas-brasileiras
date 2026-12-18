# Damas Brasileiras — Pacote Completo (Jogo + Backend Pix)

Este pacote contém o jogo pronto (`public/index.html`) e um servidor **Node.js + Express** (`server.js`) configurado para criar e confirmar pagamentos **Pix reais via Mercado Pago**.

## 1. Testar localmente
1. Instale o Node.js 18+.
2. Renomeie `.env.example` para `.env` e preencha `MP_ACCESS_TOKEN` com seu Access Token do painel [Mercado Pago Developers](https://www.mercadopago.com.br/developers).
3. No terminal dentro desta pasta, rode:
   ```bash
   npm install
   npm start
   ```
4. Abra `http://localhost:3000`.

## 2. Publicar na internet (grátis para começar)
1. Suba esta pasta para um repositório no **GitHub**.
2. Crie um **Web Service** no **Render** (ou **Railway**) apontando para o repositório.
3. Configure:
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Variáveis de ambiente: `MP_ACCESS_TOKEN` e `PUBLIC_BASE_URL` (a URL HTTPS que o Render gerar para você).
4. O servidor já vai servir o jogo na raiz (`/`) e receber as confirmações automáticas do Pix em `/api/pix/webhook`.

## 3. Segurança antes de vender para o público
- Troque o `Map` em memória de `server.js` por um banco de dados real (ex.: PostgreSQL, SQLite ou Firebase) para não perder pedidos se o servidor reiniciar.
- Valide a assinatura (`x-signature`) do webhook do Mercado Pago no endpoint `/api/pix/webhook`.
