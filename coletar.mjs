// Coletor do painel do site da Upside (www.upsidenegociosdigitais.com.br/painel).
// Lê GA4 (visitas, UTMs, leads, custo do Google Ads importado pelo vínculo) e Search Console
// (orgânico), junta num JSON e grava dados.enc.json criptografado com a senha do painel.
// Roda todo dia pelo GitHub Actions (.github/workflows/coletar.yml). Sem dependências: Node 20+.
//
// Variáveis de ambiente:
//   GOOGLE_SA_JSON  chave JSON da conta de serviço hub-financeiro@kaptar-upside (leitora no GA4 e no Search Console)
//   PAINEL_SENHA    senha que abre o painel
//   SAIDA           (opcional) arquivo de saída, padrão dados.enc.json
//   MOCK=1          (opcional) gera dados de exemplo sem chamar o Google, pra testar a página

import crypto from "node:crypto";
import fs from "node:fs";

const GA4_PROPERTY = "571848812"; // Upside - Site (G-FMQM73VPEC)
const GSC_SITE = "sc-domain:upsidenegociosdigitais.com.br";
const EVENTO_LEAD = "gerar_lead_formulario"; // clique em qualquer CTA de WhatsApp do site
const JANELAS = [7, 28, 90];
const DIAS_SERIE = 90;

// ---------- datas (fuso de Brasília) ----------
const hojeBR = () => new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
const iso = (d) => d.toISOString().slice(0, 10);
const diasAtras = (n, base = hojeBR()) => {
  const d = new Date(Date.UTC(base.getFullYear(), base.getMonth(), base.getDate()));
  d.setUTCDate(d.getUTCDate() - n);
  return iso(d);
};

