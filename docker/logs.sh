#!/bin/bash

# 查看 Claude Agent 日志
# 用法: ./docker/logs.sh [角色] [行数]
# 示例: ./docker/logs.sh teamleader 100

ROLE="${1:-teamleader}"
LINES="${2:-50}"
CONTAINER_NAME="claude_agent_${ROLE}"

docker logs -f --tail "${LINES}" "${CONTAINER_NAME}"
