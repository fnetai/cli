use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({
        "name": input.get("name").cloned().unwrap_or(Value::Null),
        "count": input.get("count").cloned().unwrap_or(Value::Null),
        "role": input.get("role").cloned().unwrap_or(Value::Null)
    }))
}
