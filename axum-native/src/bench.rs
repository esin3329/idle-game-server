//! `EQUAL_BENCH=1`: authenticated read/claim endpoints for the controlled comparison.

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use deadpool_postgres::Pool;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;
use std::{env, fs, sync::Arc, time::{SystemTime, UNIX_EPOCH}};
use tokio_postgres::types::{ToSql, Type};

struct Bench {
    pool: Pool,
    mac: Hmac<Sha256>,
    read_sql: String,
    write_sql: String,
}

/// Reads the key and both SQL files once, before the server starts listening.
pub fn router(pool: Pool) -> Result<Router, Box<dyn std::error::Error>> {
    let key = env::var("JWT_KEY")?;
    if key.is_empty() || !key.is_ascii() {
        return Err("JWT_KEY must be non-empty ASCII".into());
    }
    let bench = Bench {
        pool,
        mac: Hmac::new_from_slice(key.as_bytes())?,
        read_sql: fs::read_to_string(env::var("BENCH_READ_SQL")?)?,
        write_sql: fs::read_to_string(env::var("BENCH_WRITE_SQL")?)?,
    };
    Ok(Router::new()
        .route("/bench/read", get(read))
        .route("/bench/claim", post(claim))
        .with_state(Arc::new(bench)))
}

async fn read(State(bench): State<Arc<Bench>>, headers: HeaderMap) -> Response {
    let Some(sub) = subject(&bench.mac, &headers, now()) else {
        return unauthorized();
    };
    query(&bench.pool, &bench.read_sql, &[(&sub, Type::TEXT)]).await
}

async fn claim(State(bench): State<Arc<Bench>>, headers: HeaderMap) -> Response {
    let Some(sub) = subject(&bench.mac, &headers, now()) else {
        return unauthorized();
    };
    let Some(key) = headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .filter(|value| is_uuid(value))
    else {
        return reply(StatusCode::BAD_REQUEST, r#"{"error":"invalid_key"}"#.into());
    };
    query(&bench.pool, &bench.write_sql, &[(&sub, Type::TEXT), (&key, Type::TEXT)]).await
}

/// One unnamed, typed, parameterized statement returning at most one text payload.
async fn query(pool: &Pool, sql: &str, params: &[(&(dyn ToSql + Sync), Type)]) -> Response {
    let result: Result<Option<String>, ()> = async {
        let client = pool.get().await.map_err(|_| ())?;
        let rows = client.query_typed(sql, params).await.map_err(|_| ())?;
        match rows.as_slice() {
            [] => Ok(None),
            [row] => row.try_get::<_, Option<String>>(0).map_err(|_| ()),
            _ => Err(()),
        }
    }
    .await;
    match result {
        Ok(Some(payload)) => reply(StatusCode::OK, payload),
        Ok(None) => reply(StatusCode::NOT_FOUND, r#"{"error":"not_found"}"#.into()),
        Err(()) => reply(StatusCode::SERVICE_UNAVAILABLE, r#"{"error":"database_unavailable"}"#.into()),
    }
}

fn reply(status: StatusCode, body: String) -> Response {
    let headers = [
        (header::CONTENT_TYPE, "application/json"),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ];
    (status, headers, body).into_response()
}

fn unauthorized() -> Response {
    reply(StatusCode::UNAUTHORIZED, r#"{"error":"unauthorized"}"#.into())
}

fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(f64::MAX, |elapsed| elapsed.as_secs_f64())
}

/// `sub` of a valid, unexpired HS256 bearer token. No clock leeway.
fn subject(mac: &Hmac<Sha256>, headers: &HeaderMap, now: f64) -> Option<String> {
    let token = headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")?;
    let (signed, signature) = token.rsplit_once('.')?;
    let (protected, claims) = signed.split_once('.')?;
    if decode(protected)?.get("alg")?.as_str()? != "HS256" {
        return None;
    }
    let mut mac = mac.clone();
    mac.update(signed.as_bytes());
    mac.verify_slice(&URL_SAFE_NO_PAD.decode(signature).ok()?).ok()?;
    let claims = decode(claims)?;
    if claims.get("exp")?.as_f64()? <= now {
        return None;
    }
    let sub = claims.get("sub")?.as_str()?;
    // Canonical UUID text is lowercase.
    (is_uuid(sub) && !sub.bytes().any(|byte| byte.is_ascii_uppercase())).then(|| sub.to_owned())
}

fn decode(part: &str) -> Option<Value> {
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).ok()?).ok()
}

/// Hyphenated 8-4-4-4-12 hexadecimal form.
fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUB: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    fn mac(key: &str) -> Hmac<Sha256> {
        Hmac::new_from_slice(key.as_bytes()).unwrap()
    }

    fn token(key: &str, protected: &str, claims: &str) -> String {
        let signed = format!("{}.{}", URL_SAFE_NO_PAD.encode(protected), URL_SAFE_NO_PAD.encode(claims));
        let mut mac = mac(key);
        mac.update(signed.as_bytes());
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }

    fn check(authorization: &str) -> Option<String> {
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, authorization.parse().unwrap());
        subject(&mac("secret"), &headers, 1000.0)
    }

    #[test]
    fn accepts_only_valid_unexpired_hs256_with_canonical_sub() {
        let hs256 = r#"{"alg":"HS256","typ":"JWT"}"#;
        let claims = format!(r#"{{"sub":"{SUB}","exp":1001}}"#);
        let good = token("secret", hs256, &claims);
        assert_eq!(check(&format!("Bearer {good}")).as_deref(), Some(SUB));

        let rejected = [
            good.clone(),                                  // no scheme
            format!("Bearer {good}x"),                     // damaged signature
            format!("Bearer {good}.x"),                    // extra segment
            format!("Bearer {}", token("other", hs256, &claims)),
            format!("Bearer {}", token("secret", r#"{"alg":"none"}"#, &claims)),
            format!("Bearer {}", token("secret", r#"{"alg":"HS512"}"#, &claims)),
            format!("Bearer {}", token("secret", hs256, &format!(r#"{{"sub":"{SUB}","exp":1000}}"#))),
            format!("Bearer {}", token("secret", hs256, &format!(r#"{{"sub":"{SUB}"}}"#))),
            format!("Bearer {}", token("secret", hs256, &format!(r#"{{"sub":"{SUB}","exp":"1001"}}"#))),
            format!("Bearer {}", token("secret", hs256, &format!(r#"{{"sub":"{}","exp":1001}}"#, SUB.to_uppercase()))),
            format!("Bearer {}", token("secret", hs256, r#"{"sub":"user-1","exp":1001}"#)),
            format!("Bearer {}", token("secret", hs256, r#"{"sub":1,"exp":1001}"#)),
        ];
        for authorization in rejected {
            assert_eq!(check(&authorization), None, "{authorization}");
        }
        assert_eq!(subject(&mac("secret"), &HeaderMap::new(), 1000.0), None);
    }

    #[test]
    fn uuid_shape() {
        assert!(is_uuid(SUB) && is_uuid(&SUB.to_uppercase()));
        assert!(!is_uuid(&SUB.replace('-', "")));
        assert!(!is_uuid(&format!("{}g", &SUB[..35])));
        assert!(!is_uuid(""));
    }
}
