// --- Coach game history (owner 11-03) -------------------------------------------
// The Play card's local stats (src/game/coachGameHistory.ts): one JSON file `{ version: 1, games: [...] }` in the app
// data dir. Local only: nothing here talks to a network, and the bug report never reads it.
//
// Every read and the read-merge-write of an append run under a process-wide mutex AND an OS lock on a lock file beside
// the history, so two client windows appending at once both keep their games (Sol r1 P1). A write is the settings
// file's atomic write (unique temp + fsync + rename). Read outcomes are kept apart (Sol r1 P3):
//   - missing     no file yet;
//   - corrupt     the bytes are not a history (oversized, not UTF-8, not JSON, wrong shape / version): they are RENAMED
//                 to `coach-history.corrupt-<secs>-<n>.json` first; if that rename fails the call errors and the
//                 original stays where it is;
//   - unavailable any other read error: the call errors and nothing is written.
// Entries failing the record schema are never capped away silently: append copies the original file aside first.
// Every error string starts with "coach-history:" so the page can tell it from an older shell's "command not found".
use std::path::Path;

const COACH_HISTORY_FILE: &str = "coach-history.json";
const COACH_HISTORY_LOCK: &str = "coach-history.lock";
// Owner 12-10 (Statistics panel Q15): 1,000 games of ~8 KB each (the statsV2 block) with room to spare.
const MAX_COACH_HISTORY_BYTES: u64 = 16 * 1024 * 1024;
const COACH_HISTORY_CAP: usize = 1000;
static COACH_HISTORY_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn coach_err(what: impl std::fmt::Display) -> String {
    format!("coach-history: {what}")
}

struct CoachHistoryLock(#[allow(dead_code)] std::fs::File);

/// Held for the life of the value: the in-process mutex guard and the OS lock on the lock file.
fn lock_coach_history(dir: &Path) -> Result<(std::sync::MutexGuard<'static, ()>, CoachHistoryLock), String> {
    let guard = COACH_HISTORY_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::create_dir_all(dir).map_err(|e| coach_err(format!("mkdir failed: {e}")))?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(dir.join(COACH_HISTORY_LOCK))
        .map_err(|e| coach_err(format!("lock open failed: {e}")))?;
    crate::lock_or_unsupported(file.lock()).map_err(|e| coach_err(format!("lock failed: {e}")))?;
    Ok((guard, CoachHistoryLock(file)))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Moves the history aside (rename); a failure leaves it in place and errors.
fn quarantine_in(dir: &Path) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let target = dir.join(format!("coach-history.corrupt-{}-{}.json", now_ms(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::rename(dir.join(COACH_HISTORY_FILE), target).map_err(|e| coach_err(format!("quarantine failed: {e}")))
}

/// A COPY of the current bytes beside it (append, before it leaves out entries that fail valid_record). Errors when
/// the copy cannot be made, so the caller writes nothing.
fn quarantine_copy_in(dir: &Path) -> Result<(), String> {
    match std::fs::copy(dir.join(COACH_HISTORY_FILE), dir.join(format!("coach-history.invalid-{}.json", now_ms()))) {
        Ok(_) => Ok(()),
        Err(e) => Err(coach_err(format!("copy failed: {e}"))),
    }
}

enum Read {
    Missing,
    /// Was corrupt; moved aside.
    Quarantined,
    Ok(String, Vec<serde_json::Value>),
}

fn history_games(value: &serde_json::Value) -> Option<Vec<serde_json::Value>> {
    let obj = value.as_object()?;
    if obj.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return None;
    }
    obj.get("games")?.as_array().cloned()
}

/// Call with the lock held.
fn read_locked(dir: &Path) -> Result<Read, String> {
    let path = dir.join(COACH_HISTORY_FILE);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Read::Missing),
        Err(e) => return Err(coach_err(format!("read failed: {e}"))),
    };
    if !meta.is_file() {
        return Err(coach_err("the history path is not a file"));
    }
    if meta.len() > MAX_COACH_HISTORY_BYTES {
        quarantine_in(dir)?;
        return Ok(Read::Quarantined);
    }
    let bytes = std::fs::read(&path).map_err(|e| coach_err(format!("read failed: {e}")))?;
    let parsed = String::from_utf8(bytes).ok().and_then(|text| {
        serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| history_games(&v))
            .map(|games| (text, games))
    });
    match parsed {
        Some((text, games)) => Ok(Read::Ok(text, games)),
        None => {
            quarantine_in(dir)?;
            Ok(Read::Quarantined)
        }
    }
}

