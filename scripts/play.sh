#!/bin/bash
# ArchClaude — Start all services for a campaign session
#
# Usage: pnpm play [campaign-path]
# Default: the campaign last chosen in the DM console (or with pnpm play <dir>),
# else ./examples/starter-campaign

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LAST_CAMPAIGN="$(cat "$PROJECT_ROOT/.archclaude/active-campaign" 2>/dev/null || true)"
[ -n "$LAST_CAMPAIGN" ] && [ ! -f "$LAST_CAMPAIGN/campaign.json" ] && LAST_CAMPAIGN=""
CAMPAIGN="${1:-${LAST_CAMPAIGN:-$PROJECT_ROOT/examples/starter-campaign}}"
CAMPAIGN="$(cd "$CAMPAIGN" 2>/dev/null && pwd || echo "$CAMPAIGN")"

echo "╔══════════════════════════════════════╗"
echo "║       ArchClaude — Game Night        ║"
echo "╚══════════════════════════════════════╝"
echo ""
echo "Campaign: $CAMPAIGN"
echo ""

# Point every service (including the MCP servers Claude Code starts) at this campaign
mkdir -p "$PROJECT_ROOT/.archclaude"
PREV_CAMPAIGN="$(cat "$PROJECT_ROOT/.archclaude/active-campaign" 2>/dev/null || true)"
echo "$CAMPAIGN" > "$PROJECT_ROOT/.archclaude/active-campaign"
if [ -n "$PREV_CAMPAIGN" ] && [ "$PREV_CAMPAIGN" != "$CAMPAIGN" ]; then
  echo "⚠  Active campaign changed. If Claude Code is already open, run /mcp and"
  echo "   reconnect the archclaude servers so they pick up the new campaign."
  echo ""
fi

# Check prerequisites
if [ ! -f "$CAMPAIGN/campaign.db" ]; then
  echo "No database found. Initializing campaign..."
  node "$PROJECT_ROOT/packages/cli/dist/index.js" init "$CAMPAIGN"
  echo ""
fi

# Check build
if [ ! -f "$PROJECT_ROOT/packages/combat-resolver/dist/index.js" ] || [ ! -f "$PROJECT_ROOT/packages/hub/dist/cli.js" ] || [ ! -f "$PROJECT_ROOT/packages/dm-server/dist/index.js" ] || [ ! -d "$PROJECT_ROOT/packages/ui-theme/fonts" ]; then
  echo "Packages not built. Building..."
  cd "$PROJECT_ROOT" && pnpm build
  echo ""
fi

# Cleanup on exit
PIDS=()
cleanup() {
  echo ""
  echo "Shutting down..."
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null
  echo "All services stopped."
}
trap cleanup EXIT INT TERM

# Start services
echo "Starting services..."
echo ""

# 0. Event hub (port 3100) — every screen listens here; survives Claude Code restarts
node "$PROJECT_ROOT/packages/hub/dist/cli.js" --port 3100 &
PIDS+=($!)
echo "  ✓ Event hub             → ws://localhost:3100"
sleep 0.3

# Table PIN for the Player UI (kept across runs; delete the file to rotate)
if [ ! -s "$PROJECT_ROOT/.archclaude/table-pin" ]; then
  printf "%04d\n" $((RANDOM % 10000)) > "$PROJECT_ROOT/.archclaude/table-pin"
  chmod 600 "$PROJECT_ROOT/.archclaude/table-pin"
fi

# Self-signed certificate so phones can use voice input over HTTPS (Player UI on :3443)
TLS_DIR="$PROJECT_ROOT/.archclaude/tls"
if [ ! -f "$TLS_DIR/cert.pem" ] && command -v openssl >/dev/null 2>&1; then
  mkdir -p "$TLS_DIR"
  SAN="DNS:localhost,IP:127.0.0.1"
  for ip in $(ipconfig getifaddr en0 2>/dev/null; hostname -I 2>/dev/null); do SAN="$SAN,IP:$ip"; done
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=ArchClaude table" \
    -addext "subjectAltName=$SAN" -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem" >/dev/null 2>&1 \
    && chmod 600 "$TLS_DIR/key.pem" \
    || echo "  (could not create a TLS certificate; voice input on phones will be unavailable)"
fi

# 1. Combat Resolver API (port 3500)
node "$PROJECT_ROOT/packages/combat-resolver/dist/index.js" --campaign "$CAMPAIGN" --port 3500 --follow-table &
PIDS+=($!)
echo "  ✓ Combat Resolver API   → http://localhost:3500"

# 2. Player UI (port 3400)
node "$PROJECT_ROOT/packages/player-ui/server.js" --port 3400 &
PIDS+=($!)
echo "  ✓ Player UI             → http://localhost:3400"

# 3. TV Display (port 3200)
node "$PROJECT_ROOT/packages/tv-display/server.js" --port 3200 &
PIDS+=($!)
echo "  ✓ TV Display            → http://localhost:3200"

# 4. DM console (port 3300, this machine only) — Claude runs as the DM here
DM_ENABLED=1
if [ "${ARCHCLAUDE_NO_DM:-}" = "1" ]; then
  DM_ENABLED=0
  rm -f "$PROJECT_ROOT/.archclaude/table.json"  # no console to open the table: phones play freely
elif ! command -v claude >/dev/null 2>&1; then
  DM_ENABLED=0
  rm -f "$PROJECT_ROOT/.archclaude/table.json"
  echo "  ✗ DM console            (the 'claude' command isn't installed; install Claude Code and log in)"
else
  node "$PROJECT_ROOT/packages/dm-server/dist/index.js" --campaign "$CAMPAIGN" --port 3300 &
  PIDS+=($!)
  echo "  ✓ DM console            → http://localhost:3300"
fi

# Brief pause to let services start
sleep 1

PIN="$(cat "$PROJECT_ROOT/.archclaude/table-pin" 2>/dev/null || echo "?")"
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || true)"

echo ""
echo "══════════════════════ Ready to Play! ══════════════════════"
echo ""
echo "  Player UI:   http://localhost:3400"
[ -n "$LAN_IP" ] && echo "  On phones:   http://$LAN_IP:3400"
[ -n "$LAN_IP" ] && [ -f "$TLS_DIR/cert.pem" ] && echo "  With voice:  https://$LAN_IP:3443   (accept the certificate warning once)"
echo "  TV Display:  http://localhost:3200"
if command -v edge-tts >/dev/null 2>&1 || [ -x "$HOME/.local/bin/edge-tts" ]; then
echo "               Click the speaker in the TV's corner to hear the DM (voice: DM console)."
else
echo "               Narrator voice off: install it with 'uv tool install edge-tts'."
fi
echo "  Table PIN:   $PIN   (players enter it once in the Player UI)"
echo ""
if [ "$DM_ENABLED" = "1" ]; then
echo "  DM console:  http://localhost:3300   ← pick the campaign, open the table, then 'Empezar sesión'"
echo "               Claude answers players on its own when they act (Auto)."
echo "               It uses your Claude Code login; don't run a second DM in the terminal."
else
echo "  Open Claude Code in this repo and say: 'Start a D&D session'"
echo "  (the MCP servers start with it)."
fi
echo ""
echo "  Press Ctrl+C to stop all services."
echo "════════════════════════════════════════════════════════════"
echo ""

# Wait for all background processes
wait
