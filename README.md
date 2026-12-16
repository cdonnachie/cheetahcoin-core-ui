# Cheetahcoin Core dashboard

The page the Cheetahcoin Core Umbrel app opens to. Plain Node.js, no npm packages,
no build step.

`server.js` serves the files in `public/` and a small JSON API. The browser
never talks to the node, and nothing the server calls can spend or sign. A few
calls change something, all from the page's own buttons: `stop`, which the
Settings tab uses to restart the node with new settings, and the wallet's new
address, encryption, unlock and lock.

| Endpoint | Calls |
|---|---|
| `/api/status` | `getblockchaininfo`, `getnetworkinfo`, `getpeerinfo`, `getmempoolinfo`, `getnettotals`, then `getblockheader` for the tip |
| `/api/blocks` | `getblockcount`, `getblockhash`, `getblockheader` |
| `/api/mining` | the latest normal difficulty from the newest headers, and the block mix from the chart history |
| `/api/wallet` | `getbalance`, `getwalletinfo`, `listunspent`, `listreceivedbyaddress`, `listtransactions` |
| `/api/wallet/<action>` (POST) | `address`: `getnewaddress`; `unlock`: `walletpassphrase`; `lock`: `walletlock`; `encrypt`: `encryptwallet`; `passphrase`: `walletpassphrasechange`; `quote`: `fundrawtransaction`; `send`: `sendtoaddress`; `key`: `dumpprivkey` |
| `/api/charts` | `getblockchaininfo`, then `getblockcount`, `getblockhash` and `getblockheader` for the last 7 days of blocks, read once and kept in memory |
| `/api/events` | `getblockcount` and `getbestblockhash` every 3 seconds; a new tip is passed on to every open page as a server-sent event |
| `/api/settings` | none to read; saving writes `settings.conf` and calls `stop` |
| `/api/connect` | none; the P2P and RPC addresses from the environment |
| `/api/widget/*` | the umbrelOS home-screen widgets, from the cached status and mining readings |

Each round is cached briefly and shared between open tabs.

## What it shows

- A slowly turning globe, which can be dragged, with a line from the node to each peer.
  Each address is placed at the nearest city DB-IP knows, by `geo.js` from a table shipped
  in the image, so no address is sent anywhere. Peers on Tor or a private network are not
  drawn. The map code and data come from the
  [Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui).
- Synchronisation: percentage, block height against headers, a progress bar.
- Peers in and out, mempool, the latest block's age and kind, and traffic.
- **Mining**: the normal difficulty, an estimated hashrate and the block mix (see below).
- **Charts**: estimated hashrate, normal difficulty and blocks found by kind against the
  two-minute target, over 24 hours or 7 days.
- Tabs: the latest eight blocks with their kind, the peer list, the node's wallet,
  Connect (the P2P address and the RPC host, port, user and password) and Settings.
- When the node is too busy to answer, the last figures stay on screen, dimmed, with the
  time they were taken.

Umbrel's login is in front of the app, so the dashboard has none of its own. The page
sends a strict Content-Security-Policy, loads nothing from outside (Inter and the logo are
bundled), and serves only the files in `public/`.

## Difficulty and hashrate

Cheetahcoin sets each block's difficulty from its timestamp (`src/pow.cpp`, the v1.14
"randomSpike" rules, in force since height 5,221,830). A block more than 240 seconds after
the one before it gets "cheetah" difficulty 0.002; one within 80 seconds may get a "spike"
of about 2e10, which nobody can mine; the rest get the normal, retargeted difficulty. So
consecutive blocks jump by orders of magnitude, and `getmininginfo.networkhashps`, which
divides the chain's work by its time, means little. The dashboard does not show it.

Instead each block is classified by its difficulty: below 1 is cheetah, above 1e9 is spike,
anything else normal. The page shows:

- **Normal difficulty**: the difficulty of the latest normal block, found by walking back
  from the tip up to 200 blocks. This works while the node is syncing.
- **Block mix**: how many blocks of each kind in the last 24 hours and 7 days.
- **Estimated hashrate**: the work of the normal blocks in the window (difficulty times
  2^32 each) divided by the window's length. It is labelled as an estimate: cheetah blocks
  need almost no work, so they are left out, and the figure undercounts the hashing that
  went into blocks found as cheetah ones.
- **Difficulty resets**: when the block before a retarget is a cheetah block, the retarget
  starts from its 0.002 and clamps to difficulty 1, which can then rise only 4x per 720
  blocks, so thousands of near-free blocks come within hours. A retarget period counts as a
  reset when its normal difficulty is 1, or 4x that of a reset period just before it, and
  its blocks came at least 4x faster than the two-minute target. The chart summary gives
  their number and leaves them, and the time they took, out of its average block interval.
  The hashrate estimate needs no correction: their work is tiny.

The chart history is read only once the node has synchronised; until then the mix and the
estimate say so. The classification is only right for the current rules: older blocks used
other cheetah difficulties (1, or about 40 before height 1,408,590), which is of no
consequence for a window ending now.

## A node that is busy

A node verifying blocks holds `cs_main` for long stretches and does not answer while it
does. With a fifteen-second limit on each call, `classifyFetchError` tells a call that
timed out (busy) from one that found nothing listening (starting). Once the server has one
full reading, `/api/status` waits three seconds for a new one and then answers busy with
the old one, so the page shows the last figures, dimmed, with the time they are from. While
the last reading said the node was syncing, a busy answer reads **Synchronising** with the
height the block watcher last saw.

