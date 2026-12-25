use serde_json::Value;

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let url = input.get("url").and_then(Value::as_str).unwrap_or("");
    println!("A_req_start");
    let client = reqwest::Client::new();
    let res = client.get(url).send().await?.error_for_status()?;
    Ok(res.json().await?)
}
