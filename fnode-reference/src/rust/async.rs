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
    pub async_mode: bool,
}

pub async fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    tokio::task::yield_now().await;
    Ok(Output {
        message: format!("Hello async, {}!", input.name),
        async_mode: true,
    })
}
