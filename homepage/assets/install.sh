#!/bin/sh
set -eu

MANIFEST_URL="${RSRS_MANIFEST_URL:-https://rsrs.rs/releases/latest.json}"
ALLOW_INSECURE="${RSRS_ALLOW_INSECURE_LOCAL:-0}"

die() {
  printf 'respire-install: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

validate_url() {
  case "$1" in
    https://*) return 0 ;;
    http://127.0.0.1[:/]*|http://localhost[:/]*)
      [ "$ALLOW_INSECURE" = "1" ] && return 0
      die "insecure http url rejected: $1"
      ;;
    *) die "unsupported url scheme: $1" ;;
  esac
}

curl_proto_flags() {
  if [ "$ALLOW_INSECURE" = "1" ]; then
    printf '%s' ""
  else
    printf '%s' "--proto =https --proto-redir =https"
  fi
}

detect_platform() {
  os_raw=$(uname -s)
  arch_raw=$(uname -m)
  case "$os_raw" in
    Darwin) OS_NAME="darwin" ;;
    Linux) OS_NAME="linux" ;;
    *) die "unsupported operating system: $os_raw" ;;
  esac
  case "$arch_raw" in
    x86_64|amd64) ARCH_NAME="amd64" ;;
    arm64|aarch64) ARCH_NAME="arm64" ;;
    *) die "unsupported architecture: $arch_raw" ;;
  esac
  TARGET_KEY="${OS_NAME}-${ARCH_NAME}"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    die "missing sha256sum or shasum"
  fi
}

parse_manifest() {
  manifest_file="$1"
  target_key="$2"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$manifest_file" "$target_key" <<'PY'
import json, re, sys
doc = json.load(open(sys.argv[1], "r", encoding="utf-8"))
if doc.get("schemaVersion") != 1:
    sys.exit("unsupported schemaVersion")
t = doc.get("targets", {}).get(sys.argv[2])
if not t:
    sys.exit("missing target " + sys.argv[2])
sha = str(t["sha256"]).strip().lower()
size = int(t["size"])
if not re.fullmatch(r"[0-9a-f]{64}", sha) or size <= 0:
    sys.exit("invalid target metadata")
print(t["url"])
print(sha)
print(size)
for m in doc.get("mirrors", []):
    p = m.get("prefix", "")
    if p:
        print(p.rstrip("/") + "/")
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (doc.schemaVersion !== 1) process.exit(1);
      const t = doc.targets && doc.targets[process.argv[2]];
      if (!t) process.exit(1);
      const sha = String(t.sha256).trim().toLowerCase();
      const size = Number(t.size);
      if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(size) || size <= 0) process.exit(1);
      console.log(t.url);
      console.log(sha);
      console.log(size);
      for (const m of doc.mirrors || []) {
        if (m.prefix) console.log(String(m.prefix).replace(/\/+$/, "") + "/");
      }
    ' "$manifest_file" "$target_key"
  else
    die "python3 or node is required to parse manifest"
  fi
}

probe_candidate() {
  idx="$1"
  url="$2"
  probe_end="$3"
  expected_probe="$4"
  out_dir="$5"
  proto_flags=$(curl_proto_flags)

  body_file="$out_dir/body.$idx"
  # shellcheck disable=SC2086
  meta=$(curl -sS -L $proto_flags --max-time 5 -r "0-${probe_end}" -o "$body_file" -w "%{http_code} %{time_total} %{content_type}" "$url" 2>/dev/null || printf '000 999 ')
  code=$(printf '%s' "$meta" | awk '{print $1}')
  elapsed=$(printf '%s' "$meta" | awk '{print $2}')
  ctype=$(printf '%s' "$meta" | awk '{print tolower($3)}')

  case "$code" in
    200|206) ;;
    *) return 1 ;;
  esac
  case "$ctype" in
    *text/html*|*application/xhtml*) return 1 ;;
  esac
  actual_bytes=$(wc -c < "$body_file" | tr -d '[:space:]')
  [ "$actual_bytes" -eq "$expected_probe" ] || return 1
  head_txt=$(head -c 64 "$body_file" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
  case "$head_txt" in
    '<!doctype'*|'<html'*|'<head'*|'<body'*) return 1 ;;
  esac
  printf '%s %s\n' "$elapsed" "$url" > "$out_dir/ok.$idx"
}

