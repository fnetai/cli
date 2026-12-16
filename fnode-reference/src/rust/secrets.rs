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
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let has_secret = std::env::var("API_KEY").map(|v| !v.is_empty()).unwrap_or(false);
    Ok(Output {
        name: input.name,
        has_secret,
    })
}
