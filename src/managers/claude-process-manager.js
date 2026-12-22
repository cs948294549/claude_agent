const { spawn } = require('child_process');
const crypto = require('crypto');
const logger = require('../utils/logger');

/**
 * Claude 进程管理器
 * 每个请求 spawn 一个 Claude CLI 进程，解析 stream-json 输出，通过回调推送事件
 * handlers: { onText(content), onToolUse(name), onDone(), onError(message) }
 */
class ClaudeProcessManager {
  constructor(sessionManager, config = {}) {
    this.sessionManager = sessionManager;
    this.config = config;
    this.activeProcesses = new Map(); // sessionId -> ChildProcess
  }

  handleMessage(session, message, handlers, traceId) {
    return new Promise((resolve) => {
      const { sessionId } = session;
      const claudeSessionId = this.sessionManager.getClaudeSessionId(sessionId);
      const traceTag = traceId ? `[${traceId}] ` : '';
      const claudePath = this.config.claudeCliPath || 'claude';

      const args = [
        '--print',
        '--output-format=stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
      ];

      if (claudeSessionId) {
        args.push('--resume', claudeSessionId);
      } else {
        args.push('--session-id', crypto.randomUUID());
      }

      args.push('--mcp-config', process.env.MCP_CONFIG_PATH || '/app/mcp-config.json');

      const systemPromptFile = process.env.SYSTEM_PROMPT_FILE
        || '/app/claude-home/.claude/skills/role.md';
      const fs = require('fs');
      if (fs.existsSync(systemPromptFile)) {
        args.push('--system-prompt-file', systemPromptFile);
        logger.info(`${traceTag}Using system prompt: ${systemPromptFile}`);
      } else {
        logger.warn(`${traceTag}System prompt file not found: ${systemPromptFile}`);
      }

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
          HOME: process.env.CLAUDE_HOME || '/app/claude-home',
        },
      });

      this.activeProcesses.set(sessionId, claudeProcess);

      let outputBuffer = '';
      const idleTimeout = this.config.claudeIdleTimeout || 120000;
      let idleTimer = setTimeout(() => {
        logger.warn(`Claude process idle timeout for session ${sessionId}, killing`);
        try { claudeProcess.kill('SIGKILL'); } catch (e) { /* already exited */ }
      }, idleTimeout);

      const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          logger.warn(`Claude process idle timeout for session ${sessionId}, killing`);
          try { claudeProcess.kill('SIGKILL'); } catch (e) { /* already exited */ }
        }, idleTimeout);
      };

      const finish = () => {
        clearTimeout(idleTimer);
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
            } catch (err) {
              logger.error(`Error parsing stream-json: ${err.message}`);
            }
          }
        }
      });

      claudeProcess.stderr.on('data', (data) => {
        const msg = data.toString().trim();
        if (msg) logger.error(`${traceTag}Claude stderr (${sessionId}): ${msg}`);
      });

      claudeProcess.on('error', (error) => {
        finish();
        handlers.onError(error.message);
        resolve();
      });

      claudeProcess.on('exit', (code) => {
        logger.info(`${traceTag}Claude process exited for session ${sessionId} (code: ${code})`);
        // 进程退出时最后一行可能没有尾部换行，flush buffer
        if (outputBuffer.trim()) {
          try {
            this.handleStreamJson(sessionId, JSON.parse(outputBuffer), handlers);
          } catch (err) {
            logger.error(`${traceTag}Error parsing remaining buffer: ${err.message}`);
          }
        }
        finish();
        handlers.onDone();
        resolve();
      });

      claudeProcess.stdin.write(message + '\n');
      claudeProcess.stdin.end();
    });
  }

  handleStreamJson(sessionId, jsonObj, handlers) {
    const { type, subtype } = jsonObj;

    if (type === 'system' && subtype === 'init') {
      // init 事件携带 claude 会话 ID，回填供后续 --resume
      this.sessionManager.setClaudeSessionId(sessionId, jsonObj.session_id);
      return;
    }

    if (type === 'assistant') {
      for (const block of jsonObj.message?.content || []) {
        if (block.type === 'text' && block.text) {
          handlers.onText(block.text);
        } else if (block.type === 'tool_use' && block.name) {
          handlers.onToolUse(block.name);
        }
      }
      return;
    }

    if (type === 'result') {
      // 最终答复：中间 assistant 消息的 text 是过程叙述（"我先加载工具..."），
      // result 字段才是这一轮的最终结论，消费者（平台）以它为准
      handlers.onResult(typeof jsonObj.result === 'string' ? jsonObj.result : '');
      return;
    }

    if (type === 'error') {
      handlers.onError(jsonObj.message || 'Unknown Claude error');
    }
  }

  // 客户端断连时终止进程
  killSession(sessionId) {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) return;
    logger.warn(`Killing Claude process for session ${sessionId} (client disconnected)`);
    try {
      proc.kill('SIGTERM');
      setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (e) { /* already exited */ }
      }, 2000);
    } catch (err) {
      logger.error(`Error killing process: ${err.message}`);
    }
    this.activeProcesses.delete(sessionId);
  }

  getActiveProcessCount() {
    return this.activeProcesses.size;
  }

  cleanup() {
    for (const [sessionId, proc] of this.activeProcesses.entries()) {
      try { proc.kill('SIGTERM'); } catch (err) {
        logger.error(`Error terminating process for session ${sessionId}`);
      }
    }
    this.activeProcesses.clear();
    logger.info('Claude Process Manager cleaned up');
  }
}

module.exports = ClaudeProcessManager;
