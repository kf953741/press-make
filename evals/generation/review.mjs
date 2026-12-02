// Generate an offline, blind comparison from two verified runs of the same creator request.
import { randomInt } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { before: {type: "string"}, after: {type: "string"}, out: {type: "string"} } });
if (!values.before || !values.after || !values.out) throw new Error("Pass --before <run> --after <run> --out <new directory>.");
const sides = await Promise.all([values.before, values.after].map(async dir => ({
  dir, report: JSON.parse(await readFile(path.join(dir, "report.json"), "utf8")),
})));
const [old, next] = sides.map(side => side.report);
if (old.case.id !== next.case.id || old.case.prompt !== next.case.prompt || old.case.watchFor !== next.case.watchFor) {
  throw new Error("The creator request and predeclared acceptance criterion must match.");
}
const escape = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const shuffled = randomInt(2) === 1 ? sides.reverse() : sides;
const cards = [];
for (const [index, {dir, report}] of shuffled.entries()) {
  const evidence = report.evidence;
  let frames = "";
  if (report.status === "playable" && evidence?.promotable && evidence.artifactDigestHex === report.artifact) {
    const cas = await realpath(path.join(dir, "game/.pressmake/cas"));
    const evRoot = await realpath(path.join(cas, "evidence"));
    for (const view of ["desktop", "mobile"]) for (const phase of ["playing", "action"]) {
      const file = (phase === "playing" && evidence.contactSheetPaths.find(p => path.basename(p).endsWith(view + "-before-input.png"))) ||
        evidence.contactSheetPaths.find(p => path.basename(p).endsWith(view + "-" + phase + ".png"));
      if (!file) continue;
      const src = await realpath(path.resolve(cas, file));
      if (!src.startsWith(evRoot + path.sep)) throw new Error("Frame outside run evidence.");
      const png = await readFile(src);
      frames += '<figure><figcaption>' + (view === "desktop" ? "桌面" : "触屏") + " · " +
        (phase === "playing" ? "操作前" : "操作后") + '</figcaption><img alt="" src="data:image/png;base64,' +
        png.toString("base64") + '"></figure>';
    }
  }
  cards.push('<section><h2>版本 ' + (index === 0 ? "A" : "B") + '</h2>' + (frames || '<p>本次生成未交付可核验的试玩画面。</p>') + '</section>');
}
const out = path.resolve(values.out);
await mkdir(out);
const page = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>原创游戏画面盲评</title><style>body{font:17px system-ui;margin:2vw auto;max-width:1600px;padding:1rem;color:#202028;background:#faf9f6}main{display:grid;grid-template-columns:1fr 1fr;gap:1rem}section{min-width:0}figure{margin:1rem 0}img{width:100%;max-height:600px;object-fit:contain;background:#efefed}figcaption{margin-bottom:.3rem}button{font:inherit;margin:.3rem;padding:.45rem}textarea{display:block;width:min(90%,650px);min-height:3em}output{display:block} @media(max-width:760px){main{grid-template-columns:1fr}}</style>' +
  '<h1>原创游戏画面盲评</h1><p>' + escape(old.case.prompt) + '</p><p>请从画面判断：' + escape(old.case.watchFor) + '</p>' +
  '<main>' + cards.join("") + '</main><p>结合题意、构图、可读性和操作结果选择。手感与声音需另行试玩。</p>' +
  '<label>决定你选择的具体画面或问题<textarea id="reason"></textarea></label>' +
  ['A','B','相近','都低于交付标准','证据不足'].map(x => '<button type="button">' + x + '</button>').join("") +
  '<output></output><script>for(const b of document.querySelectorAll("button"))b.onclick=()=>{const rating={choice:b.textContent,reason:document.querySelector("textarea").value};document.querySelector("output").textContent=JSON.stringify(rating);const a=document.createElement("a");a.download="rating.json";a.href=URL.createObjectURL(new Blob([JSON.stringify(rating,null,2)],{type:"application/json"}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};</script></html>';
await writeFile(path.join(out, "review.html"), page);
await writeFile(path.join(out, "key.json"), JSON.stringify(Object.fromEntries(shuffled.map((s,i) => [i ? "B" : "A", path.resolve(s.dir)])), null, 2));
console.log(path.join(out, "review.html"));
