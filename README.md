# GURAM OPTICS – PWA (GitHub Ready)

## Files Included
- `index.html` – Main app (Billing with PDF print layout + Admin-Only Financial Management)
- `manifest.json` – PWA manifest file
- `sw.js` – Service worker for offline caching
- Upload your logo as `174455.png` in the same folder on GitHub.

## How to Upload to GitHub Pages
1. Create a new repository on GitHub (or open your existing `GURAM OPTICS` repo).
2. Click **Add file → Upload files**.
3. Upload `index.html`, `manifest.json`, `sw.js`, and your logo `174455.png`.
4. Commit the changes.
5. Go to **Settings → Pages → Build and deployment**, select **Deploy from a branch**, choose `main` and `/ (root)`, then click **Save**.
6. Your live PWA URL will be ready in a minute!


## Merged Package Notes
- Base app: `Guram-Business-App-PWA-v12.zip`
- Merged module: `guram-optics-pwa.zip` (scoped under `#view-legacy-finance` with namespaced IDs, functions, and `localStorage` key `guram_optics_legacy_finance_v1` to avoid conflicts).
- Ensure both `icon.svg`, `174455.png`, and `phonepe-qr.png` are present in the deployment root if using offline caching.
