// Pares por GRUPOS de coleções (campanha "Descontos Personalizados", mode "pairs-groups").
//
// Regra (a mesma da function extensions/descontos-personalizados, em Rust e no JS de reserva):
//   - até 6 grupos, cada um com suas coleções e sua %;
//   - os pares se formam só DENTRO de cada grupo (1 calça + 1 boné não formam par);
//   - "X% na 2ª peça" (applyTo: "second", gravado pela tela): peças do grupo ordenadas da
//     mais cara para a mais barata e pareadas em sequência; a mais barata de cada par leva
//     a %. Ímpar: a mais barata de todas fica sem desconto. Grupos salvos antes dessa opção
//     (sem applyTo) seguem com a % nas duas peças até serem salvos de novo;
//   - um produto em mais de um grupo entra no de MAIOR % (empate: o primeiro da lista).
//
// Onde fica cada coisa (metafields da discount, namespace $app:descontos-personalizados):
//   - `config` (lido pela function, máx. 10.000 bytes ou a Shopify entrega vazio):
//       { enabled, mode: "pairs-groups", g0: [ids], g1: [ids], …,
//         groups: [{ id, percentage, applyTo: "second", enabled, orderTags }] }
//     A posição do grupo na lista é o slot N; as coleções dele ficam em `gN`, que vira a
//     variável $gN do input query da function.
//   - `ui` (só a tela lê): { groups: [{ id, name, collections: [{ id, title, image }] }] }.
//
// Sem dependências de servidor: usado pela tela (validação), pela action e pelo webhook.

export const PAIRS_GROUPS_MODE = "pairs-groups";
export const MAX_GROUPS = 6; // aliases g0..g5 do input query (custo máximo da query: 30)
export const MAX_COLLECTIONS_PER_GROUP = 100; // listas de variáveis da function: até 100 itens
export const MAX_CONFIG_BYTES = 9000; // a function não recebe metafield acima de 10.000 bytes

const byteLength = (s) => new TextEncoder().encode(s).length;

function newGroupId() {
  return Math.random().toString(36).slice(2, 8);
}

/** Grupo vazio para o botão "Adicionar grupo". */
export function emptyGroup(index = 0) {
  return {
    id: newGroupId(),
    name: `Grupo ${index + 1}`,
    collections: [],
    percentage: "40",
    enabled: true,
    orderTags: [],
  };
}

/**
 * Estado da tela a partir do que está salvo. Config antiga (sem `mode`: uma lista de coleções
 * e uma %) vira o Grupo 1, com o mesmo efeito no carrinho (todas as coleções pareiam juntas).
 */
export function pairsCampaignFromSaved(config, ui) {
  if (!config) return { enabled: true, groups: [] };

  if (config.mode === PAIRS_GROUPS_MODE) {
    const uiGroups = Array.isArray(ui?.groups) ? ui.groups : [];
    const groups = (Array.isArray(config.groups) ? config.groups : []).map((g, slot) => {
      const view = uiGroups.find((u) => u && u.id === g.id) || uiGroups[slot] || {};
      const ids = Array.isArray(config[`g${slot}`]) ? config[`g${slot}`] : [];
      const known = new Map((view.collections || []).map((c) => [c.id, c]));
      return {
        id: g.id || newGroupId(),
        name: view.name || `Grupo ${slot + 1}`,
        collections: ids.map((id) => known.get(id) || { id, title: id, image: null }),
        percentage: String(g.percentage ?? ""),
        enabled: g.enabled !== false,
        orderTags: Array.isArray(g.orderTags) ? g.orderTags : [],
        // Salvo na regra antiga (% nas duas peças): a tela avisa antes de salvar.
        legacyBoth: g.applyTo !== "second",
      };
    });
    return { enabled: config.enabled !== false, groups };
  }

  // Formato antigo.
  const collections = Array.isArray(config.collections)
    ? config.collections
    : (config.collectionIds || []).map((id) => ({ id, title: id, image: null }));
  return {
    enabled: config.enabled !== false,
    groups: [
      {
        id: newGroupId(),
        name: "Grupo 1",
        collections,
        percentage: String(typeof config.percentage === "number" ? config.percentage : 20),
        enabled: true,
        orderTags: Array.isArray(config.orderTags) ? config.orderTags : [],
        legacyBoth: true,
      },
    ],
  };
}

