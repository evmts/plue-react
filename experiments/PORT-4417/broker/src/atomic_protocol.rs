//! Stands in for the engine's framing module. The frames are the same; what
//! differs is that the process answers requests until its input closes instead
//! of exiting after the first.
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

const PROTOCOL: &str = "flows-atomic/1";
pub(super) const HARD_LIMIT: usize = 256 * 1024 * 1024;

pub(super) fn serve(
    run: impl Fn(&Value, usize, usize) -> io::Result<Value>,
    rejection: impl Fn(&Value, &io::Error) -> Value,
    invalid: fn(&str) -> io::Error,
) -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut header = String::new();
    loop {
        header.clear();
        if input.by_ref().take(257).read_line(&mut header)? == 0 {
            return Ok(());
        }
        let mut fields = header.trim_end_matches('\n').split(' ');
        if fields.next() != Some(PROTOCOL) {
            return Err(invalid("invalid frame protocol"));
        }
        let mut number = || -> io::Result<usize> {
            let value = fields.next().and_then(|text| text.parse().ok());
            value.filter(|value| *value <= HARD_LIMIT).ok_or_else(|| invalid("invalid frame limit"))
        };
        let (length, request_limit, content, response) = (number()?, number()?, number()?, number()?);
        if length > request_limit {
            return Err(invalid("frame limit exceeded"));
        }
        let mut body = vec![0; length];
        input.read_exact(&mut body)?;
        let request: Value = serde_json::from_slice(&body).map_err(|_| invalid("invalid request JSON"))?;
        let answer = match run(&request, content, response) {
            Ok(value) => json!({"ok": true, "value": value}),
            Err(error) => rejection(&request, &error),
        };
        let mut encoded = serde_json::to_vec(&answer)?;
        if encoded.len() > response {
            encoded = serde_json::to_vec(&json!({"ok": false, "code": "EFBIG", "message": "response exceeds limit"}))?;
        }
        write!(output, "{PROTOCOL} {}\n", encoded.len())?;
        output.write_all(&encoded)?;
        output.flush()?;
    }
}

pub(super) fn publication_name() -> String {
    format!(".port-4417-private-{}", std::process::id())
}

/// The syscall name a rejection reports for each operation this benchmark sends.
pub(super) fn syscall(operation: &str) -> &'static str {
    match operation {
        "exists" => "access",
        "stat" => "stat",
        "resolve" => "lstat",
        "realPath" => "realpath",
        "readLink" => "readlink",
        "readDirectory" | "glob" => "scandir",
        "makeDirectory" => "mkdir",
        "rename" => "rename",
        "remove" => "unlink",
        _ => "open",
    }
}
