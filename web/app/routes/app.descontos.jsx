import { json } from "@remix-run/cloudflare";
import {
  useLoaderData,
  useActionData,
  useSubmit,
  useNavigation,
  useRevalidator,
} from "@remix-run/react";
import { useState, useCallback } from "react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  InlineStack,
  Text,
  TextField,
  Button,
  Banner,
  Thumbnail,
  Divider,
  InlineCode,
  Badge,
  Box,
  Checkbox,
  DataTable,
  InlineGrid,
  Tag,
} from "@shopify/polaris";
import { useAppBridge } from "@shopify/app-bridge-react";

import { getShopify } from "../shopify.server";
import DateTimeField, { formatInTz } from "../date-time-field";
import {
  MAX_GROUPS,
  buildPairsGroupsMetafields,
  emptyGroup,
  pairsCampaignFromSaved,
} from "../pairs-groups";

// Config lives on the discount node's app-reserved metafield. The Function
// reads it via `discount.metafield(namespace: "$app:descontos-personalizados",
// key: "config")` and binds `collectionIds` to the `$collectionIds` query
// variable through [extensions.input.variables] in shopify.extension.toml.
const METAFIELD_NAMESPACE = "$app:descontos-personalizados";
const METAFIELD_KEY = "config";
// Dados só da tela (nome do grupo, título/imagem das coleções). A function não lê: o
// metafield `config` precisa caber em 10.000 bytes para chegar até ela.
const UI_METAFIELD_KEY = "ui";
const FUNCTION_TITLE = "Descontos Personalizados";
const DISCOUNT_TITLE = "Descontos Personalizados";
const SHIPPING_DISCOUNT_TITLE = "Frete Grátis por Coleção";
const PROGRESSIVE_DISCOUNT_TITLE = "Desconto Progressivo por Coleção";

