#!/usr/bin/env bash
# 只测试实际路由函数，不需要网络、Cargo 构建或真实插件制品。
set -euo pipefail
source "$(dirname "$0")/plugin_scope.sh"

sdk=crates/plugin/tiangong-plugin-sidecar
three='["ubuntu-22.04","macos-latest","windows-latest"]'

expect_scope() {
  local expected="$1" full="$2"
  shift 2
  resolve_plugin_scope "$@"
  if [[ "$sdk_runners" != "$expected" || "$check_all" != "$full" ]]; then
    printf 'unexpected scope: %s -> runners=%s full=%s\n' "$*" "$sdk_runners" "$check_all" >&2
    exit 1
  fi
}

expect_business() {
  local expected="$1" selected=false
  shift
  if select_business_sidecar "$@"; then selected=true; fi
  if [[ "$selected" != "$expected" ]]; then
    printf 'unexpected business selection: %s -> %s\n' "$*" "$selected" >&2
    exit 1
  fi
}

expect_scope '[]' false pull_request
expect_scope '[]' false pull_request docs/plugin-development.md crates/plugin/tiangong-plugin-runtime/src/lib.rs
expect_scope '[]' false pull_request plugins/sdk/src/index.ts
[[ "$sdk_changed" == true ]]
expect_scope '[]' false pull_request plugins/tiangong-plugin-terminal/sidecar/src/main.rs
expect_business true true false false
expect_business false false true true

for path in src/stdio.rs src/protocol.rs src/new_module.rs Cargo.toml; do
  expect_scope "$three" false pull_request "$sdk/$path" Cargo.lock
  expect_business false false true true
done
expect_scope "$three" false pull_request tests/plugin-sidecar-e2e/src/bin/test-stdio-sidecar.rs
expect_scope "$three" false pull_request tests/plugin-sidecar-e2e/tests/stdio_e2e.rs
expect_scope '["macos-latest"]' false pull_request "$sdk/src/docking/mod.rs"
for file in host_model host_call host_manager; do
  expect_scope '["ubuntu-22.04"]' false pull_request "$sdk/src/$file.rs"
done
expect_scope '["ubuntu-22.04","macos-latest"]' false pull_request "$sdk/src/docking/hints.rs" "$sdk/src/host_model.rs"

# 同一 PR 还改了业务插件、更新库或 LLM 时，各自的检查不能被探针替代。
expect_scope "$three" false pull_request "$sdk/src/lib.rs" plugins/tiangong-plugin-fs/plugin.json crates/tiangong-llm/src/lib.rs
expect_business true true false false
expect_business true false false true
expect_business false false true false
expect_scope '[]' false pull_request crates/plugin/tiangong-plugin-update/src/lib.rs
expect_business true false true false
expect_business false false false true

expect_scope "$three" true pull_request Cargo.lock
expect_scope "$three" true pull_request .cargo/config.toml "$sdk/src/host_model.rs"
expect_scope "$three" true workflow_dispatch
printf 'Plugin CI scope tests passed\n'
