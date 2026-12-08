// Task 1 (Plan 3): the twelve-route IA table — SPEC-UIUX §2. No other routes:
// an unknown URL renders the not-found screen. Stubs only — no API, no fork.
import { test, expect } from "@playwright/test";
import { globSync } from "node:fs";

const routes: Array<[string, string]> = [
  ["/", "One transaction delegates. Every order after that walks the rope — leverage, market allowlist, daily loss."],
  ["/connect", "Connect or paste"],
  ["/account/new", "Create trader account"],
  ["/setup/rope", "Setup — rope"],
  ["/setup/limits", "Setup — limits"],
  ["/setup/confirm", "Before you arm"],
  ["/armed", "Armed"],
  ["/activity", "Activity"],
  ["/activity/evt-demo-1", "Event detail"],
  ["/agents", "Agent allowlist"],
  ["/replay", "Replay"],
];

for (const [path, heading] of routes) {
  test(`renders ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
  });
}

test("the route table is closed: no other page routes exist", async () => {
  const pages = globSync("app/**/page.tsx").sort();
  expect(pages).toEqual(
    routes
      .map(([p]) =>
        p === "/"
          ? "app/page.tsx"
          : p.endsWith("/activity/evt-demo-1")
            ? "app/activity/[id]/page.tsx"
            : `app${p}/page.tsx`,
      )
      .sort(),
  );
});

test("status line is present with fork and beta chips", async ({ page }) => {
  await page.goto("/");
  const status = page.getByRole("status");
  await expect(status).toContainText("Fork · mainnet-fork data");
  await expect(status).toContainText("Beta · unaudited");
  await expect(status).toContainText("Stream");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("link", { name: "Replay" })).toHaveAttribute("href", "/replay");
  const gh = page.getByRole("link", { name: "belay on GitHub" }).first();
  await expect(gh).toHaveAttribute("href", "https://github.com/RECTOR-LABS/belay");
  await expect(gh).toHaveAttribute("rel", /noopener/);
  await page.goto("/replay");
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
  const footer = page.getByRole("contentinfo");
  await expect(footer).toContainText("Built on Phoenix by Ellipsis Labs. Rise SDK (MIT). Market data: Phoenix public API.");
  await expect(footer).toContainText("UI: shadcn/ui · Radix · Tailwind CSS. Charts: lightweight-charts.");
  await expect(footer).toContainText("License: none — all rights reserved.");
  await expect(footer).toContainText("4 of 7 gate artifacts green");
});

test("unknown route renders the 404 screen", async ({ page }) => {
  const response = await page.goto("/nope");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Page not found",
  );
});
