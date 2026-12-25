pub async fn run(url: String) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
    println!("A_req_start");
    let client = reqwest::Client::new();
    let res = client.get(&url).send().await?.error_for_status()?;
    Ok(res.json().await?)
}
