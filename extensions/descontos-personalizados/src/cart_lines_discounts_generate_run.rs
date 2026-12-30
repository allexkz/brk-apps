//! Descontos Personalizados — desconto de PRODUTO por coleção (versão Rust).
//!
//! Mesmas regras e mesmos formatos de config de `cart_lines_discounts_generate_run.js`
//! (a documentação detalhada está no cabeçalho do arquivo JS):
//!   - modo pares (padrão, config antiga): X% em cada par completo de itens elegíveis; com
//!     quantidade ímpar, 1 unidade da linha de menor preço unitário fica sem desconto;
//!   - modo `pairs-groups`: até 6 grupos de coleções, cada um com sua %. Os pares se formam
//!     dentro de cada grupo; um produto em mais de um grupo entra no de MAIOR % (empate:
//!     o primeiro da lista). A pertinência vem dos aliases g0..g5 do input query, que
//!     recebem as chaves `g0`..`g5` (ids de coleção) do metafield de config. Com
//!     `applyTo: "second"` (gravado pela tela), a % vai só na peça mais barata de cada par
//!     ("40% OFF na 2ª peça"); sem isso, nas duas peças (grupos salvos antes dessa opção);
//!   - modo `progressive`: a faixa de maior `minQty` atingida vale para todas as unidades.

use super::schema;
use crate::js;
use shopify_function::prelude::*;
use shopify_function::Result;

type Input = schema::cart_lines_discounts_generate_run::CartInput;
type Line = schema::cart_lines_discounts_generate_run::cart_input::cart::Lines;
type Product =
    schema::cart_lines_discounts_generate_run::cart_input::cart::lines::merchandise::product_variant::Product;
type Output = schema::CartLinesDiscountsGenerateRunResult;
type Target = schema::ProductDiscountCandidateTarget;

/// Quantidade de aliases g0..g5 no input query (limite de custo da query: 30).
const MAX_GROUPS: usize = 6;

fn empty() -> Result<Output> {
    Ok(Output { operations: vec![] })
}

#[shopify_function]
fn cart_lines_discounts_generate_run(input: Input) -> Result<Output> {
    // Só atuamos sobre a classe de desconto de produto.
    if !input
        .discount()
        .discount_classes()
        .contains(&schema::DiscountClass::Product)
    {
        return empty();
    }

    // Configuração vinda do metafield do desconto (`!config || config.enabled === false`).
    let Some(config) = input.discount().metafield().map(|m| m.json_value()) else {
        return empty();
    };
    if !js::truthy(config) || js::is_false(js::get(config, "enabled")) {
        return empty();
    }

    let lines = input.cart().lines();

    // Modo progressivo e pares por grupos são campanhas à parte. Configs antigas não têm
    // `mode` e continuam caindo na lógica de pares única.
    match js::get(config, "mode") {
        Some(JsonValue::String(m)) if m == "progressive" => return run_progressive(lines, config),
        Some(JsonValue::String(m)) if m == "pairs-groups" => return run_pair_groups(lines, config),
        _ => {}
    }

    let percentage = js::number(js::get(config, "percentage")).unwrap_or(20.0);
    if !(percentage > 0.0) {
        return empty();
    }

    // Linhas elegíveis: variantes que pertencem a alguma coleção configurada.
    let eligible: Vec<&Line> = lines
        .iter()
        .filter(|l| product(l).is_some_and(|p| *p.in_any_collection()))
        .collect();

    let targets = pair_targets(&eligible);
    if targets.is_empty() {
        return empty();
    }
    discount(vec![candidate(percentage, targets)])
}

