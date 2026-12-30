use serde_json::Value;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let ms = input.get("ms").and_then(Value::as_u64).unwrap_or(0);
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    if let Some(mark) = input.get("mark").and_then(Value::as_str) {
        std::fs::write(mark, "x")?;
    }
    Ok(Value::Null)
}
