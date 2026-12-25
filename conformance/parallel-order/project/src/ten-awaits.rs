pub async fn run() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    println!("A_start");
    for i in 0..10 {
        let _ = std::future::ready(i).await;
    }
    println!("A_end");
    Ok(())
}
