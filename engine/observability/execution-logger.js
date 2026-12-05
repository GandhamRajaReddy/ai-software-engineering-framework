/**
 * Redacting Structured Execution Logger
 * Records operational logs to .asef/execution.log.jsonl while scrubbing
 * sensitive API keys, JWTs, bearer headers, and passwords.
 */

const fs = require('fs');
const path = require('path');

const REDACT_PATTERNS = [
  { regex: /(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, replace: '$1[REDACTED]' },
  { regex: /(sk-[a-zA-Z0-9]{16,})/g, replace: '[REDACTED_API_KEY]' },
  { regex: /(ghp_[a-zA-Z0-9]{20,})/g, replace: '[REDACTED_GITHUB_TOKEN]' },
  { regex: /(AIza[0-9A-Za-z\-_]{20,})/g, replace: '[REDACTED_GOOGLE_KEY]' },
  { regex: /(gsk_[a-zA-Z0-9]{20,})/g, replace: '[REDACTED_GROQ_KEY]' },
  { regex: /((?:api[_-]?key|secret|password|token)["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, replace: '$1[REDACTED]' }
];

function redactSensitive(input) {
  if (typeof input === 'string') {
    let out = input;
    for (const { regex, replace } of REDACT_PATTERNS) {
      out = out.replace(regex, replace);
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map(v => redactSensitive(v));
  }
  if (input && typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (/(api[_-]?key|secret|password|token|authorization)/i.test(k) && typeof v === 'string') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitive(v);
      }
    }
    return out;
  }
  return input;
}

class ExecutionLogger {
  constructor(projectDir = process.cwd()) {
    this.projectDir = path.resolve(projectDir);
    this.logFile = path.join(this.projectDir, '.asef', 'execution.log.jsonl');
  }

  log(level, component, message, meta = {}) {
    const entry = redactSensitive({
      timestamp: new Date().toISOString(),
      level,
      component,
      message,
      ...meta
    });
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch (e) {
      // Best-effort log persistence
    }
    return entry;
  }

  info(component, message, meta = {}) {
    return this.log('INFO', component, message, meta);
  }

  warn(component, message, meta = {}) {
    return this.log('WARN', component, message, meta);
  }

  error(component, message, meta = {}) {
    return this.log('ERROR', component, message, meta);
  }
}

module.exports = {
  ExecutionLogger,
  redactSensitive
};
