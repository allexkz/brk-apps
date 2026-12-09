import {
  DiscountClass,
  ProductDiscountSelectionStrategy,
} from '../generated/api';

/**
 * @typedef {import("../generated/api").CartInput} RunInput
 * @typedef {import("../generated/api").CartLinesDiscountsGenerateRunResult} CartLinesDiscountsGenerateRunResult
 */

const EMPTY = { operations: [] };

/**
 * Desconto configurável por coleção, aplicado em PARES.
 *
 * Regra: para cada par completo de itens elegíveis (que pertencem a alguma das
 * coleções configuradas), aplica X% de desconto. A quantidade descontada é
 * floor(Q / 2) * 2, onde Q é a quantidade total de itens elegíveis no carrinho.
 * Quando sobra 1 unidade (Q ímpar), a unidade de MENOR preço unitário fica sem
 * desconto (maximiza o benefício do cliente).
 *
 * Configuração (metafield "$app:descontos-personalizados/config", JSON):
 *   { "enabled": true, "collectionIds": ["gid://shopify/Collection/123"], "percentage": 20 }
 * `collectionIds` também alimenta a variável $collectionIds do input query.
 *
 * @param {RunInput} input
 * @returns {CartLinesDiscountsGenerateRunResult}
 */
export function cartLinesDiscountsGenerateRun(input) {
  const { cart, discount } = input;

  // Só atuamos sobre a classe de desconto de produto.
  if (!discount.discountClasses.includes(DiscountClass.Product)) {
    return EMPTY;
  }

  // Configuração vinda do metafield do desconto.
  const config = discount.metafield?.jsonValue ?? null;
  if (!config || config.enabled === false) {
    return EMPTY;
  }

  // Modo progressivo (faixas por quantidade) é uma campanha à parte. Configs
  // antigas não têm `mode` e continuam caindo na lógica de pares abaixo.
  if (config.mode === 'progressive') {
    return runProgressive(cart, config);
  }
  if (config.mode === 'pairs-groups') {
    return runPairGroups(cart, config);
  }

  const percentage =
    typeof config.percentage === 'number' ? config.percentage : 20;
  if (percentage <= 0) {
    return EMPTY;
  }

  // Linhas elegíveis: variantes que pertencem a alguma coleção configurada.
  const eligible = cart.lines.filter(
    (line) =>
      line.merchandise.__typename === 'ProductVariant' &&
      line.merchandise.product?.inAnyCollection === true,
  );
  if (eligible.length === 0) {
    return EMPTY;
  }

  // Quantidade total elegível e quantas unidades entram no desconto (pares).
  const totalQty = eligible.reduce((sum, line) => sum + line.quantity, 0);
  const discountedUnits = Math.floor(totalQty / 2) * 2;
  if (discountedUnits === 0) {
    return EMPTY;
  }

  // Preço unitário de cada linha para decidir a sobra ímpar.
  const lines = eligible.map((line) => ({
    id: line.id,
    quantity: line.quantity,
    unitPrice: parseFloat(line.cost.subtotalAmount.amount) / line.quantity,
  }));

  // Por padrão, descontamos a quantidade inteira de cada linha elegível.
  const targetQty = new Map(lines.map((l) => [l.id, l.quantity]));

  // Sobra ímpar (0 ou 1): remove 1 unidade do desconto na linha de menor preço.
  if (totalQty - discountedUnits === 1) {
    const cheapest = lines.reduce(
      (min, l) => (l.unitPrice < min.unitPrice ? l : min),
      lines[0],
    );
    targetQty.set(cheapest.id, targetQty.get(cheapest.id) - 1);
  }

  // Um único candidato com um target por linha (cada um com sua quantidade).
  const targets = [];
  for (const l of lines) {
    const qty = targetQty.get(l.id);
    if (qty > 0) {
      targets.push({ cartLine: { id: l.id, quantity: qty } });
    }
  }
  if (targets.length === 0) {
    return EMPTY;
  }

  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: ProductDiscountSelectionStrategy.All,
          candidates: [
            {
              message: `${percentage}% OFF`,
              targets,
              value: { percentage: { value: percentage } },
            },
          ],
        },
      },
    ],
  };
}

/** Quantidade de aliases g0..g5 no input query (limite de custo da query: 30). */
const MAX_GROUPS = 6;

