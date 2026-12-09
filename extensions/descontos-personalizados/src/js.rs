//! Helpers que reproduzem a semântica do JS original sobre o JSON da config
//! (`config.x`, `Number(x)`, truthiness, `${n}`), para o port em Rust devolver
//! exatamente a mesma saída que os arquivos `.js` da extensão.

use shopify_function::prelude::*;

/// `obj.key` do JS (ausente, ou `obj` não é objeto → `None`).
pub fn get<'a>(v: &'a JsonValue, key: &str) -> Option<&'a JsonValue> {
    match v {
        JsonValue::Object(o) => o.get(key),
        _ => None,
    }
}

/// `typeof x === 'number'` → o número.
pub fn number(v: Option<&JsonValue>) -> Option<f64> {
    match v {
        Some(JsonValue::Number(n)) => Some(*n),
        _ => None,
    }
}

/// `Number(x)` do JS (ausente → NaN).
pub fn to_number(v: Option<&JsonValue>) -> f64 {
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

/// Truthiness do JS (`if (x)`).
pub fn truthy(v: &JsonValue) -> bool {
    match v {
        JsonValue::Null => false,
        JsonValue::Boolean(b) => *b,
        JsonValue::Number(n) => *n != 0.0 && !n.is_nan(),
        JsonValue::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `x === false`.
pub fn is_false(v: Option<&JsonValue>) -> bool {
    matches!(v, Some(JsonValue::Boolean(false)))
}

/// `${n}` do JS para números finitos (20 → "20", 12.5 → "12.5").
pub fn num_str(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        n.to_string()
    }
}
