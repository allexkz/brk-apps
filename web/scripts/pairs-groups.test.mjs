// Testes dos pares por GRUPOS de coleções: montagem/validação dos metafields (tela),
// leitura da config antiga, e tags do webhook orders/create. Sem rede (admin simulado).
// Uso: node scripts/pairs-groups.test.mjs
import assert from "node:assert/strict";
import {
  MAX_CONFIG_BYTES,
  activeGroups,
  assignGroup,
  buildPairsGroupsMetafields,
  pairsCampaignFromSaved,
  pairsGroupsCollectionIds,
} from "../app/pairs-groups.js";
import { campaignsFromNodes, collectDiscountTags, tagsForCampaigns } from "../app/order-tags.server.js";

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FALHOU  ${name}\n${e.stack}`);
    process.exitCode = 1;
  }
}

const C = (n) => `gid://shopify/Collection/${n}`;
const coll = (n) => ({ id: C(n), title: `Coleção ${n}`, image: `https://cdn/x${n}.jpg` });
const CALCAS = { id: "calc", name: "Calças", collections: [coll(1)], percentage: "15", enabled: true, orderTags: ["pares-calca"] };
const UV = { id: "uv50", name: "Camisas UV50", collections: [coll(2), coll(3)], percentage: "20", enabled: true, orderTags: ["pares-uv"] };

// ── Montagem e validação ──

await test("monta config da function (gN + grupos) e o metafield da tela separados", () => {
  const r = buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, UV] });
  assert.equal(r.error, undefined);
  const config = JSON.parse(r.config);
  assert.deepEqual(config, {
    enabled: true,
    mode: "pairs-groups",
    groups: [
      { id: "calc", percentage: 15, applyTo: "second", enabled: true, orderTags: ["pares-calca"] },
      { id: "uv50", percentage: 20, applyTo: "second", enabled: true, orderTags: ["pares-uv"] },
    ],
    g0: [C(1)],
    g1: [C(2), C(3)],
  });
  // título e imagem NÃO vão para o metafield que a function lê
  assert.doesNotMatch(r.config, /Coleção|cdn/);
  const ui = JSON.parse(r.ui);
  assert.equal(ui.groups[1].name, "Camisas UV50");
  assert.deepEqual(ui.groups[1].collections[0], coll(2));
});

await test("validações: grupos, coleções e %", () => {
  const err = (groups) => buildPairsGroupsMetafields({ enabled: true, groups }).error;
  assert.match(err([]), /pelo menos um grupo/);
  assert.match(err(Array.from({ length: 7 }, () => CALCAS)), /No máximo 6 grupos/);
  assert.match(err([{ ...CALCAS, collections: [] }]), /^Calças: selecione/);
  for (const p of ["0", "101", "abc", "", "12.5"]) assert.match(err([{ ...CALCAS, percentage: p }]), /entre 1 e 100/, p);
  const many = Array.from({ length: 101 }, (_, i) => coll(i + 1));
  assert.match(err([{ ...CALCAS, collections: many }]), /no máximo 100 coleções/);
  // coleção repetida no mesmo grupo conta uma vez
  const dup = buildPairsGroupsMetafields({ enabled: true, groups: [{ ...CALCAS, collections: [coll(1), coll(1)] }] });
  assert.deepEqual(JSON.parse(dup.config).g0, [C(1)]);
});

await test("bloqueia config acima do limite que a Shopify entrega à function", () => {
  const big = (g) => ({ ...CALCAS, id: `g${g}`, collections: Array.from({ length: 60 }, (_, i) => coll(1000000000000 + g * 100 + i)) });
  const r = buildPairsGroupsMetafields({ enabled: true, groups: [0, 1, 2, 3].map(big) });
  assert.match(r.error, /grande demais/);
  // 2 grupos de 60 coleções cabem
  const ok = buildPairsGroupsMetafields({ enabled: true, groups: [0, 1].map(big) });
  assert.equal(ok.error, undefined);
  assert.ok(new TextEncoder().encode(ok.config).length <= MAX_CONFIG_BYTES);
});

// ── Leitura do que está salvo ──

await test("config antiga (uma % e uma lista) vira o Grupo 1 com as mesmas coleções, % e tags", () => {
  const legacy = { enabled: false, percentage: 25, collectionIds: [C(1), C(2)], collections: [coll(1), coll(2)], orderTags: ["promo"] };
  const s = pairsCampaignFromSaved(legacy, null);
  assert.equal(s.enabled, false);
  assert.equal(s.groups.length, 1);
  assert.equal(s.groups[0].name, "Grupo 1");
  assert.deepEqual(s.groups[0].collections, [coll(1), coll(2)]);
  assert.equal(s.groups[0].percentage, "25");
  assert.deepEqual(s.groups[0].orderTags, ["promo"]);
  // regra antiga (% nas duas peças): a tela avisa antes de salvar na regra nova
  assert.equal(s.groups[0].legacyBoth, true);
  // sem percentage salva → 20 (o padrão da function)
  assert.equal(pairsCampaignFromSaved({ enabled: true, collectionIds: [C(1)] }).groups[0].percentage, "20");
  assert.deepEqual(pairsCampaignFromSaved(null, null), { enabled: true, groups: [] });
});

