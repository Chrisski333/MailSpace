# MailSpace

A cross-platform desktop e-mail client built with [Electron](https://www.electronjs.org/),
inspired by Apple Mail and Mozilla Thunderbird.

## Features

- Three-pane layout (accounts & folders · message list · reading pane), light/dark theme
  in the MailSpace brand colours, with a custom icon set
- User interface in 12 languages: Danish, Dutch, English, French, German, Irish, Italian,
  Norwegian, Portuguese, Spanish, Swedish and Welsh (follows the OS language or can be chosen in the settings)
- Own name per account (e.g. "Work", "Private") independent of the sender name;
  the order of the accounts in the sidebar can be changed by drag and drop
- Account groups (e.g. Private, Work, University); the switcher at the top of the sidebar shows
  one group or all accounts. A unified inbox appears as soon as a group (or the whole program)
  has at least two accounts
- Built-in update function (Help → Check for Updates, or automatically)
- Account types: **Gmail**, **Outlook.com**, **Microsoft Exchange / Microsoft 365**,
  **Microsoft Exchange Server (on-premises, via IMAP/SMTP)**, **iCloud**, generic **IMAP** and **POP3**
- Sign-in with OAuth2 (browser, PKCE) for Gmail and Microsoft, or password / app password
- Read, reply, reply all, forward, flag, mark unread, move, delete, search
- Attachments (send and save), periodic mail check with desktop notifications
- Privacy: remote images blocked by default, HTML mails sanitised and shown in a script-free sandbox
- Passwords and tokens encrypted with the OS keychain (Keychain, DPAPI, libsecret/KWallet)

## Downloads

See [Releases](../../releases):

| Platform | Package |
|---|---|
| Windows 10/11 | `.exe` installer (NSIS) or portable `.exe` |
| macOS (Intel & Apple Silicon) | `.dmg` / `.zip` (unsigned: right-click → Open on first start) |
| Debian / Ubuntu | `.deb` |
| Fedora / openSUSE | `.rpm` |
| Arch Linux / CachyOS | `.pacman` (`sudo pacman -U mailspace-*.pacman`) |
| Any Linux | `.AppImage` |

## OAuth2 setup (Gmail, Outlook.com, Microsoft 365)

For privacy and security reasons **no OAuth client IDs are shipped** with MailSpace.
Register your own application once and enter the ID when adding the account (MailSpace asks for it),
in *Settings → OAuth2 applications*, or via the environment variables
`MAILSPACE_GOOGLE_CLIENT_ID`, `MAILSPACE_GOOGLE_CLIENT_SECRET`, `MAILSPACE_MS_CLIENT_ID`.

### Outlook.com, Hotmail, Live and Microsoft 365 / Exchange Online

- **Outlook.com / Hotmail / Live:** Microsoft switched off basic authentication for Outlook.com on
  16 September 2024. App passwords can still be created in the Microsoft account, but according to
  Microsoft's support staff they are no longer accepted for IMAP, POP and SMTP. Browser sign-in (OAuth2)
  is therefore recommended; app passwords remain selectable in case they work for your account.
- **IMAP must be switched on** in Outlook.com: *Settings → Mail → Forwarding and IMAP →
  "Let devices and apps use IMAP"*.
- If Outlook.com answers *"User is authenticated but not connected"*, the sign-in worked but the
  mailbox refused the session. Check the IMAP switch above, confirm the sign-in at
  [account.live.com/activity](https://account.live.com/activity) ("This was me") and make sure you
  chose the same account in the browser as entered in MailSpace. MailSpace retries once automatically
  and uses the address of the account actually chosen in the browser.
- **Microsoft 365 / Exchange Online:** basic authentication for IMAP was switched off in 2022, so
  only browser sign-in is offered.

App registration for browser sign-in:

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com) → *App registrations* → *New registration*.
2. *Supported account types*: **Accounts in any organizational directory and personal Microsoft accounts**.
3. *Redirect URI*: platform **Public client/native (mobile & desktop)**, value **`http://localhost`** (exactly this, without port or path).
4. After creating it: *Authentication* → *Allow public client flows* → **Yes**.
5. *API permissions* → *Add a permission* → *APIs my organization uses* → **Office 365 Exchange Online** →
   *Delegated*: `IMAP.AccessAsUser.All` and `SMTP.Send` (plus `offline_access` from Microsoft Graph).
6. Copy the *Application (client) ID* into MailSpace.

For Microsoft 365 work or school accounts, the administrator must allow IMAP and
"Authenticated SMTP" for the mailbox; otherwise the server answers "AUTHENTICATE failed".

### Gmail

Google Cloud Console → enable the Gmail API → *OAuth consent screen* → create an OAuth client of
type **Desktop app**, add the scope `https://mail.google.com/` and copy client ID and client secret.
Alternatively use an app password (requires 2-step verification).

## Updates

MailSpace checks the GitHub releases for new versions (can be turned off in the settings).
On Windows (installer) and Linux (AppImage, .deb, .rpm, .pacman) the update is downloaded and
installed from within the app; Linux packages ask for the administrator password.
On macOS and with the Windows portable version, MailSpace opens the download page.

## Development

```bash
npm install
npm start          # run the app
npm test           # unit tests
npm run dist       # build installers for the current OS
```

Releases are built automatically for all platforms by GitHub Actions when a tag `v*` is pushed.

## Where is my data?

All account data, settings and downloaded POP3 messages are stored in the per-user
application data folder (e.g. `~/.config/MailSpace`, `%APPDATA%\MailSpace`,
`~/Library/Application Support/MailSpace`) - never in the program directory.

## License

MIT
