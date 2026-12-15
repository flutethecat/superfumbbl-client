//! Owner 2026-12-13: log in to FUMBBL through the website (OAuth 2 authorization code + PKCE, public client, loopback
//! redirect). Spec: docs/artifact-orchestration/spec-fumbbl-oauth-login-2026-12-13.md (sections 3 to 5).
//!
//! The shell holds the whole login. The page gets a coach name, a state and one-time game answers, never a token:
//! - a direct https request to fumbbl.com from the page would put the host on WebView2's HSTS list and break every
//!   ws://fumbbl.com:22223 game socket (see fumbbl_home.rs);
//! - a refresh token works ONCE, and sending a used one ends the login. Reading, refreshing and saving are therefore one
//!   native step under one lock shared by all client windows, which a page reload cannot leave half done.
//!
//! Kept in the OS credential store; where there is none (some Linux machines, Android) in memory until the app closes.
//! Nothing here logs or returns a token, code, verifier or challenge; errors are the short codes in `code`.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tauri_plugin_http::reqwest;

const SITE: &str = "https://fumbbl.com";
const CLIENT_ID: &str = "super-fumbbl";
const ACCOUNT: &str = "fumbbl-oauth";
const LOCK_FILE: &str = "fumbbl-login.lock";
const ATTEMPT_TIME: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIME: Duration = Duration::from_secs(15);
const READ_TIME: Duration = Duration::from_secs(5);
/// Cookies of other 127.0.0.1 programs come along; only the first line is read.
const MAX_REQUEST: usize = 256 * 1024;
/// A token with less than this left is refreshed first.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);

/// What the page can be told. Never server text.
pub mod code {
    pub const CANCELED: &str = "canceled";
    pub const TIMEOUT: &str = "timeout";
    /// FUMBBL said no (the app is unknown or disabled, or another OAuth error).
    pub const REFUSED: &str = "refused";
    /// The saved login is over: log in again.
    pub const ENDED: &str = "ended";
    pub const UNREACHABLE: &str = "unreachable";
    pub const OTHER_COACH: &str = "other-coach";
    pub const NOT_LOGGED_IN: &str = "not-logged-in";
    pub const BAD_ANSWER: &str = "bad-answer";
    /// The OS credential store did not answer, so the current token is unknown.
    pub const STORAGE: &str = "storage";
    /// The local listener could not start.
    pub const LISTENER: &str = "listener";
}
type Res<T> = Result<T, String>;
fn fail<T>(code: &str) -> Res<T> {
    Err(code.to_string())
}

// ---------------------------------------------------------------- storage

/// `login` is a random ID made at each login: two windows compare it to see whether they still hold the same one.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    login: String,
    refresh: String,
    coach_id: u64,
    coach_name: String,
}

trait Store: Send + Sync {
    /// None = nothing saved (or unreadable for good); Err = the store did not answer.
    fn load(&self) -> Res<Option<Record>>;
    fn save(&self, record: &Record) -> Res<()>;
    fn delete(&self) -> Res<()>;
}

/// The same commands the saved passwords use. Mobile has no store: nothing found, every save refused.
struct OsStore;
impl Store for OsStore {
    fn load(&self) -> Res<Option<Record>> {
        Ok(super::os_secret_get(ACCOUNT.into())?.and_then(|text| serde_json::from_str(&text).ok()))
    }
    fn save(&self, record: &Record) -> Res<()> {
        let text = serde_json::to_string(record).map_err(|_| code::STORAGE.to_string())?;
        super::os_secret_set(ACCOUNT.into(), text)
    }
    fn delete(&self) -> Res<()> {
        super::os_secret_delete(ACCOUNT.into())
    }
}

// ---------------------------------------------------------------- state

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kept {
    Saved,
    /// Memory only: gone when the app closes.
    Session,
}

#[derive(Clone)]
struct Held {
    record: Record,
    kept: Kept,
}

struct Access {
    login: String,
    token: String,
    until: Instant,
}

#[derive(Default)]
struct Memory {
    held: Option<Held>,
    access: Option<Access>,
    /// What the store last said, shown while it does not answer (a locked keychain is not a log-out).
    seen: Option<LoginStatus>,
}

