#!/bin/bash

# Claude Agent Docker 启动脚本
#
# 用法：
#   ./docker/app_start.sh <角色> <镜像标签> <宿主机端口>
#
# 示例：
#   ./docker/app_start.sh teamleader v1 3001
#   ./docker/app_start.sh network    v1 3002
#
# 一份镜像，按角色挂不同的 mcp-config.json 和 skills：
#   roles/<角色>/mcp-config.json  → 覆盖容器内 /app/mcp-config.json
#   roles/<角色>/skills/          → 挂载到 /app/claude-home/.claude/skills（只读）
#
# 每个角色独立命名容器（claude_agent_teamleader / claude_agent_network 等），
# 互不干扰，可以在同一台机器上同时跑。
#
# 环境变量（可在启动前 export）：
#   DOCKER_NETWORK        Docker 网络名，默认 netops
#   HOST_BIND             监听地址，默认 127.0.0.1
#   CLAUDE_AGENT_DATA_DIR 数据目录根，默认当前目录

set -e

ROLE="${1:-teamleader}"
IMAGE_TAG="${2:-v1}"
HOST_PORT="${3:-3001}"

IMAGE_NAME="claude_agent"
CONTAINER_NAME="claude_agent_${ROLE}"
CONTAINER_PORT="3000"
HOST_BIND="${HOST_BIND:-127.0.0.1}"
DOCKER_NETWORK="${DOCKER_NETWORK:-netops}"

# 数据目录：日志和工作区按角色隔离
DATA_BASE_DIR="${CLAUDE_AGENT_DATA_DIR:-$(pwd)}"
LOGS_DIR="${DATA_BASE_DIR}/data/${ROLE}/logs"
WORKSPACE_DIR="${DATA_BASE_DIR}/data/${ROLE}/workspace"

# 角色配置目录
ROLE_DIR="$(cd "$(dirname "$0")/.." && pwd)/roles/${ROLE}"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

cd "$(dirname "$0")/.."

echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}  Claude Agent 启动：${ROLE}${NC}"
echo -e "${GREEN}========================================${NC}"
echo ""
echo -e "${YELLOW}角色:${NC}       ${ROLE}"
echo -e "${YELLOW}容器名称:${NC}   ${CONTAINER_NAME}"
echo -e "${YELLOW}镜像:${NC}       ${IMAGE_NAME}:${IMAGE_TAG}"
echo -e "${YELLOW}端口映射:${NC}   ${HOST_BIND}:${HOST_PORT}:${CONTAINER_PORT}"
echo -e "${YELLOW}网络:${NC}       ${DOCKER_NETWORK}"
echo -e "${YELLOW}角色配置:${NC}   ${ROLE_DIR}"
echo ""

# 检查镜像
if ! docker images | grep -q "${IMAGE_NAME}.*${IMAGE_TAG}"; then
    echo -e "${RED}错误：镜像 ${IMAGE_NAME}:${IMAGE_TAG} 不存在，请先运行 ./docker/app_build.sh${NC}"
    exit 1
fi

# 检查 .env
if [ ! -f ".env" ]; then
    echo -e "${RED}错误：.env 文件不存在${NC}"
    echo -e "${YELLOW}请先执行：cp .env.example .env 并填写 CLAUDE_API_KEY${NC}"
    exit 1
fi

# 检查角色配置目录
if [ ! -d "${ROLE_DIR}" ]; then
    echo -e "${RED}错误：角色配置目录 roles/${ROLE}/ 不存在${NC}"
    echo -e "${YELLOW}可用角色：$(ls roles/ 2>/dev/null | tr '\n' ' ')${NC}"
    exit 1
fi

# 检查 mcp-config.json
if [ ! -f "${ROLE_DIR}/mcp-config.json" ]; then
    echo -e "${RED}错误：roles/${ROLE}/mcp-config.json 不存在${NC}"
    exit 1
fi

# 创建数据目录
mkdir -p "${LOGS_DIR}" "${WORKSPACE_DIR}"
chmod 777 "${LOGS_DIR}" "${WORKSPACE_DIR}"
echo -e "${GREEN}✓${NC} 日志目录: ${LOGS_DIR}"
echo -e "${GREEN}✓${NC} 工作区:   ${WORKSPACE_DIR}"
echo ""

# 确保 Docker 网络存在
if ! docker network inspect "${DOCKER_NETWORK}" >/dev/null 2>&1; then
    docker network create "${DOCKER_NETWORK}"
    echo -e "${GREEN}✓${NC} 创建网络: ${DOCKER_NETWORK}"
fi

# 清理同名旧容器
if docker ps -a --format '{{.Names}}' | grep -q "^${CONTAINER_NAME}$"; then
    echo -e "${YELLOW}停止旧容器 ${CONTAINER_NAME}...${NC}"
    docker stop "${CONTAINER_NAME}" 2>/dev/null || true
    docker rm "${CONTAINER_NAME}" 2>/dev/null || true
fi

# 组装 skills 挂载：角色 skills 存在时挂角色的，否则挂默认的 skills/
if [ -d "${ROLE_DIR}/skills" ] && [ "$(ls -A "${ROLE_DIR}/skills" 2>/dev/null)" ]; then
    SKILLS_MOUNT="${ROLE_DIR}/skills"
    echo -e "${GREEN}✓${NC} skills:    roles/${ROLE}/skills/"
else
    SKILLS_MOUNT="$(pwd)/skills"
    echo -e "${YELLOW}  skills:    roles/${ROLE}/skills/ 为空，使用默认 skills/（如需角色专属 skill 请放入角色目录）${NC}"
fi

echo ""
echo -e "${GREEN}启动容器...${NC}"

docker run -d \
    --name "${CONTAINER_NAME}" \
    --network "${DOCKER_NETWORK}" \
    -p "${HOST_BIND}:${HOST_PORT}:${CONTAINER_PORT}" \
    --env-file .env \
    -e NODE_ENV=production \
    -e AGENT_ROLE="${ROLE}" \
    -v "${LOGS_DIR}:/app/logs" \
    -v "${WORKSPACE_DIR}:/app/workspace" \
    -v "${SKILLS_MOUNT}:/app/claude-home/.claude/skills:ro" \
    -v "${ROLE_DIR}/mcp-config.json:/app/mcp-config.json:ro" \
    --restart unless-stopped \
    --health-cmd="node -e \"require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})\"" \
    --health-interval=30s \
    --health-timeout=10s \
    --health-retries=3 \
    "${IMAGE_NAME}:${IMAGE_TAG}"

echo ""
echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}  启动成功：${ROLE}${NC}"
echo -e "${GREEN}========================================${NC}"
echo ""
docker ps --filter "name=${CONTAINER_NAME}" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
echo ""
echo -e "${YELLOW}服务地址:${NC}  http://${HOST_BIND}:${HOST_PORT}"
echo -e "${YELLOW}健康检查:${NC} http://${HOST_BIND}:${HOST_PORT}/health"
echo ""
echo -e "${YELLOW}常用命令:${NC}"
echo -e "  日志:   docker logs -f ${CONTAINER_NAME}"
echo -e "  进入:   docker exec -it ${CONTAINER_NAME} sh"
echo -e "  停止:   docker stop ${CONTAINER_NAME}"
echo ""

sleep 2
docker logs --tail 15 "${CONTAINER_NAME}"
