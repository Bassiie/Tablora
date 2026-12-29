# Tablora guide

Back to the [README](../README.md).

## Server

- **Address:** use the IP address or domain name that the tablets use, and give the server a fixed IP address.
- **Automatic certificate:** the browser shows a warning until you download the certificate and install it on your PC or phone as a
  trusted root certificate authority. Tablets trust it by themselves.
- **Your own certificate:** upload the certificate with its chain and the key as PEM files. Android has to trust it, such as one from
  Let's Encrypt. Upload a new one before it expires.
- **Reverse proxy:** forward to port 8080 (http). The proxy has to allow websockets, send `Host`, `X-Forwarded-Proto` and
  `X-Forwarded-For`, and have no limit on the upload size. Nginx Proxy Manager sends these headers by itself. Open the address of the
  proxy to do the setup; Tablora then fills in the address and the certificate choice. A proxy that you add later is chosen under
  **Settings**, through `https://<ip>:8443`. Only let the proxy reach port 8080.
- **Lost the password** or the phone with the authenticator app? This prints a new password and turns off two-factor authentication:
  ```powershell
  docker compose exec tablora node src/reset.js
  docker compose restart tablora
  ```
- **Linux or NAS:** the container runs as user 1000. Give that user the backup folder: `mkdir backups && chown 1000 backups`.

## Settings, profiles and users

- All settings of the app are in the web UI. A **profile** applies to several tablets; settings can differ per tablet.
- A tablet can have **several profiles**, for example one for wifi, one for the kiosk and one for extra apps. A profile only contains
  what is ticked as "Set in this profile". If two profiles set the same thing, the highest one in the list of the tablet wins. Lists
  (apps, websites, files, wifi networks, certificates) are added together. Profiles that contradict each other, such as installing
  and removing the same app, are refused.
- **Users** get permissions per part (control, screen, files, apps, settings) and per tablet. Only administrators manage users,
  profiles, new tablets, rollouts and uploads, and only they can erase a tablet.
- The **log** shows who did what. **Two-factor authentication** is turned on under **Account** and can be made mandatory under Settings.
- **Languages:** English, Dutch, German, French and Spanish, chosen per user at the top of the page. The language of e-mails and of
  names in Home Assistant is set under Settings. Texts on the tablet itself follow the language of Android.
  The texts are in `server/public/i18n/`; the English text is the key. A new file there needs an entry in `LANGUAGES` in
  `web/src/i18n.js`.

## Apps, files, wifi and certificates per profile

- **Apps:** upload APKs under **Updates & apps** and list the package names in the profile, under Apps. Tablets install and update
  them silently, and remove or hide unwanted apps.
- **Files, wifi and certificates** are at the bottom of a profile. Tablets check them when they connect, after a change and every few
  hours. What you take off the list is removed again, except a wifi network that is in use. The server stores wifi passwords
  readable and sends them to the tablets, so use https and encrypt your backups.

## Updates

Build with a higher `-VersionCode`, always with the same signing key, and upload the APK under **Updates & apps**. Three ways to install it:

- **Automatically:** turn on automatic updates in the profile.
- **By hand:** per tablet or on all tablets.
- **Staged:** upload with **Hold back for a staged rollout** and create a rollout. Test tablets go first; the next stage starts after
  the waiting time. Failures, or a tablet that stays silent for 30 minutes, pause the rollout.

Android's own updates are planned in the profile, under Android updates: a time window, postponing, and a yearly period without updates.

## Several apps in the kiosk

Set **Kiosk shows** to **Menu with several apps**, in the profile under Kiosk, and choose the web pages and apps. The home button leads back to the menu.
Returning from an app after inactivity needs the permission for the remote screen, because that is how Tablora sees whether someone is
still using the app.

## Restrictions

Under **Restrictions** in a profile you block parts of the tablet, such as USB, Bluetooth, the hotspot, the microphone or uninstalling apps.
An older version of the app on the tablet ignores restrictions that it does not know, so update the app first.

- **Do not cut the tablet off:** blocking VPN connections also stops a VPN that is in use, and blocking roaming stops mobile data abroad.
  If the tablet reaches the server that way, you can only undo it after giving it another connection, such as wifi.
