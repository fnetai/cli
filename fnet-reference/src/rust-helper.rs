use serde_json::{json, Value};

pub fn default(args: Value) -> Value {
    let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("world");
    json!({ "greeting": format!("Hello, {name}!") })
}

pub async fn shout(name: String) -> Result<String, crate::FlowError> {
    Ok(format!("{}!", name.to_uppercase()))
}