/// Pares por GRUPOS de coleções (ver `runPairGroups` no JS).
fn run_pair_groups(lines: &[Line], config: &JsonValue) -> Result<Output> {
    // Grupos válidos: posição na lista = slot do alias gN; ligado; % numérica > 0 (teto 100).
    // `applyTo: "second"` → a % vai só na peça mais barata de cada par; sem isso (grupos
    // salvos antes dessa opção) a % vai nas duas peças.
    let groups: Vec<(usize, f64, bool)> = match js::get(config, "groups") {
        Some(JsonValue::Array(a)) => a
            .iter()
            .take(MAX_GROUPS)
            .enumerate()
            .filter_map(|(slot, g)| {
                if !matches!(g, JsonValue::Object(_)) || js::is_false(js::get(g, "enabled")) {
                    return None;
                }
                let pct = js::number(js::get(g, "percentage"))?;
                let second =
                    matches!(js::get(g, "applyTo"), Some(JsonValue::String(s)) if s == "second");
                (pct > 0.0).then_some((slot, pct.min(100.0), second))
            })
            .collect(),
        _ => vec![],
    };
    if groups.is_empty() {
        return empty();
    }

    // Cada linha vai para o grupo de MAIOR % entre os que a contêm (empate: o primeiro).
    let mut buckets: Vec<Vec<&Line>> = vec![Vec::new(); groups.len()];
    for line in lines {
        let Some(p) = product(line) else { continue };
        let mut best: Option<usize> = None;
        for (i, (slot, pct, _)) in groups.iter().enumerate() {
            if in_group(p, *slot) && best.map_or(true, |b| *pct > groups[b].1) {
                best = Some(i);
            }
        }
        if let Some(b) = best {
            buckets[b].push(line);
        }
    }

    // Um candidato por grupo, com os pares formados só dentro dele.
    let candidates: Vec<schema::ProductDiscountCandidate> = groups
        .iter()
        .zip(&buckets)
        .filter_map(|((_, pct, second), bucket)| {
            if *second {
                let targets = second_item_targets(bucket);
                (!targets.is_empty()).then(|| {
                    candidate_with_message(
                        *pct,
                        format!("{}% OFF na 2ª peça", js::num_str(*pct)),
                        targets,
                    )
                })
            } else {
                let targets = pair_targets(bucket);
                (!targets.is_empty()).then(|| candidate(*pct, targets))
            }
        })
        .collect();
    if candidates.is_empty() {
        return empty();
    }
    discount(candidates)
}

