use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use deadpool_postgres::{Manager, Pool};
use serde_json::{json, Value};
use std::{env, net::{IpAddr, Ipv4Addr, SocketAddr}};
use tokio_postgres::NoTls;
use url::Url;

mod bench;
#[path = "../../axum-worker/src/catalog.rs"]
mod catalog;

async fn stages(State(pool): State<Pool>) -> (StatusCode, Json<Value>) {
    let result = async {
        let client = pool.get().await.map_err(|_| ())?;
        let messages = client.simple_query("SELECT * FROM game.stages").await.map_err(|_| ())?;
        catalog::parse_rows(messages)
    }.await;
    match result {
        Ok(rows) => (StatusCode::OK, Json(catalog::build_catalog(rows))),
        Err(()) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":"서버에 연결할 수 없습니다.","code":"DATABASE_UNAVAILABLE"}))),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let database_url = env::var("DATABASE_URL")?;
    let url = Url::parse(&database_url)?;
    let host = url.host_str().ok_or("DATABASE_URL must have a loopback host")?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if !(host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()))
        || url.query_pairs().any(|(key, _)| key == "host" || key == "hostaddr") {
        return Err("DATABASE_URL must use a loopback host without host overrides".into());
    }
    let config = database_url.parse::<tokio_postgres::Config>()?;
    let pool = Pool::builder(Manager::new(config, NoTls)).max_size(10).build()?;
    let port = env::var("PORT")?.parse::<u16>()?;
    let app = if env::var("EQUAL_BENCH").is_ok_and(|value| value == "1") {
        bench::router(pool)?
    } else {
        Router::new().route("/api/stages", get(stages)).with_state(pool)
    };
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
