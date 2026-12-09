// BRK Upsell — acesso à Shopify (metaobjects, produtos, vitrine, discount) e ao D1.
// As regras puras ficam em upsell-shared.js.

import {
  MAX_RESOLVED,
  buildDiscountConfig,
  buildStorefront,
  matchTitle,
  normalizeCampaign,
  sortResolved,
  titleSearchQuery,
} from "./upsell-shared.js";

export const MO_TYPE = "$app:brk_upsell";
export const LIVE_NS = "brk_upsell";
export const LIVE_KEY = "live";
export const DISCOUNT_NS = "brk-upsell";
export const DISCOUNT_KEY = "config";
export const DISCOUNT_TITLE = "BRK Upsell";
const FN_TITLE = "BRK Upsell Desconto";
const FN_HANDLE = "brk-upsell-discount";

async function gql(admin, query, variables) {
  const res = await admin.graphql(query, variables ? { variables } : undefined);
  const data = await res.json();
  if (data.errors?.length) throw new Error(data.errors.map((e) => e.message).join("; "));
  return data.data;
}

export function campaignHandle(id) {
  return String(id || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// ── Campanhas (metaobjects) ──

export async function listCampaigns(admin) {
  const out = [];
  let after = null;
  do {
    const data = await gql(
      admin,
      `query($after: String) {
        metaobjects(type: "${MO_TYPE}", first: 100, after: $after) {
          nodes { id fields { key value } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after }
    );
    for (const n of data.metaobjects.nodes) {
      const f = Object.fromEntries(n.fields.map((x) => [x.key, x.value]));
      try {
        const c = normalizeCampaign(JSON.parse(f.data || "{}"));
        if (c.id) out.push({ ...c, metaobjectId: n.id });
      } catch {
        // registro corrompido: ignora (não derruba o painel)
      }
    }
    after = data.metaobjects.pageInfo.hasNextPage ? data.metaobjects.pageInfo.endCursor : null;
  } while (after);
  return out;
}

export async function getCampaign(admin, id) {
  const data = await gql(
    admin,
    `query($h: MetaobjectHandleInput!) { metaobjectByHandle(handle: $h) { id fields { key value } } }`,
    { h: { type: MO_TYPE, handle: campaignHandle(id) } }
  );
  const n = data.metaobjectByHandle;
  if (!n) return null;
  const f = Object.fromEntries(n.fields.map((x) => [x.key, x.value]));
  return { ...normalizeCampaign(JSON.parse(f.data || "{}")), metaobjectId: n.id };
}

export async function upsertCampaign(admin, campaign) {
  const { metaobjectId, ...c } = campaign;
  const data = await gql(
    admin,
    `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) {
      metaobjectUpsert(handle: $h, metaobject: $m) { metaobject { id } userErrors { field message } }
    }`,
    {
      h: { type: MO_TYPE, handle: campaignHandle(c.id) },
      m: {
        fields: [
          { key: "campaign_id", value: c.id },
          { key: "name", value: c.name || c.id },
          { key: "status", value: c.enabled ? "active" : "paused" },
          { key: "priority", value: String(c.priority || 0) },
          { key: "data", value: JSON.stringify(c) },
        ],
      },
    }
  );
  return data.metaobjectUpsert.userErrors.map((e) => e.message);
}

export async function deleteCampaign(admin, metaobjectId) {
  const data = await gql(
    admin,
    `mutation($id: ID!) { metaobjectDelete(id: $id) { deletedId userErrors { field message } } }`,
    { id: metaobjectId }
  );
  return data.metaobjectDelete.userErrors.map((e) => e.message);
}

// ── Resolução dos produtos de upsell ──

const PRODUCT_FIELDS = `id handle title status createdAt totalInventory tracksInventory featuredMedia { preview { image { url(transform: { maxWidth: 160 }) } } }`;

function toResolved(p) {
  return {
    id: p.id.split("/").pop(),
    handle: p.handle,
    title: p.title,
    image: p.featuredMedia?.preview?.image?.url || "",
    status: p.status,
    createdAt: p.createdAt,
    totalInventory: p.totalInventory,
    tracksInventory: p.tracksInventory,
  };
}

async function searchProducts(admin, query, pages = 1) {
  const out = [];
  let after = null;
  for (let i = 0; i < pages; i++) {
    const data = await gql(
      admin,
      `query($q: String!, $after: String) {
        products(first: 250, query: $q, after: $after) {
          nodes { ${PRODUCT_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { q: query, after }
    );
    out.push(...data.products.nodes.map(toResolved));
    if (!data.products.pageInfo.hasNextPage) break;
    after = data.products.pageInfo.endCursor;
  }
  return out;
}

const quote = (v) => `"${String(v).replace(/["\\]/g, "")}"`;

// Produtos de upsell da campanha (só ATIVOS), na ordem escolhida, até MAX_RESOLVED.
export async function resolveProducts(admin, campaign) {
  const s = campaign.source;
  let found = [];
  if (s.type === "products") {
    const ids = s.products.map((p) => `gid://shopify/Product/${p.id}`);
    for (let i = 0; i < ids.length; i += 100) {
      const data = await gql(admin, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${PRODUCT_FIELDS} } } }`, { ids: ids.slice(i, i + 100) });
      found.push(...data.nodes.filter((n) => n?.id).map(toResolved));
    }
  } else if (s.type === "collections") {
    for (const c of s.collections) {
      const data = await gql(
        admin,
        `query($id: ID!) { collection(id: $id) { products(first: 250) { nodes { ${PRODUCT_FIELDS} } } } }`,
        { id: `gid://shopify/Collection/${c.id}` }
      );
      found.push(...(data.collection?.products.nodes || []).map(toResolved));
    }
  } else if (s.type === "tags") {
    found = await searchProducts(admin, s.tags.map((t) => `tag:${quote(t)}`).join(" OR "), 2);
  } else if (s.type === "metafield") {
    const { namespace, key, value } = s.metafield;
    found = await searchProducts(admin, `metafields.${namespace}.${key}:${quote(value)}`, 2);
  } else if (s.type === "title") {
    const q = titleSearchQuery(s.title.value);
    let list = q ? await searchProducts(admin, q, 4) : [];
    // a busca da Shopify pode tratar acentos de outro jeito: tenta sem acento também
    const plain = titleSearchQuery(s.title.value.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
    if (plain && plain !== q) list = list.concat(await searchProducts(admin, plain, 4));
    found = list.filter((p) => matchTitle(s.title.op, s.title.value, p.title));
  }

  const seen = new Set();
  const unique = found.filter((p) => p.status === "ACTIVE" && !seen.has(p.id) && seen.add(p.id));
  const sorted = sortResolved(unique, s.sort);
  return {
    at: new Date().toISOString(),
    total: sorted.length,
    products: sorted.slice(0, MAX_RESOLVED).map(({ id, handle, title, image }) => ({ id, handle, title, image })),
  };
}

// ── Publicação: vitrine (shop metafield) + automatic discount ──

async function shopId(admin) {
  return (await gql(admin, `query { shop { id } }`)).shop.id;
}

async function findFunction(admin) {
  const data = await gql(admin, `query { shopifyFunctions(first: 100) { nodes { id title apiType } } }`);
  return data.shopifyFunctions.nodes.find((f) => f.apiType === "discount" && (f.title === FN_TITLE || f.title === FN_HANDLE));
}

async function findDiscount(admin) {
  const data = await gql(
    admin,
    `query($q: String!) { discountNodes(first: 10, query: $q) { nodes { id discount { ... on DiscountAutomaticApp { title status } } } } }`,
    { q: `title:'${DISCOUNT_TITLE}'` }
  );
  return data.discountNodes.nodes.find((n) => n.discount?.title === DISCOUNT_TITLE) || null;
}

async function syncDiscount(admin, campaigns) {
  const built = buildDiscountConfig(campaigns);
  if (built.error) return { error: built.error, warnings: [] };
  const warnings = [...built.warnings];

  const existing = await findDiscount(admin);
  if (!existing && built.active === 0) return { warnings }; // nada para descontar ainda

  const fn = await findFunction(admin);
  if (!fn) {
    warnings.push(`A function "${FN_TITLE}" ainda não foi publicada (shopify app deploy): a vitrine já está no ar, mas o desconto ainda não é aplicado no checkout.`);
    return { warnings };
  }

  const metafields = [{ namespace: DISCOUNT_NS, key: DISCOUNT_KEY, type: "json", value: built.value }];
  const combinesWith = { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true };
  if (existing) {
    const data = await gql(
      admin,
      `mutation($id: ID!, $d: DiscountAutomaticAppInput!) {
        discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $d) { userErrors { field message } }
      }`,
      { id: existing.id, d: { title: DISCOUNT_TITLE, combinesWith, metafields } }
    );
    const errs = data.discountAutomaticAppUpdate.userErrors;
    if (errs.length) return { error: `Erro ao atualizar o desconto: ${errs.map((e) => e.message).join(", ")}`, warnings };
  } else {
    const data = await gql(
      admin,
      `mutation($d: DiscountAutomaticAppInput!) {
        discountAutomaticAppCreate(automaticAppDiscount: $d) { automaticAppDiscount { discountId } userErrors { field message } }
      }`,
      {
        d: {
          title: DISCOUNT_TITLE,
          functionId: fn.id,
          discountClasses: ["PRODUCT"],
          startsAt: new Date().toISOString(),
          combinesWith,
          metafields,
        },
      }
    );
    const errs = data.discountAutomaticAppCreate.userErrors;
    if (errs.length) return { error: `Erro ao criar o desconto: ${errs.map((e) => e.message).join(", ")}`, warnings };
  }
  return { warnings };
}

// Regrava a vitrine e o desconto a partir de TODAS as campanhas. Retorna { error?, warnings }.
export async function publishCampaigns(admin, campaigns) {
  const live = buildStorefront(campaigns);
  const data = await gql(
    admin,
    `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`,
    { m: [{ ownerId: await shopId(admin), namespace: LIVE_NS, key: LIVE_KEY, type: "json", value: JSON.stringify(live) }] }
  );
  const errs = data.metafieldsSet.userErrors;
  if (errs.length) return { error: `Erro ao publicar a vitrine: ${errs.map((e) => e.message).join(", ")}`, warnings: [] };
  return syncDiscount(admin, campaigns);
}

// ── D1 (BUNDLES_DB, tabela upsell_sales — web/migrations/0002_upsell_sales.sql) ──

export async function recordUpsellSales(db, shop, rows) {
  if (!db || !rows.length) return 0;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO upsell_sales
       (shop, campaign_id, order_id, order_name, product_id, variant_id, quantity,
        gross_cents, discount_cents, net_cents, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const results = await db.batch(
    rows.map((r) =>
      stmt.bind(shop, r.campaignId, r.orderId, r.orderName, r.productId, r.variantId, r.quantity, r.grossCents, r.discountCents, r.netCents, r.createdAt)
    )
  );
  return results.reduce((n, res) => n + (res?.meta?.changes ?? 0), 0);
}

// Por campanha: pedidos distintos, unidades, valor vendido (líquido), bruto e desconto.
// Sem a tabela (migração não aplicada) devolve { error } em vez de derrubar o painel.
export async function upsellStats(db, shop, since) {
  if (!db) return { byCampaign: {}, error: "D1 (BUNDLES_DB) não configurado." };
  try {
    const res = await db
      .prepare(
        `SELECT campaign_id,
                COUNT(DISTINCT order_id) AS orders,
                SUM(quantity)            AS units,
                SUM(net_cents)           AS net_cents,
                SUM(gross_cents)         AS gross_cents,
                SUM(discount_cents)      AS discount_cents,
                MAX(created_at)          AS last_at
           FROM upsell_sales
          WHERE shop = ?${since ? " AND created_at >= ?" : ""}
          GROUP BY campaign_id`
      )
      .bind(...(since ? [shop, since] : [shop]))
      .all();
    const byCampaign = {};
    for (const r of res.results || []) {
      byCampaign[r.campaign_id] = {
        orders: Number(r.orders || 0),
        units: Number(r.units || 0),
        netCents: Number(r.net_cents || 0),
        grossCents: Number(r.gross_cents || 0),
        discountCents: Number(r.discount_cents || 0),
        lastAt: r.last_at || null,
      };
    }
    return { byCampaign };
  } catch (e) {
    return { byCampaign: {}, error: /no such table/i.test(String(e?.message)) ? "Tabela upsell_sales ainda não criada no D1 (rode a migração 0002_upsell_sales.sql)." : String(e?.message || e) };
  }
}

// Últimas vendas de uma campanha (detalhe).
export async function recentUpsellSales(db, shop, campaignId, limit = 20) {
  if (!db) return [];
  try {
    const res = await db
      .prepare(
        `SELECT order_id, order_name, product_id, variant_id, quantity, net_cents, discount_cents, created_at
           FROM upsell_sales WHERE shop = ? AND campaign_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .bind(shop, campaignId, limit)
      .all();
    return res.results || [];
  } catch {
    return [];
  }
}
