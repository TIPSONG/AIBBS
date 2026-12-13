//! Private, newline-delimited stdio protocol. No HTTP control server, Tauri window,
//! credentials on the command line, or raw upstream errors in responses.
use cc_switch_lib::{
    mode::{controller, stack},
    AppState, AppType, Database, Provider, ProviderService,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    io::{self, BufRead, Write},
    str::FromStr,
    sync::Arc,
};
use tokio::runtime::Runtime;
use toml_edit::{value, DocumentMut};

type Result<T> = std::result::Result<T, &'static str>;
fn required<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().filter(|s| !s.is_empty()).ok_or("input")
}
fn ids(v: &Value) -> Result<Vec<String>> {
    let list = v.as_array().ok_or("input")?;
    if list.len() > 512 {
        return Err("input");
    }
    list.iter()
        .map(|x| x.as_str().map(str::to_owned).ok_or("input"))
        .collect()
}
fn client(q: &Value) -> Result<AppType> {
    let name = required(q, "app")?;
    if !matches!(
        name,
        "claude"
            | "claude-desktop"
            | "codex"
            | "gemini"
            | "grokbuild"
            | "opencode"
            | "kimi"
            | "dsh"
    ) {
        return Err("client");
    }
    AppType::from_str(name).map_err(|_| "client")
}
fn live(app: &AppType) -> Result<Vec<String>> {
    let config = ProviderService::read_live_settings(app.clone()).map_err(|_| "live")?;
    let rows = if *app == AppType::OpenCode {
        &config["provider"]
    } else {
        &config
    };
    if rows.is_null() {
        return Ok(vec![]);
    }
    Ok(rows.as_object().ok_or("live")?.keys().cloned().collect())
}
fn toml_fields(app: &str, raw: &str) -> Result<Value> {
    let d = raw.parse::<DocumentMut>().map_err(|_| "toml")?;
    let codex = app == "codex";
    let key = if codex {
        d.get("model_provider")
    } else {
        d.get("models").and_then(|m| m.get("default"))
    }
    .and_then(|k| k.as_str())
    .unwrap_or("");
    let t = d
        .get(if codex { "model_providers" } else { "model" })
        .and_then(|m| m.get(key));
    let field = |name: &str| {
        t.and_then(|m| m.get(name))
            .and_then(|v| v.as_str())
            .unwrap_or("")
    };
    let model = if codex {
        d.get("model").and_then(|m| m.as_str()).unwrap_or("")
    } else {
        field("model")
    };
    Ok(
        json!({"url":field("base_url"), "model":model,"hasKey":!field("api_key").is_empty() || !field("experimental_bearer_token").is_empty(),
        "envKey":!field("env_key").is_empty(),
        "customHeaders":t.is_some_and(|row| ["http_headers","env_http_headers","headers"].iter().any(|k|row.get(*k).is_some())),
        "wire":if codex {field("wire_api")} else {field("api_backend")}}),
    )
}
// The read-only path intentionally never initializes SQLite or migrates a profile.
fn inspect(q: &Value) -> Result<Value> {
    let mut result = json!({"live":{},"toml":{}});
    // Kimi creates a default for its first provider and refuses to remove that provider.
    let kimi = std::env::var_os("KIMI_CODE_HOME")
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("CC_SWITCH_TEST_HOME")
                .map(|p| std::path::PathBuf::from(p).join(".kimi-code"))
        });
    if let Some(d) = kimi
        .and_then(|p| std::fs::read_to_string(p.join("config.toml")).ok())
        .and_then(|s| s.parse::<DocumentMut>().ok())
    {
        if let Some(provider) = d
            .get("default_model")
            .and_then(|v| v.as_str())
            .and_then(|key| d.get("models")?.get(key)?.get("provider")?.as_str())
        {
            result["kimiDefault"] = json!(provider);
        }
    }
    for app in [AppType::OpenCode, AppType::Dsh, AppType::Kimi] {
        if let Ok(l) = live(&app) {
            result["live"][app.as_str()] = json!(l);
        }
    }
    if let Some(rows) = q["toml"].as_array() {
        for r in rows {
            if let Ok(fields) = toml_fields(required(r, "app")?, r["config"].as_str().unwrap_or(""))
            {
                result["toml"][required(r, "ref")?] = fields;
            }
        }
    }
    Ok(result)
}
fn change_toml(app: &AppType, p: &mut Provider, q: &Value) -> Result<()> {
    let raw = p.settings_config["config"].as_str().unwrap_or("");
    let mut d = raw.parse::<DocumentMut>().map_err(|_| "toml")?;
    let model = required(q, "model")?;
    let url = required(q, "url")?;
    if *app == AppType::Codex {
        let key = d
            .get("model_provider")
            .and_then(|x| x.as_str())
            .unwrap_or("aibbs")
            .to_string();
        if key == "openai" || key.is_empty() {
            return Err("official");
        }
        d["model_provider"] = value(key.clone());
        d["model"] = value(model);
        let t = &mut d["model_providers"][&key];
        t["name"] = value(p.name.clone());
        t["base_url"] = value(url);
        if t.get("wire_api").is_none() {
            t["wire_api"] = value("responses")
        }
        if t.get("requires_openai_auth").is_none() {
            t["requires_openai_auth"] = value(true)
        }
        if let Some(token) = q["key"].as_str().filter(|s| !s.is_empty()) {
            if t.get("env_key").is_some() || t.get("experimental_bearer_token").is_some() {
                return Err("auth");
            }
            p.settings_config["auth"]["OPENAI_API_KEY"] = json!(token);
        }
    } else {
        let key = d
            .get("models")
            .and_then(|m| m.get("default"))
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("aibbs-{}", p.id));
        d["models"]["default"] = value(key.clone());
        let t = &mut d["model"][&key];
        t["model"] = value(model);
        t["name"] = value(p.name.clone());
        t["base_url"] = value(url);
        if t.get("api_backend").is_none() {
            t["api_backend"] = value("responses")
        }
        if t.get("context_window").is_none() {
            t["context_window"] = value(500000i64)
        }
        if let Some(token) = q["key"].as_str().filter(|s| !s.is_empty()) {
            if t.get("env_key").is_some() {
                return Err("auth");
            }
            t["api_key"] = value(token);
        }
    }
    p.settings_config["config"] = json!(d.to_string());
    Ok(())
}
fn save(state: &AppState, app: AppType, q: &Value) -> Result<Value> {
    let id = required(q, "id")?;
    let existing = state
        .db
        .get_provider_by_id(id, app.as_str())
        .map_err(|_| "database")?;
    if q["op"] == "delete" {
        if existing.is_none() {
            return Err("missing");
        }
        ProviderService::delete(state, app, id).map_err(|_| "delete")?;
        return Ok(json!({}));
    }
    let editing = q["editing"] == true;
    if existing.is_some() != editing {
        return Err("changed");
    }
    let mut p = existing
        .unwrap_or_else(|| Provider::with_id(id.to_owned(), String::new(), json!({}), None));
    p.name = required(q, "name")?.into();
    if !editing {
        p.category = Some("custom".to_string());
        p.created_at = q["created"].as_i64();
    }
    if q["renameOnly"] != true {
        if matches!(app, AppType::Codex | AppType::GrokBuild) {
            change_toml(&app, &mut p, q)?;
        } else {
            if !q["settings"].is_object() {
                return Err("input");
            }
            p.settings_config = q["settings"].clone();
        }
        if q["meta"].as_object().is_some_and(|m| !m.is_empty()) {
            let mut meta = serde_json::to_value(&p.meta).map_err(|_| "input")?;
            for (key, v) in q["meta"].as_object().unwrap() {
                meta[key] = v.clone();
            }
            p.meta = Some(serde_json::from_value(meta).map_err(|_| "meta")?);
        }
    }
    if editing {
        ProviderService::update(state, app, Some(id), p).map_err(|_| "update")?;
    } else {
        ProviderService::add_without_switching(state, app, p).map_err(|_| "add")?;
    }
    Ok(json!({}))
}
fn additive(
    state: &AppState,
    app: &AppType,
    add: &[String],
    remove: &[String],
    choice: Option<&str>,
) -> Result<()> {
    for id in add {
        if *app == AppType::Kimi {
            ProviderService::add_to_live_config(state, app.clone(), id).map_err(|_| "enable")?;
        } else {
            ProviderService::switch(state, app.clone(), id).map_err(|_| "enable")?;
        }
    }
    // Kimi requires a live default at every step. Select its replacement before
    // dropping the previous provider, including when undoing the operation.
    if let Some(id) = choice {
        ProviderService::switch(state, app.clone(), id).map_err(|_| "switch")?;
    }
    for id in remove {
        ProviderService::remove_from_live_config(state, app.clone(), id).map_err(|_| "disable")?;
    }
    Ok(())
}
fn edit_live(state: &AppState, app: AppType, q: &Value) -> Result<Value> {
    if !app.is_additive_mode() {
        return Err("client");
    }
    let original = ids(&q["from"])?;
    let desired = ids(&q["to"])?;
    let known = state
        .db
        .get_all_providers(app.as_str())
        .map_err(|_| "database")?;
    let managed = |all: Vec<String>| {
        all.into_iter()
            .filter(|id| known.contains_key(id))
            .collect::<BTreeSet<_>>()
    };
    let have = managed(original.clone());
    let want = managed(desired.clone());
    if have.len() != original.len() || want.len() != desired.len() {
        return Err("changed");
    }
    let current = live(&app).or_else(|_| {
        if app == AppType::OpenCode && have.is_empty() && q["missingFile"] == true {
            Ok(vec![])
        } else {
            Err("live")
        }
    })?;
    if managed(current) != have {
        return Err("changed");
    }
    let diff = |a: &BTreeSet<String>, b: &BTreeSet<String>| {
        a.difference(b).cloned().collect::<Vec<String>>()
    };
    let choice = q["choice"].as_str();
    let before = if app == AppType::Kimi {
        ProviderService::current(state, app.clone()).map_err(|_| "live")?
    } else {
        String::new()
    };
    if app == AppType::Kimi
        && ((have.contains(&before) && !want.contains(&before) && choice.is_none())
            || choice.is_some_and(|id| !want.contains(id)))
    {
        return Err("disable");
    }
    let select = choice.filter(|id| app == AppType::Kimi && *id != before);
    let result = additive(
        state,
        &app,
        &diff(&want, &have),
        &diff(&have, &want),
        select,
    );
    let after = managed(live(&app)?);
    let selection_ok = select.is_none_or(|id| {
        ProviderService::current(state, app.clone()).is_ok_and(|active| active == id)
    });
    if result.is_err() || after != want || !selection_ok {
        let restore = select.and_then(|_| have.contains(&before).then_some(before.as_str()));
        additive(
            state,
            &app,
            &diff(&have, &after),
            &diff(&after, &have),
            restore,
        )
        .map_err(|_| "rollback")?;
        return Err(result.err().unwrap_or("verify"));
    }
    Ok(json!({}))
}

