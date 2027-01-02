<img src="docs/images/logo.svg" alt="" width="96">

# Tablora

Self-hosted management for Android tablets, made for wall tablets that show a [Home Assistant](https://www.home-assistant.io) dashboard.
One server in Docker, one app on the tablets, no cloud and no accounts elsewhere.

![Overview of the tablets](docs/images/tablets.png)

> **Status:** young project. It has automated tests for the server. The app was tried out on a Samsung Galaxy Tab A8, a BMAX I11 Power with LineageOS and
> an emulator with Android 16. Experience with other tablets is still limited, so try it on one tablet first.

## Features

**On the tablet**

- **Kiosk:** one web page, or a menu with several apps and pages. A PIN unlocks the tablet, also without a network.
- **Your own look and browser rules:** a background, logo and clock for the menu, allowed and blocked web addresses, and clearing browsing data.
- **Wake up:** turn on the screen when the camera sees motion or something comes near.
- **Messages:** show or speak a text, and see whether it was read.

**Managing tablets**

- **Set up with a QR code or over USB** after a factory reset; no Google account needed.
- **Profiles:** built from modules, such as the browser or wifi networks. Combine several per tablet, for example one for wifi, one for the kiosk and one for apps.
- **Groups and several tablets at once:** assign a profile to tablets or to a group, with exceptions, and rename, install apps or send files for a whole selection. A group can also fill
  itself by rules, such as the model or the version of Android.
- **One table of all tablets:** choose the columns, sort, filter, search and export.
- **Inventory:** serial number, MAC address and IMEI, with a place, owner, warranty date and note, for the table, reports and the rules of groups.
- **Apps and updates:** install, update, hide and remove apps silently. Update the app itself over the air (see [limitations](#limitations)), in stages or at a planned time, and plan the
  updates of Android. Or install an update file of the manufacturer on tablets yourself.
- **App permissions and settings:** allow or refuse the permissions of apps, such as the camera, and fill in their settings from a distance, also those of OEMConfig apps.
- **Apps from F-Droid or GitHub:** the server fetches new versions by itself, and holds them back until you release them if you like.
- **Apps of several APKs:** upload a bundle (`.apks`, `.xapk` or `.apkm`), and every tablet gets the parts that fit.
- **Shell scripts and Android settings:** run scripts by hand or from a profile, with the rights of the app (no root), and set the global and system settings of Android.
- **Restrictions and network:** turn off parts of Android, and set a VPN that is always on, a proxy, allowed wifi networks and private DNS. A tablet that
  loses the server because of a network setting goes back by itself.
- **Business wifi and certificates:** wifi with a user name or a client certificate (802.1X), and certificates for apps.
- **Screen lock:** require a lock code, and lock the tablet or change the code from a distance.
- **Factory reset protection:** after a reset through the recovery menu, only your Google accounts can set up the tablet.
- **Mobile networks:** set the access point (APN) for tablets with a SIM card. If a tablet loses the server because of it, it goes back by itself.
- **Remote control:** watch and operate the screen as smooth video, share the clipboard, restart, and manage files. Cover the tablet with a black screen while
  you work. Video needs a permission once, over USB or from somebody at the tablet; without it you see separate images.

**Keeping an eye on things**

- **Compliance, diagnostics and alerts:** rules that tablets have to follow, a log, and alerts by e-mail or webhook, such as [ntfy](https://ntfy.sh).
- **Forward the log:** send it to a SIEM with syslog, over TLS.
- **Authenticity:** the security hardware of a tablet proves that Android was not modified and the bootloader is locked. Without Google Play Services.
- **Measurements:** choose which values of the tablets are saved and how often, such as the wifi signal or the output of a script, with charts and CSV.
- **Reports:** tablets, availability and battery, apps, compliance and the log, per group and period, also as CSV.
- **Data usage and screen time, if you want it:** per app and per day, and a monthly limit for mobile data that can send an alert or block it. Off by default.
- **Security log and network log, if you want them:** failed unlock attempts, USB debugging and started apps, and which addresses apps use. Off by default, and only for users with permission.
- **Lost mode:** lock a lost tablet with a message, a phone number and an alarm, or erase it.
- **Location, if you want it:** the last position of a tablet and its history. Off by default, and only for users with permission.

**Automation and access**

- **Workflows:** let something happen by itself, such as a message when the battery is almost empty or another profile at night.
- **Areas:** start a workflow when a tablet enters or leaves a place, such as a building.
- **Home Assistant:** every tablet appears by itself as a device, with the Tablora integration or through MQTT.
- **Users:** roles and permissions per tablet or group, with one account for one or all organizations, also for managing tablets without the rest of the server, passkeys, two-factor authentication and encrypted backups.
  Invite people by e-mail or with a link, so they choose their own password, and block them or give them a last day. Log in with OpenID Connect if you like, such as Entra ID or Keycloak.
- **Service accounts and API tokens:** let other systems read and control tablets, with only the permissions that they need. They cannot log in to the web UI.
- **Several organizations on one server:** each with its own tablets, users, settings and backups. One account can work in several of them.
- **Two servers, if you like:** a second one follows the first and can take over, by hand or by itself.
- **Languages:** English, Dutch, German, French and Spanish.

| Control a tablet | Build profiles from modules |
|---|---|
| ![Page of a tablet](docs/images/tablet.png) | ![Profile with modules](docs/images/profiles.png) |
| **Automate with workflows** | **Reports** |
| ![Workflows](docs/images/workflows.png) | ![Report about the tablets](docs/images/reports.png) |

## What you need

- A computer, NAS or server that is always on, with Docker.
- Tablets with Android 13 or newer (14 for the black screen) that you may **reset to factory settings**. Android only gives an app full control during setup.
- Only to build the app yourself: [Android Studio](https://developer.android.com/studio), on Windows, Linux or macOS. The scripts for macOS have not been tried out on a real Mac yet.
- For Home Assistant: version 2026.3 or later for the integration, or an MQTT broker such as the Mosquitto add-on.

## Quick start

### 1. Start the server

```
git clone https://github.com/Bassiie/Tablora.git
cd Tablora
docker compose up -d
```

This downloads a ready-made image, for amd64 and arm64. To build it yourself from the source, use `docker compose up -d --build`.

Open `https://<address of the server>:8443` and accept the warning about the certificate; the server made that certificate itself. Already have a
reverse proxy with https? Forward it to port 8080 and open that address instead.
The setup page helps you create the administrator, choose the address and certificate, and connect Home Assistant. You also choose there whether the server is for one organization or for several. It asks for the setup code, which is only
in the log of the server:

```
docker compose logs tablora
```

![Setup page](docs/images/setup.png)

Do you have a backup of another or an earlier server? Choose **Restore from a backup** in the first step.

> Do the setup before you make the server reachable from outside. A restart gives a new setup code, until the administrator exists.

On Linux or a NAS, first give the container its backup folder: `mkdir backups && sudo chown 1000 backups`.
To change the ports, the backup folder or the version, copy `.env.example` to `.env`.

To update later, create a backup under **Settings > Backup** and run:

```
git pull
docker compose pull
docker compose up -d
```

**From version 0.9.1 or older:** the volume with the data is now called `tablora-data` instead of `homemdm-data`. Without the steps below the new version starts as an empty
server; your data is then still in the old volume. Run this after `git pull` and `docker compose pull`, instead of `docker compose up -d`:

```
docker compose down
docker volume ls        # shows the full names; "tablora_" is the name of the folder
docker compose create
docker run --rm -v tablora_homemdm-data:/from:ro -v tablora_tablora-data:/to alpine cp -a /from/. /to/
docker compose up -d
```

Check that everything is there before you remove the old volume with `docker volume rm`.

Then release the new app under **Updates & apps > Apps**, or build and upload your own, and install it on the tablets: many new features only work once a tablet has the new app.
A backup of a newer server cannot be restored on an older one, so keep the backup that you made before updating. The
[releases page](https://github.com/Bassiie/Tablora/releases) tells what changed.

### 2. Get the app

**Recommended:** choose **Use the app from GitHub**, at the end of the setup or under **Updates & apps > Apps**. The server then fetches the released app, and new versions after
that. Those wait until you release them. This needs version 0.9.10 or later.

Without internet on the server, download `tablora-<version>.apk` from the [releases page](https://github.com/Bassiie/Tablora/releases) and upload it on that same page.

Would you rather **build the app yourself**, for example because you changed it? That stays possible; see below. Android only accepts updates that are signed with the same key, so
choose once: to switch between the released app and your own, you have to reset the tablets.

<details><summary>Check that the download is real</summary>

The official app is signed with a certificate with this SHA-256 fingerprint. `apksigner verify --print-certs` shows it; it is part of the Android SDK.

```
8e87d9e00de3615299aa15486045c8bed5e4f829f47599b37c15a6df93f3a215
```
</details>

<details><summary>Build the app yourself</summary>

First create your own key, once:

```powershell
.\scripts\create-key.ps1
.\scripts\build.ps1 -VersionCode 1 -VersionName 0.9.10
```

On Linux or macOS:

```
./scripts/create-key.sh
./scripts/build.sh --version-code 1 --version-name 0.9.10
```

**Keep a copy of `android/release.jks` and `android/keystore.properties` somewhere safe, and never publish them.** Without this key you
can only update your tablets by resetting them.

Upload `dist/tablora.apk` in the web UI under **Updates & apps > Apps**. For every new version, build with a higher version code.
</details>

### 3. Set up a tablet

1. Choose **Add tablet**, pick the profiles and create the QR code.
2. Reset the tablet to factory settings.
3. Tap the same empty spot on the first welcome screen 6 times and scan the code.
4. Follow the steps, read what the administrator can see and do, and agree. Only then does the tablet connect to your server.
5. Grant the last permissions that the app asks for. Android does not let an app do that by itself.

If Android cannot connect to the wifi from the code, try the checkbox for quotes around the network name.

Play Protect may say that it has not seen the app before. Choose to scan the app; if nothing is found, you can install it. This is how it went on the Galaxy Tab A8.

**Does the QR code not work?** Set up the tablet over USB, with `scripts/provision.ps1` on Windows or `scripts/provision.sh` on Linux or macOS. Under **Add tablet** you
find the whole command. The BMAX I11 Power was set up that way, because its LineageOS does not support setting up with a QR code. Play Protect can also be a reason, see
[limitations](#limitations).

## Home Assistant

Every tablet becomes a device. There are two ways; use one of them:

- **The Tablora integration (recommended):** no broker needed, and a **service account** decides what Home Assistant may do.
  1. In Tablora, create a service account under **Users > Service accounts**, and a token for it.
  2. In [HACS](https://hacs.xyz), add `https://github.com/Bassiie/Tablora` as a custom repository of the type *Integration*, download Tablora and restart Home Assistant.
  3. Add the integration **Tablora** in Home Assistant, with the https address of the server and the token.
- **MQTT:** turn it on in the setup or under **Settings > Home Assistant**, and test it there.

The [guide](docs/guide.md#home-assistant) has all the steps, an example and help if it does not work. You get battery, charging, wifi signal, screen on/off, brightness, volume, start page, kiosk mode, reload, restart, speak, message, motion, proximity, compliance and app updates.

## Documentation

The [guide](docs/guide.md) covers every feature in detail, and also certificates, reverse proxies, backups and a lost password.

## Security

- Meant for a home network or VPN. Do not open the ports to the internet: the server has full control over the tablets.
- Management only works over https. The QR code contains the fingerprint of the certificate, so a tablet only trusts your server.
- Tablets that still use http can be moved to https on their own page. With QR setup the app itself is downloaded over http; Android
  checks the signature with the QR code.
- Enrollment codes expire and work for a limited number of tablets. Every tablet then makes its own key in its security hardware and logs in with that, and
  the hardware proves it to the server if it can; the key cannot be copied to another device. Tablets that update from an older app do this by themselves.
- Under **Settings > Address and certificate** you can refuse tablets that use http, and fill in the address of your reverse proxy.
- Everything that can do much harm, such as erasing tablets, scripts, profiles, uploads, users and settings, asks for your password again.
- Log in with a **passkey** if your server has a name with a trusted certificate: a fake website cannot steal it. Under **Account** you see where you are
  logged in, and can log out other browsers.
- Backups contain the keys of the server, so they are encrypted unless you choose otherwise. The database can be encrypted with a key that you keep
  elsewhere; see the [guide](docs/guide.md#encryption-and-passwords).
- **Quantum computers:** https uses a hybrid key exchange (X25519 with ML-KEM) with browsers that support it. The
  [guide](docs/guide.md#encryption-and-passwords) tells what that does and does not cover.
- If you fill in wifi details for a QR code, the password is readable in that code. The server keeps it until the code is used up,
  expired or withdrawn, so that administrators can open the QR code again.
- For Home Assistant the integration with a service account is the safest: it has its own permissions, cannot log in to the web interface, and is in the log by name.
- MQTT bypasses the user accounts: whoever can log in to the broker can control the tablets. So use a password there, and choose under
  **Settings > Home Assistant** what it may do.

Found a vulnerability? Please report it privately to the maintainer instead of opening a public issue.

## Limitations

- Remote control carries no sound. Without the permission for video it gets about 3 images per second (a limit of Android).
- With two servers, one is in use at a time. If only the connection between them breaks, both can be active for a while; see the [guide](docs/guide.md).
- Location only comes from what the tablet itself can measure; many wall tablets have no GPS.
- The authenticity check needs security hardware that Google vouches for. An emulator or a very cheap tablet does not have it.
- On tablets with Google Play services, Play Protect can block the setup with a QR code: Google only allows
  [approved management apps](https://support.google.com/work/android/answer/16694822) there, and Tablora is not one of them. On the Galaxy Tab A8 the app could be installed after a scan by Play Protect. If it is blocked, setting up over USB may still work.
- On tablets with the Google Play Store, Play Protect can block an update of the app until somebody at the tablet allows it. See the
  [guide](docs/guide.md#if-play-protect-blocks-an-update).
- File management sees the shared storage, not the private data of other apps.
- Camera and microphone in the web app only work if it runs over https (a browser requirement).
- Client certificates are uploaded by hand; requesting them automatically (SCEP) is not supported.
- A tablet with a lock code is unreachable after a restart until somebody enters the code, so a lock code and kiosk mode do not go together.

## Development

| Folder | Contents |
|---|---|
| `android/` | Kotlin app (Device Owner): kiosk, browser, remote control, files, updates |
| `server/` | Node server with an API, MQTT and SQLite as database |
| `server/web/` | Web UI, made with React and [Material UI](https://mui.com/material-ui/) and built with Vite |
| `custom_components/` | Integration for Home Assistant; its tests are in `tests/integration/` |
| `scripts/` | Create a key, build the app, set up a tablet over USB. `.ps1` for Windows, `.sh` for Linux and macOS; the tests of the latter are in `tests/scripts/` |

```
cd server
npm install
npm test
npm run build  # builds the web UI into server/dist
npm start      # https://localhost:8443, data in server/data
```

The app has tests as well: `./gradlew :app:testDebugUnitTest :app:lintDebug` in `android/`. GitHub runs all of this for every pull request, and
Dependabot proposes updates of the packages.

The tests of the Home Assistant integration start a real server, so run `npm install` and `npm run build` in `server/` first. They need Linux, macOS or WSL, and Python 3.14:

```
python3 -m venv .venv
.venv/bin/pip install -r tests/integration/requirements.txt
.venv/bin/python -m pytest -c tests/integration/pyproject.toml --rootdir . tests/integration
```

GitHub also checks the integration with the tools of Home Assistant (hassfest) and HACS.

To work on the web UI, keep the server running and start `npm run dev` in a second terminal. That page updates by itself after every change
and passes requests on to the server; set `TABLORA_URL` if that is not `https://localhost:8443`.

A tag such as `v0.9.0` on `main`, equal to the version in `server/package.json` and in `custom_components/tablora/manifest.json`, makes GitHub test, build and publish the image
`ghcr.io/bassiie/tablora`. Changes on `develop` are tested and built, but not published.

GitHub also builds the app for that tag. After the maintainer approves it, the app is signed and put in a draft of the release; the key is in the secrets of the environment `release`.
Write the text of the draft and publish it. HACS only offers the version after that. A tag such as `v1.0.0-beta.1` gets an image, but no app and no draft.

Texts of the web UI are in `server/public/i18n/`, with the English text as key; the tests check that no translation is missing. Texts of
the app are in `android/app/src/main/res/values*/`.

## License

Copyright (C) 2026 the Tablora authors. Licensed under the [GNU Affero General Public License, version 3](LICENSE).

You may use, change and share Tablora. If you distribute a changed version, or let others use one over a network, you have to offer them
its source code under the same license. Tablora comes without any warranty.

---

Tablora is not affiliated with Google, Android, Home Assistant or the Open Home Foundation.
