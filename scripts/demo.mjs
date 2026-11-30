import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export async function createDemo(port = 0) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const files = {
      "/": "ui/panel.html",
      "/panel.html": "ui/panel.html",
      "/panel.css": "ui/panel.css",
      "/panel.mjs": "ui/panel.mjs",
      "/owner-preparation-error.mjs": "ui/owner-preparation-error.mjs",
      "/demo-adapter.mjs": "scripts/demo-adapter.mjs",
    };
    if (!files[path]) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      let content = await readFile(files[path], "utf8");
      if (path === "/" || path === "/panel.html")
        content = content.replace(
          '<script type="module" src="panel.mjs">',
          '<script type="module" src="demo-adapter.mjs"></script><script type="module" src="panel.mjs">',
        );
      res.writeHead(200, {
        "content-type": path.endsWith(".mjs")
          ? "text/javascript"
          : path.endsWith(".css")
            ? "text/css"
            : "text/html",
        "cache-control": "no-store",
      });
      res.end(content);
    } catch {
      res.writeHead(500);
      res.end("Demo unavailable");
    }
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((r) => {
        server.close(r);
        server.closeIdleConnections();
      }),
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const demo = await createDemo(Number(process.env.CINGCING_DEMO_PORT) || 4173);
  console.log(`Local demo (no live connections): ${demo.url}`);
}
