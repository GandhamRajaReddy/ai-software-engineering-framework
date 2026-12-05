/**
 * Immutable Append-Only Event Store
 * Persists tamper-evident, hash-chained lifecycle and task events to .asef/events.jsonl.
 * Enforces schema compliance and idempotency key deduplication.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SchemaValidator } = require('../../cli/schema-validator');

class EventStore {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.asefDir = path.join(this.projectDir, '.asef');
    this.eventsFile = path.join(this.asefDir, options.filename || 'events.jsonl');
    this.schemaValidator = options.schemaValidator || new SchemaValidator();
  }

  ensureDir() {
    if (!fs.existsSync(this.asefDir)) {
      fs.mkdirSync(this.asefDir, { recursive: true });
    }
  }

  /**
   * Reads all events in chronological order
   */
  readAll() {
    if (!fs.existsSync(this.eventsFile)) return [];
    const raw = fs.readFileSync(this.eventsFile, 'utf8');
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
    const events = [];
    for (const line of lines) {
      try {
        events.push(JSON.parse(line));
      } catch (e) {
        // Ignore truncated trailing line on abrupt crash recovery
      }
    }
    return events;
  }

  /**
   * Checks if an event with this idempotency key was already recorded
   */
  hasIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return false;
    const events = this.readAll();
    return events.some(e => e.idempotency_key === idempotencyKey);
  }

  /**
   * Appends a hash-chained, schema-validated event atomically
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
    this.ensureDir();
    const existing = this.readAll();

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

    const validation = this.schemaValidator.validate(record, 'pipeline_event_schema.json');
    if (!validation.valid) {
      throw new Error(`[EventStore] Invalid event payload: ${validation.errors.join('; ')}`);
    }

    fs.appendFileSync(this.eventsFile, JSON.stringify(record) + '\n', 'utf8');
    return { duplicate: false, event: record };
  }

  /**
   * Verifies hash chain integrity of the event stream
   */
  verifyIntegrity() {
    const events = this.readAll();
    let expectedPrev = null;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.prev_hash !== expectedPrev) {
        return {
          valid: false,
          brokenAtSequence: i,
          reason: `Hash chain mismatch at sequence ${i}: expected prev_hash "${expectedPrev}", got "${ev.prev_hash}"`
        };
      }

      const { event_hash: actualHash, ...body } = ev;
      const computed = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
      if (computed !== actualHash) {
        return {
          valid: false,
          brokenAtSequence: i,
          reason: `Tampered event detected at sequence ${i}: digest mismatch.`
        };
      }

      expectedPrev = actualHash;
    }

    return { valid: true, eventCount: events.length };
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
