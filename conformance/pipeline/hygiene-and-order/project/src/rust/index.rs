use serde_json::Value;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    if input.get("fail").and_then(Value::as_bool) == Some(true) {
        return Err("line boom".into());
    }
    let ms = input.get("delayMs").and_then(Value::as_u64).unwrap_or(0);
    if ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
    if let Some(data) = input.get("data").and_then(Value::as_str) {
        return Ok(Value::String(serde_json::to_string(data)?));
    }
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), input.get("id").cloned().unwrap_or(Value::Null));
    if let Some(count) = input.get("count") {
        obj.insert("count".to_string(), count.clone());
    }
    Ok(Value::Object(obj))
}
