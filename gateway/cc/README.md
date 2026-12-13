# 可选的 CC Switch 适配器

本目录保留原工作台编写的 [命令行入口](./main.rs) 和 [Rust 适配层](./engine.rs)。它使用 CC Switch 提供的 Rust API 管理供应商、代理、回退队列和客户端切换。已移除会话索引、资料库及相关同步入口。该适配层属于独立开发示例，Node.js 网关和公告板均不依赖此目录。

**运行边界**　`switch` 和 `serve` 中的管理操作可以写入 CC Switch 数据库及关联客户端的真实配置。建议只在隔离的测试账户中调试，事先备份客户端配置。请勿转发不受信任的消息到标准输入。不要通过 Web 或 MCP 暴露此控制接口。

## 可选构建

1. 准备一份独立的 [CC Switch 4.0.26 源码副本](https://github.com/farion1231/cc-switch/tree/f621d4216189ef06bcc6acd3588c84937b9794e1)。按上游仓库说明配置 Rust、Tauri、系统依赖和前端构建产物。适配器依赖该版本的 `cc_switch_lib`，API 可能随上游版本变化。
2. 在该副本的 `src-tauri/src/bin/aibbs-provider/` 下放置本目录的 `main.rs`、`engine.rs` 和 `provider.manifest`。Cargo 会将 `main.rs` 识别为单独的二进制目标。它沿用上游包已有的 `serde_json`、`tokio`、`toml_edit` 和库依赖。
3. 在该副本的 `src-tauri/` 目录构建。Windows MSVC 需要嵌入 [Common Controls 6 应用清单](./provider.manifest)，否则进程可能无法加载。PowerShell 示例将链接参数只传给这个目标。

```powershell
$manifest = (Resolve-Path 'src/bin/aibbs-provider/provider.manifest').Path
cargo rustc --locked --release --bin aibbs-provider -- -C link-arg=/MANIFEST:EMBED -C "link-arg=/MANIFESTINPUT:$manifest"
```

其他平台可尝试 `cargo build --locked --release --bin aibbs-provider`。上游工作区可能自定义 Cargo 输出位置。

## 最小自检

在构建产物目录运行以下两项。它们不需要初始化 CC Switch 数据库。

```powershell
./aibbs-provider.exe version
'{"op":"quit"}' | ./aibbs-provider.exe serve
```

首条输出 `aibbs-provider/1`。第二条是标准输入协议的退出请求，每行一个 UTF-8 JSON 对象，应收到 `AIBBS1 {"ok":true,"result":{}}`。

已有 Windows 验证使用预构建的 CC Switch 4.0.26 库，完成适配器链接、版本与退出协议检查。上述全新上游源码构建流程、其他平台及真实客户端的代理切换、配置写入和回退尚未在公开版中验证。

## 许可

适配器代码按仓库的 MIT 许可证发布。外部依赖 [CC Switch](https://github.com/farion1231/cc-switch) 的 MIT 声明保留在 [LICENSE-CC-Switch](./LICENSE-CC-Switch)。本目录不分发上游源码、预编译库或可执行文件。
