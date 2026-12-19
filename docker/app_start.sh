#!/bin/bash

# Claude Agent Docker 启动脚本

set -e

CONTAINER_NAME="claude_agent"
IMAGE_NAME="claude_agent"
IMAGE_TAG="${1:-v1}"
HOST_PORT="${2:-3001}"
CONTAINER_PORT="3000"
HOST_BIND="${CLAUDE_AGENT_BIND:-127.0.0.1}"
DOCKER_NETWORK="${DOCKER_NETWORK:-netops}"

DATA_BASE_DIR="${CLAUDE_AGENT_DATA_DIR:-$(pwd)}"
LOGS_DIR="${DATA_BASE_DIR}/logs"
WORKSPACE_DIR="${DATA_BASE_DIR}/workspace"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}  Claude Agent Docker 容器启动${NC}"
echo -e "${GREEN}========================================${NC}"
echo ""
echo -e "${YELLOW}容器名称:${NC} ${CONTAINER_NAME}"
echo -e "${YELLOW}镜像:${NC} ${IMAGE_NAME}:${IMAGE_TAG}"
echo -e "${YELLOW}端口映射:${NC} ${HOST_BIND}:${HOST_PORT}:${CONTAINER_PORT}"
echo -e "${YELLOW}Docker 网络:${NC} ${DOCKER_NETWORK}"
echo ""

cd "$(dirname "$0")/.."

if ! docker images | grep -q "${IMAGE_NAME}.*${IMAGE_TAG}"; then
    echo -e "${RED}错误: 镜像 ${IMAGE_NAME}:${IMAGE_TAG} 不存在${NC}"
    echo -e "${YELLOW}请先运行:${NC} ./docker/app_build.sh"
    exit 1
fi

if docker ps -a | grep -q "${CONTAINER_NAME}"; then
    echo -e "${YELLOW}发现已存在的容器，正在停止并删除...${NC}"
    docker stop "${CONTAINER_NAME}" 2>/dev/null || true
    docker rm "${CONTAINER_NAME}" 2>/dev/null || true
    echo -e "${GREEN}✓${NC} 旧容器已清理"
    echo ""
fi

if ! docker network inspect "${DOCKER_NETWORK}" >/dev/null 2>&1; then
    echo -e "${YELLOW}Docker 网络 ${DOCKER_NETWORK} 不存在，正在创建...${NC}"
    docker network create "${DOCKER_NETWORK}"
    echo -e "${GREEN}✓${NC} 网络已创建: ${DOCKER_NETWORK}"
    echo ""
fi

echo -e "${YELLOW}创建数据目录...${NC}"
mkdir -p "${LOGS_DIR}"
mkdir -p "${WORKSPACE_DIR}"
chmod 777 "${LOGS_DIR}" "${WORKSPACE_DIR}"
echo -e "${GREEN}✓${NC} 日志目录: ${LOGS_DIR}"
echo -e "${GREEN}✓${NC} 工作区目录: ${WORKSPACE_DIR}"
echo ""

if [ ! -f ".env" ]; then
    echo -e "${RED}警告: .env 文件不存在，容器将使用默认环境变量${NC}"
    echo ""
fi

echo -e "${GREEN}启动容器...${NC}"
echo ""

docker run -d \
    --name "${CONTAINER_NAME}" \
    --network "${DOCKER_NETWORK}" \
    -p "${HOST_BIND}:${HOST_PORT}:${CONTAINER_PORT}" \
    --env-file .env \
    -e NODE_ENV=production \
    -v "${LOGS_DIR}:/app/logs" \
    -v "${WORKSPACE_DIR}:/app/workspace" \
    -v "$(pwd)/skills:/app/claude-home/.claude/skills:ro" \
    -v "$(pwd)/mcp-config.json:/app/mcp-config.json:ro" \
    --restart unless-stopped \
    --health-cmd="node -e \"require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})\"" \
    --health-interval=30s \
    --health-timeout=10s \
    --health-retries=3 \
    "${IMAGE_NAME}:${IMAGE_TAG}"

if [ $? -eq 0 ]; then
    echo ""
    echo -e "${GREEN}========================================${NC}"
    echo -e "${GREEN}  容器启动成功!${NC}"
    echo -e "${GREEN}========================================${NC}"
    echo ""
    docker ps | grep "${CONTAINER_NAME}"
    echo ""
    echo -e "${YELLOW}服务信息:${NC}"
    echo -e "  健康检查: ${GREEN}http://localhost:${HOST_PORT}/health${NC}"
    echo -e "  对话接口: ${GREEN}POST http://localhost:${HOST_PORT}/agent/chat${NC}"
    echo ""
    echo -e "${YELLOW}常用命令:${NC}"
    echo -e "  查看日志:   ${GREEN}./docker/logs.sh${NC}"
    echo -e "  停止容器:   ${GREEN}docker stop ${CONTAINER_NAME}${NC}"
    echo -e "  进入容器:   ${GREEN}docker exec -it ${CONTAINER_NAME} sh${NC}"
    echo ""

    echo -e "${YELLOW}等待服务启动...${NC}"
    sleep 3
    docker logs --tail 20 "${CONTAINER_NAME}"
else
    echo -e "${RED}容器启动失败!${NC}"
    exit 1
fi
