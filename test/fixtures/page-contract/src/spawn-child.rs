use serde_json::{json, Value};

pub async fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let mark = input
        .get("mark")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let ignore_term = input
        .get("ignoreTerm")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let detached = input
        .get("detached")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let script = if ignore_term {
        "trap '' TERM; echo $$ > \"$1.tmp\" && mv \"$1.tmp\" \"$1\"; exec sleep 60"
    } else {
        "echo $$ > \"$1.tmp\" && mv \"$1.tmp\" \"$1\"; exec sleep 60"
    };
    if detached {
        let mut cmd = std::process::Command::new("sh");
        cmd.args(["-c", script, "sh", &mark])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
        let pid = child.id();
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        return Ok(json!({ "detached": true, "pid": pid }));
    }
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("sh")
            .args(["-c", script, "sh", &mark])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
    })
    .await
    .map_err(|e| format!("join failed: {e}"))?
    .map_err(|e| format!("spawn failed: {e}"))?;
    Ok(json!({ "code": status.code() }))
}
