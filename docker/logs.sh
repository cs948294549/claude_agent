#!/bin/bash

# 查看 Claude Agent 日志

CONTAINER_NAME="claude_agent"
LINES="${1:-50}"

docker logs -f --tail "${LINES}" "${CONTAINER_NAME}"