- **Apps from the profile** are still installed and removed when doing that by hand is blocked.
- **Turning a restriction off** gives the choice back to the user of the tablet. What Android turned off because of it, such as Bluetooth,
  roaming or a VPN, may have to be turned on again by hand.

## Lost or stolen tablet

Administrators can turn on **Lost mode** on the page of a tablet, with a message, a phone number and an alarm if you like. The tablet
then shows only that, also after a restart. The PIN and earlier unlocks do not work, and it also locks if kiosk mode is off. Ending
lost mode brings back the previous situation. Remote screen, restart and factory reset keep working.

- **A tablet only locks, changes or unlocks once it has a connection to the server.** The request does not expire. The page shows whether
  the tablet has confirmed it. Keep the tablet reachable: outside your network it needs a way to your server, such as a VPN.
- It needs Device Owner, and a version of the app that knows lost mode; the page tells you if the app is too old.
- It does not protect against a reset through the recovery menu of Android, or against someone who already has access over USB debugging.
  To erase the data, use **Factory reset**.
- Restoring a backup also restores which tablets are lost. Check this afterwards.
- End lost mode, and wait for the tablet to follow, before you delete a tablet from Tablora. Otherwise it stays locked and has to be reset.

## Messages

A message to a tablet is a normal Android notification that opens the full text. In a locked kiosk notifications are not visible, so there
the message appears on top of the screen. Choose **Show on top of everything** to get that on other tablets too. Messages from Home
Assistant always appear on top.

- The page of the tablet shows the last 20 messages, to users who may control it: waiting, delivered, read, or closed without confirming.
- **Read** means that somebody opened the notification or pressed OK. Without a network the tablet reports that later.
- Unread messages come back after a restart. A tablet in lost mode refuses messages.
- An older version of the app shows every message on top, and does not report whether it was read.

## Offline tablets, diagnostics and compliance

- **Queue:** commands for an offline tablet wait at most 7 days and run once it connects. They can be cancelled on its page.
- **Factory reset of an offline tablet:** this one never expires. It runs before all other commands as soon as the tablet connects, and is
  repeated until the tablet confirms it. An administrator can cancel it. If the connection was lost while erasing, it can stay in the list
  although the tablet is already empty; a tablet that is set up again is a new one and is not erased. Do not remove the tablet from Tablora
  while the reset is waiting, because it can then no longer connect. After restoring a backup only a reset that was waiting on the server at
  that moment remains; one that is only in the backup may have been cancelled, so it is left out, and the log mentions that.
- **Diagnostics:** a report with checks, network details and the log of the app, and charts of the past week.
- **Compliance:** turn it on in the profile. Problems show up on the Compliance page, in Home Assistant and, if you like, by e-mail.

## Motion, e-mail and backup

- **Screen on with motion:** turn this on in the profile, under Motion and proximity. The tablet compares camera images itself; nothing
  is stored or sent. By default it only works on the charger. The web app and the detection cannot use the camera at the same time.
- **Screen on by proximity:** uses the proximity sensor and reacts to a hand right in front of the screen. It uses less power than the
  camera and works in the dark, but many tablets lack the sensor; the page of the tablet shows whether it is there.
- **E-mail alerts:** set up the mail server (SMTP) under Settings, and the limits per profile or tablet under E-mail alerts.
- **Backup:** every day in `BACKUP_PATH` (see `.env.example`). Put that folder on another disk. Set a passphrase to encrypt backups and keep it somewhere
  else. They contain all data, APKs, files and the certificate; after restoring on a new server with the same address the tablets
  connect by themselves. The signing key of the app is not in it.

## Unlocking the kiosk

**Remotely:** choose a time on the page of the tablet, under Kiosk. The kiosk locks again when that time is over, also without a network.
This needs the permission to change settings. It does not wait in the queue for an offline tablet and is not available through Home
Assistant. A restart locks the kiosk right away; with **Stay unlocked after a restart** on, the chosen time still counts.

**Without a connection:** tap the top left corner 7 times (adjustable), enter the PIN and choose **Unlock kiosk**. The PIN is on the tablet itself, so this also
works without a network. After a restart the kiosk is locked again, unless you choose otherwise in the settings.
