# Pi branding

## 公共入口

`index.ts` 统一导出图标 URL、Next metadata 和 manifest 图标常量；宿主使用 `@/tsgw/branding`，实现留在 `icons.ts`。

## Scope and implementation
Three-colour Pi favicon, transparent Apple Touch PNG, manifest icons and the favicon badge's base image. The upstream manifest, badge counters and service worker remain upstream-owned.

## External integration inventory
| File / function | Integration |
| --- | --- |
| `app/layout.tsx` / metadata.icons | Imports this module's icon metadata. |
| `app/manifest.webmanifest/route.ts` / GET | Uses this module's manifest icon list; preserves runtime app name and other metadata. |
| `lib/favicon-badge.ts` / FAVICON_BASE_ICON_URL | Uses the module's SVG URL without changing badge behavior. |
| `public/sw.js` / `PRECACHE_URLS` | Precaches the two branding icons and `/icons/icon-192.png`, the image used by `offline.html`. The classic worker lists public URLs directly. |
| `public/sw.test.mjs` / install and icon fetch tests | Covers precaching and serving the branding and offline page icons from Cache Storage. |
| `public/icons/pi-blocks.svg`, `pi-blocks-180.png` | Stable Next public URLs; source files and bytes remain here. |

## Host dependencies and upgrade checks
Next exposes public assets from `public/`; moving them into this module alone would break those URLs. Keep the original SVG shape, PNG 180×180 RGBA, manifest purpose `any`, runtime name, cache behavior and existing icon URLs. When `public/offline.html` changes, check that its image URL still appears in `PRECACHE_URLS`.

## Verification
`node --test tsgw/branding/*.test.mjs app/manifest.test.mjs lib/favicon-badge.test.mjs public/sw.test.mjs`

For the Chromium check, clear HTTP cache and Cache Storage in an isolated context, then install the worker and wait until it controls the page. Take the server offline, navigate to an unvisited URL, and verify that the offline page loads and its image decodes at 192×192.
