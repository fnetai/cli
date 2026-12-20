use crate::{Context, FlowError};
use serde_json::{json, Value};

pub fn default(input: Value, ctx: &Context) -> Result<Value, FlowError> {
    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("read");
    let which = input.get("which").and_then(Value::as_str).unwrap_or("payment_key");
    if mode == "read_both_and_fail" {
        let k1 = ctx.secret("payment_key")?;
        let k2 = ctx.secret("mail_password")?;
        return Err(
            FlowError::new(format!("failed with {k1} and {k2}"))
                .with_name(format!("bad.{k1}"))
                .with_code(format!("CODE_{k2}"))
                .with_status(403),
        );
    }
    let value = ctx.secret(which)?;
    Ok(json!({ "ok": true, "value": value }))
}
