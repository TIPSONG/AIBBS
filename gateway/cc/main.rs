mod engine;
use cc_switch_lib::{AppState, AppType, Database, ProviderService};
use std::{env, str::FromStr, sync::Arc};

fn run(args: &[String]) -> Result<(), &'static str> {
    if args == ["serve"] {
        return engine::serve();
    }
    if args == ["version"] {
        println!("aibbs-provider/1");
        return Ok(());
    }
    if args.len() != 4
        || args[0] != "switch"
        || !matches!(args[1].as_str(), "claude" | "codex" | "gemini")
    {
        return Err("unsupported");
    }
    let app = AppType::from_str(&args[1]).map_err(|_| "client")?;
    let state = AppState::new(Arc::new(Database::init().map_err(|_| "database")?));
    let current = ProviderService::current(&state, app.clone()).map_err(|_| "selection")?;
    if current != args[2] {
        return Err("selection-changed");
    }
    ProviderService::switch(&state, app.clone(), &args[3]).map_err(|_| "switch-failed")?;
    if ProviderService::current(&state, app).map_err(|_| "selection")? != args[3] {
        return Err("selection-unconfirmed");
    }
    println!("ok");
    Ok(())
}
fn main() {
    if let Err(code) = run(&env::args().skip(1).collect::<Vec<_>>()) {
        eprintln!("{}", code);
        std::process::exit(1);
    }
}
