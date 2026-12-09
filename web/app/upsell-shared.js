// BRK Upsell — regras puras (sem imports), usadas pela rota admin, pelo webhook e pelos
// testes (scripts/upsell.test.mjs).
//
// Uma campanha (fonte da verdade: 1 metaobject `$app:brk_upsell` por campanha) gera:
//   - a vitrine: shop metafield `brk_upsell.live` (lido por snippets/brk-upsell.liquid do
//     tema), só com as campanhas ativas e os produtos já resolvidos (handles);
//   - o desconto: metafield `brk-upsell/config` da automatic discount "BRK Upsell"
//     (lido pela function extensions/brk-upsell-discount).
// O produto entra no carrinho com a property `_brk_upsell` = id da campanha; o webhook
// orders/create grava as vendas dessas linhas no D1 (tabela upsell_sales).

export const LINE_PROP = "_brk_upsell";
export const MAX_RESOLVED = 40; // produtos guardados por campanha (o tema mostra até `maxShown`)
export const MAX_SHOWN = 8;
export const FN_LIST_MAX = 100; // limite de itens de lista nas variables do input query
export const FN_MF_SLOTS = 3; // metafields de condição que a function consegue checar
export const DISCOUNT_MAX_BYTES = 10000; // a function não recebe metafield > 10.000 bytes

export const SOURCE_TYPES = [
  { value: "products", label: "Produtos específicos" },
  { value: "collections", label: "Coleções" },
  { value: "tags", label: "Tags" },
  { value: "metafield", label: "Metafield" },
  { value: "title", label: "Título do produto" },
];

export const TITLE_OPS = [
  { value: "starts", label: "Começa com" },
  { value: "contains", label: "Contém" },
  { value: "equals", label: "É igual a" },
];

export const SORTS = [
  { value: "default", label: "Ordem da fonte" },
  { value: "newest", label: "Mais recentes primeiro" },
  { value: "stock", label: "Maior estoque primeiro" },
  { value: "title", label: "Título (A–Z)" },
];

export function newCampaignId(now = Date.now()) {
  return `ups_${now}_${Math.random().toString(36).slice(2, 7)}`;
}

export function emptyCampaign() {
  return {
    id: "",
    name: "",
    enabled: true,
    priority: 0,
    title: "Aproveite e leve também",
    description: "Ofertas especiais para completar o seu pedido.",
    buttonText: "Adicionar",
    placements: { minicart: true, cart: true },
    maxShown: 4,
    source: {
      type: "title",
      products: [],
      collections: [],
      tags: [],
      metafield: { namespace: "", key: "", value: "" },
      title: { op: "starts", value: "" },
      sort: "default",
    },
    conditions: {
      always: false,
      collections: [],
      tags: [],
      metafields: [],
      products: [],
    },
    discount: { type: "percent", value: 10, label: "Oferta do carrinho", maxQty: 1 },
    resolved: { at: null, total: 0, products: [] },
    createdAt: null,
    updatedAt: null,
  };
}

