# Uptime Sentinel

**Distributed HTTP availability & TLS certificate expiry monitor** built with Node.js (TypeScript), PostgreSQL, Redis Pub/Sub, WebSockets, and Prometheus metrics.

Designed to run as a real production-style service across Linux (`systemd` + Nginx), Docker Compose, AWS (VPC + ALB + ASG + RDS), and Kubernetes — with built-in health probes, structured JSON logging, and graceful shutdown.

---

## Architecture

```mermaid
flowchart LR
    Client["Browser / Dashboard"] -->|"HTTP + WS (/ws)"| Nginx["Nginx / ALB (TLS)"]
    Nginx --> API["API Server (Express + ws)"]
    API -->|"REST + History"| PG[("PostgreSQL")]
    API -->|"Subscribe: sentinel:events"| Redis[("Redis Pub/Sub")]
    Worker["Prober Worker"] -->|"Poll due targets"| PG
    Worker -->|"HTTP/TLS Probe"| Targets["Monitored Endpoints"]
    Worker -->|"Publish check event"| Redis
    Worker -->|"Alert (<21d TLS / Down)"| Webhook["Webhook / Alert Receiver"]
    Prom["Prometheus"] -->|"Scrape /metrics"| API
```

### Why This Split Matters
- **Stateless API tier:** WebSocket clients connect to any API replica; Redis Pub/Sub fans out live probe updates across all replicas without sticky sessions.
- **Decoupled prober worker:** Probe scheduling and TLS inspection run independently of HTTP request handling, so slow targets never block API traffic.
- **Persistent history + live metrics:** PostgreSQL stores monitor configs and check history (`checks`), while `/metrics` exposes real-time counters, latency histograms, and certificate expiry gauges to Prometheus and Grafana.

---

## Workplace Value & Real-World Applications

| Operational Problem | How Uptime Sentinel Solves It | Value to a Team / Organization |
| :--- | :--- | :--- |
| **Silent TLS certificate expiry** | Inspects the X.509 peer certificate on every HTTPS probe and emits `sentinel_tls_cert_expiry_days` + alerts under `21` days. | Prevents customer-facing HTTPS outages caused by missed renewals or broken Certbot cron jobs. |
| **Late outage detection ("users reported it first")** | Polls internal and external `/health` endpoints on configurable intervals (`10s`–`3600s`) and fires webhook alerts on `>= 400` status or timeouts. | Cuts Mean Time to Detect (MTTD) from minutes/hours of user tickets to seconds. |
| **Noisy or blind load balancers** | Separates `/health` (process liveness) from `/ready` (actual PostgreSQL + Redis connectivity check). | Stops ALBs and Kubernetes from routing traffic to pods that are alive in memory but disconnected from the database. |
| **Slow root-cause triage during incidents** | Emits single-line JSON logs (`stdout`/`stderr`) and Prometheus histograms (`sentinel_probe_duration_seconds`). | Lets on-call engineers correlate latency spikes and upstream 502/503 errors directly in Grafana and `journalctl`. |
| **Unsafe deploys & restarts** | Handles `SIGINT` / `SIGTERM` by draining WebSockets, HTTP connections, Redis, and DB pools cleanly (`10s` timeout). | Enables zero-downtime rolling updates under `systemd`, Docker, and Kubernetes. |

---

## Quick Start (Docker Compose)

1. **Clone and configure environment variables:**
   ```bash
   cp .env.example .env
   ```

2. **Start PostgreSQL, Redis, API, and Worker:**
   ```bash
   docker compose up -d --build
   ```

3. **Open the live dashboard & verify health:**
   - Dashboard: `http://localhost:3000`
   - Liveness: `curl http://localhost:3000/health`
   - Readiness: `curl http://localhost:3000/ready`
   - Prometheus metrics: `curl http://localhost:3000/metrics`

4. **Add a monitor via API:**
   ```bash
   curl -X POST http://localhost:3000/api/monitors \
     -H "Content-Type: application/json" \
     -d '{"name":"GitHub","url":"https://github.com","intervalSec":30}'
   ```

---

## Local Development (Without Docker for App Processes)

Requires Node.js `22+` and running PostgreSQL + Redis instances (e.g., `docker compose up -d postgres redis`).

```bash
npm install
npm run build
npm test

# Terminal 1: API + WebSocket server
npm start

# Terminal 2: Prober worker
npm run start:worker
```

---

## API & Observability Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/health` | Process liveness probe (`200 OK` + uptime seconds) |
| `GET` | `/ready` | Dependency readiness probe (`200` if Postgres + Redis respond, `503` otherwise) |
| `GET` | `/metrics` | Prometheus metrics (`sentinel_http_requests_total`, `sentinel_probes_total`, `sentinel_probe_duration_seconds`, `sentinel_tls_cert_expiry_days`) |
| `GET` | `/api/monitors` | List configured monitors with latest status, latency, and TLS days remaining |
| `POST` | `/api/monitors` | Create or update a monitor (`{ name, url, intervalSec }`) |
| `GET` | `/api/monitors/:id/checks` | Last 50 probe records for a monitor |
| `DELETE` | `/api/monitors/:id` | Delete a monitor and cascade its check history |
| `WS` | `/ws` | Live WebSocket stream of probe results from Redis Pub/Sub |

---

## Configuration

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP + WebSocket listen port |
| `DATABASE_URL` | `postgres://sentinel:sentinel@localhost:5432/uptime_sentinel` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL for readiness checks and Pub/Sub |
| `POLL_TICK_MS` | `5000` | Worker scheduler tick interval in milliseconds |
| `TLS_WARN_DAYS` | `21` | Threshold (days) that triggers TLS expiry warnings/alerts |
| `ALERT_WEBHOOK_URL` | *(empty)* | Optional HTTP POST endpoint for downtime and TLS expiry alerts |

---

## Production Deployment Artifacts Included

- **Multi-stage Docker build:** [Dockerfile](Dockerfile) (`node:22-alpine`, non-root `USER node`, `HEALTHCHECK`, devDependencies stripped from final image).
- **Nginx reverse proxy + WebSocket config:** [infra/nginx/uptime-sentinel.conf](infra/nginx/uptime-sentinel.conf) (includes `Upgrade` and `Connection` headers for `/ws`).
- **systemd unit files:** [infra/systemd/uptime-sentinel-api.service](infra/systemd/uptime-sentinel-api.service) and [infra/systemd/uptime-sentinel-worker.service](infra/systemd/uptime-sentinel-worker.service) (`Restart=on-failure`, `User=deploy`).
