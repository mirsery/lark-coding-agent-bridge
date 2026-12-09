export const CARD_THEMES = {
  classic: { label: '经典紫', header: 'purple', accent: 'blue' },
  blue: { label: '清爽蓝', header: 'blue', accent: 'blue' },
  turquoise: { label: '青绿', header: 'turquoise', accent: 'turquoise' },
} as const;

export type CardTheme = keyof typeof CARD_THEMES;

export function isCardTheme(value: unknown): value is CardTheme {
  return typeof value === 'string' && Object.hasOwn(CARD_THEMES, value);
}

export function getCardTheme(value: unknown): CardTheme {
  return isCardTheme(value) ? value : 'classic';
}
