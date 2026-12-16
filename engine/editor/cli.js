const fs = require('node:fs');
const path = require('node:path');

const HELP = `ASEF editor workflow — use your IDE's model and authorized tools

  asef init <projectDir> --editor
  asef editor capabilities
  asef editor audit-history --dir <repository>
  asef editor start --dir <projectDir> --problem "..."
    [--problem-file <text-file> instead of --problem] [--max-rework-cycles 3]
    [--acceptance-contract <absolute-reviewer-contract.json>]
  asef editor context --dir <projectDir> [--skills name,another-name] [--budget-bytes 24000]
  asef editor status --dir <projectDir>
  asef editor observe-deployment --dir <projectDir> --contract <absolute-reviewer-contract.json>
  asef editor check --dir <projectDir> --kind build|test|browser|accessibility|security
    --host-observation|--isolated [--timeout-ms 120000]
    [--report-format node-test-tap|junit-xml|django-runtime-json|pytest-json|bandit-json|postgres-journey-json|playwright-json|axe-json|npm-audit-json|build-files]
    [--report stdout|<relative-report-file-or-build-directory>] -- <executable> <arguments...>
  asef editor checkpoint --dir <projectDir> --record <json-file>
  asef editor reopen --dir <projectDir> --stage <0-7> --reason "..."

Editor checks run trusted development commands on the host, under the caller's
permissions. They are not Docker isolation, independent production acceptance,
operator approval, a paid-provider budget, or proof that a website is deployed.
Use --isolated with a digest-pinned ASEF_RUNNER_IMAGE and
--kind test --report-format node-test-tap -- node --test [files].
Use lifecycle/EDITOR_WORKFLOW.md in the pinned framework for the full procedure.
`;

function parseFlags(args, values, switches = []) {
  const output = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!values.includes(flag) && !switches.includes(flag)) throw new Error(`Unknown editor option: ${flag}`);
    if (Object.hasOwn(output, flag)) throw new Error(`Supply ${flag} only once.`);
    if (switches.includes(flag)) { output[flag] = true; continue; }
    const value = args[++i];
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) throw new Error(`${flag} requires a non-empty value.`);
    output[flag] = value;
  }
  return output;
}

function readInput(filename, description) {
  if (!filename) throw new Error(`${description} file is required.`);
  const absolute = path.resolve(filename);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw new Error(`${description} must be a bounded regular file, without links.`);
  return fs.readFileSync(absolute, 'utf8');
}

async function handleEditor(args = []) {
  if (args.length === 0 || ['help', '--help', '-h'].includes(args[0])) { console.log(HELP); return { help: true }; }
  const command = args[0];
  const schemas = {
    capabilities: [],
    'audit-history': ['--dir'],
    start: ['--dir', '--problem', '--problem-file', '--max-rework-cycles', '--acceptance-contract'],
    context: ['--dir', '--skills', '--budget-bytes'], status: ['--dir'],
    checkpoint: ['--dir', '--record'], reopen: ['--dir', '--stage', '--reason'],
    'observe-deployment': ['--dir', '--contract'],
    check: ['--dir', '--kind', '--timeout-ms', '--report-format', '--report']
  };
  if (!schemas[command]) throw new Error(`Unknown editor command: ${command}. Run asef editor --help.`);
  const delimiter = args.indexOf('--');
  if (command !== 'check' && delimiter !== -1) throw new Error('Executable arguments are supported only by editor check.');
  if (command === 'check' && (delimiter < 0 || delimiter === args.length - 1)) throw new Error('Editor check requires -- <executable> <arguments...>.');
  const flags = parseFlags(args.slice(1, delimiter < 0 ? undefined : delimiter), schemas[command], command === 'check' ? ['--host-observation', '--isolated'] : []);
  const projectDir = path.resolve(flags['--dir'] || '.');
  let result;
  if (command === 'capabilities') {
    result = require('../registries/editor-capabilities').registry;
  } else if (command === 'audit-history') {
    result = require('./secret-policy').auditHistory(projectDir);
    if (!result.passed) process.exitCode = 1;
  } else if (command === 'check' || command === 'observe-deployment') {
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      if (command === 'observe-deployment') {
        result = await require('./workflow').observeEditorDeployment(projectDir, {
          contractFile: flags['--contract'], signal: abortController.signal
        });
      } else {
        result = await require('./observations').observeEditorCommand(projectDir, {
          kind: flags['--kind'], hostObservation: flags['--host-observation'] === true, isolated: flags['--isolated'] === true,
          argv: args.slice(delimiter + 1), timeoutMs: flags['--timeout-ms'] === undefined ? undefined : Number(flags['--timeout-ms']),
          reportFormat: flags['--report-format'], report: flags['--report'],
          abortSignal: abortController.signal
        });
      }
    } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
    if (!result.passed) process.exitCode = 1;
  } else {
    const workflow = require('./workflow');
    if (command === 'start') {
      if (Boolean(flags['--problem']) === Boolean(flags['--problem-file'])) throw new Error('Specify exactly one of --problem or --problem-file.');
      const problemStatement = flags['--problem'] || readInput(flags['--problem-file'], 'Problem statement');
      result = workflow.startEditorWorkflow(projectDir, { problemStatement, acceptanceContractFile: flags['--acceptance-contract'],
        maxReworkCycles: flags['--max-rework-cycles'] === undefined ? 3 : Number(flags['--max-rework-cycles']) });
    } else if (command === 'context') {
      const additionalSkills = flags['--skills'] === undefined ? [] : flags['--skills'].split(',').map(value => value.trim());
      if (additionalSkills.some(value => !value)) throw new Error('--skills requires comma-separated non-empty skill IDs.');
      result = flags['--budget-bytes'] === undefined ? workflow.getEditorContext(projectDir, { additionalSkills })
        : require('./context-packet').getEditorContextPacket(projectDir, { additionalSkills, budgetBytes: Number(flags['--budget-bytes']) });
    } else if (command === 'status') result = workflow.getEditorStatus(projectDir);
    else if (command === 'checkpoint') result = workflow.checkpointEditorWorkflow(projectDir, JSON.parse(readInput(flags['--record'], 'Checkpoint')));
    else {
      if (!/^[0-7]$/.test(flags['--stage'] || '') || !flags['--reason']) throw new Error('Reopen requires --stage 0–7 and a non-empty --reason.');
      result = workflow.reopenEditorWorkflow(projectDir, { stage: Number(flags['--stage']), reason: flags['--reason'] });
    }
  }
  console.log(JSON.stringify(result, null, 2));
  return result;
}

module.exports = { handleEditor, parseFlags };