struct Attempt {
    id: String,
    stop: Arc<AtomicBool>,
    verifier: String,
    redirect: String,
    outcome: Option<tauri::async_runtime::Receiver<Res<String>>>,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoginStatus {
    pub coach_name: String,
    pub coach_id: u64,
    pub kept: Kept,
}
impl From<&Held> for LoginStatus {
    fn from(held: &Held) -> Self {
        LoginStatus { coach_name: held.record.coach_name.clone(), coach_id: held.record.coach_id, kept: held.kept }
    }
}

#[derive(Serialize)]
pub struct LoginAttempt {
    pub attempt: String,
    pub url: String,
}

pub struct FumbblLogin {
    site: String,
    store: Arc<dyn Store>,
    lock_path: Option<PathBuf>,
    memory: Mutex<Memory>,
    attempt: Mutex<Option<Attempt>>,
    /// One token operation at a time in this process; the lock file does the same between windows.
    turn: tauri::async_runtime::Mutex<()>,
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: String,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    coach_id: Option<u64>,
    #[serde(default)]
    coach_name: Option<String>,
}
#[derive(Deserialize)]
struct ErrorAnswer {
    error: String,
}

/// Released when dropped, and by the OS when the process dies.
struct FileLock(#[allow(dead_code)] Option<std::fs::File>);

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// 64 hex characters, 244 random bits: a valid PKCE verifier (RFC 7636: 43 to 128 unreserved characters).
fn random_text() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn pkce_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

impl FumbblLogin {
    pub fn new(lock_dir: Option<PathBuf>) -> Self {
        Self::with(site(), Arc::new(OsStore), lock_dir.map(|dir| dir.join(LOCK_FILE)))
    }

    fn with(site: String, store: Arc<dyn Store>, lock_path: Option<PathBuf>) -> Self {
        FumbblLogin {
            site,
            store,
            lock_path,
            memory: Mutex::default(),
            attempt: Mutex::default(),
            turn: tauri::async_runtime::Mutex::new(()),
        }
    }

    // ------------------------------------------------------------ who is logged in

    /// The OS store can block (a locked keychain, a slow Secret Service): never on an async thread, nor with `memory` held.
    async fn stored<T: Send + 'static>(&self, f: impl FnOnce(&dyn Store) -> Res<T> + Send + 'static) -> Res<T> {
        let store = self.store.clone();
        match tauri::async_runtime::spawn_blocking(move || f(store.as_ref())).await {
            Ok(Ok(value)) => Ok(value),
            _ => fail(code::STORAGE),
        }
    }

    /// The saved login, unless its token is known to be used already (see `mark_spent`).
    async fn load(&self) -> Res<Option<Record>> {
        let path = self.lock_path.clone();
        self.stored(move |store| {
            let spent = path.and_then(|p| std::fs::read_to_string(spent_path(&p)).ok());
            Ok(store.load()?.filter(|r| spent.as_deref() != Some(token_mark(&r.refresh).as_str())))
        })
        .await
    }

    /// The store kept a token the site has already taken, and sending it again would end the login everywhere. Leave a
    /// mark (a hash, worthless to anyone) beside the lock file, so every window ignores that record.
    async fn mark_spent(&self, refresh: &str) {
        let Some(path) = self.lock_path.clone() else { return };
        let mark = token_mark(refresh);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let path = spent_path(&path);
            super::atomic_write(path.parent()?, path.file_name()?.to_str()?, &mark).ok()
        })
        .await;
    }

    /// The login to use now. A memory-only login stands by itself; a saved one always follows the store, where another
    /// window may have refreshed it, logged out, or logged in again.
    async fn current(&self) -> Res<Option<Held>> {
        let session = || held(&self.memory).held.clone().filter(|h| h.kept == Kept::Session);
        if let Some(login) = session() {
            return Ok(Some(login));
        }
        let record = self.load().await?;
        let login = record.map(|record| Held { record, kept: Kept::Saved });
        held(&self.memory).seen = login.as_ref().map(LoginStatus::from);
        // it may have become a memory-only login while the store was answering
        Ok(session().or(login))
    }

    async fn status(&self) -> Option<LoginStatus> {
        match self.current().await {
            Ok(login) => login.as_ref().map(LoginStatus::from),
            Err(_) => held(&self.memory).seen.clone(),
        }
    }

    /// The caller holds `turn` and the window lock. `spent` = the refresh token this one replaces.
    async fn keep(&self, record: Record, access: Access, kept_before: Kept, spent: Option<&str>) -> LoginStatus {
        // A login that is in memory only never goes to the store later: by then the store may hold another window's login,
        // or the coach may have logged out there.
        let saved = kept_before == Kept::Saved && {
            let record = record.clone();
            self.stored(move |store| store.save(&record)).await.is_ok()
        };
        if kept_before == Kept::Saved && !saved {
            if let Some(spent) = spent {
                self.mark_spent(spent).await;
                let _ = self.stored(|store| store.delete()).await;
            } // a new login that cannot be saved leaves what is there: it may be another window's
        }
        let now = Held { record, kept: if saved { Kept::Saved } else { Kept::Session } };
        let status = LoginStatus::from(&now);
        *held(&self.memory) = Memory { held: Some(now), access: Some(access), seen: Some(status.clone()) };
        status
    }

    async fn lock_windows(&self) -> Res<FileLock> {
        let Some(path) = self.lock_path.clone() else { return Ok(FileLock(None)) };
        tauri::async_runtime::spawn_blocking(move || -> std::io::Result<FileLock> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let file = std::fs::OpenOptions::new().create(true).read(true).write(true).truncate(false).open(path)?;
            super::lock_or_unsupported(file.lock())?;
            Ok(FileLock(Some(file)))
        })
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| code::STORAGE.to_string())
    }

    // ------------------------------------------------------------ requests

    fn client(&self) -> Res<reqwest::Client> {
        reqwest::Client::builder()
            .user_agent("SuperFUMBBL")
            .timeout(REQUEST_TIME)
            .redirect(reqwest::redirect::Policy::none()) // a token goes to this address or nowhere
            .build()
            .map_err(|_| code::UNREACHABLE.to_string())
    }

    /// One token request. `unreachable` = no usable answer, so nothing is known about the login.
    async fn token_request(&self, form: &[(&str, &str)]) -> Res<TokenAnswer> {
        let client = self.client()?;
        let mut tries = 0;
        let (status, body) = loop {
            tries += 1;
            let sent = match client.post(format!("{}/api/oauth/token", self.site)).form(form).send().await {
                Ok(response) => {
                    let status = response.status();
                    response.text().await.map(|body| (status, body))
                }
                Err(e) => Err(e),
            };
            match sent {
                Ok(answer) => break answer,
                // The site may have handled it and only the answer got lost: it takes the same token again for 30 s.
                Err(_) if tries < 2 => continue,
                Err(_) => return fail(code::UNREACHABLE),
            }
        };
        if status.is_success() {
            return match serde_json::from_str::<TokenAnswer>(&body) {
                Ok(answer) if !answer.access_token.is_empty() => Ok(answer),
                _ => fail(code::BAD_ANSWER),
            };
        }
        match serde_json::from_str::<ErrorAnswer>(&body).map(|e| e.error) {
            Ok(error) if status.as_u16() == 400 && error == "invalid_grant" => fail(code::ENDED),
            Ok(_) if status.is_client_error() && status.as_u16() != 429 => fail(code::REFUSED),
            _ => fail(code::UNREACHABLE),
        }
    }

    fn access_from(answer: &TokenAnswer, login: &str) -> Access {
        Access {
            login: login.to_string(),
            token: answer.access_token.clone(),
            until: Instant::now() + Duration::from_secs(answer.expires_in.unwrap_or(3600).min(86_400)),
        }
    }

    /// A usable access token of `coach`'s login. `rejected` = a token the site just refused, never handed out again.
    /// The caller holds `turn`.
    async fn access_for(&self, coach: &str, rejected: Option<&str>) -> Res<String> {
        let _windows = self.lock_windows().await?;
        let Some(now) = self.current().await? else { return fail(code::NOT_LOGGED_IN) };
        if !now.record.coach_name.eq_ignore_ascii_case(coach) {
            return fail(code::OTHER_COACH);
        }
        if let Some(access) = &held(&self.memory).access {
            if access.login == now.record.login && access.until > Instant::now() + EXPIRY_MARGIN && rejected != Some(access.token.as_str()) {
                return Ok(access.token.clone());
            }
        }
        let form = [("grant_type", "refresh_token"), ("client_id", CLIENT_ID), ("refresh_token", now.record.refresh.as_str())];
        let answer = match self.token_request(&form).await {
            Err(e) if e == code::ENDED => {
                if now.kept == Kept::Saved {
                    self.mark_spent(&now.record.refresh).await;
                    let _ = self.stored(|store| store.delete()).await;
                }
                *held(&self.memory) = Memory::default();
                return Err(e);
            }
            other => other?,
        };
        let access = Self::access_from(&answer, &now.record.login);
        let token = access.token.clone();
        let spent = now.record.refresh.clone();
        let record = Record {
            refresh: answer.refresh_token.filter(|t| !t.is_empty()).unwrap_or(now.record.refresh),
            coach_name: answer.coach_name.filter(|n| !n.is_empty()).unwrap_or(now.record.coach_name),
            ..now.record
        };
        self.keep(record, access, now.kept, Some(&spent)).await; // saved before the new access token is used
        Ok(token)
    }

    /// The answer to the game server's challenge, in place of one made from the password.
    async fn game_answer(&self, coach: &str, challenge: &str) -> Res<String> {
        if challenge.is_empty() || challenge.len() > 1024 {
            return fail(code::BAD_ANSWER);
        }
        let _turn = self.turn.lock().await;
        let client = self.client()?;
        let mut rejected: Option<String> = None;
        loop {
            let token = self.access_for(coach, rejected.as_deref()).await?;
            let response = client
                .post(format!("{}/api/auth/getToken", self.site))
                .bearer_auth(&token)
                .form(&[("challenge", challenge)])
                .send()
                .await
                .map_err(|_| code::UNREACHABLE.to_string())?;
            let status = response.status();
            if status.as_u16() == 401 && rejected.is_none() {
                rejected = Some(token);
                continue;
            }
            if status.is_client_error() && status.as_u16() != 429 {
                return fail(code::REFUSED);
            }
            if !status.is_success() {
                return fail(code::UNREACHABLE);
            }
            let body = response.text().await.map_err(|_| code::UNREACHABLE.to_string())?;
            return parse_game_answer(&body).ok_or_else(|| code::BAD_ANSWER.to_string());
        }
    }

    // ------------------------------------------------------------ logging in

    fn begin(&self) -> Res<LoginAttempt> {
        self.cancel(None);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| code::LISTENER.to_string())?;
        listener.set_nonblocking(true).map_err(|_| code::LISTENER.to_string())?;
        let port = listener.local_addr().map_err(|_| code::LISTENER.to_string())?.port();
        let (id, verifier, state) = (random_text(), random_text(), random_text());
        let redirect = format!("http://127.0.0.1:{port}/callback");
        let mut url = tauri::Url::parse(&format!("{}/p/authorize", self.site)).map_err(|_| code::LISTENER.to_string())?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect)
            .append_pair("code_challenge", &pkce_challenge(&verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state);
        let stop = Arc::new(AtomicBool::new(false));
        let (send, outcome) = tauri::async_runtime::channel(1);
        let stopped = stop.clone();
        std::thread::spawn(move || {
            let _ = send.blocking_send(listen(&listener, &state, &stopped, Instant::now() + ATTEMPT_TIME));
        });
        *held(&self.attempt) = Some(Attempt { id: id.clone(), stop, verifier, redirect, outcome: Some(outcome) });
        Ok(LoginAttempt { attempt: id, url: url.into() })
    }

    /// None = whatever attempt there is.
    fn cancel(&self, id: Option<&str>) {
        let mut attempt = held(&self.attempt);
        if attempt.as_ref().is_some_and(|a| id.is_none_or(|id| id == a.id)) {
            if let Some(a) = attempt.take() {
                a.stop.store(true, Ordering::Relaxed);
            }
        }
    }

    fn is_current(&self, id: &str) -> bool {
        held(&self.attempt).as_ref().is_some_and(|a| a.id == id)
    }

    async fn finish(&self, id: &str) -> Res<LoginStatus> {
        let (mut outcome, verifier, redirect) = {
            let mut attempt = held(&self.attempt);
            match attempt.as_mut().filter(|a| a.id == id) {
                Some(a) => match a.outcome.take() {
                    Some(outcome) => (outcome, a.verifier.clone(), a.redirect.clone()),
                    None => return fail(code::CANCELED),
                },
                None => return fail(code::CANCELED),
            }
        };
        let result = match outcome.recv().await.unwrap_or_else(|| fail(code::CANCELED)) {
            Ok(auth_code) => self.exchange(id, &auth_code, &verifier, &redirect).await,
            Err(e) => Err(e),
        };
        self.cancel(Some(id));
        result
    }

    async fn exchange(&self, id: &str, auth_code: &str, verifier: &str, redirect: &str) -> Res<LoginStatus> {
        let form = [
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", auth_code),
            ("redirect_uri", redirect),
            ("code_verifier", verifier),
        ];
        // a code the site no longer takes is a failed login, not the end of a saved one
        let answer = self.token_request(&form).await.map_err(|e| if e == code::ENDED { code::REFUSED.to_string() } else { e })?;
        let (Some(refresh), Some(coach_id), Some(coach_name)) = (answer.refresh_token.clone(), answer.coach_id, answer.coach_name.clone()) else {
            return fail(code::BAD_ANSWER);
        };
        if refresh.is_empty() || coach_name.trim().is_empty() {
            return fail(code::BAD_ANSWER);
        }
        let _turn = self.turn.lock().await;
        let _windows = self.lock_windows().await?;
        if !self.is_current(id) {
            return fail(code::CANCELED);
        }
        let record = Record { login: random_text(), refresh, coach_id, coach_name };
        let access = Self::access_from(&answer, &record.login);
        Ok(self.keep(record, access, Kept::Saved, None).await)
    }

    async fn log_out(&self) -> Res<()> {
        self.cancel(None);
        let _turn = self.turn.lock().await;
        // A memory-only login is not in the store; what is there now is another window's.
        let session = matches!(&held(&self.memory).held, Some(h) if h.kept == Kept::Session);
        if !session {
            let _windows = self.lock_windows().await?;
            // one that cannot be deleted is still there: say so and keep showing it, so the coach can try again
            self.stored(|store| store.delete()).await?;
        }
        *held(&self.memory) = Memory::default();
        Ok(())
    }
}

