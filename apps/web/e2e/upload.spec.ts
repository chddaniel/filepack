import { expect, test } from "@playwright/test";

test("uploads through the Next handler and returns a stable file ID", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator('input[type="file"]').setInputFiles({
    name: "browser-proof.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Filepack browser proof"),
  });
  await page.getByRole("button", { name: "Upload", exact: true }).click();

  const stableId = page.getByTestId("stable-file-id");
  await expect(stableId).toContainText("Stable file ID:");
  await expect(stableId.locator("strong")).not.toHaveText("");
  await expect(page.getByText("completed", { exact: true })).toBeVisible();
});
