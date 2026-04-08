#!/usr/bin/env node
'use strict';

const http = require('http');
const { spawn } = require('child_process');

const HOST = process.env.FILESYSTEM_BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.FILESYSTEM_BRIDGE_PORT || 18083);
const PATHNAME = process.env.FILESYSTEM_BRIDGE_PATH || '/mcp';
const SESSION_ID = process.env.FILESYSTEM_BRIDGE_SESSION_ID || 'filesystem-bridge-v1';
const ALLOWED_DIRS = (process.env.FILESYSTEM_BRIDGE_ALLOWED_DIRS || '/tmp')
  .split(':')
  .map((value) => value.trim())
  .filter(Boolean);

class FilesystemBridge {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.pending = new Map();
    this.upstreamInitialized = false;
    this.upstreamInitPromise = null;
    this.upstreamInitResponse = null;
    this.shuttingDown = false;
    this.lastClientProtocolVersion = '2024-11-05';
  }

  log(...args) {
    console.log(new Date().toISOString(), ...args);
  }

  ensureChild() {
    if (this.child && !this.child.killed && this.child.exitCode == null) {
      return;
    }

    this.log('starting upstream child', '@modelcontextprotocol/server-filesystem', ALLOWED_DIRS.join(' '));
    const child = spawn('npx', ['-y', '@modelcontextprotocol/server-filesystem', ...ALLOWED_DIRS], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    this.child = child;
    this.buffer = '';
    this.pending.clear();
    this.upstreamInitialized = false;
    this.upstreamInitPromise = null;
    this.upstreamInitResponse = null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onStdout(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
    });

    child.on('exit', (code, signal) => {
      this.log('upstream child exited', `code=${code}`, `signal=${signal}`);
      const err = new Error(`upstream child exited (code=${code}, signal=${signal})`);
      for (const { reject, timeout } of this.pending.values()) {
        clearTimeout(timeout);
        reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.upstreamInitialized = false;
      this.upstreamInitPromise = null;
      this.upstreamInitResponse = null;
      if (!this.shuttingDown) {
        this.log('upstream child will be restarted on next request');
      }
    });
  }

  onStdout(chunk) {
    this.buffer += chunk;
    while (true) {
      const newlineIndex = this.buffer.indexOf('\n');
      if (newlineIndex === -1) {
        break;
      }
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.log('failed to parse upstream line as JSON', line);
        continue;
      }
      this.onUpstreamMessage(message);
    }
  }

  onUpstreamMessage(message) {
    if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
      const key = String(message.id);
      const pending = this.pending.get(key);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pending.delete(key);
        pending.resolve(message);
        return;
      }
    }

    if (message && message.method) {
      this.log('upstream notification', message.method);
      return;
    }

    this.log('unmatched upstream message', JSON.stringify(message));
  }

  sendUpstream(message, timeoutMs = 60000) {
    this.ensureChild();
    if (!this.child || !this.child.stdin.writable) {
      throw new Error('upstream child is not writable');
    }

    if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
      const key = String(message.id);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.pending.delete(key);
          reject(new Error(`upstream timeout for id=${key}`));
        }, timeoutMs);
        this.pending.set(key, { resolve, reject, timeout });
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
      });
    }

    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return Promise.resolve(null);
  }

  async ensureUpstreamInitialized(clientProtocolVersion) {
    this.ensureChild();
    this.lastClientProtocolVersion = clientProtocolVersion || this.lastClientProtocolVersion;

    if (this.upstreamInitialized) {
      return;
    }
    if (this.upstreamInitPromise) {
      return this.upstreamInitPromise;
    }

    this.upstreamInitPromise = (async () => {
      const initRequest = {
        jsonrpc: '2.0',
        id: 'bridge-init',
        method: 'initialize',
        params: {
          protocolVersion: this.lastClientProtocolVersion,
          capabilities: {},
          clientInfo: {
            name: 'filesystem-bridge',
            version: '0.1.0',
          },
        },
      };
      const initResponse = await this.sendUpstream(initRequest, 120000);
      if (initResponse.error) {
        throw new Error(`upstream initialize failed: ${JSON.stringify(initResponse.error)}`);
      }
      this.upstreamInitResponse = initResponse;
      await this.sendUpstream({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      });
      this.upstreamInitialized = true;
      this.log('upstream initialized');
    })();

    try {
      await this.upstreamInitPromise;
    } finally {
      this.upstreamInitPromise = null;
    }
  }

  async handleRpc(message) {
    if (!message || typeof message !== 'object') {
      return this.jsonRpcError(null, -32600, 'Invalid Request');
    }
    if (message.jsonrpc !== '2.0') {
      return this.jsonRpcError(message.id ?? null, -32600, 'Invalid Request');
    }

    const method = message.method;
    const id = Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : null;

    if (method === 'initialize') {
      const clientProtocolVersion = message.params && typeof message.params.protocolVersion === 'string'
        ? message.params.protocolVersion
        : this.lastClientProtocolVersion;
      await this.ensureUpstreamInitialized(clientProtocolVersion);
      return {
        jsonrpc: '2.0',
        id,
        result: this.upstreamInitResponse ? this.upstreamInitResponse.result : {
          protocolVersion: clientProtocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: 'secure-filesystem-server',
            version: '0.2.0',
          },
        },
      };
    }

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list' || method === 'tools/call') {
      await this.ensureUpstreamInitialized(this.lastClientProtocolVersion);
      const upstreamResponse = await this.sendUpstream(message, method === 'tools/call' ? 180000 : 60000);
      if (!upstreamResponse) {
        return this.jsonRpcError(id, -32603, 'Empty upstream response');
      }
      return upstreamResponse;
    }

    return this.jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  jsonRpcError(id, code, message) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
      },
    };
  }
}

const bridge = new FilesystemBridge();

function writeJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version',
    'access-control-expose-headers': 'MCP-Session-Id',
    'MCP-Session-Id': SESSION_ID,
  });
  res.end(body);
}

function writeNoContent(res) {
  res.writeHead(202, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version',
    'access-control-expose-headers': 'MCP-Session-Id',
    'MCP-Session-Id': SESSION_ID,
  });
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version',
        'access-control-max-age': '86400',
      });
      res.end();
      return;
    }

    if (req.url !== PATHNAME) {
      writeJson(res, 404, { error: 'not_found' });
      return;
    }

    if (req.method === 'GET') {
      writeJson(res, 200, {
        ok: true,
        name: 'filesystem-bridge',
        allowedDirs: ALLOWED_DIRS,
        path: PATHNAME,
      });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });

    await new Promise((resolve, reject) => {
      req.on('end', resolve);
      req.on('error', reject);
    });

    let message;
    try {
      message = body ? JSON.parse(body) : null;
    } catch (error) {
      writeJson(res, 400, bridge.jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    const response = await bridge.handleRpc(message);
    if (response === null) {
      writeNoContent(res);
      return;
    }

    writeJson(res, 200, response);
  } catch (error) {
    console.error(error);
    writeJson(res, 500, bridge.jsonRpcError(null, -32603, error.message || 'Internal error'));
  }
});

server.listen(PORT, HOST, () => {
  bridge.log(`filesystem bridge listening on http://${HOST}:${PORT}${PATHNAME}`);
});

function shutdown(signal) {
  bridge.shuttingDown = true;
  bridge.log(`received ${signal}, shutting down`);
  server.close(() => {
    if (bridge.child && bridge.child.exitCode == null) {
      bridge.child.kill('SIGTERM');
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