fn spent_path(lock_path: &std::path::Path) -> PathBuf {
    lock_path.with_extension("used")
}
fn token_mark(refresh: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(refresh.as_bytes()))
}

/// Bare text, a JSON string or {"token": "..."}; always 32 letters or digits.
fn parse_game_answer(body: &str) -> Option<String> {
    let body = body.trim();
    let token = match serde_json::from_str::<serde_json::Value>(body) {
        Ok(serde_json::Value::String(text)) => text,
        Ok(serde_json::Value::Object(map)) => map.get("token")?.as_str()?.to_string(),
        _ => body.to_string(), // also an all-digit token, which parses as a number
    };
    (token.len() == 32 && token.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(token)
}

// ---------------------------------------------------------------- loopback listener

/// Waits for the browser to come back with our `state`. Every connection has its own thread and a time limit, so an idle
/// one (browsers open spare connections) holds nothing up; anything that is not our callback gets a 404 and is ignored.
fn listen(listener: &TcpListener, state: &str, stop: &AtomicBool, until: Instant) -> Res<String> {
    let (send, outcome) = std::sync::mpsc::channel::<Res<String>>();
    let open = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    loop {
        if stop.load(Ordering::Relaxed) {
            return fail(code::CANCELED);
        }
        if let Ok(result) = outcome.try_recv() {
            return result;
        }
        if Instant::now() >= until {
            return fail(code::TIMEOUT);
        }
        match listener.accept() {
            Ok((stream, _)) if open.load(Ordering::Relaxed) < 128 => {
                let (send, state, open) = (send.clone(), state.to_string(), open.clone());
                open.fetch_add(1, Ordering::Relaxed);
                std::thread::spawn(move || {
                    if let Some(result) = answer_browser(stream, &state) {
                        let _ = send.send(result);
                    }
                    open.fetch_sub(1, Ordering::Relaxed);
                });
            }
            _ => std::thread::sleep(Duration::from_millis(40)),
        }
    }
}

fn answer_browser(mut stream: TcpStream, state: &str) -> Option<Res<String>> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(READ_TIME));
    let head = read_head(&mut stream)?;
    let result = callback_result(head.lines().next().unwrap_or(""), state);
    let (status, text) = match &result {
        Some(Ok(_)) => ("200 OK", "You can close this tab and go back to Super FUMBBL."),
        Some(Err(e)) if e == code::CANCELED => ("200 OK", "Login canceled. You can close this tab and go back to Super FUMBBL."),
        Some(Err(_)) => ("200 OK", "FUMBBL did not complete the login. Go back to Super FUMBBL and try again."),
        None => ("404 Not Found", "Nothing here."),
    };
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Super FUMBBL</title>\
<body style=\"font:18px system-ui,sans-serif;background:#10141d;color:#e9ecf2;display:grid;place-items:center;height:90vh;margin:0\"><p>{text}</p></body></html>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.flush();
    result
}

