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
    pub message: String,
    pub runtime: &'static str,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output {
        message: format!("Hello, {}!", input.name),
        runtime: "rust",
    })
}
