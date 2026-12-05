/**
 * Human-in-the-Loop Approval Manager & Governance Coordinator
 * Persists approval requests/decisions to .asef/approvals.json and enforces
 * mathematical dual control (author != verifier != approver).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PermissionPolicy } = require('./permission-policy');

class ApprovalManager {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.stateDir = path.join(this.projectDir, '.asef');
    this.approvalsFile = path.join(this.stateDir, 'approvals.json');
    this.policy = options.policy || new PermissionPolicy(options);
    this.onApprovalRequired = options.onApprovalRequired || null;
  }

  loadAll() {
    if (!fs.existsSync(this.approvalsFile)) {
      return { approvals: [] };
    }
    try {
      return JSON.parse(fs.readFileSync(this.approvalsFile, 'utf8'));
    } catch (e) {
      return { approvals: [] };
    }
  }

  saveAll(data) {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
    const tmp = `${this.approvalsFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.approvalsFile);
  }

  evaluateToolPermission(toolName, agentId, context = {}) {
    return this.policy.evaluateToolPermission(toolName, agentId, context);
  }

  /**
   * Evaluates an operation; if human approval is needed, checks persisted decisions
   * or invokes callback / records pending approval request.
   */
  async checkOrRequestApproval(operation, details = {}) {
    // Check if an explicit approved record exists for this operation + scope
    const store = this.loadAll();
    const existingApproved = store.approvals.find(
      a => a.operation === operation && a.status === 'APPROVED' && (!details.scopeKey || a.scopeKey === details.scopeKey)
    );
    if (existingApproved) {
      return {
        approved: true,
        approvalId: existingApproved.id,
        approver: existingApproved.approver,
        fromRecord: true
      };
    }

    const evalRes = this.policy.evaluate(operation, details);
    if (evalRes.allowed) {
      return { approved: true, automatic: true, policyDecision: evalRes.decision };
    }

    // If caller supplied an interactive approval handler, consult it
    const requestRecord = {
      id: `APR-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      operation,
      scopeKey: details.scopeKey || null,
      reason: evalRes.reason,
      details: details.summary || {},
      status: 'PENDING',
      requestedAt: new Date().toISOString(),
      resolvedAt: null,
      approver: null
    };

    if (typeof this.onApprovalRequired === 'function') {
      const response = await this.onApprovalRequired(requestRecord);
      const isGranted = response === true || (response && response.approved === true);
      requestRecord.status = isGranted ? 'APPROVED' : 'REJECTED';
      requestRecord.resolvedAt = new Date().toISOString();
      requestRecord.approver = (response && response.approver) || 'human-operator';
      store.approvals.push(requestRecord);
      this.saveAll(store);
      return {
        approved: isGranted,
        approvalId: requestRecord.id,
        reason: isGranted ? 'Approved by operator callback' : (response && response.reason) || evalRes.reason
      };
    }

    // Persist pending approval request so pipeline pauses cleanly until resolved
    const pendingExisting = store.approvals.find(
      a => a.operation === operation && a.status === 'PENDING' && (!details.scopeKey || a.scopeKey === details.scopeKey)
    );
    if (!pendingExisting) {
      store.approvals.push(requestRecord);
      this.saveAll(store);
    }

    return {
      approved: false,
      pending: true,
      approvalId: pendingExisting ? pendingExisting.id : requestRecord.id,
      reason: evalRes.reason
    };
  }

  /**
   * Resolves a pending approval request (for CLI `asef pipeline approve` or API integration)
   */
  resolveApproval(approvalId, approved, approver = 'human-operator', comment = '') {
    const store = this.loadAll();
    const record = store.approvals.find(a => a.id === approvalId);
    if (!record) {
      throw new Error(`Approval request '${approvalId}' not found.`);
    }
    record.status = approved ? 'APPROVED' : 'REJECTED';
    record.approver = approver;
    record.comment = comment;
    record.resolvedAt = new Date().toISOString();
    this.saveAll(store);
    return record;
  }

  listPending() {
    return this.loadAll().approvals.filter(a => a.status === 'PENDING');
  }
}

module.exports = {
  ApprovalManager
};
