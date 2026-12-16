use crate::FlowError;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    pub name: String,
    #[serde(default = "default_count")]
    pub count: i64,
    #[serde(default)]
    pub flag: bool,
    #[serde(default)]
    pub fail: bool,
}

fn default_count() -> i64 {
    1
}

#[derive(Serialize)]
pub struct Output {
    pub name: String,
    pub count: i64,
    pub flag: bool,
    pub runtime: String,
}

pub fn default(input: Input) -> Result<Output, FlowError> {
    if input.fail {
        return Err(FlowError::new("The counter has no matcha")
            .with_name("item.unknown")
            .with_code("NOT_ON_MENU")
            .with_status(404));
    }
    Ok(Output {
        name: input.name,
        count: input.count,
        flag: input.flag,
        runtime: "rust".to_string(),
    })
}
