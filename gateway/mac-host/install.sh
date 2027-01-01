#!/bin/sh
# Installs or removes the two background services that let this Mac host Lumex at the owner's own domain.
#   install.sh install <account that runs Lumex>
#   install.sh uninstall
# Lumex runs it as root from a checked, private copy (app/src/main/mac-domain-setup.ts). Safe to run again:
# keys, the viewer password, remembered devices and certificates are kept.
# Without root it only works inside LUMEX_TEST_PREFIX and prints the system changes instead of making them.
set -eu
umask 022
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

fail() { echo "lumex-error:$1" >&2; exit 1; }

PREFIX=""
TEST=""
if [ "$(id -u)" != 0 ]; then
  PREFIX=${LUMEX_TEST_PREFIX:-}
  [ -n "$PREFIX" ] || fail not_root
  TEST=1
fi
LIBRARY="$PREFIX/Library"
ROOT="$LIBRARY/Application Support/Lumex/web-share"
LOGS="$LIBRARY/Logs/Lumex/web-share"
DAEMONS="$LIBRARY/LaunchDaemons"
GATEWAY=com.lumex.web-share.gateway
CADDY=com.lumex.web-share.caddy
GATEWAY_USER=_lumexgateway
CADDY_USER=_lumexcaddy
FIREWALL=/usr/libexec/ApplicationFirewall/socketfilterfw

sys() { if [ -n "$TEST" ]; then echo "would run: $*"; else "$@"; fi; }

# ---- Accounts ----
id_taken() {
  [ -n "$(dscl . -search /Users UniqueID "$1")$(dscl . -search /Groups PrimaryGroupID "$1")" ]
}

account() {
  if [ -n "$TEST" ]; then echo "would run: create account $1"; return 0; fi
  if id -u "$1" >/dev/null 2>&1; then return 0; fi
  number=450 # macOS keeps 450-499 for service accounts.
  while id_taken "$number"; do
    number=$((number + 1))
    [ "$number" -le 499 ] || fail accounts
  done
  {
    dscl . -create "/Groups/$1" &&
    dscl . -create "/Groups/$1" PrimaryGroupID "$number" &&
    dscl . -create "/Groups/$1" Password '*' &&
    dscl . -create "/Users/$1" &&
    dscl . -create "/Users/$1" UniqueID "$number" &&
    dscl . -create "/Users/$1" PrimaryGroupID "$number" &&
    dscl . -create "/Users/$1" RealName "Lumex Web Share" &&
    dscl . -create "/Users/$1" NFSHomeDirectory /var/empty &&
    dscl . -create "/Users/$1" UserShell /usr/bin/false &&
    dscl . -create "/Users/$1" Password '*' &&
    dscl . -create "/Users/$1" IsHidden 1
  } || fail accounts
  dscacheutil -flushcache || true
  id -u "$1" >/dev/null 2>&1 || fail accounts
}

# ---- Services ----
stop_service() {
  if [ -n "$TEST" ]; then echo "would run: launchctl bootout system/$1"; return 0; fi
  launchctl bootout "system/$1" 2>/dev/null || true
  tries=0
  # Starting it again fails until launchd has let go of it.
  while launchctl print "system/$1" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 100 ] || return 0
    sleep 0.2
  done
}

start_service() {
  sys launchctl enable "system/$1" || return 1
  sys launchctl bootstrap system "$DAEMONS/$1.plist"
}

wait_until_up() {
  [ -z "$TEST" ] || return 0
  tries=0
  # The gateway answers 403 without its key, which is enough to know it runs.
  until curl -s -o /dev/null --max-time 2 http://127.0.0.1:47103/health && nc -z 127.0.0.1 443 >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 40 ] || fail start_failed
    sleep 0.5
  done
}

# ---- Files ----
folder() { # path mode owner
  mkdir -p "$1"
  sys chown "$3" "$1"
  chmod "$2" "$1"
}

put() { # new-file destination mode owner: replaces the destination in one step
  sys chown "$4" "$1"
  chmod "$3" "$1"
  mv -f "$1" "$2"
}

private_file() { # destination group: only root and the group can read it
  (umask 077; cat > "$1.new")
  put "$1.new" "$1" 640 "root:$2"
}

