// Testes do BRK Upsell: regras puras (upsell-shared.js), a config da discount lida pela
// function de verdade (extensions/brk-upsell-discount) e a resolução de produtos com um
// admin falso. Uso: node scripts/upsell.test.mjs
import {
  normalizeCampaign,
  validateCampaign,
  matchTitle,
  titleSearchQuery,
  sortResolved,
  buildStorefront,
  buildDiscountConfig,
  upsellRowsFromOrder,
  orderHasUpsellLines,
  discountSummary,
} from "../app/upsell-shared.js";
import { resolveProducts } from "../app/upsell.server.js";
import { cartLinesDiscountsGenerateRun } from "../../extensions/brk-upsell-discount/src/cart_lines_discounts_generate_run.js";

let fails = 0;
let passes = 0;
function ok(cond, name) {
  if (cond) passes++;
  else {
    fails++;
    console.log("FAIL", name);
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const camp = (over = {}) =>
  normalizeCampaign({
    id: "ups_1_a",
    name: "Óculos",
    priority: 1,
    source: { type: "title", title: { op: "starts", value: "Óculos" } },
    conditions: { collections: [{ id: "gid://shopify/Collection/500", title: "Camisas" }], tags: ["Pesca"], metafields: [{ namespace: "custom", key: "tipo", value: "Camisa" }] },
    discount: { type: "percent", value: "15", label: "Upsell 15%", maxQty: 1 },
    resolved: { at: "2026-11-13T00:00:00Z", total: 2, products: [{ id: "900", handle: "oculos-a", title: "Óculos A" }, { id: "901", handle: "oculos-b", title: "Óculos B" }] },
    createdAt: "2026-11-01T00:00:00Z",
    ...over,
  });

// ── normalize / validate ──
{
  const c = camp();
  ok(c.conditions.collections[0].id === "500", "gid de coleção vira id numérico");
  ok(c.discount.value === 15, "valor do desconto vira número");
  ok(validateCampaign(c).length === 0, "campanha completa é válida");
  const bad = normalizeCampaign({ name: "", source: { type: "tags", tags: [] }, conditions: {}, placements: { minicart: false, cart: false }, discount: { type: "fixed", value: 0 } });
  ok(validateCampaign(bad).length === 5, "campanha vazia acusa 5 erros");
  ok(normalizeCampaign({ discount: { type: "percent", value: 250 } }).discount.value === 100, "porcentagem limitada a 100");
  ok(normalizeCampaign({ maxShown: 99 }).maxShown === 8, "maxShown limitado a 8");
  ok(eq(normalizeCampaign({ source: { tags: "a, b ,a" } }).source.tags, ["a", "b"]), "tags de texto sem repetição");
}

// ── título ──
ok(matchTitle("starts", "Óculos", "oculos de sol polarizado"), "começa com ignora acento/caixa");
ok(!matchTitle("starts", "Óculos", "Capa para óculos"), "começa com não casa no meio");
ok(matchTitle("contains", "óculos", "Capa para Óculos"), "contém casa no meio");
ok(matchTitle("equals", "boné", "BONE"), "igual a ignora acento");
ok(titleSearchQuery("Óculos de sol") === "title:Óculos*", "busca usa a 1ª palavra com prefixo");
ok(titleSearchQuery(' "x" ') === "title:x*", "busca remove caracteres especiais");

// ── ordenação ──
{
  const list = [
    { id: "1", title: "B", createdAt: "2026-01-01", totalInventory: 0, tracksInventory: true },
    { id: "2", title: "a", createdAt: "2026-03-01", totalInventory: 5, tracksInventory: true },
    { id: "3", title: "C", createdAt: "2026-02-01", totalInventory: 9, tracksInventory: false },
  ];
  ok(eq(sortResolved(list, "newest").map((p) => p.id), ["2", "3", "1"]), "mais recentes, esgotado no fim");
  ok(eq(sortResolved(list, "title").map((p) => p.id), ["2", "3", "1"]), "título A-Z, esgotado no fim");
  ok(eq(sortResolved(list, "stock").map((p) => p.id), ["3", "2", "1"]), "maior estoque primeiro");
}

// ── vitrine ──
{
  const live = buildStorefront([
    camp(),
    camp({ id: "ups_2_b", name: "Pausada", enabled: false }),
    camp({ id: "ups_3_c", name: "Sem produtos", resolved: { products: [] } }),
    camp({ id: "ups_4_d", name: "Alta", priority: 9, conditions: { always: true }, placements: { minicart: true, cart: false } }),
  ]);
  ok(eq(live.c.map((x) => x.id), ["ups_4_d", "ups_1_a"]), "vitrine: só ativas com produtos, por prioridade");
  const a = live.c[1];
  ok(a.cc === ",500," && a.cg === "|pesca|" && a.dm === "p" && a.dv === 15, "vitrine: condições e desconto compactos");
  ok(eq(a.h, ["oculos-a", "oculos-b"]), "vitrine: handles");
  ok(live.c[0].cp === 0 && live.c[0].mc === 1 && live.c[0].a === 1, "vitrine: locais e 'qualquer produto'");
}

// ── discount config → function real ──
const COLL = "gid://shopify/Collection/500";
function line(id, pid, { qty = 1, upsell = null, inColl = false, tag = false, m0 = null } = {}) {
  return {
    id: `gid://shopify/CartLine/${id}`,
    quantity: qty,
    upsell: upsell ? { value: upsell } : null,
    merchandise: {
      __typename: "ProductVariant",
      product: {
        id: `gid://shopify/Product/${pid}`,
        inCollections: [{ collectionId: COLL, isMember: inColl }],
        hasTags: [{ tag: "Pesca", hasTag: tag }],
        m0: m0 == null ? null : { jsonValue: m0 },
        m1: null,
        m2: null,
      },
    },
  };
}
const runWith = (cfgValue, lines) =>
  cartLinesDiscountsGenerateRun({ cart: { lines }, discount: { discountClasses: ["PRODUCT"], metafield: { jsonValue: JSON.parse(cfgValue) } } });
{
  const built = buildDiscountConfig([camp(), camp({ id: "ups_5_e", name: "Sem desconto", discount: { type: "none" } })]);
  const cfg = JSON.parse(built.value);
  ok(!built.error && Object.keys(cfg.c).length === 1, "discount: só campanhas com desconto");
  ok(eq(cfg.collectionIds, [COLL]) && eq(cfg.tags, ["Pesca"]), "discount: variables de collections e tags");
  ok(cfg.mf0ns === "custom" && cfg.mf0k === "tipo" && cfg.mf1ns === "brk-upsell" && cfg.mf2k === "none", "discount: slots de metafield sempre preenchidos");

  const viaColl = runWith(built.value, [line(0, 100, { inColl: true }), line(1, 900, { upsell: "ups_1_a", qty: 2 })]);
  const cand = viaColl.operations[0]?.productDiscountsAdd.candidates[0];
  ok(cand && cand.targets[0].cartLine.quantity === 1 && cand.value.percentage.value === 15, "function: gatilho por coleção, limite de 1 unidade");
  ok(runWith(built.value, [line(0, 100, { tag: true }), line(1, 901, { upsell: "ups_1_a" })]).operations.length === 1, "function: gatilho por tag");
  ok(runWith(built.value, [line(0, 100, { m0: "camisa" }), line(1, 901, { upsell: "ups_1_a" })]).operations.length === 1, "function: gatilho por metafield");
  ok(runWith(built.value, [line(0, 100), line(1, 900, { upsell: "ups_1_a" })]).operations.length === 0, "function: sem gatilho não desconta");
  ok(runWith(built.value, [line(0, 100, { inColl: true }), line(1, 555, { upsell: "ups_1_a" })]).operations.length === 0, "function: produto fora da campanha não desconta");
  ok(runWith(built.value, [line(1, 900, { upsell: "ups_1_a", inColl: true })]).operations.length === 0, "function: a própria linha do upsell não é gatilho");
}
{
  // 4 metafields diferentes: o 4º não cabe → campanha passa a valer com qualquer produto + aviso
  const many = camp({ conditions: { metafields: ["a", "b", "c", "d"].map((k) => ({ namespace: "custom", key: k, value: "" })) } });
  const built = buildDiscountConfig([many]);
  ok(JSON.parse(built.value).c.ups_1_a.a === 1 && built.warnings.length === 1, "discount: metafields além de 3 viram 'qualquer produto' com aviso");
  const big = camp({ resolved: { products: Array.from({ length: 40 }, (_, i) => ({ id: String(9000000000000 + i), handle: `p${i}` })) } });
  const many20 = Array.from({ length: 20 }, (_, i) => ({ ...big, id: `ups_big_${i}` }));
  ok(Boolean(buildDiscountConfig(many20).error), "discount: acima de 10 KB vira erro");
  ok(discountSummary({ type: "fixed", value: 20 }).includes("20,00"), "resumo do desconto fixo em reais");
}

// ── pedido → D1 ──
{
  const order = {
    id: 123,
    name: "#1001",
    created_at: "2026-11-13T10:00:00-03:00",
    line_items: [
      { product_id: 1, variant_id: 11, quantity: 1, price: "100.00", properties: [] },
      { product_id: 900, variant_id: 9001, quantity: 2, price: "50.00", properties: [{ name: "_brk_upsell", value: "ups_1_a" }], discount_allocations: [{ amount: "7.50" }] },
    ],
  };
  ok(orderHasUpsellLines(order), "pedido com linha de upsell");
  const rows = upsellRowsFromOrder(order);
  ok(rows.length === 1 && rows[0].campaignId === "ups_1_a" && rows[0].grossCents === 10000 && rows[0].discountCents === 750 && rows[0].netCents === 9250, "rows do D1: bruto, desconto e líquido");
  ok(!orderHasUpsellLines({ line_items: [{ properties: [{ name: "_brk_bundle", value: "x" }] }] }), "pedido sem upsell");
}

// ── resolução com admin falso ──
{
  const node = (id, title, extra = {}) => ({
    id: `gid://shopify/Product/${id}`,
    handle: `h${id}`,
    title,
    status: "ACTIVE",
    createdAt: `2026-01-0${id % 9}T00:00:00Z`,
    totalInventory: 3,
    tracksInventory: true,
    featuredMedia: null,
    ...extra,
  });
  const queries = [];
  const admin = {
    graphql: async (q, opts) => {
      queries.push(opts?.variables?.q);
      const nodes = [node(1, "Óculos Polarizado"), node(2, "Capa de Óculos"), node(3, "Oculos Infantil", { status: "DRAFT" }), node(4, "óculos esportivo")];
      return { json: async () => ({ data: { products: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } }) };
    },
  };
  const r = await resolveProducts(admin, camp());
  ok(eq(r.products.map((p) => p.id), ["1", "4"]), "resolução por título: começa com, só ativos, sem repetir");
  ok(queries.includes("title:Óculos*") && queries.includes("title:Oculos*"), "resolução busca com e sem acento");
}

console.log(`${passes} ok, ${fails} falha(s)`);
process.exit(fails ? 1 : 0);
