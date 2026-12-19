#!/bin/bash

# Claude Agent Docker 构建脚本

set -e

IMAGE_NAME="claude_agent"
IMAGE_TAG="${1:-v1}"
DOCKERFILE_PATH="Dockerfile"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}  Claude Agent Docker 镜像构建${NC}"
echo -e "${GREEN}========================================${NC}"
echo ""
echo -e "${YELLOW}镜像名称:${NC} ${IMAGE_NAME}:${IMAGE_TAG}"
echo ""

cd "$(dirname "$0")/.."

if [ ! -f "${DOCKERFILE_PATH}" ]; then
    echo -e "${RED}错误: Dockerfile 不存在${NC}"
    exit 1
fi

echo -e "${YELLOW}检查必要文件...${NC}"
for file in "package.json" "mcp-config.json" ".env"; do
    if [ ! -f "$file" ]; then
        echo -e "${RED}警告: $file 不存在${NC}"
    else
        echo -e "${GREEN}✓${NC} $file"
    fi
done
echo ""

echo -e "${GREEN}开始构建镜像...${NC}"
echo ""

docker build \
    --no-cache \
    --pull \
    -f "${DOCKERFILE_PATH}" \
    -t "${IMAGE_NAME}:${IMAGE_TAG}" \
    -t "${IMAGE_NAME}:latest" \
    .

if [ $? -eq 0 ]; then
    echo ""
    echo -e "${GREEN}构建成功!${NC}"
    echo ""
    docker images | grep "${IMAGE_NAME}" | head -2
    echo ""
    echo -e "${YELLOW}启动容器:${NC} ${GREEN}./docker/app_start.sh${NC}"
else
    echo -e "${RED}构建失败!${NC}"
    exit 1
fi
