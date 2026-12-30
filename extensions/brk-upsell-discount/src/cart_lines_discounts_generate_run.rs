//! BRK Upsell — desconto do produto adicionado pela seção de upsell do carrinho (Rust).
//!
//! Port 1:1 de `cart_lines_discounts_generate_run.js` (mesmas regras e mesmo formato de
//! config; a documentação completa está no cabeçalho do arquivo JS). Resumo:
//!   - a linha com `_brk_upsell` = id da campanha recebe o desconto da campanha (`c[id]`);
//!   - só se o produto da linha está em `p` (anti-exploit) e se OUTRA linha, sem
//!     `_brk_upsell`, satisfaz a condição (`a`, `cp`, `cc`, `cg` ou `cm`);
//!   - no máximo `q` unidades com desconto por produto da campanha (0 = sem limite).
//!
//! Nada aqui pode derrubar o carrinho: sem `unwrap`/índices fora do lugar; config ausente,
//! inválida ou de tipo inesperado vira "sem desconto" para aquela campanha/linha.

use super::schema;
use shopify_function::prelude::*;
use shopify_function::Result;
use std::collections::BTreeMap;

type Line = schema::cart_lines_discounts_generate_run::input::cart::Lines;
type Product =
    schema::cart_lines_discounts_generate_run::input::cart::lines::merchandise::product_variant::Product;

const DEFAULT_MESSAGE: &str = "Oferta especial";

#[shopify_function]
fn cart_lines_discounts_generate_run(
    input: schema::cart_lines_discounts_generate_run::Input,
) -> Result<schema::CartLinesDiscountsGenerateRunResult> {
    let empty = || Ok(schema::CartLinesDiscountsGenerateRunResult { operations: vec![] });

    if !input
        .discount()
        .discount_classes()
        .contains(&schema::DiscountClass::Product)
    {
        return empty();
    }

    let Some(config) = input.discount().metafield().map(|m| m.json_value()) else {
        return empty();
    };
    let Some(JsonValue::Object(campaigns)) = get(config, "c") else {
        return empty();
    };

    let lines = input.cart().lines();

    // Linhas "normais" (gatilhos possíveis): com produto e sem `_brk_upsell`.
    let triggers: Vec<(&str, &Product)> = lines
        .iter()
        .filter(|l| upsell_of(l).is_none())
        .filter_map(|l| line_product(l).map(|p| (numeric_id(p.id()), p)))
        .collect();
    if triggers.is_empty() {
        return empty();
    }

    let mut budgets: BTreeMap<(&str, &str), f64> = BTreeMap::new();
    let mut candidates: Vec<schema::ProductDiscountCandidate> = Vec::new();

    for line in lines {
        let Some(campaign_id) = upsell_of(line) else { continue };
        let Some(product) = line_product(line) else { continue };
        let Some(cfg) = campaigns.get(campaign_id) else { continue };
        let pid = numeric_id(product.id());

        if !id_list(get(cfg, "p")).iter().any(|id| id == pid) {
            continue;
        }
        if !triggers.iter().any(|(tpid, tp)| matches_condition(cfg, tpid, tp)) {
            continue;
        }
        let Some(value) = discount_value(cfg) else { continue };

        let remaining = *budgets.entry((campaign_id, pid)).or_insert_with(|| {
            let q = js_number(get(cfg, "q"));
            if q == 0.0 {
                f64::INFINITY
            } else if q.is_finite() && q > 0.0 {
                q.floor()
            } else {
                1.0
            }
        });
        let qty = (f64::from(*line.quantity())).min(remaining);
        if qty < 1.0 {
            continue;
        }
        budgets.insert((campaign_id, pid), remaining - qty);

        let message = get(cfg, "l")
            .filter(|l| js_truthy(l))
            .and_then(js_string)
            .unwrap_or_else(|| DEFAULT_MESSAGE.to_string());

        candidates.push(schema::ProductDiscountCandidate {
            associated_discount_code: None,
            message: Some(message),
            prerequisites: None,
            targets: vec![schema::ProductDiscountCandidateTarget::CartLine(
                schema::CartLineTarget {
                    id: line.id().clone(),
                    quantity: Some(qty as i32),
                },
            )],
            value,
        });
    }

    if candidates.is_empty() {
        return empty();
    }

    Ok(schema::CartLinesDiscountsGenerateRunResult {
        operations: vec![schema::CartOperation::ProductDiscountsAdd(
            schema::ProductDiscountsAddOperation {
                selection_strategy: schema::ProductDiscountSelectionStrategy::All,
                candidates,
            },
        )],
    })
}

