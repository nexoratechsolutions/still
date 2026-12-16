use worker::*;

// Naive recursive fib, for CPU comparison only (no memoisation).
fn fib(n: u32) -> u64 {
    if n < 2 {
        n as u64
    } else {
        fib(n - 1) + fib(n - 2)
    }
}

fn json_response(status: u16, body: String) -> Result<Response> {
    Ok(Response::builder()
        .with_status(status)
        .with_header("content-type", "application/json")?
        .fixed(body.into_bytes()))
}

// Feature-equivalent Durable Object variant: per ping, store lastSeen in
// DO (KV-style) storage and set an alarm 2s out; alarm() increments an
// `alerts` counter after >=2s of silence. `#[durable_object(alarm)]`
// generates only the core (constructor+fetch) and alarm bindings.
#[durable_object(alarm)]
pub struct PingHome {
    state: State,
    _env: Env,
}

impl DurableObject for PingHome {
    fn new(state: State, env: Env) -> Self {
        Self { state, _env: env }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        let storage = self.state.storage();
        if req.path() == "/event/ping" {
            if req.method() != Method::Post {
                return json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string());
            }
            let now = Date::now().as_millis() as i64;
            storage.put("lastSeen", now).await?;
            storage.set_alarm(2000_i64).await?;
            return json_response(200, "{\"ok\":true}".to_string());
        }
        if req.path() == "/state" {
            if req.method() != Method::Get {
                return json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string());
            }
            let last_seen: i64 = storage.get("lastSeen").await?.unwrap_or(0);
            let alerts: i64 = storage.get("alerts").await?.unwrap_or(0);
            return json_response(
                200,
                format!("{{\"lastSeen\":{},\"alerts\":{}}}", last_seen, alerts),
            );
        }
        json_response(404, "{\"ok\":false,\"error\":\"not found\"}".to_string())
    }

    async fn alarm(&self) -> Result<Response> {
        let storage = self.state.storage();
        let last_seen: i64 = storage.get("lastSeen").await?.unwrap_or(0);
        let now = Date::now().as_millis() as i64;
        if now - last_seen >= 2000 {
            let alerts: i64 = storage.get("alerts").await?.unwrap_or(0);
            storage.put("alerts", alerts + 1).await?;
        }
        Response::empty()
    }
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let path = req.path();
    let method = req.method();

    if path == "/event/ping" {
        return match method {
            Method::Get | Method::Post => json_response(200, "{\"ok\":true}".to_string()),
            _ => json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string()),
        };
    }

    if path == "/fib" {
        if method != Method::Get {
            return json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string());
        }
        let url = req.url()?;
        let n: Option<u32> = url
            .query_pairs()
            .find(|(k, _)| k == "n")
            .and_then(|(_, v)| v.parse::<u32>().ok());
        let Some(n) = n else {
            return json_response(400, "{\"ok\":false,\"error\":\"missing or invalid n\"}".to_string());
        };
        if n > 40 {
            return json_response(400, "{\"ok\":false,\"error\":\"n too large (max 40)\"}".to_string());
        }
        let result = fib(n);
        return json_response(200, format!("{{\"n\":{},\"result\":{}}}", n, result));
    }

    if path == "/do-ping" {
        if method != Method::Post {
            return json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string());
        }
        let stub = env.durable_object("PING_HOME")?.get_by_name("kitchen")?;
        let do_req = Request::new("https://do.internal/event/ping", Method::Post)?;
        return stub.fetch_with_request(do_req).await;
    }

    if path == "/do-state" {
        if method != Method::Get {
            return json_response(405, "{\"ok\":false,\"error\":\"method not allowed\"}".to_string());
        }
        let stub = env.durable_object("PING_HOME")?.get_by_name("kitchen")?;
        let do_req = Request::new("https://do.internal/state", Method::Get)?;
        return stub.fetch_with_request(do_req).await;
    }

    json_response(404, "{\"ok\":false,\"error\":\"not found\"}".to_string())
}
