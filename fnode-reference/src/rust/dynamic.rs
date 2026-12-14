use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let items: Vec<String> = match input.get("items") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect(),
        Some(Value::String(single)) => vec![single.clone()],
        _ => vec![],
    };

    Ok(json!({
        "count": items.len(),
        "items": items,
        "mode": "dynamic"
    }))
}
