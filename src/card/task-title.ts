const PREFIX = '[[CARD_TITLE';
const TITLE_LINE = /^[ \t]*\[\[CARD_TITLE[:：]([^\r\n]*?)\]\][ \t]*\r?(?:\n|$)/gm;
const TITLE_LENGTH = 36;

export const CARD_TITLE_INSTRUCTION =
  '本轮用飞书卡片回复。用用户的语言概括当前事情，标题简短具体，结合上下文理解「继续」等追问。' +
  '在第一段可见输出的开头单独写一行 `[[CARD_TITLE: 当前事情的主题]]`，下一行照常输出。' +
  '如果主题后来才明确，可以在最终回答开头补这一行。标题只写事情，省略人名、凭证和原始消息全文。' +
  '这行只用于卡片标题。整轮只输出 `[[NO_REPLY]]` 时省略标题。';

/** A title is carried on its own line in agent output, never in the reply body. */
export function readCardTitle(content: string, streaming = false): { text: string; title?: string } {
  let title: string | undefined;
  let text = content.replace(TITLE_LINE, (_line, raw: string) => {
    const clean = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
    const chars = [...clean];
    if (chars.length > 0) {
      title = chars.length <= TITLE_LENGTH ? clean : `${chars.slice(0, TITLE_LENGTH - 1).join('')}…`;
    }
    return '';
  });
  const lineStart = text.lastIndexOf('\n') + 1;
  const tail = text.slice(lineStart).replace(/^[ \t]*/, '');
  const unfinishedTitle = /^\[\[CARD_TITLE[:：](?!.*\]\])/.test(tail);
  const partialPrefix = PREFIX.startsWith(tail) && (streaming || tail.startsWith('[[CARD_'));
  if (unfinishedTitle || partialPrefix) text = text.slice(0, lineStart);
  return { text, title };
}
