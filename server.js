import https from "node:https";
import http from "node:http";
import fs from "node:fs";

const ENVS = {
  prod: {
    cob: "https://cobrancas.api.efipay.com.br",
    pix: "https://pix.api.efipay.com.br",
  },
  hml: {
    cob: "https://cobrancas-h.api.efipay.com.br",
    pix: "https://pix-h.api.efipay.com.br",
  },
};

const ENV = process.env.EFI_ENV === "hml" ? "hml" : "prod";
const API_KEY = process.env.GATEWAY_API_KEY || "";
const PORT = Number(process.env.PORT || 8080);

function certs() {
  const crtPath = process.env.EFI_CERT_PATH;
  const keyPath = process.env.EFI_KEY_PATH;
  if (crtPath && keyPath && fs.existsSync(crtPath) && fs.existsSync(keyPath)) {
    return { cert: fs.readFileSync(crtPath), key: fs.readFileSync(keyPath) };
  }
  const cert = Buffer.from(process.env.EFI_CERT_B64 || "", "base64").toString("utf8");
  const key = Buffer.from(process.env.EFI_KEY_B64 || "", "base64").toString("utf8");
  if (!cert || !key) {
    throw new Error("certificado ausente: defina EFI_CERT_B64/EFI_KEY_B64 ou EFI_CERT_PATH/EFI_KEY_PATH");
  }
  return { cert, key };
}

