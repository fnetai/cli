use serde_json::Value;

pub async fn default(_input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    println!("A_start");
    for i in 0..10 {
        let _ = std::future::ready(i).await;
    }
    println!("A_end");
    Ok(Value::Null)
}
