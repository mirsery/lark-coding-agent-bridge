import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CardThemePicker } from '../../../web/src/components/CardThemePicker';

describe('CARD-06 Web card theme previews', () => {
  it('renders a named radio and its card preview for each theme', () => {
    const html = renderToStaticMarkup(createElement(CardThemePicker, { value: 'classic', onChange: () => {} }));
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    for (const label of ['经典紫', '清爽蓝', '青绿']) expect(html).toContain(label);
    expect(html).toContain('data-header="purple" data-accent="blue"');
    expect(html).toContain('data-header="blue" data-accent="blue"');
    expect(html).toContain('data-header="turquoise" data-accent="turquoise"');
  });

  it('reflects the current selection without changing the other previews', () => {
    const html = renderToStaticMarkup(createElement(CardThemePicker, { value: 'turquoise', onChange: () => {} }));
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toMatch(/<input\b[^>]*checked=""[^>]*value="turquoise"/);
  });
});
