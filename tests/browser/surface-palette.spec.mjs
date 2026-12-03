import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import {
  chooseColorMode,
  closeSettings,
  openSettings,
  selectSettingsSection,
} from "./navigation.mjs";

test.use({ historyCounts: { alpha: 12, beta: 1 }, video: "on" });

// A palette change must not replace the conversation or discard a draft.
// Screenshots are review evidence, not pixel or computed-style assertions.
test("surface palette changes preserve a conversation draft and restore independently of mode and accent", async ({
  page,
  app,
}, testInfo) => {
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.fill("An unsent draft stays here while the palette changes.");
  const settings = async () => {
    await openSettings(page);
    await selectSettingsSection(page, "Appearance");
  };
  const palette = page.getByRole("combobox", {
    name: "Surface palette",
    exact: true,
  });
  const choosePalette = async (label) => {
    await palette.click();
    await page.getByRole("option", { name: label, exact: true }).click();
  };

  await settings();
  await expect(palette).toHaveText("Neutral");
  await chooseColorMode(page, "Dark");
  await page
    .getByRole("button", { name: "Honey accent color", exact: true })
    .click();
  await closeSettings(page);
  await page.screenshot({ path: testInfo.outputPath("neutral-dark.png") });

  await settings();
  await choosePalette("Desert");
  await expect(palette).toHaveText("Desert");
  await page.screenshot({ path: testInfo.outputPath("desert-settings.png") });
  await closeSettings(page);
  await expect(composer).toHaveText(
    "An unsent draft stays here while the palette changes.",
  );
  await page.screenshot({ path: testInfo.outputPath("desert-dark.png") });

  await page.reload();
  await expect(composer).toHaveText(
    "An unsent draft stays here while the palette changes.",
  );
  await settings();
  await expect(palette).toHaveText("Desert");
  await expect(
    page.getByRole("combobox", { name: "Mode", exact: true }),
  ).toHaveText("Dark");
  await expect(
    page.getByRole("button", { name: "Honey accent color", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await chooseColorMode(page, "Light");
  await closeSettings(page);
  await page.screenshot({ path: testInfo.outputPath("desert-light.png") });

  await page.setViewportSize({ width: 440, height: 900 });
  await expect(composer).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("desert-light-narrow.png"),
  });
  await settings();
  await expect(palette).toHaveText("Desert");
  await page.screenshot({
    path: testInfo.outputPath("desert-settings-narrow.png"),
  });
  await choosePalette("Neutral");
  await expect(
    page.getByRole("combobox", { name: "Mode", exact: true }),
  ).toHaveText("Light");
  await expect(
    page.getByRole("button", { name: "Honey accent color", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await closeSettings(page);
  await expect(composer).toHaveText(
    "An unsent draft stays here while the palette changes.",
  );
});
