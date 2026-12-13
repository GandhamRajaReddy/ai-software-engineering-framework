# SwiftLink Enterprise

High-Performance, Privacy-First URL Infrastructure and Base62 Redirection Service.

## Overview
SwiftLink Enterprise is an ultra-low-latency URL shortening and click telemetry platform designed with multi-tenant isolation, cryptographic Base62 generation, and privacy-preserving GDPR-compliant analytics.

## Features
- **Sub-5ms Hot Redirects:** In-memory LRU caching layer for hot URL paths.
- **Base62 Cryptographic Routing:** Non-sequential 7-character Base62 slugs with collision resistance.
- **SSRF Hardening:** Strict scheme validation blocking loopbacks, metadata services, and non-HTTP protocols.
- **GDPR Analytics:** Client IPs are salted and hashed with HMAC-SHA256, preserving privacy while delivering unique visitor metrics.
- **Production Container:** Hardened multi-stage Alpine Docker container running as unprivileged user `node`.

## Getting Started

### Local Development
```bash
# Run test suite
npm test

# Start service
npm start
```

### Docker Deployment
```bash
docker compose up -d
```

The dashboard signs in with a tenant ID, a user ID, and that tenant's API key.
The token is held in page memory for the current session.

For production configuration, set a private `JWT_SECRET` of at least 32 bytes
and an `ASEF_TENANT_REGISTRY_JSON` object. Each tenant entry has an `apiKey`
of at least 32 bytes and an explicit `users` list. Supply `POSTGRES_PASSWORD`
and a matching `DATABASE_URL` pointing at the Compose service `db` on port
5432. URL-encode the password when constructing the database URL.

Run `docker compose -f 06_deployment_config/docker-compose.yml up -d --build`
from this example directory. The Compose configuration binds the dashboard
to loopback. For external access, terminate TLS at your deployment's ingress.

The local file-backed profile retains link and click records independently of
the destination cache. It is intended for single-process development.
PostgreSQL analytics returns the 100 most frequent referrers and 20 most recent
clicks, with the unique-visitor count calculated across the available history.
