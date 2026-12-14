use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default)]
    pub text: String,
}

#[derive(Serialize)]
pub struct Output {
    pub text: String,
    pub hex: String,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let encoded = hex::encode(input.text.as_bytes());
    Ok(Output {
        text: input.text,
        hex: encoded,
    })
}
