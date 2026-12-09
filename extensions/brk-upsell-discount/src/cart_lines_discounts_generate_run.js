/**
 * @typedef {import("../generated/api").CartInput} RunInput
 * @typedef {import("../generated/api").CartLinesDiscountsGenerateRunResult} CartLinesDiscountsGenerateRunResult
 */

const EMPTY = { operations: [] };

/**
 * BRK Upsell — desconto do produto adicionado pela seção de upsell do carrinho.
 *
 * A seção (tema: snippets/brk-upsell.liquid + assets/brk-upsell.js) adiciona o produto com
 * a line item property `_brk_upsell` = id da campanha. A linha só recebe o desconto se:
 *   1. a campanha existe na config (só as ativas e com desconto são gravadas);
 *   2. o produto da linha é um dos produtos de upsell da campanha (`p`) — anti-exploit;
 *   3. o carrinho tem OUTRA linha (sem `_brk_upsell`) que satisfaz a condição da campanha:
 *      `a` (qualquer produto) OU produto em `cp` OU collection em `cc` OU tag em `cg`
 *      OU metafield em `cm` (slots m0..m2 do input query).
 * Limite: `q` unidades com desconto por produto da campanha (0 = sem limite).
 *
 * Versão ativa: Rust (cart_lines_discounts_generate_run.rs, port 1:1). Este JS é o fallback
 * (ver shopify.extension.toml).
 *
 * Config (metafield `brk-upsell/config` da discount, gravado pela rota app.upsell.$id.jsx):
 *   {
 *     v: 1,
 *     collectionIds: [gid], tags: [str],            // variables do input query
 *     mf0ns, mf0k, mf1ns, mf1k, mf2ns, mf2k,        // variables: metafields das condições
 *     c: { <campanha>: { m: "p"|"f", v, q, l, p: [pid], a?: 1, cc?: [cid], cg?: [tag],
 *                        cp?: [pid], cm?: [[slot, valor]] } }
 *   }
 *
 * @param {RunInput} input
 * @returns {CartLinesDiscountsGenerateRunResult}
 */
export function cartLinesDiscountsGenerateRun(input) {
  const { cart, discount } = input;
  if (!discount.discountClasses.includes("PRODUCT")) return EMPTY;

  const config = discount.metafield?.jsonValue;
  const campaigns = config && typeof config === "object" ? config.c : null;
  if (!campaigns || typeof campaigns !== "object") return EMPTY;

  const lines = cart.lines.map((line) => {
    const product = line.merchandise?.__typename === "ProductVariant" ? line.merchandise.product : null;
    return {
      line,
      pid: product ? numericId(product.id) : null,
      qty: line.quantity,
      upsell: line.upsell?.value || null,
      product,
    };
  });

  // Linhas "normais" (gatilhos possíveis): as que não vieram do upsell.
  const triggers = lines.filter((l) => !l.upsell && l.product);

  const budgets = new Map();
  const candidates = [];

  for (const l of lines) {
    if (!l.upsell || !l.product) continue;
    const cfg = campaigns[l.upsell];
    if (!cfg) continue;
    if (!idList(cfg.p).includes(l.pid)) continue;
    if (!triggers.some((t) => matchesCondition(cfg, t))) continue;

    const value = discountValue(cfg);
    if (!value) continue;

    const key = `${l.upsell}|${l.pid}`;
    if (!budgets.has(key)) {
      const q = Number(cfg.q);
      budgets.set(key, q === 0 ? Infinity : Number.isFinite(q) && q > 0 ? Math.floor(q) : 1);
    }
    const remaining = budgets.get(key);
    const qty = Math.min(l.qty, remaining);
    if (qty < 1) continue;
    budgets.set(key, remaining - qty);

    candidates.push({
      message: cfg.l ? String(cfg.l) : "Oferta especial",
      targets: [{ cartLine: { id: l.line.id, quantity: qty } }],
      value,
    });
  }

  if (candidates.length === 0) return EMPTY;
  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "ALL",
          candidates,
        },
      },
    ],
  };
}

// A linha `t` satisfaz alguma das condições da campanha?
function matchesCondition(cfg, t) {
  if (cfg.a) return true;
  if (idList(cfg.cp).includes(t.pid)) return true;

  const wantedColls = idList(cfg.cc);
  if (wantedColls.length) {
    for (const m of t.product.inCollections || []) {
      if (m.isMember && wantedColls.includes(numericId(m.collectionId))) return true;
    }
  }

  const wantedTags = (Array.isArray(cfg.cg) ? cfg.cg : []).map((x) => String(x).toLowerCase());
  if (wantedTags.length) {
    for (const h of t.product.hasTags || []) {
      if (h.hasTag && wantedTags.includes(String(h.tag).toLowerCase())) return true;
    }
  }

  for (const pair of Array.isArray(cfg.cm) ? cfg.cm : []) {
    const [slot, wanted] = Array.isArray(pair) ? pair : [];
    const mf = t.product[`m${slot}`];
    if (mf && metafieldMatches(mf.jsonValue, wanted)) return true;
  }
  return false;
}

// Valor vazio = basta o metafield existir. Listas (jsonValue já parseado pela Shopify)
// casam por item; o resto, por igualdade (sem diferenciar maiúsculas e espaços nas pontas).
function metafieldMatches(value, wanted) {
  const want = wanted == null ? "" : String(wanted).trim().toLowerCase();
  const norm = (x) => (x == null || typeof x === "object" ? null : String(x).trim().toLowerCase());
  if (value == null) return false;
  if (Array.isArray(value)) {
    if (value.length === 0) return false;
    return !want || value.some((x) => norm(x) === want);
  }
  if (typeof value === "string" && value.trim() === "") return false;
  return !want || norm(value) === want;
}

function discountValue(cfg) {
  const v = Number(cfg.v);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (cfg.m === "p") return { percentage: { value: Math.min(v, 100) } };
  if (cfg.m === "f") {
    return { fixedAmount: { amount: Math.round(v * 100) / 100, appliesToEachItem: true } };
  }
  return null;
}

function idList(list) {
  return Array.isArray(list) ? list.map((x) => String(x)) : [];
}

function numericId(gid) {
  const s = String(gid || "");
  return s.slice(s.lastIndexOf("/") + 1);
}
