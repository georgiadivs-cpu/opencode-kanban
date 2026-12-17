import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

export default defineConfig({
  plugins: [
    solid(),
    {
      name: "kanban-popout-inline",
      enforce: "post",
      generateBundle(_options, bundle) {
        let js = ""
        let css = ""
        for (const [fileName, item] of Object.entries(bundle)) {
          if (item.type === "chunk") js += item.code
          else if (fileName.endsWith(".css")) css += String(item.source)
        }
        for (const fileName of Object.keys(bundle)) delete bundle[fileName]
        const safeJs = js.replace(/<\/script/gi, "<\\/script")
        this.emitFile({
          type: "asset",
          fileName: "index.html",
          source: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Kanban</title>
<style>${css}</style>
</head>
<body>
<div id="root"></div>
<script>${safeJs}</script>
</body>
</html>`,
        })
        this.emitFile({
          type: "asset",
          fileName: "preload.cjs",
          source: readFileSync(fileURLToPath(new URL("./src/popout/preload.cjs", import.meta.url)), "utf8"),
        })
      },
    },
  ],
  build: {
    outDir: "dist/popout",
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: fileURLToPath(new URL("./src/popout/main.tsx", import.meta.url)),
      formats: ["iife"],
      name: "KanbanPopoutUI",
      fileName: () => "popout.js",
    },
  },
})
