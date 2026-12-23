#!/usr/bin/env bash
set -Eeuo pipefail

action=$1
stage=$2
domain=$3
[[ "$domain" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]]
root=/opt/hostpages
state=/var/lib/hostpages
service=hostpages.service
unit=/etc/systemd/system/$service
vhost=/etc/nginx/sites-available/$domain
snippet=/etc/nginx/snippets/hostpages-location.conf
origin=https://$domain
local_url=http://127.0.0.1:18746
[[ $(id -u) -eq 0 && "$stage" =~ ^/tmp/hostpages-deploy\.[a-zA-Z0-9]+$ ]]
exec 9>/run/lock/hostpages-release.lock
flock -n 9

switch_release() {
    ln -s -- "$1" "$root/.current-new"
    mv -Tf -- "$root/.current-new" "$root/current"
}

origin_get() {
    local route=$1 expected=${2:-200} code
    code=$(curl -sS --max-time 8 --resolve $domain:443:127.0.0.1 \
        --output /dev/null --write-out '%{http_code}' "$origin$route")
    if [[ "$code" != "$expected" ]]; then
        printf 'Unexpected HTTP status at %s: %s (expected %s)\n' "$route" "$code" "$expected" >&2
        return 1
    fi
}

probe_mes() {
    local route
    for route in / /m/ /api/v1/health; do
        origin_get "$route" >/dev/null
    done
}

probe_hostpages() {
    local attempt
    for attempt in {1..20}; do
        if [[ $(curl -sS --max-time 3 --output /dev/null --write-out '%{http_code}' \
            "$local_url/link/_health" 2>/dev/null) == 200 ]]; then
            return
        fi
        sleep 1
    done
    journalctl -u "$service" --lines=20 --no-pager >&2
    return 1
}