main() {
  need_cmd curl
  detect_platform
  validate_url "$MANIFEST_URL"
  proto_flags=$(curl_proto_flags)

  work=$(mktemp -d "${TMPDIR:-/tmp}/respire-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT INT TERM

  manifest_path="$work/latest.json"
  # shellcheck disable=SC2086
  curl -fsSL $proto_flags --max-time 15 "$MANIFEST_URL" -o "$manifest_path" || die "failed to fetch manifest from $MANIFEST_URL"

  parsed_file="$work/parsed.txt"
  parse_manifest "$manifest_path" "$TARGET_KEY" > "$parsed_file" || die "invalid manifest for $TARGET_KEY"

  target_url=$(sed -n '1p' "$parsed_file")
  expected_sha=$(sed -n '2p' "$parsed_file")
  expected_size=$(sed -n '3p' "$parsed_file")
  validate_url "$target_url"

  candidates_file="$work/candidates.txt"
  tail -n +4 "$parsed_file" | while IFS= read -r prefix; do
    [ -n "$prefix" ] || continue
    validate_url "$prefix"
    printf '%s%s\n' "$prefix" "$target_url"
  done > "$candidates_file"
  printf '%s\n' "$target_url" >> "$candidates_file"

  probe_len=65536
  if [ "$expected_size" -lt "$probe_len" ]; then
    probe_len="$expected_size"
  fi
  probe_end=$((probe_len - 1))

  probe_dir="$work/probes"
  mkdir -p "$probe_dir"
  idx=0
  pids=""
  while IFS= read -r curl_url; do
    idx=$((idx + 1))
    probe_candidate "$idx" "$curl_url" "$probe_end" "$probe_len" "$probe_dir" &
    pids="$pids $!"
  done < "$candidates_file"
  for pid in $pids; do
    wait "$pid" || true
  done

  ranked_file="$work/ranked.txt"
  if ls "$probe_dir"/ok.* >/dev/null 2>&1; then
    cat "$probe_dir"/ok.* | sort -n | awk '{print $2}' > "$ranked_file"
  else
    die "no healthy download candidates"
  fi

  payload="$work/payload"
  downloaded=0
  while IFS= read -r url; do
    rm -f "$payload"
    # shellcheck disable=SC2086
    if curl -fsSL $proto_flags --max-time 300 "$url" -o "$payload"; then
      actual_size=$(wc -c < "$payload" | tr -d '[:space:]')
      actual_sha=$(sha256_file "$payload")
      if [ "$actual_size" -eq "$expected_size" ] && [ "$actual_sha" = "$expected_sha" ]; then
        downloaded=1
        break
      fi
    fi
  done < "$ranked_file"

  [ "$downloaded" -eq 1 ] || die "all download candidates failed checksum or size verification"

  if [ "$OS_NAME" = "darwin" ]; then
    need_cmd unzip
    install_dir="${RSRS_INSTALL_DIR:-/Applications}"
    mkdir -p "$install_dir"
    stage=$(mktemp -d "$install_dir/.respire-stage.XXXXXX")
    unzip -q "$payload" -d "$stage"
    [ -d "$stage/Respire.app" ] || die "Respire.app missing from archive"
    dst="$install_dir/Respire.app"
    backup="$install_dir/.Respire.app.old.$$"
    had_old=0
    if [ -d "$dst" ]; then
      mv "$dst" "$backup"
      had_old=1
    fi
    if ! mv "$stage/Respire.app" "$dst"; then
      if [ "$had_old" -eq 1 ]; then
        mv "$backup" "$dst" || true
      fi
      rm -rf "$stage"
      die "failed to install Respire.app"
    fi
    if [ "$had_old" -eq 1 ]; then
      rm -rf "$backup"
    fi
    rm -rf "$stage"
    printf 'Installed Respire to %s\n' "$dst"
  else
    need_cmd tar
    install_dir="${RSRS_INSTALL_DIR:-$HOME/.local/bin}"
    mkdir -p "$install_dir"
    stage=$(mktemp -d "$install_dir/.respire-stage.XXXXXX")
    tar -xzf "$payload" -C "$stage"
    bin_src=$(find "$stage" -type f \( -name respire -o -name Respire \) | head -n 1)
    [ -n "$bin_src" ] || die "respire binary missing from archive"
    chmod 0755 "$bin_src"
    mv "$bin_src" "$install_dir/respire"
    rm -rf "$stage"
    printf 'Installed Respire to %s/respire\n' "$install_dir"
  fi
}

main "$@"