function request(url, { method = "GET", headers = {}, body } = {}) {
  const tls = certs();
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method,
        cert: tls.cert,
        key: tls.key,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "MarkesFinanceGateway/1.0",
          ...headers,
        },
        timeout: 40000,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch {
            /* texto puro */
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout na chamada ao Efí")));
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const tokenCache = new Map();

async function token(kind) {
  const isPix = kind === "pix";
  // O Efí usa uma aplicação por conjunto de APIs: Cobranças e Pix podem ter credenciais diferentes.
  const id = (isPix ? process.env.EFI_PIX_CLIENT_ID : "") || process.env.EFI_CLIENT_ID || "";
  const secret = (isPix ? process.env.EFI_PIX_CLIENT_SECRET : "") || process.env.EFI_CLIENT_SECRET || "";
  if (!id || !secret) throw new Error("credenciais ausentes: defina EFI_CLIENT_ID e EFI_CLIENT_SECRET");

  const cached = tokenCache.get(kind);
  if (cached && cached.expiresAt > Date.now() + 30000) return cached.value;

  const auth = Buffer.from(`${id}:${secret}`).toString("base64");
  const url = isPix ? `${ENVS[ENV].pix}/oauth/token` : `${ENVS[ENV].cob}/v1/authorize`;

  const r = await request(url, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}` },
    body: { grant_type: "client_credentials" },
  });

  if (r.status !== 200 || !r.body?.access_token) {
    throw new Error(`falha no OAuth do Efí (${r.status}): ${JSON.stringify(r.body).slice(0, 300)}`);
  }

  tokenCache.set(kind, {
    value: r.body.access_token,
    expiresAt: Date.now() + Math.max(60, Number(r.body.expires_in || 600)) * 1000,
  });
  return r.body.access_token;
}

function json(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 1e6) reject(new Error("payload muito grande"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("json inválido"));
      }
    });
    req.on("error", reject);
  });
}

function onlyDigits(v) {
  return String(v || "").replace(/\D/g, "");
}

function customerFrom(b) {
  const c = b.customer || {};
  const doc = onlyDigits(c.cnpj || c.cpf || b.cnpj || b.cpf);
  const base = { email: c.email || "", phone_number: onlyDigits(c.phone) || undefined };
  if (doc.length === 14) {
    return { ...base, juridical_person: { corporate_name: (c.name || "").slice(0, 80), cnpj: doc } };
  }
  return { ...base, name: (c.name || "").slice(0, 80), cpf: doc || undefined };
}

async function authedToken(kind) {
  const tk = await token(kind);
  return { Authorization: `Bearer ${tk}` };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/health") {
      return json(res, 200, {
        ok: true,
        env: ENV,
        servico: "markes-finance-efi-gateway",
        pix_key_configurada: Boolean(process.env.EFI_PIX_KEY),
      });
    }

    if (API_KEY && req.headers["x-api-key"] !== API_KEY) {
      return json(res, 401, { error: "não autorizado" });
    }

    // ---------- BOLETO ----------
    if (req.method === "POST" && url.pathname === "/boleto") {
      const b = await readBody(req);
      if (!b.amount_cents) return json(res, 400, { error: "amount_cents é obrigatório" });
      const customer = customerFrom(b);
      if (!customer.cpf && !customer.juridical_person) {
        return json(res, 400, { error: "informe customer.cpf ou customer.cnpj" });
      }
      const headers = await authedToken("cob");
      const payload = {
        items: [
          {
            name: (b.description || "Serviços Markes Evolution").slice(0, 100),
            value: Number(b.amount_cents),
            amount: 1,
          },
        ],
        payment: {
          banking_billet: {
            expire_at: b.expire_at,
            customer,
            ...(b.message ? { message: String(b.message).slice(0, 200) } : {}),
          },
        },
        ...(b.external_id ? { metadata: { custom_id: String(b.external_id).slice(0, 60) } } : {}),
      };
      const r = await request(`${ENVS[ENV].cob}/v1/charge/one-step`, { method: "POST", headers, body: payload });
      if (r.status >= 300) return json(res, r.status, r.body);
      const d = r.body.data || {};
      const boleto = d.payment?.banking_billet || {};
      return json(res, 200, {
        charge_id: d.charge_id,
        status: d.status,
        barcode: boleto.barcode || d.barcode,
        linha_digitavel: boleto.linha_digitavel,
        total_cents: d.total,
        expire_at: boleto.expire_at || d.expire_at,
        pdf_url: boleto.pdf?.charge || d.pdf?.charge,
        link: d.link,
        billet_link: boleto.link || d.billet_link,
        env: ENV,
      });
    }

    if (req.method === "GET" && url.pathname.startsWith("/boleto/")) {
      const id = decodeURIComponent(url.pathname.split("/")[2] || "");
      if (!id) return json(res, 400, { error: "charge_id é obrigatório" });
      const headers = await authedToken("cob");
      const r = await request(`${ENVS[ENV].cob}/v1/charge/${id}`, { method: "GET", headers });
      if (r.status >= 300) return json(res, r.status, r.body);
      const d = r.body.data || {};
      const boleto = d.payment?.banking_billet || {};
      return json(res, 200, {
        charge_id: d.charge_id,
        status: d.status,
        paid_at: d.payment?.paid_at || null,
        barcode: boleto.barcode || d.barcode,
        linha_digitavel: boleto.linha_digitavel,
        total_cents: d.total,
        expire_at: boleto.expire_at || d.expire_at,
        pdf_url: boleto.pdf?.charge || d.pdf?.charge,
        env: ENV,
      });
    }

    if ((req.method === "PUT" || req.method === "POST") && url.pathname.endsWith("/cancelar")) {
      const parts = url.pathname.split("/").filter(Boolean);
      const id = decodeURIComponent(parts[1] || "");
      if (!id) return json(res, 400, { error: "charge_id é obrigatório" });
      const headers = await authedToken("cob");
      const r = await request(`${ENVS[ENV].cob}/v1/charge/${id}/cancel`, { method: "PUT", headers, body: {} });
      return json(res, r.status, r.body);
    }

    // ---------- PIX ----------
    if (req.method === "POST" && url.pathname === "/pix") {
      const b = await readBody(req);
      const base = String(b.txid || "").replace(/[^a-zA-Z0-9]/g, "");
      if (!base || !b.amount_cents) return json(res, 400, { error: "txid e amount_cents são obrigatórios" });
      // O Efí exige txid de 26 a 35 caracteres alfanuméricos.
      let txid = base.slice(0, 35);
      if (txid.length < 26) {
        const hash = (await import("node:crypto")).createHash("sha256").update(base).digest("hex");
        txid = (txid + hash).slice(0, 32);
      }
      const headers = await authedToken("pix");
      const chave = String(b.chave || process.env.EFI_PIX_KEY || "");
      if (!chave) return json(res, 400, { error: "chave Pix ausente: defina EFI_PIX_KEY ou envie chave" });
      const payload = {
        chave,
        calendario: { expiracao: Number(b.expiracao || 86400) },
        valor: { original: (Number(b.amount_cents) / 100).toFixed(2) },
      };
      if (b.devedor?.cpf || b.devedor?.cnpj) {
        const doc = onlyDigits(b.devedor.cpf || b.devedor.cnpj);
        payload.devedor =
          doc.length === 14
            ? { nome: (b.devedor.nome || "").slice(0, 80), cnpj: doc }
            : { nome: (b.devedor.nome || "").slice(0, 80), cpf: doc };
      }
      if (b.descricao) payload.solicitacaoPagador = String(b.descricao).slice(0, 140);
      const r = await request(`${ENVS[ENV].pix}/v2/cob/${txid}`, { method: "PUT", headers, body: payload });
      if (r.status >= 300) return json(res, r.status, r.body);
      const d = r.body || {};
      return json(res, 200, {
        ...d,
        txid: d.txid,
        status: d.status,
        pix_code: d.pixCopiaECola || null,
        loc_id: d.loc?.id || null,
        location: d.loc?.location || null,
        expiracao: d.calendario?.expiracao,
        env: ENV,
      });
    }

    if (req.method === "GET" && url.pathname.startsWith("/pix/")) {
      const parts = url.pathname.split("/").filter(Boolean);
      const txid = decodeURIComponent(parts[1] || "");
      if (!txid) return json(res, 400, { error: "txid é obrigatório" });
      const headers = await authedToken("pix");
      const r = await request(`${ENVS[ENV].pix}/v2/cob/${txid}`, { method: "GET", headers });
      if (r.status >= 300) return json(res, r.status, r.body);
      const d = r.body || {};
      return json(res, 200, {
        ...d,
        txid: d.txid,
        status: d.status,
        pix_code: d.pixCopiaECola || null,
        loc_id: d.loc?.id || null,
        location: d.loc?.location || null,
        end_to_end_id: d.pix?.[0]?.endToEndId || null,
        pago_em: d.pix?.[0]?.horario || null,
        env: ENV,
      });
    }

    // ---------- WEBHOOK ----------
    if (req.method === "PUT" && url.pathname === "/webhook/pix") {
      const b = await readBody(req);
      const chave = String(b.chave || process.env.EFI_PIX_KEY || "");
      if (!chave || !b.url) return json(res, 400, { error: "chave e url são obrigatórios" });
      const headers = await authedToken("pix");
      const r = await request(`${ENVS[ENV].pix}/v2/webhook/${encodeURIComponent(chave)}`, {
        method: "PUT",
        headers: { ...headers, "x-skip-mtls-checking": "true" },
        body: { webhookUrl: b.url },
      });
      return json(res, r.status, r.body);
    }

    if (req.method === "GET" && url.pathname.startsWith("/webhook/pix")) {
      const chave = String(url.searchParams.get("chave") || process.env.EFI_PIX_KEY || "");
      if (!chave) return json(res, 400, { error: "chave é obrigatória" });
      const headers = await authedToken("pix");
      const r = await request(`${ENVS[ENV].pix}/v2/webhook/${encodeURIComponent(chave)}`, { method: "GET", headers });
      return json(res, r.status, r.body);
    }

    return json(res, 404, { error: "rota não encontrada" });
  } catch (e) {
    return json(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, () => console.log(`markes-finance-efi-gateway ouvindo em :${PORT} (env ${ENV})`));
