use serde_json::Value;
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

fn seen() -> &'static Mutex<HashSet<String>> {
    static SEEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(HashSet::new()))
}

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let run_id = input
        .get("run_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut set = seen().lock().unwrap_or_else(|e| e.into_inner());
    if set.insert(run_id) {
        drop(set);
        println!("A_try1");
        return Err("first".into());
    }
    drop(set);
    println!("A_try2");
    Ok(Value::String("ok".to_string()))
}
