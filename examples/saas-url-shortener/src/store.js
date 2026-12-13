/**
 * High-Performance Dual-Mode Link Store (PostgreSQL & In-Memory LRU)
 * Supports real PostgreSQL ACID persistence when DATABASE_URL is configured,
 * combined with in-memory LRU caching for sub-5ms redirects, collision avoidance,
 * and GDPR-compliant hashed IP click analytics.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateSlug, isValidSlug, sanitizeUrl } = require('./slug');

let pg = null;
try {
  pg = require('pg');
} catch (e) {
  // pg driver is loaded when available
}

class LinkStore {
  constructor(options = {}) {
    this.dataFile = options.dataFile || null;
    this.databaseUrl = options.databaseUrl || process.env.DATABASE_URL || null;
    this.links = new Map(); // slug -> linkRecord
    this.clicks = []; // array of click events
    this.ipSalt = options.ipSalt || crypto.randomBytes(16).toString('hex');
    this.cache = new Map(); // LRU memory cache
    this.maxCacheSize = options.maxCacheSize || 5000;
    this.pgPool = null;
    this.isInitialized = false;
  }

  /**
   * Explicit asynchronous initialization for database or filesystem storage
   */
  async init() {
    if (this.isInitialized) return this;

    const isProduction = process.env.NODE_ENV === 'production';

    if (this.databaseUrl) {
      if (!pg) {
        try {
          pg = require('pg');
        } catch (e) {
          if (isProduction) {
            throw new Error('FATAL: pg driver is required for PostgreSQL persistence in production.');
          }
        }
      }
      if (pg) {
        await this.initPostgres();
      } else if (isProduction) {
        throw new Error('FATAL: PostgreSQL client library (pg) is not installed in production environment.');
      }
    } else if (isProduction) {
      throw new Error('FATAL: DATABASE_URL must be explicitly configured in production environment.');
    } else if (this.dataFile && fs.existsSync(this.dataFile)) {
      this.loadFromFile();
    }

    this.isInitialized = true;
    return this;
  }

  /**
   * Initializes PostgreSQL connection pool, validates connection, and ensures schema exists
   */
  async initPostgres() {
    this.pgPool = new pg.Pool({ connectionString: this.databaseUrl });

    // Validate connectivity
    const client = await this.pgPool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS links (
          slug VARCHAR(32) PRIMARY KEY,
          destination_url TEXT NOT NULL,
          tenant_id VARCHAR(64) NOT NULL,
          created_by VARCHAR(64) NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          clicks_count INT NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS clicks (
          id SERIAL PRIMARY KEY,
          slug VARCHAR(32) NOT NULL REFERENCES links(slug) ON DELETE CASCADE,
          tenant_id VARCHAR(64) NOT NULL,
          visitor_id VARCHAR(64) NOT NULL,
          user_agent VARCHAR(256),
          referer VARCHAR(256),
          timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS ix_links_tenant_id ON links(tenant_id);
        CREATE INDEX IF NOT EXISTS ix_clicks_slug ON clicks(slug);
        CREATE INDEX IF NOT EXISTS ix_clicks_tenant_id ON clicks(tenant_id);
      `);

      // Warm up memory cache from PostgreSQL
      const res = await client.query('SELECT slug, destination_url, tenant_id, created_by, created_at, clicks_count FROM links ORDER BY created_at DESC LIMIT $1', [this.maxCacheSize]);
      for (const row of res.rows) {
        const record = {
          slug: row.slug,
          destinationUrl: row.destination_url,
          tenantId: row.tenant_id,
          createdBy: row.created_by,
          createdAt: row.created_at ? (row.created_at.toISOString ? row.created_at.toISOString() : String(row.created_at)) : new Date().toISOString(),
          clicksCount: parseInt(row.clicks_count || '0', 10)
        };
        if (this.pgPool && this.links.size >= this.maxCacheSize) {
          const oldestLink = this.links.keys().next().value;
          this.links.delete(oldestLink);
        }
        this.links.set(record.slug, record);
        this.updateCache(record.slug, record.destinationUrl);
      }
    } finally {
      client.release();
    }
  }

  /**
   * Health/Readiness probe verifying live database connection
   */
  async ping() {
    if (this.pgPool) {
      const client = await this.pgPool.connect();
      try {
        await client.query('SELECT 1');
        return true;
      } finally {
        client.release();
      }
    }
    return true;
  }

  /**
   * Hashes client IP for GDPR privacy compliance
   */
  hashIp(ip) {
    if (!ip) return 'anonymous';
    return crypto.createHmac('sha256', this.ipSalt).update(ip).digest('hex').slice(0, 16);
  }

  /**
   * Creates a shortened link with collision prevention and awaited persistence
   */
  async createLink({ url, customSlug = null, tenantId = 'default-tenant', createdBy = 'user-1' }) {
    const destinationUrl = sanitizeUrl(url);

    let slug = customSlug ? customSlug.trim() : null;
    if (slug) {
      if (!isValidSlug(slug)) {
        throw new Error(`Invalid custom slug '${slug}'. Must be 3-32 alphanumeric characters.`);
      }

      // Check database or cache for collision
      if (this.pgPool) {
        const existingRes = await this.pgPool.query('SELECT slug, tenant_id FROM links WHERE slug = $1', [slug]);
        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
          if (existing.tenant_id !== tenantId) {
            throw new Error(`Slug '${slug}' is already registered to another account.`);
          }
          throw new Error(`Slug '${slug}' already exists. Choose a different custom slug.`);
        }
      } else if (this.links.has(slug)) {
        const existing = this.links.get(slug);
        if (existing.tenantId !== tenantId) {
          throw new Error(`Slug '${slug}' is already registered to another account.`);
        }
        throw new Error(`Slug '${slug}' already exists. Choose a different custom slug.`);
      }
    } else {
      // Generate unique slug
      let attempts = 0;
      do {
        slug = generateSlug(7);
        attempts++;
        if (attempts > 50) throw new Error('Failed to generate unique slug after 50 attempts.');
        
        let exists = this.links.has(slug);
        if (!exists && this.pgPool) {
          const res = await this.pgPool.query('SELECT slug FROM links WHERE slug = $1', [slug]);
          exists = res.rows.length > 0;
        }
        if (!exists) break;
      } while (true);
    }

    const record = {
      slug,
      destinationUrl,
      tenantId,
      createdBy,
      createdAt: new Date().toISOString(),
      clicksCount: 0
    };

    // Await PostgreSQL write when running with pgPool
    if (this.pgPool) {
      await this.pgPool.query(
        'INSERT INTO links (slug, destination_url, tenant_id, created_by, created_at, clicks_count) VALUES ($1, $2, $3, $4, $5, 0)',
        [record.slug, record.destinationUrl, record.tenantId, record.createdBy, record.createdAt]
      );
    }

    if (this.pgPool && this.links.size >= this.maxCacheSize) {
      const oldestLink = this.links.keys().next().value;
      this.links.delete(oldestLink);
    }
    this.links.set(slug, record);
    this.updateCache(slug, record.destinationUrl);
    this.persist();

    return record;
  }

  /**
   * Resolves a slug to destination URL with sub-5ms LRU memory cache
   */
  async getDestination(slug) {
    if (this.cache.has(slug)) {
      const val = this.cache.get(slug);
      this.updateCache(slug, val);
      return val;
    }

    if (this.links.has(slug)) {
      const link = this.links.get(slug);
      this.updateCache(slug, link.destinationUrl);
      return link.destinationUrl;
    }

    if (this.pgPool) {
      const res = await this.pgPool.query('SELECT destination_url, tenant_id FROM links WHERE slug = $1', [slug]);
      if (res.rows.length > 0) {
        const dest = res.rows[0].destination_url;
        this.updateCache(slug, dest);
        return dest;
      }
    }

    return null;
  }

  updateCache(slug, destinationUrl) {
    if (this.cache.has(slug)) {
      this.cache.delete(slug);
    } else if (this.cache.size >= this.maxCacheSize) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    this.cache.set(slug, destinationUrl);
  }

  /**
   * Records a click event and awaits persistence
   */
  async recordClick(slug, { ip = '127.0.0.1', userAgent = '', referer = '' } = {}) {
    let tenantId = null;
    const cachedLink = this.links.get(slug);

    if (cachedLink) {
      cachedLink.clicksCount++;
      tenantId = cachedLink.tenantId;
    }

    const clickRecord = {
      slug,
      tenantId: tenantId || null,
      timestamp: new Date().toISOString(),
      visitorId: this.hashIp(ip),
      userAgent: (userAgent || 'unknown').slice(0, 150),
      referer: (referer || 'direct').slice(0, 200)
    };

    if (this.pgPool) {
      const client = await this.pgPool.connect();
      try {
        await client.query('BEGIN');
        const updRes = await client.query(
          'UPDATE links SET clicks_count = clicks_count + 1 WHERE slug = $1 RETURNING tenant_id',
          [slug]
        );
        const resolvedTenant = (updRes && Array.isArray(updRes.rows) && updRes.rows[0]?.tenant_id)
          || tenantId
          || 'default-tenant';
        clickRecord.tenantId = resolvedTenant;
        await client.query(
          'INSERT INTO clicks (slug, tenant_id, visitor_id, user_agent, referer, timestamp) VALUES ($1, $2, $3, $4, $5, $6)',
          [clickRecord.slug, clickRecord.tenantId, clickRecord.visitorId, clickRecord.userAgent, clickRecord.referer, clickRecord.timestamp]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      clickRecord.tenantId = tenantId || 'default-tenant';
    }

    if (!this.pgPool) this.clicks.push(clickRecord);

    this.persist();
    return true;
  }

  /**
   * Retrieves analytics telemetry for a slug with PostgreSQL database queries
   */
  async getAnalytics(slug, tenantId = null) {
    if (this.pgPool) {
      const linkRes = await this.pgPool.query('SELECT slug, destination_url, tenant_id, created_at, clicks_count FROM links WHERE slug = $1', [slug]);
      if (linkRes.rows.length === 0) return null;
      const linkRow = linkRes.rows[0];

      if (tenantId && linkRow.tenant_id !== tenantId) {
        return null;
      }

      const [count, sources, recent] = await Promise.all([
        this.pgPool.query('SELECT COUNT(DISTINCT visitor_id)::integer AS unique_visitors FROM clicks WHERE slug = $1', [slug]),
        this.pgPool.query(
          `SELECT COALESCE(NULLIF(referer, ''), 'direct') AS referrer, COUNT(*)::integer AS clicks
           FROM clicks WHERE slug = $1 GROUP BY 1 ORDER BY clicks DESC, referrer LIMIT 100`, [slug]
        ),
        this.pgPool.query(
          'SELECT visitor_id, referer, user_agent, timestamp FROM clicks WHERE slug = $1 ORDER BY timestamp DESC LIMIT 20',
          [slug]
        )
      ]);
      const uniqueVisitors = count.rows[0].unique_visitors;
      const referrers = Object.fromEntries(sources.rows.map(row => [row.referrer, row.clicks]));
      const recentClicks = recent.rows.map(r => ({
        slug,
        tenantId: linkRow.tenant_id,
        timestamp: r.timestamp.toISOString ? r.timestamp.toISOString() : String(r.timestamp),
        visitorId: r.visitor_id,
        userAgent: r.user_agent,
        referer: r.referer
      }));

      return {
        slug,
        destinationUrl: linkRow.destination_url,
        createdAt: linkRow.created_at.toISOString ? linkRow.created_at.toISOString() : String(linkRow.created_at),
        totalClicks: parseInt(linkRow.clicks_count || '0', 10),
        uniqueVisitors,
        referrers,
        recentClicks
      };
    }

    // Fallback in-memory
    const link = this.links.get(slug);
    if (!link) return null;

    if (tenantId && link.tenantId !== tenantId) {
      return null;
    }

    const slugClicks = this.clicks.filter(c => c.slug === slug);
    const uniqueVisitors = new Set(slugClicks.map(c => c.visitorId)).size;

    const referrers = {};
    for (const c of slugClicks) {
      const ref = c.referer || 'direct';
      referrers[ref] = (referrers[ref] || 0) + 1;
    }

    const recentClicks = slugClicks.slice(-20).reverse();

    return {
      slug,
      destinationUrl: link.destinationUrl,
      createdAt: link.createdAt,
      totalClicks: link.clicksCount,
      uniqueVisitors,
      referrers,
      recentClicks
    };
  }

  /**
   * Lists all links owned by a tenant from PostgreSQL or cache
   */
  async listLinks(tenantId = 'default-tenant') {
    if (this.pgPool) {
      const res = await this.pgPool.query(
        'SELECT slug, destination_url, tenant_id, created_by, created_at, clicks_count FROM links WHERE tenant_id = $1 ORDER BY created_at DESC',
        [tenantId]
      );
      return res.rows.map(row => ({
        slug: row.slug,
        destinationUrl: row.destination_url,
        tenantId: row.tenant_id,
        createdBy: row.created_by,
        createdAt: row.created_at.toISOString ? row.created_at.toISOString() : String(row.created_at),
        clicksCount: parseInt(row.clicks_count || '0', 10)
      }));
    }

    const result = [];
    for (const link of this.links.values()) {
      if (!tenantId || link.tenantId === tenantId) {
        result.push({ ...link });
      }
    }
    return result.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  /**
   * Persists database to disk
   */
  persist() {
    if (!this.dataFile) return;
    const dir = path.dirname(this.dataFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.swiftlink-${crypto.randomUUID()}.tmp`);
    try {
      const payload = { links: Array.from(this.links.values()), clicks: this.clicks };
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600, flush: true });
      fs.renameSync(tmp, this.dataFile);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /**
   * Loads database from disk
   */
  loadFromFile() {
    const data = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
    if (!data || !Array.isArray(data.links) || !Array.isArray(data.clicks)) {
      throw new Error('SwiftLink store file does not contain a valid link and click history.');
    }
    for (const link of data.links) {
      this.links.set(link.slug, link);
      this.updateCache(link.slug, link.destinationUrl);
    }
    this.clicks = data.clicks;
  }

  async close() {
    if (this.pgPool) {
      await this.pgPool.end();
    }
  }
}

module.exports = { LinkStore };