// "promo-pares, black-friday" -> ["promo-pares", "black-friday"] (sem vazios/dup)
function parseTags(csv) {
  return [
    ...new Set(
      String(csv || "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    ),
  ];
}

async function findFunction(admin) {
  const res = await admin.graphql(`
    query {
      shopifyFunctions(first: 50) {
        edges { node { id title apiType } }
      }
    }
  `);
  const data = await res.json();
  return data.data.shopifyFunctions.edges.find(
    (e) =>
      (e.node.title === FUNCTION_TITLE ||
        e.node.title === "descontos-personalizados") &&
      e.node.apiType === "discount"
  )?.node;
}

async function findExistingDiscount(admin) {
  const res = await admin.graphql(
    `query ($ns: String!, $key: String!, $uiKey: String!) {
      discountNodes(first: 50, query: "title:${DISCOUNT_TITLE}*") {
        edges {
          node {
            id
            discount {
              ... on DiscountAutomaticApp { title status startsAt endsAt }
            }
            metafield(namespace: $ns, key: $key) { value }
            ui: metafield(namespace: $ns, key: $uiKey) { value }
          }
        }
      }
    }`,
    { variables: { ns: METAFIELD_NAMESPACE, key: METAFIELD_KEY, uiKey: UI_METAFIELD_KEY } }
  );
  const data = await res.json();
  return data.data.discountNodes.edges.find(
    (e) => e.node.discount?.title === DISCOUNT_TITLE
  )?.node;
}

// Campanha de frete grátis: desconto automático separado (classe SHIPPING),
// mesma function. Tem seu próprio metafield de config e período nativo.
async function findShippingDiscount(admin) {
  const res = await admin.graphql(
    `query ($ns: String!, $key: String!) {
      discountNodes(first: 50, query: "title:${SHIPPING_DISCOUNT_TITLE}*") {
        edges {
          node {
            id
            discount {
              ... on DiscountAutomaticApp { title status startsAt endsAt }
            }
            metafield(namespace: $ns, key: $key) { value }
          }
        }
      }
    }`,
    { variables: { ns: METAFIELD_NAMESPACE, key: METAFIELD_KEY } }
  );
  const data = await res.json();
  return data.data.discountNodes.edges.find(
    (e) => e.node.discount?.title === SHIPPING_DISCOUNT_TITLE
  )?.node;
}

// Campanha progressiva: desconto de produto (classe PRODUCT) cujo % cresce com
// a quantidade total de itens elegíveis. Desconto automático separado, com seu
// próprio metafield de config (mode: "progressive" + tiers).
async function findProgressiveDiscount(admin) {
  const res = await admin.graphql(
    `query ($ns: String!, $key: String!) {
      discountNodes(first: 50, query: "title:${PROGRESSIVE_DISCOUNT_TITLE}*") {
        edges {
          node {
            id
            discount {
              ... on DiscountAutomaticApp { title status }
            }
            metafield(namespace: $ns, key: $key) { value }
          }
        }
      }
    }`,
    { variables: { ns: METAFIELD_NAMESPACE, key: METAFIELD_KEY } }
  );
  const data = await res.json();
  return data.data.discountNodes.edges.find(
    (e) => e.node.discount?.title === PROGRESSIVE_DISCOUNT_TITLE
  )?.node;
}

// Observabilidade: pedidos que receberam a(s) TAG(s) configurada(s) na campanha
// de frete grátis. Só rastreamos por tag — sem tag setada, a lista fica vazia
// (evita puxar todos os pedidos com frete grátis da loja).
async function findTaggedShippingOrders(admin, tags) {
  if (!Array.isArray(tags) || tags.length === 0) return [];

  // Monta "tag:'a' OR tag:'b'". Aspas simples envolvem tags com espaço.
  const q = tags
    .map((t) => `tag:'${String(t).replace(/'/g, "")}'`)
    .join(" OR ");

  const res = await admin.graphql(
    `query TaggedShippingOrders($q: String!) {
      orders(first: 50, sortKey: CREATED_AT, reverse: true, query: $q) {
        nodes {
          id
          name
          createdAt
          tags
          customer { displayName defaultEmailAddress { emailAddress } }
          totalShippingPriceSet { shopMoney { amount currencyCode } }
        }
      }
    }`,
    { variables: { q } }
  );
  const data = await res.json();
  const wanted = new Set(tags);
  return (data.data?.orders?.nodes ?? []).map((o) => ({
    id: o.id,
    name: o.name,
    createdAt: o.createdAt,
    customer:
      o.customer?.displayName ||
      o.customer?.defaultEmailAddress?.emailAddress ||
      "Visitante",
    tags: (o.tags ?? []).filter((t) => wanted.has(t)),
    shipping: o.totalShippingPriceSet?.shopMoney ?? null,
  }));
}

// ── Loader ────────────────────────────────────────────────────────────────

export const loader = async ({ request, context }) => {
  const shopify = getShopify(context.env);
  const { admin } = await shopify.authenticate.admin(request);

  const fn = await findFunction(admin);
  const existing = await findExistingDiscount(admin);

  const rawValue = existing?.metafield?.value;
  const config = rawValue ? JSON.parse(rawValue) : null;
  const uiRaw = existing?.ui?.value;
  // Campanha de pares (grupos de coleções). Config antiga vira o Grupo 1.
  const pairs = pairsCampaignFromSaved(config, uiRaw ? JSON.parse(uiRaw) : null);

  // Campanha de frete grátis (desconto separado + log de pedidos).
  const shipping = await findShippingDiscount(admin);
  const shippingRaw = shipping?.metafield?.value;
  const shippingConfig = shippingRaw ? JSON.parse(shippingRaw) : null;
  const shippingTags = Array.isArray(shippingConfig?.orderTags)
    ? shippingConfig.orderTags.filter(Boolean)
    : [];
  // Só puxa pedidos se houver tag configurada nesta campanha.
  const shippingOrders = shippingTags.length
    ? await findTaggedShippingOrders(admin, shippingTags)
    : [];

  // Fuso da loja: o período da campanha é exibido/editado nele (não no do navegador).
  const tzRes = await admin.graphql(`query { shop { ianaTimezone } }`);
  const shopTimeZone =
    (await tzRes.json()).data?.shop?.ianaTimezone || "America/Sao_Paulo";

  // Campanha progressiva (desconto de produto por faixa de quantidade).
  const progressive = await findProgressiveDiscount(admin);
  const progressiveRaw = progressive?.metafield?.value;
  const progressiveConfig = progressiveRaw ? JSON.parse(progressiveRaw) : null;

  return json({
    pairs,
    hasPairsConfig: Boolean(config),
    pairsStartsAt: existing?.discount?.startsAt ?? null,
    pairsEndsAt: existing?.discount?.endsAt ?? null,
    hasFn: Boolean(fn),
    hasDiscount: Boolean(existing),
    discountStatus: existing?.discount?.status ?? null,
    shippingConfig,
    hasShipping: Boolean(shipping),
    shippingStatus: shipping?.discount?.status ?? null,
    shippingStartsAt: shipping?.discount?.startsAt ?? null,
    shippingEndsAt: shipping?.discount?.endsAt ?? null,
    shopTimeZone,
    shippingOrders,
    shippingHasTags: shippingTags.length > 0,
    progressiveConfig,
    hasProgressive: Boolean(progressive),
    progressiveStatus: progressive?.discount?.status ?? null,
  });
};

// ── Action ────────────────────────────────────────────────────────────────

export const action = async ({ request, context }) => {
  try {
    const shopify = getShopify(context.env);
    const { admin } = await shopify.authenticate.admin(request);
    const formData = await request.formData();
    const intent = formData.get("intent");

    // Campanha de pares: `config` (function) + `ui` (tela) + período nativo da discount.
    const upsertDiscount = async ({ configValue, uiValue, startsAt, endsAt }) => {
      const fn = await findFunction(admin);
      const existing = await findExistingDiscount(admin);

      if (!fn && !existing) {
        return {
          warning:
            "Configuração não pôde ser aplicada: a function 'Descontos Personalizados' ainda não foi deployada. Rode `shopify app deploy`.",
        };
      }

      const metafields = [
        {
          namespace: METAFIELD_NAMESPACE,
          key: METAFIELD_KEY,
          type: "json",
          value: configValue,
        },
      ];
      if (uiValue) {
        metafields.push({
          namespace: METAFIELD_NAMESPACE,
          key: UI_METAFIELD_KEY,
          type: "json",
          value: uiValue,
        });
      }

      if (existing) {
        const automaticAppDiscount = { metafields };
        // Só mexe nas datas quando vieram do "salvar" (o liga/desliga não passa datas).
        if (typeof startsAt !== "undefined") {
          if (startsAt) automaticAppDiscount.startsAt = startsAt;
          automaticAppDiscount.endsAt = endsAt ?? null;
        }
        const res = await admin.graphql(
          `mutation discountAutomaticAppUpdate($id: ID!, $automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $automaticAppDiscount) {
              userErrors { field message }
            }
          }`,
          {
            variables: { id: existing.id, automaticAppDiscount },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppUpdate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      } else {
        const res = await admin.graphql(
          `mutation discountAutomaticAppCreate($automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppCreate(automaticAppDiscount: $automaticAppDiscount) {
              automaticAppDiscount { discountId }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              automaticAppDiscount: {
                title: DISCOUNT_TITLE,
                functionId: fn.id,
                discountClasses: ["PRODUCT"],
                startsAt: startsAt || new Date().toISOString(),
                endsAt: endsAt ?? null,
                combinesWith: {
                  orderDiscounts: true,
                  productDiscounts: true,
                  shippingDiscounts: true,
                },
                metafields,
              },
            },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppCreate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      }
      return {};
    };

    const buildShippingConfigValue = ({ enabled, collections, minSubtotal, orderTags }) =>
      JSON.stringify({
        enabled,
        collectionIds: collections.map((c) => c.id),
        collections,
        minSubtotal: minSubtotal > 0 ? minSubtotal : 0,
        orderTags: orderTags ?? [],
      });

    const upsertShippingDiscount = async ({ configValue, startsAt, endsAt }) => {
      const fn = await findFunction(admin);
      const existing = await findShippingDiscount(admin);

      if (!fn && !existing) {
        return {
          warning:
            "Configuração não pôde ser aplicada: a function 'Descontos Personalizados' ainda não foi deployada. Rode `shopify app deploy`.",
        };
      }

      const metafields = [
        {
          namespace: METAFIELD_NAMESPACE,
          key: METAFIELD_KEY,
          type: "json",
          value: configValue,
        },
      ];

      if (existing) {
        const automaticAppDiscount = { metafields };
        // Só mexe nas datas quando vieram do "salvar" (toggle não passa datas).
        if (typeof startsAt !== "undefined") {
          if (startsAt) automaticAppDiscount.startsAt = startsAt;
          automaticAppDiscount.endsAt = endsAt ?? null;
        }
        const res = await admin.graphql(
          `mutation discountAutomaticAppUpdate($id: ID!, $automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $automaticAppDiscount) {
              userErrors { field message }
            }
          }`,
          {
            variables: { id: existing.id, automaticAppDiscount },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppUpdate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      } else {
        const res = await admin.graphql(
          `mutation discountAutomaticAppCreate($automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppCreate(automaticAppDiscount: $automaticAppDiscount) {
              automaticAppDiscount { discountId }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              automaticAppDiscount: {
                title: SHIPPING_DISCOUNT_TITLE,
                functionId: fn.id,
                discountClasses: ["SHIPPING"],
                startsAt: startsAt || new Date().toISOString(),
                endsAt: endsAt ?? null,
                combinesWith: {
                  orderDiscounts: true,
                  productDiscounts: true,
                  shippingDiscounts: false,
                },
                metafields,
              },
            },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppCreate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      }
      return {};
    };

    const buildProgressiveConfigValue = ({ enabled, collections, tiers, orderTags }) =>
      JSON.stringify({
        enabled,
        mode: "progressive",
        collectionIds: collections.map((c) => c.id),
        collections,
        tiers,
        orderTags: orderTags ?? [],
      });

    const upsertProgressiveDiscount = async (configValue) => {
      const fn = await findFunction(admin);
      const existing = await findProgressiveDiscount(admin);

      if (!fn && !existing) {
        return {
          warning:
            "Configuração não pôde ser aplicada: a function 'Descontos Personalizados' ainda não foi deployada. Rode `shopify app deploy`.",
        };
      }

      const metafields = [
        {
          namespace: METAFIELD_NAMESPACE,
          key: METAFIELD_KEY,
          type: "json",
          value: configValue,
        },
      ];

      if (existing) {
        const res = await admin.graphql(
          `mutation discountAutomaticAppUpdate($id: ID!, $automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $automaticAppDiscount) {
              userErrors { field message }
            }
          }`,
          {
            variables: {
              id: existing.id,
              automaticAppDiscount: { metafields },
            },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppUpdate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      } else {
        const res = await admin.graphql(
          `mutation discountAutomaticAppCreate($automaticAppDiscount: DiscountAutomaticAppInput!) {
            discountAutomaticAppCreate(automaticAppDiscount: $automaticAppDiscount) {
              automaticAppDiscount { discountId }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              automaticAppDiscount: {
                title: PROGRESSIVE_DISCOUNT_TITLE,
                functionId: fn.id,
                discountClasses: ["PRODUCT"],
                startsAt: new Date().toISOString(),
                combinesWith: {
                  orderDiscounts: true,
                  productDiscounts: true,
                  shippingDiscounts: true,
                },
                metafields,
              },
            },
          }
        );
        const data = await res.json();
        const errors = data.data.discountAutomaticAppCreate.userErrors;
        if (errors.length > 0) {
          return { error: errors.map((e) => e.message).join(", ") };
        }
      }
      return {};
    };

    if (intent === "save") {
      const enabled = formData.get("enabled") === "true";
      const startsAt = formData.get("startsAt") || null;
      const endsAt = formData.get("endsAt") || null;
      const groups = JSON.parse(formData.get("groups") || "[]").map((g) => ({
        ...g,
        orderTags: parseTags(g.orderTags),
      }));
      if (endsAt && startsAt && new Date(endsAt) <= new Date(startsAt)) {
        return json({ success: false, error: "O fim da campanha precisa ser depois do início." });
      }

      const built = buildPairsGroupsMetafields({ enabled, groups });
      if (built.error) return json({ success: false, error: built.error });
      const result = await upsertDiscount({
        configValue: built.config,
        uiValue: built.ui,
        startsAt,
        endsAt,
      });
      if (result.error) return json({ success: false, error: result.error });
      return json({ success: true, action: "save", warning: result.warning });
    }

    if (intent === "toggle") {
      // Lê a config salva (não a da tela) e só inverte o liga/desliga, mantendo o resto.
      const existing = await findExistingDiscount(admin);
      const raw = existing?.metafield?.value;
      if (!raw) return json({ success: false, error: "Salve a campanha antes de ativá-la." });
      const current = JSON.parse(raw);
      const newEnabled = !current.enabled;
      const result = await upsertDiscount({
        configValue: JSON.stringify({ ...current, enabled: newEnabled }),
      });
      if (result.error) return json({ success: false, error: result.error });
      return json({ success: true, action: "toggle", enabled: newEnabled, warning: result.warning });
    }

    if (intent === "save-shipping") {
      const collections = JSON.parse(formData.get("collections") || "[]");
      const enabled = formData.get("enabled") === "true";
      const startsAt = formData.get("startsAt") || null;
      const endsAt = formData.get("endsAt") || null;
      const orderTags = parseTags(formData.get("orderTags"));
      // Valor mínimo do carrinho (independente de coleção). 0 = desligado.
      const minSubtotal = Math.max(0, parseFloat(formData.get("minSubtotal")) || 0);

      if (!collections.length && minSubtotal <= 0) {
        return json({
          success: false,
          error:
            "Selecione pelo menos uma coleção ou informe um valor mínimo para o frete grátis.",
        });
      }

      const configValue = buildShippingConfigValue({ enabled, collections, minSubtotal, orderTags });
      const result = await upsertShippingDiscount({ configValue, startsAt, endsAt });
      if (result.error) return json({ success: false, error: result.error });
      return json({ success: true, action: "save-shipping", warning: result.warning });
    }

    if (intent === "toggle-shipping") {
      const currentConfig = JSON.parse(formData.get("currentConfig"));
      const newEnabled = !currentConfig.enabled;
      const configValue = buildShippingConfigValue({
        enabled: newEnabled,
        collections: currentConfig.collections || [],
        minSubtotal: Number(currentConfig.minSubtotal) || 0,
        orderTags: currentConfig.orderTags || [],
      });
      const result = await upsertShippingDiscount({ configValue });
      if (result.error) return json({ success: false, error: result.error });
      return json({
        success: true,
        action: "toggle-shipping",
        enabled: newEnabled,
        warning: result.warning,
      });
    }

    if (intent === "save-progressive") {
      const collections = JSON.parse(formData.get("collections") || "[]");
      const enabled = formData.get("enabled") === "true";
      const orderTags = parseTags(formData.get("orderTags"));
      const rawTiers = JSON.parse(formData.get("tiers") || "[]");

      // Sanitiza: minQty inteiro >= 1, percentage 1-100, ordenado por minQty.
      const tiers = rawTiers
        .map((t) => ({
          minQty: parseInt(t.minQty, 10),
          percentage: parseInt(t.percentage, 10),
        }))
        .filter(
          (t) =>
            Number.isInteger(t.minQty) &&
            t.minQty >= 1 &&
            Number.isInteger(t.percentage) &&
            t.percentage > 0 &&
            t.percentage <= 100
        )
        .sort((a, b) => a.minQty - b.minQty);

      if (!collections.length) {
        return json({
          success: false,
          error: "Selecione pelo menos uma coleção para o desconto progressivo.",
        });
      }
      if (!tiers.length) {
        return json({
          success: false,
          error:
            "Configure pelo menos uma faixa válida (quantidade ≥ 1 e desconto entre 1 e 100%).",
        });
      }

      const configValue = buildProgressiveConfigValue({ enabled, collections, tiers, orderTags });
      const result = await upsertProgressiveDiscount(configValue);
      if (result.error) return json({ success: false, error: result.error });
      return json({ success: true, action: "save-progressive", warning: result.warning });
    }

    if (intent === "toggle-progressive") {
      const currentConfig = JSON.parse(formData.get("currentConfig"));
      const newEnabled = !currentConfig.enabled;
      const configValue = buildProgressiveConfigValue({
        enabled: newEnabled,
        collections: currentConfig.collections || [],
        tiers: currentConfig.tiers || [],
        orderTags: currentConfig.orderTags || [],
      });
      const result = await upsertProgressiveDiscount(configValue);
      if (result.error) return json({ success: false, error: result.error });
      return json({
        success: true,
        action: "toggle-progressive",
        enabled: newEnabled,
        warning: result.warning,
      });
    }

    return json({ success: false, error: "Ação inválida." });
  } catch (err) {
    if (err instanceof Response) throw err;
    console.error("[descontos action]", err);
    return json({ success: false, error: `Erro interno: ${err?.message}` });
  }
};

// ── Component ─────────────────────────────────────────────────────────────

export default function Descontos() {
  const {
    pairs,
    hasPairsConfig,
    pairsStartsAt,
    pairsEndsAt,
    hasFn,
    hasDiscount,
    discountStatus,
    shippingConfig,
    hasShipping,
    shippingStatus,
    shippingStartsAt,
    shippingEndsAt,
    shopTimeZone,
    shippingOrders,
    shippingHasTags,
    progressiveConfig,
    hasProgressive,
    progressiveStatus,
  } = useLoaderData();
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();

  const isSubmitting = navigation.state === "submitting";

  // ── Pares por grupos de coleções ──────────────────────────────────────
  // Tags ficam como texto ("a, b") na tela; a action converte para lista.
  const [groups, setGroups] = useState(() =>
    (pairs.groups.length ? pairs.groups : [emptyGroup(0)]).map((g) => ({
      ...g,
      orderTags: (g.orderTags || []).join(", "),
    }))
  );
  const [pairsEnabled, setPairsEnabled] = useState(pairs.enabled);
  // ISO UTC (ou "") — o DateTimeField converte de/para o fuso da loja.
  const [pairStart, setPairStart] = useState(pairsStartsAt ?? "");
  const [pairEnd, setPairEnd] = useState(pairsEndsAt ?? "");
  const [shipColls, setShipColls] = useState(shippingConfig?.collections ?? []);
  const [shipMinSubtotal, setShipMinSubtotal] = useState(
    shippingConfig?.minSubtotal ? String(shippingConfig.minSubtotal) : ""
  );
  const [shipEnabled, setShipEnabled] = useState(
    shippingConfig?.enabled ?? true
  );
  // ISO UTC (ou "") — o DateTimeField converte de/para o fuso da loja.
  const [shipStart, setShipStart] = useState(shippingStartsAt ?? "");
  const [shipEnd, setShipEnd] = useState(shippingEndsAt ?? "");
  const [shipTagsInput, setShipTagsInput] = useState(
    (shippingConfig?.orderTags ?? []).join(", ")
  );

  // ── Desconto progressivo ────────────────────────────────────────────────
  const [progColls, setProgColls] = useState(
    progressiveConfig?.collections ?? []
  );
  const [tiers, setTiers] = useState(
    progressiveConfig?.tiers?.length
      ? progressiveConfig.tiers.map((t) => ({
          minQty: String(t.minQty),
          percentage: String(t.percentage),
        }))
      : [
          { minQty: "1", percentage: "5" },
          { minQty: "2", percentage: "10" },
          { minQty: "3", percentage: "15" },
        ]
  );
  const [progTagsInput, setProgTagsInput] = useState(
    (progressiveConfig?.orderTags ?? []).join(", ")
  );

  const updateGroup = useCallback((index, patch) => {
    setGroups((prev) => prev.map((g, i) => (i === index ? { ...g, ...patch } : g)));
  }, []);

  const addGroup = useCallback(() => {
    setGroups((prev) =>
      prev.length >= MAX_GROUPS
        ? prev
        : [...prev, { ...emptyGroup(prev.length), orderTags: "" }]
    );
  }, []);

  const removeGroup = useCallback((index) => {
    setGroups((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const moveGroup = useCallback((index, delta) => {
    setGroups((prev) => {
      const to = index + delta;
      if (to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[to]] = [next[to], next[index]];
      return next;
    });
  }, []);

  const pickGroupCollections = useCallback(
    async (index) => {
      const selected = await shopify.resourcePicker({
        type: "collection",
        multiple: true,
        action: "select",
        selectionIds: groups[index].collections.map((c) => ({ id: c.id })),
      });
      if (!selected || selected.length === 0) return;
      updateGroup(index, {
        collections: selected.map((c) => ({
          id: c.id,
          title: c.title,
          image: c.image?.originalSrc ?? c.image?.url ?? null,
        })),
      });
    },
    [shopify, groups, updateGroup]
  );

  // Mesma validação da action (tamanho da config, limites, % por grupo).
  const pairsValidation = buildPairsGroupsMetafields({
    enabled: pairsEnabled,
    groups: groups.map((g) => ({ ...g, orderTags: parseTags(g.orderTags) })),
  });
  // Fim antes do início a Shopify recusa; fim no passado salvaria a campanha já encerrada.
  const pairEndError =
    pairEnd && pairStart && new Date(pairEnd) <= new Date(pairStart)
      ? "O fim precisa ser depois do início."
      : pairEnd && new Date(pairEnd) <= new Date()
        ? "Essa data já passou: a campanha seria salva já encerrada."
        : undefined;
  const canSave = !pairsValidation.error && !pairEndError && !isSubmitting;

  const handleSave = useCallback(() => {
    if (pairsValidation.error || pairEndError) return;
    const fd = new FormData();
    fd.set("intent", "save");
    fd.set("groups", JSON.stringify(groups));
    fd.set("enabled", pairsEnabled ? "true" : "false");
    if (pairStart) fd.set("startsAt", pairStart);
    if (pairEnd) fd.set("endsAt", pairEnd);
    submit(fd, { method: "post" });
  }, [groups, pairsEnabled, pairStart, pairEnd, pairsValidation.error, pairEndError, submit]);

  const handleToggle = useCallback(() => {
    const fd = new FormData();
    fd.set("intent", "toggle");
    submit(fd, { method: "post" });
  }, [submit]);

  // Situação real: liga/desliga da tela E o período nativo da Shopify (status).
  const pairsExpired =
    discountStatus === "EXPIRED" ||
    (pairsEndsAt && new Date(pairsEndsAt) <= new Date());
  const pairsPhase = pairsExpired
    ? "expired"
    : !pairs.enabled
      ? "off"
      : discountStatus === "SCHEDULED"
        ? "scheduled"
        : "live";
  const pairsSummary = pairs.groups
    .filter((g) => g.enabled)
    .map((g) =>
      g.legacyBoth
        ? `${g.name}: ${g.percentage}% nas duas peças`
        : `${g.name}: ${g.percentage}% na 2ª peça`
    )
    .join(" · ");

  // ── Frete grátis ──────────────────────────────────────────────────────
  const handlePickShipColls = useCallback(async () => {
    const selected = await shopify.resourcePicker({
      type: "collection",
      multiple: true,
      action: "select",
      selectionIds: shipColls.map((c) => ({ id: c.id })),
    });
    if (!selected || selected.length === 0) return;
    setShipColls(
      selected.map((c) => ({
        id: c.id,
        title: c.title,
        image: c.image?.originalSrc ?? c.image?.url ?? null,
      }))
    );
  }, [shopify, shipColls]);

  const handleRemoveShipColl = useCallback((id) => {
    setShipColls((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const shipMinNum = Math.max(0, parseFloat(shipMinSubtotal) || 0);
  // Fim antes do início a Shopify recusa; fim no passado salvaria a campanha já encerrada.
  const shipEndError =
    shipEnd && shipStart && new Date(shipEnd) <= new Date(shipStart)
      ? "O fim precisa ser depois do início."
      : shipEnd && new Date(shipEnd) <= new Date()
        ? "Essa data já passou: a campanha seria salva já encerrada."
        : undefined;
  const canSaveShipping =
    (shipColls.length > 0 || shipMinNum > 0) && !shipEndError && !isSubmitting;

  const handleSaveShipping = useCallback(() => {
    if (!shipColls.length && shipMinNum <= 0) return;
    if (shipEndError) return;
    const fd = new FormData();
    fd.set("intent", "save-shipping");
    fd.set("collections", JSON.stringify(shipColls));
    fd.set("minSubtotal", String(shipMinNum));
    fd.set("enabled", shipEnabled ? "true" : "false");
    fd.set("orderTags", shipTagsInput);
    if (shipStart) fd.set("startsAt", shipStart);
    if (shipEnd) fd.set("endsAt", shipEnd);
    submit(fd, { method: "post" });
  }, [shipColls, shipMinNum, shipEnabled, shipStart, shipEnd, shipEndError, shipTagsInput, submit]);

  // Situação real da campanha: o liga/desliga da tela (config.enabled) E o período nativo
  // da Shopify (status). Antes o banner só olhava o enabled e seguia "ativo" depois do fim.
  const shippingExpired =
    shippingStatus === "EXPIRED" ||
    (shippingEndsAt && new Date(shippingEndsAt) <= new Date());
  const shippingPhase = shippingExpired
    ? "expired"
    : !shippingConfig?.enabled
      ? "off"
      : shippingStatus === "SCHEDULED"
        ? "scheduled"
        : "live";

  const handleToggleShipping = useCallback(() => {
    if (!shippingConfig) return;
    const fd = new FormData();
    fd.set("intent", "toggle-shipping");
    fd.set("currentConfig", JSON.stringify(shippingConfig));
    submit(fd, { method: "post" });
  }, [shippingConfig, submit]);

  // ── Desconto progressivo ────────────────────────────────────────────────
  const handlePickProgColls = useCallback(async () => {
    const selected = await shopify.resourcePicker({
      type: "collection",
      multiple: true,
      action: "select",
      selectionIds: progColls.map((c) => ({ id: c.id })),
    });
    if (!selected || selected.length === 0) return;
    setProgColls(
      selected.map((c) => ({
        id: c.id,
        title: c.title,
        image: c.image?.originalSrc ?? c.image?.url ?? null,
      }))
    );
  }, [shopify, progColls]);

  const handleRemoveProgColl = useCallback((id) => {
    setProgColls((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const handleTierChange = useCallback((index, field, value) => {
    setTiers((prev) =>
      prev.map((t, i) => (i === index ? { ...t, [field]: value } : t))
    );
  }, []);

  const handleAddTier = useCallback(() => {
    setTiers((prev) => {
      const lastQty = prev.length ? parseInt(prev[prev.length - 1].minQty, 10) : 0;
      const nextQty = Number.isInteger(lastQty) ? lastQty + 1 : prev.length + 1;
      return [...prev, { minQty: String(nextQty), percentage: "" }];
    });
  }, []);

  const handleRemoveTier = useCallback((index) => {
    setTiers((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const parsedTiers = tiers
    .map((t) => ({
      minQty: parseInt(t.minQty, 10),
      percentage: parseInt(t.percentage, 10),
    }))
    .filter(
      (t) =>
        Number.isInteger(t.minQty) &&
        t.minQty >= 1 &&
        Number.isInteger(t.percentage) &&
        t.percentage > 0 &&
        t.percentage <= 100
    )
    .sort((a, b) => a.minQty - b.minQty);

  const canSaveProgressive =
    progColls.length > 0 && parsedTiers.length > 0 && !isSubmitting;

  const handleSaveProgressive = useCallback(() => {
    if (!progColls.length || parsedTiers.length === 0) return;
    const fd = new FormData();
    fd.set("intent", "save-progressive");
    fd.set("collections", JSON.stringify(progColls));
    fd.set("tiers", JSON.stringify(parsedTiers));
    fd.set("enabled", progressiveConfig?.enabled ? "true" : "false");
    fd.set("orderTags", progTagsInput);
    submit(fd, { method: "post" });
  }, [progColls, parsedTiers, progressiveConfig, progTagsInput, submit]);

  const handleToggleProgressive = useCallback(() => {
    if (!progressiveConfig) return;
    const fd = new FormData();
    fd.set("intent", "toggle-progressive");
    fd.set("currentConfig", JSON.stringify(progressiveConfig));
    submit(fd, { method: "post" });
  }, [progressiveConfig, submit]);

  return (
    <Page
      fullWidth
      title="Descontos Personalizados"
      subtitle="Pares por coleção: em cada par de peças do mesmo grupo, a 2ª peça (a mais barata) recebe a % do grupo — ex.: 40% OFF na 2ª peça."
    >
      <BlockStack gap="500">
        {!hasFn && (
          <Banner tone="warning" title="Function ainda não deployada">
            <p>
              Rode <InlineCode>shopify app deploy</InlineCode> para publicar a
              extension "Descontos Personalizados" antes de ativar a campanha.
            </p>
          </Banner>
        )}

        <Text as="h2" variant="headingLg">
          Pares por coleção
        </Text>

        {hasDiscount && hasPairsConfig && (
          <Banner
            tone={
              pairsPhase === "live"
                ? "success"
                : pairsPhase === "expired"
                  ? "critical"
                  : pairsPhase === "scheduled"
                    ? "info"
                    : "warning"
            }
            title={
              {
                live: "Campanha de pares ativa",
                scheduled: "Campanha de pares agendada",
                expired: "Campanha de pares encerrada",
                off: "Campanha de pares desativada",
              }[pairsPhase]
            }
          >
            <InlineStack gap="300" blockAlign="center">
              <Text as="p">
                {pairsPhase === "expired"
                  ? `Encerrou em ${formatInTz(pairsEndsAt, shopTimeZone)}. Para reabrir, escolha uma nova data de fim e salve.`
                  : pairsPhase === "off"
                    ? "A campanha está salva mas não está aplicando descontos."
                    : `${
                        pairsPhase === "scheduled"
                          ? `Começa em ${formatInTz(pairsStartsAt, shopTimeZone)}. `
                          : ""
                      }${pairsSummary || "Nenhum grupo ligado."}${
                        pairsEndsAt
                          ? ` — até ${formatInTz(pairsEndsAt, shopTimeZone)}`
                          : ""
                      }`}
              </Text>
              {pairsPhase !== "expired" && (
                <Button
                  variant={pairs.enabled ? "plain" : "primary"}
                  tone={pairs.enabled ? "critical" : undefined}
                  onClick={handleToggle}
                  loading={
                    isSubmitting &&
                    navigation.formData?.get("intent") === "toggle"
                  }
                >
                  {pairs.enabled ? "Desativar" : "Ativar"}
                </Button>
              )}
            </InlineStack>
          </Banner>
        )}

        {actionData?.success && actionData.action === "save" && (
          <Banner tone="success" title="Campanha de pares salva!">
            {actionData.warning && <p>{actionData.warning}</p>}
          </Banner>
        )}
        {actionData?.error && (
          <Banner tone="critical" title="Erro">
            <p>{actionData.error}</p>
          </Banner>
        )}

        <Layout>
          <Layout.Section>
            <BlockStack gap="400">
              {groups.map((g, index) => {
                const pct = parseInt(g.percentage, 10);
                return (
                  <Card key={g.id}>
                    <BlockStack gap="400">
                      <InlineStack align="space-between" blockAlign="center" gap="200">
                        <InlineStack gap="200" blockAlign="center">
                          <Text as="h3" variant="headingMd">
                            {index + 1}. {g.name.trim() || `Grupo ${index + 1}`}
                          </Text>
                          {pct > 0 && pct <= 100 && (
                            <Badge tone={g.enabled ? "success" : undefined}>
                              {`${pct}% OFF na 2ª peça`}
                            </Badge>
                          )}
                          {!g.enabled && <Badge>Desligado</Badge>}
                        </InlineStack>
                        <InlineStack gap="200">
                          <Button
                            size="slim"
                            disabled={index === 0}
                            onClick={() => moveGroup(index, -1)}
                            accessibilityLabel="Subir grupo"
                          >
                            ↑
                          </Button>
                          <Button
                            size="slim"
                            disabled={index === groups.length - 1}
                            onClick={() => moveGroup(index, 1)}
                            accessibilityLabel="Descer grupo"
                          >
                            ↓
                          </Button>
                          <Button
                            size="slim"
                            variant="plain"
                            tone="critical"
                            onClick={() => removeGroup(index)}
                          >
                            Remover
                          </Button>
                        </InlineStack>
                      </InlineStack>

                      <InlineGrid columns={{ xs: 1, sm: 2 }} gap="400">
                        <TextField
                          label="Nome do grupo"
                          value={g.name}
                          onChange={(v) => updateGroup(index, { name: v })}
                          autoComplete="off"
                          placeholder="ex.: Calças"
                          helpText="Só para identificar aqui. O cliente vê apenas a %."
                        />
                        <TextField
                          label="Desconto na 2ª peça (%)"
                          type="number"
                          value={g.percentage}
                          onChange={(v) => updateGroup(index, { percentage: v })}
                          suffix="%"
                          autoComplete="off"
                          min={1}
                          max={100}
                          helpText='Em cada par, a peça mais barata recebe essa %. Ex.: 40 = "40% OFF na 2ª peça".'
                        />
                      </InlineGrid>

                      {g.legacyBoth && (
                        <Banner tone="warning" title="Este grupo está na regra antiga">
                          <p>
                            Hoje ele dá {g.percentage}% nas DUAS peças do par. Ao salvar, a %
                            passa a valer só na 2ª peça (a mais barata do par). Para o mesmo
                            efeito com peças de preço igual, use o dobro (ex.: 20% nas duas
                            = 40% na 2ª peça).
                          </p>
                        </Banner>
                      )}

                      <BlockStack gap="200">
                        <Text as="p" variant="bodyMd" fontWeight="semibold">
                          Coleções do grupo
                        </Text>
                        {g.collections.length > 0 ? (
                          <InlineStack gap="200">
                            {g.collections.map((c) => (
                              <Tag
                                key={c.id}
                                onRemove={() =>
                                  updateGroup(index, {
                                    collections: g.collections.filter((x) => x.id !== c.id),
                                  })
                                }
                              >
                                {c.title}
                              </Tag>
                            ))}
                          </InlineStack>
                        ) : (
                          <Text as="p" tone="subdued">
                            Nenhuma coleção selecionada.
                          </Text>
                        )}
                        <InlineStack>
                          <Button onClick={() => pickGroupCollections(index)}>
                            {g.collections.length > 0 ? "Editar coleções" : "Selecionar coleções"}
                          </Button>
                        </InlineStack>
                      </BlockStack>

                      <TextField
                        label="Tags de pedido (opcional)"
                        value={g.orderTags}
                        onChange={(v) => updateGroup(index, { orderTags: v })}
                        autoComplete="off"
                        placeholder="ex.: pares-calca"
                        helpText="Separe por vírgula. Pedidos que formaram par neste grupo recebem estas tags."
                      />

                      <Checkbox
                        label="Grupo ligado"
                        checked={g.enabled}
                        onChange={(v) => updateGroup(index, { enabled: v })}
                      />
                    </BlockStack>
                  </Card>
                );
              })}

              <InlineStack>
                <Button onClick={addGroup} disabled={groups.length >= MAX_GROUPS}>
                  {groups.length >= MAX_GROUPS
                    ? `Limite de ${MAX_GROUPS} grupos`
                    : "Adicionar grupo"}
                </Button>
              </InlineStack>

              <Card>
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">
                    Período da campanha
                  </Text>
                  <InlineGrid columns={{ xs: 1, sm: 2 }} gap="400">
                    <DateTimeField
                      label="Início"
                      value={pairStart}
                      onChange={setPairStart}
                      timeZone={shopTimeZone}
                      placeholder="Agora"
                      helpText="Deixe em branco para começar agora."
                    />
                    <DateTimeField
                      label="Fim"
                      value={pairEnd}
                      onChange={setPairEnd}
                      timeZone={shopTimeZone}
                      defaultTime={{ hour: 23, minute: 59 }}
                      placeholder="Sem data de fim"
                      error={pairEndError}
                      helpText="A Shopify encerra a campanha sozinha nesse horário. Em branco = sem fim."
                    />
                  </InlineGrid>
                  <Checkbox
                    label="Ativar campanha ao salvar"
                    checked={pairsEnabled}
                    onChange={setPairsEnabled}
                  />
                </BlockStack>
              </Card>
            </BlockStack>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">
                  Como funciona
                </Text>
                <Text as="p" variant="bodySm">
                  1. Crie um grupo para cada campanha (ex.: Camisas UV50 — 40% na 2ª peça).
                </Text>
                <Text as="p" variant="bodySm">
                  2. Escolha as coleções e a % da 2ª peça de cada grupo.
                </Text>
                <Text as="p" variant="bodySm">
                  3. Defina o período e salve.
                </Text>
                <Divider />
                <Text as="p" variant="bodySm" tone="subdued">
                  As peças do MESMO grupo formam pares, da mais cara para a mais
                  barata; em cada par, a mais barata recebe a % (ex.: 40% OFF na 2ª
                  peça). Peças de grupos diferentes não formam par. Em quantidade
                  ímpar, a peça mais barata fica sem desconto (3 peças = 1 com
                  desconto).
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  Produto que está em mais de um grupo conta no de maior %. No
                  empate, vale o grupo mais acima da lista.
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  Até {MAX_GROUPS} grupos e 100 coleções por grupo.
                </Text>
                {hasDiscount && (
                  <InlineStack gap="200">
                    <Text as="span" variant="bodySm">
                      Status do desconto:
                    </Text>
                    <Badge tone={discountStatus === "ACTIVE" ? "success" : undefined}>
                      {discountStatus ?? "—"}
                    </Badge>
                  </InlineStack>
                )}
              </BlockStack>
            </Card>
          </Layout.Section>
        </Layout>

        {pairsValidation.error && groups.length > 0 && (
          <Text as="p" tone="critical" alignment="end">
            {pairsValidation.error}
          </Text>
        )}
        <InlineStack align="end">
          <Button
            variant="primary"
            onClick={handleSave}
            loading={isSubmitting && navigation.formData?.get("intent") === "save"}
            disabled={!canSave}
          >
            Salvar campanha de pares
          </Button>
        </InlineStack>

        <Divider />

        {/* ── Desconto Progressivo por Coleção ───────────────────────── */}
        <Text as="h2" variant="headingLg">
          Desconto Progressivo por Coleção
        </Text>
        <Text as="p" tone="subdued">
          Quanto mais unidades das coleções escolhidas o cliente tiver no
          carrinho, maior a % de desconto — aplicada a TODOS os itens elegíveis.
          A maior faixa se mantém acima do topo.
        </Text>

        {hasProgressive && progressiveConfig && (
          <Banner
            tone={progressiveConfig.enabled ? "success" : "warning"}
            title={
              progressiveConfig.enabled
                ? "Desconto progressivo ativo"
                : "Desconto progressivo desativado"
            }
          >
            <InlineStack gap="300" blockAlign="center">
              <Text as="p">
                {progressiveConfig.enabled
                  ? `${
                      (progressiveConfig.tiers || []).length
                    } faixa(s) em ${
                      (progressiveConfig.collections || []).length
                    } coleção(ões).`
                  : "A campanha está salva mas não está aplicando descontos."}
              </Text>
              <Button
                variant={progressiveConfig.enabled ? "plain" : "primary"}
                tone={progressiveConfig.enabled ? "critical" : undefined}
                onClick={handleToggleProgressive}
                loading={
                  isSubmitting &&
                  navigation.formData?.get("intent") === "toggle-progressive"
                }
              >
                {progressiveConfig.enabled ? "Desativar" : "Ativar"}
              </Button>
            </InlineStack>
          </Banner>
        )}

        {actionData?.success && actionData.action === "save-progressive" && (
          <Banner tone="success" title="Desconto progressivo salvo!">
            {actionData.warning && <p>{actionData.warning}</p>}
          </Banner>
        )}

        <Layout>
          <Layout.Section>
            <Card>
              <BlockStack gap="400">
                <Text as="h3" variant="headingMd">
                  Coleções elegíveis
                </Text>
                <Text as="p" tone="subdued">
                  As unidades de qualquer uma destas coleções somam para definir
                  a faixa de desconto.
                </Text>

                {progColls.length > 0 && (
                  <BlockStack gap="200">
                    {progColls.map((c) => (
                      <Box
                        key={c.id}
                        padding="300"
                        borderWidth="025"
                        borderColor="border"
                        borderRadius="200"
                      >
                        <InlineStack gap="400" blockAlign="center" align="space-between">
                          <InlineStack gap="300" blockAlign="center">
                            {c.image && (
                              <Thumbnail source={c.image} alt={c.title} size="small" />
                            )}
                            <Text as="span" variant="bodyMd">
                              {c.title}
                            </Text>
                          </InlineStack>
                          <Button
                            variant="plain"
                            tone="critical"
                            onClick={() => handleRemoveProgColl(c.id)}
                          >
                            Remover
                          </Button>
                        </InlineStack>
                      </Box>
                    ))}
                  </BlockStack>
                )}

                <Button onClick={handlePickProgColls}>
                  {progColls.length > 0 ? "Editar coleções" : "Selecionar coleções"}
                </Button>

                <Divider />

                <Text as="h3" variant="headingMd">
                  Faixas de desconto
                </Text>
                <Text as="p" tone="subdued" variant="bodySm">
                  A partir de N unidades elegíveis, aplica a % correspondente.
                </Text>

                <BlockStack gap="300">
                  {tiers.map((t, i) => (
                    <InlineStack key={i} gap="300" blockAlign="end">
                      <Box minWidth="140px">
                        <TextField
                          label="A partir de (unidades)"
                          type="number"
                          value={t.minQty}
                          onChange={(v) => handleTierChange(i, "minQty", v)}
                          autoComplete="off"
                          min={1}
                        />
                      </Box>
                      <Box minWidth="140px">
                        <TextField
                          label="Desconto"
                          type="number"
                          value={t.percentage}
                          onChange={(v) => handleTierChange(i, "percentage", v)}
                          suffix="%"
                          autoComplete="off"
                          min={1}
                          max={100}
                        />
                      </Box>
                      <Button
                        variant="plain"
                        tone="critical"
                        onClick={() => handleRemoveTier(i)}
                        disabled={tiers.length <= 1}
                      >
                        Remover
                      </Button>
                    </InlineStack>
                  ))}
                </BlockStack>

                <InlineStack>
                  <Button onClick={handleAddTier}>Adicionar faixa</Button>
                </InlineStack>

                <Divider />

                <Text as="h3" variant="headingMd">
                  Tags de pedido (opcional)
                </Text>
                <TextField
                  label="Tags"
                  value={progTagsInput}
                  onChange={setProgTagsInput}
                  autoComplete="off"
                  placeholder="ex.: promo-progressiva"
                  helpText="Separe por vírgula. Pedidos elegíveis a esta promo recebem estas tags. Deixe em branco para não rastrear."
                />

                <InlineStack align="end">
                  <Button
                    variant="primary"
                    onClick={handleSaveProgressive}
                    loading={
                      isSubmitting &&
                      navigation.formData?.get("intent") === "save-progressive"
                    }
                    disabled={!canSaveProgressive}
                  >
                    Salvar desconto progressivo
                  </Button>
                </InlineStack>
              </BlockStack>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <Card>
              <BlockStack gap="300">
                <Text as="h3" variant="headingMd">
                  Como funciona
                </Text>
                <Text as="p" variant="bodySm">
                  1. Escolha as coleções participantes.
                </Text>
                <Text as="p" variant="bodySm">
                  2. Defina as faixas (quantidade → %).
                </Text>
                <Text as="p" variant="bodySm">
                  3. Salve e ative a campanha.
                </Text>
                <Divider />
                <Text as="p" variant="bodySm" tone="subdued">
                  Ex.: 1 un → 5%, 2 un → 10%, 3+ un → 15%. Conta as unidades
                  totais das coleções; a maior faixa se mantém acima do topo.
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  Evite usar a mesma coleção nesta campanha e na de pares — os
                  dois descontos podem se somar no carrinho.
                </Text>
                {hasProgressive && (
                  <InlineStack gap="200">
                    <Text as="span" variant="bodySm">
                      Status do desconto:
                    </Text>
                    <Badge
                      tone={progressiveStatus === "ACTIVE" ? "success" : undefined}
                    >
                      {progressiveStatus ?? "—"}
                    </Badge>
                  </InlineStack>
                )}
              </BlockStack>
            </Card>
          </Layout.Section>
        </Layout>

        <Divider />

        {/* ── Campanha de Frete Grátis ───────────────────────────────── */}
        <Text as="h2" variant="headingLg">
          Campanha de Frete Grátis
        </Text>
        <Text as="p" tone="subdued">
          A opção de entrega mais barata fica grátis quando o carrinho tem
          qualquer item das coleções escolhidas OU quando o valor dos produtos
          atinge o valor mínimo (independente de coleção). O período é
          controlado pelas datas abaixo (a Shopify encerra automaticamente no
          fim).
        </Text>

        {hasShipping && shippingConfig && (
          <Banner
            tone={
              shippingPhase === "live"
                ? "success"
                : shippingPhase === "expired"
                  ? "critical"
                  : shippingPhase === "scheduled"
                    ? "info"
                    : "warning"
            }
            title={
              {
                live: "Frete grátis ativo",
                scheduled: "Frete grátis agendado",
                expired: "Campanha de frete encerrada",
                off: "Frete grátis desativado",
              }[shippingPhase]
            }
          >
            <InlineStack gap="300" blockAlign="center">
              <Text as="p">
                {shippingPhase === "expired"
                  ? `Encerrou em ${formatInTz(
                      shippingEndsAt,
                      shopTimeZone
                    )} e não está mais zerando o frete. Para reabrir, escolha uma nova data de fim e salve.`
                  : shippingPhase === "off"
                    ? "A campanha está salva mas não está zerando o frete."
                    : `${
                        shippingPhase === "scheduled"
                          ? `Começa em ${formatInTz(shippingStartsAt, shopTimeZone)}: `
                          : ""
                      }Frete grátis na opção mais barata para ${
                        (shippingConfig.collections || []).length
                      } coleção(ões)${
                        shippingConfig.minSubtotal > 0
                          ? ` ou acima de R$ ${Number(
                              shippingConfig.minSubtotal
                            ).toLocaleString("pt-BR", {
                              minimumFractionDigits: 2,
                            })}`
                          : ""
                      }${
                        shippingEndsAt
                          ? `, até ${formatInTz(shippingEndsAt, shopTimeZone)}`
                          : ""
                      }.`}
              </Text>
              {shippingPhase !== "expired" && (
                <Button
                  variant={shippingConfig.enabled ? "plain" : "primary"}
                  tone={shippingConfig.enabled ? "critical" : undefined}
                  onClick={handleToggleShipping}
                  loading={
                    isSubmitting &&
                    navigation.formData?.get("intent") === "toggle-shipping"
                  }
                >
                  {shippingConfig.enabled ? "Desativar" : "Ativar"}
                </Button>
              )}
            </InlineStack>
          </Banner>
        )}

        {actionData?.success && actionData.action === "save-shipping" && (
          <Banner tone="success" title="Campanha de frete salva!">
            {actionData.warning && <p>{actionData.warning}</p>}
          </Banner>
        )}

        <Layout>
          <Layout.Section>
            <Card>
              <BlockStack gap="400">
                <Text as="h3" variant="headingMd">
                  Coleções com frete grátis
                </Text>
                {shipColls.length > 0 && (
                  <BlockStack gap="200">
                    {shipColls.map((c) => (
                      <Box
                        key={c.id}
                        padding="300"
                        borderWidth="025"
                        borderColor="border"
                        borderRadius="200"
                      >
                        <InlineStack gap="400" blockAlign="center" align="space-between">
                          <InlineStack gap="300" blockAlign="center">
                            {c.image && (
                              <Thumbnail source={c.image} alt={c.title} size="small" />
                            )}
                            <Text as="span" variant="bodyMd">
                              {c.title}
                            </Text>
                          </InlineStack>
                          <Button
                            variant="plain"
                            tone="critical"
                            onClick={() => handleRemoveShipColl(c.id)}
                          >
                            Remover
                          </Button>
                        </InlineStack>
                      </Box>
                    ))}
                  </BlockStack>
                )}

                <Button onClick={handlePickShipColls}>
                  {shipColls.length > 0
                    ? "Editar coleções"
                    : "Selecionar coleções"}
                </Button>

                <Divider />

                <Text as="h3" variant="headingMd">
                  Valor mínimo do carrinho (opcional)
                </Text>
                <TextField
                  label="Frete grátis acima de"
                  type="number"
                  value={shipMinSubtotal}
                  onChange={setShipMinSubtotal}
                  prefix="R$"
                  autoComplete="off"
                  min={0}
                  step={0.01}
                  placeholder="ex.: 299"
                  helpText="Vale para o carrinho inteiro, independente de coleção. Usa o valor dos produtos APÓS descontos — um cupom que derrube o carrinho abaixo do limite tira o frete grátis. Deixe em branco para não usar."
                />

                <Divider />

                <Text as="h3" variant="headingMd">
                  Período da campanha
                </Text>
                <InlineGrid columns={{ xs: 1, sm: 2 }} gap="400">
                  <DateTimeField
                    label="Início"
                    value={shipStart}
                    onChange={setShipStart}
                    timeZone={shopTimeZone}
                    placeholder="Agora"
                    helpText="Deixe em branco para começar agora."
                  />
                  <DateTimeField
                    label="Fim"
                    value={shipEnd}
                    onChange={setShipEnd}
                    timeZone={shopTimeZone}
                    defaultTime={{ hour: 23, minute: 59 }}
                    placeholder="Sem data de fim"
                    error={shipEndError}
                    helpText="A Shopify encerra a campanha sozinha nesse horário. Em branco = sem fim."
                  />
                </InlineGrid>

                <Checkbox
                  label="Ativar campanha ao salvar"
                  checked={shipEnabled}
                  onChange={setShipEnabled}
                />

                <Divider />

                <Text as="h3" variant="headingMd">
                  Tags de pedido (opcional)
                </Text>
                <TextField
                  label="Tags"
                  value={shipTagsInput}
                  onChange={setShipTagsInput}
                  autoComplete="off"
                  placeholder="ex.: frete-gratis-promo"
                  helpText="Separe por vírgula. Pedidos em que o frete grátis desta campanha foi aplicado recebem estas tags. Deixe em branco para não rastrear."
                />

                <InlineStack align="end">
                  <Button
                    variant="primary"
                    onClick={handleSaveShipping}
                    loading={
                      isSubmitting &&
                      navigation.formData?.get("intent") === "save-shipping"
                    }
                    disabled={!canSaveShipping}
                  >
                    Salvar campanha de frete
                  </Button>
                </InlineStack>
              </BlockStack>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <Card>
              <BlockStack gap="300">
                <Text as="h3" variant="headingMd">
                  Como funciona
                </Text>
                <Text as="p" variant="bodySm">
                  1. Escolha as coleções participantes e/ou um valor mínimo.
                </Text>
                <Text as="p" variant="bodySm">
                  2. Defina o período (início e fim).
                </Text>
                <Text as="p" variant="bodySm">
                  3. Salve e ative a campanha.
                </Text>
                <Divider />
                <Text as="p" variant="bodySm" tone="subdued">
                  O frete grátis é aplicado na opção de entrega de menor custo
                  de cada grupo de entrega, quando há item de coleção elegível
                  OU o valor dos produtos atinge o mínimo.
                </Text>
                {hasShipping && (
                  <BlockStack gap="100">
                    <InlineStack gap="200">
                      <Text as="span" variant="bodySm">
                        Status:
                      </Text>
                      <Badge tone={shippingStatus === "ACTIVE" ? "success" : undefined}>
                        {shippingStatus ?? "—"}
                      </Badge>
                    </InlineStack>
                    {shippingEndsAt && (
                      <Text as="span" variant="bodySm" tone="subdued">
                        Encerra: {formatInTz(shippingEndsAt, shopTimeZone)}
                      </Text>
                    )}
                  </BlockStack>
                )}
              </BlockStack>
            </Card>
          </Layout.Section>
        </Layout>

        {/* ── Log de pedidos com frete grátis ────────────────────────── */}
        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between" blockAlign="center">
              <Text as="h3" variant="headingMd">
                Pedidos com a tag da campanha ({shippingOrders?.length ?? 0})
              </Text>
              <Button
                onClick={() => revalidator.revalidate()}
                loading={revalidator.state === "loading"}
              >
                Atualizar
              </Button>
            </InlineStack>
            <Text as="p" tone="subdued" variant="bodySm">
              Pedidos recentes que receberam a(s) tag(s) configurada(s) nesta
              campanha de frete grátis.
            </Text>
            {shippingOrders && shippingOrders.length > 0 ? (
              <DataTable
                columnContentTypes={["text", "text", "text", "text"]}
                headings={["Pedido", "Cliente", "Data/Hora", "Tags"]}
                rows={shippingOrders.map((o) => [
                  o.name,
                  o.customer,
                  new Date(o.createdAt).toLocaleString("pt-BR"),
                  (o.tags || []).join(", "),
                ])}
              />
            ) : (
              <Text as="p" tone="subdued">
                {!shippingHasTags
                  ? "Defina uma tag na campanha de frete grátis acima para começar a rastrear os pedidos aqui."
                  : "Nenhum pedido com essa(s) tag(s) ainda."}
              </Text>
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