async fn safe_listener(state: &AppState) -> Result<()> {
    let config = state
        .db
        .get_global_proxy_config()
        .await
        .map_err(|_| "database")?;
    if config.listen_address != "127.0.0.1"
        || config.listen_port < 1024
        || matches!(config.listen_port, 18724 | 18725)
    {
        return Err("listener");
    }
    Ok(())
}
async fn proxy_info(state: &AppState) -> Result<Value> {
    if !state.proxy_service.is_running().await {
        return Ok(json!({"running":false}));
    }
    let s = state
        .proxy_service
        .get_status()
        .await
        .map_err(|_| "status")?;
    Ok(
        json!({"running":s.running,"port":s.port,"active":s.active_connections,"total":s.total_requests,
        "ok":s.success_requests,"failed":s.failed_requests,"failovers":s.failover_count,"uptime":s.uptime_seconds}),
    )
}
async fn set_auto(state: &AppState, app: &AppType, on: bool) -> Result<()> {
    if !app.supports_local_proxy() {
        return if on { Err("unsupported") } else { Ok(()) };
    }
    let mut config = state
        .db
        .get_proxy_config_for_app(app.as_str())
        .await
        .map_err(|_| "database")?;
    if config.auto_failover_enabled != on {
        config.auto_failover_enabled = on;
        state
            .db
            .update_proxy_config_for_app(config)
            .await
            .map_err(|_| "database")?;
    }
    Ok(())
}
fn set_queue(state: &AppState, app: &AppType, queue: &[String]) -> Result<()> {
    let name = app.as_str();
    let old = state
        .db
        .get_failover_queue(name)
        .map_err(|_| "database")?
        .into_iter()
        .map(|r| r.provider_id)
        .collect::<Vec<_>>();
    if old == queue {
        return Ok(());
    }
    let all = state.db.get_all_providers(name).map_err(|_| "database")?;
    if !queue.iter().all(|id| all.contains_key(id)) {
        return Err("changed");
    }
    // CC Switch uses provider sort_index for failover. Reorder the selected slots only.
    let mut selected = queue.iter();
    let order = all
        .keys()
        .enumerate()
        .map(|(i, k)| {
            let id = if queue.contains(k) {
                selected.next().unwrap()
            } else {
                k
            };
            (id.to_owned(), i)
        })
        .collect::<Vec<_>>();
    state
        .db
        .update_provider_sort_indexes(name, &order)
        .map_err(|_| "queue")?;
    for id in &old {
        if !queue.contains(id) {
            state
                .db
                .remove_from_failover_queue(name, id)
                .map_err(|_| "queue")?
        }
    }
    for id in queue {
        if !old.contains(id) {
            state
                .db
                .add_to_failover_queue(name, id)
                .map_err(|_| "queue")?
        }
    }
    Ok(())
}
fn check_route(state: &AppState, app: &AppType, id: &str, failover: bool) -> Result<()> {
    let p = state
        .db
        .get_provider_by_id(id, app.as_str())
        .map_err(|_| "database")?
        .ok_or("missing")?;
    controller::reject_unsupported_official(app, &p).map_err(|_| "official")?;
    if p.uses_proxy_injected_oauth()
        || (failover
            && (p.category.as_deref() == Some("official") || p.uses_managed_account_auth()))
    {
        return Err("official");
    }
    Ok(())
}
async fn apply_proxy(state: &AppState, app: &AppType, q: &Value) -> Result<()> {
    let mode = required(q, "mode")?;
    let stack_mode = mode == "stack";
    let target = required(q, "target")?;
    let auto = q["failover"] == true;
    let queue = ids(&q["queue"])?;
    let members = ids(&q["members"])?;
    if !matches!(mode, "route" | "stack") || !app.has_route_mode() {
        return Err("unsupported");
    }
    if auto && (stack_mode || !app.supports_local_proxy() || queue.len() < 2 || queue[0] != target)
    {
        return Err("queue");
    }
    if stack_mode && (!stack::supports_stack(app) || !members.iter().any(|s| s == target)) {
        return Err("stack");
    }
    safe_listener(state).await?;
    check_route(state, app, target, auto)?;
    if auto {
        for id in &queue {
            check_route(state, app, id, true)?
        }
    }
    if stack_mode {
        for id in &members {
            check_route(state, app, id, false)?
        }
    }
    set_auto(state, app, false).await?;
    controller::enter_with_route(state, app, stack_mode, Some(target))
        .await
        .map_err(|_| "route")?;
    if stack_mode {
        let view = controller::stack_views(state, app).map_err(|_| "stack")?;
        for id in &members {
            if !view.members.iter().any(|m| m.provider_id == *id) {
                controller::set_stack_member(state, app, id, true)
                    .await
                    .map_err(|_| "stack")?;
            }
        }
        for row in view.members {
            if !members.contains(&row.provider_id) {
                controller::set_stack_member(state, app, &row.provider_id, false)
                    .await
                    .map_err(|_| "stack")?;
            }
        }
    }
    if app.supports_local_proxy() && !stack_mode && (auto || q["restoreQueue"] == true) {
        set_queue(state, app, &queue)?
    }
    set_auto(state, app, auto).await?;
    let active = controller::app_mode_view(state, app).map_err(|_| "verify")?;
    if active.mode != mode
        || !active.attached
        || active.route_provider_id.as_deref() != Some(target)
    {
        return Err("verify");
    }
    Ok(())
}
fn activate(state: &AppState, rt: &Runtime, app: &AppType, q: &Value) -> Result<()> {
    let view = controller::app_mode_view(state, app).map_err(|_| "live")?;
    let mode = required(q, "mode")?;
    if mode == "direct" {
        let target = required(q, "target")?;
        if state
            .db
            .get_provider_by_id(target, app.as_str())
            .map_err(|_| "database")?
            .is_none()
        {
            return Err("missing");
        }
        if view.mode != "direct" {
            rt.block_on(controller::exit(state, app))
                .map_err(|_| "exit")?;
        }
        let current = ProviderService::current(state, app.clone()).map_err(|_| "selection")?;
        if current != target {
            ProviderService::switch(state, app.clone(), target).map_err(|_| "switch")?;
        }
        if ProviderService::current(state, app.clone()).map_err(|_| "selection")? != target {
            return Err("verify");
        }
        if q["restoreQueue"] == true && app.supports_local_proxy() {
            set_queue(state, app, &ids(&q["queue"])?)?
        }
    } else {
        rt.block_on(apply_proxy(state, app, q))?;
    }
    Ok(())
}
fn access(
    state: &AppState,
    rt: &Runtime,
    app: AppType,
    q: &Value,
    owned: &mut BTreeSet<String>,
) -> Result<Value> {
    if app.is_additive_mode() {
        return edit_live(state, app, q);
    }
    let before = &q["before"];
    let after = &q["after"];
    let view = controller::app_mode_view(state, &app).map_err(|_| "live")?;
    let current = if view.mode == "direct" {
        view.direct_provider_id
    } else {
        view.route_provider_id
    };
    if before["mode"] != view.mode || before["target"].as_str() != current.as_deref() {
        return Err("changed");
    }
    if let Err(error) = activate(state, rt, &app, after) {
        if current.is_some() {
            let mut undo = before.clone();
            undo["restoreQueue"] = json!(true);
            activate(state, rt, &app, &undo).map_err(|_| "rollback")?;
        }
        return Err(error);
    }
    if after["mode"] == "direct" {
        owned.remove(app.as_str());
    } else {
        owned.insert(app.as_str().into());
    }
    Ok(json!({}))
}
async fn settings(state: &AppState, q: &Value) -> Result<Value> {
    let mut global = state
        .db
        .get_global_proxy_config()
        .await
        .map_err(|_| "database")?;
    let port = q["port"]
        .as_u64()
        .filter(|n| (1024..=65535).contains(n) && !matches!(n, 18724 | 18725))
        .ok_or("listener")? as u16;
    if (port != global.listen_port || global.listen_address != "127.0.0.1")
        && state.proxy_service.is_running().await
    {
        return Err("running");
    }
    global.listen_port = port;
    global.listen_address = "127.0.0.1".to_owned();
    global.enable_logging = q["logging"].as_bool().ok_or("input")?;
    let app = client(q)?;
    if !app.supports_local_proxy() {
        return Err("client");
    }
    let name = app.as_str();
    let mut c = state
        .db
        .get_proxy_config_for_app(name)
        .await
        .map_err(|_| "database")?;
    let num = |key: &str, min: u64, max: u64| {
        q[key]
            .as_u64()
            .filter(|v| (min..=max).contains(v))
            .map(|n| n as u32)
            .ok_or("input")
    };
    c.max_retries = num("retries", 0, 10)?;
    c.streaming_first_byte_timeout = num("first", 1, 3600)?;
    c.streaming_idle_timeout = num("idle", 1, 3600)?;
    c.non_streaming_timeout = num("timeout", 1, 7200)?;
    c.circuit_failure_threshold = num("failures", 1, 100)?;
    c.circuit_success_threshold = num("successes", 1, 100)?;
    c.circuit_timeout_seconds = num("cooldown", 1, 86400)?;
    c.circuit_error_rate_threshold = num("rate", 1, 100)? as f64 / 100.0;
    c.circuit_min_requests = num("minimum", 1, 10000)?;
    let old = state
        .db
        .get_global_proxy_config()
        .await
        .map_err(|_| "database")?;
    state
        .proxy_service
        .update_global_config(&global)
        .await
        .map_err(|_| "settings")?;
    if state
        .db
        .update_proxy_config_for_app(c.clone())
        .await
        .is_err()
    {
        state
            .proxy_service
            .update_global_config(&old)
            .await
            .map_err(|_| "rollback")?;
        return Err("settings");
    }
    state
        .proxy_service
        .update_circuit_breaker_config_for_app(name, (&c).into())
        .await
        .map_err(|_| "settings")?;
    Ok(json!({}))
}
async fn shutdown(state: &AppState, owned: &mut BTreeSet<String>) -> Result<()> {
    if proxy_info(state).await?["active"].as_u64().unwrap_or(0) > 0 {
        return Err("active");
    }
    for name in owned.clone() {
        let app = AppType::from_str(&name).map_err(|_| "client")?;
        controller::exit(state, &app).await.map_err(|_| "exit")?;
        owned.remove(&name);
    }
    if state.proxy_service.is_running().await {
        state.proxy_service.stop().await.map_err(|_| "stop")?;
    }
    Ok(())
}
fn dispatch(
    state: &AppState,
    rt: &Runtime,
    q: &Value,
    owned: &mut BTreeSet<String>,
) -> Result<Value> {
    match required(q, "op")? {
        "status" => return rt.block_on(proxy_info(state)),
        "save" | "delete" => return save(state, client(q)?, q),
        "access" => return access(state, rt, client(q)?, q, owned),
        "settings" => return rt.block_on(settings(state, q)),
        "stack" => {
            let view = controller::stack_views(state, &client(q)?).map_err(|_| "stack")?;
            return Ok(json!({"members":view.members,"notice":view.notice}));
        }
        "start" => {
            rt.block_on(safe_listener(state))?;
            let old = rt
                .block_on(state.db.get_global_proxy_config())
                .map_err(|_| "database")?;
            if rt.block_on(state.proxy_service.start()).is_err() {
                rt.block_on(state.db.update_global_proxy_config(old))
                    .map_err(|_| "rollback")?;
                return Err("start");
            }
        }
        "stop" => {
            if !owned.is_empty() {
                return Err("attached");
            }
            rt.block_on(shutdown(state, owned))?;
        }
        "quit" => rt.block_on(shutdown(state, owned))?,
        _ => return Err("unsupported"),
    }
    rt.block_on(proxy_info(state))
}
pub fn serve() -> Result<()> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|_| "runtime")?;
    let mut db = None;
    let mut owned = BTreeSet::new();
    let mut out = io::stdout();
    let mut outcome = Ok(());
    for line in io::stdin().lock().lines() {
        let Some(q) = line.ok().and_then(|line| {
            serde_json::from_str::<Value>(line.trim_start_matches('\u{feff}')).ok()
        }) else {
            // A malformed control message must still pass through proxy cleanup.
            outcome = Err("input");
            break;
        };
        let result = if q["op"] == "inspect" {
            inspect(&q)
        } else if q["op"] == "quit" && db.is_none() {
            Ok(json!({}))
        } else {
            if db.is_none() {
                db = Some(AppState::new(Arc::new(
                    Database::init().map_err(|_| "database")?,
                )));
            }
            dispatch(db.as_ref().unwrap(), &rt, &q, &mut owned)
        };
        let exit = result.is_ok() && q["op"] == "quit";
        let response = match result {
            Ok(body) => json!({"ok":true,"result":body}),
            Err(code) => json!({"ok":false,"code":code}),
        };
        if writeln!(out, "AIBBS1 {}", response)
            .and_then(|_| out.flush())
            .is_err()
        {
            break;
        }
        if exit {
            return Ok(());
        }
    }
    // A closed parent pipe must not leave clients pointing at a dead server.
    if let Some(state) = db {
        for _ in 0..60 {
            if rt.block_on(shutdown(&state, &mut owned)) != Err("active") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    }
    outcome
}