/// The request up to the blank line, or as much as came within MAX_REQUEST and READ_TIME; None without a whole first line.
fn read_head(stream: &mut TcpStream) -> Option<String> {
    let until = Instant::now() + READ_TIME;
    let mut head = Vec::new();
    let mut chunk = [0u8; 4096];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let Some(left) = until.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) else { break };
        stream.set_read_timeout(Some(left)).ok()?;
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => head.extend_from_slice(&chunk[..n]),
        }
        if head.len() > MAX_REQUEST {
            break;
        }
    }
    head.contains(&b'\n').then(|| String::from_utf8_lossy(&head).into_owned())
}

/// None = not our callback.
fn callback_result(request_line: &str, state: &str) -> Option<Res<String>> {
    let mut parts = request_line.split(' ');
    if parts.next() != Some("GET") {
        return None;
    }
    let target = parts.next().filter(|t| t.starts_with("/callback?"))?;
    let url = tauri::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let value = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
    if value("state").as_deref() != Some(state) {
        return None;
    }
    Some(match (value("error").as_deref(), value("code")) {
        (Some("access_denied"), _) => fail(code::CANCELED),
        (None, Some(auth_code)) if !auth_code.is_empty() => Ok(auth_code),
        _ => fail(code::REFUSED),
    })
}

