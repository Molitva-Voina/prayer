#!/bin/sh
set -eu

stage_secret() {
  variable="$1"
  source_path="$(printenv "$variable" || true)"
  [ -n "$source_path" ] || return 0
  [ -r "$source_path" ] || {
    echo "$variable cannot be read by the container entrypoint" >&2
    exit 1
  }

  target_path="/dev/shm/molitva-prayer-secrets/$variable"
  cp "$source_path" "$target_path"
  chown node:node "$target_path"
  chmod 0400 "$target_path"
  export "$variable=$target_path"
}

if [ "$(id -u)" = '0' ]; then
  mkdir -p /dev/shm/molitva-prayer-secrets
  chown node:node /dev/shm/molitva-prayer-secrets
  chmod 0700 /dev/shm/molitva-prayer-secrets

  stage_secret RABBITMQ_PASSWORD_FILE
  stage_secret RABBITMQ_TLS_CA_FILE
  stage_secret RABBITMQ_TLS_CERT_FILE
  stage_secret RABBITMQ_TLS_KEY_FILE

  exec su-exec node "$@"
fi

exec "$@"
