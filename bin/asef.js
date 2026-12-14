#!/usr/bin/env node

/**
 * ASEF Executable CLI Entry Point
 */

const {
  printHelp,
  handleInit,
  handleDoctor,
  handleEvaluateStack,
  handleVerify,
  handleScanSkill,
  handleDriftDetect,
  handleGateCheck,
  handlePipeline,
  handleController,
  handleSignManifest,
  handleCreate,
  handleQualify,
  handleDeploy,
  handleBenchmark
} = require('../cli/index');

const args = process.argv.slice(2);
const command = args[0] ? args[0].toLowerCase() : 'help';

switch (command) {
  case 'editor':
    require('../engine/editor/cli').handleEditor(args.slice(1)).catch(err => {
      console.error(err.message || err);
      process.exitCode = 1;
    });
    break;

  case 'supervise':
    require('../engine/operations/release-supervisor').handleSupervise(args.slice(1)).catch(err => {
      console.error(err.message || err);
      process.exitCode = 1;
    });
    break;

  case 'qualify':
    handleQualify(args.slice(1)).catch(err => {
      console.error(err.message || err);
      process.exitCode = 1;
    });
    break;

  case 'create':
  case 'build':
    handleCreate(args.slice(1)).catch(err => {
      console.error(err.message || err);
      process.exit(1);
    });
    break;

  case 'benchmark':
    handleBenchmark(args.slice(1)).then(rep => {
      const ok = rep && (rep.passed === true || (rep.externalEvaluation && rep.externalEvaluation.passed === true));
      if (!ok) {
        process.exit(1);
      }
    }).catch(err => {
      console.error(err.message || err);
      process.exit(1);
    });
    break;

  case 'controller':
    Promise.resolve().then(() => handleController(args.slice(1))).catch(err => {
      console.error(err.message || err);
      process.exitCode = 1;
    });
    break;

  case 'pipeline':
  case 'orchestrate':
    Promise.resolve().then(() => handlePipeline(args.slice(1))).catch(err => {
      console.error(err.message || err);
      process.exit(1);
    });
    break;

  case 'deploy':
    Promise.resolve().then(() => handleDeploy(args.slice(1))).catch(err => {
      console.error(err.message || err);
      process.exit(1);
    });
    break;

  case 'doctor':
    process.exitCode = handleDoctor() ? 0 : 1;
    break;

  case 'init':
    try { handleInit(args.slice(1)); }
    catch (error) { console.error(error.message || error); process.exitCode = 1; }
    break;

  case 'evaluate-stack':
  case 'eval-stack':
    handleEvaluateStack(args.slice(1));
    break;

  case 'verify':
    Promise.resolve().then(() => handleVerify(args.slice(1))).then(verifyRes => {
      if (!verifyRes || !verifyRes.passed) {
        process.exit(1);
      }
    }).catch(err => {
      console.error(err.message || err);
      process.exit(1);
    });
    break;

  case 'scan-skill':
  case 'scan': {
    const scanRes = handleScanSkill(args[1]);
    if (!scanRes || !scanRes.passed) {
      process.exit(1);
    }
    break;
  }

  case 'drift-detect':
  case 'drift':
    handleDriftDetect(args[1]);
    break;

  case 'gate-check':
  case 'release-gate': {
    const gateRes = handleGateCheck(args.slice(1));
    if (!gateRes || !gateRes.isProductionReady) {
      process.exit(1);
    }
    break;
  }

  case 'sign-manifest':
  case 'sign':
    handleSignManifest(args[1] || '07_release_manifest.md');
    break;

  case 'version':
  case '-v':
  case '--version':
    console.log('asef v1.0.0 (AI Software Engineering Framework)');
    break;

  case 'help':
  case '--help':
  case '-h':
  default:
    printHelp();
    break;
}
