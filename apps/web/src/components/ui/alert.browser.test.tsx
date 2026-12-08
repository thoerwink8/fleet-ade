import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./alert";

describe("Alert", () => {
  it.each(["error", "warning", "info", "success"] as const)(
    "renders its default %s marker and slots without a React key warning",
    async (variant) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await using screen = await render(
          <Alert variant={variant}>
            <AlertTitle>Title</AlertTitle>
            <AlertDescription>Description</AlertDescription>
            <AlertAction>
              <button type="button">Retry</button>
            </AlertAction>
          </Alert>,
        );
        await expect.element(screen.getByText("Description")).toBeVisible();
        expect(screen.container.querySelector(".mk svg")).not.toBeNull();
        expect(error).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    },
  );
});
