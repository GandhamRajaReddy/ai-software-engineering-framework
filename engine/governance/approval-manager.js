/**
 * Authenticated Human-in-the-Loop Approval Manager & Governance Coordinator
 * Persists scoped, time-bounded approval records under exclusive FileLock protection.
 * Enforces separation of duties (blocks AI agents / authors / verifiers from self-approval)
 * and cryptographic HMAC-SHA256 operator token verification when configured.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PermissionPolicy } = require('./permission-policy');
const { JsonFilePersistenceAdapter } = require('../persistence/persistence-adapter');

const NON_HUMAN_AGENT_IDS = new Set([
  'senior_builder',
  'design_critic',
  'devops_engineer',
  'requirements_analyst',
  'system_architect',
  'task_planner',
  'test_lead',
  'security_auditor',
  'orchestrator',
  'senior builder',
  'test lead',
  'system architect'
]);

class ApprovalManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.projectId = options.projectId || path.basename(this.projectDir);
    this.stateDir = path.join(this.projectDir, '.asef');
    this.approvalsFile = path.join(this.stateDir, 'approvals.json');
    this.approvalSecret = options.approvalSecret || process.env.ASEF_APPROVAL_SECRET || null;
    this.requireAuthToken = Boolean(options.requireAuthToken || this.approvalSecret);
    this.defaultTtlMs = options.defaultTtlMs || 3600000; // 1 hour expiry
    this.eventStore = options.eventStore || null;
    this.adapter = options.adapter || new JsonFilePersistenceAdapter(this.projectDir);
    this.policy = options.policy || new PermissionPolicy({ ...options, projectId: this.projectId });
    this.onApprovalRequired = options.onApprovalRequired || null;
  }

  /**
   * Computes a claim-bound HMAC-SHA256 operator approval token:
   * `<base64url(payload)>.<hmacSha256Hex>`
   * Binds trusted operator identity (sub, role), projectId, operation, scopeKey,
   * approval decision, expiration (exp), and single-use anti-replay token ID (jti).
   */
  static signApprovalToken(secret, approvalId, approver, approved = true, claims = {}) {
    if (!secret) throw new Error('Approval signing secret is required');
    if (!approver || !String(approver).trim()) throw new Error('Approver identity is required for token signing');
    const now = Date.now();
    const ttlMs = (claims && claims.ttlMs) || 300000; // 5 minute default token lifetime
    const payload = {
      v: 2,
      jti: (claims && claims.jti) || crypto.randomBytes(8).toString('hex'),
      sub: String(approver).trim(),
      role: (claims && claims.role) || 'operator',
      approvalId,
      projectId: claims && claims.projectId !== undefined ? claims.projectId : null,
      operation: claims && claims.operation !== undefined ? claims.operation : null,
      scopeKey: claims && claims.scopeKey !== undefined ? claims.scopeKey : null,
      approved: Boolean(approved),
      iat: now,
      exp: now + ttlMs
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(encodedPayload).digest('hex');
    return `${encodedPayload}.${sig}`;
  }

  static verifyApprovalToken(secret, token, expected = {}) {
    if (!secret) throw new Error('Approval signing secret is required');
    if (!token || typeof token !== 'string' || !token.includes('.')) {
      throw new Error('[Approval Authentication Failed] Invalid cryptographic approval token (malformed token structure).');
    }
    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new Error('[Approval Authentication Failed] Invalid cryptographic approval token structure.');
    }
    const [encodedPayload, sigHex] = parts;
    const expectedSig = crypto.createHmac('sha256', secret).update(encodedPayload).digest('hex');
    const sigBuf = Buffer.from(sigHex, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new Error('[Approval Authentication Failed] Invalid cryptographic approval token signature.');
    }

    let claims;
    try {
      claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch (e) {
      throw new Error('[Approval Authentication Failed] Unreadable token claims payload.');
    }

    if (!claims.exp || Number(claims.exp) <= Date.now()) {
      throw new Error('[Approval Authentication Failed] Operator approval token has expired.');
    }
    if (!claims.jti || !claims.sub) {
      throw new Error('[Approval Authentication Failed] Token missing required jti or subject claim.');
    }
    if (expected.approver && String(claims.sub).trim() !== String(expected.approver).trim()) {
      throw new Error(`[Approval Authentication Failed] Token subject "${claims.sub}" does not match approver "${expected.approver}".`);
    }
    if (expected.approvalId && claims.approvalId !== expected.approvalId) {
      throw new Error(`[Approval Authentication Failed] Token approvalId "${claims.approvalId}" does not match "${expected.approvalId}".`);
    }
    if (expected.approved !== undefined && Boolean(claims.approved) !== Boolean(expected.approved)) {
      throw new Error('[Approval Authentication Failed] Token decision claim does not match requested approval action.');
    }
    if (claims.projectId && expected.projectId && claims.projectId !== expected.projectId) {
      throw new Error(`[Approval Authentication Failed] Token projectId "${claims.projectId}" does not match "${expected.projectId}".`);
    }
    if (claims.operation && expected.operation && claims.operation !== expected.operation) {
      throw new Error(`[Approval Authentication Failed] Token operation "${claims.operation}" does not match "${expected.operation}".`);
    }
    if (claims.scopeKey !== null && claims.scopeKey !== undefined && expected.scopeKey !== undefined && claims.scopeKey !== expected.scopeKey) {
      throw new Error(`[Approval Authentication Failed] Token scope "${claims.scopeKey}" does not match "${expected.scopeKey}".`);
    }

    return claims;
  }

  loadAll() {
    if (!fs.existsSync(this.approvalsFile)) {
      return { approvals: [], usedTokenIds: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.approvalsFile, 'utf8'));
      if (!Array.isArray(parsed.approvals)) parsed.approvals = [];
      if (!Array.isArray(parsed.usedTokenIds)) parsed.usedTokenIds = [];
      return parsed;
    } catch (e) {
      return { approvals: [], usedTokenIds: [] };
    }
  }

  saveAll(data) {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
    this.adapter.writeJsonAtomic(this.approvalsFile, data);
  }

  evaluateToolPermission(toolName, agentId, context = {}) {
    return this.policy.evaluateToolPermission(toolName, agentId, {
      ...context,
      projectId: context.projectId || this.projectId
    });
  }

  /**
   * Checks whether an explicit approval record is valid, unscoped mismatch-free, and unexpired
   */
  _isApprovalRecordValid(rec, operation, details = {}) {
    if (!rec || rec.status !== 'APPROVED') return false;
    if (rec.operation !== operation) return false;
    if (rec.projectId && (details.projectId || this.projectId) && rec.projectId !== (details.projectId || this.projectId)) {
      return false;
    }
    if (details.scopeKey && rec.scopeKey && rec.scopeKey !== details.scopeKey) {
      return false;
    }
    if (rec.expiresAtMs && rec.expiresAtMs <= Date.now()) {
      return false;
    }
    return true;
  }

  /**
   * Evaluates an operation; checks valid non-expired scoped grants or records pending request.
   */
  async checkOrRequestApproval(operation, details = {}) {
    const evalFirst = this.policy.evaluate(operation, { ...details, projectId: details.projectId || this.projectId });
    if (evalFirst.decision === 'DENIED') {
      return {
        approved: false,
        denied: true,
        reason: evalFirst.reason
      };
    }

    const existingValid = this.adapter.withLock(() => {
      const store = this.loadAll();
      return store.approvals.find(a => this._isApprovalRecordValid(a, operation, details)) || null;
    });

    if (existingValid) {
      return {
        approved: true,
        approvalId: existingValid.id,
        approver: existingValid.approver,
        fromRecord: true
      };
    }

    if (evalFirst.allowed) {
      return { approved: true, automatic: true, policyDecision: evalFirst.decision };
    }

    const now = Date.now();
    const requestRecord = {
      id: `APR-${now}-${crypto.randomBytes(3).toString('hex')}`,
      projectId: details.projectId || this.projectId,
      operation,
      scopeKey: details.scopeKey || null,
      reason: evalFirst.reason,
      details: details.summary || {},
      status: 'PENDING',
      requestedAt: new Date(now).toISOString(),
      resolvedAt: null,
      expiresAtMs: now + (details.ttlMs || this.defaultTtlMs),
      expiresAt: new Date(now + (details.ttlMs || this.defaultTtlMs)).toISOString(),
      approver: null,
      authenticated: false
    };

    if (typeof this.onApprovalRequired === 'function') {
      const response = await this.onApprovalRequired(requestRecord);
      const isGranted = response === true || (response && response.approved === true);
      const actor = (response && response.approver) || null;
      if (isGranted && (!actor || NON_HUMAN_AGENT_IDS.has(String(actor).toLowerCase()))) {
        throw new Error(`[Separation of Duties Violation] Callback approver "${actor}" is invalid or self-approving AI agent.`);
      }

      this.adapter.withLock(() => {
        const store = this.loadAll();
        requestRecord.status = isGranted ? 'APPROVED' : 'REJECTED';
        requestRecord.resolvedAt = new Date().toISOString();
        requestRecord.approver = actor;
        requestRecord.authenticated = Boolean(response && response.authenticated);
        store.approvals.push(requestRecord);
        this.saveAll(store);
      });

      return {
        approved: isGranted,
        approvalId: requestRecord.id,
        reason: isGranted ? 'Approved by authenticated operator callback' : (response && response.reason) || evalFirst.reason
      };
    }

    const returnedId = this.adapter.withLock(() => {
      const store = this.loadAll();
      const pendingExisting = store.approvals.find(
        a => a.operation === operation &&
             a.status === 'PENDING' &&
             (!a.expiresAtMs || a.expiresAtMs > Date.now()) &&
             (!details.scopeKey || a.scopeKey === details.scopeKey)
      );
      if (pendingExisting) {
        return pendingExisting.id;
      }
      store.approvals.push(requestRecord);
      this.saveAll(store);
      return requestRecord.id;
    });

    return {
      approved: false,
      pending: true,
      approvalId: returnedId,
      reason: evalFirst.reason
    };
  }

  /**
   * Resolves a pending approval request with separation-of-duties and cryptographic token verification
   */
  resolveApproval(approvalId, approved, approver = '', comment = '', authOptions = {}) {
    if (!approver || typeof approver !== 'string' || !approver.trim()) {
      throw new Error('[Approval Denied] Approver identity is required and cannot be anonymous.');
    }

    const normalizedApprover = approver.trim().toLowerCase();
    if (NON_HUMAN_AGENT_IDS.has(normalizedApprover)) {
      throw new Error(`[Separation of Duties Violation] AI agent "${approver}" cannot approve its own or peer pipeline gates.`);
    }

    let resolvedRecord = null;
    this.adapter.withLock(() => {
      const store = this.loadAll();
      const record = store.approvals.find(a => a.id === approvalId);
      if (!record) {
        throw new Error(`Approval request '${approvalId}' not found.`);
      }

      if (record.expiresAtMs && record.expiresAtMs <= Date.now()) {
        record.status = 'EXPIRED';
        this.saveAll(store);
        throw new Error(`Approval request '${approvalId}' expired at ${record.expiresAt} and cannot be reused.`);
      }

      const authors = (record.details && Array.isArray(record.details.authorAgents)) ? record.details.authorAgents : [];
      const verifier = record.details && record.details.verifierAgentId;
      if (authors.some(a => String(a).toLowerCase() === normalizedApprover) || (verifier && String(verifier).toLowerCase() === normalizedApprover)) {
        throw new Error(`[Separation of Duties Violation] Author or verifier "${approver}" cannot act as approval authority.`);
      }

      let authenticated = false;
      let tokenClaims = null;
      if (this.requireAuthToken || (authOptions && authOptions.token)) {
        const token = authOptions && authOptions.token;
        if (!token || typeof token !== 'string') {
          throw new Error(`[Approval Authentication Failed] Signed operator token required to resolve approval '${approvalId}'.`);
        }
        tokenClaims = ApprovalManager.verifyApprovalToken(this.approvalSecret, token, {
          approvalId,
          approver: approver.trim(),
          approved: Boolean(approved),
          projectId: record.projectId,
          operation: record.operation,
          scopeKey: record.scopeKey
        });
        if (!Array.isArray(store.usedTokenIds)) store.usedTokenIds = [];
        if (store.usedTokenIds.includes(tokenClaims.jti)) {
          throw new Error(`[Approval Authentication Failed] Approval token replay rejected (jti=${tokenClaims.jti}).`);
        }
        store.usedTokenIds.push(tokenClaims.jti);
        authenticated = true;
      }

      const ttlMs = (authOptions && authOptions.ttlMs) || this.defaultTtlMs;
      record.status = approved ? 'APPROVED' : 'REJECTED';
      record.approver = approver.trim();
      record.approverRole = (tokenClaims && tokenClaims.role) || (authOptions && authOptions.role) || 'operator';
      record.tokenJti = tokenClaims ? tokenClaims.jti : null;
      record.comment = comment;
      record.authenticated = authenticated;
      record.resolvedAt = new Date().toISOString();
      record.expiresAtMs = Date.now() + ttlMs;
      record.expiresAt = new Date(record.expiresAtMs).toISOString();
      record.approvalDigest = crypto.createHash('sha256')
        .update(`${record.id}:${record.projectId}:${record.operation}:${record.approver}:${record.status}:${record.resolvedAt}`)
        .digest('hex');

      this.saveAll(store);
      resolvedRecord = record;
    });

    if (this.eventStore && resolvedRecord) {
      try {
        this.eventStore.append({
          type: resolvedRecord.status === 'APPROVED' ? 'APPROVAL_GRANTED' : 'APPROVAL_DENIED',
          pipelineState: 'BLOCKED',
          actor: resolvedRecord.approver,
          payload: {
            approvalId: resolvedRecord.id,
            operation: resolvedRecord.operation,
            scopeKey: resolvedRecord.scopeKey,
            authenticated: resolvedRecord.authenticated,
            digest: resolvedRecord.approvalDigest
          }
        });
      } catch (e) { /* non-fatal */ }
    }

    return resolvedRecord;
  }

  listPending() {
    const now = Date.now();
    return this.loadAll().approvals.filter(a => a.status === 'PENDING' && (!a.expiresAtMs || a.expiresAtMs > now));
  }
}

module.exports = {
  ApprovalManager,
  NON_HUMAN_AGENT_IDS
};
