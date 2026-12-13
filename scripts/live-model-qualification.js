#!/usr/bin/env node
const { handleLiveQualification } = require('../engine/qualification/live-qualification');
handleLiveQualification(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
