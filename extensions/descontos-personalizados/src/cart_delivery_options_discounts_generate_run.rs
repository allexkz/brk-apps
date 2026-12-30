//! Descontos Personalizados — FRETE GRÁTIS por coleção ou por valor mínimo (versão Rust).
//!
//! Port 1:1 de `cart_delivery_options_discounts_generate_run.js` (mesmas regras e mesmo
//! formato de config; a documentação está no cabeçalho do arquivo JS). Zera a opção de
//! entrega mais barata de cada grupo quando o carrinho tem item de alguma coleção
//! configurada OU o valor dos produtos (após descontos) atinge `minSubtotal`.

use super::schema;
use crate::js;
use shopify_function::prelude::*;
use shopify_function::Result;

type Input = schema::cart_delivery_options_discounts_generate_run::DeliveryInput;
type Output = schema::CartDeliveryOptionsDiscountsGenerateRunResult;

fn empty() -> Result<Output> {
    Ok(Output { operations: vec![] })
}

#[shopify_function]
fn cart_delivery_options_discounts_generate_run(input: Input) -> Result<Output> {
    // Só atuamos sobre a classe de desconto de frete.
    if !input
        .discount()
        .discount_classes()
        .contains(&schema::DiscountClass::Shipping)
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

    // Pedido de troca (cupom com "TROCA", mesma regra da function de troca): o frete
    // grátis é o da troca ("FRETE GRÁTIS TROCA - BRK"). Os dois descontos de frete não
    // combinam entre si e a Shopify aplica só um; sem esta saída ela podia escolher o
    // da campanha.
    if input
        .entered_discount_codes()
        .iter()
        .any(|c| c.code().to_uppercase().contains("TROCA"))
    {
        return empty();
    }

    let lines = input.cart().lines();

    // Condição 1: há algum item de alguma coleção configurada no carrinho?
    let has_eligible_collection = lines.iter().any(|line| match line.merchandise() {
        schema::cart_delivery_options_discounts_generate_run::delivery_input::cart::lines::Merchandise::ProductVariant(v) => {
            *v.product().in_any_collection()
        }
        _ => false,
    });

    // Condição 2: o valor dos produtos (APÓS descontos) atinge o mínimo?
    // `Number(config.minSubtotal) || 0`
    let min_subtotal = js::to_number(js::get(config, "minSubtotal"));
    let min_subtotal = if min_subtotal.is_nan() { 0.0 } else { min_subtotal };
    let meets_min_subtotal = min_subtotal > 0.0 && {
        let product_total: f64 = lines
            .iter()
            .map(|l| l.cost().total_amount().amount().as_f64())
            .sum();
        product_total >= min_subtotal
    };

    if !has_eligible_collection && !meets_min_subtotal {
        return empty();
    }

    // Para cada grupo de entrega, zera a opção de menor custo (a primeira, em caso de
    // empate). Tudo numa única operação deliveryDiscountsAdd: a Shopify recusa mais de
    // uma operação do mesmo tipo (carrinho com mais de um grupo de entrega).
    let mut targets: Vec<schema::DeliveryDiscountCandidateTarget> = Vec::new();
    for group in input.cart().delivery_groups() {
        let options = group.delivery_options();
        let Some(first) = options.first() else { continue };
        let mut cheapest = first;
        for o in &options[1..] {
            if o.cost().amount().as_f64() < cheapest.cost().amount().as_f64() {
                cheapest = o;
            }
        }
        targets.push(schema::DeliveryDiscountCandidateTarget::DeliveryOption(
            schema::DeliveryOptionTarget {
                handle: cheapest.handle().clone(),
            },
        ));
    }

    if targets.is_empty() {
        return empty();
    }

    Ok(Output {
        operations: vec![schema::DeliveryOperation::DeliveryDiscountsAdd(
            schema::DeliveryDiscountsAddOperation {
                candidates: vec![schema::DeliveryDiscountCandidate {
                    associated_discount_code: None,
                    // Mensagem única: vira o título do desconto no pedido e é por ela que o
                    // webhook orders/create identifica o frete do app (web/app/order-tags.server.js).
                    message: Some("FRETE GRÁTIS - BRK".to_string()),
                    targets,
                    value: schema::DeliveryDiscountCandidateValue::Percentage(schema::Percentage {
                        value: Decimal(100.0),
                    }),
                }],
                selection_strategy: schema::DeliveryDiscountSelectionStrategy::All,
            },
        )],
    })
}
