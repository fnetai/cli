use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let file = input.get("file").cloned().unwrap_or(Value::Null);
    let path = file.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(mark) = input.get("mark").and_then(Value::as_str) {
        std::fs::write(mark, &path)?;
    }
    match input.get("then").and_then(Value::as_str) {
        Some("fail") => return Err("the file is not liked".into()),
        Some("wait") => tokio::time::sleep(std::time::Duration::from_secs(20)).await,
        _ => {}
    }
    let sha256 = std::fs::read(&path).ok().map(|bytes| {
        Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>()
    });
    Ok(json!({ "file": file, "exists": sha256.is_some(), "sha256": sha256 }))
}
