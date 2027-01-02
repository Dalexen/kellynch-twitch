'use strict';
// ============================================================================
// config.js — every setting Twitch Downloader (codename Kellynch) reads from
// its environment. All are optional; the defaults suit the ZimaOS install.
// ============================================================================
function env(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}
const number = (name) => (/^\d+$/.test(env(name)) ? Number(env(name)) : undefined);

module.exports = {
  APP_NAME: env('APP_NAME', 'Twitch Downloader'),          // name in the header
  WEB_PORT: Number(env('WEB_PORT', '8102')),               // the pages
  DATA_DIR: env('DATA_DIR', '/data'),                      // channels, settings, sign-ins, the download tools
  MEDIA_DIR: env('MEDIA_DIR', '/media'),                   // where the videos go: the folder Jellyfin shows
  MEDIA_LABEL: env('MEDIA_LABEL', 'Media/Twitch'),         // what that folder is called on the pages
  UID: number('PUID'),                                     // new files are given to this user…
  GID: number('PGID'),                                     // …and group (Jellyfin's)
  ADMINS: env('ADMINS').toLowerCase().split(/[\s,]+/).filter(Boolean),   // people who may change the settings, besides Accounts' administrators
  ALLOW_PUBLIC: env('ALLOW_PUBLIC', 'false') === 'true',   // false: only home-network and VPN addresses may connect
  SHARE_PROGRESS: env('SHARE_PROGRESS', 'false') === 'true',   // true: /progress says how far the archives are, without a sign-in
  WEBMAIL_URL: env('WEBMAIL_URL', ''),                     // sign in with WebMail accounts (if no Accounts)
  ACCOUNTS_URL: env('ACCOUNTS_URL', ''),                   // sign in with home accounts (checked before WEBMAIL_URL)
  // For the tests: a pretend Twitch and pretend download tools.
  TWITCH_API: env('TWITCH_API', 'https://gql.twitch.tv/gql'),
  TWITCH_CHAT: env('TWITCH_CHAT', 'wss://irc-ws.chat.twitch.tv:443'),
  TOOLS_DIR: env('TOOLS_DIR', ''),                         // a folder with streamlink and yt-dlp; empty = installed and updated by the app
  TICK_MS: Number(env('TICK_MS', '0')),                    // how often channels are checked; 0 = the setting on the Settings page
  ARCHIVE_ORG: env('ARCHIVE_ORG', 'https://archive.org').replace(/\/+$/, ''),
  ARCHIVE_REST_MS: Number(env('ARCHIVE_REST_MS', '60000')),  // the shortest rest between two downloads from an archive
  SCAN_MS: Number(env('SCAN_MS', String(30 * 60e3))),      // how often a channel's videos are looked through
};
