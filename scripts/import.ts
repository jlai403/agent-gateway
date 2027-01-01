#!/usr/bin/env bun

import { configFiles, readConfigDocument } from "../src/config";

const DEFAULT_ADMIN_URL = "http://127.0.0.1:8090";

async function main(): Promise<void> {
  const inputPath = Bun.argv[2] ?? process.env.GATEWAY_CONFIG;
  if (!inputPath) {
    console.error("usage: bun run import <path>");
    process.exit(2);
  }
  const files = configFiles(inputPath);
  if (files.length === 0) {
    console.error(`no agent config files found in ${inputPath}`);
    process.exit(2);
  }
  const agents = files.flatMap((file) => {
    const document = readConfigDocument(file);
    return Array.isArray(document) ? document : [document];
  });

  const base = (process.env.GATEWAY_ADMIN_URL ?? DEFAULT_ADMIN_URL).replace(/\/$/, "");
  const res = await fetch(`${base}/admin/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agents }),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`import failed (${res.status}): ${text}`);
    process.exit(1);
  }
  console.log(text);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
