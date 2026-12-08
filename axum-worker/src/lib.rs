use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use serde_json::{json, Map, Value};
use std::sync::LazyLock;
use tokio_postgres::{NoTls, SimpleQueryMessage};
use tower_service::Service;
use worker::{event, Context, Env, HttpRequest};

static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("catalog.generated.json")).expect("generated catalog")
});

#[event(fetch)]
async fn fetch(req: HttpRequest, env: Env, _ctx: Context) -> worker::Result<axum::http::Response<axum::body::Body>> {
    Ok(Router::new().route("/api/stages", get(stages)).with_state(env).call(req).await?)
}

async fn stages(State(env): State<Env>) -> (StatusCode, Json<Value>) {
    // Worker JS futures run on the single-threaded isolate; SendFuture adapts them
    // to Axum's Send handler requirement.
    match worker::send::SendFuture::new(fetch_rows(env)).await {
        Ok(rows) => (StatusCode::OK, Json(build_catalog(rows))),
        Err(()) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":"서버에 연결할 수 없습니다.","code":"DATABASE_UNAVAILABLE"}))),
    }
}

async fn fetch_rows(env: Env) -> Result<Vec<Value>, ()> {
    let hd = env.hyperdrive("HYPERDRIVE").map_err(|_| ())?;
    let socket = worker::Socket::builder().connect(hd.host(), hd.port()).map_err(|_| ())?;
    let mut config = tokio_postgres::Config::new();
    config.user(&hd.user()).password(&hd.password()).dbname(&hd.database());
    let (client, connection) = config.connect_raw(socket, NoTls).await.map_err(|_| ())?;
    wasm_bindgen_futures::spawn_local(async move { let _ = connection.await; });
    // Simple query protocol avoids named prepared statements, including through Hyperdrive.
    let messages = client.simple_query("SELECT * FROM game.stages").await.map_err(|_| ())?;
    let fields = [
        ("id", "id", false), ("name", "name", false), ("description", "description", false),
        ("sequence", "sequence", true), ("duration_seconds", "durationSeconds", true),
        ("recommended_power", "recommendedPower", true), ("enemy_set", "enemySet", false),
        ("boss_timings", "bossTimings", false), ("max_kills", "maxKills", true),
        ("max_core_energy", "maxCoreEnergy", true), ("core_per_kill", "corePerKill", true),
        ("scrap_per_kill", "scrapPerKill", true), ("entry_requirement", "entryRequirement", false),
        ("enabled", "enabled", false),
    ];
    let mut result = Vec::new();
    for message in messages {
        if let SimpleQueryMessage::Row(row) = message {
            let mut item = Map::new();
            for (column, key, numeric) in fields {
                let value = match row.try_get(column).map_err(|_| ())? {
                    None => Value::Null,
                    Some(s) if key == "enabled" => Value::Bool(s == "t" || s == "true" || s.parse::<i64>().map(|n| n != 0).unwrap_or(false)),
                    Some(s) if numeric => serde_json::from_str(s).map_err(|_| ())?,
                    Some(s) => Value::String(s.to_owned()),
                };
                item.insert(key.to_owned(), value);
            }
            result.push(Value::Object(item));
        }
    }
    Ok(result)
}

fn array_or(value: Option<&Value>, fallback: impl FnOnce() -> Value) -> Value {
    match value {
        Some(value @ Value::Array(_)) => value.clone(),
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok().filter(Value::is_array).unwrap_or_else(fallback),
        _ => fallback(),
    }
}

fn build_catalog(mut rows: Vec<Value>) -> Value {
    let catalog = &*CATALOG;
    let static_stages = catalog["stages"].as_array().unwrap();
    if rows.is_empty() { rows = static_stages.clone(); }
    rows.sort_by_key(|v| v["sequence"].as_i64().unwrap_or(0));
    Value::Array(rows.iter().map(|row| {
        let id = row["id"].as_str().unwrap_or("");
        let static_stage = static_stages.iter().find(|s| s["id"] == id);
        let mut output = Map::new();
        for key in ["id", "name", "description", "sequence", "durationSeconds", "recommendedPower"] {
            if let Some(v) = row.get(key) { output.insert(key.into(), v.clone()); }
        }
        for key in ["enemySet", "bossTimings"] {
            output.insert(key.into(), array_or(row.get(key), || {
                static_stage.and_then(|s| s.get(key)).cloned().unwrap_or_else(|| Value::Array(Vec::new()))
            }));
        }
        for key in ["maxKills", "maxCoreEnergy", "corePerKill", "scrapPerKill"] {
            let value = row.get(key).filter(|v| !v.is_null()).or_else(|| static_stage.and_then(|s| s.get(key)).filter(|v| !v.is_null())).unwrap_or(&catalog["defaults"][key]);
            output.insert(key.into(), value.clone());
        }
        if let Some(v) = row.get("entryRequirement") { output.insert("entryRequirement".into(), v.clone()); }
        let enabled = match row.get("enabled") { None => true, Some(Value::Bool(b)) => *b, Some(Value::Null) => false, Some(_) => true };
        let requirement = row.get("entryRequirement").and_then(Value::as_str).unwrap_or("");
        let required_stage = requirement.strip_prefix("clear_").unwrap_or(requirement);
        let unlocked = required_stage.is_empty() || requirement == "none" || row["sequence"] == 1;
        let bosses = catalog["bossesByStageId"][id].as_array().map(|list| list.iter().map(|b| {
            let mut boss = Map::new();
            for field in ["code", "name", "description", "hp", "attackPower", "patterns", "scrapBonus"] { if let Some(v) = b.get(field) { boss.insert(field.into(), v.clone()); } }
            Value::Object(boss)
        }).collect()).unwrap_or_default();
        output.insert("enabled".into(), json!(enabled));
        output.insert("bosses".into(), Value::Array(bosses));
        output.insert("unlocked".into(), json!(unlocked));
        output.insert("canEnter".into(), json!(enabled && unlocked));
        output.insert("progress".into(), Value::Null);
        Value::Object(output)
    }).collect())
}