/**
 * Pares por GRUPOS de coleções: cada grupo tem suas coleções e sua %, e os pares
 * se formam só DENTRO de cada grupo (1 calça + 1 boné não formam par).
 *
 * Um produto que está em mais de um grupo entra no de MAIOR % (empate: o primeiro
 * da lista). Em cada grupo vale a mesma regra dos pares: floor(Q/2)*2 unidades com
 * desconto e, na sobra ímpar, a unidade de menor preço unitário fica de fora.
 *
 * Configuração (metafield "$app:descontos-personalizados/config", JSON):
 *   { "enabled": true, "mode": "pairs-groups",
 *     "g0": ["gid://shopify/Collection/1"], "g1": ["gid://shopify/Collection/2"],
 *     "groups": [ { "id": "a1", "percentage": 15, "enabled": true, "orderTags": [] },
 *                 { "id": "b2", "percentage": 20, "enabled": true, "orderTags": [] } ] }
 * A posição do grupo na lista é o slot N: as coleções dele ficam na chave `gN`, que
 * vira a variável $gN do input query (alias `gN: inAnyCollection(ids: $gN)`).
 *
 * @param {RunInput["cart"]} cart
 * @param {*} config
 * @returns {CartLinesDiscountsGenerateRunResult}
 */
function runPairGroups(cart, config) {
  const groups = (Array.isArray(config.groups) ? config.groups : [])
    .slice(0, MAX_GROUPS)
    .map((g, slot) => ({ g, slot }))
    .filter(
      ({ g }) =>
        g &&
        typeof g === 'object' &&
        !Array.isArray(g) &&
        g.enabled !== false &&
        typeof g.percentage === 'number' &&
        g.percentage > 0,
    )
    .map(({ g, slot }) => ({
      slot,
      percentage: Math.min(g.percentage, 100),
      // "second": a % vai só na peça mais barata de cada par. Sem isso (grupos salvos
      // antes dessa opção), a % vai nas duas peças.
      second: g.applyTo === 'second',
    }));
  if (groups.length === 0) {
    return EMPTY;
  }

  // Cada linha vai para o grupo de MAIOR % entre os que a contêm (empate: o primeiro).
  const buckets = groups.map(() => []);
  for (const line of cart.lines) {
    if (line.merchandise.__typename !== 'ProductVariant') continue;
    const product = line.merchandise.product;
    let best = -1;
    groups.forEach((grp, i) => {
      if (
        product?.[`g${grp.slot}`] === true &&
        (best < 0 || grp.percentage > groups[best].percentage)
      ) {
        best = i;
      }
    });
    if (best >= 0) buckets[best].push(line);
  }

  const candidates = [];
  groups.forEach((grp, i) => {
    const targets = grp.second
      ? secondItemTargets(buckets[i])
      : pairTargets(buckets[i]);
    if (targets.length > 0) {
      candidates.push({
        message: grp.second
          ? `${grp.percentage}% OFF na 2ª peça`
          : `${grp.percentage}% OFF`,
        targets,
        value: { percentage: { value: grp.percentage } },
      });
    }
  });
  if (candidates.length === 0) {
    return EMPTY;
  }

  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: ProductDiscountSelectionStrategy.All,
          candidates,
        },
      },
    ],
  };
}

/**
 * "X% na 2ª peça": unidades ordenadas da mais cara para a mais barata (empate: ordem
 * do carrinho) e pareadas em sequência (1ª+2ª, 3ª+4ª…); a mais barata de cada par
 * (posições ímpares) recebe o desconto. Na sobra ímpar, a última (a mais barata) fica
 * de fora. Contagem por linha sem expandir unidades: ímpares em [a, b) = b/2 - a/2.
 * @param {RunInput["cart"]["lines"]} eligible
 */
