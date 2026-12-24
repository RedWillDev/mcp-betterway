import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";

test(
  "Chromium dashboard login, catalog search, policies, activity and review/approval workflow",
  { timeout: 60_000 },
  async () => {
    const cfg = parseConfig(
      JSON.parse(
        readFileSync(
          new URL("../config.example.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    cfg.profiles.developer.tokenEnv = "DEV_TOKEN";
    cfg.http.adminTokenEnv = "ADMIN_TOKEN";
    const dev = "D".repeat(32),
      admin = "A".repeat(32),
      runtime = new Runtime(cfg, true);
    await runtime.start();
    const http = await serveHttp(
        runtime,
        new TokenAuth(cfg, { DEV_TOKEN: dev, ADMIN_TOKEN: admin }),
        0,
      ),
      base = `http://127.0.0.1:${http.port}`;
    const browser = await chromium.launch();
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      for(let i=0;i<51;i++)runtime.audit.record({profile:"developer",toolId:"beta:echo",outcome:"ok",durationMs:1});
      await runtime
        .gateway("developer")
        .callTool("alpha:echo", { text: "dashboard" });
      const text = '<img src=x onerror="window.xss=true">';
      await assert.rejects(
        runtime.gateway("developer").callTool("alpha:write_note", { text }),
        { code: "APPROVAL_REQUIRED" },
      );
      await page.goto(`${base}/admin`);
      await page.locator("#token").fill(dev);
      await page.getByRole("button", { name: "Se connecter" }).click();
      await page
        .locator("#login-error")
        .filter({ hasText: "non autorisé" })
        .waitFor();
      await page.locator("#token").fill(admin);
      await page.getByRole("button", { name: "Se connecter" }).click();
      await page.locator("#app").waitFor({ state: "visible" });
      assert.ok(
        await page
          .locator("#overview")
          .getByText("Santé des serveurs")
          .isVisible(),
      );
      if (process.env.BETTERWAY_DASHBOARD_SCREENSHOT)
        await page.screenshot({
          path: process.env.BETTERWAY_DASHBOARD_SCREENSHOT,
          fullPage: true,
        });
      await page.locator('[data-tab="catalog"]').click();
      await page
        .locator("#catalog-table")
        .getByText("alpha:echo", { exact: true })
        .waitFor();
      await page.locator("#query").fill("beta");
      await page.getByRole("button", { name: "Rechercher" }).click();
      await page
        .locator("#catalog-table")
        .getByText("beta:echo", { exact: true })
        .waitFor();
      await page.waitForFunction(
        () =>
          !document
            .querySelector("#catalog-table")
            ?.textContent?.includes("alpha:echo"),
      );
      await page.locator('[data-tab="policies"]').click();
      assert.ok(
        await page
          .locator("#policies")
          .getByText("Profils et droits")
          .isVisible(),
      );
      await page
        .locator("#policy-table")
        .getByText("alpha:echo", { exact: true })
        .waitFor();
      await page.locator("#policy-profile").selectOption("researcher");
      await page
        .locator("#policy-table tr")
        .filter({ hasText: "beta:echo" })
        .getByText("Accordé", { exact: true })
        .waitFor();
      await page.locator('[data-tab="activity"]').click();
      await page.getByRole("button",{name:"Plus anciens"}).click();
      await page.locator("#activity").getByText("Historique conservé").waitFor();
      await page.getByRole("button",{name:"Plus récents"}).click();
      await page.locator("#activity").getByText("Historique récent").waitFor();
      assert.ok(
        await page
          .locator("#activity")
          .getByText("Historique récent")
          .isVisible(),
      );
      await page.locator('[data-tab="approvals"]').click();
      await page.getByText("Examiner les arguments", { exact: true }).click();
      assert.ok(
        (await page.locator(".approval-details").textContent())?.includes(
          "onerror",
        ),
      );
      assert.equal(await page.locator("img").count(), 0);
      assert.equal(
        await page.evaluate(() =>
          Boolean((window as unknown as { xss?: boolean }).xss),
        ),
        false,
      );
      await page
        .getByRole("button", { name: "Approuver", exact: true })
        .click();
      await page
        .locator("#approvals")
        .getByText("approved", { exact: true })
        .waitFor();
      assert.ok(
        await runtime
          .gateway("developer")
          .callTool("alpha:write_note", { text }),
      );
      assert.deepEqual(
        await page.evaluate(() => [
          localStorage.length,
          sessionStorage.length,
          document.cookie,
        ]),
        [0, 0, ""],
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-tab="overview"]').click();
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        ),
      );
      await page.getByRole("button", { name: "Déconnexion" }).click();
      assert.ok(await page.locator("#auth").isVisible());
      assert.equal(await page.locator("#token").inputValue(), "");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await http.close();
      await runtime.close();
    }
  },
);
