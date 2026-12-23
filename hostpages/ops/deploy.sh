#!/usr/bin/env bash
set -euo pipefail

ops_dir=$(cd -- "$(dirname -- "$0")" && pwd)
app_dir=$(dirname "$ops_dir")
action=${1:-deploy}
# 部署目标与域名不写进仓库：放在 ops/deploy.env（已忽略，可参考 deploy.env.example）或环境变量中。
# shellcheck source=/dev/null
[[ ! -f "$ops_dir/deploy.env" ]] || source "$ops_dir/deploy.env"
target=${2:-${HOSTPAGES_DEPLOY_TARGET:-}}
domain=${HOSTPAGES_DOMAIN:-}
if [[ ! "$target" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$ ]]; then
    echo "Missing or invalid SSH target: pass it as the second argument or set HOSTPAGES_DEPLOY_TARGET" >&2
    exit 2
fi
if [[ ! "$domain" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]]; then
    echo "Missing or invalid HOSTPAGES_DOMAIN (the public host name, e.g. hostpages.example.com)" >&2
    exit 2
fi

case "$action" in
    deploy|rollback) ;;
    *) echo "Usage: HOSTPAGES_DOMAIN=host $0 deploy|rollback [ssh-target]" >&2; exit 2 ;;
esac

if [[ "$action" == deploy ]]; then
    # 本地完成类型检查、测试和构建，失败即中止。
    (cd "$app_dir" && npm run check)
fi

ssh_options=(-o BatchMode=yes -o ConnectTimeout=10)
stage=$(ssh "${ssh_options[@]}" "$target" 'mktemp -d /tmp/hostpages-deploy.XXXXXXXX')
[[ "$stage" =~ ^/tmp/hostpages-deploy\.[a-zA-Z0-9]+$ ]]
cleanup() {
    ssh "${ssh_options[@]}" "$target" "rm -rf -- $stage" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [[ "$action" == deploy ]]; then
    bundle=$(mktemp -d)
    trap 'rm -rf "$bundle"; cleanup' EXIT
    cp "$app_dir/dist/server.mjs" "$app_dir/dist/scan.mjs" "$app_dir/dist/unrar.wasm" "$bundle/"
    cp -R "$app_dir/dist/static" "$bundle/static"
    mkdir "$bundle/ops"
    cp "$ops_dir/hostpages.service" "$ops_dir/location.conf" "$ops_dir/server-release.sh" "$bundle/ops/"
    (cd "$bundle" && COPYFILE_DISABLE=1 tar -czf - server.mjs scan.mjs unrar.wasm static ops) |
        ssh "${ssh_options[@]}" "$target" "tar -xzf - -C $stage"
    script=ops/server-release.sh
else
    ssh "${ssh_options[@]}" "$target" "cat > $stage/server-release.sh" < "$ops_dir/server-release.sh"
    script=server-release.sh
fi

ssh "${ssh_options[@]}" "$target" "bash $stage/$script $action $stage $domain"
