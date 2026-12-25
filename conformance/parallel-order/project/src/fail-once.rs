use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

fn seen() -> &'static Mutex<HashSet<String>> {
    static SEEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SEEN.get_or_init(|| Mutex::new(HashSet::new()))
}

pub async fn run(run_id: String) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let mut set = seen().lock().unwrap();
    if set.insert(run_id) {
        drop(set);
        println!("A_try1");
        return Err("first".into());
    }
    drop(set);
    println!("A_try2");
    Ok("ok".to_string())
}
