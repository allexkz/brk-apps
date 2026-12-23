// Testes do envio ao ClickUp (clickup.server.js): regra do automático, reserva contra tarefa
// duplicada, falhas e botão Ligar/Desligar. D1 em memória (node:sqlite); Shopify, Sankhya e
// ClickUp falsos.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { drainSankhyaQueue, ingestPersoOrder } from "../app/personalizados.server.js";
import { drainClickupQueue, sendOrdersToClickup, AUTO_CREATE_LIMIT } from "../app/clickup.server.js";
import { d1Store, ensureMigrated, _resetMigrationCache } from "../app/perso-store.server.js";

const SHOP = "test.myshopify.com";
const SCHEMA = ["0001_perso_jobs.sql", "0002_perso_clickup.sql"]
  .map((f) => readFileSync(new URL(`../migrations-perso/${f}`, import.meta.url), "utf8"))
  .join("\n");

function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const conv = (v) => (v === undefined ? null : v);
  const stmt = (sql, binds = []) => ({
    bind: (...b) => stmt(sql, b),
    exec() {
      const s = db.prepare(sql);
      if (/^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)) return { results: s.all(...binds.map(conv)) };
      return { results: [], meta: { changes: Number(s.run(...binds.map(conv)).changes) } };
    },
    async all() { return this.exec(); },
    async run() { return this.exec(); },
  });
  return { raw: db, prepare: (sql) => stmt(sql), async batch(list) { return list.map((s) => s.exec()); } };
}

// ── Serviços falsos ──
const w = {};
const PERSO = { Produto: "C0492G", Tipo: "Nome", Nome: "JOAO", Local: "Costas", "Posição": "Centro" };
const attrs = (o) => Object.entries(o).map(([key, value]) => ({ key, value }));
function order(id, extra = {}) {
  return {
    id: `gid://shopify/Order/${id}`, legacyResourceId: String(id), name: `#${id}`, createdAt: "2026-12-20T10:00:00Z",
    note: "", tags: [], displayFinancialStatus: "PAID", cancelledAt: null, customer: null, clickup: null,
    lineItems: { edges: [
      { node: { sku: "C0492G", title: "Camisa", customAttributes: [], product: { id: "gid://shopify/Product/1", handle: "c" } } },
      { node: { sku: "PE1198", title: "Personalização", customAttributes: attrs(PERSO), product: null } },
    ] },
    ...extra,
  };
}
const admin = {
  async graphql(q, opts) {
    const v = opts?.variables || {};
    let data;
    if (q.includes("metafieldsSet")) {
      if (w.failMark) data = { metafieldsSet: { userErrors: [{ message: "falhou" }] } };
      else {
        for (const m of v.metafields) if (m.key === "clickup") w.orders.get(m.ownerId.split("/").pop()).clickup = { value: m.value };
        data = { metafieldsSet: { userErrors: [] } };
      }
    } else if (q.includes("nodes(ids")) {
      data = { shop: { primaryDomain: { url: "https://x" } }, nodes: v.ids.map((g) => w.orders.get(g.split("/").pop()) || null) };
      if (w.onNodes) await w.onNodes();
    } else data = { shop: { id: "gid://shopify/Shop/1", metafield: { value: JSON.stringify(w.sellers) } } };
    return { json: async () => ({ data: structuredClone(data) }) };
  },
};
globalThis.fetch = async (url, opts) => {
  const res = (p, status = 200) => ({ ok: status < 400, status, json: async () => p, text: async () => JSON.stringify(p), headers: { get: () => null } });
  const u = String(url);
  if (u.includes("clickup.com")) {
    if (u.endsWith("/field")) {
      return res({ fields: [
        { id: "f-sk", name: "Nº Sankhya", type: "number" },
        { id: "f-canal", name: "Canal", type_config: { options: ["BRKAGRO", "BRKMOTORS", "BRKFISHING"].map((n) => ({ id: n, label: n })) } },
        { id: "f-vend", name: "Vendedores E-commerce", type_config: { options: [{ id: "v1", label: "Ana" }] } },
      ] });
    }
    if (w.taskFail === "rede") { w.taskFail = null; throw new Error("socket"); }
    if (w.taskFail) { const s = w.taskFail; w.taskFail = null; return res({ err: `erro ${s}` }, s); }
    w.tasks.push(JSON.parse(opts.body));
    return res({ id: `t${w.tasks.length}`, url: "https://app.clickup.com/t" });
  }
  if (u.includes("/authenticate")) return res({ access_token: "tok" });
  const body = JSON.parse(opts?.body || "{}");
  if (body.serviceName === "DbExplorerSP.executeQuery") {
    const sql = body.requestBody.sql;
    if (sql.includes("TGFITE")) return res({ responseBody: { rows: w.itemRows } });
    return res({ responseBody: { rows: [...w.orders.keys()].filter((id) => sql.includes(id)).map((id) => [Number(id) + 1, id]) } });
  }
  return res({ responseBody: {} });
};

