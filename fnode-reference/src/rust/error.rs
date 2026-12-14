use crate::FlowError;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default)]
    pub item: String,
}

#[derive(Serialize)]
pub struct Output {
    pub item: String,
    pub price: f64,
}

pub fn default(input: Input) -> Result<Output, FlowError> {
    let price = match input.item.as_str() {
        "latte" => 4.5,
        "tea" => 2.5,
        "cookie" => 2.0,
        other => {
            return Err(FlowError::new(format!("The counter has no {other}"))
                .with_name("item.unknown")
                .with_code("NOT_ON_MENU")
                .with_status(404));
        }
    };

    Ok(Output {
        item: input.item,
        price,
    })
}
