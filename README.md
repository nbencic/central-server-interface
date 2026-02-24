# central-server-interface

Browser UI for sensor network status and route estimates.

## Ports and access model
- Public browser access: `https://<domain>/` on `443` (Caddy)
- Public WebSocket: `wss://<domain>/ws` on `443` (proxied)
- Internal backend service: `interface:32000` (not publicly exposed)

## Features (initial)
- World map with sensor dots (`online/warn/down` color states)
- Ripple effect for active sensors
- Estimated route lines based on geo distance and latency heuristic
- Intra-region median/jitter chart
- Top link latency chart
- Live updates over WebSocket (`/ws`) every 5s

## Data source
Backend reads from `tx_seen_events` table (same Postgres used by central-server-digest):
- per-sensor `MAX(seen_at)`
- per-sensor tx count over last 1 minute

If Postgres is unreachable, UI still runs with synthetic status/route model.

## Run
```bash
docker compose up --build
```

Open:
- `https://localhost/`

For real domain:
```bash
DOMAIN=your-domain.example docker compose up --build -d
```
