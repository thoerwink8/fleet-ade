import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

import "~/index.css";

import {
  ThreadDetailsZone,
  ThreadDetailsZoneNote,
  ThreadDetailsZoneRow,
} from "./ThreadDetailsZone";

function Zones({ width }: { width: number }) {
  return (
    <div style={{ width }} data-testid="column">
      <ThreadDetailsZone id="changes" title="更改" titleAside="+12 -3">
        <ThreadDetailsZoneRow
          icon={<span />}
          label="ThreadDetailsChangesWithAVeryLongName.tsx"
          value="+270 -0"
          onClick={() => undefined}
        />
        <ThreadDetailsZoneNote>这个会话还没有改文件</ThreadDetailsZoneNote>
      </ThreadDetailsZone>
      <ThreadDetailsZone id="machine" title="电脑与工作树">
        <ThreadDetailsZoneRow icon={<span />} label="电脑" value="本机" />
      </ThreadDetailsZone>
    </div>
  );
}

it.each([208, 278, 390])(
  "keeps the zone rows at their heights and inside the column at %ipx",
  async (width) => {
    await using _screen = await render(<Zones width={width} />);
    const column = page.getByTestId("column").element() as HTMLElement;
    const title = column.querySelector(".ade-details-zone__title")!;
    expect(getComputedStyle(title).fontSize).toBe("14px");
    expect(getComputedStyle(title).fontWeight).toBe("500");
    expect(title.parentElement!.getBoundingClientRect().height).toBe(32);

    const action = column.querySelector(".ade-details-row--action")!;
    expect(action.getBoundingClientRect().height).toBe(32);
    expect(action.scrollWidth).toBeLessThanOrEqual(action.clientWidth);
    const plain = column.querySelector(".ade-details-row:not(.ade-details-row--action)")!;
    expect(plain.getBoundingClientRect().height).toBe(24);
    // A long file name is cut with an ellipsis, not allowed to push the value out of the column.
    const label = action.querySelector(".ade-details-row__label")!;
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    expect(column.scrollWidth).toBeLessThanOrEqual(width);
    expect(
      getComputedStyle(column.querySelector("[data-thread-details-zone]")!).borderBottomWidth,
    ).toBe("1px");
  },
);

it("hides a zone whose body renders nothing", async () => {
  await using _screen = await render(
    <ThreadDetailsZone id="machine" title="电脑与工作树">
      {null}
    </ThreadDetailsZone>,
  );
  const zone = document.querySelector("[data-thread-details-zone]")!;
  expect(getComputedStyle(zone).display).toBe("none");
});

it("lets a folded file list grow past nine rows without a scrollbar, and scrolls only once expanded", async () => {
  function List({ expanded, count }: { expanded: boolean; count: number }) {
    return (
      <div style={{ width: 278 }}>
        <div data-testid="files" data-changed-files {...(expanded ? { "data-expanded": "" } : {})}>
          {Array.from({ length: count }, (_, index) => (
            <ThreadDetailsZoneRow
              key={index}
              icon={<span />}
              label="same-name.ts"
              className="ade-details-row--two"
              onClick={() => undefined}
            />
          ))}
        </div>
      </div>
    );
  }
  const folded = await render(<List expanded={false} count={8} />);
  const foldedList = page.getByTestId("files").element() as HTMLElement;
  expect(foldedList.scrollHeight).toBeGreaterThan(288);
  expect(foldedList.clientHeight).toBe(foldedList.scrollHeight);
  expect(getComputedStyle(foldedList).overflowY).toBe("visible");
  await folded.unmount();

  await using _expanded = await render(<List expanded count={30} />);
  const list = page.getByTestId("files").element() as HTMLElement;
  expect(getComputedStyle(list).maxHeight).toBe("288px");
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
});