// ---------- autenticação da conta de serviço ----------
async function token(sa) {
  const agora = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const corpo = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: agora,
    exp: agora + 3600,
  })}`;
  const assinatura = crypto.createSign("RSA-SHA256").update(corpo).sign(sa.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${corpo}.${assinatura}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function post(url, tk, body) {
  const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${tk}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${url}: ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  return j;
}

// ---------- GA4 ----------
const filtroLead = { filter: { fieldName: "eventName", stringFilter: { value: EVENTO_LEAD, matchType: "EXACT" } } };

async function ga4(tk, { de, ate, dims, metrics, filtro, limite = 250 }) {
  const j = await post(`https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}:runReport`, tk, {
    dateRanges: [{ startDate: de, endDate: ate }],
    dimensions: dims.map((name) => ({ name })),
    metrics: metrics.map((name) => ({ name })),
    ...(filtro ? { dimensionFilter: filtro } : {}),
    limit: limite,
    orderBys: [{ metric: { metricName: metrics[0] }, desc: true }],
  });
  return (j.rows || []).map((r) => ({
    d: r.dimensionValues.map((v) => v.value),
    m: r.metricValues.map((v) => Number(v.value)),
  }));
}

// sessões por dimensão + leads pela mesma dimensão, juntos numa linha só
async function porDimensao(tk, de, ate, dims) {
  const [ses, leads] = await Promise.all([
    ga4(tk, { de, ate, dims, metrics: ["sessions", "totalUsers", "engagementRate"] }),
    ga4(tk, { de, ate, dims, metrics: ["eventCount"], filtro: filtroLead }),
  ]);
  const mapa = new Map();
  for (const r of ses) mapa.set(r.d.join("|"), { k: r.d, sessoes: r.m[0], usuarios: r.m[1], engaj: r.m[2], leads: 0 });
  for (const r of leads) {
    const k = r.d.join("|");
    if (!mapa.has(k)) mapa.set(k, { k: r.d, sessoes: 0, usuarios: 0, engaj: 0, leads: 0 });
    mapa.get(k).leads = r.m[0];
  }
  return [...mapa.values()].sort((a, b) => b.leads - a.leads || b.sessoes - a.sessoes);
}

async function adsPorCampanha(tk, de, ate) {
  const [custo, leads] = await Promise.all([
    ga4(tk, { de, ate, dims: ["sessionGoogleAdsCampaignName"], metrics: ["advertiserAdCost", "advertiserAdClicks", "advertiserAdImpressions", "sessions"] }),
    ga4(tk, { de, ate, dims: ["sessionGoogleAdsCampaignName"], metrics: ["eventCount"], filtro: filtroLead }),
  ]);
  const l = new Map(leads.map((r) => [r.d[0], r.m[0]]));
  return custo
    .filter((r) => r.d[0] && r.d[0] !== "(not set)")
    .map((r) => ({ campanha: r.d[0], custo: r.m[0], cliques: r.m[1], impr: r.m[2], sessoes: r.m[3], leads: l.get(r.d[0]) || 0 }));
}

async function adsPorPalavra(tk, de, ate) {
  const [ses, leads] = await Promise.all([
    ga4(tk, { de, ate, dims: ["sessionGoogleAdsKeyword"], metrics: ["sessions"], limite: 50 }),
    ga4(tk, { de, ate, dims: ["sessionGoogleAdsKeyword"], metrics: ["eventCount"], filtro: filtroLead, limite: 50 }),
  ]);
  const l = new Map(leads.map((r) => [r.d[0], r.m[0]]));
  return ses.filter((r) => r.d[0] && r.d[0] !== "(not set)").map((r) => ({ palavra: r.d[0], sessoes: r.m[0], leads: l.get(r.d[0]) || 0 }));
}

async function totaisGa4(tk, de, ate) {
  const [t, l, a] = await Promise.all([
    ga4(tk, { de, ate, dims: [], metrics: ["sessions", "totalUsers", "engagementRate"] }),
    ga4(tk, { de, ate, dims: [], metrics: ["eventCount"], filtro: filtroLead }),
    ga4(tk, { de, ate, dims: [], metrics: ["advertiserAdCost", "advertiserAdClicks", "advertiserAdImpressions"] }),
  ]);
  return {
    sessoes: t[0]?.m[0] || 0,
    usuarios: t[0]?.m[1] || 0,
    engaj: t[0]?.m[2] || 0,
    leads: l[0]?.m[0] || 0,
    adsCusto: a[0]?.m[0] || 0,
    adsCliques: a[0]?.m[1] || 0,
    adsImpr: a[0]?.m[2] || 0,
  };
}

// ---------- Search Console ----------
async function gsc(tk, { de, ate, dims, limite = 25 }) {
  const j = await post(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`, tk, {
    startDate: de,
    endDate: ate,
    dimensions: dims,
    rowLimit: limite,
    dataState: "all",
  });
  return (j.rows || []).map((r) => ({ k: r.keys || [], cliques: r.clicks, impr: r.impressions, ctr: r.ctr, pos: r.position }));
}

async function totaisGsc(tk, de, ate) {
  const r = await gsc(tk, { de, ate, dims: [], limite: 1 });
  return r[0] ? { cliques: r[0].cliques, impr: r[0].impr, ctr: r[0].ctr, pos: r[0].pos } : { cliques: 0, impr: 0, ctr: 0, pos: 0 };
}

