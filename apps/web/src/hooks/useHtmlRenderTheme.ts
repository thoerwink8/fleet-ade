import { htmlRenderTheme } from "@t3tools/shared/htmlRender";

import { getStandardThemeColors, themeColorToHex } from "../themePalette";
import { useTheme } from "./useTheme";

export function useHtmlRenderTheme() {
  const { resolvedTheme } = useTheme();
  const colors = getStandardThemeColors(resolvedTheme);
  return htmlRenderTheme(
    Object.fromEntries(
      Object.entries(colors).map(([role, color]) => [role, themeColorToHex(color) ?? color]),
    ) as typeof colors,
    resolvedTheme,
  );
}
