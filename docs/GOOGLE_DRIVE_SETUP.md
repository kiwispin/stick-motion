# Save to Google Drive — Setup Guide

StickMotion can save and open editable `.stm` projects straight from the browser into the student's own Google Drive (`My Drive → StickMotion`), while still opening legacy `.json` project files. No StickMotion server is involved: the browser talks directly to Google using Google Identity Services (GIS) and only the narrow `drive.file` scope, which allows access only to files StickMotion itself creates.

The feature is **hidden until a Google OAuth Client ID is configured**. Without a Client ID, the app works exactly as before (local browser autosave + **File › Save project file** / **File › Open project file…**).

## One-time Google Cloud setup

If you already set up an OAuth Client ID for SketchMotion or SketchForge-3D under `https://kiwispin.github.io`, you can either reuse that ID or create a separate one for StickMotion (a separate Client ID keeps the Google sign-in consent screen named **StickMotion** and isolates `drive.file` access between apps).

1. Go to <https://console.cloud.google.com/> and create or select a Google Cloud project (e.g. **StickMotion**).
2. **Enable the Drive API:** search **Google Drive API** in the top search bar → **Enable**.
3. **Configure Project configuration (Google Auth Platform → Overview):**
   - **App Information:** App name `StickMotion`, User support email → **Next**.
   - **Audience:** choose **Internal** if the project belongs to the school's Google Workspace domain, or **External** otherwise → **Next**.
   - **Contact Information:** enter your email address → **Next**.
   - **Finish:** agree to the policy → **Continue** → **Create**.
4. **Add the scope (Data access):** click **Data access** → **Add or remove scopes** → select `.../auth/drive.file` (*non-sensitive*) → **Update** → **Save**.
5. **Create the Web Client ID (Clients):** click **Clients** → **Create client** (or **Create OAuth client** from **Overview**):
   - **Application type:** **Web application**
   - **Name:** `StickMotion Web`
   - **Authorised JavaScript origins:**
     - `https://kiwispin.github.io`
     - `http://127.0.0.1:4173` (optional, for local `npm start` testing)
   - **Authorised redirect URIs:** leave blank (GIS uses a pop-up token flow).
   - Click **Create** and copy the **Client ID** (`...apps.googleusercontent.com`). **You do not need to save or embed the Client Secret** — StickMotion never uses one.
6. **Publish (only if Audience is External):** click **Audience** → under **Publishing status**, click **Publish app** → **Confirm** (otherwise only listed test users can sign in). Optionally under **Branding**, set App home page to `https://kiwispin.github.io/stick-motion/`, Privacy Policy link to `https://kiwispin.github.io/stick-motion/privacy.html`, and Authorised domain to `kiwispin.github.io`.

### Managed school Google Workspace accounts

If the school restricts third-party apps, allowlist the Client ID in Google Workspace Admin Console:
- **Security → Access and data control → API controls → Manage Third-Party App Access** → **Configure new app** → add the Client ID and set it to **Trusted** (or allow Google Drive `drive.file`).
- Ensure pop-ups are allowed for `https://kiwispin.github.io`, as Google sign-in opens a pop-up window.

## Wiring the Client ID into StickMotion

StickMotion reads the public Client ID from `src/drive-config.js` (`GOOGLE_CLIENT_ID`), which is empty by default in git.

- **Local development (`npm start`):** create `.env.local` in the repo root (ignored by git):

  ```env
  GOOGLE_OAUTH_CLIENT_ID=1234567890-abc123.apps.googleusercontent.com
  ```

  Then run `npm start` and open `http://127.0.0.1:4173/index.html`. (`tests/static-server.mjs` injects it into `/src/drive-config.js` automatically; Playwright ignores `.env.local` so automated E2E tests remain deterministic.)

- **GitHub Pages deployment:**
  1. In the GitHub repository go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions** (one-time switch from branch deploy).
  2. Go to **Settings → Secrets and variables → Actions → Variables** → **New repository variable**:
     - Name: `GOOGLE_OAUTH_CLIENT_ID`
     - Value: your Web OAuth Client ID

  [`.github/workflows/ci-and-pages.yml`](../.github/workflows/ci-and-pages.yml) runs tests with Drive unconfigured, then stages `_site/` and injects `GOOGLE_OAUTH_CLIENT_ID` into `_site/src/drive-config.js` before deploying.

## How it works for students

- **File › Save to Google Drive** signs in with Google on first use and saves `<project>.stm` into `My Drive → StickMotion`.
- The linked Drive file ID is remembered in browser storage (`stickmotion` IndexedDB store, `drive-file` key), so subsequent saves update the **same `.stm` file** (including renaming if the project name changes) rather than creating duplicates.
- Once linked, the **File** menu also shows **View in Drive ↗** and **Save a copy**.
- Starting a new animation or opening a local file clears the Drive link so students do not overwrite a different project.
- **File › Open from Google Drive…** lists StickMotion `.stm` and legacy `.json` projects saved in Drive, warns if the current local animation isn't saved yet, and re-links `.stm` files. Legacy `.json` files open without being overwritten; the next Drive save creates a new `.stm` file beside them.
- Projects larger than 4 MB automatically use Drive's resumable upload protocol instead of multipart upload.
- Access tokens are kept only in memory for the current tab session and cleared automatically on `401`.
