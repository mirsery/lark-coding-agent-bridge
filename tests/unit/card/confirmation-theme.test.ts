import { describe, expect, it } from 'vitest';
import { themeConfirmationCard } from '../../../src/card/confirmation-theme';

describe('CARD-03 confirmation card theme', () => {
  const value = { __bridge_cb: true, bridge_token: 'test-token', choice: 'confirm' };
  const card = {
    schema: '2.0',
    header: { template: 'blue', title: { tag: 'plain_text', content: '请确认 · 方案' } },
    body: {
      elements: [{
        tag: 'form',
        name: 'decision',
        elements: [{ tag: 'button', behaviors: [{ type: 'callback', value }] }],
      }],
    },
  };

  it('only changes the header template and preserves the custom content and callback', () => {
    expect(themeConfirmationCard(card, 'turquoise')).toEqual({
      ...card,
      header: { ...card.header, template: 'turquoise' },
    });
    expect(card.header.template).toBe('blue');
  });

  it.each(['red', 'orange', 'green', 'grey'])('preserves the status color %s', (template) => {
    const result = { ...card, header: { ...card.header, template } };
    expect(themeConfirmationCard(result, 'turquoise')).toEqual(result);
  });

  it('rejects unsupported or incomplete cards', () => {
    expect(() => themeConfirmationCard({ ...card, schema: '1.0' }, 'blue')).toThrow(/CardKit 2\.0/);
    expect(() => themeConfirmationCard({ ...card, header: {} }, 'blue')).toThrow(/header/);
  });
});