// ---------- coleta ----------
async function coletar(sa) {
  const tk = await token(sa);
  const ate = diasAtras(1); // ontem: o dia fechado
  const de = diasAtras(DIAS_SERIE);

  // série diária
  const [dSes, dLeads, dAds, dGsc] = await Promise.all([
    ga4(tk, { de, ate, dims: ["date"], metrics: ["sessions", "totalUsers"], limite: 400 }),
    ga4(tk, { de, ate, dims: ["date"], metrics: ["eventCount"], filtro: filtroLead, limite: 400 }),
    ga4(tk, { de, ate, dims: ["date"], metrics: ["advertiserAdCost", "advertiserAdClicks", "advertiserAdImpressions"], limite: 400 }),
    gsc(tk, { de, ate, dims: ["date"], limite: 400 }),
  ]);
  const dia = new Map();
  for (let i = DIAS_SERIE; i >= 1; i--) {
    const d = diasAtras(i);
    dia.set(d, { d, sessoes: 0, usuarios: 0, leads: 0, adsCusto: 0, adsCliques: 0, adsImpr: 0, orgCliques: 0, orgImpr: 0, orgPos: null });
  }
  const g = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`; // GA4 devolve AAAAMMDD
  for (const r of dSes) if (dia.has(g(r.d[0]))) Object.assign(dia.get(g(r.d[0])), { sessoes: r.m[0], usuarios: r.m[1] });
  for (const r of dLeads) if (dia.has(g(r.d[0]))) dia.get(g(r.d[0])).leads = r.m[0];
  for (const r of dAds) if (dia.has(g(r.d[0]))) Object.assign(dia.get(g(r.d[0])), { adsCusto: r.m[0], adsCliques: r.m[1], adsImpr: r.m[2] });
  for (const r of dGsc) if (dia.has(r.k[0])) Object.assign(dia.get(r.k[0]), { orgCliques: r.cliques, orgImpr: r.impr, orgPos: r.pos });

  // recortes por janela (atual e anterior, pra comparação)
  const janelas = {};
  for (const n of JANELAS) {
    const jDe = diasAtras(n), pAte = diasAtras(n + 1), pDe = diasAtras(2 * n);
    const [tot, totAnt, org, orgAnt, canais, utm, landings, ctas, ads, palavras, consultas, paginas] = await Promise.all([
      totaisGa4(tk, jDe, ate),
      totaisGa4(tk, pDe, pAte),
      totaisGsc(tk, jDe, ate),
      totaisGsc(tk, pDe, pAte),
      porDimensao(tk, jDe, ate, ["sessionDefaultChannelGroup"]),
      porDimensao(tk, jDe, ate, ["sessionSource", "sessionMedium", "sessionCampaignName"]),
      porDimensao(tk, jDe, ate, ["landingPage"]),
      ga4(tk, { de: jDe, ate, dims: ["customEvent:cta_location"], metrics: ["eventCount"], filtro: filtroLead, limite: 30 }).catch(() => []),
      adsPorCampanha(tk, jDe, ate),
      adsPorPalavra(tk, jDe, ate),
      gsc(tk, { de: jDe, ate, dims: ["query"], limite: 30 }),
      gsc(tk, { de: jDe, ate, dims: ["page"], limite: 30 }),
    ]);
    janelas[n] = {
      de: jDe,
      ate,
      tot: { ...tot, org },
      ant: { ...totAnt, org: orgAnt },
      canais: canais.map((r) => ({ canal: r.k[0], sessoes: r.sessoes, leads: r.leads, engaj: r.engaj })),
      utm: utm.slice(0, 40).map((r) => ({ origem: r.k[0], midia: r.k[1], campanha: r.k[2], sessoes: r.sessoes, leads: r.leads })),
      landings: landings.slice(0, 30).map((r) => ({ pagina: r.k[0], sessoes: r.sessoes, leads: r.leads, engaj: r.engaj })),
      ctas: ctas.map((r) => ({ local: r.d[0], leads: r.m[0] })),
      ads,
      palavras,
      consultas: consultas.map((r) => ({ q: r.k[0], cliques: r.cliques, impr: r.impr, ctr: r.ctr, pos: r.pos })),
      paginas: paginas.map((r) => ({ p: r.k[0].replace("https://www.upsidenegociosdigitais.com.br", "") || "/", cliques: r.cliques, impr: r.impr, ctr: r.ctr, pos: r.pos })),
    };
  }
  return { atualizado: new Date().toISOString(), diario: [...dia.values()], janelas };
}

// ---------- dados de exemplo (MOCK=1) ----------
function mock() {
  const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
  const diario = [];
  for (let i = DIAS_SERIE; i >= 1; i--) {
    const custo = i < 3 ? rnd(40, 60) : 0;
    diario.push({ d: diasAtras(i), sessoes: rnd(20, 60), usuarios: rnd(15, 50), leads: rnd(0, 4), adsCusto: custo, adsCliques: custo ? rnd(4, 9) : 0, adsImpr: custo ? rnd(80, 200) : 0, orgCliques: rnd(2, 15), orgImpr: rnd(150, 500), orgPos: 18 + Math.random() * 10 });
  }
  const jan = (n) => ({
    de: diasAtras(n), ate: diasAtras(1),
    tot: { sessoes: 900, usuarios: 700, engaj: 0.52, leads: 34, adsCusto: 120, adsCliques: 18, adsImpr: 400, org: { cliques: 160, impr: 6100, ctr: 0.026, pos: 21.4 } },
    ant: { sessoes: 780, usuarios: 610, engaj: 0.49, leads: 27, adsCusto: 0, adsCliques: 0, adsImpr: 0, org: { cliques: 120, impr: 5200, ctr: 0.023, pos: 24.1 } },
    canais: [["Organic Search", 420, 12], ["Direct", 260, 9], ["Paid Search", 80, 6], ["Organic Social", 90, 5], ["Referral", 50, 2]].map(([canal, sessoes, leads]) => ({ canal, sessoes, leads, engaj: 0.5 })),
    utm: [["google", "cpc", "[Search] MS + PR | Agência e Tráfego", 40, 3], ["google", "organic", "(organic)", 420, 12], ["instagram", "bio", "perfil", 60, 4], ["linkedin", "organic", "jan27", 22, 1], ["(direct)", "(none)", "(direct)", 260, 9]].map(([origem, midia, campanha, sessoes, leads]) => ({ origem, midia, campanha, sessoes, leads })),
    landings: [["/", 300, 10], ["/agencia-de-marketing-dourados", 120, 6], ["/marketing-juridico", 90, 5], ["/blog/provimento-205-oab-marketing-juridico", 140, 2], ["/solucoes", 60, 4]].map(([pagina, sessoes, leads]) => ({ pagina, sessoes, leads, engaj: 0.5 })),
    ctas: [["hero", 14], ["rodape", 8], ["whatsapp-flutuante", 12]].map(([local, leads]) => ({ local, leads })),
    ads: [["[Search] MS + PR | Agência e Tráfego", 52, 8, 190, 9, 2], ["[Search] Dourados 40km | Agência e Tráfego", 30, 4, 60, 4, 1], ["[Search] Jurídico | Sul, Sudeste e CO", 38, 6, 150, 6, 0]].map(([campanha, custo, cliques, impr, sessoes, leads]) => ({ campanha, custo, cliques, impr, sessoes, leads })),
    palavras: [["agência de marketing dourados", 4, 1], ["marketing jurídico", 6, 0]].map(([palavra, sessoes, leads]) => ({ palavra, sessoes, leads })),
    consultas: [["provimento 205", 40, 900, 0.044, 7.2], ["agência de marketing dourados", 22, 140, 0.157, 3.1], ["marketing jurídico", 9, 700, 0.013, 18.5]].map(([q, cliques, impr, ctr, pos]) => ({ q, cliques, impr, ctr, pos })),
    paginas: [["/blog/provimento-205-oab-marketing-juridico", 60, 1900, 0.031, 9.8], ["/", 30, 800, 0.037, 12.2], ["/agencia-de-marketing-dourados", 25, 300, 0.083, 4.4]].map(([p, cliques, impr, ctr, pos]) => ({ p, cliques, impr, ctr, pos })),
  });
  return { atualizado: new Date().toISOString(), exemplo: true, diario, janelas: Object.fromEntries(JANELAS.map((n) => [n, jan(n)])) };
}

// ---------- criptografia (a página abre com WebCrypto: PBKDF2-SHA256 + AES-256-GCM) ----------
function criptografar(obj, senha) {
  const iter = 600000;
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const chave = crypto.pbkdf2Sync(senha, salt, iter, 32, "sha256");
  const c = crypto.createCipheriv("aes-256-gcm", chave, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final(), c.getAuthTag()]);
  return { v: 1, iter, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64") };
}

const senha = process.env.PAINEL_SENHA;
if (!senha || senha.length < 10) throw new Error("PAINEL_SENHA ausente ou curta (mínimo 10 caracteres)");
const dados = process.env.MOCK ? mock() : await coletar(JSON.parse(process.env.GOOGLE_SA_JSON));
fs.writeFileSync(process.env.SAIDA || "dados.enc.json", JSON.stringify(criptografar(dados, senha)));
console.log(`ok: ${dados.diario.length} dias, janelas ${Object.keys(dados.janelas).join("/")}, atualizado ${dados.atualizado}`);