const str = (v, max = 255) => String(v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
const numId = (v) => {
  const s = String(v ?? "");
  const id = s.slice(s.lastIndexOf("/") + 1);
  return /^\d+$/.test(id) ? id : "";
};
const refList = (list) =>
  (Array.isArray(list) ? list : [])
    .map((x) => ({ id: numId(x?.id ?? x), title: str(x?.title ?? ""), handle: str(x?.handle ?? "") }))
    .filter((x, i, all) => x.id && all.findIndex((y) => y.id === x.id) === i);
const tagList = (list) =>
  [...new Set((Array.isArray(list) ? list : String(list || "").split(",")).map((t) => str(t, 255)).filter(Boolean))];
const mf = (m) => ({ namespace: str(m?.namespace, 64), key: str(m?.key, 64), value: str(m?.value, 255) });

// Campanha vinda do formulário/registro → formato canônico (tudo validado e com defaults).
export function normalizeCampaign(input) {
  const base = emptyCampaign();
  const c = input && typeof input === "object" ? input : {};
  const s = c.source || {};
  const k = c.conditions || {};
  const d = c.discount || {};
  const dType = ["none", "percent", "fixed"].includes(d.type) ? d.type : "none";
  let dValue = Number(String(d.value ?? "").replace(",", "."));
  if (!Number.isFinite(dValue) || dValue < 0) dValue = 0;
  if (dType === "percent") dValue = Math.min(dValue, 100);
  const maxQty = Math.max(0, Math.trunc(Number(d.maxQty ?? 1)));
  return {
    ...base,
    id: str(c.id, 64),
    name: str(c.name, 120),
    enabled: c.enabled !== false,
    priority: Math.max(-999, Math.min(999, Math.trunc(Number(c.priority) || 0))),
    title: str(c.title ?? base.title, 120),
    description: str(c.description ?? base.description, 240),
    buttonText: str(c.buttonText, 40) || base.buttonText,
    placements: {
      minicart: c.placements?.minicart !== false,
      cart: c.placements?.cart !== false,
    },
    maxShown: Math.max(1, Math.min(MAX_SHOWN, Math.trunc(Number(c.maxShown) || base.maxShown))),
    source: {
      type: SOURCE_TYPES.some((t) => t.value === s.type) ? s.type : base.source.type,
      products: refList(s.products),
      collections: refList(s.collections),
      tags: tagList(s.tags),
      metafield: mf(s.metafield),
      title: {
        op: TITLE_OPS.some((o) => o.value === s.title?.op) ? s.title.op : "starts",
        value: str(s.title?.value, 120),
      },
      sort: SORTS.some((o) => o.value === s.sort) ? s.sort : "default",
    },
    conditions: {
      always: Boolean(k.always),
      collections: refList(k.collections),
      tags: tagList(k.tags),
      metafields: (Array.isArray(k.metafields) ? k.metafields : []).map(mf).filter((m) => m.namespace && m.key),
      products: refList(k.products),
    },
    discount: {
      type: dType,
      value: Math.round(dValue * 100) / 100,
      label: str(d.label, 60) || base.discount.label,
      maxQty,
    },
    resolved: {
      at: c.resolved?.at || null,
      total: Number(c.resolved?.total) || 0,
      products: (Array.isArray(c.resolved?.products) ? c.resolved.products : [])
        .map((p) => ({ id: numId(p.id), handle: str(p.handle), title: str(p.title), image: str(p.image, 500) }))
        .filter((p) => p.id && p.handle)
        .slice(0, MAX_RESOLVED),
    },
    createdAt: c.createdAt || null,
    updatedAt: c.updatedAt || null,
  };
}

// Erros que impedem salvar (mensagens para o admin).
export function validateCampaign(c) {
  const errors = [];
  if (!c.name) errors.push("Dê um nome para a campanha.");
  const s = c.source;
  if (s.type === "products" && !s.products.length) errors.push("Escolha ao menos um produto de upsell.");
  if (s.type === "collections" && !s.collections.length) errors.push("Escolha ao menos uma coleção de upsell.");
  if (s.type === "tags" && !s.tags.length) errors.push("Informe ao menos uma tag para os produtos de upsell.");
  if (s.type === "metafield" && (!s.metafield.namespace || !s.metafield.key || !s.metafield.value)) {
    errors.push("Informe namespace, chave e valor do metafield dos produtos de upsell.");
  }
  if (s.type === "title" && !s.title.value) errors.push("Informe o texto do título dos produtos de upsell.");
  const k = c.conditions;
  if (!k.always && !k.collections.length && !k.tags.length && !k.metafields.length && !k.products.length) {
    errors.push("Defina quando a campanha aparece (ou marque “Qualquer produto no carrinho”).");
  }
  if (!c.placements.minicart && !c.placements.cart) errors.push("Escolha onde a seção aparece (minicart e/ou página do carrinho).");
  if (c.discount.type !== "none" && !(c.discount.value > 0)) errors.push("Informe o valor do desconto.");
  return errors;
}

// ── Busca de produtos por título ──

export function normalizeText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matchTitle(op, wanted, title) {
  const w = normalizeText(wanted);
  const t = normalizeText(title);
  if (!w) return false;
  if (op === "equals") return t === w;
  if (op === "contains") return t.includes(w);
  return t.startsWith(w);
}

// Termo da busca na Admin API (o filtro exato é feito por matchTitle depois).
export function titleSearchQuery(wanted) {
  const first = String(wanted || "").trim().split(/\s+/)[0] || "";
  const clean = first.replace(/["'\\:()*]/g, "");
  return clean ? `title:${clean}*` : "";
}

// Ordena os produtos resolvidos. Com estoque controlado e zerado vão para o fim.
export function sortResolved(products, sort) {
  const list = [...products];
  if (sort === "newest") list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  else if (sort === "stock") list.sort((a, b) => (Number(b.totalInventory) || 0) - (Number(a.totalInventory) || 0));
  else if (sort === "title") list.sort((a, b) => normalizeText(a.title).localeCompare(normalizeText(b.title)));
  const soldOut = (p) => p.tracksInventory && (Number(p.totalInventory) || 0) <= 0;
  return [...list.filter((p) => !soldOut(p)), ...list.filter(soldOut)];
}

// ── Vitrine (shop metafield `brk_upsell.live`) ──
//
// { v, c: [{ id, n, t, d, b, mx, mc, cp, dm, dv, a, cc, cg, cm, ci, h }] } — campanhas ativas,
// já na ordem de prioridade (a primeira que casar com o carrinho é a exibida).
//   mc/cp: aparece no minicart / na página do carrinho (1/0)
//   dm/dv: desconto ("p" %, "f" valor fixo, "" nenhum) e valor
//   a: qualquer produto do carrinho dispara; cc: ",id,id," (collections); cg: "|tag|" (minúsculas);
//   ci: ",id," (produtos); cm: [{ n, k, v }] (metafields); h: handles dos produtos de upsell.
export function sortCampaigns(campaigns) {
  return [...campaigns].sort(
    (a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
  );
}

export function buildStorefront(campaigns) {
  const c = [];
  for (const camp of sortCampaigns(campaigns)) {
    if (!camp.enabled || !camp.resolved.products.length) continue;
    const k = camp.conditions;
    const d = camp.discount;
    c.push({
      id: camp.id,
      n: camp.name,
      t: camp.title,
      d: camp.description,
      b: camp.buttonText,
      mx: camp.maxShown,
      mc: camp.placements.minicart ? 1 : 0,
      cp: camp.placements.cart ? 1 : 0,
      dm: d.type === "percent" ? "p" : d.type === "fixed" ? "f" : "",
      dv: d.type === "none" ? 0 : d.value,
      a: k.always ? 1 : 0,
      cc: k.collections.length ? `,${k.collections.map((x) => x.id).join(",")},` : "",
      cg: k.tags.length ? `|${k.tags.map((t) => t.toLowerCase()).join("|")}|` : "",
      ci: k.products.length ? `,${k.products.map((x) => x.id).join(",")},` : "",
      cm: k.metafields.map((m) => ({ n: m.namespace, k: m.key, v: m.value })),
      h: camp.resolved.products.map((p) => p.handle),
    });
  }
  return { v: 1, c };
}

// ── Desconto (metafield `brk-upsell/config` da discount) ──
//
// Só campanhas ativas com desconto. Os metafields das condições ocupam os slots m0..m2 do
// input query; collections/tags viram as variables $collectionIds/$tags. O que não couber
// (mais de 3 metafields, listas > 100) deixa de ser validado no checkout: a campanha passa
// a valer com qualquer produto no carrinho (`a`) e o admin recebe um aviso.
export function buildDiscountConfig(campaigns) {
  const active = sortCampaigns(campaigns).filter((c) => c.enabled && c.discount.type !== "none" && c.discount.value > 0 && c.resolved.products.length);
  const warnings = [];
  const colls = new Set();
  const tags = new Set();
  const slots = [];
  for (const c of active) {
    for (const x of c.conditions.collections) colls.add(`gid://shopify/Collection/${x.id}`);
    for (const t of c.conditions.tags) tags.add(t);
    for (const m of c.conditions.metafields) {
      const key = `${m.namespace}.${m.key}`;
      if (!slots.includes(key) && slots.length < FN_MF_SLOTS) slots.push(key);
    }
  }
  const checkColl = colls.size <= FN_LIST_MAX;
  const checkTags = tags.size <= FN_LIST_MAX;
  if (!checkColl) warnings.push(`Mais de ${FN_LIST_MAX} coleções nas condições das campanhas ativas: o checkout não valida a coleção do produto do carrinho.`);
  if (!checkTags) warnings.push(`Mais de ${FN_LIST_MAX} tags nas condições das campanhas ativas: o checkout não valida a tag do produto do carrinho.`);

  const map = {};
  for (const c of active) {
    const k = c.conditions;
    const e = {
      m: c.discount.type === "percent" ? "p" : "f",
      v: c.discount.value,
      q: c.discount.maxQty,
      l: c.discount.label,
      p: c.resolved.products.map((p) => Number(p.id)),
    };
    let unchecked = false;
    if (k.always) e.a = 1;
    if (k.products.length) e.cp = k.products.map((x) => Number(x.id));
    if (k.collections.length) {
      if (checkColl) e.cc = k.collections.map((x) => Number(x.id));
      else unchecked = true;
    }
    if (k.tags.length) {
      if (checkTags) e.cg = k.tags;
      else unchecked = true;
    }
    const cm = [];
    for (const m of k.metafields) {
      const slot = slots.indexOf(`${m.namespace}.${m.key}`);
      if (slot < 0) unchecked = true;
      else cm.push([slot, m.value]);
    }
    if (cm.length) e.cm = cm;
    if (unchecked && !e.a) {
      e.a = 1;
      warnings.push(`“${c.name}”: parte das condições não cabe na validação do checkout (máx. ${FN_MF_SLOTS} metafields diferentes / ${FN_LIST_MAX} coleções ou tags). O desconto vale com qualquer produto no carrinho.`);
    }
    map[c.id] = e;
  }

  const cfg = {
    v: 1,
    collectionIds: checkColl ? [...colls] : [],
    tags: checkTags ? [...tags] : [],
  };
  for (let i = 0; i < FN_MF_SLOTS; i++) {
    const [ns, ...rest] = (slots[i] || "brk-upsell.none").split(".");
    cfg[`mf${i}ns`] = ns;
    cfg[`mf${i}k`] = rest.join(".");
  }
  cfg.c = map;
  const value = JSON.stringify(cfg);
  if (byteLength(value) > DISCOUNT_MAX_BYTES) {
    return { error: "A configuração de desconto das campanhas passou de 10 KB (limite da Shopify Function). Reduza campanhas ativas com desconto ou a quantidade de produtos por campanha." };
  }
  return { value, warnings, active: active.length };
}

export function byteLength(s) {
  return new TextEncoder().encode(String(s)).length;
}

// ── Vendas (webhook orders/create) ──

const cents = (v) => Math.round(Number(v || 0) * 100);

function propOf(li, name) {
  const props = li.properties || [];
  if (Array.isArray(props)) {
    const p = props.find((x) => x && x.name === name);
    return p && p.value ? String(p.value) : null;
  }
  return props[name] ? String(props[name]) : null;
}

export function orderHasUpsellLines(order) {
  return (order?.line_items || []).some((li) => propOf(li, LINE_PROP));
}

// Linhas de upsell do pedido (payload REST) → rows do D1.
export function upsellRowsFromOrder(order) {
  const rows = [];
  for (const li of order?.line_items || []) {
    const campaignId = propOf(li, LINE_PROP);
    if (!campaignId) continue;
    const qty = Number(li.quantity || 1);
    const grossCents = cents(li.price) * qty;
    const allocs = Array.isArray(li.discount_allocations) ? li.discount_allocations : null;
    const discountCents = allocs ? allocs.reduce((n, a) => n + cents(a.amount), 0) : cents(li.total_discount);
    rows.push({
      campaignId,
      orderId: String(order.id),
      orderName: order.name || null,
      productId: li.product_id != null ? String(li.product_id) : null,
      variantId: li.variant_id != null ? String(li.variant_id) : null,
      quantity: qty,
      grossCents,
      discountCents,
      netCents: Math.max(0, grossCents - discountCents),
      createdAt: order.created_at || new Date().toISOString(),
    });
  }
  return rows;
}

// ── Textos do painel ──

// Sufixo dos eventos do Clarity da campanha (mesma conta do tema: `n | handleize | replace: '-', '_'`).
export function claritySlug(name) {
  return normalizeText(name)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-/g, "_")
    .slice(0, 40);
}

export function formatMoney(centsValue) {
  return (Number(centsValue || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function discountSummary(d) {
  if (!d || d.type === "none" || !(d.value > 0)) return "Sem desconto";
  if (d.type === "percent") return `${String(d.value).replace(".", ",")}% OFF`;
  return `${formatMoney(Math.round(d.value * 100))} OFF`;
}

export function sourceSummary(s) {
  const n = (list) => list.length;
  switch (s?.type) {
    case "products":
      return `${n(s.products)} produto(s) escolhido(s)`;
    case "collections":
      return `Coleções: ${s.collections.map((x) => x.title || x.id).join(", ")}`;
    case "tags":
      return `Tags: ${s.tags.join(", ")}`;
    case "metafield":
      return `Metafield ${s.metafield.namespace}.${s.metafield.key} = ${s.metafield.value}`;
    case "title": {
      const op = TITLE_OPS.find((o) => o.value === s.title.op)?.label || "";
      return `Título ${op.toLowerCase()} “${s.title.value}”`;
    }
    default:
      return "—";
  }
}

export function conditionSummary(k) {
  if (!k) return "—";
  if (k.always) return "Qualquer produto no carrinho";
  const parts = [];
  if (k.collections.length) parts.push(`coleções: ${k.collections.map((x) => x.title || x.id).join(", ")}`);
  if (k.tags.length) parts.push(`tags: ${k.tags.join(", ")}`);
  if (k.metafields.length) parts.push(`metafields: ${k.metafields.map((m) => `${m.namespace}.${m.key}${m.value ? `=${m.value}` : ""}`).join(", ")}`);
  if (k.products.length) parts.push(`${k.products.length} produto(s)`);
  return parts.length ? `Carrinho com ${parts.join(" ou ")}` : "—";
}