new_key() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

let_owner_read() { # The desktop app needs to read it; the account that runs Caddy must not.
  [ "$(uname)" = Darwin ] || return 0
  chmod -N "$1"
  chmod +a "user:$OWNER allow read,readattr,readextattr,readsecurity" "$1"
}

remove_all() {
  stop_service "$CADDY"
  stop_service "$GATEWAY"
  sys "$FIREWALL" --remove "$ROOT/bin/caddy" >/dev/null 2>&1 || true
  rm -f "${DAEMONS:?}/${CADDY:?}.plist" "${DAEMONS:?}/${GATEWAY:?}.plist"
  rm -rf "${ROOT:?}" "${LOGS:?}"
  rmdir "$LIBRARY/Application Support/Lumex" "$LIBRARY/Logs/Lumex" 2>/dev/null || true
  for name in "$CADDY_USER" "$GATEWAY_USER"; do
    # Accounts that can't sign in do no harm, so a refusal here doesn't stop the removal.
    sys dscl . -delete "/Users/${name:?}" 2>/dev/null || true
    sys dscl . -delete "/Groups/${name:?}" 2>/dev/null || true
  done
}

after_install() { # A half-finished first setup must not look like a domain that is set up.
  status=$1
  trap - EXIT
  [ "$status" != 0 ] || exit 0
  if [ -n "$FIRST" ]; then
    remove_all >/dev/null 2>&1 || true
  else
    start_service "$GATEWAY" >/dev/null 2>&1 || true
    start_service "$CADDY" >/dev/null 2>&1 || true
  fi
  exit "$status"
}

install_all() {
  SRC=$(cd "$(dirname "$0")" && pwd)
  OWNER=${1:-}
  case $OWNER in '' | -* | *[!A-Za-z0-9._-]*) fail bad_input ;; esac
  if [ -z "$TEST" ]; then id -u "$OWNER" >/dev/null 2>&1 || fail bad_input; fi
  HOST=$(cat "$SRC/host")
  case $HOST in '' | [.-]* | *[!a-z0-9.-]*) fail bad_input ;; esac
  TOKEN=$(cat "$SRC/cloudflare-token")
  case $TOKEN in '' | *[!A-Za-z0-9_-]*) fail bad_input ;; esac
  for name in caddy node; do
    [ -f "$SRC/bin/$name" ] || [ -f "$ROOT/bin/$name" ] || fail bad_payload
  done

  FIRST=1
  if [ -f "$DAEMONS/$GATEWAY.plist" ]; then FIRST=""; fi
  if [ -n "$FIRST" ] && [ -z "$TEST" ]; then
    for port in 443 47101 47103; do
      if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then fail "port_$port"; fi
    done
  fi
  trap 'after_install $?' EXIT

  account "$GATEWAY_USER"
  account "$CADDY_USER"
  stop_service "$CADDY"
  stop_service "$GATEWAY"

  mkdir -p "$LIBRARY/Application Support/Lumex" "$LIBRARY/Logs/Lumex" "$DAEMONS"
  for dir in "$ROOT" "$ROOT/bin" "$ROOT/caddy" "$ROOT/caddy/config" "$ROOT/gateway" "$ROOT/gateway/config" "$LOGS"; do
    folder "$dir" 755 root:wheel
  done
  folder "$ROOT/shared-auth" 711 root:wheel
  folder "$ROOT/caddy/data" 700 "$CADDY_USER:$CADDY_USER"
  folder "$LOGS/caddy" 700 "$CADDY_USER:$CADDY_USER"
  folder "$ROOT/gateway/state" 700 "$GATEWAY_USER:$GATEWAY_USER"
  folder "$LOGS/gateway" 700 "$GATEWAY_USER:$GATEWAY_USER"
  # launchd opens these before the service starts. They are beside the services' own folders, not in them: root
  # changes them here, and a service could otherwise put a link to a system file in their place.
  for name in caddy gateway; do
    : > "$LOGS/$name-stderr.log"
    chmod 600 "$LOGS/$name-stderr.log"
  done
  sys chown "$CADDY_USER:$CADDY_USER" "$LOGS/caddy-stderr.log"
  sys chown "$GATEWAY_USER:$GATEWAY_USER" "$LOGS/gateway-stderr.log"

  for name in caddy node; do
    [ -f "$SRC/bin/$name" ] || continue
    cp "$SRC/bin/$name" "$ROOT/bin/$name.new"
    [ "$(uname)" != Darwin ] || xattr -c "$ROOT/bin/$name.new"
    put "$ROOT/bin/$name.new" "$ROOT/bin/$name" 755 root:wheel
  done

  # No secrets here, and readable so Lumex can see whether they are up to date.
  for name in src login; do
    rm -rf "${ROOT:?}/gateway/config/${name:?}"
    cp -R "$SRC/gateway/$name" "$ROOT/gateway/config/$name"
  done
  chmod -R u=rwX,go=rX "$ROOT/gateway/config/src" "$ROOT/gateway/config/login"
  sys chown -R root:wheel "$ROOT/gateway/config/src" "$ROOT/gateway/config/login"
  for name in Caddyfile lumex-boundary.caddy; do
    cp "$SRC/$name" "$ROOT/caddy/config/$name.new"
    put "$ROOT/caddy/config/$name.new" "$ROOT/caddy/config/$name" 644 root:wheel
  done
  for name in service.sb setup.json; do
    cp "$SRC/$name" "$ROOT/$name.new"
    put "$ROOT/$name.new" "$ROOT/$name" 644 root:wheel
  done

  for name in backend-service-key management-key; do
    key="$ROOT/shared-auth/$name.txt"
    if [ -s "$key" ]; then
      sys chown "root:$GATEWAY_USER" "$key"
      chmod 640 "$key"
    else
      new_key | private_file "$key" "$GATEWAY_USER"
    fi
    let_owner_read "$key"
  done
  printf '%s\n' "$TOKEN" | private_file "$ROOT/shared-auth/cloudflare-token.txt" wheel
  let_owner_read "$ROOT/shared-auth/cloudflare-token.txt"

  EDGE_KEY=$(new_key)
  private_file "$ROOT/gateway/config/gateway.env" "$GATEWAY_USER" <<ENV