/// Debug builds may point at a stand-in site on this computer; a release build never reads the variable.
fn site() -> String {
    #[cfg(debug_assertions)]
    if let Ok(site) = std::env::var("SF_FUMBBL_LOGIN_SITE") {
        if site.starts_with("http://127.0.0.1:") {
            return site.trim_end_matches('/').to_string();
        }
    }
    SITE.to_string()
}

// ---------------------------------------------------------------- commands (optional: shell-api.json `_about`)

/// Who is logged in. Also how the page learns that this shell can log in at all. No network.
#[tauri::command]
pub async fn fumbbl_login_status(login: State<'_, FumbblLogin>) -> Result<Option<LoginStatus>, String> {
    Ok(login.status().await)
}

#[tauri::command]
pub async fn fumbbl_login_begin(login: State<'_, FumbblLogin>) -> Result<LoginAttempt, String> {
    login.begin()
}

#[tauri::command]
pub async fn fumbbl_login_finish(app: AppHandle, login: State<'_, FumbblLogin>, attempt: String) -> Result<LoginStatus, String> {
    let result = login.finish(&attempt).await;
    #[cfg(desktop)]
    if result.is_ok() {
        super::focus_main_window(&app); // the coach is in the browser now
    }
    #[cfg(mobile)]
    let _ = app;
    result
}

#[tauri::command]
pub fn fumbbl_login_cancel(login: State<'_, FumbblLogin>, attempt: Option<String>) {
    login.cancel(attempt.as_deref());
}

/// The page asks only for a challenge from FUMBBL's own game server (gameSession.ts answerChallenge).
#[tauri::command]
pub async fn fumbbl_game_answer(login: State<'_, FumbblLogin>, coach: String, challenge: String) -> Result<String, String> {
    login.game_answer(&coach, &challenge).await
}

