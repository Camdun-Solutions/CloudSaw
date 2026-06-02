// GitHub Issues REST API client. CLAUDE.md §4.3 + Contract 12
// §Constraints:
//
//   * The PAT is fetched on demand and held only for the duration of
//     the single API call. The `Zeroizing<String>` wrapper ensures the
//     buffer is wiped when the function returns.
//   * The PAT is sent ONLY in the `Authorization` header. It is NEVER
//     in the URL, NEVER logged.
//   * Every error from `reqwest` is collapsed into the typed
//     `GithubError` enum. No raw provider text crosses IPC.
//   * The client is `reqwest::blocking` to stay consistent with the
//     knowledgebase refresh path — both surfaces sit behind a sync IPC
//     command and run on a tokio blocking worker.

use std::time::Duration;

use serde::Serialize;
use zeroize::Zeroizing;

use super::error::GithubError;
use super::pat;
use super::types::{IssueCreated, RepoSelection};

const API_BASE: &str = "https://api.github.com";

/// Transport abstraction so tests can inject a fixture.
pub trait Transport: Send + Sync {
    fn post_issue(
        &self,
        repo: &RepoSelection,
        token: &str,
        payload: &IssuePayload<'_>,
    ) -> Result<IssueCreated, GithubError>;
}

#[derive(Debug, Serialize)]
pub struct IssuePayload<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub labels: &'a [String],
    /// PR #85 — Skip serializing when empty so we don't send a
    /// pointless `"assignees": []` for the common case. GitHub
    /// treats omitted-and-empty identically.
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    pub assignees: &'a [String],
}

/// Production HTTPS transport.
pub struct ReqwestTransport;

