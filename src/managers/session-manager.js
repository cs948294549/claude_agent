const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');

/**
 * Session 管理器
 * 维护 session_id → claude 会话与工作目录的映射，支持 TTL 清理与同 session 队列化
 */
class SessionManager {
  constructor(config) {
    this.sessions = new Map(); // sessionId -> session 对象
    this.config = config;
    this.cleanupInterval = null;
  }

  start() {
    this.cleanupInterval = setInterval(() => {
      this.cleanupIdleSessions();
    }, 5 * 60 * 1000);
    logger.info('SessionManager started');
  }

  stop() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    for (const [sessionId] of this.sessions.entries()) {
      this.destroySession(sessionId);
    }
    logger.info('SessionManager stopped');
  }

  /**
   * 获取或创建 session。
   * 客户端不传 session_id 时生成新 ID；传了且存在则复用，不存在也新建（容错）。
   */
  getOrCreateSession(sessionId, meta = {}) {
    if (sessionId && this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId);
      session.lastActivityAt = Date.now();
      return session;
    }

    const newSessionId = sessionId || crypto.randomUUID();
    const workingDir = path.join(
      this.config.workspaceBasePath || '/app/workspace',
      newSessionId
    );

    if (!fs.existsSync(workingDir)) {
      fs.mkdirSync(workingDir, { recursive: true });
    }

    const session = {
      sessionId: newSessionId,
      claudeSessionId: null, // 首个 Claude 进程 init 后回填
      workingDir,
      queue: [],             // 同 session 串行队列
      isProcessing: false,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      metadata: meta
    };

    this.sessions.set(newSessionId, session);
    logger.info(`Session created: ${newSessionId}`);
    return session;
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId);
  }

  updateSessionActivity(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastActivityAt = Date.now();
    }
  }

  setClaudeSessionId(sessionId, claudeSessionId) {
    const session = this.sessions.get(sessionId);
    if (session && !session.claudeSessionId) {
      session.claudeSessionId = claudeSessionId;
      logger.debug(`Session ${sessionId} bound to claude session ${claudeSessionId}`);
    }
  }

  getClaudeSessionId(sessionId) {
    const session = this.sessions.get(sessionId);
    return session ? session.claudeSessionId : null;
  }

  cleanupIdleSessions() {
    const now = Date.now();
    const timeout = this.config.sessionTimeout || 30 * 60 * 1000;

    const toRemove = [];
    for (const [sessionId, session] of this.sessions.entries()) {
      if (now - session.lastActivityAt > timeout) {
        toRemove.push(sessionId);
      }
    }

    for (const sessionId of toRemove) {
      this.destroySession(sessionId);
    }

    if (toRemove.length > 0) {
      logger.info(`Cleaned up ${toRemove.length} idle sessions`);
    }
  }

  destroySession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.sessions.delete(sessionId);
    logger.info(`Session destroyed: ${sessionId}`);
  }

  getActiveSessionCount() {
    return this.sessions.size;
  }
}

module.exports = SessionManager;
