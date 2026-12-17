// Retain only identities and outcomes, including failed attempts. No raw reports,
// command lines, browser traces, environment variables or product data.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const root = path.resolve(__dirname, '../../editor-qualification-results');
const directory = '.asef/editor/observations';
const attempts = [];
if (fs.existsSync(directory)) {
  for (const filename of fs.readdirSync(directory).filter(name => /^OBS-[a-f0-9-]+\.json$/.test(name))) {
    const record = JSON.parse(fs.readFileSync(path.join(directory, filename)));
    const { sequence, id, sourceHash, commandDigest, exitCode, passed, startedAt, finishedAt } = record;
    attempts.push({ sequence, id, sourceHash, commandDigest, exitCode, passed, startedAt, finishedAt,
      format: record.reportRequest?.format, reportHash: record.report?.sha256, cases: record.report?.summary.caseCount,
      journeys: record.report?.format === 'postgres-journey-json'
        ? record.report.summary.cases.map(({ id, steps, scripts }) => ({ id, steps, scripts })) : undefined });
  }
}
const workflow = '.asef/editor/workflow.json';
const state = fs.existsSync(workflow) ? JSON.parse(fs.readFileSync(workflow)) : null;
const checks = attempts.filter(a => ['pytest-json','npm-audit-json','bandit-json'].includes(a.format));
const image = fs.existsSync('.data/graph-image') ? fs.readFileSync('.data/graph-image', 'utf8').trim() : '';
const restartedWebImage = /^sha256:[0-9a-f]{64}$/.test(image) ? image : null;
function readRecovery() {
  try {
    const { archiveDigest, statuses, lockedRequests, restored, migrationReversed, freshCluster, truncatedRejected } =
      JSON.parse(fs.readFileSync('.data/recovery.json', 'utf8'));
    if (typeof archiveDigest === 'string' && /^[a-f0-9]{64}$/.test(archiveDigest) &&
        JSON.stringify(statuses) === '[200,409]' && lockedRequests === 2 &&
        restored === true && migrationReversed === true && freshCluster === true && truncatedRejected === true) {
      return { archiveDigest, statuses, lockedRequests, restored, migrationReversed, freshCluster, truncatedRejected };
    }
  } catch { /* Incomplete or malformed trials still get a failed record. */ }
  return null;
}
const recovery = readRecovery();
const incomplete = process.env.ASEF_BOOKING_REVIEW && (!restartedWebImage || !recovery);
if (incomplete) process.exitCode = 1;
const result = {
  observedCheckOverlap: checks.some(a => checks.some(b => a !== b &&
    Date.parse(a.startedAt) < Date.parse(b.finishedAt) && Date.parse(b.startedAt) < Date.parse(a.finishedAt))),
  restartedWebImage, recovery,
  trial: 'local-disposable-cart', productionQualified: false, vendorEditorQualified: false,
  reviewerDigest: state?.acceptancePolicy?.sha256,
  frameworkDigest: state?.frameworkDigest, contractDigest: state?.stages[2].artifacts['architecture.json'],
  status: !incomplete && process.argv[2] === '0' && state?.stages[5].status === 'COMPLETED' ? 'EDITOR_CHECKS_PASSED' : 'FAILED',
  attempts: attempts.sort((a,b) => a.sequence - b.sequence)
};
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'cart-' + randomUUID() + '.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
