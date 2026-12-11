#!/usr/bin/env bash
# One-command setup for free-ai-gateway on any Linux VPS with systemd + Node >= 20.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${INSTALL_DIR:-$HOME/ai-gateway}"
DATA_DIR="${DATA_DIR:-$HOME/ai-gateway-data}"
PORT="${PORT:-3400}"
HOST="${HOST:-127.0.0.1}"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 20) is required but not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found v$("$NODE_BIN" -v))." >&2
  exit 1
fi

echo "==> Installing gateway to $INSTALL_DIR"
if [ "$REPO_DIR" != "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR/src" "$INSTALL_DIR/systemd" "$INSTALL_DIR/scripts"
  cp "$REPO_DIR/package.json" "$REPO_DIR/gateway.env.example" "$REPO_DIR/README.md" "$INSTALL_DIR/"
  cp "$REPO_DIR/src/"*.js "$INSTALL_DIR/src/"
  cp "$REPO_DIR/scripts/setup.sh" "$INSTALL_DIR/scripts/"
fi

mkdir -p "$DATA_DIR" "$HOME/.config/systemd/user"
chmod 700 "$DATA_DIR"

# Prefer ./gateway.env in the cloned repo if the user just filled it out
if [ -f "$REPO_DIR/gateway.env" ]; then
  cp "$REPO_DIR/gateway.env" "$DATA_DIR/gateway.env"
  echo "==> Loaded keys from $REPO_DIR/gateway.env -> $DATA_DIR/gateway.env"
elif [ ! -f "$DATA_DIR/gateway.env" ]; then
  cp "$INSTALL_DIR/gateway.env.example" "$DATA_DIR/gateway.env"
  echo "==> Created template $DATA_DIR/gateway.env (edit to add keys anytime)"
fi
chmod 600 "$DATA_DIR/gateway.env"
# Strip Windows CRLF line endings (otherwise systemd keeps a trailing \r in every key)
sed -i 's/\r$//' "$DATA_DIR/gateway.env"

cat > "$HOME/.config/systemd/user/ai-gateway.service" <<EOF
[Unit]
Description=free-ai-gateway - local free-tier LLM failover router
After=network-online.target

[Service]
ExecStart=$NODE_BIN $INSTALL_DIR/src/server.js
Environment=PORT=$PORT
Environment=HOST=$HOST
Environment=DATA_DIR=$DATA_DIR
Environment=NODE_ENV=production
EnvironmentFile=-$DATA_DIR/gateway.env
Restart=always
RestartSec=3
UMask=0077

[Install]
WantedBy=default.target
EOF

# Keep user service running after SSH logout if loginctl is available
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$USER" 2>/dev/null || true
fi

systemctl --user daemon-reload
systemctl --user enable --now ai-gateway.service
systemctl --user restart ai-gateway.service
sleep 1

echo "==> Service status: $(systemctl --user is-active ai-gateway.service)"
echo "==> Health check:"
if ! curl -fsS "http://$HOST:$PORT/health"; then
  echo "Error: gateway health check failed (service may not be running — check with: systemctl --user status ai-gateway.service)" >&2
  exit 1
fi
echo ""
echo ""
echo "Done! Check full provider status anytime with:"
echo "  curl -s http://$HOST:$PORT/status | jq '.providers[] | {id, enabled, hasKey}'"