/// "X% na 2ª peça": as unidades são ordenadas da mais cara para a mais barata (empate: a
/// ordem do carrinho) e pareadas em sequência (1ª+2ª, 3ª+4ª…); a mais barata de cada par
/// (posições ímpares) recebe o desconto. Na sobra ímpar, a última (a mais barata) fica de fora.
/// Contagem por linha sem expandir unidades: ímpares em [a, b) = b/2 - a/2.
fn second_item_targets(eligible: &[&Line]) -> Vec<Target> {
    let total_qty: i64 = eligible.iter().map(|l| *l.quantity() as i64).sum();
    let limit = (total_qty / 2) * 2;
    if limit == 0 {
        return vec![];
    }

    let unit_price =
        |l: &Line| l.cost().subtotal_amount().amount().as_f64() / *l.quantity() as f64;
    let mut order: Vec<usize> = (0..eligible.len()).collect();
    // sort_by é estável: no empate de preço, vale a ordem do carrinho.
    order.sort_by(|&a, &b| {
        unit_price(eligible[b])
            .partial_cmp(&unit_price(eligible[a]))
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut discounted = vec![0i64; eligible.len()];
    let mut pos = 0i64;
    for &i in &order {
        let qty = *eligible[i].quantity() as i64;
        let end = (pos + qty).min(limit);
        if end > pos {
            discounted[i] = end / 2 - pos / 2;
        }
        pos += qty;
    }

    eligible
        .iter()
        .zip(discounted)
        .filter(|(_, qty)| *qty > 0)
        .map(|(l, qty)| cart_line_target(l, qty))
        .collect()
}

/// Pares de um conjunto de linhas: floor(Q/2)*2 unidades com desconto; na sobra ímpar,
/// 1 unidade da linha de menor preço unitário fica de fora (a primeira, no empate).
fn pair_targets(eligible: &[&Line]) -> Vec<Target> {
    let total_qty: i64 = eligible.iter().map(|l| *l.quantity() as i64).sum();
    let discounted_units = (total_qty / 2) * 2;
    if discounted_units == 0 {
        return vec![];
    }

    let mut target_qty: Vec<i64> = eligible.iter().map(|l| *l.quantity() as i64).collect();
    if total_qty - discounted_units == 1 {
        let unit_price =
            |l: &Line| l.cost().subtotal_amount().amount().as_f64() / *l.quantity() as f64;
        let mut cheapest = 0;
        for i in 1..eligible.len() {
            if unit_price(eligible[i]) < unit_price(eligible[cheapest]) {
                cheapest = i;
            }
        }
        target_qty[cheapest] -= 1;
    }

    eligible
        .iter()
        .zip(target_qty)
        .filter(|(_, qty)| *qty > 0)
        .map(|(l, qty)| cart_line_target(l, qty))
        .collect()
}

/// Desconto PROGRESSIVO por coleção (ver `runProgressive` no JS).
fn run_progressive(lines: &[Line], config: &JsonValue) -> Result<Output> {
    // Faixas válidas, ordenadas da menor para a maior quantidade (sort estável, como o JS).
    let mut tiers: Vec<(f64, f64)> = match js::get(config, "tiers") {
        Some(JsonValue::Array(a)) => a
            .iter()
            .filter(|t| js::truthy(t))
            .filter_map(|t| {
                let min_qty = js::number(js::get(t, "minQty"))?;
                let pct = js::number(js::get(t, "percentage"))?;
                (min_qty >= 1.0 && pct > 0.0).then_some((min_qty, pct))
            })
            .collect(),
        _ => vec![],
    };
    if tiers.is_empty() {
        return empty();
    }
    tiers.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    // Linhas elegíveis: variantes que pertencem a alguma coleção configurada.
    let eligible: Vec<&Line> = lines
        .iter()
        .filter(|l| product(l).is_some_and(|p| *p.in_any_collection()))
        .collect();
    if eligible.is_empty() {
        return empty();
    }

    let total_qty = eligible.iter().map(|l| *l.quantity() as i64).sum::<i64>() as f64;

    // Maior faixa cujo minQty ainda cabe na quantidade total.
    let mut selected = None;
    for tier in &tiers {
        if tier.0 <= total_qty {
            selected = Some(tier.1);
        } else {
            break;
        }
    }
    let Some(percentage) = selected else {
        return empty();
    };

    // Aplica a % a todas as unidades elegíveis.
    let targets = eligible
        .iter()
        .map(|l| cart_line_target(l, *l.quantity() as i64))
        .collect();

    discount(vec![candidate(percentage, targets)])
}

/// Produto da linha quando ela é uma variante (`__typename === 'ProductVariant'`).
fn product(line: &Line) -> Option<&Product> {
    match line.merchandise() {
        schema::cart_lines_discounts_generate_run::cart_input::cart::lines::Merchandise::ProductVariant(v) => {
            Some(v.product())
        }
        _ => None,
    }
}

/// `product.g{slot} === true` (alias `inAnyCollection(ids: $g{slot})`).
fn in_group(p: &Product, slot: usize) -> bool {
    match slot {
        0 => *p.g_0(),
        1 => *p.g_1(),
        2 => *p.g_2(),
        3 => *p.g_3(),
        4 => *p.g_4(),
        5 => *p.g_5(),
        _ => false,
    }
}

fn cart_line_target(line: &Line, qty: i64) -> Target {
    Target::CartLine(schema::CartLineTarget {
        id: line.id().clone(),
        quantity: Some(qty as i32),
    })
}

fn candidate(percentage: f64, targets: Vec<Target>) -> schema::ProductDiscountCandidate {
    candidate_with_message(percentage, format!("{}% OFF", js::num_str(percentage)), targets)
}

fn candidate_with_message(
    percentage: f64,
    message: String,
    targets: Vec<Target>,
) -> schema::ProductDiscountCandidate {
    schema::ProductDiscountCandidate {
        associated_discount_code: None,
        prerequisites: None,
        message: Some(message),
        targets,
        value: schema::ProductDiscountCandidateValue::Percentage(schema::Percentage {
            value: Decimal(percentage),
        }),
    }
}

fn discount(candidates: Vec<schema::ProductDiscountCandidate>) -> Result<Output> {
    Ok(Output {
        operations: vec![schema::CartOperation::ProductDiscountsAdd(
            schema::ProductDiscountsAddOperation {
                selection_strategy: schema::ProductDiscountSelectionStrategy::All,
                candidates,
            },
        )],
    })
}
