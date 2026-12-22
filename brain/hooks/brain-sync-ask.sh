#!/bin/sh
# Stop 钩子：会话写了记忆时，弹窗问要不要推回大脑仓库（默认不推，10 秒不选按不推处理）。
# 弹窗和同步都在后台跑，不拖慢这一轮结束。bridge 里跑的会话跳过：bridge 自己每 30 分钟同步知识库。
payload=$(cat)
[ -n "${LARK_CHANNEL_PROFILE:-}" ] && exit 0
(printf '%s' "$payload" | "$(dirname "$0")/../bin/brain" sync --hook >/dev/null 2>&1 &)
exit 0
