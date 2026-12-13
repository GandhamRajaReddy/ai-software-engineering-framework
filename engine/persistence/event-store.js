/**
 * Immutable Append-Only Event Store
 * Persists tamper-evident, hash-chained lifecycle and task events to .asef/events.jsonl.
 * Enforces file locking, fsync durability, strict mid-stream corruption detection,
 * idempotency deduplication, schema compliance, and optional keyed HMAC protection.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SchemaValidator } = require('../../cli/schema-validator');
const { JsonFilePersistenceAdapter } = require('./persistence-adapter');

class EventStore {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.asefDir = path.join(this.projectDir, '.asef');
    this.eventsFilename = options.filename || 'events.jsonl';
    this.eventsFile = path.join(this.asefDir, this.eventsFilename);
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
    this.hmacKey = options.hmacKey || process.env.ASEF_EVENT_HMAC_KEY || null;
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(this.projectDir, {
      eventsFilename: this.eventsFilename
    });
  }

  ensureDir() {
    if (!fs.existsSync(this.asefDir)) {
      fs.mkdirSync(this.asefDir, { recursive: true });
    }
  }

  /**
   * Reads all events in chronological order (strict mid-stream corruption check;
   * tolerates only an incomplete torn trailing line from abrupt crash).
   */
  readAll() {
    const res = this.adapter.readEventsStrict(this.eventsFile);
    this._lastReadTruncated = res.truncatedTrailingLine;
    return res.events;
  }

  hasIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return false;
    const events = this.readAll();
    return events.some(e => e.idempotency_key === idempotencyKey);
  }

  /**
   * Appends a hash-chained, lock-protected, durable, schema-validated event
   */
  append({
    type,
    pipelineState = 'CREATED',
    stageIndex = null,
    taskId = null,
    actor = 'orchestrator',
    idempotencyKey = null,
    payload = {}
  }) {
    return this.adapter.withLock(() => {
      this.ensureDir();
      const existing = this.readVerified();

      if (idempotencyKey) {
        const duplicate = existing.find(e => e.idempotency_key === idempotencyKey);
        if (duplicate) {
          return { duplicate: true, event: duplicate };
        }
      }

      const lastEvent = existing.length > 0 ? existing[existing.length - 1] : null;
      const sequence = existing.length;
      const prevHash = lastEvent ? lastEvent.event_hash : null;
      const timestamp = new Date().toISOString();
      const eventId = `EVT-${sequence}-${crypto.randomBytes(4).toString('hex')}`;

      const bodyForHash = {
        event_id: eventId,
        sequence,
        timestamp,
        type,
        pipeline_state: pipelineState,
        stage_index: stageIndex,
        task_id: taskId,
        actor,
        idempotency_key: idempotencyKey,
        prev_hash: prevHash,
        payload: payload || {}
      };

      const canonical = JSON.stringify(bodyForHash);
      const eventHash = crypto.createHash('sha256').update(canonical).digest('hex');

      const record = {
        ...bodyForHash,
        event_hash: eventHash
      };

      if (this.hmacKey) {
        record.hmac_signature = crypto.createHmac('sha256', this.hmacKey).update(eventHash).digest('hex');
      }

      const validation = this.schemaValidator.validate(record, 'pipeline_event_schema.json');
      if (!validation.valid) {
        throw new Error(`[EventStore] Invalid event payload: ${validation.errors.join('; ')}`);
      }

      this.adapter.appendEventRecord(record, this.eventsFile);
      return { duplicate: false, event: record };
    });
  }

  /**
   * Verifies hash chain, sequence monotonicity, optional HMAC integrity, and minimum lifecycle provenance
   */
  readVerified(options = {}) {
    const readRes = this.adapter.readEventsStrict(this.eventsFile);
    const result = this._verifyRecords(readRes, options);
    if (!result.valid) throw new Error(`[EventStore] ${result.reason}`);
    return readRes.events;
  }

  verifyIntegrity(options = {}) {
    let readRes;
    try {
      readRes = this.adapter.readEventsStrict(this.eventsFile);
    } catch (corruptErr) {
      return {
        valid: false,
        reason: corruptErr.message
      };
    }

    return this._verifyRecords(readRes, options);
  }

  _verifyRecords(readRes, { requireNonEmpty = false, requiredEventTypes = [] } = {}) {
    const events = readRes.events;
    if (requireNonEmpty && events.length === 0) {
      return {
        valid: false,
        empty: true,
        eventCount: 0,
        reason: 'Event stream is empty (zero provenance records).'
      };
    }

    let expectedPrev = null;
    const seenTypes = new Set();

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || ev.sequence !== i) {
        return {
          valid: false,
          brokenAtSequence: i,
          reason: `Sequence discontinuity at index ${i}: found sequence ${ev?.sequence}`
        };
      }
      if (ev.prev_hash !== expectedPrev) {
        return {
          valid: false,
          brokenAtSequence: i,
          reason: `Hash chain mismatch at sequence ${i}: expected prev_hash "${expectedPrev}", got "${ev.prev_hash}"`
        };
      }

      const { event_hash: actualHash, hmac_signature: hmacSig, ...body } = ev;
      const computed = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
      if (computed !== actualHash) {
        return {
          valid: false,
          brokenAtSequence: i,
          reason: `Tampered event detected at sequence ${i}: digest mismatch.`
        };
      }

      if (hmacSig && !this.hmacKey) {
        return { valid: false, reason: `A journal HMAC key is required at sequence ${i}.` };
      }
      if (this.hmacKey) {
        if (typeof hmacSig !== 'string' || !hmacSig) {
          return {
            valid: false,
            brokenAtSequence: i,
            reason: `Missing required HMAC signature at sequence ${i}.`
          };
        }
        const expectedHmac = crypto.createHmac('sha256', this.hmacKey).update(actualHash).digest('hex');
        const sigBuf = Buffer.from(hmacSig, 'utf8');
        const expBuf = Buffer.from(expectedHmac, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          return {
            valid: false,
            brokenAtSequence: i,
            reason: `HMAC signature verification failed at sequence ${i}: chain rewrite detected.`
          };
        }
      }

      if (ev.type) seenTypes.add(ev.type);
      expectedPrev = actualHash;
    }

    const missingTypes = requiredEventTypes.filter(t => !seenTypes.has(t));
    if (missingTypes.length > 0) {
      return {
        valid: false,
        eventCount: events.length,
        eventTypesPresent: Array.from(seenTypes),
        reason: `Missing required lifecycle provenance events: ${missingTypes.join(', ')}`
      };
    }

    return {
      valid: true,
      empty: events.length === 0,
      eventCount: events.length,
      truncatedTrailingLine: readRes.truncatedTrailingLine,
      eventTypesPresent: Array.from(seenTypes)
    };
  }

  query(filter = {}) {
    return this.readAll().filter(ev => {
      if (filter.type && ev.type !== filter.type) return false;
      if (filter.taskId && ev.task_id !== filter.taskId) return false;
      if (filter.stageIndex !== undefined && ev.stage_index !== filter.stageIndex) return false;
      return true;
    });
  }
}

module.exports = {
  EventStore
};
