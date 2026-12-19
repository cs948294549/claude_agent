FROM node:20-alpine

# 设置 Alpine 镜像源（使用阿里云镜像）
RUN sed -i 's/dl-cdn.alpinelinux.org/mirrors.aliyun.com/g' /etc/apk/repositories

# 设置时区为东八区
ENV TZ=Asia/Shanghai

# 安装必要的系统依赖（含时区包），一次 apk update 避免重复拉索引
RUN apk update && apk add --no-cache \
    tzdata \
    bash \
    curl \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone \
    && rm -rf /var/cache/apk/*

# 创建应用目录
WORKDIR /app

# 复制 package.json 和 package-lock.json
COPY package*.json ./

# 安装 Node.js 依赖
RUN npm ci --only=production

# 安装 Claude CLI
RUN npm install -g @anthropic-ai/claude-code

# 复制应用代码
COPY . .

# Claude 禁止 root 使用 --dangerously-skip-permissions，改用非 root 用户运行
RUN addgroup -S claude && adduser -S claude -G claude \
    && mkdir -p /app/claude-home/.claude/skills /app/workspace /app/logs \
    && chown -R claude:claude /app/claude-home /app/workspace /app/logs
USER claude

# 设置环境变量
ENV NODE_ENV=production \
    PORT=3000 \
    WORKSPACE_BASE_PATH=/app/workspace \
    MCP_CONFIG_PATH=/app/mcp-config.json

# 暴露端口
EXPOSE 3000

# 健康检查
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

# 启动应用
CMD ["npm", "start"]
