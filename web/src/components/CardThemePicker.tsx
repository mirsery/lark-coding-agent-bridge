import React from "react";
import { CARD_THEMES, isCardTheme, type CardTheme } from "../../../src/config/card-theme";

export function CardThemePicker({ value, onChange }: {
  value: CardTheme;
  onChange: (theme: CardTheme) => void;
}) {
  const group = React.useId();

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">卡片主题</legend>
      <div className="grid grid-cols-3 gap-2">
        {Object.keys(CARD_THEMES).filter(isCardTheme).map((theme) => (
          <label key={theme} className="min-w-0 cursor-pointer">
            <input
              className="peer sr-only"
              type="radio"
              name={group}
              checked={value === theme}
              value={theme}
              onChange={() => onChange(theme)}
            />
            <span className="block rounded-xl border border-border p-1.5 transition-colors hover:bg-muted peer-checked:border-primary peer-checked:bg-primary/8 peer-focus-visible:ring-2 peer-focus-visible:ring-ring sm:p-2">
              <span
                aria-hidden="true"
                className="block overflow-hidden rounded-md border border-border bg-background"
                data-header={CARD_THEMES[theme].header}
                data-accent={CARD_THEMES[theme].accent}
              >
                <span className="card-theme-preview-header block truncate px-2 py-1 text-[10px] font-semibold">
                  回复卡片
                </span>
                <span className="block space-y-1.5 px-2 py-2">
                  <span className="block h-1 w-3/4 rounded-full bg-muted-foreground/25" />
                  <span className="card-theme-preview-accent block h-3 rounded-sm border" />
                </span>
              </span>
              <span className="mt-1.5 block text-center text-xs font-medium">{CARD_THEMES[theme].label}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">点击缩略图预览，保存后应用到交互回复和已接入的待确认卡片。</p>
    </fieldset>
  );
}
