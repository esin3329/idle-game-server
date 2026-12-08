use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use serde_json::{json, Value};
use tokio_postgres::NoTls;
mod catalog;
use catalog::{build_catalog, parse_rows};
use tower_service::Service;
use worker::{event, Context, Env, HttpRequest};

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
    parse_rows(messages)
}
