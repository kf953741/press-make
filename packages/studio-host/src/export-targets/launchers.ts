import type { ZipFileInput } from "../zip-export.js";

const SAFE_ENTRY_HTML_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export interface DoubleClickLauncherOptions {
  title: string;
  entryHtml?: string;
  portHint?: number;
}

export function sanitizeLauncherTitle(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "PressMake Game";
}

export function escapePosixSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function sanitizeWindowsBatchText(value: string): string {
  const cleaned = value
    .replace(/[\x00-\x1f\x7f%!^&|<>()"`;,=\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "PressMake Game";
}

function validateEntryHtml(entryHtml: string | undefined): string {
  const rel = (entryHtml ?? "index.html").trim();
  if (!SAFE_ENTRY_HTML_RE.test(rel) || rel.split("/").some((s) => s === "." || s === "..")) {
    throw new Error(`Invalid launcher entryHtml path: ${entryHtml}`);
  }
  return rel;
}

function validatePortHint(portHint: number | undefined): number {
  const port = portHint ?? 4173;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Launcher portHint must be an integer between 1024 and 65535 (received ${port})`);
  }
  return port;
}

function buildPosixNodeServerJs(): string {
  return (
    'const http=require("http"),fs=require("fs"),path=require("path");' +
    'const root=path.resolve(process.argv[1]),hint=Number(process.argv[2])||4173,portFile=process.argv[3];' +
    'const mime={".html":"text/html;charset=utf-8",".js":"text/javascript;charset=utf-8",".mjs":"text/javascript;charset=utf-8",".css":"text/css;charset=utf-8",".json":"application/json",".png":"image/png",".jpg":"image/jpeg",".svg":"image/svg+xml",".webp":"image/webp",".wav":"audio/wav",".mp3":"audio/mpeg",".ogg":"audio/ogg",".wasm":"application/wasm",".glb":"model/gltf-binary"};' +
    'const srv=http.createServer((req,res)=>{let clean;try{clean=decodeURIComponent((req.url||"/").split("?")[0]);}catch{res.writeHead(400);res.end("Bad Request");return;}if(clean.includes("\\x00")){res.writeHead(400);res.end("Bad Request");return;}const rel=clean.replace(/^\\/+/,"");const full=path.resolve(root,rel||"index.html");if(!(full===root||full.startsWith(root+path.sep))){res.writeHead(403);res.end("Forbidden");return;}fs.readFile(full,(err,buf)=>{if(err){res.writeHead(404);res.end("Not found");return;}res.writeHead(200,{"Content-Type":mime[path.extname(full).toLowerCase()]||"application/octet-stream"});res.end(buf);});});' +
    'let retried=false;' +
    'srv.on("error",(e)=>{if(e&&e.code==="EADDRINUSE"&&!retried){retried=true;srv.listen(0,"127.0.0.1");}else{process.exit(1);}});' +
    'srv.on("listening",()=>{const p=String(srv.address().port);if(portFile)fs.writeFileSync(portFile,p);console.log(p);});' +
    'srv.listen(hint,"127.0.0.1");'
  );
}

function buildWindowsNodeServerJs(): string {
  return (
    "const http=require('http'),fs=require('fs'),path=require('path'),cp=require('child_process');" +
    "const root=path.resolve(process.cwd()),hint=Number(process.env.PORT)||4173,entry=process.env.ENTRY||'index.html';" +
    "const mime={'.html':'text/html;charset=utf-8','.js':'text/javascript;charset=utf-8','.mjs':'text/javascript;charset=utf-8','.css':'text/css;charset=utf-8','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.webp':'image/webp','.wav':'audio/wav','.mp3':'audio/mpeg','.ogg':'audio/ogg','.wasm':'application/wasm','.glb':'model/gltf-binary'};" +
    "const srv=http.createServer((req,res)=>{let clean;try{clean=decodeURIComponent((req.url||'/').split('?')[0]);}catch{res.writeHead(400);res.end('Bad Request');return;}if(clean.includes('\\x00')){res.writeHead(400);res.end('Bad Request');return;}const rel=clean.replace(/^\\/+/, '');const full=path.resolve(root,rel||'index.html');if(!(full===root||full.startsWith(root+path.sep))){res.writeHead(403);res.end('Forbidden');return;}fs.readFile(full,(err,buf)=>{if(err){res.writeHead(404);res.end('Not found');return;}res.writeHead(200,{'Content-Type':mime[path.extname(full).toLowerCase()]||'application/octet-stream'});res.end(buf);});});" +
    "let retried=false;" +
    "srv.on('error',(e)=>{if(e&&e.code==='EADDRINUSE'&&!retried){retried=true;srv.listen(0,'127.0.0.1');}else{process.exit(1);}});" +
    "srv.on('listening',()=>{const url='http://127.0.0.1:'+srv.address().port+'/'+entry;console.log('Serving at '+url);cp.spawn('cmd.exe',['/c','start','',url],{stdio:'ignore',detached:true}).unref();});" +
    "srv.listen(hint,'127.0.0.1');"
  );
}

function buildPosixLauncherScript(opts: {
  platform: "macos" | "linux";
  safeTitle: string;
  entryHtml: string;
  portHint: number;
}): string {
  const quotedTitle = escapePosixSingleQuoted(opts.safeTitle);
  const quotedEntry = escapePosixSingleQuoted(opts.entryHtml);
  const nodeJs = buildPosixNodeServerJs();
  const openCmd =
    opts.platform === "macos"
      ? 'open "$URL" >/dev/null 2>&1 || true'
      : 'if command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1 & elif command -v gio >/dev/null 2>&1; then gio open "$URL" >/dev/null 2>&1 & fi';

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'DIR="$(cd "$(dirname "$0")" && pwd)"',
    `GAME_TITLE=${quotedTitle}`,
    `ENTRY_HTML=${quotedEntry}`,
    `PORT_HINT=${opts.portHint}`,
    'PORT="$PORT_HINT"',
    'SERVER_PID=""',
    'PORT_FILE=""',
    'cleanup() { if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" >/dev/null 2>&1 || true; fi; if [ -n "$PORT_FILE" ]; then rm -f "$PORT_FILE" >/dev/null 2>&1 || true; fi; }',
    "trap cleanup EXIT INT TERM",
    'echo "Starting $GAME_TITLE on local loopback server..."',
    'if command -v python3 >/dev/null 2>&1; then',
    '  PORT="$(python3 -c "import socket,sys; s=socket.socket(); exec(\'try:\\n s.bind((\\"127.0.0.1\\", int(sys.argv[1])))\\nexcept OSError:\\n s.bind((\\"127.0.0.1\\", 0))\'); print(s.getsockname()[1]); s.close()" "$PORT_HINT")"',
    '  URL="http://127.0.0.1:${PORT}/${ENTRY_HTML}"',
    '  python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$DIR" >/dev/null 2>&1 &',
    '  SERVER_PID=$!',
    "  sleep 0.4",
    'elif command -v node >/dev/null 2>&1; then',
    `  NODE_JS='${nodeJs}'`,
    '  PORT_FILE="$(mktemp)"',
    '  node -e "$NODE_JS" "$DIR" "$PORT_HINT" "$PORT_FILE" >/dev/null 2>&1 &',
    '  SERVER_PID=$!',
    "  i=0",
    '  while [ "$i" -lt 100 ]; do',
    '    if [ -s "$PORT_FILE" ]; then break; fi',
    '    if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then break; fi',
    "    sleep 0.05",
    "    i=$((i + 1))",
    "  done",
    '  PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"',
    '  if [ -z "$PORT" ]; then',
    '    echo "Error: Failed to bind local loopback server." >&2',
    "    exit 1",
    "  fi",
    '  URL="http://127.0.0.1:${PORT}/${ENTRY_HTML}"',
    "else",
    '  echo "Error: Python 3 or Node.js is required to start the local loopback server." >&2',
    "  exit 1",
    "fi",
    'echo "Serving $GAME_TITLE at $URL (press Ctrl+C to stop)"',
    openCmd,
    'wait "$SERVER_PID"',
    "",
  ].join("\n");
}

function buildWindowsLauncherScript(opts: {
  batchTitle: string;
  entryHtml: string;
  portHint: number;
}): string {
  const pyServerCode =
    "import http.server,os,threading,webbrowser;" +
    "p=int(os.environ.get('PORT','4173'));e=os.environ.get('ENTRY','index.html');" +
    "H=http.server.SimpleHTTPRequestHandler;S=http.server.ThreadingHTTPServer;ns={'S':S,'H':H,'p':p,'h':'127.0.0.1'};" +
    "exec('try:\\n s=S((h,p),H)\\nexcept OSError:\\n s=S((h,0),H)',ns);" +
    "s=ns['s'];u='http://127.0.0.1:'+str(s.server_address[1])+'/'+e;" +
    "print('Serving at '+u,flush=True);" +
    "threading.Timer(0.2,webbrowser.open,args=(u,)).start();" +
    "s.serve_forever()";
  const nodeServerCode = buildWindowsNodeServerJs();

  return [
    "@echo off",
    "setlocal",
    `title ${opts.batchTitle}`,
    'cd /d "%~dp0"',
    `set "PORT=${opts.portHint}"`,
    `set "ENTRY=${opts.entryHtml}"`,
    `echo Starting ${opts.batchTitle} on local loopback server...`,
    "where py >nul 2>nul",
    "if %errorlevel%==0 goto :run_py",
    "where python >nul 2>nul",
    "if %errorlevel%==0 goto :run_python",
    "where node >nul 2>nul",
    "if %errorlevel%==0 goto :run_node",
    "echo Error: Install Python 3 or Node.js to run the local loopback launcher.",
    "pause",
    "goto :eof",
    ":run_py",
    `py -3 -c "${pyServerCode}"`,
    "goto :eof",
    ":run_python",
    `python -c "${pyServerCode}"`,
    "goto :eof",
    ":run_node",
    `node -e "${nodeServerCode}"`,
    "goto :eof",
    "",
  ].join("\r\n");
}
/**
 * Builds cross-platform double-click loopback HTTP launcher scripts (`127.0.0.1` only)
 * with strict shell-escaping to prevent command injection from arbitrary game titles.
 */
export function buildDoubleClickLauncherFiles(opts: DoubleClickLauncherOptions): ZipFileInput[] {
  const safeTitle = sanitizeLauncherTitle(opts.title);
  const batchTitle = sanitizeWindowsBatchText(safeTitle);
  const entryHtml = validateEntryHtml(opts.entryHtml);
  const portHint = validatePortHint(opts.portHint);

  const macScript = buildPosixLauncherScript({
    platform: "macos",
    safeTitle,
    entryHtml,
    portHint,
  });
  const linuxScript = buildPosixLauncherScript({
    platform: "linux",
    safeTitle,
    entryHtml,
    portHint,
  });
  const winScript = buildWindowsLauncherScript({
    batchTitle,
    entryHtml,
    portHint,
  });
  const readme = [
    `${safeTitle} — Local Play Launcher`,
    "====================================",
    "",
    "This bundle runs on a private local loopback server (http://127.0.0.1) so ES modules,",
    "WebGL textures, audio, and WebAssembly work cleanly without browser file:// restrictions.",
    "",
    "How to launch:",
    "- macOS:   Double-click Launch-macOS.command (or run: chmod +x Launch-macOS.command && ./Launch-macOS.command)",
    "- Windows: Double-click Launch-Windows.bat",
    "- Linux:   Run: chmod +x Launch-Linux.sh && ./Launch-Linux.sh",
    "",
    `Entry file: ${entryHtml}`,
    `Default loopback port: ${portHint} (127.0.0.1 only, never exposed on LAN).`,
    "",
  ].join("\n");

  return [
    { path: "Launch-macOS.command", mode: 0o100755, data: Buffer.from(macScript, "utf8") },
    { path: "Launch-Windows.bat", data: Buffer.from(winScript, "utf8") },
    { path: "Launch-Linux.sh", mode: 0o100755, data: Buffer.from(linuxScript, "utf8") },
    { path: "README-PLAY.txt", data: Buffer.from(readme, "utf8") },
  ];
}

export function appendDoubleClickLaunchers(entries: ZipFileInput[], launchers: readonly ZipFileInput[]): void {
  const reserved = new Set(launchers.map((entry) => entry.path.toLowerCase()));
  for (const entry of entries) {
    if (reserved.has(entry.path.split("/")[0]!.toLowerCase())) {
      throw new Error(`Artifact path collides with a generated launcher: ${entry.path}`);
    }
  }
  entries.push(...launchers);
}