/**
 * Valida e monta os dois metafields. Retorna { error } ou { config, ui } (strings JSON).
 * `groups`: [{ id, name, collections: [{id,title,image}], percentage, enabled, orderTags }].
 */
export function buildPairsGroupsMetafields({ enabled, groups }) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return { error: "Adicione pelo menos um grupo." };
  }
  if (groups.length > MAX_GROUPS) {
    return { error: `No máximo ${MAX_GROUPS} grupos por campanha.` };
  }

  const config = { enabled: Boolean(enabled), mode: PAIRS_GROUPS_MODE, groups: [] };
  const ui = { groups: [] };

  for (const [slot, g] of groups.entries()) {
    const label = (g.name || "").trim() || `Grupo ${slot + 1}`;
    const ids = [...new Set((g.collections || []).map((c) => c.id).filter(Boolean))];
    if (ids.length === 0) {
      return { error: `${label}: selecione pelo menos uma coleção.` };
    }
    if (ids.length > MAX_COLLECTIONS_PER_GROUP) {
      return { error: `${label}: no máximo ${MAX_COLLECTIONS_PER_GROUP} coleções por grupo.` };
    }
    const pct = Number(g.percentage);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
      return { error: `${label}: informe um desconto inteiro entre 1 e 100%.` };
    }
    const id = g.id || newGroupId();
    config[`g${slot}`] = ids;
    config.groups.push({
      id,
      percentage: pct,
      applyTo: "second",
      enabled: g.enabled !== false,
      orderTags: [...new Set((g.orderTags || []).map((t) => String(t).trim()).filter(Boolean))],
    });
    const byId = new Map((g.collections || []).map((c) => [c.id, c]));
    ui.groups.push({
      id,
      name: label,
      collections: ids.map((cid) => {
        const c = byId.get(cid) || {};
        return { id: cid, title: c.title || cid, image: c.image || null };
      }),
    });
  }

  const configValue = JSON.stringify(config);
  if (byteLength(configValue) > MAX_CONFIG_BYTES) {
    return {
      error:
        "Configuração grande demais para a Shopify entregar à função de desconto. Use menos coleções (ou menos tags de pedido).",
    };
  }
  return { config: configValue, ui: JSON.stringify(ui) };
}

/** Grupos que a function aplica (mesma validação dela), na ordem/slot da lista. */
export function activeGroups(config) {
  if (!config || config.mode !== PAIRS_GROUPS_MODE || !Array.isArray(config.groups)) return [];
  return config.groups
    .slice(0, MAX_GROUPS)
    .map((g, slot) => ({ g, slot }))
    .filter(
      ({ g }) =>
        g && typeof g === "object" && !Array.isArray(g) && g.enabled !== false &&
        typeof g.percentage === "number" && g.percentage > 0
    )
    .map(({ g, slot }) => ({
      slot,
      percentage: Math.min(g.percentage, 100),
      collectionIds: new Set(Array.isArray(config[`g${slot}`]) ? config[`g${slot}`] : []),
      orderTags: Array.isArray(g.orderTags) ? g.orderTags.filter(Boolean) : [],
    }));
}

/** Todas as coleções da campanha (para a consulta de pertinência do webhook). */
export function pairsGroupsCollectionIds(config) {
  const ids = new Set();
  for (let slot = 0; slot < MAX_GROUPS; slot++) {
    for (const id of Array.isArray(config?.[`g${slot}`]) ? config[`g${slot}`] : []) ids.add(id);
  }
  return [...ids];
}

/** Índice (em `groups`) do grupo de MAIOR % que contém alguma das coleções; -1 se nenhum. */
export function assignGroup(productCollections, groups) {
  let best = -1;
  groups.forEach((grp, i) => {
    let member = false;
    for (const c of productCollections) {
      if (grp.collectionIds.has(c)) {
        member = true;
        break;
      }
    }
    if (member && (best < 0 || grp.percentage > groups[best].percentage)) best = i;
  });
  return best;
}