This node is Bitcoin Core 0.13.2, which has no `waitfornewblock`, so the watcher polls the
tip. Both calls it makes need `cs_main` too, so during a sync the height moves only when
they get through. While syncing, a block event moves the count and nothing more, and the
Wallet tab is read only while it is shown, so the page does not compete with the sync.

The node image runs 16 RPC threads instead of 4, so the dashboard, a pool and
`cheetahcoin-cli` do not queue behind each other's calls.

## Fields this node does not report

Cheetahcoin Core 0.13.2 has no `uptime` RPC, and `getblockchaininfo` has no
`initialblockdownload`, `size_on_disk` or `warnings`; `getnetworkinfo` has no
`networkactive` and the peers no `network` or `connection_type`. The inbound and
outbound counts come from `getpeerinfo`, a peer's network from its address, and
synchronisation from block height against header height. There is no uptime or
blockchain size on the page.

## Settings

Saving writes `$SETTINGS_DIR/settings.conf` and stops the node over RPC. The
[node image](https://github.com/cdonnachie/cheetahcoin-core-docker) reads `listen`,
`maxconnections`, `maxuploadtarget`, `blocksonly`, `dbcache` and `maxmempool` from that
file at each start, ahead of its own lines and `user.conf` (this node keeps the first value
it reads), and starts `cheetahcoind` again after a stop over RPC.

Changing settings needs a JSON request from the page's own origin and, with `TRUSTED_PROXY`
set, a connection from that proxy. umbrelOS 1.x runs the proxy with the login on the host,
so its requests arrive from the Docker network's gateway (`gateway`); older versions ran it
as the app's `app_proxy` container. Started as root, the server gives `SETTINGS_DIR` to
`RUN_AS` (default `1000:1000`), because an app update has Docker create that folder owned
by root, and then drops to that user.

## The wallet

The Wallet tab shows what the node's wallet holds and gives the user what they need to
look after it and spend from it:

- **Balance**, with mined coins still maturing and unconfirmed amounts when there are any.
- **Addresses**: those handed out by `getnewaddress`, held or not, and change addresses
  while they hold something, each with the CHTA it holds now. What an address has received
  is not shown: `listreceivedbyaddress` leaves out mined coins.
- **New address**, with its QR code, drawn in the page by `public/qr.js` (byte mode,
  level M). Each press gives a fresh address, never on page load.
- **Encryption**: encrypt once with a passphrase (the node stops; the image starts it
  again, locked), unlock for 10 minutes, an hour, a day or until the node restarts, lock,
  and change the passphrase. There is no RPC to take encryption off.
- **Keeping it**: the wallet is HD but has no recovery words, so `wallet.dat` in the
  node's data directory is the only copy of its keys, and Umbrel's backups include it.
  Encrypting gives an HD wallet a new seed, so the page asks for a new backup afterwards.
- **Send**: Review builds the transaction with `fundrawtransaction` and shows the fee
  without signing; Send then calls `sendtoaddress`. "Everything" subtracts the fee from the
  balance, so its Review fee is an estimate scaled to every spendable coin. A locked wallet
  takes its passphrase in the form and is locked again straight after.
- **Private key** of one address (`dumpprivkey`), for `importprivkey` elsewhere: behind a
  warning and a tick box, shown once, and cleared from the page after two minutes.

Each change needs the same JSON request from the page's origin and trusted proxy as
Settings. Only one wallet change runs at a time, a wrong passphrase costs a second, and a
passphrase is passed to the node and dropped: never logged, stored or returned.

## The RPC password on the Connect tab

It is shown, masked until the Show button is pressed, because something configured by
hand, such as a mining pool, needs it, and Umbrel's own Bitcoin app shows its credentials
for the same reason. The app's _Require Umbrel login_ setting is what keeps a browser on
the home network from reading it, and the page says so. Other apps on the same Umbrel
reach this server directly on the Docker network and can read it regardless.

## What has been checked

Run `node --test`. The tests cover the block classification and the block mix, the
wallet's encryption state and address list, the QR code's fixed patterns, a warming-up
node, a busy node not called absent, the cache, deriving a peer's network and the widget
number formatting.

Against a Cheetahcoin 2.5.0 mainnet node part-way through its first sync: every endpoint
parses the node's replies, the page renders without console errors at desktop and phone
width, and the Charts tab and block mix were seen with the server's clock set to the tip's
time and the synchronised check left out. Not yet seen: a synchronised node with blocks
under the current rules, the wallet with coins in it, encryption, and a Settings save.

## Map data

`geo/ip-place.bin.gz` and `public/globe-land.json` are built by `tools/build-geo.js` from
[DB-IP IP to City Lite](https://db-ip.com/db/download/ip-to-city-lite) under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), credited on the page as the
licence requires, and [Natural Earth](https://www.naturalearthdata.com) land, public domain.
See the [Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui) for how to
refresh it.

## The logo

`public/logomark.png` is the application icon from the Cheetahcoin source
(`src/qt/res/icons/bitcoin.png` at v2.5.0), which is released under the MIT licence. The
page's gold and green come from it.