edit_gateway() {
    node - "$vhost" "$snippet" "$1" "$domain" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [file, snippet, action, domain] = process.argv.slice(2);
const host = domain.replace(/\./g, "\\.");
const fail = (message) => { console.error(message); process.exit(1); };
const marker = `    include ${snippet};\n`;
const old = fs.readFileSync(file, "utf8");
if (old.split(marker).length - 1 > 1) fail("Ambiguous HostPages include in MES nginx config");
let next;
if (action === "add" && !old.includes(marker)) {
  const anchors = [...old.matchAll(new RegExp(
    String.raw`^server\s*\{\n[ \t]+listen[ \t]+443\b[^\n]*\n(?:[^\n{}]*\n)*?[ \t]+server_name[ \t]+${host};[ \t]*\n`, "gm"))];
  if (anchors.length !== 1) fail("Could not uniquely identify the MES TLS server block");
  if (/^\s*location\s+(?:=\s+|\^~\s+)?\/link(?:[/\s{])/m.test(old)) fail("An existing /link location requires review");
  const end = anchors[0].index + anchors[0][0].length;
  next = old.slice(0, end) + marker + old.slice(end);
} else if (action === "remove") {
  next = old.split(marker).join("");
} else {
  process.exit(0);
}
if (next !== old) {
  const stat = fs.statSync(file);
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  const fd = fs.openSync(temp, "wx", stat.mode & 0o7777);
  try {
    fs.writeFileSync(fd, next);
    fs.fchmodSync(fd, stat.mode & 0o7777);
    fs.fchownSync(fd, stat.uid, stat.gid);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}
JS
}

unlink_file() {
    rm -f -- "$1"
}

restore_file() {
    local current=$1 backup=$2
    if [[ -f "$backup" ]]; then
        cp -a -- "$backup" "$current"
    else
        unlink_file "$current"
    fi
}

snapshot() {
    mkdir -p "$1"
    cp -a -- "$vhost" "$1/nginx-vhost"
    [[ ! -f "$snippet" ]] || cp -a -- "$snippet" "$1/snippet"
    [[ ! -f "$unit" ]] || cp -a -- "$unit" "$1/unit"
}

restore_release() {
    local prior=$1 backup=$2
    set +e
    if [[ -z "$prior" ]]; then
        systemctl disable --now "$service" >/dev/null 2>&1
    fi
    restore_file "$unit" "$backup/unit"
    restore_file "$snippet" "$backup/snippet"
    if grep -Fq "    include $snippet;" "$backup/nginx-vhost"; then
        edit_gateway add
    else
        edit_gateway remove
    fi
    systemctl daemon-reload
    if [[ -n "$prior" ]]; then
        switch_release "$prior"
        systemctl restart "$service"
    else
        unlink_file "$root/current"
    fi
    nginx -t && systemctl reload nginx
    set -e
}

probe_gateway() {
    local attempt
    # nginx -s reload returns after signaling the master. New workers may
    # take a moment to replace the old location table.
    for attempt in {1..15}; do
        if origin_get /link/_health 2>/dev/null; then
            origin_get /link/
            origin_get /link 308
            origin_get /link/private-check/ 404
            origin_get /link/private-check/index.html 404
            origin_get /link/_api/share/AAAAAAAAAAAA 404
            return
        fi
        sleep 1
    done
    origin_get /link/_health
}

probe_mes
case "$action" in
    deploy)
        [[ -f "$stage/server.mjs" && -f "$stage/unrar.wasm" && -f "$stage/static/index.html" && -f "$stage/static/share.html" ]]
        node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || {
            echo "HostPages requires Node.js 24 or newer at /usr/bin/node" >&2
            exit 1
        }
        nginx -t
        release_id="$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$stage" | cut -d. -f2)"
        release="$root/releases/$release_id"
        previous=$(readlink "$root/current" 2>/dev/null || true)
        account=$(getent passwd hostpages || true)
        if [[ -z "$account" ]]; then
            useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin hostpages
        elif [[ $(cut -d: -f6 <<< "$account") != "$state" || $(cut -d: -f7 <<< "$account") != /usr/sbin/nologin ]]; then
            echo "Existing hostpages account does not match the service account" >&2
            exit 1
        fi
        if [[ -z "$previous" ]] && ss -Hltn "sport = :18746" | grep -q .; then
            echo "HostPages service port is already occupied" >&2
            exit 1
        fi
        install -d -m 0755 "$release" "$root/releases"
        install -d -o hostpages -g hostpages -m 0750 "$state"
        install -d -m 0700 /etc/hostpages "$root/backups"
        # TypeScript 版：单文件服务端包（含全部依赖）与前端静态资源，服务器上无需 npm install。
        cp -- "$stage/server.mjs" "$stage/unrar.wasm" "$release/"
        [[ ! -f "$stage/scan.mjs" ]] || cp -- "$stage/scan.mjs" "$release/"
        cp -a -- "$stage/static" "$release/"
        chown -R root:root "$release"
        find "$release" -type d -exec chmod 0755 {} +
        find "$release" -type f -exec chmod 0644 {} +
        node --check "$release/server.mjs"
        backup="$root/backups/$release_id"
        snapshot "$backup"
        printf '%s\n' "$previous" > "$backup/previous"
        trap 'code=$?; trap - ERR; restore_release "$previous" "$backup"; exit "$code"' ERR
        sed "s/@HOSTPAGES_DOMAIN@/$domain/g" "$stage/ops/hostpages.service" > "$stage/ops/hostpages.service.rendered"
        install -m 0644 "$stage/ops/hostpages.service.rendered" "$unit"
        switch_release "$release"
        systemctl daemon-reload
        systemctl restart "$service"
        probe_hostpages
        install -m 0644 "$stage/ops/location.conf" "$snippet"
        edit_gateway add
        nginx -t
        systemctl reload nginx
        probe_gateway
        probe_mes
        systemctl enable "$service"
        trap - ERR
        printf 'HostPages release %s is healthy at %s/link/\n' "$release_id" "$origin"
        ;;
    rollback)
        active=$(readlink "$root/current")
        [[ "$active" == "$root/releases/"* ]]
        backup="$root/backups/$(basename "$active")"
        [[ -f "$backup/previous" ]]
        previous=$(<"$backup/previous")
        if [[ -n "$previous" && ! -f "$previous/server.mjs" ]]; then
            echo "Refusing rollback to a removed Python release; redeploy a TypeScript release instead" >&2
            exit 1
        fi
        snapshot "$stage/rollback-current"
        trap 'code=$?; trap - ERR; restore_release "$active" "$stage/rollback-current"; exit "$code"' ERR
        if [[ -n "$previous" ]]; then
            restore_file "$unit" "$backup/unit"
            restore_file "$snippet" "$backup/snippet"
            switch_release "$previous"
            systemctl daemon-reload
            systemctl restart "$service"
            probe_hostpages
        else
            edit_gateway remove
            nginx -t
            systemctl reload nginx
            systemctl disable --now "$service"
            restore_file "$unit" "$backup/unit"
            restore_file "$snippet" "$backup/snippet"
            systemctl daemon-reload
            unlink_file "$root/current"
        fi
        nginx -t
        systemctl reload nginx
        probe_mes
        [[ -z "$previous" ]] || probe_gateway
        trap - ERR
        printf 'HostPages rollback complete. Previous release: %s\n' "$previous"
        ;;
    *) exit 2 ;;
esac
