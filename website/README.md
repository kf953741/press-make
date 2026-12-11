# Press Make Official Website (`website/`)

Standalone, zero-dependency product marketing website for **Press Make** — designed for instant static deployment (Cloudflare Pages, Vercel, Netlify, GitHub Pages, or S3/R2) without affecting workspace `pnpm-lock.yaml` or CI.

## Local Preview

```bash
python3 -m http.server 4180 --directory website
# or
npx serve website
```

Then open <http://localhost:4180>.

## Plugging in Signed Installer URLs

When you publish signed `.dmg` and `.exe` builds to GitHub Releases or Cloudflare R2, update the `directUrl` fields inside `website/config.js`:

```js
downloads: {
  macArm64: {
    filename: "PressMake-0.1.0-mac-arm64.dmg",
    directUrl: "https://github.com/kf953741/press-make/releases/download/v0.1.0/PressMake-0.1.0-mac-arm64.dmg",
    ...
  }
}
```

When `directUrl` is populated, clicking the platform download CTA starts the download directly; when empty, it opens the Download Modal linking to GitHub Releases + one-click copyable source launch commands.

## Deployment

- **Cloudflare Pages**: Connect the repository, set build output directory to `website` (no build command needed).
- **Vercel / Netlify**: Set root/publish directory to `website`.
- **GitHub Pages**: Publish `website/` directly via Actions or branch folder.
