// Capture the actual guest UI with a local guest role fixture. No live account or dashboard data.
// node scripts/demo/guest.mjs <output.png>
import { chromium } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const output = process.argv[2];
if (!output) throw new Error("Provide a PNG destination");
const root = fileURLToPath(new URL("../../compute-fleet/", import.meta.url));
const fleet = createRequire(new URL("../../compute-fleet/package.json", import.meta.url));
const { createServer } = await import(pathToFileURL(fleet.resolve("vite")).href);
const server = await createServer({ root, server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 620 } });
  let available = true;
  await page.route("**/*", route => {
    const url = route.request().url();
    if (url === origin + "api/me") return route.fulfill({ json: { role: "guest" } });
    if (url === origin + "download/compute-give.exe" && route.request().method() === "HEAD") {
      return route.fulfill({ status: available ? 200 : 404, contentType: "application/octet-stream" });
    }
    if (!url.startsWith(origin) || url.startsWith(origin + "api/")) return route.abort();
    return route.continue();
  });
  await page.goto(origin);
  const view = page.getByRole("button", { name: /View live fleet/ });
  await view.waitFor();
  await page.getByRole("link", { name: /Download Compute Give/ }).waitFor();
  await page.screenshot({ path: output, fullPage: true });
  await view.click();
  await page.getByText(/Code from/i).first().waitFor();
  available = false;
  await page.reload();
  await page.getByText(/hasn’t published/).waitFor();
  if (await page.locator("a[download]").count()) throw new Error("Missing download still linked");
  await page.getByRole("button", { name: /Use a Give code/ }).click();
  await page.getByLabel(/Give code from/).waitFor();
  console.log("Verified published and missing app states, viewing and Give forms");
} finally {
  await browser?.close();
  await server.close();
}