LUMEX_GATEWAY_HOSTS=$HOST
LUMEX_GATEWAY_EDGE_KEY=$EDGE_KEY
LUMEX_GATEWAY_SERVICE_KEY_FILE=$ROOT/shared-auth/backend-service-key.txt
LUMEX_GATEWAY_MANAGEMENT_KEY_FILE=$ROOT/shared-auth/management-key.txt
LUMEX_GATEWAY_STATE_DIR=$ROOT/gateway/state
LUMEX_GATEWAY_LOGIN_DIR=$ROOT/gateway/config/login
LUMEX_GATEWAY_LOG_FILE=$LOGS/gateway/gateway.log
ENV
  private_file "$ROOT/caddy/config/caddy.env" "$CADDY_USER" <<ENV
LUMEX_WEB_SHARE_HOST=$HOST
LUMEX_EDGE_KEY=$EDGE_KEY
LUMEX_CF_API_TOKEN=$TOKEN
LUMEX_LOG_DIR=$LOGS/caddy
XDG_DATA_HOME=$ROOT/caddy/data
XDG_CONFIG_HOME=$ROOT/caddy/data
ENV

  for label in "$GATEWAY" "$CADDY"; do
    sed "s#@LIBRARY@#$LIBRARY#g" "$SRC/$label.plist" > "$DAEMONS/$label.plist.new"
    put "$DAEMONS/$label.plist.new" "$DAEMONS/$label.plist" 644 root:wheel
  done

  # The macOS firewall would otherwise ask, or silently refuse when nobody is at the screen.
  sys "$FIREWALL" --add "$ROOT/bin/caddy" >/dev/null 2>&1 || true
  sys "$FIREWALL" --unblockapp "$ROOT/bin/caddy" >/dev/null 2>&1 || true

  start_service "$GATEWAY" || fail start_failed
  start_service "$CADDY" || fail start_failed
  wait_until_up
}

case ${1:-} in
  install) install_all "${2:-}" ;;
  uninstall) remove_all ;;
  *) fail bad_input ;;
esac
