# Plugin CI 的变更路由。由 plan 步骤 source；输入已过滤纯版本变更。
# 输出供后续清单校验与业务矩阵复用，测试不需要启动 Runner 或编译业务插件。
resolve_plugin_scope() {
  local event="$1" file scoped=false fallback=false shared=false host=false dock=false
  shift
  check_all=false
  sdk_changed=false
  update_shared_changed=false
  llm_shared_changed=false
  sdk_runners='[]'
  if [[ "$event" != pull_request ]]; then check_all=true; fi

  for file in "$@"; do
    case "$file" in
      .cargo/*) check_all=true ;;
      plugins/sdk/*) sdk_changed=true ;;
      crates/plugin/tiangong-plugin-sidecar/src/docking/*) dock=true ;;
      crates/plugin/tiangong-plugin-sidecar/src/host_call.rs|\
      crates/plugin/tiangong-plugin-sidecar/src/host_model.rs|\
      crates/plugin/tiangong-plugin-sidecar/src/host_manager.rs) host=true ;;
      crates/plugin/tiangong-plugin-sidecar/*|\
      tests/plugin-sidecar-e2e/Cargo.toml|tests/plugin-sidecar-e2e/src/bin/test-stdio-*.rs|\
      tests/plugin-sidecar-e2e/tests/stdio_e2e.rs) shared=true ;;
      crates/plugin/tiangong-plugin-update/*) update_shared_changed=true ;;
      # 包括 memory 的 core/consolidator 间接依赖，不能遗漏其链接检查（#767）。
      crates/tiangong-llm/*) llm_shared_changed=true ;;
      Cargo.toml|Cargo.lock|xtask/*) fallback=true ;;
      .github/workflows/plugin-ci.yml|scripts/ci/plugin_scope.sh|scripts/ci/test_plugin_scope.sh)
        shared=true ;;
    esac
    case "$file" in
      frontend/*|src/*|src-tauri/*|crates/*|plugins/*) scoped=true ;;
    esac
  done
  if [[ "$fallback" == true && "$scoped" != true ]]; then check_all=true; fi

  # 仅共享库变更不选中任何业务插件。多个触发源取并集，未知模块保守跑三端。
  if [[ "$check_all" == true || "$shared" == true ]]; then
    sdk_runners='["ubuntu-22.04","macos-latest","windows-latest"]'
  elif [[ "$host" == true && "$dock" == true ]]; then
    sdk_runners='["ubuntu-22.04","macos-latest"]'
  elif [[ "$host" == true ]]; then
    sdk_runners='["ubuntu-22.04"]'
  elif [[ "$dock" == true ]]; then
    sdk_runners='["macos-latest"]'
  fi
}

# 参数为本插件是否直接改动（含全量）、是否依赖 update、是否依赖 LLM。
select_business_sidecar() {
  [[ "$1" == true || ( "$update_shared_changed" == true && "$2" == true ) ||
     ( "$llm_shared_changed" == true && "$3" == true ) ]]
}
