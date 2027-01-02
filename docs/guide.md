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
  Fill in the **address of the proxy** there as well, or `172.16.0.0/12` if it runs in Docker. Only that address may then tell who the visitor is;
  otherwise anybody who reaches port 8080 can pretend to be the proxy.
- **Tablets over https only:** with this setting the server refuses tablets that use http. Move all tablets to https first, on the page of the tablet. The app for a
  new tablet is still downloaded over http; Android checks its signature.
- **Setup code:** a new server asks for a code that is only in its log: `docker compose logs tablora`. So only somebody who can reach the server itself becomes the
  administrator. Every start gives a new code, until the administrator exists.
- **From a backup:** in the first step of the setup you can also choose **Restore from a backup**, for example on a new computer or after losing the data. Upload the
  `.backup` file and enter its passphrase. Users come from the backup too, so afterwards you log in with an account from it. Workflows are off and scheduled rollouts are
  left out, as after [any other restore](#motion-alerts-and-backup).
- **Health:** `docker ps` shows whether the server still answers, and so does `http://<ip>:8080/health`. Docker does not restart a container that is
  `unhealthy`; it only tells you.
- **Lost the password** or the phone with the authenticator app? This prints a new password, turns off two-factor authentication and removes the passkeys:
  ```powershell
  docker compose exec tablora node src/reset.js
  docker compose restart tablora
  ```
- **Linux or NAS:** the container runs as user 1000. Give that user the backup folder: `mkdir backups && chown 1000 backups`.

## Encryption and passwords

**Passwords** are not encrypted but hashed with scrypt, which cannot be turned back. Every guess takes 64 MB of memory and part of a second, so guessing from a stolen
database is slow. Passwords from version 0.9.1 and older get the stronger hash by themselves when the user logs in. After that, that user cannot log in on an older version.

**Encrypting the database** is optional. In the database are secrets that the server has to be able to read, such as wifi passwords, PINs, the passwords for e-mail and MQTT, and
the keys for two-factor authentication. With a key file the server encrypts the whole configuration and the private keys of its certificates (AES-256-GCM). That only
helps if the key is not next to the data: then somebody who gets a copy of the data folder, or an old disk, has nothing. It does not help against somebody who can run commands
on the server itself. Not encrypted are the log, measurements, locations, the usage of apps, APKs and files.

1. Make the key in a place that is not backed up together with the data:
   ```
   openssl rand -base64 32 > /somewhere/else/tablora.key
   ```
   On Linux the container has to be able to read it: `chown 1000 tablora.key && chmod 400 tablora.key`.
2. Create `docker-compose.override.yml` next to `docker-compose.yml`:
   ```yaml
   services:
     tablora:
       environment:
         SECRET_KEY_FILE: /run/secrets/tablora_key
       secrets: [tablora_key]
   secrets:
     tablora_key:
       file: /somewhere/else/tablora.key
   ```
3. Run `docker compose up -d`. The log says that the configuration is now encrypted.

**Keep a copy of the key.** Without it the server does not start and the data cannot be read; only a backup with its passphrase then helps. Backups do not need the key, so you can
restore them anywhere. One exception: the copy from just before a restore, if you never chose a passphrase. To stop using a key, restore a backup on a server without one.
After changing from an older version, `db.json.old` can still hold the secrets for up to 30 days; delete it if you do not want to go back.

**Quantum computers** cannot do much against passwords, backups and the database: for scrypt, SHA-256 and AES-256 there is no known attack that makes them unsafe. The
risk is in https: somebody can record traffic today and decrypt it later. That is why the server uses a hybrid key exchange, X25519 with ML-KEM-768, with everybody who
supports it. Current browsers do. For tablets it depends on Android and its version; they use X25519 otherwise. Behind a reverse proxy, the proxy decides. The signatures of
certificates, passkeys and tablet keys are still classic (P-256, for example), because browsers and Android do not support others for this yet. Those cannot be
forged afterwards, so recording them now is of no use.

## Several organizations on one server

One server can manage tablets for several organizations, such as customers or schools, that see nothing of each other. The server as it is now is the main organization. As long
as you do not add another one, nothing changes.

**Choosing in the setup.** A new server asks whether it is for one organization or for several. With several, the address of the server has no tablets of its own: there you only manage organizations,
users and the server, and you can add the first organizations right away, or none yet. An existing server stays as it is. Switch under **Organizations** with **Only manage the server here**, as soon as there
are no tablets and open enrollment codes in the main organization, or switch back.

**Adding one.** Go to **Settings > Organizations > New organization**. Only users who [manage the server](#managing-the-server) see this page. Fill in a name and a short name, such as `north`. You
become its administrator with your own account, unless you turn that off. Then you get a link for the first administrator, which works once and for a week. If it gets lost, make a new one there. The link does not only work from your
own network, unlike the first setup of the server, because whoever gets it is often somewhere else.

**Starting with a copy.** A new organization can start with the profiles, groups and roles of the main organization, or of another one of which you are an administrator. Groups come without tablets. Profiles
take along their files, scripts, wifi passwords, PINs and certificates, and the administrators of the new organization can put those on their tablets, so leave out what they should not have. Apps are not copied: upload
those again. Afterwards the two have nothing to do with each other: a change in one does not reach the other. The logs of both show that something was copied.

**Logging in.** Every organization has its own address, such as `https://tablora.example.com/o/north/`, with its short name in it. At the address of the server the login page asks for the
organization: the short name, or empty for the main one. It then opens that address, and the browser remembers the name. The page is the same for a name that does not exist, so nobody finds out
which organizations there are. An organization can also have a name of its own in DNS, such as `north.example.com`. That name has to lead to this server in DNS, and at that address nobody has to fill in the short name. The automatic certificate gets the name by itself;
your own certificate or proxy has to know it as well. Passkeys belong to an address, so give an organization its own address before its users make them.

**Tablets** need nothing special. The QR code decides which organization a tablet belongs to. Every organization uploads the MDM app itself.

**What is separate:** tablets, groups, profiles, apps, files, scripts, workflows, users, roles, service accounts, API tokens, settings, the log and backups. Each has its own database, in `orgs/<id>` in the
data folder, and its own key if the [database is encrypted](#encryption-and-passwords).

**What belongs to the server** is only for the main organization: the addresses, the certificate, the proxy and whether tablets need https. The others see the address and can download the
certificate, but cannot change anything about it.

| Per organization, set by the main one | |
| --- | --- |
| Storage | For apps, files, measurements and backups together, 10 GB by default. When it is full, uploads and backups fail for that organization only. At 80% and 95% there is an alert, for its administrators and for those of the server. |
| Tablets at most | Without a limit by default. When it is reached, no tablet can be added any more. Tablets that are there already stay, also after lowering the number or restoring a backup. |
| Last day | None by default. After that day the organization is [suspended](#several-organizations-on-one-server) by itself, and nothing is deleted. Its administrators and those of the server get an alert 30 days, 7 days and 1 day before. To open it again, first choose a later date. |
| Network of the server | Off by default: MQTT, e-mail, webhooks and login providers only work with addresses on the internet. Otherwise an administrator of an organization could look around in your network. Turn it on for an organization that uses, for example, your MQTT broker. The [integration for Home Assistant](#home-assistant) does not need this, because Home Assistant connects to Tablora. |

On the same MQTT broker, another organization uses topics that start with `tablora-<id>/` instead of `tablora/`. Give each its own user on the broker with only those topics, because
the broker decides who may read what. The topics for discovery by Home Assistant (`homeassistant/`) are shared.

**What the administrators of the server see:** the number of tablets and users, the storage in use and when the last backup was made. They can give themselves access, and then the log of the organization shows that.
But whoever manages the computer itself can always reach everything on it, so an organization has to trust you. The log of an organization shows when it was suspended or opened.

**One account for several organizations.** A user of the main organization can also work in others, with the same password, passkeys and two-factor authentication. Open the user under
**Users** and choose per organization: no access, administrator, a role, or separate permissions. Those always count for all tablets of that organization, because the server does not show you what is
in it. For somebody who takes care of the tablets everywhere, choose *Manage tablets, profiles and groups*. The log of the organization shows who gave, changed or took away access, and its
administrators see these users at the bottom of their own page **Users**, with `(server)` behind the name. An organization can do without users of its own. Access that you took away does not
come back with an older backup.

Such a user logs in at the address of the server, or of an organization with access, and switches with the menu at the top right. Every organization can be open in its own tab. If an organization
has a user of its own with the same name, that one goes first at its address; then log in at the address of the server. The same goes for logging in through the provider of the server. A browser
remembers one login per address of the server, so logging in with a user of an organization ends the login of the other account there. At a name of its own in DNS the menu is not there.

**All organizations at once:** with *All organizations, future ones included* you do not have to add somebody again for every new location. What you choose for one organization goes first, so you can
make an exception, also *No access*.

**Roles in every organization:** a role that you make under **Users > Roles** of the main organization can be given in the others too. Changing it then counts everywhere right away, so only who manages
the server can change a role that is used like that. The logs of the organizations show it, and an older backup does not change it back.

**Suspending** closes an organization completely, and nothing is deleted. Nobody can log in, tablets lose their connection and keep their last settings. **Removing** deletes everything
after you type the name. A last backup is made first, unless you turn that off. That is needed if the organization never chose a passphrase, or if its database is damaged.

**Backups** are separate as well. Each organization chooses its own passphrase, makes its own backups in `orgs/<id>` in the backup folder, and can download and restore them. A backup of the
main organization does **not** contain the others, and restoring it leaves the others as they are. So for moving to a new computer:

1. Copy the whole data folder while the server is stopped. That takes everything along. Or:
2. Restore the backup of the main organization, add each organization again, and let its administrator choose **Restore from a backup** on the page of the link. The tablets connect by themselves
   if the address and the certificate are the same, and the certificate is in the backup of the main organization.

A backup cannot be restored in an organization if another one on the same server has a tablet that is in it. Delete the tablet there first.

### Managing the server

The settings and backups of the main organization are also those of the server, and whoever has them can reach every account. So that is a right of its own: **Manages the server**, for
administrators of the main organization. Without it an administrator there manages the tablets and ordinary users, but not the settings, backups, other organizations, or the accounts of users
who have more access. Administrators from before version 0.9.9 keep this right; take it away from who does not need it. At least one user always has it.

**Forgot the password** of an organization: `docker compose exec tablora node src/reset.js --organization north`, then restart.

**Limits:** everything runs in one process. If the database of one organization is damaged, the others go on, and the page shows the reason. But an organization that keeps the server very
busy does slow down the others. For organizations that do not trust each other at all, a server for each is still the strongest separation.

## Two servers

With a second server, management goes on when the first one fails. One is **active**; the other one is **standby**: it copies everything continuously and can take over. This is off unless you
set it up. The tablets themselves keep working without a server, so this is about managing them, messages, alerts and the remote screen.

**What you need:** two computers with the same version of Tablora, that can reach each other on the https port (8443), and one address that leads to whichever is active. For that address there
are two ways:

- **A reverse proxy or load balancer** in front of both. Let it check `http://<server>:8080/ready`, which answers `200` only on the active server and `503` on the other one. For HAProxy:
  ```
  backend tablora
    option httpchk GET /ready
    http-check expect status 200
    default-server check inter 2s fall 2 rise 1
    server one 192.168.1.10:8080
    server two 192.168.1.11:8080
  ```
  Everything depends on that proxy now, so it should not be on one of the two servers.
- **A virtual IP address** that moves along, with keepalived on both servers (Linux) and this check:
  ```
  vrrp_script tablora {
    script "/usr/bin/curl -fs -m 2 http://127.0.0.1:8080/ready"
    interval 2
    fall 2
  }
  ```
  Use `state BACKUP` and the same priority on both, and add the check with `track_script`.

Use that shared address under **Settings > Address and certificate**. `/health` is something else: it only says that the program works, and is fine on both.

**Setting it up**

1. Make a secret and put the same file on both servers: `openssl rand -base64 32 > tablora-ha.secret`. On Linux the container has to be able to read it (`chown 1000`, `chmod 400`). Whoever has it can
   get all data. If you use `SECRET_KEY_FILE`, both need that same key as well. The servers check this, and never send either of them.
2. Fill in [docker-compose.standby.yml](../docker-compose.standby.yml) on both. `HA_PARTNER` is the address of the other server itself. No certificate has to be copied: the servers recognize each
   other by the secret, also with a certificate of their own, and notice it if something in between changes the connection. So there cannot be a proxy between them.
3. Start the existing server with `HA_ROLE: active` and the new one with `HA_ROLE: standby`. The standby server shows a page at `https://<its address>:8443` that tells whether it is up to date.
   **About Tablora** on the active one shows it too, and you get an alert if the standby server cannot be reached for five minutes.

Data that the standby server already had is not lost: it moves to `ha-old` in the data folder.

**What is copied:** the databases of all organizations, apps, files and the certificates. Changes follow within about a tenth of a second, uploaded files as fast as the network allows. If the active
server fails suddenly, you lose what was changed in the last moment, normally less than half a second, and files that were still being copied. When the servers were out of contact before that, you lose everything since then.
**Not copied** are backups: each server has its own folder for them, and only the active one makes them.

**Taking over by hand**

- Open the page of the standby server, log in as somebody who [manages the server](#managing-the-server) and choose **Take over**. Somebody who can only log in through a provider or with a passkey uses the command.
- Or on that server: `docker compose exec tablora node src/takeover.js`. With `--status` it only shows how it is doing.

If the active server can be reached, it hands over the last changes and stops. Nothing is lost, and it becomes the standby server. That is also the way for maintenance. If it cannot be reached, first make sure that
it is really off or cut off from the tablets, and confirm that on the page or with `--force`.

**Taking over by itself** is a choice, with `HA_TAKEOVER_SECONDS` (at least 15; 30 is a good start). The standby server then takes over after so many seconds without contact, plus a few to be sure. Set it to the same on both servers.

**Both active: the risk.** Two servers cannot know whether the other one is broken or only the network between them. If that network breaks while both still work, automatic takeover makes both active for a
while. Tablets and people then change things on two servers, and only one of the two can stay. Tablora does this about it:

- Every takeover gets a higher number. As soon as the servers reach each other again, the one with the lower number stops immediately, moves its own data to `ha-old/<date>` and follows the other one. Changes that were
  made there in the meantime are **not** combined; you have to look them up in that folder. It is a complete data folder, so you can start a separate server with it. The last five are kept, and they contain the same secrets as the server.
- With `HA_WITNESS`, an address with a port that both can reach, such as the router (`192.168.1.1:80`), a server that has lost both the other server and the witness knows that it is cut off itself. The standby server then does not take over, and the
  active one stops before the other one takes over. This covers a broken cable or switch port, the most common case.
- What stays possible: both reach the witness, but not each other. So connect both servers and the router to the same switch. If you never want two active servers, take over by hand only.
- The active server that lost everything around it only starts again once it can reach the other server, or when you decide so with `takeover.js --force`.

**After a takeover** everybody has to log in again, and tablets connect again by themselves. Commands that were waiting for an offline tablet still go out; one that was sent in the last moment can arrive twice, such as a message or a
restart. After a takeover without the other server, a waiting **factory reset** is cancelled, with an alert, because it may just have been called off and erasing cannot be undone. Start it again if it is still needed.
Rollouts and workflows go on where they were. An alert can be sent twice.

**Going back:** start the old server again. It notices that it was replaced and becomes the standby server, also with `HA_ROLE: active`, because that only counts the first time. When it is up to date you can take over there, but you do not have to.

**Updating both servers**

1. Update the standby server, and wait until its page says that it is up to date.
2. Take over on it. The new version is now in use.
3. Update the other one. Until then it follows, but cannot take over, because an older version cannot read the data of a newer one.

`reset.js` works on the active server. If taking over happens by itself, restart that server within the number of seconds that you chose.

**Stopping with two servers:** take the `HA_` lines out on the active server and turn the other one off first. Never start both without them.

## Settings, profiles and users

- All settings of the app are in the web UI. A **profile** applies to several tablets; settings can differ per tablet.
- A tablet can have **several profiles**, for example one for wifi, one for the kiosk and one for extra apps. If two profiles set the same thing, the highest one in the list of the tablet wins. Lists
  (apps, websites, permissions and settings of apps, Android settings, files, wifi networks, APNs, certificates, scripts) are added together. Profiles that contradict each other, such as installing
  and removing the same app, are refused.
- A profile consists of **modules**, such as Browser, Kiosk or Wifi networks. A new profile is empty: choose **Add module** for every part that it
  has to take care of. You can search there for a module or for a single setting. A field that you leave empty is not part of the profile, so the other
  profiles of the tablet decide, or otherwise the default. A module in which nothing is filled in is not kept when you save.
- **Users** get permissions per part (control, screen, files, apps, settings, location, usage, tablet management, user management) and per tablet. Only administrators manage
  rollouts, scripts and uploads, and only they can erase a tablet.
- **Tablet management** is for somebody who takes care of the tablets, but not of the server. It is the permission *Manage tablets, profiles and groups*: adding tablets with a QR code and
  removing them from Tablora, making and assigning profiles, and deciding which tablets are in a group. Controlling the screen or installing apps are separate permissions.
  - It needs access to all tablets, because profiles and groups reach all of them. It includes changing settings and the PIN. Through groups it also affects which tablets other users can see.
  - It does not include users (see below), the settings of the server, backups, the log, workflows, uploads, lost mode and the factory reset. In a profile, such a user sees which scripts run but cannot
    change that. A profile can let a tablet erase itself after too many wrong lock codes, and this user can set that too.
  - API tokens and service accounts never get it, also not through a role.
- **User management** is for a helpdesk, for example. It is the permission *Manage users*: making, changing, blocking and deleting users, and helping somebody who cannot log in any more.
  - It only reaches ordinary users with at most the same permissions and tablets. Administrators, others with this permission and users who work in other organizations are not in the list.
  - Somebody can give at most what they have, and not this permission itself. Roles, service accounts, API tokens and the log stay with the administrators.
  - Changing the permissions of somebody who manages users also changes whom they can reach, right away. API tokens and service accounts never get it.
- **New users** are always made by an administrator or somebody with user management, under **Users > New user**; nobody can sign up. The only exception is *Create users automatically* for a [login provider](#logging-in-through-a-provider),
  which is off by default. You choose how the user gets a password:
  - *An invitation by e-mail.* This needs the mail server under **Settings > Alerts**. If sending fails, you see the link and can pass it on yourself.
  - *A link that you pass on.* This works without a mail server. Use a way that only this person can read.
  - *You choose one now.*
  - A link works once, for 3 days. Until the user has chosen a password, nobody can log in with that account. On the page of the user you can make a new link, which ends the old one, or withdraw it.
    Another e-mail address also ends it. After restoring a backup no link from before works, so make new ones.
- **Blocking a user:** on the page of the user, with **Blocked**. It works right away in every browser and organization, and keeps the permissions for later. With **Last day of access** it happens
  by itself after that day. You cannot block yourself, and one administrator without a last day always remains. An older backup does not undo it.
- **A new password:** on the page of a user you can make a link with which the user chooses a new password, sent by e-mail or passed on by you. It works once, for a day, and the old password keeps
  working until then. Two-factor authentication stays on. On the same page you see when somebody logged in last, and **Log out everywhere** ends all logins, for example after losing a laptop.
- **Forgot password** on the login page is off by default. Turn it on under **Settings > General**; it needs the mail server and the address of this server. The link works for an hour. The page never says
  whether an account exists. Whoever can read the mailbox of a user can choose a new password this way, so combine it with two-factor authentication, which is still asked.
- **Messages about the account:** with a mail server, users with an e-mail address get a message when their password or address changes, two-factor authentication is turned on or off, a passkey is added
  or removed, or an account at the provider is added. After a change of the address it goes to the old one. They also get one when somebody logs in with their account in a browser that was not used for it
  before. Another address of the server, or a browser that deleted its cookies, counts as a new one. Logging in through a provider does not give this message, because the provider watches that itself.
- **Passwords** have at least 8 characters. Those that many people use, or that are mostly the user name, are refused when somebody chooses a new one. Existing passwords keep working.
- **Who has access:** under **Users > Who has access**, administrators see all users, service accounts and API tokens, with their permissions, tablets, second factor and when they were used last. It can be
  downloaded as CSV. Who manages the server also sees in which organizations those users work, but not which users other organizations have themselves.
- **Accounts that nobody uses:** after 90 days without use there is an alert about a user, service account or API token, once until it is used again. The number of days is under **Settings > General > Logins**; 0
  turns it off. Nothing is blocked by itself. A user from before this was kept only counts after the next login.
- **E-mail address:** optional for every user. Under **Settings > General** you can require it, for new users and for others as soon as you change them. Users without one can still log in.
- A **role** is a named set of permissions for several users, made under Users > Roles. A user has a role or own permissions, not both. Changing a
  role applies right away to everyone who has it. [Service accounts](#service-accounts) can have a role too. Which tablets a user may see is still chosen per user.
- **Assigning a profile:** on the page of the profile, under **Assigned to**, choose tablets, groups, or both. With **Except these tablets** you leave out
  tablets of those groups; the exception counts for every group of the profile, but not for a tablet that you chose itself. A tablet that is added to a
  group later gets the profile by itself, and loses it when it leaves the group. If the result would contradict the other profiles of a tablet, the
  change is refused.
- **Which one wins:** first the profiles of the tablet itself, then those of its groups in the order of the list under Profiles, and the default profile
  last. If you move the default profile up in the list of a tablet, the groups come after it.
- **Deleting the default profile** also takes it off the tablets and the open codes that have it. After that a tablet can be without a profile; the
  standard settings then apply, and it keeps a PIN. The default profile does not come back by itself, and a new profile with that name is an ordinary one.
- **Groups** bring tablets together, for example per floor. A tablet can be in several. Under Tablets you can filter by group and then select
  everything that is shown. A user can get access to a group instead of separate tablets: access then follows the tablets that are put
  into the group or taken out of it, right away. That is why only administrators and users with *tablet management* change groups. Settings come
  from profiles, which can be assigned to a group. A group can also [fill itself](#groups-that-fill-themselves).
- **Confirming:** ten minutes after logging in, the server asks for your password again (or a code from your authenticator app, or your passkey) for erasing a tablet,
  scripts, workflows, profiles, uploading apps, enrollment codes, moving a tablet, backups, users, [service accounts](#service-accounts), [API tokens](#api-for-other-systems) and the settings of the server. So an open browser is not enough to do the most harm.
- **Failed logins** are in the log, and too many of them give an alert. After 8 failures an address has to wait for 5 minutes, and after 20 failures a
  user name for 15 minutes, wherever they come from. Somebody who keeps guessing does not lock you out of a browser in which you logged in before.
- **Passkeys:** under your user name, **Account**, you can add a passkey, on a phone, a computer or a security key. You then log in with a fingerprint, face or PIN instead of your password
  and code. A passkey belongs to the address of the server, so a fake website cannot use it. Browsers only allow this on https with a name and a certificate that they trust, not on
  an IP address. The password keeps working. If the address changes, add a new passkey.
- **Logged-in browsers** are on the same page, with the place and time of their last use. Log out one of them, or all others. A login ends after 7 days.
- **How long a login lasts** can be set under **Settings > General > Logins**, from 8 hours to 30 days, also for who is logged in already. There you can also let it end without activity, after 15 minutes for example.
  A page that is only open does not count as activity. For a user of the server who works in other organizations the settings of the main one count.
- **Administrators only from some addresses:** on the same page you can fill in addresses or ranges, such as `192.168.1.0/24`. From elsewhere an administrator cannot log in, and a login that was taken along
  stops working. Other users are not limited. You cannot leave out the address that you are on. Behind a proxy this needs the setting for the [proxy](#server), because otherwise everybody has the
  address of the proxy. Locked out because the network changed? [Resetting the password](#server) on the server also empties this list. Restoring a backup keeps the list of now. The page of a
  standby server to take over does not look at it.
- **Users with permission to change settings** see the contents of the profiles on their own tablets only, and can assign only those.
- The **log** shows who did what. Search it by person, action, text and period, and download what you found as CSV. It is kept for a year, unless you choose another number of days under **Settings > General**. **Two-factor authentication** is turned on under your user name at the top of the page, **Account**, and can be made mandatory under Settings.
- **Mandatory two-factor authentication** also accepts a passkey instead of the code. Somebody who has a passkey and logs in with just the password has to show the passkey as well. So a user with only a passkey needs
  it on an address where it works; an administrator can remove a passkey that got lost. With several organizations, who manages the server can also make it mandatory in all of them, with *Also mandatory in all
  other organizations* under **Settings > General** of the main one. Their administrators cannot turn that off.
- **Company logo:** choose an image under **Settings > General**. It is shown at the top of every page and on the login page, so also to people who have not logged in.
  Each organization has its own. If its users log in at the address of the server, the login page shows the logo of the main organization.
- **Languages:** English, Dutch, German, French and Spanish, chosen per user at the top of the page. The language of alerts and of
  names in Home Assistant through MQTT is set under Settings; the integration follows the language of Home Assistant. Texts on the tablet itself follow the language of Android.
  The texts are in `server/public/i18n/`; the English text is the key. A new file there needs an entry in `LANGUAGES` in
  `web/src/i18n.js`.

## Groups that fill themselves

Choose **By rules** on the page of a group. Tablets then join and leave by themselves, and with that get or lose the profiles, workflows, areas and so on of the group.

- **Rules** are about the model, the manufacturer, the name in Tablora, the version of Android, the age of the security patch, the version of the MDM app, an installed
  app, the serial number or the [inventory](#inventory): the place, owner, note and the days until the warranty ends. Choose whether all rules have to fit, or at least one. While you edit, you see which tablets fit now.
- **Versions:** "is 8" also fits 8.1. A tablet that did not report something yet does not fit. There is no "is not".
- **When:** after a tablet connects or reports something new, after renaming it, after changing the rules, and every minute for the age of the security patch. An offline
  tablet keeps the last known values, and gets its other settings once it connects. A tablet only gets its settings again if its profiles really change.
- **By hand** you cannot add or take out tablets, and an enrollment code cannot contain such a group. If you change the group back to one by hand, it keeps the tablets that it has.
- **Installed app:** apps that came with the tablet only count if they were updated or are in a profile, as under [Reports](#reports).
- **If profiles contradict each other** on a tablet that joins or leaves, that tablet stays as it was for that group. The Groups page and the log show why, and it is tried again every minute.
- **Going in and out:** a profile of the group can change what a rule is about, for example by removing the app. After joining 5 times within an hour, the tablet stays out for a while.
- **Be careful with access and secrets.** The rules rely on what a tablet says about itself, and somebody who controls a tablet can change that, also its name when it is
  enrolled. The tablet then gets the profiles of the group, with for example wifi passwords, and the users, service accounts and API tokens with access to the group get access to the tablet. Choose tablets by
  hand where that matters. Users who do not manage groups cannot give a tablet a name or inventory with which it would change groups. Users who may install apps can influence a rule about an app.

## Logging in through a provider

Users can log in with an account that they already have, at Entra ID, Keycloak, Authentik, Authelia, Google or another provider with OpenID Connect. Set it up under
**Settings > Log in through a provider**. Everything that is needed at the provider is on that page.

- **What you need:** the https address of this server under **Settings > Address and certificate**, because the browser comes back to
  `https://<address>/api/login/oidc/callback`. Logging in this way only works on that address. If the address changes, change the redirect URI at the provider too; the links with accounts stay.
- **Certificate of the provider:** the server has to trust it. For a certificate of your own authority, mount the file in the container and set `NODE_EXTRA_CA_CERTS` to its path.
- **Linking:** a user logs in with the password and chooses **Link account** under their user name. An account is recognized by its fixed ID at the provider (`sub`), never by name or
  e-mail address, so nobody gets in by choosing the same name. Whoever manages the provider can log in as every linked user.
- **Creating users automatically** is off by default. With it on, somebody without a user gets one if a rule fits: a value of a claim, such as a group, gives a role and tablets. The first
  rule that fits counts. Such a user has no password. The rules are applied again at every login, and without a rule that fits there is no access any more. They never make somebody an
  administrator: give the user a password first, and then make them one by hand. From then on the rules no longer apply to that user. Somebody whom you delete comes back at the next login as long as a rule fits, so also remove
  the group at the provider.
- **Other organizations:** a rule of the main organization can also give its role in [other organizations](#several-organizations-on-one-server), in some or in all of them. If more than one rule fits, their organizations count
  together; if two are about the same one, the first wins. As soon as one rule is about organizations, the rules decide that for everybody without a password, again at every login. Otherwise you
  do it by hand, on the page of the user.
- **Password:** administrators can always log in with their password as well, also when the provider does not work. For other linked users you can turn that off, together with their passkeys.
- **Two-factor authentication** of Tablora is not asked when logging in through the provider, also if it is mandatory here. Make it mandatory at the provider. It is still asked
  after the password.
- **Confirming:** users without a password confirm by logging in again at the provider, in a new window. The provider has to tell when that happened (`auth_time`); otherwise Tablora refuses it.
- **Logging out** ends the login on Tablora, not at the provider. A login through the provider ends after 12 hours at most. Until then somebody who is blocked at the provider stays logged in;
  delete the user to end that right away.
- Failed logins are in the log with the reason, and count for the limits and the alert.

**Entra ID:** make an **App registration** for accounts in your own organization only, with the redirect URI as type **Web**, and a client secret under **Certificates & secrets**. The issuer is
`https://login.microsoftonline.com/<tenant ID>/v2.0`; addresses with `common`, `organizations` or `consumers` let in everybody and are refused. For automatic users, add a **groups claim** under
**Token configuration** and use the object IDs of the groups in the rules, or make app roles and use the claim `roles`. With very many groups Entra leaves them out; app roles
do not have that problem. Add the optional claim `auth_time` to the ID token for confirming. The secret expires, so write down when. Another registration gives other IDs, and then
everybody has to link again.

**Authentik:** make a provider of the type **OAuth2/OpenID**, confidential, with the redirect URI (strict) and a **signing key**; without that key it signs with the shared secret, which Tablora refuses.
The issuer is `https://<authentik>/application/o/<slug>/`, with the slash at the end. The claim `groups` holds the names of the groups and is part of the scope `profile`.

**Keycloak:** make a client with **Client authentication** on. The issuer is `https://<keycloak>/realms/<realm>`. Groups need a mapper of the type **Group Membership** with the claim
name `groups`; with **Full group path** on, the value is `/helpdesk`.

**Google** does not send groups. Use the claim `hd` for the domain of your organization. Google cannot be used for confirming, so give users who need that a password.

## The table of tablets

The **Tablets** page is a table. Click a tablet to open it, or the head of a column to sort. The numbers above it show how many tablets there are,
are online, are offline or need attention; click one to see only those. The buttons at the top right of the table choose the columns, filter and export what you see to
CSV. The columns and the order are remembered per user. Select tablets to do something with all of them at once.

There are columns for among others the last time a tablet was seen, the battery, the wifi signal, the IP address, the free storage, the version of the app and
everything that you save under [Measurements](#measurements). **Attention** shows problems first; point at it to see everything.

## Inventory

The page of a tablet shows its serial number, the MAC address of its wifi and, if it has a SIM slot, its IMEI. The app reads these as Device Owner; not every tablet
gives all of them. The MAC address is that of the hardware. Android can show another one to every wifi network, so your router may not know this one.

Under **Inventory** on that page you write down what the tablet does not know: its place, its owner, the end of the warranty and a note. This needs the permission to change
settings, and everyone who sees the tablet can read it. It is in the columns of the table, in the report **Inventory**, which you can download as CSV, and in the rules of
[groups](#groups-that-fill-themselves). Other systems change it with `PATCH /api/devices/ID` and `{"inventory": {"place": "Hall"}}`; fields that you leave out stay as they are. A tablet that is enrolled again is
a new one for Tablora, so copy what you wrote down first.

## Several tablets at once

Tick tablets on the **Tablets** page and choose an action. You only see actions that you have permission for.

- **Rename:** `{n}` becomes a number, in the order shown. You see the new names before you save them.
- **Install app** offers the newest version of every uploaded app that is not held back or in the cooldown. Installing and uninstalling wait for a tablet that
  is offline. An app that is in a profile under Apps comes back after uninstalling.
- **Send file** only works for tablets that are online, and overwrites a file with the same name. To keep a file on tablets, put it in a
  profile.
- **Run script** is for administrators, see [Shell scripts](#shell-scripts).
- Afterwards you see for each tablet what was done, or why it failed.

## Apps, files, wifi and certificates per profile

- **Apps:** upload APKs under **Updates & apps > Apps** and list the package names in the profile, under Apps. Tablets install and update
  them silently, and remove or hide unwanted apps.
- **Apps that consist of several APKs:** upload the whole bundle, as `.apks` (from bundletool), `.xapk` or `.apkm`. Every tablet installs the base and the
  parts for its processor, screen and languages. If you change the language of a tablet later, install the app again. Not possible are encrypted bundles, bundles with
  extra data files (OBB), and Tablora itself. Tablets with an older version of the MDM app do not get a bundle; the page of the tablet, the rollout and compliance say so.
- **Files, wifi and certificates** are modules of a profile. Upload the files first, under **Updates & apps > Files for profiles**. Tablets check them when they connect, after a change and every few
  hours. What you take off the list is removed again, except a wifi network that is in use. The server stores wifi passwords
  readable and sends them to the tablets, so use https and encrypt your backups.

### Wifi with a business login

Choose **Business login (802.1X)** as the security of a wifi network, for networks where every tablet or user has its own login at a RADIUS server.

- **Methods:** PEAP and TTLS with a user name and password, and TLS with a client certificate. In the user name, `{name}` becomes the name of the
  tablet. With TLS an empty user name becomes the name in the certificate.
- **The server is always checked**, because Android refuses such a network otherwise. Fill in the name in the certificate of the RADIUS server, and
  upload the certificate of the CA that signed it. An app cannot choose the CAs of Android itself, so for a public CA you upload its root certificate.
- **Only over https:** a tablet that uses http does not get these networks and keeps what it had. Passwords are never shown again; leave the
  field empty to keep one.
- **Try it on one tablet first.** Tablora sees that Android accepted the settings, not that the RADIUS server accepts the login. Keep another network
  in the profile until it works.

### Client certificates

With a client certificate and its private key a tablet proves who it is, to wifi with TLS or to a server. Upload a `.p12` or `.pfx` file with its
password, or PEM files, with an RSA or EC key.

- **A certificate per tablet** is the normal case. In the profile, fill in a name for the certificate at the wifi network, such as `wifi`, and add a
  certificate with that same name to each tablet, under **Settings** on its page. One in a profile is shared by all its tablets; that of the tablet itself goes first.
- **Also for apps** puts the certificate in the credential storage of Android. If there is only one, every app that asks for a certificate
  gets it, without a question. Taking it off the profile or tablet removes it again.
- **Before it expires** you get an alert, 30 days ahead unless you change that under **Alerts**. Tablora does not renew certificates (no SCEP).
- **Private keys** go to the tablet over https only and are never shown again. The server stores them readable, unless the database is
  encrypted, and they are in the backups, so encrypt those too.

## The MDM app: from GitHub or your own

The app on the tablets is Tablora itself, the MDM app. Choose once where it comes from, because a tablet refuses an app with another signature until you reset it.

- **From GitHub (recommended):** choose **Use the app from GitHub** under **Updates & apps > Apps**. The server looks for a new version every day, and after an update of the server.
  It never takes an app that is newer than the server, and refuses one that is not signed with the key of Tablora.
- **New versions are held back** until you release them or make a staged rollout; only the very first one is ready right away. Turn off **Hold back** to skip that. Tablets then update by
  themselves if their profile says so.
- **Your own build:** make your own key, build the app and upload it, as in the [README](../README.md#2-get-the-app). Tablora then does not fetch the app from GitHub. Do you already
  have tablets with your own build? Nothing changes for them.
- **No internet on the server?** Download the app from the [releases page](https://github.com/Bassiie/Tablora/releases) and upload it.

## Apps from an F-Droid repository or GitHub

Under **Updates & apps > Apps > Automatic sources** the server fetches new versions of an app by itself, once a day. Only administrators can add a source.

- **F-Droid:** fill in the address of a repository, such as `https://f-droid.org/repo` or `https://apt.izzysoft.de/fdroid/repo`, and the package name of the app. The repository needs the
  current kind of index (`entry.json` and `index-v2.json`). The list of apps of f-droid.org itself is over 80 MB, and is downloaded again when it changed, once for all its apps together.
- **GitHub:** fill in a public project as `owner/name`, and the name of the file in its releases, with `*` for the part that changes, such as `app-*-arm64.apk`. Exactly one file of a release has to fit. If
  there are more, the page shows their names.
- **Hold back:** is on by default. A new version then waits under **Available APKs** until an administrator releases it or makes a staged rollout. If you turn it off, tablets with the app in their
  profile install every new version by themselves, so whoever controls the source decides what runs on them.
- **Hold back or cooldown?** Hold back waits for a person, whatever the age. For updates without a person but not right away, turn off **Hold back** and set a [cooldown](#cooldown-for-new-versions).
- **What is checked:** everything goes over https, and the size and SHA-256 that the source gives have to match. The first version that arrives, or the newest one that you uploaded, decides which app it is and who signs it. Anything with another
  signature is refused, and Android would do the same. Tablora does not check the signature of the F-Droid index itself, so check the first version when it matters.
- **Older versions** are never fetched, and a version that you delete does not come back. Nothing is deleted by itself, so remove old versions now and then.
- **An alert** tells about a new version, and about a source that failed three times in a row. Turn it off per channel under **Settings > Alerts**.

## App permissions and app settings

In a profile, or for one tablet, under **App permissions and app settings**. If a tablet with the current version of the app is online, you can
choose from its apps and from what an app asks for. Otherwise type the names, such as `com.example.app` and `android.permission.CAMERA`.

- **Permissions per app:** allow, refuse, or let the user decide. With the first two, nobody can change it on the tablet. This also works for an
  app that is installed or updated later.
- **When an app asks for a permission:** ask the user, or always allow or refuse. This only counts for apps without a rule, and answers that were
  given earlier stay, also when you change this back.
- **What Android refuses** is shown with the tablet, and counts for compliance. Since Android 12 it can refuse to allow the location, camera,
  microphone, physical activity and body sensors, depending on how the tablet was set up. Refusing them is possible, except for some apps that came with the tablet. For the location in
  the background, also allow the location itself. The permissions of Tablora itself cannot be changed.
- **Settings of apps** only work for apps that were made for it ("managed configurations"), such as many browsers and business apps.
- **Groups of settings:** some apps have settings that consist of several parts, or a list of those. OEMConfig apps, with which a manufacturer such as Zebra or
  Samsung lets you change the device itself, work this way. Add the group first and then the settings in it; what you do not add is not sent. Groups can be at most 8 levels
  deep, and all settings of apps together at most 64 kB. Tablets with an older version of the MDM app do not get groups. Tablora does not show whether the app
  carried out a setting; look for that in the app itself.
- **Secrets:** the values are readable for everyone who may change settings, and they are in backups, so encrypt those. They are not in the
  log, reports or diagnostics.
- **Several profiles** are added together. If two have a rule for the same permission or the same setting of an app, the highest profile wins; a group counts as one setting. If you
  change the list for one tablet, that tablet has its own list from then on.
- **Taking a rule away** gives the choice back to the user; the app keeps the permission until somebody changes it. A setting of an app is
  cleared.

## Global and system settings of Android

The module **Android settings** of a profile sets values in the tables `global` and `system` of Android, like `adb shell settings put` does. For example
`global stay_on_while_plugged_in` = `7`, or `system font_scale` = `1.15`.

- **Android decides what is allowed.** Tablora can set a few of them as the owner of the tablet. Most others need the permission
  `WRITE_SECURE_SETTINGS`, which Android only gives over USB: `scripts/provision.ps1` (or `.sh`) does that. After setting up with a QR code you can still give it with
  `adb shell pm grant nl.tablora.agent android.permission.WRITE_SECURE_SETTINGS`. What Android refuses is shown with the tablet, and counts for compliance.
- **Settings that Tablora takes care of itself**, such as the screen timeout or private DNS, are refused here; the message says which module has them.
- **Taking a line away** puts back the value from before.
- A wrong value can make a tablet hard to use. Try it on one tablet first.

## Shell scripts

Administrators can run shell scripts on tablets. Make them under **Configuration > Scripts**, and run them in one of these ways:

- **By hand:** on the **Script** tab of a tablet, where you can also type one. You see the output and the exit code. The tablet has to be online, and a script
  gets 45 seconds.
- **On several tablets:** tick them under Tablets and choose **Run script**.
- **From a profile:** with the module **Scripts**, once per tablet or after every start. A script that runs once, runs again when its text changes. It gets
  5 minutes. One that fails is tried again at the next check, at least every few hours, and until then the tablet is not compliant. A script during which the app
  or the tablet stops three times is given up until you change it.

What to know:

- **A script has the rights of the Tablora app**, not those of root or of `adb shell`. Reading properties, working with files in the shared storage and
  network commands work. `settings`, `input`, `pm grant`, `reboot` and most of `dumpsys` do not. Use the settings of a profile for those things where they exist.
- It runs with the `sh` of Android, and starts in the shared storage if the app may manage files. Everything that a script starts is stopped when it ends.
- **Only administrators** can make or run scripts, whatever permissions others have, because a script can read what the app knows. The log says who ran which
  script, but not its text or output.
- Do not put passwords in a script. They are readable for administrators and in backups.

## Updates

Build with a higher `-VersionCode`, always with the same signing key, and upload the APK under **Updates & apps > Apps**. Every app has one line there, with the newest version chosen; choose an older one
in the list to install or delete that. Three ways to install it:

- **Automatically:** turn on automatic updates in the profile.
- **By hand:** per tablet or on all tablets.
- **Staged:** upload with **Hold back for a staged rollout** and create a rollout under **Staged rollouts**. Test tablets go first; the next stage starts after
  the waiting time. Failures, or a tablet that stays silent for 30 minutes, pause the rollout.
  - **Start later:** fill in a start time to schedule the rollout. Until then the version is held back, and tablets that you add in the
    meantime take part too. If the server is off at that time, the rollout starts once the server is back. If you cancel it, the version
    stays held back until you release it.
  - **Daily times:** new installations and stages only begin between these times, for example at night, in the time zone of the browser
    that you set them with. An installation that has already begun is finished.
  - **Backup:** a scheduled rollout from a backup only stays if it is still scheduled on the server at that moment. Otherwise it is
    stopped and mentioned in the log, so an old plan never starts unexpectedly.

### Cooldown for new versions

Under **Updates & apps > Apps > Cooldown for new versions** you choose how many days old a version from an automatic source has to be before tablets install it by themselves, so that there is time to find out
about a faulty or malicious one. It is off (0) by default, and also counts for the MDM app from GitHub. **What you upload yourself never waits.**

- **Until then** the version has the label **In cooldown until** with the time. Tablets keep what they have, or get the newest version that is old enough.
- **Release** makes that one version available right away. Installing by hand and staged rollouts do not wait for the cooldown either, and after a finished rollout the version is released.
- **The age** counts from the date that F-Droid or GitHub gives, or without one from the moment of fetching. Whoever runs an F-Droid repository decides which date is in it.
- **Held back** is separate: a version that is held back stays that way after the cooldown, until somebody releases it.
- **A change** of the number of days also counts for versions that are already there, unless they were released. The very first version of the MDM app never waits, because without it no tablet can be added.

### Updating Android from a file

Normally Android fetches its own updates, at the times that the profile allows. **Updates & apps > Android updates** is for when that is not enough, for example without an
internet connection. An administrator uploads the update file (OTA) of the manufacturer there, chooses tablets and installs it.

- **The file** has to come from the manufacturer, as the original zip file. Many manufacturers, such as Samsung, do not publish these; then this does not work. Android itself checks the signature.
- **Which tablets:** the page shows which tablets fit the model and the version in the file, and why the others do not. A file with a complete update works from every older version.
- **On the tablet:** the app needs Device Owner, twice the size of the file plus 0.5 GB of free storage, and wifi without a data limit. A download that breaks off goes on later. Android wants a charged battery.
- **Restart:** the tablet restarts by itself when the update is ready, also while somebody uses it. With a lock code it stays offline until somebody enters that. If it still has the old version after the
  restart, you see that on its page, in the log and as an alert about a failed installation.
- **Offline tablets** start once they connect, within a week. You can cancel as long as Android is not installing.
- **Not in backups:** the files are too large for that. Upload them again after moving to another server. A standby server does get them.

### If Play Protect blocks an update

On tablets with the Google Play Store, Play Protect can stop an app that it does not know. That includes Tablora, because Google has not approved it and many people sign it with a key of
their own. In a locked kiosk the warning is not visible, so the installation fails after about a minute with `INSTALL_FAILED_VERIFICATION_FAILURE`. This can
happen again with every update. To install it anyway, somebody has to be at the tablet:

1. Unlock the kiosk, with the PIN or on the page of the tablet.
2. Start the installation again, under Updates & apps > Apps.
3. Tap **More details** and then **Install anyway** on the tablet. Play Protect ignores taps from the remote screen.

Or connect the tablet over USB with USB debugging on, and run `adb install -r dist/tablora.apk`. So try an update on one tablet first, before you roll it out.

**When a page cannot be opened**, for example because its server is off, the tablet shows a page with the reason and a button to try again. It also tries again by
itself. For the start page this includes the errors 404, 410 and 500 and higher of its server. You can set your own message and the time between attempts in the profile.

Android's own updates are planned in the profile, under Android updates: a time window, postponing, and a yearly period without updates.

## Several apps in the kiosk

Set **Kiosk shows** to **Menu with several apps**, in the profile under Kiosk, and choose the web pages and apps. The home button leads back to the menu.
Returning from an app after inactivity needs the permission for the remote screen, because that is how Tablora sees whether someone is
still using the app.

**Look of the menu**, in the same profile, sets the colours, a background image, a logo, a text, a clock and the size of the icons. Upload images under
**Updates & apps > Files for profiles** first. The tablet downloads them by itself, and needs the permission for file management for that. It scales large photos down. As
long as an image is missing, you see the background colour.

## Browser rules

These settings are in the profile under **Browser rules**. They need a recent version of the app; the settings page tells you if a tablet is too old.

- **Writing an address:** `example.com` is the website with all its subdomains, `example.com/shop` only that part of it, and `example.com:8123` only
  that port. Capitals make no difference. What comes after a `?` or `#` cannot be used.
- **Blocking always wins.** If something is allowed, in **Allowed web addresses** or in **Allowed websites**, nothing else opens. The latter takes exact
  names only, without subdomains. The websites of the start page and of the pages in the menu are always allowed. If you allow only a part of such a
  website, that limit counts, and besides it only the page itself opens.
- **What is checked:** every page that opens in the browser, by a link, a redirect, a form, going back or forward, a new window (which opens in the same
  screen) or a script that changes the address. With only **Allowed websites** filled in, just links and redirects are checked, as before.
- **What is not checked:** images, scripts, videos and frames inside an allowed page, and other apps in the menu. A page that an administrator opens
  from the server is shown as well, but its links are checked. Websites decide themselves what an address does, so to keep people out of a part,
  use the permissions of that website too.
- **Never possible** in the browser: links to other apps, such as `tel:` or `market:`, downloads, choosing files, and opening a page with an invalid
  certificate.
- **Clearing browsing data** removes cookies, logins, storage, cache and history of the browser in Tablora, not of other apps. If the tablet is off at
  the daily time, it happens a day later. Start pages that need a login, such as Home Assistant, then ask for it again.

## Restrictions

**New secure kiosk** on the Profiles page starts a profile that locks a tablet as well as possible: kiosk mode, and no safe mode, factory reset, USB debugging, file transfer,
SD cards or installing apps by hand. You can change everything before saving. Check that the tablet works before you hang it up, because repairing it over USB is then no
longer possible.

Under **Restrictions** in a profile you block parts of the tablet, such as USB, Bluetooth, the hotspot, the microphone or uninstalling apps.
An older version of the app on the tablet ignores restrictions that it does not know, so update the app first.

- **Do not cut the tablet off:** blocking VPN connections also stops a VPN that is in use, and blocking roaming stops mobile data abroad.
  If the tablet reaches the server that way, you can only undo it after giving it another connection, such as wifi. The VPN app that you
  choose under [Network](#network) keeps working when VPN connections are blocked.
- **Apps from the profile** are still installed and removed when doing that by hand is blocked.
- **Turning a restriction off** gives the choice back to the user of the tablet. What Android turned off because of it, such as Bluetooth,
  roaming or a VPN, may have to be turned on again by hand.
- **Screenshots:** when these are blocked, they are allowed again for as long as somebody watches the remote screen.
- **Texts of Android**, a module of its own, sets what the lock screen says and what Android tells somebody who tries to change a blocked setting.

### Factory reset protection

Blocking a factory reset only stops the one in the settings. Somebody who holds the tablet can still reset it through the recovery menu, and then use it. With the module
**Factory reset protection** the tablet asks for one of your Google accounts after such a reset.

- **Id of the account:** Google wants a number, not an e-mail address. Open [people.get](https://developers.google.com/people/api/rest/v1/people/get), choose **Try it**, fill in
  `people/me` as `resourceName` and `metadata` as `personFields`, and log in with the account. The number is behind `"id"` in the answer.
- **Use an account that you will not lose,** and preferably two. Without them nobody can set up the tablet after such a reset, and Tablora cannot help either.
- **Test it on one tablet first.** It depends on Google Play Services and on the manufacturer: a tablet without them does nothing with it or says so under Compliance.
- **Factory reset from Tablora** removes the protection, so you can set up the tablet again. A tablet in lost mode keeps it.
- **Off** also means that a Google account of a user no longer locks the tablet after a reset.

## Screen lock

Under **Screen lock** in a profile you require a lock code, lock the tablet after a while, erase it after wrong codes and turn off parts of the lock screen.
These need Device Owner. On the page of a tablet you can lock it, and administrators can set or remove its lock code. This needs https, and the tablet has to be online.

- **After a restart, a tablet with a lock code is unreachable** until somebody enters the code on the tablet: Android starts no apps before that, so
  Tablora neither. This also counts for restarts because of an Android update, and for a lost tablet. That is why a lock code does not go
  together with kiosk mode. If somebody sets a code on a kiosk tablet by hand, its page warns you.
- **Changing the code of a tablet that already has one:** Android first wants to see the current code. Try to change it once, enter the
  current code on the tablet, and then change it from the server. If nobody knows the code, only a factory reset helps.
- **Remember the code.** Tablora does not store or log it, and does not keep it for a tablet that is offline.
- **A required code is not set by itself:** the tablet asks its user for one. Under **Compliance** you can report tablets without a code that is strong enough.
- **Erasing after wrong codes** erases everything and cannot be undone. It also works when a factory reset is blocked.
- **After updating the app** from a version without these settings, Android may refuse some of them until you restart the tablet. You see that with the tablet.
- **Taking the settings away**, or giving up Device Owner, undoes the rules. The lock code itself stays until you remove it, so do that first.

## Network

Under **Network** in a profile, or for one tablet, you choose a VPN, a proxy, rules for wifi and private DNS. The tablet needs Device Owner and a
version of the app that knows these settings; compliance tells you if the app is too old.

- **VPN that is always on:** Android starts the VPN app by itself, also after a restart. Install the app through the profile and set up the VPN in
  it. If the app is not on the tablet yet, the setting waits for it. Not every VPN app supports this; compliance shows it if Android refuses the app.
- **No network without the VPN:** nothing gets through as long as the VPN is not connected, except the system and Tablora itself, so you can still
  manage the tablet. The web pages in the kiosk are part of Tablora, so they also work without the VPN. When the VPN is connected, Tablora uses it
  like all other apps, so the server has to be reachable through the VPN.
- **Proxy:** a recommendation of Android. The start page and most apps follow it, but an app may ignore it, so it is not a way to block anything.
  Tablora connects to its own server directly, and only tries the proxy if that fails. A wrong proxy therefore does not make the tablet
  unmanageable, but it does stop web pages. A proxy that asks for a password is not supported.
- **Wifi rules** also apply to the networks in the profiles. Networks that do not fit are refused when you save, also the one in a QR code. The
  lists of several profiles are added together. The server does not know which network a tablet uses now, so check that it is allowed.
- **Private DNS:** a server of your own must answer before Android accepts it. If it does not know the names in your network, local names such as
  `homeassistant.local` may stop working. Without this setting again, private DNS becomes automatic, as on a new tablet.

### If a network setting cuts off the tablet

The tablet tries out every change in these settings, also turning something off:

1. It only applies a change while it is connected to the server.
2. If it reaches the server for a minute with everything in effect, the change is final. From then on, being offline changes nothing.
3. If it cannot reach the server for about 3 minutes, it goes back to the previous network settings.
4. That could also be because the server was down. So once the server answers again, the tablet tries the change a second time. If that also
   fails, it keeps the previous settings and compliance shows the problem. In total this takes about 7 minutes.

- A restart does not end the trial; the 3 minutes then start again.
- As long as the VPN app is missing, or the VPN is not connected, the trial stays open. The page of the tablet then shows **Being tried out**.
- **Trying refused settings again:** change them, save, wait until the tablet has them, and change them back.
- All network settings are tried and put back together. The [restrictions](#restrictions) are not part of this.
- What breaks after the trial, for example because the VPN server changes, is not undone.
- Giving up Device Owner clears all these settings.

## Mobile networks (APN)

An APN tells the modem how to reach the network of the provider. Android knows those of most providers, so you only need this for a private APN, a SIM card for
devices, or a small provider. Add the module **Mobile networks (APN)** to a profile and fill in what the provider gave you.

- **MCC and MNC** together are the first 5 or 6 digits of the number of the SIM card (IMSI). An APN is only used with a SIM card that has them, so one profile can
  hold APNs for several providers. With two SIM cards, the one for mobile data counts.
- **Android uses only these and no others** as soon as there is one for the SIM card. So add everything that the provider needs, for example one for MMS too. For calls
  over the mobile network (VoLTE) that can be one for IMS. The server refuses a list without an APN for internet. With a SIM card that none of them is for, Android uses its own again.
- **Passwords** are treated like those of wifi: never shown again, leave the field empty to keep one, and included in backups. They are only encrypted on their way to the tablet over https.
- **Changing something** interrupts mobile data for a moment. The tablet compares, so saving a profile without a change in an APN does nothing.
- The page of the tablet shows under **APNs** what it does with them. If Android refuses one, compliance shows which.
- A tablet without a mobile network ignores them and says **Not applicable**. That is no problem for compliance.
- Giving up Device Owner removes them, and Android then uses its own.

### If an APN cuts off the tablet

As with the [network settings](#if-a-network-setting-cuts-off-the-tablet), every change is tried out first, also removing an APN:

- If the tablet reaches the server over mobile data for a minute, the change is final.
- If mobile data does not work for about 3 minutes, the previous APNs come back. Once the server can be reached again, there is a second attempt. If that fails too, the
  tablet refuses these APNs until you change them, and compliance shows it.
- **Over wifi nothing can be tried out.** The trial then waits until the tablet is without wifi, even if that takes weeks. Time with mobile data turned off or in airplane mode does not count, and time without coverage only for a tenth.
- If the tablet never reached this server over mobile data before, for example because the server is only on your own network, a working internet connection is enough.

## Lost or stolen tablet

Administrators can turn on **Lost mode** on the page of a tablet, with a message, a phone number and an alarm if you like. The tablet
then shows only that, also after a restart. The PIN and earlier unlocks do not work, and it also locks if kiosk mode is off. Ending
lost mode brings back the previous situation. Remote screen, restart and factory reset keep working.

- **A tablet only locks, changes or unlocks once it has a connection to the server.** The request does not expire. The page shows whether
  the tablet has confirmed it. Keep the tablet reachable: outside your network it needs a way to your server, such as a VPN.
- **Location:** as long as it is lost, the tablet reports its location at least every 15 minutes, also if that is off in its settings. See
  [Location](#location).
- It needs Device Owner, and a version of the app that knows lost mode; the page tells you if the app is too old.
- It does not protect against a reset through the recovery menu of Android, unless you use [factory reset protection](#factory-reset-protection), or against someone who
  already has access over USB debugging.
  To erase the data, use **Factory reset**.
- Restoring a backup also restores which tablets are lost. Check this afterwards.
- End lost mode, and wait for the tablet to follow, before you delete a tablet from Tablora. Otherwise it stays locked and has to be reset.

## Location

Tablets do not report their location unless you turn that on in the profile or for one tablet, under **Location**. The page of the tablet then
shows the last position and the history. The notification of the app says that the organization can see where the tablet is.

- **Who sees it:** administrators, and users with the permission **See where tablets are and were**. Nobody else gets that permission by itself.
  Locations do not go to Home Assistant. They are part of backups, so encrypt those.
- **Interval:** every 15 minutes by default. Android moves it a little to save battery, more so when the tablet sleeps. In between, the app does
  not listen to the location. Without a connection the tablet keeps the last 1000 positions and sends them later.
- **Android:** the app gives itself the permission for this, as Device Owner, and turns on location. If location was off before, the app
  turns it off again when reporting stops. Google Play Services are not needed. Indoors, a tablet without them often finds no position; the
  diagnostics show the reason.
- **Locate now** asks for the position once, also if reporting is off. It needs the permission to control, and an online tablet.
- **When you turn it off,** the server refuses positions right away, also from a tablet that has not heard about it yet. The history stays until
  it is too old. Only administrators can delete it earlier, and the log mentions that.
- **Settings > Location:** positions are kept for 30 days, unless you choose another number.
- **Map:** off by default. If you turn it on under Settings, the browser gets the map from openstreetmap.org. That organization then sees the
  IP address of the browser, the address of this server and which part of the map is shown, so roughly where your tablets are. Without the
  map nothing is requested; a link opens a position in OpenStreetMap only when you click it.

## Usage of apps and mobile data

Under **Usage and mobile data** in a profile, or for one tablet, you choose what a tablet reports about its apps, and a limit for mobile data. Everything
is off by default. The page of the tablet then shows it under **Usage**: a chart per day and a table per app, for a period that you choose.

- **Who sees it:** administrators, and users with the permission **See the data usage and screen time of apps**. Nobody else gets that permission by
  itself. It does not go to Home Assistant. It is part of backups, so encrypt those.
- **Privacy:** how long somebody uses which app says a lot about that person. In many countries you need a good reason for it and have to tell the person. While one
  of the two is on, the notification of the app says that the organization can see how apps are used. Nothing from before you turned it on is reported, except that data starts at the
  last even hour (UTC), because Android counts data in blocks of two hours.
- **Data usage per app** is separate for mobile data and wifi. The total comes from Android and includes the system, a hotspot and apps that were removed, so
  it can be more than the apps together. Networks other than mobile and wifi, such as a cable, are not counted. Apps that share an id with Android show up under the name of one of them.
- **Screen time per app** is how long an app is in front with the screen on. The kiosk and its web pages count as Tablora. Android has no way for a Device Owner to
  allow this by itself. `scripts/provision.ps1` (or `.sh`) does it over USB. After setting up with a QR code, somebody has to do it once: unlock the kiosk, open the admin menu
  and choose **Allow seeing the screen time of apps**, or run `adb shell appops set nl.tablora.agent GET_USAGE_STATS allow`. Until then the page of the tablet says so, and everything else works.
- **How often:** about every hour, but only while the tablet is awake, and with **Update now**. Days are those of the time zone of the tablet. Without a connection the tablet keeps up to 40 days and sends them later.
- **When you turn it off,** the server refuses new reports right away. What is stored stays until it is too old. Only administrators can delete it earlier, and the log mentions that.
- **Settings > Usage of apps:** days are kept for 90 days, unless you choose another number.
- **Reports > Usage** has the totals per tablet, and **Usage per app** every app per day as CSV.

### Limit for mobile data

Fill in the limit in MB (1000 MB is 1 GB) and the day on which your subscription starts a new month. The tablet counts itself, also without a connection to the server, including
what it used earlier in that month and while roaming. Your provider can count differently, so stay a little below your subscription.

- **Alerts:** one at the percentage you choose and one at the limit, once per month, by e-mail or webhook like all [alerts](#motion-alerts-and-backup). Workflows can start with them too. An alert has no amounts in it, because everybody who may see the tablet sees it.
- **Block mobile data for apps:** Android then refuses all mobile data to all apps, in front and in the background. This ends by itself in the new month, and also when you raise the limit, turn it off
  or give up Device Owner. A restart changes nothing. The tablet notices the limit within some megabytes, but a fast download can go over it.
- **What keeps working:** Tablora itself, with the web pages in the kiosk, so those keep using data. Also Android itself, VPN apps, the app that makes calls over the mobile network, and the apps that you
  except. Android does not let anybody block other apps that are a device administrator.
- **Wifi:** Android does not block mobile data as such, but every metered network. That includes wifi that Android or the user sees as metered, such as the hotspot of a phone. Other wifi is not limited.
- The tablet goes by its own clock. **Block changing the date and time** prevents that somebody starts a new month by hand.

## Security log and network log

Under **Logs of the tablet** in a profile, or for one tablet, you turn on two logs of Android. Both are off by default. The page of the tablet shows them under **Logs**, and **Reports** gives them
as CSV.

- **Security log:** failed attempts to unlock, USB debugging and the commands that were run with it, started, installed and removed apps, storage that was connected, certificates, wifi and Bluetooth, and
  policies that changed. Which of these a tablet writes down depends on its version of Android.
- **Network log:** which app looked up or connected to which address, and how often, added up per hour. Never what was sent, but this does show which websites somebody visits. Web pages in
  the kiosk count as Tablora.
- **Privacy:** these logs say a lot about a person. In many countries you need a good reason for them and have to tell the person. While one is on, the notification of the app says so, and for the network
  log Android shows a notification of its own.
- **Who sees it:** administrators, and users with the permission **See the security log and network log of tablets**. Nobody else gets that permission by itself. The logs do not go to Home Assistant. They are
  part of backups, so encrypt those.
- **Delay:** Android hands over the events in parts, often after one or two hours. Without a connection the app keeps them and sends them later, up to 400 parts.
- **When you turn one off,** the server refuses new events right away. What was stored stays until it is too old: 30 days, unless you choose another number under **Settings > General**. Only administrators can
  delete it earlier, and the log mentions that.
- **Needs** Device Owner, and no other users on the tablet. If Android refuses a log, the tablet is no longer compliant and shows why.

## Areas

An area is a circle around a place. Administrators make them under **Areas**, for all tablets or for groups, and choose the centre by typing
coordinates, taking the last position of a tablet, or clicking on the map if that is on. A [workflow](#workflows) can then do something when a
tablet enters or leaves the area.

- **Only for tablets that report their location.** The interval under **Location** decides how quickly a change is noticed. If reporting is turned
  off, the server no longer knows whether the tablet is inside, and nothing happens.
- **Accuracy:** a tablet is inside when its position is in the circle with its whole margin of error, and outside when it is at least 25 metres
  past the edge in the same way. Anything in between changes nothing. Positions indoors are often not accurate, so take 200 metres or more.
- **Not a crossing:** the first position that is known, and a new or moved area.
- **Without a connection** a tablet sends its positions later. A crossing from more than half an hour ago then only corrects what the page shows and
  starts no workflow. Keep this in mind for tablets that lose their wifi when they leave the building.
- **Who sees it:** administrators, and users with the permission to see the location of that tablet, on its **Location** page. Messages and
  commands of such a workflow show "Tablora" as the sender instead of the name of the workflow. Do not write the place in the text of a message if
  others may not know it.
- **Deleting** an area is only possible when no workflow uses it, and deleting a group when no area uses it.
- **Backup:** restoring one does not change where the tablets are, so it causes no crossings.

## Remote screen

Open the **Screen** tab of a tablet to see and operate its screen. This needs the permission for the remote screen, both for the user and on the tablet.

Click, drag, hold and type as you would on the tablet. The scroll wheel swipes over the place where the pointer is; with Shift it goes sideways.

The buttons above the screen are those of Android: back, home and recent apps. The rest is under **Actions**, or under the right mouse button on the screen:

- **Kiosk on** and **Kiosk off** lock or unlock the kiosk. It never stays off by accident: you choose for how long, see [Unlocking the kiosk](#unlocking-the-kiosk).
  To turn kiosk mode off for good, change the settings.
- **Screen on** and **Screen off**.
- **Black screen**, see below.
- **Restart tablet**. A tablet with a lock code stays offline afterwards, until somebody enters the code on it.

### Smooth video

Without anything else you see about 3 separate images per second. With a permission of Android for recording the screen, the tablet sends smooth video
instead. The icon next to **Actions** tells which of the two you see. Click it to see why, and to ask for the permission.

- **Once, over USB:** `adb shell appops set nl.tablora.agent PROJECT_MEDIA allow`. Nobody at the tablet has to approve anything after that, also not
  after a restart or an update of the app. `scripts/provision.ps1` (or `.sh`) does this by itself; for a tablet that you set up with a QR code or before this
  existed, run the command once and open the Screen tab again.
- **Without USB:** choose **Ask at the tablet**. Android then asks for permission on the tablet, and somebody there has to approve it. You cannot do that from
  a distance; the back key cancels the question. The approval stays valid when you leave the tab, and Android keeps showing on the tablet that the screen
  is being shared. It ends when the tablet locks or restarts, when the app is updated, or when somebody stops it on the tablet.
- **Your browser** has to support it, which recent versions of Chrome, Edge, Firefox and Safari do on a computer, and the page has to be open over https.
  If several people watch, everybody gets separate images as soon as one of them has a browser without video.
- **A slow connection** gets a lower quality by itself, and skips ahead instead of falling behind. Set a maximum under Remote management, or turn the video off
  there. A screen without changes uses almost no data.
- **Protected windows**, such as those of a bank or the page to choose a lock code, stay black. Since Android 15, notifications and other parts that Android
  finds sensitive can also be hidden while there is video. Turn the video off if you need to see those.

**Black screen** covers the tablet while you work, so nobody there sees what you do or gets in the way. The tablet then only shows that an administrator is
working on it, and does not react to touch. Its power and volume buttons keep working. You still see the apps, but without the wallpaper, and only a
dialog itself instead of also what is behind it.

- It ends by itself when nobody has the Screen tab open, when the connection is lost, after 15 minutes without input from you, and when lost mode begins.
- It needs Android 14 or newer. Older versions cannot show you what is behind it.
- It is a screen cover, not a lock: a restart of the tablet ends it.
- You see separate images as long as it is on, because video would only show the cover.

**Clipboard**, below the screen, puts a text on the clipboard of the tablet or fetches the text that is on it. This is off by default, because people often copy
passwords and private texts. Turn it on in the profile or the tablet, under Remote management.

- It only works while you have the Screen tab open. The log says who used it, but never contains the text.
- A text that an app marked as secret, such as a password from a password manager, cannot be fetched. The same goes for texts that you sent yourself.
- Only text, no images or files. Use the Files tab for those.
- Fetching takes the focus away from the app in front for a moment. The keyboard on the tablet can close because of that.

## Messages

A message to a tablet is a normal Android notification that opens the full text. In a locked kiosk notifications are not visible, so there
the message appears on top of the screen. Choose **Show on top of everything** to get that on other tablets too. Messages from Home
Assistant always appear on top.

- The page of the tablet shows the last 20 messages, to users who may control it: waiting, delivered, read, or closed without confirming.
- **Read** means that somebody opened the notification or pressed OK. Without a network the tablet reports that later.
- Unread messages come back after a restart. A tablet in lost mode refuses messages.
- An older version of the app shows every message on top, and does not report whether it was read.

## Workflows

A workflow does something by itself: when a problem begins or is over on a tablet, when it enters or leaves an [area](#areas), after the tablet
restarted, at a fixed time on the days that you choose, or again and again, such as every 10 minutes or every hour. Administrators make them under **Workflows**, for all tablets or for groups.

- **Problems** are the same as those under Alerts in the profile, with the same limits. What is turned off there does not start a workflow either;
  the form tells you for which tablets. E-mail and the webhook do not have to be on.
- **Only once:** a workflow runs once per problem, and not for a problem that was already there when you made, changed or switched on the
  workflow. After running it leaves that tablet alone during the **rest period**. If the problem comes back in the meantime, the workflow waits,
  and runs afterwards if the problem is still there.
- **Fixed time:** in the time zone of the browser that you set it with. If the server is off at that time, it is caught up for 10 minutes at most.
  A time that is skipped when daylight saving time begins is skipped by the workflow too.
- **Interval:** from 5 minutes to 7 days, counted from when you save or switch on the workflow. A tablet that is offline is skipped until the next time. If the
  server was off, the workflow runs once when it is back, not for every time that was missed. A workflow that restarts the tablet can run every hour at most.
- **Restarted:** whoever or whatever restarted the tablet, also if it was offline for a while afterwards. The workflow starts once the tablet is connected again;
  let it wait a few minutes if the page or an app has to be ready. Another restart during the rest period does not count. Such a workflow cannot restart the
  tablet itself. Only restarts of Android count, not those of the app of Tablora.
- **Offline tablets:** a message, the volume and the brightness wait in the queue, for 7 days at most. Profiles and lost mode apply once the tablet
  connects. Speaking, the screen, reloading, starting an app and restarting do not wait, and are shown as failed.
- **Start app:** choose an app that is on one of your tablets, or type its package name. In kiosk mode a tablet only starts apps that are under **Apps in the kiosk**
  in its profile; the form tells you which tablets would refuse it. If the screen can be off, put **Screen on** before it.
- **Not possible:** a factory reset, removing tablets or apps, changing groups, unlocking the kiosk and ending lost mode. Those stay the decision of
  a person.
- **Undoing something:** a workflow does not turn anything back. Make a second one for that, for example one that removes the profile when the tablet
  charges again.
- **Result:** the page shows when each workflow last ran and what went wrong. Every action is in the log, with the name of the workflow.
- **Groups and profiles** that a workflow uses cannot be deleted until you change or delete the workflow.
- **Backup:** after restoring one, a workflow is only on if exactly the same workflow is on in the server at that moment. The others are switched off
  and mentioned in the log.

## Offline tablets, diagnostics and compliance

- **Queue:** commands for an offline tablet wait at most 7 days and run once it connects. They can be cancelled on its page.
- **Factory reset of an offline tablet:** this one never expires. It runs before all other commands as soon as the tablet connects, and is
  repeated until the tablet confirms it. An administrator can cancel it. A tablet that is set up again is a new one and is not erased.
- **Did the factory reset succeed?** The tablet can only confirm that it starts, so the reset stays on its page afterwards. An erased tablet
  cannot connect any more. If it still does after 3 minutes, erasing failed: you get a warning in the log and by e-mail, and it is tried
  again. If you hear nothing more from the tablet, it was erased or it is off; Tablora cannot see the difference. Remove it from Tablora
  once you know that it was erased.
- **While a reset is waiting,** do not remove the tablet from Tablora, because it can then no longer connect. After restoring a backup only a
  reset that was waiting on the server at that moment remains; one that is only in the backup may have been cancelled, so it is left out,
  and the log mentions that.
- **Diagnostics:** a report with checks, network details and the log of the app, and charts of the past week.
- **Compliance:** turn it on in the profile. Problems show up on the Compliance page, in Home Assistant and, if you like, as an alert.

## Authenticity

What the app reports about a tablet can be wrong if somebody modified Android. That is why the server also asks the security hardware of the
tablet (Android key attestation). The result is on the page of the tablet, under **Authenticity**, and in the compliance report. The check runs after setting up,
after an update of Android or the app, and every week. Users who may change settings can also click **Check now**.

| Result | Meaning |
|---|---|
| Proven unmodified | The bootloader is locked and Android is the one of the manufacturer. |
| Locked, with its own system | The bootloader is locked, but the system has another key, such as GrapheneOS. Compare the fingerprint with the one that its maker publishes. |
| Modified or unlocked | The hardware says that the bootloader is unlocked or that Android was changed. |
| Cannot be proven | The tablet has no hardware that Google vouches for, or only proves it with software. Common with older or cheaper tablets, and always so on an emulator. |
| Check failed | The answer was wrong, or there was none yet. It is tried again after 1, 6 and then every 24 hours. |

- **Compliance:** the rule "Tablet must be proven unmodified" is off by default. Only "Proven unmodified" passes, and the proof may be at most
  30 days old. A system with its own key does not pass, because anybody can make such a key; leave the rule off for those tablets.
- **Difference:** you get a warning if the app reports another version of Android or another security patch than the hardware.
- **Internet:** newer tablets do not get their certificate in the factory. Android itself fetches it from Google, also without Google Play Services.
  Without internet access the check can then fail. Neither the app nor, by default, the server sends anything to Google for this.
- **Revoked keys:** sometimes a key leaks, and then others can forge the proof with it. Google keeps a public list of those keys. Under **Settings** an
  administrator can let the server fetch it once a day; this is off by default. Google then sees the IP address of the server, but nothing about your
  tablets. Without the list the result says that revoked keys were not checked.
- **What is stored:** the result, the versions and the time, but no serial numbers or keys of the tablet. Only for a system with its own key the
  fingerprint is kept, which is the same on every tablet with that system.

**What this does not prove:**

- That there is no malicious app on the tablet, or that Android has no leaks. It is about the system as it was started.
- That the key of the tablet never leaked. New leaks are only on the list after a while, and only if you use the list.
- **That the answer came from this very tablet.** The question is random, works once, for a minute, and only counts on the connection of the
  tablet that it was sent to. The answer also has to come from this app, signed with the same key as the APK on the server. But the hardware does not say
  which tablet it is in. Somebody who controls a modified tablet and also has a genuine one with the same app could pass the question on.
- Anything bad about a tablet that "cannot be proven". A modified tablet can pretend that as well, so use the compliance rule if you want certainty.

**Login key:** the hardware also proves the key with which a tablet logs in. The page of the tablet then says "proven by the hardware" next to **Login of the tablet**. "Not proven" is normal for a tablet
without such hardware. The key works in the same way, but the server has only the word of the app for where it is kept.

## Reports

Under **Reports** you choose a report and, where it applies, a period of up to 90 days and a group. You only see tablets that you have access to.
**Download CSV** gives the same rows as the page.

- **Availability and battery:** the percentage of the measurements, one per 15 minutes, in which the tablet was connected, with the lowest and
  average battery, the highest temperature and the lowest free storage. While the server is off there are no measurements, so that time does not count.
- **Inventory** lists the serial numbers and what you wrote down about every tablet, see [Inventory](#inventory).
- **Apps** needs the permission for apps. Apps that came with the tablet are only included if they were updated or are in a profile. A tablet
  reports the version code; the name of the version is known if that APK was uploaded.
- **Log** is for administrators. How long it is kept is set under **Settings > General**.
- **Usage** and **Usage per app** need the permission for the usage of apps, see [Usage of apps and mobile data](#usage-of-apps-and-mobile-data).
- **All measurements** gives every measurement of the tablets that you tick, only as CSV.
- **Saved values** does the same for what you save yourself, see [Measurements](#measurements).
- **The CSV file** is UTF-8 with commas, a point in decimal numbers and times in UTC. If Excel puts everything in one column, open the file through
  **Data > From Text/CSV**. An apostrophe is put before text that a spreadsheet would run as a formula, such as `=1+1`.

## Motion, alerts and backup

- **Screen on with motion:** turn this on in the profile, under Motion and proximity. The tablet compares camera images itself; nothing
  is stored or sent. By default it only works on the charger. The web app and the detection cannot use the camera at the same time.
- **Screen on by proximity:** uses the proximity sensor and reacts to a hand right in front of the screen. It uses less power than the
  camera and works in the dark, but many tablets lack the sensor; the page of the tablet shows whether it is there.
- **E-mail alerts:** set up the mail server (SMTP) under **Settings > Alerts**, with **Set up** next to E-mail, and the limits per profile or tablet under Alerts.
  The message shows for every alert the tablet, what is wrong or solved, and a link to the tablet, with your company logo if you have one. The link works if the address of the server is filled in.
- **Which alerts are sent:** **Settings > Alerts** lists every kind of alert, for how many tablets it is on, and whether it goes out by e-mail and to the webhook. All of them do until
  you change that. What is not sent is still in the log.
- **Alerts to a webhook:** see [below](#alerts-to-a-webhook). E-mail and the webhook work independently of each other.
- **Backup:** every day in `BACKUP_PATH` (see `.env.example`). Put that folder on another disk. No backups are made until you choose a passphrase to encrypt
  them, or choose to make them without encryption. Keep the passphrase somewhere else. An installation that already made backups without one keeps doing so. They contain all data, measurements, locations, the usage of apps, APKs, files and the certificate; after restoring on a new server with the same address the tablets
  connect by themselves. The signing key of the app is not in it. A backup cannot be restored on a server with an older version.
- **Database:** everything is in one SQLite database, `tablora.db` in the data folder: tablets, profiles, users, settings, the log, measurements and
  locations. Only APKs, files and certificates are separate files. Use a backup to copy it, or stop the server first. When the server starts after an
  update from 0.9.0 or older, it takes over the old `db.json` and `metrics.db`. The old file stays as `db.json.old`; it contains the same secrets, so the
  server deletes it after 30 days.

## Measurements

Battery, temperature, wifi, storage and memory are always saved every quarter of an hour and kept for 90 days. Under **Monitoring > Measurements** administrators
choose what else is saved, how often (1 to 1440 minutes), for how many days, and for all tablets or for groups.

- **What you can save:** values that the tablet reports by itself, such as the wifi signal (RSSI), the speed and frequency of the wifi, the voltage of the battery, the
  open page or whether there is a connection, or the output of a [script](#shell-scripts). Some need the latest version of the app; until then nothing is saved for that tablet.
- **Output of a script:** the first line that the script prints, as a number or a text. A script that fails or prints nothing saves nothing, and the page shows
  the reason. Everybody who may see the tablet can see the value.
- **Where you find it:** on the page of the tablet under **Diagnostics**, as a column in the table of tablets, and as CSV under **Reports > Saved values**. With many
  values the chart shows averages; the CSV has them all.
- **How recent:** a tablet reports its values every minute, or at another interval under Tablet in the profile, so a shorter interval here saves the same value again. A script always runs anew.
- **Without a connection** nothing is saved, except whether there is a connection.
- Deleting a measurement also deletes its values. To save another value, make a new measurement.

## Alerts to a webhook

Tablora can send every alert with `POST` to an address that you fill in under **Settings > Alerts**, besides or instead of e-mail. If that fails, it
tries again for a day at most.

- **ntfy:** choose the format ntfy and fill in the address of your topic, such as `https://ntfy.example.com/my-tablets`. If the topic is
  protected, fill in an access token. Choose a name that is hard to guess on a public server: whoever knows it can read along.
- **Home Assistant:** choose JSON and fill in `http://homeassistant.example:8123/api/webhook/a-long-secret-id`. No token is needed. For example:
  ```yaml
  triggers:
    - trigger: webhook
      webhook_id: a-long-secret-id
      allowed_methods: [POST]
      local_only: true
  actions:
    - action: persistent_notification.create
      data:
        title: Tablora
        message: "{{ trigger.json.text }}"
  ```

The fields in JSON:

| Field | Contents |
|---|---|
| `time` | When it happened, in UTC, such as `2026-01-31T12:00:00.000Z` |
| `event` | `offline`, `compliance`, `battery`, `temp`, `storage`, `unplugged`, `unlocked`, `update`, `rollout`, `source`, `wipe`, `backup`, `certificate`, `clientCertificate`, `dataWarning`, `dataLimit`, `workflow`, `login`, `pin`, `test` or `other` |
| `recovery` | `true` if the problem is over |
| `tablet` | Name of the tablet, or `null` if it is about the server |
| `message` | What happened, in the language of the server |
| `text` | The same, with the name of the tablet in front |

- **Addresses in your own network are allowed** on purpose, because Home Assistant and ntfy often run there. Only administrators can set the
  address. Redirects are not followed.
- The token is not shown again after saving. The address is visible to administrators. Backups contain both, so encrypt them.

## Forwarding the log to a SIEM

Under **Settings > General > Forward the log**, Tablora sends every new line of the log to another system with syslog, for example a SIEM such as Wazuh, Graylog or Splunk. Try it with
**Send test message** before you save.

- **Format:** RFC 5424, facility 13 (audit), always in English. The message is a readable text, or JSON with separate fields: `time`, `source`, `user`, `action`, `target`, `params` and `message`. `action` is the
  fixed text with `{places}` for the values, so rules can use it. Lines about something that failed or was refused have the level *warning*, the others *informational*.
- **Connection:** TLS is best. Without encryption, everybody on the network in between can read along. Over TCP and TLS every message has its length in front (RFC 6587, octet counting). The certificate of the
  server is checked, unless you turn that off.
- **If it fails,** Tablora tries again, and goes on where it was, also after a restart. Settings shows the error and how many lines wait. Syslog itself has no confirmation, so what was on its way when a
  connection broke can be lost. With UDP nobody notices.
- **Logs of tablets:** the [security log and network log](#security-log-and-network-log) can go along, with `source` `security` and `network`. At most 5000 of these events wait, and not after a restart.
- **Only new lines** from the moment of turning it on are sent. Other organizations on the server have their own log and forward it themselves; without permission for the network of the server they only reach
  public addresses.

## Home Assistant

There are two ways to connect. Use one of them, or every tablet appears twice.

| | Integration (recommended) | MQTT |
|---|---|---|
| Needs | The Tablora integration in Home Assistant | An MQTT broker |
| Who can control the tablets | Only who has the token of the service account | Everybody who can log in to the broker and write these topics |
| Permissions | Per service account: what, and which tablets | Per command, for all tablets |
| In the log | The name of the service account | Mostly nothing |
| Connection | Always https, with a checked certificate | Encrypted if you turn that on |

**Setting up the integration:**

1. In Tablora, open **Users > Service accounts** and create one, for example `Home Assistant`. Choose its tablets and permissions: *Control* for the screen, brightness, volume, reload,
   restart, speak and message; *Change settings* for the start page and kiosk mode; *Apps* to update the MDM app. Without permissions Home Assistant can only view.
2. Create a token on the page of the service account and copy it.
3. In [HACS](https://hacs.xyz), choose **Custom repositories**, add `https://github.com/Bassiie/Tablora` as an **Integration**, and download Tablora. Without HACS, copy
   `custom_components/tablora` to the folder `custom_components` of Home Assistant. Restart Home Assistant. This needs Home Assistant 2026.3 or later, and a Tablora server of the same
   version as the integration or newer.
4. Choose **Settings > Devices & services > Add integration > Tablora**, and fill in the https address of the server and the token.
5. With the automatic certificate, Home Assistant shows a fingerprint. Compare it with the one in Tablora under **Settings > Address and certificate**. The token is only sent after
   you confirm. From then on Home Assistant trusts only this certificate authority for Tablora.

**What you get** for every tablet:

| Permission | Entities |
|---|---|
| None | Battery, battery temperature, wifi signal, IP address, charging and the version of the MDM app. Motion, proximity and *Not compliant* if they are on in the profile. |
| Control | Screen on and off, brightness, volume, reload page, restart, speak and message |
| Change settings | Kiosk mode and start page |
| Apps | Installing an update of the MDM app |

For example, an automation that turns on the screen and shows a message when somebody rings. The names follow the name of the tablet, here `Hall`:

```yaml
triggers:
  - trigger: state
    entity_id: binary_sensor.doorbell
    to: "on"
actions:
  - action: switch.turn_on
    target:
      entity_id: switch.hall_screen
  - action: notify.send_message
    target:
      entity_id: notify.hall_message
    data:
      message: Somebody is at the door
```

Good to know:

- **Updates:** HACS shows every new release of Tablora, also if only the server or the app changed. Update the server first, and restart Home Assistant after updating the integration.
- **Coming from MQTT:** turn off MQTT under **Settings > Home Assistant** first; that removes the old devices. The new entities can have other names, so check your automations and dashboards.
- **Changes come in by themselves.** If the server is off, the tablets are unavailable until it is back. New tablets appear by themselves, and tablets that the account may no longer see disappear.
- **Other permissions** apply right away. Entities for commands that are not allowed are not made.
- **The token expires or is revoked:** Home Assistant asks for a new one. For another address or certificate, choose **Reconfigure** in the menu of the integration.
- **The PIN never goes to Home Assistant** through the live updates. The token itself can read it through the API if the account may change settings.
- **Speak and message** are `notify` entities: use the action `notify.send_message`. A message appears on top of everything.

**If it does not work:**

| Message | What to do |
|---|---|
| The server cannot be reached or refuses | Check the address, and whether the service account is switched on. Home Assistant has to reach the https port, 8443 by default. |
| The certificate is not for this address | Use the address that is filled in under **Settings > Address and certificate**, or add this one under **Extra names in the certificate**. |
| The certificate is not valid | It may have expired. Check it under **Settings > Address and certificate**. |
| The token is unknown, revoked or expired | Create a new one on the page of the service account. After 8 wrong attempts an address has to wait for 5 minutes. |
| This is a separate API token | Use a token of a service account, not one from **Users > API tokens**. |
| The version of Tablora is too old | Update the server. |
| The tablets stay unavailable behind a reverse proxy | The proxy has to allow websockets. |

**Through MQTT:** this needs a broker, such as the Mosquitto add-on, and the MQTT integration in Home Assistant. Turn it on under **Settings > Home Assistant** and test it there. Whoever
can log in to the broker can control the tablets, so:

- give Tablora its own user on the broker, and let only Tablora and Home Assistant use the topics under `tablora/`;
- turn on the encrypted connection, usually port 8883;
- turn off the commands that you do not use.

## Service accounts

A service account is for another system and not for a person. It has no password, is not in the list of users, and cannot log in to the web interface. It only works through its tokens, on the API below.

- **Permissions and tablets** belong to the account and can be changed later; that applies to all its tokens right away. It is never an administrator.
- **Several tokens:** to replace one without interruption, create a new one, fill it in at the other system, and revoke the old one.
- **Switching it off** refuses all its tokens, without losing its settings. Deleting it deletes the tokens too.
- **After restoring a backup** an account that still exists stays as it is now. One that was deleted since comes back switched off and without tokens,
  and so do all of them on a new server: create new tokens there and switch them on.

## API for other systems

Another system, such as a script or a planning tool, can use Tablora with an **API token**. For a system that stays, a token of a [service account](#service-accounts) is the best choice:
it can be changed later and have several tokens. Administrators make separate tokens under **Users > API tokens**, with a name, permissions or a role, all tablets or only some tablets and groups, and how long it is valid. The token is shown once. The server only keeps a hash of it.

- **What a token can do:** the same as a user with those permissions, on those tablets. Without permissions it can only view. Everything for administrators is refused, such as users,
  tokens, settings, backups, groups, scripts and erasing a tablet, and so is everything that asks for your password again. Tokens also work if two-factor authentication is mandatory.
- **Only from some addresses:** a token or service account can be limited to addresses or ranges, such as that of the other system. From elsewhere it is refused, and the log shows that.
- **Before a token ends** there is an alert, 14 days and 2 days ahead. Turn it off per channel under **Settings > Alerts**.
- **To change a token**, make a new one and revoke the old one. Revoking works right away. A token does not end when the user who made it is deleted, so look at the list then.
- **Log:** what a token does is there under its name, followed by `(API)`. The list shows when each token was last used.
- **Wrong or expired tokens** are in the log. After 8 failures an address has to wait for 5 minutes, also with a right token, and you get an alert.
- **Backup:** after restoring one, only tokens remain that are both in the backup and still valid on the server at that moment, as they are then. On a new server you have to make new ones.
- **Use https,** and keep the token out of scripts that others can read. The remote screen does not work with a token.

Send the token in the header `Authorization`. With the automatic certificate, download it under **Settings** and add `--cacert tablora-ca.crt`:

```
URL=https://tablora.example.com:8443/api
AUTH="Authorization: Bearer tablora_..."

# All tablets that the token may see, and one of them
curl -H "$AUTH" $URL/devices
curl -H "$AUTH" $URL/devices/0123456789ab

# Run an action. With ?queue=1 an offline tablet does it later, if that makes sense
curl -H "$AUTH" -X POST "$URL/devices/0123456789ab/actions/reload"
curl -H "$AUTH" -H "Content-Type: application/json" -d '{"text":"Back at 2 pm"}' "$URL/devices/0123456789ab/actions/message?queue=1"

# Assign profiles, highest priority first. This is the complete list
curl -H "$AUTH" -H "Content-Type: application/json" -X PATCH -d '{"profileIds":["abc123","default"]}' $URL/devices/0123456789ab

# A report as JSON or CSV
curl -H "$AUTH" "$URL/reports/availability?days=30"
curl -H "$AUTH" "$URL/reports/tablets/csv?language=en" -o tablets.csv
```

| Request | Permission | |
|---|---|---|
| `GET /devices`, `GET /devices/<id>` | none | Count on `id`, `name`, `online`, `lastSeen`, `groups`, `profileIds`, `info` (what the tablet is), `state` (how it is doing), `alerts` and `compliance`. Other fields can change. |
| `POST /devices/<id>/actions/<action>` | control | `reload`, `home`, `reboot`, `locate`, `screen` with `{"on":true}`, `volume` and `brightness` with `{"value":50}`, `speak` and `message` with `{"text":"..."}` |
| | settings | `loadUrl` with `{"url":"..."}`, `unlock` with `{"minutes":10}`, `relock` |
| | usage | `usage`: asks for the usage of apps, see `GET /devices/<id>/usage` |
| | apps | `apps.open` and `apps.uninstall` with `{"package":"com.example.app"}` |
| `PATCH /devices/<id>` | settings | `{"name":"..."}`, `{"config":{"kiosk":true,"url":"..."}}` or `{"profileIds":[...]}`. Only profiles that are already on a tablet of this token. |
| `GET /reports/<report>` | none, or apps | `tablets`, `availability`, `compliance` or `apps`; add `/csv` for a file. With `days`, `group` and `tablets` you choose what is in it. |
| `GET /about` | none | `version`, and in `token` the `name` and `permissions` of this token |
| `GET /overview` | none | `profiles` and `groups` with their `id` and `name`, for the requests above. The rest can change. |

- **Live updates:** open a websocket to `/api/events` with the same header. The first message is `{"type":"devices","devices":[...]}` with all tablets that the token may see. After that come
  `{"type":"device","device":{...}}` for every change and `{"type":"removed","id":"..."}`. It only sends; commands go through the requests above. If permissions change or the token ends, the
  connection closes with code 4003: connect again for a new list. There can be 10 connections per service account.
- **Groups** cannot be changed with a token, because they decide who gets access. Put a profile on the tablet, or use a [group with rules](#groups-that-fill-themselves).
- **Errors** have a status such as 401 (token), 403 (permission), 404 (unknown tablet, or not for this token), 409 (tablet is offline, for example) or 429 (too many attempts), and
  JSON with the reason in `error`.

## Unlocking the kiosk

**Remotely:** choose a time on the page of the tablet, under Kiosk, or choose **Kiosk off** on the Screen tab. The kiosk locks again when that time is over, also without a network.
This needs the permission to change settings. It does not wait in the queue for an offline tablet and is not available through Home
Assistant. A restart locks the kiosk right away; with **Stay unlocked after a restart** on, the chosen time still counts.

**Without a connection:** tap the top left corner 7 times (adjustable), enter the PIN and choose **Unlock kiosk**. The PIN is on the tablet itself, so this also
works without a network. After a restart the kiosk is locked again, unless you choose otherwise in the settings.

After 5 wrong PINs the tablet waits a minute, and after every next one longer: 5, 15 and then 60 minutes. A restart does not change that. The right PIN, or a new PIN from the
server, starts the count again. The page of the tablet shows the attempts, and you get an alert unless you turn it off under Alerts. Unlocking remotely is not affected.
