require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const SessionManager = require('./managers/session-manager');
const ClaudeProcessManager = require('./managers/claude-process-manager');
const logger = require('./utils/logger');

class ClaudeAgentServer {
  constructor() {
    this.app = express();
    this.config = this.loadConfig();

    this.sessionManager = new SessionManager({
      workspaceBasePath: this.config.workspaceBasePath,
      sessionTimeout: this.config.sessionTimeout,
    });

    this.claudeManager = new ClaudeProcessManager(this.sessionManager, {
      claudeCliPath: this.config.claudeCliPath,
      thinkingEffort: this.config.thinkingEffort,
      claudeApiKey: this.config.claudeApiKey,
      claudeIdleTimeout: this.config.claudeIdleTimeout,
    });

    this.setupMiddleware();
    this.setupRoutes();
    this.ensureDirectories();
  }

  loadConfig() {
    return {
      port: parseInt(process.env.PORT) || 3000,
      claudeCliPath: process.env.CLAUDE_CLI_PATH || 'claude',
      thinkingEffort: process.env.CLAUDE_THINKING_EFFORT || 'high',
      claudeApiKey: process.env.CLAUDE_API_KEY,
      claudeIdleTimeout: parseInt(process.env.CLAUDE_IDLE_TIMEOUT) || 120000,
      sessionTimeout: parseInt(process.env.SESSION_TIMEOUT) || 1800000,
      workspaceBasePath: process.env.WORKSPACE_BASE_PATH || '/app/workspace',
      maxConcurrentSessions: parseInt(process.env.MAX_CONCURRENT_SESSIONS) || 20,
      authToken: process.env.AGENT_AUTH_TOKEN || '',
    };
  }

  ensureDirectories() {
    const dirs = [this.config.workspaceBasePath, path.join(__dirname, '../logs')];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        logger.info(`Created directory: ${dir}`);
      }
    }
  }

  setupMiddleware() {
    this.app.use(express.json());
    this.app.use((req, res, next) => {
      logger.info(`${req.method} ${req.path} from ${req.ip}`);
      next();
    });
  }

  // Bearer token 认证中间件（AGENT_AUTH_TOKEN 为空则跳过）
  authMiddleware() {
    return (req, res, next) => {
      if (!this.config.authToken) return next();
      const auth = req.headers['authorization'] || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (token !== this.config.authToken) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      next();
    };
  }

  setupRoutes() {
    this.app.get('/health', (req, res) => {
      res.json({
        status: 'ok',
        activeSessions: this.sessionManager.getActiveSessionCount(),
        activeProcesses: this.claudeManager.getActiveProcessCount(),
      });
    });

    this.app.post('/agent/chat', this.authMiddleware(), (req, res) => {
      this.handleChat(req, res);
    });
  }

  handleChat(req, res) {
    const { session_id, message, trace_id } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message is required' });
    }
    if (!trace_id || typeof trace_id !== 'string' || !trace_id.trim()) {
      return res.status(400).json({ error: 'trace_id is required' });
    }
    if (this.sessionManager.getActiveSessionCount() >= this.config.maxConcurrentSessions) {
      logger.warn('Max concurrent sessions reached');
      return res.status(503).json({ error: 'Server busy, please retry later' });
    }

    const session = this.sessionManager.getOrCreateSession(session_id);
    logger.info(`[${trace_id}] chat session=${session.sessionId} message=${message.trim().substring(0, 80)}`);

    // SSE 响应头
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Session-Id', session.sessionId);
    res.setHeader('X-Trace-Id', trace_id);
    res.flushHeaders();

    // 心跳：Claude 进程启动和工具调用期间可能长时间无输出，每 2 秒发注释行保持连接
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, 2000);

    const sendEvent = (event, data) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const finish = () => {
      clearInterval(heartbeat);
      res.end();
    };

    const task = () => new Promise((resolve) => {
      session.isProcessing = true;
      let finalResult = null;

      const handlers = {
        onText:    (content) => sendEvent('text', { content }),
        onToolUse: (name)    => sendEvent('tool_use', { name }),
        onResult:  (result)  => { finalResult = result; },
        onDone: () => {
          // done 里带最终答复（来自 CLI 的 result 字段），
          // 之前的 text 事件是过程叙述，平台以 done.result 为准
          const doneData = finalResult !== null ? { result: finalResult } : {};
          sendEvent('done', doneData);
          session.isProcessing = false;
          finish();
          resolve();
        },
        onError: (msg) => {
          sendEvent('error', { message: msg });
          session.isProcessing = false;
          finish();
          resolve();
        },
      };

      this.claudeManager.handleMessage(session, message.trim(), handlers, trace_id)
        .catch((err) => {
          logger.error(`handleMessage error for session ${session.sessionId}: ${err.message}`);
          handlers.onError(err.message);
        });
    });

    // 客户端真正断连时 kill 进程（res.close 在响应正常结束时不会触发 writableEnded=false 的分支）
    res.on('close', () => {
      if (res.writableEnded) return;
      clearInterval(heartbeat);
      logger.info(`Client disconnected for session ${session.sessionId}`);
      this.claudeManager.killSession(session.sessionId);
    });

    if (session.isProcessing) {
      logger.info(`Session ${session.sessionId} busy, queueing message`);
      session.queue.push(() => task().then(() => this.drainQueue(session)));
    } else {
      task().then(() => this.drainQueue(session)).catch((err) => {
        logger.error(`Task error: ${err.message}`);
      });
    }
  }

  drainQueue(session) {
    if (session.queue.length > 0) {
      session.queue.shift()();
    }
  }

  start() {
    this.sessionManager.start();

    const server = this.app.listen(this.config.port, () => {
      logger.info(`Claude Agent started on port ${this.config.port}`);
    });

    const shutdown = () => {
      logger.info('Shutting down...');
      this.claudeManager.cleanup();
      this.sessionManager.stop();
      server.close(() => {
        logger.info('Server closed');
        process.exit(0);
      });
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
}

new ClaudeAgentServer().start();
