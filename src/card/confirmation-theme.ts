import { CARD_THEMES, type CardTheme } from '../config/card-theme';

const STATUS_COLORS = new Set(['red', 'orange', 'green', 'grey']);

export function themeConfirmationCard(card: unknown, theme: CardTheme): object {
  if (!isObject(card) || card.schema !== '2.0'
    || !isObject(card.body) || !Array.isArray(card.body.elements)) {
    throw new Error('expected a CardKit 2.0 card with body.elements');
  }
  const header = card.header;
  if (!isObject(header) || !isObject(header.title)) {
    throw new Error('expected a confirmation card header with a title');
  }
  if (typeof header.template === 'string' && STATUS_COLORS.has(header.template)) return card;
  return { ...card, header: { ...header, template: CARD_THEMES[theme].header } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
