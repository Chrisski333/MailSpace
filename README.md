# MailSpace

A cross-platform desktop e-mail client built with [Electron](https://www.electronjs.org/),
inspired by Apple Mail and Mozilla Thunderbird.

## Features

- Three-pane layout (accounts & folders · message list · reading pane), light/dark theme
  in the MailSpace brand colours, with a custom icon set
- User interface in 12 languages: Danish, Dutch, English, French, German, Irish, Italian,
  Norwegian, Portuguese, Spanish, Swedish and Welsh (follows the OS language or can be chosen in the settings)
- Own name per account (e.g. "Work", "Private") independent of the sender name
- Unified inboxes combining the inboxes of several or all accounts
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

For privacy and security reasons **no OAuth client ids are shipped** with MailSpace.
Either use an app password, or register your own application and enter the ids in
*Settings → OAuth2 applications* (or set the environment variables
`MAILSPACE_GOOGLE_CLIENT_ID`, `MAILSPACE_GOOGLE_CLIENT_SECRET`, `MAILSPACE_MS_CLIENT_ID`):

- **Google:** Google Cloud Console → create an OAuth client of type *Desktop app*,
  enable the Gmail API, scope `https://mail.google.com/`.
- **Microsoft:** Microsoft Entra admin center → App registrations → new registration,
  "Accounts in any organizational directory and personal Microsoft accounts",
  platform *Mobile and desktop applications* with redirect URI `http://localhost`,
  delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access`.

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