let env, kv, db, store;
async function setup() {
  Object.assign(w, { orders: new Map(), tasks: [], sellers: [], failMark: false, taskFail: null, onNodes: null, itemRows: [] });
  _resetMigrationCache();
  db = makeD1();
  env = { PERSO_DB: db, CLICKUP_TOKEN: "t", SANKHYA_CLIENT_ID: "i", SANKHYA_CLIENT_SECRET: "s", SANKHYA_CLIENT_XTOKEN: "x" };
  kv = { get: async () => null, put: async () => {}, delete: async () => {} };
  await ensureMigrated(env, kv, SHOP);
  store = d1Store(db, SHOP);
}
const SLIM = { sku: "C0492G", tipo: "Nome", nome: "JOAO", local: "Costas", posicao: "Centro" };
// Pedido gravado no Sankhya e já na fila do automático.
async function recorded(id, extra = {}, job = {}) {
  w.orders.set(String(id), order(id, extra));
  await store.saveJobs({ [id]: { name: `#${id}`, status: "sent", nunota: id + 1, written: 1, personalizations: [SLIM], ...job } });
  await store.enqueueClickup([id]);
}
const drain = () => drainClickupQueue(env, kv, SHOP, async () => admin);
const st = async (id) => (await store.getClickupStates([id]))[id];
const due = () => db.raw.exec("UPDATE perso_clickup SET next_try_at = '2000-01-01T00:00:00Z' WHERE next_try_at IS NOT NULL");
const manual = (ids, force = false) =>
  sendOrdersToClickup({ admin, token: "t", store, ids: ids.map((i) => `gid://shopify/Order/${i}`), force, loadNunotas: (l) => store.getNunotas(l) });

let passed = 0;
async function test(name, fn) {
  try { await setup(); await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FALHOU  ${name}\n${e.stack}`); process.exitCode = 1; }
}

await test("ligado: pedido OK vira uma tarefa e o pedido é marcado", async () => {
  await store.setClickupAuto(true);
  await recorded(1001);
  assert.equal((await drain()).created, 1);
  assert.equal(w.tasks[0].name, "Pedido 1002");
  assert.ok(w.tasks[0].custom_fields.some((f) => f.id === "f-sk" && f.value === 1002));
  assert.ok(w.tasks[0].custom_fields.some((f) => f.id === "f-canal"));
  assert.ok(w.orders.get("1001").clickup.value.includes("t1"));
  assert.equal((await st(1001)).state, "done");
  due();
  await drain();
  assert.equal(w.tasks.length, 1);
});

await test("gravação no Sankhya entra na fila só com o automático ligado", async () => {
  const perso = (id) => ({ legacyId: String(id), name: `#${id}`, rawPerso: 1, personalizations: [SLIM] });
  const run = async (id) => {
    w.orders.set(String(id), order(id));
    await ingestPersoOrder(env, kv, SHOP, perso(id));
    const r = await drainSankhyaQueue(env, kv, SHOP);
    assert.equal(r.sent, 1, JSON.stringify(r));
  };
  w.itemRows = [[1, 900, "C0492G", "CAMISA"]];
  await run(2001);
  assert.equal(await st(2001), undefined);
  await store.setClickupAuto(true);
  await run(2002);
  assert.equal((await st(2002)).state, "queued");
  await drain();
  assert.equal(w.tasks.length, 1);
  assert.equal(await st(2001), undefined);
});

await test("não pago espera; depois de pago é enviado", async () => {
  await store.setClickupAuto(true);
  await recorded(1, { displayFinancialStatus: "PENDING" });
  await drain();
  assert.equal(w.tasks.length, 0);
  assert.match((await st(1)).reason, /pagamento/);
  w.orders.get("1").displayFinancialStatus = "PAID";
  due();
  await drain();
  assert.equal(w.tasks.length, 1);
});