impl Transport for ReqwestTransport {
    fn post_issue(
        &self,
        repo: &RepoSelection,
        token: &str,
        payload: &IssuePayload<'_>,
    ) -> Result<IssueCreated, GithubError> {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent(concat!("CloudSaw/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| GithubError::Network)?;

        let url = format!(
            "{base}/repos/{owner}/{name}/issues",
            base = API_BASE,
            owner = repo.owner,
            name = repo.name,
        );

        let resp = client
            .post(&url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .bearer_auth(token)
            .json(payload)
            .send()
            .map_err(|_| GithubError::Network)?;

        let status = resp.status();
        if status.is_success() {
            let body: GithubIssueResponse = resp
                .json()
                .map_err(|_| GithubError::Server(status.as_u16()))?;
            return Ok(IssueCreated {
                repo: repo.clone(),
                issue_number: body.number,
                issue_url: body.html_url,
            });
        }

        // PR #87 — read the body so the UI sees GitHub's actual
        // error message ("Validation Failed: assignee user not
        // found", "Resource not accessible by personal access
        // token", "Issues are disabled for this repo", …) instead
        // of the catch-all "unexpected error" string. We still keep
        // the rate-limit / token-invalid status mappings as the
        // highest-priority signal so a malformed body doesn't lose
        // the existing UX (Settings deep link on TokenInvalid, etc.)
        // but we ENRICH them with the literal text when available.
        let status_code = status.as_u16();
        // Look at headers BEFORE consuming the response body — the
        // x-ratelimit-remaining header is on the response, and
        // consuming the body via `bytes()` drops it.
        let is_rate_limit = resp
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .map(|n| n == 0)
            .unwrap_or(false);
        let body_bytes = resp.bytes().map(|b| b.to_vec()).unwrap_or_default();
        Err(map_github_error_response(
            status_code,
            is_rate_limit,
            body_bytes,
        ))
    }
}

#[derive(serde::Deserialize)]
struct GithubIssueResponse {
    number: u32,
    html_url: String,
}

/// Public entry point used by the IPC bridge. Fetches the PAT,
/// dispatches through the production transport, then drops the PAT
/// before returning.
pub fn create_issue(
    repo: &RepoSelection,
    title: &str,
    body: &str,
    labels: &[String],
    assignees: &[String],
) -> Result<IssueCreated, GithubError> {
    let token = pat::get()?.ok_or(GithubError::NoToken)?;
    create_issue_with(
        &ReqwestTransport,
        repo,
        &token,
        title,
        body,
        labels,
        assignees,
    )
}

/// Test seam — accepts an injected transport. Production callers use
/// `create_issue` above.
pub fn create_issue_with(
    transport: &dyn Transport,
    repo: &RepoSelection,
    token: &Zeroizing<String>,
    title: &str,
    body: &str,
    labels: &[String],
    assignees: &[String],
) -> Result<IssueCreated, GithubError> {
    let payload = IssuePayload {
        title,
        body,
        labels,
        assignees,
    };
    transport.post_issue(repo, token, &payload)
}

/// PR #85 — List the GitHub users assignable to issues in this repo.
/// Calls `GET /repos/{owner}/{name}/assignees` and returns the user
/// `login` field for each. Requires the PAT to carry at least the
/// "Metadata: Read" fine-grained scope (or any `repo` classic scope);
/// 403 / 401 collapse into typed errors via the same mapping the
/// issue-creation path uses.
pub fn list_assignees(repo: &RepoSelection) -> Result<Vec<String>, GithubError> {
    let token = pat::get()?.ok_or(GithubError::NoToken)?;
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("CloudSaw/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| GithubError::Network)?;

    let url = format!(
        "{base}/repos/{owner}/{name}/assignees?per_page=100",
        base = API_BASE,
        owner = repo.owner,
        name = repo.name,
    );

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(token.as_str())
        .send()
        .map_err(|_| GithubError::Network)?;

    let status = resp.status();
    if status.is_success() {
        let users: Vec<AssigneeUser> = resp
            .json()
            .map_err(|_| GithubError::Server(status.as_u16()))?;
        return Ok(users.into_iter().map(|u| u.login).collect());
    }
    let status_code = status.as_u16();
    let body_bytes = resp.bytes().map(|b| b.to_vec()).unwrap_or_default();
    // No rate-limit-via-403 detection here — listing assignees is
    // either authorized or not. Pass through with body-reading so
    // permission errors surface verbatim.
    Err(map_github_error_response(status_code, false, body_bytes))
}

#[derive(serde::Deserialize)]
struct AssigneeUser {
    login: String,
}

#[derive(serde::Deserialize)]
struct IssueStateResponse {
    state: String,
}

fn build_blocking_client() -> Result<reqwest::blocking::Client, GithubError> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("CloudSaw/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| GithubError::Network)
}

/// Shared success/error handling for the issue-state GET/PATCH calls.
/// On 2xx returns the issue's `state` ("open"/"closed"); otherwise maps
/// through the same typed-error pipeline issue creation uses.
fn finish_issue_state(resp: reqwest::blocking::Response) -> Result<String, GithubError> {
    let status = resp.status();
    if status.is_success() {
        let body: IssueStateResponse = resp
            .json()
            .map_err(|_| GithubError::Server(status.as_u16()))?;
        return Ok(body.state);
    }
    let status_code = status.as_u16();
    let is_rate_limit = resp
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .map(|n| n == 0)
        .unwrap_or(false);
    let body_bytes = resp.bytes().map(|b| b.to_vec()).unwrap_or_default();
    Err(map_github_error_response(
        status_code,
        is_rate_limit,
        body_bytes,
    ))
}

/// GET an issue's current open/closed state. Used to pull GitHub →
/// CloudSaw on finding open so the cached status stays in sync.
pub fn get_issue_state(repo: &RepoSelection, issue_number: u32) -> Result<String, GithubError> {
    let token = pat::get()?.ok_or(GithubError::NoToken)?;
    let client = build_blocking_client()?;
    let url = format!(
        "{base}/repos/{owner}/{name}/issues/{number}",
        base = API_BASE,
        owner = repo.owner,
        name = repo.name,
        number = issue_number,
    );
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(token.as_str())
        .send()
        .map_err(|_| GithubError::Network)?;
    finish_issue_state(resp)
}

/// PATCH an issue's state to "open" or "closed" (reopen / close). Used
/// to push a CloudSaw status change to GitHub. Returns the resulting
/// state as GitHub reports it.
pub fn set_issue_state(
    repo: &RepoSelection,
    issue_number: u32,
    state: &str,
) -> Result<String, GithubError> {
    let token = pat::get()?.ok_or(GithubError::NoToken)?;
    let client = build_blocking_client()?;
    let url = format!(
        "{base}/repos/{owner}/{name}/issues/{number}",
        base = API_BASE,
        owner = repo.owner,
        name = repo.name,
        number = issue_number,
    );
    let resp = client
        .patch(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(token.as_str())
        .json(&serde_json::json!({ "state": state }))
        .send()
        .map_err(|_| GithubError::Network)?;
    finish_issue_state(resp)
}

/// PR #87 — Consume a non-2xx GitHub response and surface the
/// literal `message` field GitHub returned. Falls back to the
/// status-only mapping (TokenInvalid / RateLimited / Server) when
/// the body isn't parseable.
///
/// The `is_rate_limit_403` flag is the result of inspecting
/// `x-ratelimit-remaining` BEFORE consuming the body (the header
/// is on the response, not the bytes). When the status is 403 and
/// that flag is set, we route to `RateLimited` regardless of body
/// content — the rate-limit signal is more useful than the generic
/// "rate limit exceeded" message GitHub returns for it.
fn map_github_error_response(
    status: u16,
    is_rate_limit_403: bool,
    body_bytes: Vec<u8>,
) -> GithubError {
    if status == 403 && is_rate_limit_403 {
        return GithubError::RateLimited;
    }
    if status == 429 {
        return GithubError::RateLimited;
    }
    let body_text = String::from_utf8_lossy(&body_bytes);
    let message = extract_github_error_message(&body_text);
    if let Some(message) = message {
        return GithubError::ProviderError {
            status,
            message: cap_message(&message),
        };
    }
    // Body wasn't parseable — fall back to status-only buckets so
    // the user still gets the best information available.
    match status {
        401 | 403 => GithubError::TokenInvalid,
        _ => GithubError::Server(status),
    }
}

/// GitHub error bodies follow `{"message": "...", "errors": [...]}`.
/// Pull the top-level `message` plus, when present, the per-field
/// errors so the UI surfaces both ("Validation Failed: Assignees
/// must contain a valid login (johndoe)" reads much better than the
/// top-level "Validation Failed" alone).
fn extract_github_error_message(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let top = json
        .get("message")
        .and_then(|m| m.as_str())
        .map(|s| s.to_string());
    let details: Vec<String> = json
        .get("errors")
        .and_then(|e| e.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let code = e.get("code").and_then(|c| c.as_str());
                    let field = e.get("field").and_then(|c| c.as_str());
                    let msg = e.get("message").and_then(|c| c.as_str());
                    match (msg, code, field) {
                        (Some(m), _, Some(f)) => Some(format!("{f}: {m}")),
                        (Some(m), _, None) => Some(m.to_string()),
                        (None, Some(c), Some(f)) => Some(format!("{f}: {c}")),
                        (None, Some(c), None) => Some(c.to_string()),
                        _ => None,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    match (top, details.is_empty()) {
        (Some(t), true) => Some(t),
        (Some(t), false) => Some(format!("{t}: {}", details.join(", "))),
        (None, false) => Some(details.join(", ")),
        (None, true) => None,
    }
}

fn cap_message(s: &str) -> String {
    const MAX: usize = 600;
    let trimmed = s.trim();
    if trimmed.chars().count() <= MAX {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX).collect();
    out.push('…');
    out
}

/// Build the prefilled new-issue URL the browser fallback opens. GitHub
/// reads `title`, `body`, and `labels` from the query string. Per
/// Contract 12 §Constraints the PAT NEVER appears in any URL.
pub fn browser_fallback_url(
    repo: &RepoSelection,
    title: &str,
    body: &str,
    labels: &[String],
) -> String {
    let labels_joined = labels.join(",");
    let mut url = format!("https://github.com/{}/{}/issues/new", repo.owner, repo.name,);
    url.push_str(&format!(
        "?title={}&body={}",
        url_encode(title),
        url_encode(body),
    ));
    if !labels_joined.is_empty() {
        url.push_str(&format!("&labels={}", url_encode(&labels_joined)));
    }
    url
}

/// Tiny pure-ASCII URL encoder — we don't need a dep for this. Encodes
/// every byte that isn't in the unreserved set defined by RFC 3986.
fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_encode_preserves_unreserved_and_escapes_rest() {
        assert_eq!(url_encode("hello-world"), "hello-world");
        assert_eq!(url_encode("foo bar"), "foo%20bar");
        assert_eq!(url_encode("a/b"), "a%2Fb");
    }

    #[test]
    fn browser_fallback_url_includes_title_body_labels() {
        let url = browser_fallback_url(
            &RepoSelection {
                owner: "acme".into(),
                name: "repo".into(),
            },
            "Bug: scan froze",
            "Body text",
            &["bug".to_string(), "needs-triage".to_string()],
        );
        assert!(url.starts_with("https://github.com/acme/repo/issues/new"));
        assert!(url.contains("title=Bug%3A%20scan%20froze"));
        assert!(url.contains("body=Body%20text"));
        assert!(url.contains("labels=bug%2Cneeds-triage"));
    }

    #[test]
    fn browser_fallback_url_never_contains_token_or_authorization() {
        let url = browser_fallback_url(
            &RepoSelection {
                owner: "acme".into(),
                name: "repo".into(),
            },
            "t",
            "b",
            &[],
        );
        // Defense in depth: the URL builder takes no token argument,
        // so it can't smuggle one. Belt-and-suspenders assertion.
        assert!(!url.to_lowercase().contains("authorization"));
        assert!(!url.contains("ghp_"));
        assert!(!url.contains("github_pat_"));
    }

    #[test]
    fn map_github_error_extracts_top_message_and_field_errors() {
        let body = br#"{"message":"Validation Failed","errors":[{"resource":"Issue","code":"invalid","field":"assignees","message":"Assignees must contain a valid login (foo)"}]}"#;
        match map_github_error_response(422, false, body.to_vec()) {
            GithubError::ProviderError { status, message } => {
                assert_eq!(status, 422);
                assert!(message.contains("Validation Failed"));
                assert!(message.contains("assignees"));
                assert!(message.contains("valid login"));
            }
            other => panic!("expected ProviderError, got {other:?}"),
        }
    }

    #[test]
    fn map_github_error_top_message_only() {
        let body = br#"{"message":"Not Found"}"#;
        match map_github_error_response(404, false, body.to_vec()) {
            GithubError::ProviderError { status, message } => {
                assert_eq!(status, 404);
                assert_eq!(message, "Not Found");
            }
            other => panic!("expected ProviderError, got {other:?}"),
        }
    }

    #[test]
    fn map_github_error_403_with_rate_limit_header_routes_to_rate_limited() {
        // 403 + remaining=0 → rate-limited regardless of body content.
        let body = br#"{"message":"API rate limit exceeded"}"#;
        assert!(matches!(
            map_github_error_response(403, true, body.to_vec()),
            GithubError::RateLimited
        ));
    }

    #[test]
    fn map_github_error_403_permission_falls_back_to_token_invalid_when_body_empty() {
        assert!(matches!(
            map_github_error_response(403, false, vec![]),
            GithubError::TokenInvalid
        ));
    }

    #[test]
    fn map_github_error_429_routes_to_rate_limited() {
        assert!(matches!(
            map_github_error_response(429, false, vec![]),
            GithubError::RateLimited
        ));
    }

    #[test]
    fn cap_message_truncates_with_ellipsis() {
        let long = "x".repeat(700);
        let capped = cap_message(&long);
        assert!(capped.chars().count() <= 601);
        assert!(capped.ends_with('…'));
    }
}