await test("ida e volta: salvar e reabrir a tela devolve os mesmos grupos", () => {
  const r = buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, { ...UV, enabled: false }] });
  const s = pairsCampaignFromSaved(JSON.parse(r.config), JSON.parse(r.ui));
  assert.equal(s.enabled, true);
  assert.deepEqual(s.groups, [
    { ...CALCAS, legacyBoth: false },
    { ...UV, enabled: false, legacyBoth: false },
  ]);
});

await test("grupo salvo antes da regra da 2ª peça (sem applyTo) é marcado como regra antiga", () => {
  const cfg = JSON.parse(buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS] }).config);
  delete cfg.groups[0].applyTo;
  assert.equal(pairsCampaignFromSaved(cfg, null).groups[0].legacyBoth, true);
});

// ── Regra de grupo (igual à function) ──

await test("produto em mais de um grupo vai para o de MAIOR %; empate fica com o primeiro; grupo desligado não conta", () => {
  const cfg = JSON.parse(buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, UV] }).config);
  const groups = activeGroups(cfg);
  assert.equal(assignGroup(new Set([C(1), C(2)]), groups), 1); // 20% > 15%
  assert.equal(assignGroup(new Set([C(1)]), groups), 0);
  assert.equal(assignGroup(new Set([C(9)]), groups), -1);
  const tie = activeGroups(JSON.parse(buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, { ...UV, percentage: "15" }] }).config));
  assert.equal(assignGroup(new Set([C(1), C(2)]), tie), 0);
  const off = activeGroups(JSON.parse(buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, { ...UV, enabled: false }] }).config));
  assert.equal(off.length, 1);
  assert.equal(assignGroup(new Set([C(2)]), off), -1);
  assert.deepEqual(pairsGroupsCollectionIds(cfg).sort(), [C(1), C(2), C(3)]);
});

// ── Webhook: tags por grupo ──

const line = (product_id, quantity) => ({ product_id, quantity, price: "100.00", total_discount: "0.00", variant_id: product_id * 10, properties: [] });
const order = (lines) => ({ id: 777, name: "#777", created_at: "2026-11-18T12:00:00Z", line_items: lines });
const P = (n) => `gid://shopify/Product/${n}`;
// produto 1: calça; 2: camisa UV50; 3: calça UV50 (nos dois grupos); 4: fora
const prodColls = new Map([
  [P(1), new Set([C(1)])],
  [P(2), new Set([C(2)])],
  [P(3), new Set([C(1), C(3)])],
  [P(4), new Set()],
]);
const groupsCfg = JSON.parse(buildPairsGroupsMetafields({ enabled: true, groups: [CALCAS, UV] }).config);
const camp = { kind: "pairs", config: groupsCfg, tags: [] };

await test("tags: par só dentro do grupo; 1 calça + 1 camisa não marca nada", () => {
  const t = (lines) => tagsForCampaigns(order(lines), [camp], prodColls).sort();
  assert.deepEqual(t([line(1, 1), line(2, 1)]), []);
  assert.deepEqual(t([line(1, 2)]), ["pares-calca"]);
  assert.deepEqual(t([line(1, 2), line(2, 2)]), ["pares-calca", "pares-uv"]);
  assert.deepEqual(t([line(4, 5)]), []);
  // calça UV50 conta para o grupo de MAIOR % (UV50): com 1 camisa forma par de UV50, não de calça
  assert.deepEqual(t([line(3, 1), line(2, 1)]), ["pares-uv"]);
  assert.deepEqual(t([line(3, 1), line(1, 1)]), []);
});

await test("campanha com tags só nos grupos é carregada; pertinência consulta as coleções de todos os grupos", async () => {
  const node = { discount: { title: "Descontos Personalizados", status: "ACTIVE" }, metafield: { value: JSON.stringify(groupsCfg) } };
  const camps = campaignsFromNodes([node]);
  assert.equal(camps.length, 1);
  assert.equal(camps[0].kind, "pairs");

  const asked = [];
  const admin = {
    graphql: async (q, opts = {}) => {
      if (q.includes("discountNodes")) return new Response(JSON.stringify({ data: { discountNodes: { nodes: [node] } } }));
      for (const m of q.matchAll(/inCollection\(id: "([^"]+)"\)/g)) asked.push(m[1]);
      const ids = opts.variables.ids;
      return new Response(JSON.stringify({
        data: { nodes: ids.map((id) => ({ id, ...Object.fromEntries(asked.map((c, i) => [`c${i}`, prodColls.get(id)?.has(c) ?? false])) })) },
      }));
    },
  };
  assert.deepEqual(await collectDiscountTags(admin, order([line(2, 1), line(3, 1)])), ["pares-uv"]);
  assert.deepEqual(asked.sort(), [C(1), C(2), C(3)]);
});

console.log(`\n${passed} testes ok`);