await test("fora da regra não é enviado", async () => {
  await store.setClickupAuto(true);
  const lines = (...p) => ({ lineItems: { edges: p.map((a) => ({ node: { sku: "PE1198", title: "P", customAttributes: attrs(a) } })) } });
  await recorded(1, { displayFinancialStatus: "EXPIRED" });
  await recorded(2, { cancelledAt: "2026-12-21T00:00:00Z" });
  await recorded(3, lines(PERSO, {}));
  await recorded(4, lines(PERSO, { ...PERSO, Produto: "" }));
  await recorded(5, lines({ ...PERSO, Nome: "MARIA" }));
  await recorded(6, {}, { status: "error" });
  await recorded(7, { displayFinancialStatus: "REFUNDED" });
  await recorded(8, {}, { status: "done" });
  await drain();
  assert.equal(w.tasks.length, 0);
  const got = [];
  for (let i = 1; i <= 8; i++) got.push((await st(i)).state);
  assert.deepEqual(got, ["skipped", "skipped", "blocked", "blocked", "blocked", "blocked", "skipped", "blocked"]);
});

await test("vendedor sem option no ClickUp aguarda", async () => {
  await store.setClickupAuto(true);
  w.sellers = [{ name: "Bia", tags: ["Bia"] }, { name: "Ana", tags: ["Ana"] }];
  await recorded(1, { tags: ["Bia"] });
  await recorded(2, { tags: ["Ana"] });
  await drain();
  assert.equal(w.tasks.length, 1);
  assert.equal((await st(1)).state, "queued");
  assert.match((await st(1)).reason, /Bia/);
});

await test("já enviado (metafield) não gera outra tarefa", async () => {
  await store.setClickupAuto(true);
  await recorded(1, { clickup: { value: "{}" } });
  await drain();
  assert.equal(w.tasks.length, 0);
  assert.equal((await st(1)).state, "done");
});

await test("marcação falhou: repete só a marcação, mesmo desligado", async () => {
  await store.setClickupAuto(true);
  await recorded(1);
  w.failMark = true;
  await drain();
  assert.equal((await st(1)).state, "created");
  await store.setClickupAuto(false);
  w.failMark = false;
  due();
  await drain();
  assert.equal(w.tasks.length, 1);
  assert.equal((await st(1)).state, "done");
  assert.ok(w.orders.get("1").clickup.value.includes("t1"));
});

await test("resultado desconhecido vai para conferência; 429 tenta de novo", async () => {
  await store.setClickupAuto(true);
  await recorded(1);
  w.taskFail = "rede";
  await drain();
  due();
  await drain();
  assert.equal((await st(1)).state, "review");
  assert.equal(w.tasks.length, 0);
  await recorded(2);
  w.taskFail = 429;
  await drain();
  assert.equal((await st(2)).state, "queued");
  due();
  await drain();
  assert.equal(w.tasks.length, 1);
});

await test("reserva interrompida vai para conferência", async () => {
  await store.setClickupAuto(true);
  await recorded(1);
  db.raw.exec("UPDATE perso_clickup SET state='claimed', updated_at='2000-01-01T00:00:00Z'");
  await drain();
  assert.equal((await st(1)).state, "review");
  assert.equal(w.tasks.length, 0);
});

await test("manual durante o ciclo automático: uma tarefa só", async () => {
  await store.setClickupAuto(true);
  await recorded(1);
  w.onNodes = async () => { w.onNodes = null; await manual([1]); };
  await drain();
  assert.equal(w.tasks.length, 1);
  assert.equal((await st(1)).state, "done");
});

await test("desligar esvazia a fila e religar não envia os anteriores", async () => {
  await store.setClickupAuto(true);
  await recorded(1);
  await store.setClickupAuto(false);
  await drain();
  await store.setClickupAuto(true);
  await drain();
  assert.equal(w.tasks.length, 0);
});

await test("manual: envia, ignora repetido e permite forçar", async () => {
  w.orders.set("1", order(1));
  assert.equal((await manual([1])).created, 1);
  assert.equal((await manual([1])).skipped, 1);
  assert.equal((await manual([1], true)).created, 1);
  assert.equal(w.tasks.length, 2);
});

await test("manual com tarefa criada e sem marcação: só marca", async () => {
  w.orders.set("1", order(1));
  w.failMark = true;
  assert.equal((await manual([1])).created, 1);
  w.failMark = false;
  assert.equal((await manual([1])).created, 0);
  assert.equal(w.tasks.length, 1);
  assert.ok(w.orders.get("1").clickup);
});

await test("limite de tarefas por ciclo", async () => {
  await store.setClickupAuto(true);
  for (let i = 1; i <= AUTO_CREATE_LIMIT + 3; i++) await recorded(i);
  const r = await drain();
  assert.equal(r.created, AUTO_CREATE_LIMIT);
  assert.equal(r.more, true);
  await drain();
  assert.equal(w.tasks.length, AUTO_CREATE_LIMIT + 3);
});

console.log(`${passed} teste(s) ok`);
