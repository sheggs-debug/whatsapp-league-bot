# WhatsApp League Bot 🤖⚽

A WhatsApp group bot for running a gaming league community. It handles moderation (warnings, mutes, bans), runs tournaments (fixtures, deadlines, reminders, results, league table), and works across the groups of a WhatsApp Community.

I built it to run moderation and tournaments for **EAGLE'S LEAGUE**, a gaming community on WhatsApp.

Built with [Baileys](https://github.com/WhiskeySockets/Baileys) on Node.js. It runs on a PC, a server, or an Android phone using Termux.

> ⚠️ Baileys is an unofficial WhatsApp library. WhatsApp can ban numbers that run bots, so use a spare number.

---

## Features

### 🛡️ Moderation
- Automatically deletes foul words, links and spam (flooding, repeated messages, mass-tagging).
- **Punishment ladder:**
  - Rule break → ⚠️ warning
  - 2 warnings → 🔇 mute (the bot deletes every message the person sends until the mute ends)
  - Reported by a member → 🔇 mute
  - 3 mutes within 24 hours → 🚫 removed and banned from every league group
- Banned members who rejoin are removed again automatically.
- Admins are never punished by the bot.

### 🏆 Tournaments
- Registration tournaments (`!join`) or ongoing ones with rounds and matchdays.
- Fixtures posted as pictures, with deadlines, automatic reminders and a "deadline passed" notice.
- Lists of unplayed matches that keep reminding the players involved.
- Players submit results (`!score`), and anyone can search them (`!find`).
- League table, official results, and tournament rules.
- Fixtures go to a tournament group and results go to a results group.

### 📢 Extras
- `!tagall` announcements and scheduled `!remind` messages that notify every member.
- Keyword triggers: for example, saying **BO3** makes the bot post an image.
- `!link` gets the group invite link.
- Welcomes new members with the rules, and answers when someone asks "what are the rules?"

---

## Commands

### Everyone
| Command | What it does |
|---|---|
| `!help` | List all commands |
| `!rules` | Group rules |
| `!report <reason>` | Reply to a message to report it |
| `!status` | Your warnings and mutes |
| `!tournament` · `!fixtures` · `!trules` | Tournament info, fixtures, rules |
| `!table` · `!result` · `!unplayed` | League table, latest results, unplayed matches |
| `!score Nelson 2-1 Tobi` | Submit your result (as a screenshot caption) |
| `!find <name>` | Search submitted results |
| `!join` · `!entries` | Register for a tournament / see who registered |
| `!link` | Group invite link |
| `!triggers` | List keyword triggers |

### Admins
| Command | What it does |
|---|---|
| `!setrules <text>` | Change the group rules |
| `!mute @person 2h <reason>` · `!unmute` · `!mutelist` | Mutes |
| `!ban @person <reason>` · `!unban` · `!banlist` · `!kick` | Bans and kicks |
| `!pardon @person` · `!history @person` | Clear or view someone's record |
| `!addword a, b` · `!delword a` · `!words` | Manage banned words |
| `!setautomute <hours>` · `!settings` | Mute length / view settings |
| `!settourgroup` · `!setresultsgroup` | Type inside the group you want to use for each |
| `!tournament new <name>` | Start an ongoing tournament (no registration) |
| `!tournament new <name> \| <deadline>` | Start a tournament with registration |
| `!round Matchday 11 \| 9pm` | Post a round's fixtures and deadline (as a picture caption) |
| `!setfixtures` · `!settrules` · `!settable` · `!result` | Text, or a picture caption |
| `!unplayed @A vs @B` · `!unplayed clear` | Unplayed matches |
| `!remind 6pm \| <message>` · `!reminders` · `!cancelreminder <n>` | Scheduled reminders |
| `!tagall <message>` | Announcement that notifies everyone |
| `!addtrigger bo3` · `!deltrigger bo3` | Keyword → image (as a picture caption) |
| `!delscore` | Remove a wrong result submission |
| `!resetlink` | Reset the invite link |
| `!tournament deadline <time>` · `!tournament end` | Change the deadline / finish the tournament |

Deadlines can be written as `9pm`, `9:30pm`, `tomorrow 6pm` or `30/11/2026 6:00pm`.

---

## Setup

### Requirements
- Node.js 20 or newer
- A spare WhatsApp number (WhatsApp or WhatsApp Business)

### Install
```bash
git clone https://github.com/sheggs-debug/whatsapp-league-bot.git
cd whatsapp-league-bot
npm install
```

Open `config.js` and set `PHONE_NUMBER`. You can also change the banned words, spam limits and punishment settings there.

### Run
```bash
npm start
```
- **QR mode** (`USE_PAIRING_CODE: false`): scan the QR code from the bot account's phone under **WhatsApp → Settings → Linked Devices → Link a Device**.
- **Pairing code mode** (`true`): enter the 8-character code under **Linked Devices → Link with phone number instead**, before it expires.

Then add the bot number to your groups, make it an **admin**, and type `!help`.

### Android (Termux)
```bash
pkg update && pkg upgrade -y
pkg install nodejs git -y
git clone https://github.com/sheggs-debug/whatsapp-league-bot.git ~/whatsapp-mod-bot
cd ~/whatsapp-mod-bot && npm install
termux-wake-lock && npm start
```
Install the bot in Termux's home folder, **not** in Downloads, or `npm install` fails. Set Termux's battery usage to **Unrestricted** so Android doesn't close it.

---

## Files
| File | Purpose |
|---|---|
| `bot.js` | The bot |
| `config.js` | Settings |
| `auth/` | WhatsApp login session (created on first run; **never share or upload it**) |
| `data.json` | Bans, mutes, warnings, tournaments, results (created automatically) |
| `media/` | Saved images (created automatically) |

`auth/`, `data.json` and `media/` are listed in `.gitignore`, so they stay off GitHub.

---

## Author

Nelson Akinwande. [LinkedIn](https://www.linkedin.com/in/nelson-akinwande) · [GitHub](https://github.com/sheggs-debug)
