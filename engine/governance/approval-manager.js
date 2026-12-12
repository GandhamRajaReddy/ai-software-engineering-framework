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

const APPROVAL_ROLE_POLICY = {
  DEPLOY_PRODUCTION: new Set(['release-director', 'admin', 'security-lead']),
  DESTRUCTIVE_DB: new Set(['release-director', 'admin', 'dba-lead']),
  SCHEMA_INCOMPATIBLE_ROLLBACK: new Set(['release-director', 'admin', 'dba-lead']),
  SIGN_RELEASE: new Set(['release-director', 'admin', 'operator', 'security-lead']),
  DEPLOY_STAGING: new Set(['operator', 'release-director', 'admin', 'security-lead']),
  DB_MIGRATION: new Set(['operator', 'release-director', 'admin', 'dba-lead']),
  STAGE_ADVANCE: new Set(['operator', 'release-director', 'admin']),
  DEFAULT: new Set(['operator', 'release-director', 'admin', 'security-lead', 'dba-lead'])
};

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

  static assertRoleAuthorized(operation, role) {
    const normalizedRole = role ? String(role).trim().toLowerCase() : '';
    if (!normalizedRole) {
      throw new Error('[Approval Authorization Failed] Explicit operator role claim is required.');
    }
    const allowedRoles = APPROVAL_ROLE_POLICY[operation] || APPROVAL_ROLE_POLICY.DEFAULT;
    if (!allowedRoles.has(normalizedRole)) {
      throw new Error(
        `[Approval Authorization Failed] Role "${normalizedRole}" is not authorized for operation "${operation}". Allowed roles: ${Array.from(allowedRoles).join(', ')}.`
      );
    }
    return normalizedRole;
  }

  /**
   * Computes a claim-bound HMAC-SHA256 operator approval token:
   * `<base64url(payload)>.<hmacSha256Hex>`
   * Binds trusted operator identity (sub, role), projectId, operation, scopeKey,
   * approval decision, expiration (exp), and single-use anti-replay token ID (jti).
   */
  static signApprovalToken(secret, approvalId, approver, approved = true, claims = {}) {
    if (!secret) throw new Error('Approval signing secret is required');
    if (!approvalId || !String(approvalId).trim()) throw new Error('Approval ID is required for token signing');
    if (!approver || !String(approver).trim()) throw new Error('Approver identity is required for token signing');
    if (!claims || typeof claims !== 'object') {
      throw new Error('Mandatory token claims object { projectId, operation, scopeKey, role } is required');
    }
    const projectId = claims.projectId !== undefined && claims.projectId !== null ? String(claims.projectId).trim() : '';
    const operation = claims.operation !== undefined && claims.operation !== null ? String(claims.operation).trim() : '';
    const scopeKey = claims.scopeKey !== undefined && claims.scopeKey !== null ? String(claims.scopeKey).trim() : '';
    const role = claims.role !== undefined && claims.role !== null ? String(claims.role).trim() : '';
    if (!projectId || !operation || !scopeKey || !role) {
      throw new Error('Approval token requires explicit non-empty claims: projectId, operation, scopeKey, role');
    }

    const now = Date.now();
    const ttlMs = (claims && claims.ttlMs !== undefined) ? claims.ttlMs : 300000; // 5 minute default token lifetime
    const payload = {
      v: 2,
      jti: (claims && claims.jti) || crypto.randomBytes(8).toString('hex'),
      sub: String(approver).trim(),
      role,
      approvalId: String(approvalId).trim(),
      projectId,
      operation,
      scopeKey,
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

    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= Date.now()) {
      throw new Error('[Approval Authentication Failed] Operator approval token has expired or lacks numeric exp.');
    }
    if (!claims.jti || !String(claims.jti).trim() || !claims.sub || !String(claims.sub).trim()) {
      throw new Error('[Approval Authentication Failed] Token missing required jti or subject claim.');
    }
    if (!claims.approvalId || !claims.projectId || !claims.operation || !claims.scopeKey || !claims.role) {
      throw new Error('[Approval Authentication Failed] Token missing required scope claims (approvalId, projectId, operation, scopeKey, role).');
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
    if (expected.projectId && claims.projectId !== expected.projectId) {
      throw new Error(`[Approval Authentication Failed] Token projectId "${claims.projectId}" does not match "${expected.projectId}".`);
    }
    if (expected.operation && claims.operation !== expected.operation) {
      throw new Error(`[Approval Authentication Failed] Token operation "${claims.operation}" does not match "${expected.operation}".`);
    }
    if (expected.scopeKey !== undefined && expected.scopeKey !== null && claims.scopeKey !== expected.scopeKey) {
      throw new Error(`[Approval Authentication Failed] Token scope "${claims.scopeKey}" does not match "${expected.scopeKey}".`);
    }

    ApprovalManager.assertRoleAuthorized(claims.operation, claims.role);
    return claims;
  }

  loadAll() {
    if (!fs.existsSync(this.approvalsFile)) {
      return { approvals: [], usedTokenIds: [] };
    }
    const store = JSON.parse(fs.readFileSync(this.approvalsFile, 'utf8'));
    if (!Array.isArray(store?.approvals) ||
        (store.usedTokenIds !== undefined && !Array.isArray(store.usedTokenIds))) {
      throw new Error('Approval state is malformed.');
    }
    store.usedTokenIds ??= [];
    return store;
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
  _signRecord(record) {
    const claims = [
      record.id, record.projectId, record.operation, record.scopeKey, record.status,
      record.approver, record.approverRole, record.tokenJti, record.expiresAtMs
    ];
    return crypto.createHmac('sha256', this.approvalSecret).update(JSON.stringify(claims)).digest('hex');
  }

  _isApprovalRecordValid(rec, operation, details = {}) {
    if (!rec || rec.status !== 'APPROVED' || rec.operation !== operation) return false;
    if (rec.projectId !== (details.projectId || this.projectId) || rec.scopeKey !== (details.scopeKey || null)) return false;
    if (!Number.isFinite(rec.expiresAtMs) || rec.expiresAtMs <= Date.now()) return false;
    if (!rec.approver || NON_HUMAN_AGENT_IDS.has(String(rec.approver).trim().toLowerCase())) return false;
    try {
      ApprovalManager.assertRoleAuthorized(operation, rec.approverRole);
    } catch {
      return false;
    }
    if (!this.requireAuthToken) return true;
    if (!this.approvalSecret || !rec.authenticated || !rec.tokenJti ||
        !/^[a-f0-9]{64}$/.test(rec.recordSignature || '')) return false;
    return crypto.timingSafeEqual(
      Buffer.from(rec.recordSignature, 'hex'), Buffer.from(this._signRecord(rec), 'hex')
    );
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
      const actor = (response && response.approver) ? String(response.approver).trim() : null;
      if (isGranted && (!actor || NON_HUMAN_AGENT_IDS.has(actor.toLowerCase()))) {
        throw new Error(`[Separation of Duties Violation] Callback approver "${actor}" is invalid or self-approving AI agent.`);
      }

      let verifiedAuthenticated = false;
      let tokenClaims = null;
      const providedToken = response && response.token;
      if (this.requireAuthToken || providedToken) {
        if (!providedToken || typeof providedToken !== 'string') {
          throw new Error(`[Approval Authentication Failed] Callback must supply a valid signed operator token for '${requestRecord.id}'.`);
        }
        tokenClaims = ApprovalManager.verifyApprovalToken(this.approvalSecret, providedToken, {
          approvalId: requestRecord.id,
          approver: actor || '',
          approved: isGranted,
          projectId: requestRecord.projectId,
          operation: requestRecord.operation,
          scopeKey: requestRecord.scopeKey
        });
        verifiedAuthenticated = true;
      } else if (isGranted) {
        ApprovalManager.assertRoleAuthorized(operation, (response && response.role) || 'operator');
      }

      this.adapter.withLock(() => {
        const store = this.loadAll();
        if (tokenClaims) {
          if (!Array.isArray(store.usedTokenIds)) store.usedTokenIds = [];
          if (store.usedTokenIds.includes(tokenClaims.jti)) {
            throw new Error(`[Approval Authentication Failed] Approval token replay rejected (jti=${tokenClaims.jti}).`);
          }
          store.usedTokenIds.push(tokenClaims.jti);
        }
        requestRecord.status = isGranted ? 'APPROVED' : 'REJECTED';
        requestRecord.resolvedAt = new Date().toISOString();
        requestRecord.approver = actor;
        requestRecord.approverRole = (tokenClaims && tokenClaims.role) || (response && response.role) || 'operator';
        requestRecord.tokenJti = tokenClaims ? tokenClaims.jti : null;
        requestRecord.authenticated = verifiedAuthenticated;
        if (tokenClaims) {
          requestRecord.expiresAtMs = Math.min(requestRecord.expiresAtMs, tokenClaims.exp);
          requestRecord.expiresAt = new Date(requestRecord.expiresAtMs).toISOString();
          requestRecord.recordSignature = this._signRecord(requestRecord);
        }
        store.approvals.push(requestRecord);
        this.saveAll(store);
      });

      return {
        approved: isGranted,
        authenticated: verifiedAuthenticated,
        approvalId: requestRecord.id,
        reason: isGranted
          ? (verifiedAuthenticated ? 'Approved by cryptographically authenticated operator callback' : 'Approved by operator callback')
          : (response && response.reason) || evalFirst.reason
      };
    }

    const returnedId = this.adapter.withLock(() => {
      const store = this.loadAll();
      const pendingExisting = store.approvals.find(
        a => a.projectId === requestRecord.projectId &&
             a.operation === operation &&
             a.status === 'PENDING' &&
             (!a.expiresAtMs || a.expiresAtMs > Date.now()) &&
             a.scopeKey === requestRecord.scopeKey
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

      if (record.status !== 'PENDING') throw new Error(`Approval request '${approvalId}' is already resolved.`);
      const ttlMs = (authOptions && authOptions.ttlMs) || this.defaultTtlMs;
      const resolvedRole = (tokenClaims && tokenClaims.role) || (authOptions && authOptions.role) || 'operator';
      if (approved) {
        ApprovalManager.assertRoleAuthorized(record.operation, resolvedRole);
      }
      record.status = approved ? 'APPROVED' : 'REJECTED';
      record.approver = approver.trim();
      record.approverRole = resolvedRole;
      record.tokenJti = tokenClaims ? tokenClaims.jti : null;
      record.comment = comment;
      record.authenticated = authenticated;
      record.resolvedAt = new Date().toISOString();
      record.expiresAtMs = Math.min(record.expiresAtMs, Date.now() + ttlMs, tokenClaims?.exp ?? Infinity);
      if (tokenClaims) record.recordSignature = this._signRecord(record);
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
  NON_HUMAN_AGENT_IDS,
  APPROVAL_ROLE_POLICY
};
