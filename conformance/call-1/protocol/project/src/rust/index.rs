use crate::{Context, FlowError};
use serde_json::{json, Value};

pub fn default(input: Value, ctx: &Context) -> Result<Value, Box<dyn std::error::Error>> {
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("echo");
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    let count = input.get("count").and_then(Value::as_i64).unwrap_or(0);

    match mode {
        "echo" => Ok(json!({ "ok": true, "name": name, "count": count })),
        "null_result" => Ok(Value::Null),
        "non_finite" => Ok(json!({ "n": Value::Null, "inf": Value::Null, "ninf": Value::Null, "arr": [Value::Null] })),
        "noisy" => {
            println!("CORE_STDOUT_NOISE");
            Ok(json!({ "ok": true, "name": name }))
        }
        "secret_ok" => {
            let val = ctx.secret("api_key")?;
            let tail = &val[val.len().saturating_sub(4)..];
            Ok(json!({ "ok": true, "tail": tail }))
        }
        "plain_err" => Err(Box::new(std::io::Error::other("plain boom"))),
        "flow_err" => Err(Box::new(
            FlowError::new("no matcha")
                .with_name("item.unknown")
                .with_code("NOT_ON_MENU")
                .with_status(404),
        )),
        "secret_err" => {
            let val = ctx.secret("api_key")?;
            Err(Box::new(
                FlowError::new(format!("leaked {val}"))
                    .with_name(format!("bad.{val}"))
                    .with_code(format!("CODE_{val}"))
                    .with_status(403),
            ))
        }
        _ => Ok(json!({ "ok": true, "name": name, "count": count })),
    }
}
