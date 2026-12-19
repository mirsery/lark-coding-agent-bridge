export type CurrentTurnRecommendation = 'low' | 'medium' | 'high' | 'follow-up';

const COMPLEX_REQUEST = /排查|诊断|故障|根因|修复|改代码|改动代码|实现功能|方案设计|设计方案|出方案|架构|重构|代码审查|\b(?:debug|diagnose|root cause|refactor|implement|code review|incident)\b/iu;
const QUESTION = /^(?:请问[，,\s]*)?(?:什么是|什么叫|.+是什么意思[？?。]?$|怎么理解|解释一下|介绍一下|what is\b|what does\b|define\b|explain\b)/iu;
const STATUS_LOOKUP = /^(?:请|帮我)?(?:查一下|查下|看一下|看下|查一查)\s*(?:这个\s*)?(?:PR\b|Jira\b|工单|任务单|构建|流水线)[^？?\n]{0,45}(?:状态|进度|合并了吗|成功了吗|过了吗)[？?。]?$/iu;
const TEXT_ONLY_REQUEST = /^(?:(?:用)?(?:中文|英文)(?:回复|回答)|(?:把)?(?:文字|文案|回复|回答)(?:再)?(?:压缩|精简|简短)(?:一点|一下)?|(?:给我|帮我写)(?:个|一段)?[^，。\n]{0,20}(?:中文|英文)回复)[\s。！!，,]*$/iu;
const CONTEXT_REFERENCE = /^(?:(?:麻烦|请|帮我)?(?:看一下|看下|查一下|查下|看看|分析一下|解释一下)\s*)?(?:这个|那个|这条|那条|上面|刚才|之前)/u;
const FOLLOW_UP = /^(?:继续(?:吧|做|查|处理|往下)?|接着(?:做|查)?|按(?:刚才|上面|之前)(?:的)?(?:做|来|改)?|就按这个(?:做|来)?|continue|go ahead|carry on)[\s。！!，,]*$/iu;
const ACKNOWLEDGEMENT = /^(?:收到|了解|明白了?|谢谢(?:你)?|辛苦了|thanks|thank you|got it)[\s。！!.]*$/iu;

/** A local recommendation. Leave unrecognised requests on the existing effort path. */
export function recommendCurrentTurnEffort(
  messages: readonly string[],
  needsContext: boolean,
): CurrentTurnRecommendation | undefined {
  const texts = messages.map((text) => text.trim());
  if (texts.length === 0) return undefined;
  if (texts.some((text) => COMPLEX_REQUEST.test(text))) return 'high';
  if (texts.every((text) => FOLLOW_UP.test(text))) return 'follow-up';
  if (needsContext) return undefined;
  if (texts.every((text) => ACKNOWLEDGEMENT.test(text))) return 'low';
  if (texts.every((text) =>
    TEXT_ONLY_REQUEST.test(text) ||
    STATUS_LOOKUP.test(text) ||
    (text.length <= 100 && !/[\n;；\p{N}]/u.test(text) && !CONTEXT_REFERENCE.test(text) && QUESTION.test(text))
  )) return 'medium';
  return undefined;
}