/// `<serverId>|<gameId>`: one record per game on one server (never the FUMBBL / Super FUMBBL category).
fn record_key(entry: &serde_json::Value) -> Option<String> {
    Some(format!("{}|{}", entry.get("serverId")?.as_str()?, entry.get("gameId")?.as_str()?))
}

/// The page's record schema (src/game/coachGameHistory.ts isCoachGameRecord), checked here too: an entry failing it is
/// never merged, deduped against or capped away - append copies the ORIGINAL file aside before it drops such entries.
fn valid_record(v: &serde_json::Value) -> bool {
    use serde_json::Value;
    let s = |o: &Value, k: &str| o.get(k).map_or(false, |x| x.is_string());
    let ne = |o: &Value, k: &str| o.get(k).and_then(|x| x.as_str()).map_or(false, |x| !x.is_empty());
    let n = |o: &Value, k: &str| o.get(k).and_then(|x| x.as_f64()).map_or(false, |x| x.is_finite());
    let b = |o: &Value, k: &str| o.get(k).map_or(false, |x| x.is_boolean());
    let one_of = |o: &Value, k: &str, opts: &[&str]| o.get(k).and_then(|x| x.as_str()).map_or(false, |x| opts.contains(&x));
    let pair = |o: &Value, k: &str| o.get(k).map_or(false, |p| p.is_object() && n(p, "for") && n(p, "against"));
    let luck = |l: &Value| l.is_object() && b(l, "measured") && b(l, "average") && ["n", "score", "expected", "z", "zShown"].iter().all(|k| n(l, k));
    if !v.is_object() {
        return false;
    }
    let team = &v["myTeam"];
    let opp = &v["opponent"];
    let luck_ok = v["luck"].is_object() && ["all", "block", "armour", "action"].iter().all(|k| luck(&v["luck"][*k]));
    let breaks = &v["armourBreaks"];
    ne(v, "gameId") && ne(v, "serverId") && n(v, "savedAt")
        && (v.get("finished").map_or(false, |f| f.is_null() || f.is_string()))
        && s(v, "server") && one_of(v, "serverKind", &["fumbbl", "super"]) && s(v, "ruleset") && s(v, "coach")
        && team.is_object() && s(team, "name") && s(team, "race")
        && opp.is_object() && s(opp, "coach") && s(opp, "name") && s(opp, "race")
        && one_of(v, "result", &["W", "D", "L"])
        && (v.get("conceded").map_or(false, |c| c.is_null() || c.as_str().map_or(false, |c| c == "me" || c == "opponent")))
        && pair(v, "score") && pair(v, "tds") && pair(v, "cas") && luck_ok
        && (breaks.is_null() && v.get("armourBreaks").is_some()
            || breaks.is_object() && n(breaks, "actual") && n(breaks, "rolls") && n(breaks, "expected"))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoachHistoryLoad {
    /// "missing" | "corrupt" (moved aside, now missing) | "ok"
    state: &'static str,
    text: Option<String>,
}

fn load_in(dir: &Path) -> Result<CoachHistoryLoad, String> {
    let _lock = lock_coach_history(dir)?;
    Ok(match read_locked(dir)? {
        Read::Missing => CoachHistoryLoad { state: "missing", text: None },
        Read::Quarantined => CoachHistoryLoad { state: "corrupt", text: None },
        Read::Ok(text, _) => CoachHistoryLoad { state: "ok", text: Some(text) },
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoachHistoryAppend {
    written: usize,
    text: String,
}

/// Read -> (copy aside if it holds invalid entries) -> dedupe -> merge -> cap -> atomic write, all under the lock.
/// `records` = a JSON array of valid records (one finished game, or migrated localStorage games). Before ANY mutation,
/// a file holding an entry that fails valid_record is copied aside whole (`coach-history.invalid-<ms>.json`); if that
/// copy fails the call errors and nothing is written. Only then are the invalid entries left out of the new file, and
/// the cap removes only the oldest VALID entries (Sol r2 P4).
fn append_in(dir: &Path, records: &str) -> Result<CoachHistoryAppend, String> {
    append_with(dir, records, quarantine_copy_in)
}

/// append_in with the quarantine copy injected (the tests make it fail).
fn append_with(dir: &Path, records: &str, copy_aside: impl Fn(&Path) -> Result<(), String>) -> Result<CoachHistoryAppend, String> {
    let incoming: Vec<serde_json::Value> = serde_json::from_str::<serde_json::Value>(records)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .ok_or_else(|| coach_err("records must be a JSON array"))?;
    if !incoming.iter().all(valid_record) {
        return Err(coach_err("every record must be a valid history record"));
    }
    let _lock = lock_coach_history(dir)?;
    let (current_text, stored) = match read_locked(dir)? {
        Read::Ok(text, games) => (Some(text), games),
        _ => (None, Vec::new()),
    };
    let (mut games, invalid): (Vec<serde_json::Value>, Vec<serde_json::Value>) = stored.into_iter().partition(valid_record);
    let mut keys: std::collections::HashSet<String> = games.iter().filter_map(record_key).collect();
    let new: Vec<serde_json::Value> = incoming.into_iter().filter(|r| keys.insert(record_key(r).unwrap_or_default())).collect();
    let written = new.len();
    if written == 0 {
        let text = current_text.unwrap_or_else(|| "{\"version\":1,\"games\":[]}".into());
        return Ok(CoachHistoryAppend { written, text });
    }
    if !invalid.is_empty() {
        copy_aside(dir)?; // the original bytes, before anything changes
    }
    games.extend(new);
    let saved_at = |g: &serde_json::Value| g.get("savedAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
    games.sort_by(|a, b| saved_at(a).partial_cmp(&saved_at(b)).unwrap_or(std::cmp::Ordering::Equal));
    if games.len() > COACH_HISTORY_CAP {
        games.drain(0..games.len() - COACH_HISTORY_CAP);
    }
    let text = serde_json::json!({ "version": 1, "games": games }).to_string();
    if text.len() as u64 > MAX_COACH_HISTORY_BYTES {
        return Err(coach_err("history too large"));
    }
    super::atomic_write(dir, COACH_HISTORY_FILE, &text).map_err(coach_err)?;
    Ok(CoachHistoryAppend { written, text })
}

/// Owner 11-04 (Sol r1 P3): a CR that the rank bar's lookup returned AFTER its game's record was written. Under the
/// lock: read -> find the ONE valid record of `<server_id>|<game_id>` -> when it names `coach` as its opponent
/// (case-insensitive) and has no `opponentCr` yet, set ONLY `opponentCr` -> atomic write. Nothing else in the file
/// changes (no dedupe, merge, cap or quarantine). Ok(false) = nothing to patch (no such record, another opponent, a CR
/// already there, no history, or a non-finite CR).
fn patch_opponent_cr_in(dir: &Path, server_id: &str, game_id: &str, coach: &str, cr: f64) -> Result<bool, String> {
    if !cr.is_finite() {
        return Ok(false);
    }
    let _lock = lock_coach_history(dir)?;
    let mut games = match read_locked(dir)? {
        Read::Ok(_, games) => games,
        _ => return Ok(false),
    };
    let key = format!("{server_id}|{game_id}");
    let wanted = coach.trim().to_lowercase();
    let Some(entry) = games.iter_mut().find(|g| valid_record(g) && record_key(g).as_deref() == Some(key.as_str())) else {
        return Ok(false);
    };
    let opponent = entry["opponent"]["coach"].as_str().unwrap_or("").trim().to_lowercase();
    if opponent.is_empty() || opponent != wanted || entry.get("opponentCr").map_or(false, |v| v.as_f64().map_or(false, f64::is_finite)) {
        return Ok(false);
    }
    entry["opponentCr"] = serde_json::json!(cr);
    let text = serde_json::json!({ "version": 1, "games": games }).to_string();
    if text.len() as u64 > MAX_COACH_HISTORY_BYTES {
        return Err(coach_err("history too large"));
    }
    super::atomic_write(dir, COACH_HISTORY_FILE, &text).map_err(coach_err)?;
    Ok(true)
}

/// Owner 12-10 (Statistics panel): the per-game `statsV2` block a wire-log backfill (or "Rebuild from logs") built for
/// games the history ALREADY holds. Under the lock: read -> for each patch, the ONE valid record of
/// `<serverId>|<gameId>` whose coach is the patch's coach (case-insensitive) gets `statsV2` - only when it has none, or
/// always with `replace` - and nothing else in the file changes (no dedupe, merge, cap or quarantine) -> one atomic
/// write. The block's shape is the frontend's to check (coachGameHistory.isStatsV2Record drops a malformed one on read);
/// here it must be an object carrying a numeric `v`. Returns how many records changed and the file's text.
/// A stored statsV2 block of the current shape: the structure the page's sanitizer (coachGameHistory.ts sanitizeStatsV2)
/// requires, field by field, so a block the page would drop is never treated here as one to keep (Sol r3 #4). The page
/// still checks every figure's range; a block that passes here and fails there is a corrupt number, not a missing field.
fn usable_stats_v2(v: &serde_json::Value) -> bool {
    use serde_json::Value;
    // counts: whole numbers 0..=100_000 (coachGameHistory.ts STATS_V2_MAX_COUNT / v2Count)
    let num = |x: &Value| x.as_u64().map_or(false, |n| n <= 100_000);
    let list = |x: &Value, len: usize| x.as_array().map_or(false, |a| a.len() == len && a.iter().all(num));
    // Sol r4: a bucket as cleanBucket reads it - kinds of whole counts 1..=10_000 that sum to n, keys shaped "den|..."
    // (the full distribution parse stays on the TypeScript side), display counters optional (<= 16, finite, in range)
    // `signed`: the Dice pane's Block / Injury rows score below zero too (a skull is -6), bounded by 6 per trial (Sol r5)
    let bucket_of = |x: &Value, signed: bool| {
        let kinds_ok = x["kinds"].as_object().map_or(false, |k| {
            let mut sum: u64 = 0;
            let each = k.iter().all(|(key, c)| {
                key.len() <= 2000 && key.contains('|') && c.as_u64().map_or(false, |c| { sum += c; (1..=10_000).contains(&c) })
            });
            each && Some(sum) == x["n"].as_u64()
        });
        let counter_ok = match x.get("c") {
            None => true,
            Some(c) => c.as_object().map_or(false, |c| c.len() <= 16 && c.iter().all(|(k, v)| k.len() <= 32
                && v.as_f64().map_or(false, |f| f.is_finite() && (0.0..=100_000.0).contains(&f)))),
        };
        let x6_ok = if signed {
            match (x["x6"].as_i64(), x["n"].as_u64()) { (Some(s), Some(n)) => s.unsigned_abs() <= 6 * n, _ => false }
        } else { num(&x["x6"]) };
        x.is_object() && num(&x["n"]) && x6_ok && num(&x["unmeasured"]) && kinds_ok && counter_ok
    };
    let bucket = |x: &Value| bucket_of(x, false);
    let roll = |x: &Value| x.is_object() && bucket(&x["b"]) && num(&x["rr"]);
    let counts = |x: &Value, keys: &[&str]| x.is_object() && keys.iter().all(|k| num(&x[*k]));
    let side = |x: &Value| {
        x.is_object()
            && x["dodge"].is_object()
            && ["2", "3", "4", "5"].iter().all(|b| roll(&x["dodge"][*b]))
            && roll(&x["rush"])
            && ["blockKd", "blockBad", "armour", "ko", "cas"].iter().all(|k| bucket(&x[*k]))
            // the Dice pane's Block / Injury rows: optional (records kept before them lack them)
            && ["block", "injury"].iter().all(|k| x.get(*k).map_or(true, |b| bucket_of(b, true)))
            && ["blocksGiven", "blocksReceived", "turns", "shortTurns", "down2Turns"].iter().all(|k| num(&x[*k]))
            && counts(&x["knockdowns"], &["oppBlock", "ownBlock", "dodge", "rush", "foul", "stab", "other"])
            && counts(&x["injured"], &["stun", "ko", "cas"])
            && counts(&x["missing"], &["cas", "ko", "sentOff", "reserve", "none"])
            && list(&x["pitch"], 12)
            && list(&x["injuryRaw"], 13)
    };
    let turn = |x: &Value| {
        x.is_object()
            && matches!(x["s"].as_u64(), Some(0 | 1))
            && x["to"].is_boolean()
            && num(&x["h"]) && num(&x["t"])
            && ["on", "blk", "kd", "ko", "cas"].iter().all(|k| list(&x[*k], 2))
            && x["lk"].as_array().map_or(false, |a| a.len() == 2 && a.iter().all(|f| f.as_f64().map_or(false, |f| f.is_finite() && f.abs() <= 1000.0)))
    };
    let toss = &v["toss"];
    v.is_object()
        && v["v"].as_u64() == Some(1)
        && matches!(v["source"].as_str(), Some("live" | "wire" | "replay"))
        && v["complete"].is_boolean()
        && v["sides"].as_array().map_or(false, |s| s.len() == 2 && s.iter().all(side))
        && v["turns"].as_array().map_or(false, |t| t.len() <= 200 && t.iter().all(turn))
        && toss.is_object()
        // Sol r4: both fields PRESENT (null allowed), as the TypeScript sanitizer reads them; `toss: {}` is not usable
        && toss.get("won").map_or(false, |w| w.is_null() || matches!(w.as_u64(), Some(0 | 1)))
        && toss.get("receive").map_or(false, |r| r.is_null() || r.is_boolean())
        && num(&v["kickoffs"])
        && list(&v["received"], 2)
}

fn patch_stats_v2_in(dir: &Path, patches: &str, replace: bool) -> Result<CoachHistoryAppend, String> {
    let incoming: Vec<serde_json::Value> = serde_json::from_str::<serde_json::Value>(patches)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .ok_or_else(|| coach_err("patches must be a JSON array"))?;
    let _lock = lock_coach_history(dir)?;
    let (current_text, mut games) = match read_locked(dir)? {
        Read::Ok(text, games) => (text, games),
        _ => return Ok(CoachHistoryAppend { written: 0, text: "{\"version\":1,\"games\":[]}".into() }),
    };
    let mut written = 0;
    for patch in &incoming {
        let (Some(server_id), Some(game_id), Some(coach)) = (patch["serverId"].as_str(), patch["gameId"].as_str(), patch["coach"].as_str()) else { continue };
        let block = &patch["statsV2"];
        if !block.is_object() || !block["v"].as_f64().map_or(false, f64::is_finite) {
            continue;
        }
        let key = format!("{server_id}|{game_id}");
        let wanted = coach.trim().to_lowercase();
        let Some(entry) = games.iter_mut().find(|g| valid_record(g) && record_key(g).as_deref() == Some(key.as_str())) else { continue };
        if wanted.is_empty() || entry["coach"].as_str().unwrap_or("").trim().to_lowercase() != wanted {
            continue;
        }
        // Sol r2 #7 / #5: a held block that is not a current one counts as none (so a fill can repair it), and a
        // complete block is never replaced by a partial one
        let held = entry.get("statsV2").filter(|v| usable_stats_v2(v));
        if let Some(held) = held {
            if !replace || (held["complete"].as_bool() == Some(true) && block["complete"].as_bool() != Some(true)) {
                continue;
            }
        }
        entry["statsV2"] = block.clone();
        written += 1;
    }
    if written == 0 {
        return Ok(CoachHistoryAppend { written, text: current_text });
    }
    let text = serde_json::json!({ "version": 1, "games": games }).to_string();
    if text.len() as u64 > MAX_COACH_HISTORY_BYTES {
        return Err(coach_err("history too large"));
    }
    super::atomic_write(dir, COACH_HISTORY_FILE, &text).map_err(coach_err)?;
    Ok(CoachHistoryAppend { written, text })
}

fn history_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    super::settings_dir(app).map_err(coach_err)
}

#[tauri::command]
pub fn coach_history_load(app: tauri::AppHandle) -> Result<CoachHistoryLoad, String> {
    load_in(&history_dir(&app)?)
}

#[tauri::command]
pub fn coach_history_append(app: tauri::AppHandle, records: String) -> Result<CoachHistoryAppend, String> {
    append_in(&history_dir(&app)?, &records)
}

#[tauri::command]
pub fn coach_history_patch_opponent_cr(app: tauri::AppHandle, server_id: String, game_id: String, coach: String, cr: f64) -> Result<bool, String> {
    patch_opponent_cr_in(&history_dir(&app)?, &server_id, &game_id, &coach, cr)
}

#[tauri::command]
pub fn coach_history_patch_stats_v2(app: tauri::AppHandle, patches: String, replace: bool) -> Result<CoachHistoryAppend, String> {
    patch_stats_v2_in(&history_dir(&app)?, &patches, replace)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(server: &str, game: &str, saved_at: u64) -> String {
        let luck = r#"{"measured":true,"average":false,"n":10,"score":1,"expected":1,"z":0.5,"zShown":0.5}"#;
        format!(
            concat!(
                r#"{{"gameId":"{game}","serverId":"{server}|host","server":"{server}","serverKind":"super","finished":null,"savedAt":{saved_at},"#,
                r#""ruleset":"BB2025","coach":"me","myTeam":{{"name":"T","race":"Orc"}},"opponent":{{"coach":"o","name":"O","race":"Elf"}},"#,
                r#""result":"W","conceded":null,"score":{{"for":1,"against":0}},"tds":{{"for":1,"against":0}},"cas":{{"for":0,"against":0}},"#,
                r#""luck":{{"all":{luck},"block":{luck},"armour":{luck},"action":{luck}}},"armourBreaks":null}}"#
            ),
            game = game, server = server, saved_at = saved_at, luck = luck
        )
    }
    #[test]
    fn patch_stats_v2_sets_the_block_on_the_coach_record_only() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_path_buf();
        append_in(&dir, &format!("[{},{}]", rec("fumbbl", "g1", 1), rec("fumbbl", "g2", 2))).unwrap();
        // a block of the full shape the page keeps; `tag` is told apart by its kick-off count
        let block = |complete: bool, tag: u64| {
            let bucket = serde_json::json!({ "n": 0, "x6": 0, "unmeasured": 0, "kinds": {}, "c": {} });
            let roll = serde_json::json!({ "b": bucket, "rr": 0 });
            let side = serde_json::json!({
                "dodge": { "2": roll, "3": roll, "4": roll, "5": roll }, "rush": roll,
                "blockKd": bucket, "blockBad": bucket, "armour": bucket, "ko": bucket, "cas": bucket,
                "blocksGiven": 0, "blocksReceived": 0, "turns": 0, "shortTurns": 0, "down2Turns": 0,
                "knockdowns": { "oppBlock": 0, "ownBlock": 0, "dodge": 0, "rush": 0, "foul": 0, "stab": 0, "other": 0 },
                "injured": { "stun": 0, "ko": 0, "cas": 0 }, "missing": { "cas": 0, "ko": 0, "sentOff": 0, "reserve": 0, "none": 0 },
                "pitch": vec![0; 12], "injuryRaw": vec![0; 13],
            });
            serde_json::json!({ "v": 1, "source": "wire", "complete": complete, "sides": [side, side],
                "turns": [{ "h": 1, "t": 1, "s": 0, "on": [11, 11], "blk": [0, 0], "kd": [0, 0], "ko": [0, 0], "cas": [0, 0], "to": false, "lk": [0.5, -0.5] }],
                "toss": { "won": 0, "receive": true }, "kickoffs": tag, "received": [0, 0] })
        };
        assert!(usable_stats_v2(&block(true, 1)));
        // Sol r4 #8: the shell reads a block as the page's sanitizer does
        let with = |f: &dyn Fn(&mut serde_json::Value)| { let mut b = block(true, 1); f(&mut b); usable_stats_v2(&b) };
        assert!(!with(&|b| b["toss"] = serde_json::json!({})), "toss fields must be present");
        assert!(with(&|b| b["toss"] = serde_json::json!({ "won": null, "receive": null })));
        assert!(!with(&|b| b["sides"][0]["armour"]["n"] = serde_json::json!(2)), "kinds must sum to n");
        assert!(with(&|b| b["sides"][0]["armour"] = serde_json::json!({ "n": 2, "x6": 6, "unmeasured": 0, "kinds": { "36|6:21": 2 } })), "counters optional");
        assert!(!with(&|b| b["sides"][0]["turns"] = serde_json::json!(1.5)), "whole counts only");
        assert!(with(&|b| b["sides"][1]["block"] = b["sides"][1]["ko"].clone()), "the Block row bucket is optional");
        assert!(with(&|b| b["sides"][1]["block"] = serde_json::json!({ "n": 2, "x6": -12, "unmeasured": 0, "kinds": { "36|-6:21,6:15": 2 } })), "a block score below zero (two skulls)");
        assert!(!with(&|b| b["sides"][1]["block"] = serde_json::json!({ "n": 2, "x6": -13, "unmeasured": 0, "kinds": { "36|-6:21,6:15": 2 } })), "but at most 6 a trial");
        assert!(!with(&|b| b["sides"][1]["injury"] = serde_json::json!({ "n": 1 })), "but checked when present");
        let p = |game: &str, coach: &str, complete: bool, tag: u64| serde_json::json!({ "serverId": "fumbbl|host", "gameId": game, "coach": coach, "statsV2": block(complete, tag) }).to_string();
        // another coach's record is left alone; a block without a numeric v is refused
        let out = patch_stats_v2_in(&dir, &format!("[{},{},{}]", p("g1", "ME", false, 1), p("g2", "other", true, 1), r#"{"serverId":"fumbbl|host","gameId":"g2","coach":"me","statsV2":{}}"#), false).unwrap();
        assert_eq!(out.written, 1);
        let v: serde_json::Value = serde_json::from_str(&out.text).unwrap();
        assert_eq!(v["games"][0]["statsV2"]["kickoffs"], 1);
        assert!(v["games"][1].get("statsV2").is_none());
        // without replace an existing block stays; with replace it is rebuilt
        assert_eq!(patch_stats_v2_in(&dir, &format!("[{}]", p("g1", "me", true, 2)), false).unwrap().written, 0);
        let out = patch_stats_v2_in(&dir, &format!("[{}]", p("g1", "me", true, 2)), true).unwrap();
        assert_eq!(out.written, 1);
        let v: serde_json::Value = serde_json::from_str(&out.text).unwrap();
        assert_eq!(v["games"][0]["statsV2"]["kickoffs"], 2);
        // Sol r2 #5: a complete block is never replaced by a partial one
        assert_eq!(patch_stats_v2_in(&dir, &format!("[{}]", p("g1", "me", false, 3)), true).unwrap().written, 0);
        // Sol r2 #7: a held block of the wrong shape counts as none, so a fill repairs it
        let mut stored: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(COACH_HISTORY_FILE)).unwrap()).unwrap();
        // Sol r3 #4: a block that claims to be complete but lacks fields the page needs is one the page drops: a fill
        // replaces it
        stored["games"][0]["statsV2"] = serde_json::json!({ "v": 1, "source": "wire", "complete": true, "sides": [{}, {}], "turns": [] });
        std::fs::write(dir.join(COACH_HISTORY_FILE), stored.to_string()).unwrap();
        let out = patch_stats_v2_in(&dir, &format!("[{}]", p("g1", "me", false, 4)), false).unwrap();
        assert_eq!(out.written, 1);
        assert_eq!(ids(&out.text), vec!["g1", "g2"]);
    }

    fn ids(text: &str) -> Vec<String> {
        let v: serde_json::Value = serde_json::from_str(text).unwrap();
        v["games"].as_array().unwrap().iter().map(|g| g["gameId"].as_str().unwrap().to_string()).collect()
    }
    fn count(dir: &Path, prefix: &str) -> usize {
        std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with(prefix)).count()
    }

    #[test]
    fn append_dedupes_by_server_identity_and_caps() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_in(dir.path()).unwrap().state, "missing");
        assert_eq!(append_in(dir.path(), &format!("[{}]", rec("fork", "1", 10))).unwrap().written, 1);
        // the same id on another server (local vs fork: both "Super FUMBBL") is another game; the same one is not
        let out = append_in(dir.path(), &format!("[{},{}]", rec("local", "1", 20), rec("fork", "1", 30))).unwrap();
        assert_eq!(out.written, 1);
        assert_eq!(ids(&out.text), vec!["1", "1"]);
        let many: Vec<String> = (0..COACH_HISTORY_CAP as u64 + 50).map(|i| rec("fumbbl", &format!("g{i}"), 100 + i)).collect();
        let out = append_in(dir.path(), &format!("[{}]", many.join(","))).unwrap();
        let kept = ids(&out.text);
        assert_eq!(kept.len(), COACH_HISTORY_CAP);
        assert_eq!(kept[0], "g50");
        assert!(append_in(dir.path(), "[{\"gameId\":\"5\"}]").is_err()); // not a valid record
    }

    #[test]
    fn concurrent_appends_keep_every_game() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let p = path.clone();
                std::thread::spawn(move || append_in(&p, &format!("[{}]", rec("fumbbl", &format!("t{i}"), i))).unwrap())
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(ids(&load_in(&path).unwrap().text.unwrap()).len(), 8);
    }

    #[test]
    fn patch_opponent_cr_sets_only_that_field_on_the_matching_record() {
        let dir = tempfile::tempdir().unwrap();
        append_in(dir.path(), &format!("[{},{}]", rec("fumbbl", "1", 1), rec("fork", "1", 2))).unwrap();
        let before: serde_json::Value = serde_json::from_str(&load_in(dir.path()).unwrap().text.unwrap()).unwrap();
        // another opponent, another server's same game id, an unknown game: nothing
        assert!(!patch_opponent_cr_in(dir.path(), "fumbbl|host", "1", "someone", 1500.0).unwrap());
        assert!(!patch_opponent_cr_in(dir.path(), "fumbbl|other", "1", "o", 1500.0).unwrap());
        assert!(!patch_opponent_cr_in(dir.path(), "fumbbl|host", "9", "o", 1500.0).unwrap());
        assert!(!patch_opponent_cr_in(dir.path(), "fumbbl|host", "1", "o", f64::NAN).unwrap());
        assert!(patch_opponent_cr_in(dir.path(), "fumbbl|host", "1", "O", 1612.0).unwrap());
        assert!(!patch_opponent_cr_in(dir.path(), "fumbbl|host", "1", "o", 1700.0).unwrap()); // never overwritten
        let after: serde_json::Value = serde_json::from_str(&load_in(dir.path()).unwrap().text.unwrap()).unwrap();
        let (b, a) = (before["games"].as_array().unwrap(), after["games"].as_array().unwrap());
        assert_eq!(a.len(), 2);
        assert_eq!(a[0]["opponentCr"], serde_json::json!(1612.0));
        let mut patched = a[0].clone();
        patched.as_object_mut().unwrap().remove("opponentCr");
        assert_eq!(patched, b[0]); // nothing else changed
        assert_eq!(a[1], b[1]);
        assert!(a[1].get("opponentCr").is_none());
    }

    #[test]
    fn corrupt_bytes_are_moved_aside_before_anything_replaces_them() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(COACH_HISTORY_FILE), "{trunca").unwrap();
        assert_eq!(load_in(dir.path()).unwrap().state, "corrupt");
        assert_eq!(count(dir.path(), "coach-history.corrupt-"), 1);
        std::fs::write(dir.path().join(COACH_HISTORY_FILE), [0xffu8, 0xfe, 0x00]).unwrap(); // not UTF-8
        let out = append_in(dir.path(), &format!("[{}]", rec("fumbbl", "9", 1))).unwrap();
        assert_eq!(ids(&out.text), vec!["9"]);
        assert_eq!(count(dir.path(), "coach-history.corrupt-"), 2);
        std::fs::write(dir.path().join(COACH_HISTORY_FILE), "{\"version\":2,\"games\":[]}").unwrap(); // wrong version
        assert_eq!(load_in(dir.path()).unwrap().state, "corrupt");
        assert_eq!(count(dir.path(), "coach-history.corrupt-"), 3);
    }

    #[test]
    fn an_unreadable_path_errors_and_nothing_is_written() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(COACH_HISTORY_FILE)).unwrap(); // a directory where the file goes
        assert!(load_in(dir.path()).err().unwrap().starts_with("coach-history:"));
        assert!(append_in(dir.path(), &format!("[{}]", rec("fumbbl", "1", 1))).is_err());
        assert!(dir.path().join(COACH_HISTORY_FILE).is_dir());
    }

    #[test]
    fn quarantine_copy_keeps_the_original() {
        let dir = tempfile::tempdir().unwrap();
        append_in(dir.path(), &format!("[{}]", rec("fumbbl", "1", 1))).unwrap();
        quarantine_copy_in(dir.path()).unwrap();
        assert_eq!(load_in(dir.path()).unwrap().state, "ok");
        assert_eq!(count(dir.path(), "coach-history.invalid-"), 1);
    }

    #[test]
    fn invalid_entries_are_copied_aside_before_a_write_and_the_cap_drops_only_valid_ones() {
        let dir = tempfile::tempdir().unwrap();
        // a full history whose OLDEST entry is invalid (coach: 17), then one more game
        let mut games: Vec<String> = vec![rec("fumbbl", "bad", 0).replace("\"coach\":\"me\"", "\"coach\":17")];
        games.extend((1..COACH_HISTORY_CAP as u64).map(|i| rec("fumbbl", &format!("g{i}"), 10 + i)));
        let original = format!("{{\"version\":1,\"games\":[{}]}}", games.join(","));
        std::fs::write(dir.path().join(COACH_HISTORY_FILE), &original).unwrap();
        let out = append_in(dir.path(), &format!("[{}]", rec("fumbbl", "new", 999))).unwrap();
        let kept = ids(&out.text);
        assert_eq!(kept.len(), COACH_HISTORY_CAP); // all but one valid + the new one: no valid game was capped to make room for an invalid one
        assert!(!kept.contains(&"bad".to_string()));
        let copies: Vec<_> = std::fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("coach-history.invalid-")).collect();
        assert_eq!(copies.len(), 1);
        assert_eq!(std::fs::read_to_string(copies[0].path()).unwrap(), original); // the ORIGINAL bytes, invalid entry included
    }

    #[test]
    fn a_failed_quarantine_copy_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let original = format!("{{\"version\":1,\"games\":[{},{}]}}", rec("fumbbl", "ok", 1), rec("fumbbl", "bad", 2).replace("\"savedAt\":2", "\"savedAt\":\"x\""));
        std::fs::write(dir.path().join(COACH_HISTORY_FILE), &original).unwrap();
        let err = append_with(dir.path(), &format!("[{}]", rec("fumbbl", "new", 3)), |_| Err(coach_err("copy failed: disk full"))).err().unwrap();
        assert!(err.starts_with("coach-history:"));
        assert_eq!(std::fs::read_to_string(dir.path().join(COACH_HISTORY_FILE)).unwrap(), original);
        // a history with no invalid entry never needs the copy
        let clean = tempfile::tempdir().unwrap();
        append_with(clean.path(), &format!("[{}]", rec("fumbbl", "a", 1)), |_| Err(coach_err("unused"))).unwrap();
        append_with(clean.path(), &format!("[{}]", rec("fumbbl", "b", 2)), |_| Err(coach_err("unused"))).unwrap();
    }
}
