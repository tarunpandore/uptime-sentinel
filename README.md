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

---

## EC2 Production Blueprint & Local EC2-Mimic Lab

### 1. Real AWS EC2 Target Setup
1. **Instance & Network:** Launch an Ubuntu 24.04 LTS EC2 instance (`t3.micro`), attach an **Elastic IP**, and attach a least-privilege **IAM Role** (CloudWatch Logs / SSM only, no access keys on disk).
2. **Security Group:** Allow inbound **80/tcp** (`0.0.0.0/0`), **443/tcp** (`0.0.0.0/0`), and **22/tcp** (`<YOUR_IP>/32` only). Keep port `3000` closed externally so all traffic flows through Nginx.
3. **Host Hardening & Production Build:**
   ```bash
   sudo useradd -r -m -s /bin/bash deploy
   sudo mkdir -p /opt/uptime-sentinel && sudo chown -R deploy:deploy /opt/uptime-sentinel
   # Install Node.js 22, Nginx, PostgreSQL; build production bundle as deploy:
   cd /opt/uptime-sentinel && npm ci && npm run build && npm prune --omit=dev
   ```
4. **systemd & Nginx + Let's Encrypt HTTPS:**
   ```bash
   sudo cp infra/systemd/uptime-sentinel-api.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now uptime-sentinel-api

   sudo cp infra/nginx/uptime-sentinel.conf /etc/nginx/sites-available/uptime-sentinel
   sudo ln -sf /etc/nginx/sites-available/uptime-sentinel /etc/nginx/sites-enabled/
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo nginx -t && sudo systemctl reload nginx

   # On EC2 with a real DNS A record pointing to the Elastic IP:
   sudo snap install --classic certbot
   sudo ln -sf /snap/bin/certbot /usr/bin/certbot
   sudo certbot --nginx -d sentinel.example.com
   ```

### 2. Local EC2-Mimic Lab (Verified on WSL2 Ubuntu 24.04 + systemd)
To reproduce the full EC2 runtime without cloud cost, the same production build, `deploy` user, `systemd` unit, PostgreSQL 16 database, and Nginx TLS + WebSocket reverse proxy were deployed on **WSL2 Ubuntu 24.04.5 LTS** (`systemd` PID 1) using a local self-signed X.509 certificate (`/etc/ssl/certs/sentinel.crt`):

```bash
# HTTP -> HTTPS redirect
curl -sI http://127.0.0.1/health
# HTTP/1.1 301 Moved Permanently

# HTTPS health & Postgres readiness via Nginx
curl -sk https://127.0.0.1/health
# {"status":"ok","uptimeSec":2}
curl -sk https://127.0.0.1/ready
# {"status":"ready","postgres":"up","redis":"disabled"}

# WebSocket TLS handshake through Nginx /ws
# WS_MSG: {"type":"connected","ts":"2026-12-06T12:51:42.434Z"}
```

### 3. Deliberate `502 Bad Gateway` Failure & Diagnosis Trace
To verify incident triage end-to-end, `uptime-sentinel-api` was intentionally stopped while Nginx stayed up:

1. **Trigger:** `sudo systemctl stop uptime-sentinel-api`
2. **Symptom:** `curl -isk https://127.0.0.1/health` returned `HTTP/1.1 502 Bad Gateway` (`nginx/1.24.0 (Ubuntu)`).
3. **Nginx error log (`/var/log/nginx/error.log`):**
   ```text
   2026/12/06 12:51:43 [error] 217#217: *8 connect() failed (111: Connection refused) while connecting to upstream, client: 127.0.0.1, server: sentinel.example.com, request: "GET /health HTTP/1.1", upstream: "http://127.0.0.1:3000/health", host: "127.0.0.1"
   ```
4. **App service log (`journalctl -u uptime-sentinel-api`):**
   ```text
   Dec 06 12:51:42 TarunPC systemd[1]: Stopping uptime-sentinel-api.service - Uptime Sentinel API & WebSocket Server...
   Dec 06 12:51:42 TarunPC node[342]: {"ts":"2026-12-06T12:51:42.446Z","level":"info","msg":"shutting down API server","signal":"SIGTERM"}
   Dec 06 12:51:42 TarunPC systemd[1]: Stopped uptime-sentinel-api.service - Uptime Sentinel API & WebSocket Server.
   ```
5. **Recovery:** `sudo systemctl start uptime-sentinel-api` → `https://127.0.0.1/health` immediately returned `200 OK`.
