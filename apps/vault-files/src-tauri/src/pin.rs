//! The half of the key behind a PIN, and the count of wrong tries. Ten and it is gone.
use serde_json::{json, Value};
const TRIES: u64 = 10;

pub fn new(verifier: &str, share: &str) -> String {
    json!({ "verifier": verifier, "share": share, "tries": 0 }).to_string()
}

/// What to keep from now on (None: nothing any more) and the answer for the page.
pub fn open(kept: &[u8], verifier: &str) -> (Option<String>, String) {
    let Ok(mut v) = serde_json::from_slice::<Value>(kept) else { return (None, json!({ "left": 0 }).to_string()) };
    let right = v["verifier"].as_str().unwrap_or("").as_bytes();
    let same = !right.is_empty() && right.len() == verifier.len() && right.iter().zip(verifier.as_bytes()).fold(0, |a, (x, y)| a | (x ^ y)) == 0;
    if same {
        v["tries"] = json!(0);
        return (Some(v.to_string()), json!({ "share": v["share"] }).to_string());
    }
    let tries = v["tries"].as_u64().unwrap_or(TRIES) + 1;
    v["tries"] = json!(tries);
    let left = TRIES.saturating_sub(tries);
    ((left > 0).then(|| v.to_string()), json!({ "left": left }).to_string())
}

#[test]
fn ten_wrong_tries_end_it() {
    let mut kept = new("right", "half");
    for i in 1..10 {
        let (k, a) = open(kept.as_bytes(), "wrong");
        assert_eq!(a, format!(r#"{{"left":{}}}"#, 10 - i));
        kept = k.unwrap();
    }
    let (reset, a) = open(kept.as_bytes(), "right");
    assert_eq!(a, r#"{"share":"half"}"#);
    assert!(reset.unwrap().contains(r#""tries":0"#));
    assert_eq!(open(kept.as_bytes(), "wrong"), (None, r#"{"left":0}"#.into()));
}
