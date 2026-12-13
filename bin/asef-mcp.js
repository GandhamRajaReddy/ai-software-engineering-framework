#!/usr/bin/env node
'use strict';

const { createAsefMcpServer, startStdioServer, parseArgs } = require('../cli/ide-host-mcp');

try {
  const server = createAsefMcpServer(parseArgs(process.argv.slice(2)));
  startStdioServer(server);
  process.on('SIGINT', () => { server.close(); process.exit(0); });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });
} catch (error) {
  process.stderr.write('ASEF MCP startup failed: ' + (error.message || String(error)) + '\n');
  process.exitCode = 1;
}
