import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";

function narrowContainer() {
  const container = document.createElement("div");
  container.style.width = "358px";
  document.body.append(container);
  return container;
}

describe("SettingsRow below the side-by-side width", () => {
  it("keeps a switch on the right of the title with the description under it", async () => {
    const container = narrowContainer();
    await using _screen = await render(
      <SettingsRow
        title="Notification sound"
        description="Play a sound when a turn finishes, so you notice without looking at the screen."
        control={<Switch aria-label="sound" />}
      />,
      { container },
    );
    const title = container.querySelector("h3")!.getBoundingClientRect();
    const description = container.querySelector("p")!.getBoundingClientRect();
    const toggle = container.querySelector("[data-slot=switch]")!.getBoundingClientRect();
    const row = container.querySelector("[data-slot=settings-row]")!.getBoundingClientRect();

    expect(toggle.right).toBeLessThanOrEqual(row.right);
    expect(toggle.left).toBeGreaterThan(row.left + row.width / 2);
    expect(toggle.top).toBeLessThan(title.bottom);
    expect(description.top).toBeGreaterThanOrEqual(title.bottom);
    expect(description.right).toBeLessThanOrEqual(toggle.left);
  });

  it("still puts a non-switch control under the description", async () => {
    const container = narrowContainer();
    await using _screen = await render(
      <SettingsRow
        title="Sort"
        description="How projects are ordered."
        control={<select aria-label="sort" />}
      />,
      { container },
    );
    const description = container.querySelector("p")!.getBoundingClientRect();
    const field = container.querySelector("select")!.getBoundingClientRect();
    expect(field.top).toBeGreaterThanOrEqual(description.bottom);
  });
});
