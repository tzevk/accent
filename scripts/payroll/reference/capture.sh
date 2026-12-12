#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} != isolated ]]; then
  exec env -i PATH=/usr/bin:/bin LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1 \
    unshare --user --map-current-user --net bash "$(realpath "$0")" isolated "$@"
fi
shift
[[ $# == 1 ]] || { echo "Usage: bash capture.sh /absolute/path/to/hr-bench" >&2; exit 2; }
[[ $(readlink /proc/self/ns/net) != "$(readlink /proc/1/ns/net)" ]] || exit 2

bench=$(realpath "$1")
reference=$(dirname "$(realpath "$0")")
declare -A pins=(
  [frappe]=8b19f8c8e334b48e14ecee7231a1a98774c2ebd5
  [erpnext]=d770a3a62e21113b61c0c9fb932ad5ee236b74ef
  [hrms]=1b2d7e034e0de8e30a9e513541d7741710587ad5
  [india_payroll]=a9918501260e01e35138ae2d9af873b136ddc62e
)
apps=(frappe erpnext hrms india_payroll)
umask 077
runtime=$(mktemp -d /tmp/accent501.XXXXXXXX)
db_pid=
redis_pid=
cleanup() {
  if [[ -n $db_pid ]]; then kill "$db_pid" 2>/dev/null || true; wait "$db_pid" || true; fi
  if [[ -n $redis_pid ]]; then kill "$redis_pid" 2>/dev/null || true; wait "$redis_pid" || true; fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export HOME="$runtime" TMPDIR="$runtime"
for app in "${apps[@]}"; do
  repo="$bench/apps/$app"
  mkdir -p "$runtime/apps/$app"
  git -C "$repo" archive "${pins[$app]}" | tar -xf - -C "$runtime/apps/$app"
  export PYTHONPATH="${PYTHONPATH:+$PYTHONPATH:}$runtime/apps/$app"
done
export PYTHONPATH="$reference:$PYTHONPATH"
mkdir -p "$runtime/sites/assets" "$runtime/logs"
# A bare new-site has no built assets. Regional setup validates the HRMS
# profile Vue Component against this registry; payroll logic never loads it.
printf '%s\n' '{"hrms.page.employee-profile.island.js":"/assets/hrms/dist/employee-profile.island.js"}' \
  > "$runtime/sites/assets/assets.json"
cd "$runtime/sites"
printf '%s\n' "${apps[@]}" > apps.txt
cat > common_site_config.json <<EOF
{"redis_cache":"unix://$runtime/redis.sock?db=0","redis_queue":"unix://$runtime/redis.sock?db=1","pause_scheduler":1}
EOF

mariadb-install-db --no-defaults --datadir="$runtime/db" \
  --auth-root-authentication-method=normal --skip-test-db >&2
/usr/sbin/mariadbd --no-defaults --datadir="$runtime/db" --skip-networking \
  --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci \
  --socket="$runtime/db.sock" --pid-file="$runtime/db.pid" >&2 &
db_pid=$!
redis-server --port 0 --unixsocket "$runtime/redis.sock" --unixsocketperm 700 \
  --save '' --appendonly no --dir "$runtime" >&2 &
redis_pid=$!
for attempt in {1..300}; do
  if mariadb-admin --no-defaults --socket="$runtime/db.sock" --user=root ping >/dev/null 2>&1 &&
    [[ $(redis-cli -s "$runtime/redis.sock" ping 2>/dev/null) == PONG ]]; then
    break
  fi
  kill -0 "$db_pid" "$redis_pid"
  sleep 0.1
done
mariadb-admin --no-defaults --socket="$runtime/db.sock" --user=root ping >/dev/null
[[ $(redis-cli -s "$runtime/redis.sock" ping) == PONG ]]
mariadb --no-defaults --protocol=socket --socket="$runtime/db.sock" --user=root \
  --execute="ALTER USER 'root'@'localhost' IDENTIFIED BY 'disposable-only'"

python="$bench/env/bin/python"
site=accent-501-reference.localhost
"$python" -m frappe.utils.bench_helper frappe new-site "$site" \
  --db-socket "$runtime/db.sock" --db-root-username root --db-root-password disposable-only \
  --db-name accent501 --admin-password disposable-only \
  --install-app erpnext --install-app hrms --install-app india_payroll </dev/null >&2
"$python" -m frappe.utils.bench_helper frappe --site "$site" execute "__import__('capture').capture" \
  --kwargs "{\"fixture_path\":\"$reference/cases.json\"}"
