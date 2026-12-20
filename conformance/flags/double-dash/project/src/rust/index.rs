use serde_json::Value;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(input)
}
