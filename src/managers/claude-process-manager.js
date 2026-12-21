const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');

/**
 * Claude 进程管理器
 * 每个请求 spawn 一个 Claude CLI 进程，解析 stream-json 输出并通过回调推送事件
 */
class ClaudeProcessManager {
  constructor(sessionManager, config = {}) {
    this.sessionManager = sessionManager;
    this.config = config;
    this.activeProcesses = new Map(); // sessionId -> ChildProcess
  }

  /**
   * 处理单条消息：spawn Claude 进程，把流式事件交给 handlers 回调
   * handlers: { onText(content), onToolUse(name), onDone(), onError(message) }
   */
  async handleMessage(session, message, handlers, traceId) {
    const { sessionId } = session;
    const claudeSessionId = this.sessionManager.getClaudeSessionId(sessionId);
    const traceTag = traceId ? `[${traceId}] ` : '';

    const claudePath = this.config.claudeCliPath || 'claude';
    const args = [
      '--print',
      '--output-format=stream-json',
      '--verbose',
      '--dangerously-skip-permissions'
    ];

    // 有已绑定的 claude 会话则 resume，否则预生成 session-id（init 事件会回填真实 ID）
    if (claudeSessionId) {
      args.push('--resume', claudeSessionId);
    } else {
      args.push('--session-id', crypto.randomUUID());
    }

    const mcpConfigPath = '/app/mcp-config.json';
    args.push('--mcp-config', mcpConfigPath);

    if (this.config.thinkingEffort) {
      args.push('--effort', this.config.thinkingEffort);
    }

    logger.info(`${traceTag}Spawning Claude process for session ${sessionId} (claude: ${claudeSessionId || 'new'})`);

    const claudeProcess = spawn(claudePath, args, {
      cwd: session.workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLAUDE_API_KEY: this.config.claudeApiKey,
        HOME: '/app/claude-home'
      }
    });

    this.activeProcesses.set(sessionId, claudeProcess);

    let outputBuffer = '';
    let idleTimer = null;
    const idleTimeout = this.config.claudeIdleTimeout || 120000;

    const resetIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        logger.warn(`Claude process idle timeout for session ${sessionId}, killing`);
        try {
          claudeProcess.kill('SIGKILL');
        } catch (error) {
          logger.error(`Error killing process for session ${sessionId}: ${error.message}`);
        }
      }, idleTimeout);
    };
    resetIdleTimer();

    const finish = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      this.activeProcesses.delete(sessionId);
    };

    claudeProcess.stdout.on('data', (data) => {
      resetIdleTimer();
      outputBuffer += data.toString();
      const lines = outputBuffer.split('\n');
      outputBuffer = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) {
          try {
            this.handleStreamJson(sessionId, JSON.parse(line), handlers);
          } catch (error) {
            logger.error(`Error parsing stream-json: ${error.message}`);
          }
        }
      }
    });

    claudeProcess.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) {
        logger.error(`${traceTag}Claude stderr (${sessionId}): ${msg}`);
      }
    });

    claudeProcess.on('error', (error) => {
      finish();
      handlers.onError(error.message);
    });

    claudeProcess.on('exit', (code) => {
      logger.info(`${traceTag}Claude process exited for session ${sessionId} (code: ${code})`);
      // flush 进程退出时 outputBuffer 里可能还有最后一行（无尾部换行）
      if (outputBuffer.trim()) {
        try {
          this.handleStreamJson(sessionId, JSON.parse(outputBuffer), handlers);
        } catch (error) {
          logger.error(`${traceTag}Error parsing remaining buffer for session ${sessionId}: ${error.message}`);
        }
        outputBuffer = '';
      }
      finish();
      handlers.onDone();
    });

    claudeProcess.stdin.write(message + '\n');
    claudeProcess.stdin.end();
  }

  handleStreamJson(sessionId, jsonObj, handlers) {
    const { type, subtype } = jsonObj;

    if (type === 'system' && subtype === 'init') {
      // init 事件的 session_id 即 claude 会话 ID，回填供后续 --resume
      this.sessionManager.setClaudeSessionId(sessionId, jsonObj.session_id);
      return;
    }

    if (type === 'assistant') {
      const content = jsonObj.message?.content;
      if (content && Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'text' && block.text) {
            handlers.onText(block.text);
          } else if (block.type === 'tool_use' && block.name) {
            handlers.onToolUse(block.name);
          }
        }
      }
      return;
    }

    if (type === 'error') {
      handlers.onError(jsonObj.message || 'Unknown Claude error');
    }
  }

  /**
   * 客户端断连时终止进程
   */
  killSession(sessionId) {
    const proc = this.activeProcesses.get(sessionId);
    if (proc) {
      logger.warn(`Killing Claude process for session ${sessionId} (client disconnected)`);
      try {
        proc.kill('SIGTERM');
        setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch (e) { /* already exited */ }
        }, 2000);
      } catch (error) {
        logger.error(`Error killing process: ${error.message}`);
      }
      this.activeProcesses.delete(sessionId);
    }
  }

  getActiveProcessCount() {
    return this.activeProcesses.size;
  }

  cleanup() {
    for (const [sessionId, proc] of this.activeProcesses.entries()) {
      try {
        proc.kill('SIGTERM');
      } catch (error) {
        logger.error(`Error terminating process for session ${sessionId}`);
      }
    }
    this.activeProcesses.clear();
    logger.info('Claude Process Manager cleaned up');
  }
}

module.exports = ClaudeProcessManager;
