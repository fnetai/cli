use crate::FlowError;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    pub subtotal: f64,
    pub region: String,
}

#[derive(Serialize)]
pub struct Output {
    pub region: String,
    pub rate: f64,
    pub tax: f64,
    pub total: f64,
    pub runtime: &'static str,
}

pub fn default(input: Input) -> Result<Output, FlowError> {
    let rate = match input.region.as_str() {
        "EU" => 0.20,
        "US" => 0.08,
        "TR" => 0.18,
        other => {
            return Err(FlowError::new(format!("Unknown tax region: {other}"))
                .with_name("TaxError")
                .with_code("UNKNOWN_REGION")
                .with_status(404));
        }
    };
    let tax = (input.subtotal * rate * 100.0).round() / 100.0;
    let total = ((input.subtotal + tax) * 100.0).round() / 100.0;
    // In --cli-mode call, stdout is diverted to stderr and prefixed with [<step>] by the caller flow.
    println!(
        "taxed {} in {} ({}%)",
        input.subtotal,
        input.region,
        (rate * 100.0).round() as i64
    );
    Ok(Output {
        region: input.region,
        rate,
        tax,
        total,
        runtime: "rust",
    })
}
