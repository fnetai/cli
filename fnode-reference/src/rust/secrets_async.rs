use crate::{Context, FlowError};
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
    pub tail: String,
}

pub async fn default(input: Input, ctx: &Context) -> Result<Output, FlowError> {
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
        tail,
    })
}