#[tauri::command]
pub async fn fumbbl_login_forget(login: State<'_, FumbblLogin>) -> Result<(), String> {
    login.log_out().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// The OS credential store of a test computer, shared by its "windows".
    #[derive(Clone, Default)]
    struct TestStore(Arc<Mutex<TestStoreState>>);
    #[derive(Default)]
    struct TestStoreState {
        text: Option<String>,
        refuses_load: bool,
        refuses_save: bool,
        refuses_delete: bool,
    }
    impl Store for TestStore {
        fn load(&self) -> Res<Option<Record>> {
            let s = held(&self.0);
            if s.refuses_load {
                return fail("locked");
            }
            Ok(s.text.as_deref().and_then(|t| serde_json::from_str(t).ok()))
        }
        fn save(&self, record: &Record) -> Res<()> {
            let mut s = held(&self.0);
            if s.refuses_save {
                return fail("locked");
            }
            s.text = Some(serde_json::to_string(record).unwrap());
            Ok(())
        }
        fn delete(&self) -> Res<()> {
            let mut s = held(&self.0);
            if s.refuses_delete {
                return fail("locked");
            }
            s.text = None;
            Ok(())
        }
    }
    impl TestStore {
        fn refresh(&self) -> Option<String> {
            self.load().unwrap().map(|r| r.refresh)
        }
    }

    /// A stand-in for fumbbl.com that follows its document: refresh tokens work once, a used one ends the login.
    #[derive(Clone)]
    struct Site {
        url: String,
        state: Arc<Mutex<SiteState>>,
    }
    #[derive(Default)]
    struct SiteState {
        valid_refresh: Option<String>,
        counter: u32,
        refreshes: u32,
        access: Vec<String>,
        seen: Vec<String>,
        /// Answers to give instead, first one first. "" = take the request, then close without an answer.
        forced: VecDeque<String>,
        game_answer: String,
        coach: String,
    }
    impl Site {
        fn start() -> Self {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let state = Arc::new(Mutex::new(SiteState { game_answer: "a1".repeat(16), coach: "SomeCoach".into(), ..Default::default() }));
            let shared = state.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let state = shared.clone();
                    std::thread::spawn(move || serve(stream, &state));
                }
            });
            Site { url, state }
        }
        fn get(&self) -> MutexGuard<'_, SiteState> {
            held(&self.state)
        }
        fn force(&self, response: &str) {
            self.get().forced.push_back(response.into());
        }
    }
    fn http(status: &str, body: &str) -> String {
        format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    }
    fn serve(mut stream: TcpStream, state: &Mutex<SiteState>) {
        let mut data = Vec::new();
        let mut chunk = [0u8; 4096];
        let (head, body) = loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                return;
            }
            data.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&data).into_owned();
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").map(|v| v.parse::<usize>().unwrap()));
                if body.len() >= length.unwrap_or(0) {
                    break (head.to_string(), body.to_string());
                }
            }
        };
        let mut s = held(state);
        let path = head.split(' ').nth(1).unwrap_or("").to_string();
        s.seen.push(format!("{path} {body}"));
        let form: std::collections::HashMap<String, String> =
            tauri::Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().into_owned().collect();
        let forced = s.forced.pop_front();
        if forced.as_deref().is_some_and(|f| !f.is_empty()) {
            let _ = stream.write_all(forced.unwrap().as_bytes());
            return;
        }
        let response = if path == "/api/oauth/token" {
            let granted = match form.get("grant_type").map(String::as_str) {
                Some("authorization_code") => form.get("code").map(String::as_str) == Some("good-code"),
                _ => {
                    s.refreshes += 1;
                    let ok = s.valid_refresh.is_some() && s.valid_refresh.as_ref() == form.get("refresh_token");
                    if !ok {
                        s.valid_refresh = None; // a used token ends the login
                    }
                    ok
                }
            };
            if granted {
                s.counter += 1;
                let (n, coach) = (s.counter, s.coach.clone());
                if forced.is_none() {
                    s.valid_refresh = Some(format!("refresh-{n}")); // a lost answer keeps the old one valid (30 s rule)
                }
                s.access.push(format!("access-{n}"));
                http("200 OK", &format!(r#"{{"access_token":"access-{n}","token_type":"Bearer","expires_in":3600,"refresh_token":"refresh-{n}","scope":"game","coach_id":12345,"coach_name":"{coach}"}}"#))
            } else {
                http("400 Bad Request", r#"{"error":"invalid_grant"}"#)
            }
        } else if path == "/api/auth/getToken" {
            let known = head.lines().any(|l| l.to_ascii_lowercase().starts_with("authorization: bearer ") && s.access.iter().any(|a| l.ends_with(a.as_str())));
            if known { http("200 OK", &s.game_answer) } else { http("401 Unauthorized", "{}") }
        } else {
            http("404 Not Found", "")
        };
        if forced.is_none() {
            let _ = stream.write_all(response.as_bytes());
        }
    }

    fn run<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }
    fn window(site: &Site, store: &TestStore, dir: &tempfile::TempDir) -> FumbblLogin {
        FumbblLogin::with(site.url.clone(), Arc::new(store.clone()), Some(dir.path().join(LOCK_FILE)))
    }
    fn get(url: &str) -> String {
        let url = tauri::Url::parse(url).unwrap();
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, url.port().unwrap())).unwrap();
        let target = format!("{}{}", url.path(), url.query().map(|q| format!("?{q}")).unwrap_or_default());
        write!(stream, "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        answer
    }
    fn param(url: &str, name: &str) -> String {
        tauri::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == name).unwrap().1.into_owned()
    }
    fn callback(begun: &LoginAttempt, query: &str) -> String {
        format!("{}?{query}&state={}", param(&begun.url, "redirect_uri"), param(&begun.url, "state"))
    }
    fn log_in(w: &FumbblLogin) -> LoginStatus {
        let begun = w.begin().unwrap();
        let back = callback(&begun, "code=good-code");
        let browser = std::thread::spawn(move || get(&back));
        let status = run(w.finish(&begun.attempt)).unwrap();
        assert!(browser.join().unwrap().contains("200 OK"));
        status
    }
    fn expire(w: &FumbblLogin) {
        held(&w.memory).access.as_mut().unwrap().until = Instant::now();
    }
    fn setup() -> (Site, TestStore, tempfile::TempDir) {
        (Site::start(), TestStore::default(), tempfile::tempdir().unwrap())
    }

    #[test]
    fn pkce_matches_the_rfc_7636_example() {
        assert_eq!(pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let verifier = random_text();
        assert!((43..=128).contains(&verifier.len()) && verifier.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert_ne!(verifier, random_text());
    }

    #[test]
    fn a_login_saves_the_coach_and_answers_a_challenge() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        assert_eq!(run(w.status()), None);
        let status = log_in(&w);
        assert_eq!(status, LoginStatus { coach_name: "SomeCoach".into(), coach_id: 12345, kept: Kept::Saved });
        assert_eq!(run(w.game_answer("somecoach", "a+b/c=")).unwrap(), "a1".repeat(16));
        let seen = site.get().seen.clone();
        assert!(seen[0].contains("code_verifier=") && seen[0].contains("client_id=super-fumbbl"));
        assert_eq!(seen[1], "/api/auth/getToken challenge=a%2Bb%2Fc%3D");
        // the next start reads it back, without a request
        let next = window(&site, &store, &dir);
        assert_eq!(run(next.status()), Some(status));
        assert_eq!(site.get().seen.len(), 2);
    }

    #[test]
    fn the_authorize_address_is_the_documented_one() {
        let (site, store, dir) = setup();
        let begun = window(&site, &store, &dir).begin().unwrap();
        assert!(begun.url.starts_with(&format!("{}/p/authorize?response_type=code&client_id=super-fumbbl&redirect_uri=http%3A%2F%2F127.0.0.1%3A", site.url)));
        assert_eq!(param(&begun.url, "code_challenge_method"), "S256");
        assert_eq!(param(&begun.url, "code_challenge").len(), 43);
        assert!(!begun.url.contains(&begun.attempt));
    }

    #[test]
    fn strangers_and_idle_connections_do_not_end_the_wait() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        let begun = w.begin().unwrap();
        let home = param(&begun.url, "redirect_uri");
        let port = tauri::Url::parse(&home).unwrap().port().unwrap();
        let _idle: Vec<_> = (0..3).map(|_| TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap()).collect();
        assert!(get(&format!("{home}?code=evil&state=wrong")).contains("404"));
        assert!(get(&format!("{home}?error=access_denied")).contains("404"));
        assert!(get(&format!("http://127.0.0.1:{port}/favicon.ico")).contains("404"));
        let back = callback(&begun, "code=good-code");
        let started = Instant::now();
        let browser = std::thread::spawn(move || get(&back));
        assert!(run(w.finish(&begun.attempt)).is_ok());
        browser.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn every_way_the_browser_can_say_no_ends_the_wait() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        for (query, want) in [("error=access_denied", code::CANCELED), ("error=server_error", code::REFUSED), ("x=1", code::REFUSED), ("code=used-code", code::REFUSED)] {
            let begun = w.begin().unwrap();
            let back = callback(&begun, query);
            let browser = std::thread::spawn(move || get(&back));
            assert_eq!(run(w.finish(&begun.attempt)).unwrap_err(), want, "{query}");
            browser.join().unwrap();
        }
        assert_eq!(run(w.status()), None);
    }

    #[test]
    fn cancel_and_a_second_attempt_stop_the_first() {
        let (site, store, dir) = setup();
        let w = Arc::new(window(&site, &store, &dir));
        let first = w.begin().unwrap();
        let waiting = { let (w, id) = (w.clone(), first.attempt.clone()); std::thread::spawn(move || run(w.finish(&id))) };
        std::thread::sleep(Duration::from_millis(100));
        let second = w.begin().unwrap();
        assert_eq!(waiting.join().unwrap().unwrap_err(), code::CANCELED);
        w.cancel(Some(&first.attempt)); // an old attempt's cancel leaves the new one alone
        assert!(w.is_current(&second.attempt));
        w.cancel(None);
        assert_eq!(run(w.finish(&second.attempt)).unwrap_err(), code::CANCELED);
        std::thread::sleep(Duration::from_millis(200));
        let port = tauri::Url::parse(&param(&second.url, "redirect_uri")).unwrap().port().unwrap();
        assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_err(), "the port is closed");
    }

    #[test]
    fn the_wait_has_an_end() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        assert_eq!(listen(&listener, "s", &AtomicBool::new(false), Instant::now()).unwrap_err(), code::TIMEOUT);
    }

    #[test]
    fn two_windows_refreshing_at_once_both_stay_logged_in() {
        let (site, store, dir) = setup();
        let windows: Vec<_> = (0..2).map(|_| Arc::new(window(&site, &store, &dir))).collect();
        log_in(&windows[0]);
        run(windows[1].status()); // the second one has seen the first token too
        expire(&windows[0]);
        for round in 0..5 {
            let threads: Vec<_> = windows.iter().map(|w| { let w = w.clone(); std::thread::spawn(move || run(w.game_answer("SomeCoach", "c1"))) }).collect();
            for t in threads {
                assert!(t.join().unwrap().is_ok(), "round {round}");
            }
            windows.iter().for_each(|w| expire(w));
        }
        assert_eq!(store.refresh(), site.get().valid_refresh.clone());
        assert_eq!(site.get().refreshes, 10);
    }

    #[test]
    fn one_window_asks_once_for_many_answers() {
        let (site, store, dir) = setup();
        let w = Arc::new(window(&site, &store, &dir));
        log_in(&w);
        expire(&w);
        let threads: Vec<_> = (0..4).map(|_| { let w = w.clone(); std::thread::spawn(move || run(w.game_answer("SomeCoach", "c1"))) }).collect();
        threads.into_iter().for_each(|t| assert!(t.join().unwrap().is_ok()));
        assert_eq!(site.get().refreshes, 1);
    }

    #[test]
    fn another_window_logging_out_or_in_is_followed() {
        let (site, store, dir) = setup();
        let (a, b) = (window(&site, &store, &dir), window(&site, &store, &dir));
        log_in(&a);
        assert!(run(b.game_answer("SomeCoach", "c1")).is_ok());
        run(a.log_out()).unwrap();
        assert_eq!(run(b.game_answer("SomeCoach", "c1")).unwrap_err(), code::NOT_LOGGED_IN);
        site.get().coach = "OtherCoach".into();
        log_in(&a);
        assert_eq!(run(b.game_answer("SomeCoach", "c1")).unwrap_err(), code::OTHER_COACH);
        assert_eq!(run(b.status()).unwrap().coach_name, "OtherCoach");
        assert!(run(b.game_answer("OtherCoach", "c1")).is_ok());
    }

    #[test]
    fn only_the_site_saying_so_ends_a_login() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        log_in(&w);
        expire(&w);
        site.force(&http("502 Bad Gateway", "<html>"));
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::UNREACHABLE);
        site.force(&http("400 Bad Request", r#"{"error":"invalid_client"}"#));
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::REFUSED);
        assert!(store.refresh().is_some() && run(w.status()).is_some());
        site.force(""); // the site refreshed, and its answer got lost
        assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
        expire(&w);
        site.get().valid_refresh = None; // disconnected on the site
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::ENDED);
        assert!(store.refresh().is_none() && run(w.status()).is_none());
    }

    #[test]
    fn a_login_that_cannot_be_saved_lasts_until_the_app_closes() {
        let (site, store, dir) = setup();
        held(&store.0).refuses_save = true;
        let w = window(&site, &store, &dir);
        assert_eq!(log_in(&w).kept, Kept::Session);
        for _ in 0..3 {
            expire(&w); // older than an hour
            assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
        }
        assert_eq!(run(w.status()).unwrap().kept, Kept::Session);
        assert_eq!(run(window(&site, &store, &dir).status()), None);
    }

    #[test]
    fn a_save_that_fails_later_never_leaves_a_used_token_behind() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        log_in(&w);
        expire(&w);
        held(&store.0).refuses_save = true;
        assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
        assert_eq!(store.refresh(), None);
        expire(&w);
        assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
    }

    #[test]
    fn a_used_token_stuck_in_the_store_is_never_sent_again() {
        let (site, store, dir) = setup();
        let (a, b) = (window(&site, &store, &dir), window(&site, &store, &dir));
        log_in(&a);
        expire(&a);
        (held(&store.0).refuses_save, held(&store.0).refuses_delete) = (true, true);
        assert!(run(a.game_answer("SomeCoach", "c1")).is_ok());
        assert_eq!(store.refresh().as_deref(), Some("refresh-1"), "the store still holds the used one");
        assert_eq!(run(b.game_answer("SomeCoach", "c1")).unwrap_err(), code::NOT_LOGGED_IN);
        assert_eq!(run(b.status()), None);
        expire(&a);
        assert!(run(a.game_answer("SomeCoach", "c1")).is_ok(), "the first window is still logged in");
    }

    #[test]
    fn a_memory_only_login_never_overwrites_another_windows_login() {
        let (site, store, dir) = setup();
        let (a, b) = (window(&site, &store, &dir), window(&site, &store, &dir));
        held(&store.0).refuses_save = true;
        log_in(&a);
        held(&store.0).refuses_save = false;
        let first = site.get().valid_refresh.clone();
        site.get().coach = "OtherCoach".into();
        log_in(&b);
        let saved = store.refresh();
        site.get().valid_refresh = first;
        site.get().coach = "SomeCoach".into();
        expire(&a);
        assert!(run(a.game_answer("SomeCoach", "c1")).is_ok());
        assert_eq!(store.refresh(), saved);
        run(b.log_out()).unwrap();
        log_in(&b);
        let saved = store.refresh();
        expire(&a);
        run(a.log_out()).unwrap();
        assert_eq!(store.refresh(), saved, "logging out of it leaves the other window's login");
        assert!(saved.is_some());
    }

    #[test]
    fn a_locked_store_after_a_fresh_start_is_not_a_log_out() {
        let (site, store, dir) = setup();
        log_in(&window(&site, &store, &dir));
        let w = window(&site, &store, &dir);
        assert!(run(w.status()).is_some());
        (held(&store.0).refuses_load, held(&store.0).refuses_delete) = (true, true);
        assert_eq!(run(w.log_out()).unwrap_err(), code::STORAGE);
        assert!(run(w.status()).is_some());
        (held(&store.0).refuses_load, held(&store.0).refuses_delete) = (false, false);
        run(w.log_out()).unwrap();
        held(&store.0).refuses_load = true;
        assert!(run(w.status()).is_none());
    }

    #[test]
    fn a_log_out_the_store_refuses_is_not_shown_as_done() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        log_in(&w);
        held(&store.0).refuses_delete = true;
        assert_eq!(run(w.log_out()).unwrap_err(), code::STORAGE);
        assert!(run(w.status()).is_some());
        held(&store.0).refuses_delete = false;
        run(w.log_out()).unwrap();
        assert!(run(w.status()).is_none());
        (held(&store.0).refuses_save, held(&store.0).refuses_delete) = (true, true); // a computer without a store
        log_in(&w);
        run(w.log_out()).unwrap();
        assert!(run(w.status()).is_none());
    }

    #[test]
    fn a_callback_with_large_or_odd_cookies_counts() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        let begun = w.begin().unwrap();
        let url = tauri::Url::parse(&callback(&begun, "code=good-code")).unwrap();
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, url.port().unwrap())).unwrap();
        write!(stream, "GET {}?{} HTTP/1.1\r\nCookie: ", url.path(), url.query().unwrap()).unwrap();
        stream.write_all(&vec![0xE9u8; 40_000]).unwrap();
        stream.write_all(b"\r\n\r\n").unwrap();
        assert!(run(w.finish(&begun.attempt)).is_ok());
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        assert!(answer.contains("200 OK"));
    }

    #[test]
    fn a_store_that_does_not_answer_never_risks_an_old_token() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        log_in(&w);
        expire(&w);
        held(&store.0).refuses_load = true;
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::STORAGE);
        assert_eq!(site.get().refreshes, 0);
        assert!(run(w.status()).is_some());
        held(&store.0).refuses_load = false;
        assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
    }

    #[test]
    fn a_refused_access_token_is_refreshed_once() {
        let (site, store, dir) = setup();
        let w = window(&site, &store, &dir);
        log_in(&w);
        site.get().access.clear();
        assert!(run(w.game_answer("SomeCoach", "c1")).is_ok());
        assert_eq!(site.get().refreshes, 1);
        for _ in 0..3 {
            site.force(""); // consumed below: the stand-in closes without an answer
        }
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::UNREACHABLE);
        site.get().forced.clear();
        site.force(&http("403 Forbidden", r#"{"error":"insufficient_scope"}"#));
        assert_eq!(run(w.game_answer("SomeCoach", "c1")).unwrap_err(), code::REFUSED);
        assert_eq!(run(w.game_answer("SomeCoach", "")).unwrap_err(), code::BAD_ANSWER);
    }

    #[test]
    fn game_answers_are_read_strictly() {
        let t = "0123456789abcdef0123456789abcdef";
        let digits = "1".repeat(32);
        assert_eq!(parse_game_answer(&format!(" {t}\n")).as_deref(), Some(t));
        assert_eq!(parse_game_answer(&format!("\"{t}\"")).as_deref(), Some(t));
        assert_eq!(parse_game_answer(&format!("{{\"token\":\"{t}\"}}")).as_deref(), Some(t));
        assert_eq!(parse_game_answer(&digits).as_deref(), Some(digits.as_str()));
        for bad in ["", "short", "<html>0123456789abcdef0123456789</html>", "{\"error\":\"x\"}"] {
            assert_eq!(parse_game_answer(bad), None, "{bad}");
        }
    }
}