/// O produto-gatilho satisfaz alguma das condições da campanha?
fn matches_condition(cfg: &JsonValue, pid: &str, product: &Product) -> bool {
    if get(cfg, "a").map_or(false, js_truthy) {
        return true;
    }
    if id_list(get(cfg, "cp")).iter().any(|id| id == pid) {
        return true;
    }

    let wanted_colls = id_list(get(cfg, "cc"));
    if !wanted_colls.is_empty()
        && product.in_collections().iter().any(|m| {
            *m.is_member() && wanted_colls.iter().any(|w| w == numeric_id(m.collection_id()))
        })
    {
        return true;
    }

    let wanted_tags: Vec<String> = id_list(get(cfg, "cg")).iter().map(|t| t.to_lowercase()).collect();
    if !wanted_tags.is_empty()
        && product
            .has_tags()
            .iter()
            .any(|h| *h.has_tag() && wanted_tags.contains(&h.tag().to_lowercase()))
    {
        return true;
    }

    if let Some(JsonValue::Array(pairs)) = get(cfg, "cm") {
        for pair in pairs {
            let JsonValue::Array(p) = pair else { continue };
            let (Some(slot), wanted) = (p.first().and_then(js_string), p.get(1)) else { continue };
            // Cada alias (m0..m2) tem seu próprio tipo gerado: lê o jsonValue de cada um.
            let value = match slot.as_str() {
                "0" => product.m_0().map(|m| m.json_value()),
                "1" => product.m_1().map(|m| m.json_value()),
                "2" => product.m_2().map(|m| m.json_value()),
                _ => None,
            };
            if let Some(value) = value {
                if metafield_matches(value, wanted) {
                    return true;
                }
            }
        }
    }
    false
}

/// Valor vazio = basta o metafield existir. Listas casam por item; o resto, por igualdade
/// (sem diferenciar maiúsculas e espaços nas pontas).
fn metafield_matches(value: &JsonValue, wanted: Option<&JsonValue>) -> bool {
    let want = wanted
        .filter(|w| !matches!(w, JsonValue::Null))
        .and_then(js_string)
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let norm = |v: &JsonValue| js_string(v).map(|s| s.trim().to_lowercase());
    match value {
        JsonValue::Null => false,
        JsonValue::Array(items) => {
            if items.is_empty() {
                return false;
            }
            want.is_empty() || items.iter().any(|x| norm(x).as_deref() == Some(want.as_str()))
        }
        JsonValue::String(s) if s.trim().is_empty() => false,
        other => want.is_empty() || norm(other).as_deref() == Some(want.as_str()),
    }
}

fn discount_value(cfg: &JsonValue) -> Option<schema::ProductDiscountCandidateValue> {
    let v = js_number(get(cfg, "v"));
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    match get(cfg, "m").and_then(js_string).as_deref() {
        Some("p") => Some(schema::ProductDiscountCandidateValue::Percentage(
            schema::Percentage { value: Decimal(v.min(100.0)) },
        )),
        Some("f") => Some(schema::ProductDiscountCandidateValue::FixedAmount(
            schema::ProductDiscountCandidateFixedAmount {
                amount: Decimal((v * 100.0).round() / 100.0),
                applies_to_each_item: Some(true),
            },
        )),
        _ => None,
    }
}

// ── Helpers ──

fn line_product(line: &Line) -> Option<&Product> {
    match line.merchandise() {
        schema::cart_lines_discounts_generate_run::input::cart::lines::Merchandise::ProductVariant(v) => {
            Some(v.product())
        }
        _ => None,
    }
}

/// Id da campanha gravado na linha (`_brk_upsell`), se não vazio.
fn upsell_of(line: &Line) -> Option<&str> {
    line.upsell()
        .and_then(|a| a.value())
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
}

/// Extrai o id numérico de um GID.
fn numeric_id(gid: &str) -> &str {
    gid.rsplit('/').next().unwrap_or(gid)
}

fn get<'a>(v: &'a JsonValue, key: &str) -> Option<&'a JsonValue> {
    match v {
        JsonValue::Object(o) => o.get(key),
        _ => None,
    }
}

/// Ids/tags de uma lista JSON como strings (`String(id)` do JS).
fn id_list(v: Option<&JsonValue>) -> Vec<String> {
    match v {
        Some(JsonValue::Array(a)) => a.iter().filter_map(js_string).collect(),
        _ => Vec::new(),
    }
}

/// `Number(x)` do JS (ausente → NaN).
fn js_number(v: Option<&JsonValue>) -> f64 {
    match v {
        None => f64::NAN,
        Some(JsonValue::Null) => 0.0,
        Some(JsonValue::Boolean(b)) => *b as u8 as f64,
        Some(JsonValue::Number(n)) => *n,
        Some(JsonValue::String(s)) => {
            let s = s.trim();
            if s.is_empty() {
                0.0
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
        Some(_) => f64::NAN,
    }
}

/// `String(x)` do JS para ids/labels/valores (null/objetos/listas não viram texto).
fn js_string(v: &JsonValue) -> Option<String> {
    match v {
        JsonValue::String(s) => Some(s.clone()),
        JsonValue::Number(n) if n.fract() == 0.0 && n.abs() < 1e21 => Some(format!("{}", *n as i64)),
        JsonValue::Number(n) => Some(n.to_string()),
        JsonValue::Boolean(b) => Some(b.to_string()),
        _ => None,
    }
}

fn js_truthy(v: &JsonValue) -> bool {
    match v {
        JsonValue::Null => false,
        JsonValue::Boolean(b) => *b,
        JsonValue::Number(n) => *n != 0.0 && !n.is_nan(),
        JsonValue::String(s) => !s.is_empty(),
        _ => true,
    }
}