function secondItemTargets(eligible) {
  const totalQty = eligible.reduce((sum, line) => sum + line.quantity, 0);
  const limit = Math.floor(totalQty / 2) * 2;
  if (limit === 0) return [];

  const unitPrice = (line) =>
    parseFloat(line.cost.subtotalAmount.amount) / line.quantity;
  const order = eligible
    .map((line, i) => ({ i, price: unitPrice(line) }))
    .sort((a, b) => b.price - a.price || a.i - b.i);

  const discounted = eligible.map(() => 0);
  let pos = 0;
  for (const { i } of order) {
    const end = Math.min(pos + eligible[i].quantity, limit);
    if (end > pos) {
      discounted[i] = Math.floor(end / 2) - Math.floor(pos / 2);
    }
    pos += eligible[i].quantity;
  }

  const targets = [];
  eligible.forEach((line, i) => {
    if (discounted[i] > 0) {
      targets.push({ cartLine: { id: line.id, quantity: discounted[i] } });
    }
  });
  return targets;
}

/**
 * Targets dos pares de um conjunto de linhas (mesma regra do modo pares único).
 * @param {RunInput["cart"]["lines"]} eligible
 */
function pairTargets(eligible) {
  const totalQty = eligible.reduce((sum, line) => sum + line.quantity, 0);
  const discountedUnits = Math.floor(totalQty / 2) * 2;
  if (discountedUnits === 0) return [];

  const lines = eligible.map((line) => ({
    id: line.id,
    quantity: line.quantity,
    unitPrice: parseFloat(line.cost.subtotalAmount.amount) / line.quantity,
  }));
  const targetQty = lines.map((l) => l.quantity);
  if (totalQty - discountedUnits === 1) {
    let cheapest = 0;
    lines.forEach((l, i) => {
      if (l.unitPrice < lines[cheapest].unitPrice) cheapest = i;
    });
    targetQty[cheapest] -= 1;
  }

  const targets = [];
  lines.forEach((l, i) => {
    if (targetQty[i] > 0) {
      targets.push({ cartLine: { id: l.id, quantity: targetQty[i] } });
    }
  });
  return targets;
}

/**
 * Desconto PROGRESSIVO por coleção: quanto mais unidades elegíveis no carrinho,
 * maior a % aplicada a TODAS as unidades elegíveis.
 *
 * A faixa vencedora é a de maior `minQty` cujo `minQty <= totalQty`. Acima da
 * última faixa configurada, a maior faixa se mantém. Abaixo da menor, sem
 * desconto.
 *
 * Configuração (metafield "$app:descontos-personalizados/config", JSON):
 *   { "enabled": true, "mode": "progressive",
 *     "collectionIds": ["gid://shopify/Collection/123"],
 *     "tiers": [ { "minQty": 1, "percentage": 5 },
 *                { "minQty": 2, "percentage": 10 },
 *                { "minQty": 3, "percentage": 15 } ] }
 *
 * @param {RunInput["cart"]} cart
 * @param {*} config
 * @returns {CartLinesDiscountsGenerateRunResult}
 */
function runProgressive(cart, config) {
  // Faixas válidas, ordenadas da menor para a maior quantidade.
  const tiers = (Array.isArray(config.tiers) ? config.tiers : [])
    .filter(
      (t) =>
        t &&
        typeof t.minQty === 'number' &&
        t.minQty >= 1 &&
        typeof t.percentage === 'number' &&
        t.percentage > 0,
    )
    .sort((a, b) => a.minQty - b.minQty);
  if (tiers.length === 0) {
    return EMPTY;
  }

  // Linhas elegíveis: variantes que pertencem a alguma coleção configurada.
  const eligible = cart.lines.filter(
    (line) =>
      line.merchandise.__typename === 'ProductVariant' &&
      line.merchandise.product?.inAnyCollection === true,
  );
  if (eligible.length === 0) {
    return EMPTY;
  }

  const totalQty = eligible.reduce((sum, line) => sum + line.quantity, 0);

  // Maior faixa cujo minQty ainda cabe na quantidade total.
  let selected = null;
  for (const tier of tiers) {
    if (tier.minQty <= totalQty) {
      selected = tier;
    } else {
      break;
    }
  }
  if (!selected) {
    return EMPTY;
  }

  const percentage = selected.percentage;

  // Aplica a % a todas as unidades elegíveis.
  const targets = eligible.map((line) => ({
    cartLine: { id: line.id, quantity: line.quantity },
  }));

  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: ProductDiscountSelectionStrategy.All,
          candidates: [
            {
              message: `${percentage}% OFF`,
              targets,
              value: { percentage: { value: percentage } },
            },
          ],
        },
      },
    ],
  };
}
