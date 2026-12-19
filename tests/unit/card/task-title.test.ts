import { describe, expect, it } from 'vitest';
import { renderCard } from '../../../src/card/run-renderer.js';
import { initialState, reduce, stripControlMarkers } from '../../../src/card/run-state.js';
import { readCardTitle } from '../../../src/card/task-title.js';

describe('ordinary reply card topic (IM-07)', () => {
  it('keeps the fallback until it gets a complete title and strips the metadata from the body', () => {
    const options = { meta: { title: '任务回复' } };
    const partial = reduce(initialState, { type: 'text', delta: '[[CARD_TITLE: 卡片主' });
    const waiting = stripControlMarkers(partial);
    expect(waiting.blocks).toEqual([]);
    const stopped = reduce(partial, { type: 'done', terminationReason: 'interrupted' });
    expect(stripControlMarkers(stopped).blocks).toEqual([]);
    expect(renderCard(waiting, options)).toMatchObject({ header: { title: { content: '任务回复' } } });

    const complete = reduce(partial, { type: 'text', delta: '题]]\n正文' });
    const card = renderCard(stripControlMarkers(complete), options);
    expect(card).toMatchObject({ header: { title: { content: '卡片主题' } } });
    expect(JSON.stringify(card)).toContain('正文');
    expect(JSON.stringify(card)).not.toContain('[[CARD_TITLE');
  });

  it('keeps only the latest nonempty title and limits it by Unicode character', () => {
    const topic = '📌'.repeat(40);
    const parsed = readCardTitle(`[[CARD_TITLE: 初始主题]]\n[[CARD_TITLE： ${topic} ]]\n[[CARD_TITLE: ]]\n正文`);
    expect(parsed).toEqual({ text: '正文', title: `${'📌'.repeat(35)}…` });
  });

  it('still suppresses a no-reply answer when the agent also sends a title', () => {
    const state = reduce(initialState, { type: 'final_text', content: '[[CARD_TITLE: 定时任务]]\n[[NO_REPLY]]' });
    expect(stripControlMarkers(state).finalText).toBeUndefined();
  });
});
