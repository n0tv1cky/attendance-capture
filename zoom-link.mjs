#!/usr/bin/env node
// Term 2's Zoom needs registration: the shared /meeting/register/ page asks
// for name + email every time and never opens the app. Registering once
// gives a personal join link (/w/<id>?tk=...), which does.
//   node zoom-link.mjs set    save the join link that's on the clipboard
//   node zoom-link.mjs open   open the class straight in the Zoom app
// The link is personal (anyone with it joins as you): it goes only into the
// gitignored config.local.json and is never printed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { toZoommtgUri } from "./lib/zoomMeeting.mjs";

const file = new URL("./config.local.json", import.meta.url).pathname;
const config = JSON.parse(fs.readFileSync(file, "utf8"));
const cmd = process.argv[2];
try {
  if (cmd === "set") {
    const link = execFileSync("pbpaste").toString().trim();
    let url = null;
    try { url = new URL(link); } catch { /* reported below */ }
    const isZoom = url && url.protocol === "https:" && (url.hostname === "zoom.us" || url.hostname.endsWith(".zoom.us"));
    if (!isZoom || !/^\/(j|w)\/\d+/.test(url.pathname)) throw new Error("The clipboard doesn't hold a Zoom join link (https://...zoom.us/w/<numbers>?tk=...). The /meeting/register/ page isn't one.");
    toZoommtgUri(link);
    config.zoom = { ...config.zoom, meetingLink: link };
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    console.log(`Saved${url.searchParams.get("tk") ? "" : " (no personal tk token in it -- Zoom may still ask you to register)"}.`);
  } else if (cmd === "open") {
    execFileSync("open", [toZoommtgUri(config.zoom.meetingLink)]);
  } else {
    throw new Error("Usage: node zoom-link.mjs set | open");
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
