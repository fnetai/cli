use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default = "default_name")]
    pub name: String,
}

fn default_name() -> String {
    "world".to_string()
}

#[derive(Serialize)]
pub struct Output {
    pub name: String,
    #[serde(rename = "hasSecret")]
    pub has_secret: bool,
    pub tail: String,
}

pub fn default(input: Input, ctx: &crate::Context) -> Result<Output, Box<dyn std::error::Error>> {
    let value = ctx.secret("api_key")?;
    let tail: String = value
        .chars()
        .rev()
        .take(4)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    Ok(Output {
        name: input.name,
        has_secret: !value.is_empty(),
        tail,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn host_provider_empty_refuses_even_when_env_is_set() {
        let ctx = crate::Context::with_secret_provider(|_| None);
        let err = crate::call_with_context(serde_json::json!({ "name": "Ada" }), &ctx)
            .expect_err("empty host provider must fail");
        let msg = err.to_string();
        assert!(
            msg.contains("The secret api_key is declared, and the host gave none when it was asked (context.secret)."),
            "unexpected host-empty error: {msg}"
        );
    }
}
