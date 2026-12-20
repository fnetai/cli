use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    match input.get("kind").and_then(Value::as_str) {
        Some("numbers") => Ok(json!({
            "z": 1.0_f64,
            "a": -0.0_f64,
            "m": 1.5_f64,
            "big": 1e21_f64,
            "small": 1e-7_f64
        })),
        Some("nil") => Ok(Value::Null),
        Some("primitives") => Ok(json!({
            "zero": 0,
            "flag": false,
            "empty": "",
            "nothing": Value::Null
        })),
        Some("hello") => Ok(Value::String("hello".to_string())),
        _ => Ok(json!({})),
    }
}
