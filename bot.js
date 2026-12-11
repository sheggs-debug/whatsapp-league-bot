import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import cfg from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, 'data.json');
const HOUR = 60 * 60 * 1000;
const P = cfg.PREFIX;

// =============== storage ===============
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = {}; }
db.groups ??= {};
const save = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
function G(group) {
  db.groups[group] ??= { members: {}, bans: {}, rulesText: null };
  db.groups[group].mutes ??= {};
  db.groups[group].settings ??= {};
  return db.groups[group];
}
function rec(group, user) {
  const m = G(group).members;
  m[user] ??= { probationUntil: 0, probationReporters: [], strikes: 0, kicks: 0, history: [] };
  return m[user];
}
const rulesOf = (group) => G(group).rulesText || cfg.RULES_TEXT;

// =============== helpers ===============
const norm = (jid) => (jid ? jidNormalizedUser(jid) : '');
const num = (jid) => jid.split('@')[0].split(':')[0];
const tag = (jid) => '@' + num(jid);
const fmtTime = (ms) =>
  new Date(ms).toLocaleString('en-GB', { timeZone: cfg.TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
function fmtLeft(ms) {
  if (ms <= 0) return 'now';
  const m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d && `${d}d`, h && `${h}h`, mm && `${mm}m`].filter(Boolean).join(' ') || 'under 1m';
}

let sock;
const metaCache = new Map();
const floodTracker = new Map();
const repeatTracker = new Map();
const rulesCooldown = new Map();
const triggerCooldown = new Map();
function findTrigger(text) {
  if (!text || !db.triggers) return null;
  for (const [word, t] of Object.entries(db.triggers)) {
    if (new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i').test(text)) return { word, t };
  }
  return null;
}

async function getMeta(group, fresh = false) {
  const c = metaCache.get(group);
  if (!fresh && c && Date.now() - c.at < 60_000) return c.meta;
  const meta = await sock.groupMetadata(group);
  metaCache.set(group, { meta, at: Date.now() });
  return meta;
}
const idsOf = (p) => (typeof p === 'string' ? [p] : [p.id, p.jid, p.lid, p.phoneNumber]).filter(Boolean).map(norm);
async function findParticipant(group, jid) {
  const meta = await getMeta(group);
  return meta.participants.find((p) => idsOf(p).includes(norm(jid)));
}
const isAdmin = async (group, jid) => !!(await findParticipant(group, jid))?.admin;
const botIds = () => [sock.user?.id, sock.user?.lid].filter(Boolean).map(norm);
const isBot = (jid) => botIds().includes(norm(jid));
async function botIsAdmin(group) {
  for (const id of botIds()) if (await isAdmin(group, id)) return true;
  return false;
}
const send = (group, text, mentions = []) => sock.sendMessage(group, { text, mentions });
const TAG_ALL = cfg.TAG_ALL_IN_REMINDERS ?? true; // reminders notify every member
async function everyone(group) {
  try {
    const meta = await getMeta(group, true);
    return meta.participants.map((p) => p.id).filter((j) => !isBot(j));
  } catch { return []; }
}

function unwrap(msg) {
  const m = msg.message || {};
  return m.ephemeralMessage?.message || m.viewOnceMessageV2?.message || m.viewOnceMessage?.message || m;
}
function getText(msg) {
  const m = unwrap(msg);
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
}
function getContext(msg) {
  const m = unwrap(msg);
  for (const k of Object.keys(m)) if (m[k]?.contextInfo) return m[k].contextInfo;
  return {};
}

// =============== bans ===============
function isBanned(group, p) {
  const bans = G(group).bans;
  return idsOf(p).some((id) => bans[id] || bans[num(id) + '@s.whatsapp.net']);
}
async function banUser(group, user, reason, by = 'bot') {
  G(group).bans[norm(user)] = { reason, by, at: Date.now() };
  save();
  if (!(await botIsAdmin(group))) {
    return send(group, `⚠️ ${tag(user)} is banned, but I'm not an admin so I can't remove them. Please make me a group admin.`, [user]);
  }
  try {
    if (await findParticipant(group, user)) await sock.groupParticipantsUpdate(group, [user], 'remove');
    rec(group, norm(user)).kicks++;
    save();
  } catch (e) {
    await send(group, `❌ Couldn't remove ${tag(user)} (${e.message}).`, [user]);
  }
}

// =============== mutes ===============
// WhatsApp has no per-member mute, so the bot deletes every message a muted member sends.
function parseDuration(s) {
  const m = (s || '').match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|hour|hours|d|day|days)?$/i);
  if (!m) return null;
  const n = parseFloat(m[1]), u = (m[2] || 'h').toLowerCase()[0];
  return n * (u === 'm' ? 60_000 : u === 'd' ? 24 * HOUR : HOUR);
}
const autoMuteHours = (group) => G(group).settings.autoMuteHours ?? cfg.AUTO_MUTE_HOURS;
function muteUser(group, user, ms, reason, by = 'bot') {
  G(group).mutes[norm(user)] = { until: Date.now() + ms, reason, by };
  save();
}
function isMuted(group, user) {
  const m = G(group).mutes[norm(user)];
  return !!m && Date.now() < m.until;
}

// =============== punishment ladder ===============
// Rule break -> warning. 2 warnings -> mute. Report -> mute.
// 3 mutes within 24 hours -> removed (and banned) from every league group.
const WARNINGS_BEFORE_MUTE = cfg.WARNINGS_BEFORE_MUTE ?? 2;
const MUTES_BEFORE_KICK = cfg.MUTES_BEFORE_KICK ?? 3;
const muteHours = (group) => autoMuteHours(group) > 0 ? autoMuteHours(group) : 1;
const mutesToday = (r) => (r.muteLog || []).filter((t) => Date.now() - t < 24 * HOUR);

async function removeFromLeague(user, reason) {
  let groups = {};
  try { groups = await sock.groupFetchAllParticipating(); } catch {}
  const ids = Object.keys(groups).filter((id) => !cfg.ONLY_GROUPS.length || cfg.ONLY_GROUPS.includes(id));
  let removed = 0;
  for (const id of ids) {
    if (cfg.AUTO_BAN_ON_KICK) G(id).bans[norm(user)] = { reason, by: 'bot', at: Date.now() };
    delete G(id).mutes[norm(user)];
    const p = (groups[id].participants || []).find((x) => idsOf(x).includes(norm(user)));
    if (p && (await botIsAdmin(id))) {
      try { await sock.groupParticipantsUpdate(id, [p.id], 'remove'); removed++; } catch {}
    }
  }
  save();
  return removed;
}

async function applyMute(group, user, reason, mentions = [user], ms = null, by = 'bot') {
  const r = rec(group, user);
  r.muteLog = mutesToday(r);
  r.muteLog.push(Date.now());
  const count = r.muteLog.length;
  if (count >= MUTES_BEFORE_KICK) {
    r.muteLog = []; r.warnings = 0; r.kicks++;
    save();
    await send(group,
      `🚫 ${tag(user)} has been muted *${MUTES_BEFORE_KICK} times in 24 hours*.\nLast reason: ${reason}\n\n` +
      `They are now *removed${cfg.AUTO_BAN_ON_KICK ? ' and banned' : ''}* from the league.`, mentions);
    if (!(await botIsAdmin(group))) return send(group, `⚠️ I'm not an admin here, so I couldn't remove them. Please make me admin.`);
    return removeFromLeague(user, reason);
  }
  const dur = ms || muteHours(group) * HOUR;
  muteUser(group, user, dur, reason, by);
  save();
  return send(group,
    `🔇 *MUTED* ${tag(user)} for *${fmtLeft(dur)}*\nReason: ${reason}\n\n` +
    `Mute *${count}/${MUTES_BEFORE_KICK}* in 24 hours. ${MUTES_BEFORE_KICK} mutes = removed from the league.`, mentions);
}

async function strike(group, user, reason, reporter = null) {
  const r = rec(group, user);
  r.history.push({ at: Date.now(), reason, reporter });
  if (r.history.length > 30) r.history.shift();
  r.warnings ??= 0;
  const mentions = [user, reporter].filter(Boolean);

  if (reporter) { // reports go straight to mute
    if (isMuted(group, user)) { save(); return send(group, `📝 Report noted. ${tag(user)} is already muted.`, mentions); }
    return applyMute(group, user, reason, mentions);
  }
  r.strikes++;
  r.warnings++;
  if (r.warnings >= WARNINGS_BEFORE_MUTE) {
    r.warnings = 0;
    return applyMute(group, user, `${reason} (${WARNINGS_BEFORE_MUTE} warnings)`, mentions);
  }
  save();
  return send(group,
    `⚠️ *WARNING ${r.warnings}/${WARNINGS_BEFORE_MUTE}* ${tag(user)}\nReason: ${reason}\n\n` +
    `${WARNINGS_BEFORE_MUTE - r.warnings} more warning${WARNINGS_BEFORE_MUTE - r.warnings > 1 ? 's' : ''} = 🔇 mute.`, mentions);
}

// =============== anti-spam / rule checks ===============
const LINK_RE = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|\b[a-z0-9-]+\.(com|net|org|ng|io|xyz|me|link|ly|site|online|shop)\b)/i;
const bannedWords = () => db.bannedWords ?? cfg.BANNED_WORDS;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function findViolation(msg, group, user, text) {
  const lower = text.toLowerCase();
  const now = Date.now();
  const key = `${group}|${user}`;

  if (cfg.BLOCK_LINKS && LINK_RE.test(text) && !cfg.ALLOWED_LINK_WORDS.some((w) => lower.includes(w.toLowerCase())))
    return 'posting links without permission';

  if (bannedWords().some((w) => new RegExp(`\\b${escapeRe(w)}\\b`, 'i').test(text)))
    return 'abusive language';

  const mentions = getContext(msg).mentionedJid || [];
  if (cfg.MAX_MENTIONS && mentions.length > cfg.MAX_MENTIONS) return 'mass-tagging members';

  // flood: too many messages too fast
  const times = (floodTracker.get(key) || []).filter((t) => now - t < cfg.FLOOD.WINDOW_SECONDS * 1000);
  times.push(now);
  floodTracker.set(key, times);
  if (times.length > cfg.FLOOD.MAX_MESSAGES) { floodTracker.set(key, []); return 'flooding the chat'; }

  // repeat: same message pasted again and again
  if (lower.trim().length >= 3) {
    const reps = (repeatTracker.get(key) || []).filter((r) => now - r.t < cfg.REPEAT.WINDOW_SECONDS * 1000);
    reps.push({ t: now, s: lower.trim() });
    repeatTracker.set(key, reps);
    if (reps.filter((r) => r.s === lower.trim()).length >= cfg.REPEAT.MAX_SAME_MESSAGE) {
      repeatTracker.set(key, []);
      return 'spamming the same message';
    }
  }
  return null;
}

const RULES_Q = /\b(what|wetin|where|send|show|drop|post|see)\b.*\brules?\b|\bgroup rules?\b|\brules\s*\?/i;

// =============== media (images) ===============
const MEDIA_DIR = path.join(__dirname, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const hasImage = (msg, ctx) => !!(unwrap(msg).imageMessage || ctx.quotedMessage?.imageMessage);
async function saveImage(msg, ctx, name) {
  let src = null;
  if (unwrap(msg).imageMessage) src = msg;
  else if (ctx.quotedMessage?.imageMessage) {
    src = { key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: ctx.quotedMessage };
  }
  if (!src) return null;
  const buf = await downloadMediaMessage(src, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
  const file = path.join(MEDIA_DIR, `${name}-${Date.now()}.jpg`);
  fs.writeFileSync(file, buf);
  return file;
}
async function announce(group, text, image = null, extra = []) {
  if (!TAG_ALL) return post(group, text, image, extra);
  const all = [...new Set([...(await everyone(group)), ...extra])];
  return post(group, `${text}\n\n📢 @everyone`, image, all);
}
async function post(group, text, image = null, mentions = []) {
  if (image && fs.existsSync(image)) return sock.sendMessage(group, { image: fs.readFileSync(image), caption: text, mentions });
  return send(group, text, mentions);
}

// =============== tournaments ===============
// One tournament at a time, shared across all groups (works with WhatsApp Communities).
const tGroup = () => db.tournamentGroup || db.tournament?.homeGroup;
const rGroup = () => db.resultsGroup || tGroup();
async function confirmElsewhere(from, to, label) {
  if (to && from !== to) await send(from, `✅ Posted in the ${label} group.`);
}

function todayStr(addDays = 0) {
  return new Date(Date.now() + addDays * 24 * HOUR).toLocaleDateString('en-CA', { timeZone: cfg.TIMEZONE }); // YYYY-MM-DD
}
function parseDeadline(s) {
  s = s.trim();
  const tm = s.match(/^(today|tomorrow|tmr)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (tm && (tm[3] || tm[4])) {
    let h = +tm[2]; const mi = tm[3] || '00'; const ap = tm[4]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
    const day = tm[1] && tm[1].toLowerCase() !== 'today' ? 1 : 0;
    let t = Date.parse(`${todayStr(day)}T${String(h).padStart(2, '0')}:${mi}:00${cfg.UTC_OFFSET}`);
    if (!tm[1] && t <= Date.now()) t += 24 * HOUR; // time already passed today -> tomorrow
    return isNaN(t) ? null : t;
  }
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  let y, mo, d, h, mi, ap;
  if (m) [, y, mo, d, h, mi, ap] = m;
  else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
    if (!m) return null;
    [, d, mo, y, h, mi, ap] = m;
  }
  h = +h;
  if (ap) { ap = ap.toLowerCase(); if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; }
  const pad = (x) => String(x).padStart(2, '0');
  const t = Date.parse(`${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${mi}:00${cfg.UTC_OFFSET}`);
  return isNaN(t) ? null : t;
}
const DEADLINE_HELP = `Deadline format: 9pm  ·  9:30pm  ·  tomorrow 6pm  ·  30/11/2026 6:00pm`;

function tournamentCard(t) {
  const now = Date.now();
  const open = t.deadline && now < t.deadline && !t.closed;
  if (t.ongoing) {
    return `🏆 *${t.name}*` +
      (t.round ? `\n🎯 Current round: *${t.round}*` : '') +
      (t.deadline ? `\n⏰ Deadline: ${fmtTime(t.deadline)}${open ? ` (${fmtLeft(t.deadline - now)} left)` : ' — *PASSED*'}` : '') +
      (t.fixtures ? `\n\n📅 *FIXTURES*\n${t.fixtures}` : t.fixturesImage ? `\n📅 Fixtures: type *${P}fixtures*` : '') +
      (t.rules ? `\n\n📜 *TOURNAMENT RULES*\n${t.rules}` : t.rulesImage ? `\n📜 Rules: type *${P}trules*` : '');
  }
  return `🏆 *${t.name}*\n` +
    `⏰ Deadline: ${fmtTime(t.deadline)}${open ? ` (${fmtLeft(t.deadline - now)} left)` : ' — *CLOSED*'}\n` +
    `👥 Registered: ${t.entries.length}` +
    (t.fixtures ? `\n\n📅 *FIXTURES*\n${t.fixtures}` : t.fixturesImage ? `\n📅 Fixtures: type *${P}fixtures*` : '') +
    (t.rules ? `\n\n📜 *TOURNAMENT RULES*\n${t.rules}` : t.rulesImage ? `\n📜 Rules: type *${P}trules*` : '') +
    (open ? `\n\n👉 Type *${P}join* to register.` : '');
}

async function checkTournaments() {
  const t = db.tournament;
  if (!t || t.closed || !t.deadline) return;
  const tg = tGroup();
  const now = Date.now();
  t.sent ??= [];
  for (const hrs of cfg.TOURNAMENT_REMINDERS_HOURS) {
    const key = `r${hrs}`;
    const at = t.deadline - hrs * HOUR;
    if (now >= at && now < t.deadline && !t.sent.includes(key)) {
      t.sent.push(key);
      save();
      if (now - at < 30 * 60_000) {
        const msgR = t.ongoing
          ? `⏳ *REMINDER:* ${t.round || t.name} deadline is in *${fmtLeft(t.deadline - now)}*!\nDeadline: ${fmtTime(t.deadline)}\n` +
            (t.unplayed ? `\n⚠️ *NOT YET PLAYED:*\n${t.unplayed.text}\n\nPlay your match before the deadline! ⚽` : `Play your matches and send results before then. ⚽`)
          : `⏳ *REMINDER:* ${t.name} registration closes in *${fmtLeft(t.deadline - now)}*!\nDeadline: ${fmtTime(t.deadline)}\nType *${P}join* to register.`;
        const tagList = TAG_ALL ? await everyone(tg) : (t.ongoing && t.unplayed ? t.unplayed.mentions : []);
        await send(tg, msgR + (TAG_ALL ? `\n\n📢 @everyone` : ''), tagList).catch(() => {});
      }
    }
  }
  if (now >= t.deadline && t.ongoing) {
    t.closed = true;
    save();
    await announce(tg,
      `🔔 *DEADLINE PASSED — ${(t.round || t.name).toUpperCase()}*\n\n` +
      `The deadline (${fmtTime(t.deadline)}) has passed. All ${t.round || ''} matches should now be completed.\n` +
      (t.rules ? `\n📜 *TOURNAMENT RULES*\n${t.rules}\n` : '') +
      `\nAdmins will confirm results. 🏆`).catch(() => {});
    if (t.rulesImage) await announce(tg, `📜 *${t.name} — TOURNAMENT RULES*`, t.rulesImage).catch(() => {});
    return;
  }
  if (now >= t.deadline) {
    t.closed = true;
    save();
    await announce(tg,
      `🔔 *DEADLINE PASSED — ${t.name.toUpperCase()}*\n\nRegistration is now *CLOSED*. ✅ ${t.entries.length} registered.\n` +
      (t.fixtures ? `\n📅 *FIXTURES*\n${t.fixtures}\n` : t.fixturesImage ? `\n📅 *FIXTURES* in the picture 👆\n` : '') +
      (t.rules ? `\n📜 *TOURNAMENT RULES*\n${t.rules}\n` : '') +
      `\nGood luck to everyone! 🏆`, t.fixturesImage).catch(() => {});
    if (t.rulesImage) await announce(tg, `📜 *${t.name} — TOURNAMENT RULES*`, t.rulesImage).catch(() => {});
    if (!t.rules && !t.rulesImage) await send(tg, `📜 Tournament rules: (Admins: set them with ${P}settrules)`).catch(() => {});
  }
}

// =============== commands ===============
const HELP = `🤖 *BOT COMMANDS*
*Everyone*
${P}rules – group rules
${P}report <reason> – reply to a message to report it
${P}status – your warnings & mutes
${P}tournament – current tournament info
${P}fixtures – tournament fixtures
${P}trules – tournament rules
${P}join – register for the tournament
${P}entries – who has registered
${P}table – league table
${P}link – group invite link
${P}unplayed – matches not yet played
${P}score Nelson 2-1 Tobi – submit your result (screenshot caption)
${P}find <name> – search results
${P}result – latest results

*Admins*
${P}setrules <text> – change group rules
${P}ban @person <reason> · ${P}unban @person/number · ${P}banlist
${P}mute @person 2h <reason> · ${P}unmute · ${P}mutelist
${P}setautomute <hours> – how long mutes last
${P}addword w1, w2 · ${P}delword w · ${P}words – banned words
${P}kick @person · ${P}pardon @person (clears warnings/mutes) · ${P}history @person
${P}settings – see current settings
${P}settourgroup – (type in tournament group)
${P}setresultsgroup – (type in results group)
${P}tournament new <name> | <deadline>
${P}tournament new <name> – ongoing tournament (no registration)
${P}round <round> | <deadline> – post a round's fixtures (picture caption)
${P}tournament deadline <new deadline>
${P}setfixtures · ${P}settrules – text or image caption
${P}result – text or image caption
${P}settable – update league table (text or image caption)
${P}unplayed <matches> – list unplayed matches (tag players) · ${P}unplayed clear
${P}remind <time> | <message> – tags everyone · ${P}reminders · ${P}cancelreminder <n>
${P}tagall <message> – announcement that tags everyone
${P}resetlink – reset the group invite link
${P}addtrigger bo3 (image caption) · ${P}deltrigger bo3 · ${P}triggers
${P}delscore – remove a wrong result submission
${P}tournament end – finish the tournament`;

async function handleCommand(msg, group, sender, text) {
  const mm = text.slice(P.length).match(/^(\S+)([\s\S]*)$/);
  if (!mm) return;
  const cmd = mm[1].toLowerCase();
  const raw = mm[2].trim(); // keeps new lines, for fixtures/rules
  const ctx = getContext(msg);
  const numberArg = raw.match(/^\+?(\d{7,15})\b/)?.[1];
  const target = ctx.participant || ctx.mentionedJid?.[0] || (numberArg ? `${numberArg}@s.whatsapp.net` : null);
  const reasonText = raw.replace(/@\d+/g, '').replace(/^\+?\d{7,15}\b/, '').trim();
  const admin = await isAdmin(group, sender);
  const adminOnly = () => send(group, `⛔ Only admins can use ${P}${cmd}.`);
  const g = G(group);
  const t = db.tournament;

  switch (cmd) {
    case 'help': case 'menu': return send(group, HELP);
    case 'groupid': return send(group, `Group ID: ${group}`);

    // ----- rules -----
    case 'rules': return send(group, rulesOf(group));
    case 'setrules':
      if (!admin) return adminOnly();
      if (!raw) return send(group, `Usage: ${P}setrules <the full rules text>  (or "${P}setrules default")`);
      g.rulesText = raw.toLowerCase() === 'default' ? null : raw;
      save();
      return send(group, `✅ Group rules updated.\n\n${rulesOf(group)}`);

    // ----- reporting & probation -----
    case 'report': {
      if (!target) return send(group, `To report, *reply* to the person's message and type ${P}report <reason>, or ${P}report @person <reason>.`);
      if (norm(target) === sender) return send(group, `You can't report yourself 🙂`);
      if (isBot(target)) return send(group, `You can't report the bot.`);
      if (await isAdmin(group, target)) return send(group, `Admins can't be reported through the bot. Please contact the group owner.`);
      if (!(await findParticipant(group, target))) return send(group, `That person is not in this group.`);
      if (cfg.DELETE_REPORTED_MESSAGE && ctx.stanzaId && ctx.participant && (await botIsAdmin(group))) {
        try { await sock.sendMessage(group, { delete: { remoteJid: group, id: ctx.stanzaId, participant: ctx.participant, fromMe: false } }); } catch {}
      }
      return strike(group, norm(target), `reported by ${tag(sender)} – ${reasonText || 'harassment'}`, sender);
    }
    case 'status': {
      const who = norm(target || sender);
      const r = rec(group, who);
      const m = g.mutes[who];
      return send(group, `📋 *STATUS* ${tag(who)}\n• Warnings: ${r.warnings || 0}/${WARNINGS_BEFORE_MUTE}\n` +
        `• Mutes in last 24h: ${mutesToday(r).length}/${MUTES_BEFORE_KICK}\n` +
        (m && Date.now() < m.until ? `• 🔇 Muted for ${fmtLeft(m.until - Date.now())} more` : `• Not muted`), [who]);
    }
    case 'pardon': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}pardon @person`);
      const r = rec(group, norm(target));
      r.probationUntil = 0; r.probationReporters = []; r.warnings = 0; r.muteLog = [];
      delete g.mutes[norm(target)]; save();
      return send(group, `🕊️ ${tag(target)} has been pardoned. Warnings and mutes cleared.`, [target]);
    }
    case 'history': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}history @person`);
      const r = rec(group, norm(target));
      const lines = r.history.slice(-10).map((h) => `• ${fmtTime(h.at)} – ${h.reason}`).join('\n') || 'No records.';
      return send(group, `📂 ${tag(target)}\nWarnings: ${r.strikes} | Removals: ${r.kicks}\n${lines}`, [target]);
    }

    // ----- mute -----
    case 'mute': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: reply to their message with ${P}mute 2h <reason>\nor ${P}mute @person 30m <reason>\n(m = minutes, h = hours, d = days. Default 1h)`);
      if (isBot(target) || (await isAdmin(group, target))) return send(group, `I can't mute an admin or myself.`);
      if (!(await botIsAdmin(group))) return send(group, `I need to be a group admin to mute people.`);
      const [first, ...more] = reasonText.split(/\s+/);
      const ms = parseDuration(first) || HOUR;
      const why = (parseDuration(first) ? more.join(' ') : reasonText).trim() || 'breaking group rules';
      return applyMute(group, norm(target), why, [target], ms, sender);
    }
    case 'unmute': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}unmute @person`);
      delete g.mutes[norm(target)]; save();
      return send(group, `🔊 ${tag(target)} has been unmuted.`, [target]);
    }
    case 'mutelist': {
      if (!admin) return adminOnly();
      const list = Object.entries(g.mutes).filter(([, m]) => Date.now() < m.until)
        .map(([j, m]) => `• ${tag(j)} – ${fmtLeft(m.until - Date.now())} left – ${m.reason}`);
      return send(group, list.length ? `🔇 *MUTED*\n${list.join('\n')}` : 'No one is muted.', Object.keys(g.mutes));
    }
    case 'setautomute': {
      if (!admin) return adminOnly();
      const h = parseFloat(raw);
      if (isNaN(h) || h <= 0) return send(group, `Usage: ${P}setautomute <hours>\nSets how long automatic mutes last.\nExample: ${P}setautomute 2  (2 hours) · ${P}setautomute 0.5  (30 minutes)\nNow: ${muteHours(group)} hour(s)`);
      g.settings.autoMuteHours = h; save();
      return send(group, `✅ Automatic mutes now last *${fmtLeft(h * HOUR)}*.`);
    }
    case 'settings': {
      if (!admin) return adminOnly();
      return send(group, `⚙️ *BOT SETTINGS*\n• Rule break → warning\n• ${WARNINGS_BEFORE_MUTE} warnings → mute\n• Reported → mute\n• Mute length: ${fmtLeft(muteHours(group) * HOUR)}\n• ${MUTES_BEFORE_KICK} mutes in 24h → removed${cfg.AUTO_BAN_ON_KICK ? ' & banned' : ''} from the league\n• Links blocked: ${cfg.BLOCK_LINKS ? 'yes' : 'no'}\n• Banned words: ${bannedWords().length} (see ${P}words)`);
    }

    // ----- banned words (league-wide) -----
    case 'addword': case 'addwords': {
      if (!admin) return adminOnly();
      const items = raw.split(/[,\n]+/).map((w) => w.trim().toLowerCase()).filter(Boolean);
      if (!items.length) return send(group, `Usage: ${P}addword word1, word2, word3\n(separate with commas)`);
      const list = new Set(bannedWords().map((w) => w.toLowerCase()));
      items.forEach((w) => list.add(w));
      db.bannedWords = [...list]; save();
      return send(group, `✅ Added ${items.length} word(s). Banned words: ${db.bannedWords.length}.\nAnyone who uses them gets a warning.`);
    }
    case 'delword': case 'removeword': {
      if (!admin) return adminOnly();
      const items = raw.split(/[,\n]+/).map((w) => w.trim().toLowerCase()).filter(Boolean);
      if (!items.length) return send(group, `Usage: ${P}delword word1, word2`);
      db.bannedWords = bannedWords().filter((w) => !items.includes(w.toLowerCase())); save();
      return send(group, `✅ Removed. Banned words: ${db.bannedWords.length}.`);
    }
    case 'words': case 'wordlist': {
      if (!admin) return adminOnly();
      const list = bannedWords();
      return send(group, list.length ? `🚫 *BANNED WORDS (${list.length})*\n${list.join(', ')}` : 'No banned words set.');
    }

    // ----- ban / kick -----
    case 'ban': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}ban @person <reason>  (or reply to their message, or ${P}ban 234801...)`);
      if (isBot(target) || (await isAdmin(group, target))) return send(group, `I can't ban an admin or myself.`);
      await send(group, `🔨 ${tag(target)} has been *banned*.\nReason: ${reasonText || 'breaking group rules'}`, [target]);
      return banUser(group, norm(target), reasonText || 'breaking group rules', sender);
    }
    case 'unban': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}unban @person  or  ${P}unban 2348012345678`);
      const before = Object.keys(g.bans).length;
      for (const k of Object.keys(g.bans)) if (k === norm(target) || num(k) === num(target)) delete g.bans[k];
      save();
      return send(group, before > Object.keys(g.bans).length ? `✅ ${tag(target)} is unbanned and can be added back.` : `That person isn't banned.`, [target]);
    }
    case 'banlist': {
      if (!admin) return adminOnly();
      const list = Object.entries(g.bans).map(([j, b]) => `• ${num(j)} – ${b.reason}`).join('\n');
      return send(group, list ? `🚷 *BANNED*\n${list}` : 'No one is banned.');
    }
    case 'kick': {
      if (!admin) return adminOnly();
      if (!target) return send(group, `Usage: ${P}kick @person`);
      if (isBot(target) || (await isAdmin(group, target))) return send(group, `I can't remove an admin or myself.`);
      if (!(await botIsAdmin(group))) return send(group, `I need to be a group admin to remove people.`);
      await sock.groupParticipantsUpdate(group, [target], 'remove');
      return send(group, `👢 ${tag(target)} was removed (not banned — they can be added back).`, [target]);
    }

    // ----- tournaments -----
    case 'settourgroup':
      if (!admin) return adminOnly();
      db.tournamentGroup = group; save();
      return send(group, `✅ This is now the *tournament group*. Announcements, fixtures, reminders and the deadline notice will be posted here.`);
    case 'setresultsgroup':
      if (!admin) return adminOnly();
      db.resultsGroup = group; save();
      return send(group, `✅ This is now the *results group*. Results will be posted here.`);
    case 'tourgroups':
      if (!admin) return adminOnly();
      return send(group, `🏟️ Tournament group: ${db.tournamentGroup ? 'set ✅' : 'not set (uses the group where the tournament was created)'}\n` +
        `🏅 Results group: ${db.resultsGroup ? 'set ✅' : 'not set (uses the tournament group)'}\n\n` +
        `To set: type *${P}settourgroup* or *${P}setresultsgroup* inside that group.`);

    case 'tournament': case 'tour': {
      const sub = (raw.split(/\s+/)[0] || '').toLowerCase();
      const rest = raw.slice(sub.length).trim();

      if (sub === 'new' || sub === 'create') {
        if (!admin) return adminOnly();
        const [name, dl] = rest.split('|').map((x) => x?.trim());
        if (name && !dl) { // ongoing tournament: no registration, rounds added with !round
          const poster0 = await saveImage(msg, ctx, 'poster');
          db.tournament = { name, ongoing: true, round: null, deadline: null, entries: [], fixtures: null, fixturesImage: null, rules: null, rulesImage: null,
            result: null, resultImage: null, posterImage: poster0, closed: false, sent: [], homeGroup: group };
          save();
          const tg0 = tGroup();
          await announce(tg0, `🏆 *${name}* is now running on the bot!\nFixtures and deadlines for each round will be posted here.`, poster0);
          await send(group, `✅ Ongoing tournament *${name}* created (no registration).\nNow post each round with:\n${P}round <round name> | <deadline>\nExample: ${P}round Semi-final | 9pm  (send it as the caption of the fixtures picture)`);
          return confirmElsewhere(group, tg0, 'tournament');
        }
        const deadline = dl && parseDeadline(dl);
        if (!name || !deadline) return send(group, `Usage: ${P}tournament new <name> | <deadline>\nExample: ${P}tournament new eFootball Cup | 30/11/2026 6:00pm\n${DEADLINE_HELP}\n(Tip: send it as the caption of a poster image to include the poster.)`);
        if (deadline <= Date.now()) return send(group, `That deadline is already in the past.`);
        const poster = await saveImage(msg, ctx, 'poster');
        db.tournament = { name, deadline, entries: [], fixtures: null, fixturesImage: null, rules: null, rulesImage: null,
          result: null, resultImage: null, posterImage: poster, closed: false, sent: [], homeGroup: group };
        save();
        const tg = tGroup();
        await announce(tg, `📢 *NEW TOURNAMENT!*\n\n${tournamentCard(db.tournament)}`, poster);
        return confirmElsewhere(group, tg, 'tournament');
      }
      if (sub === 'deadline' || sub === 'extend') {
        if (!admin) return adminOnly();
        if (!t) return send(group, `No tournament yet.`);
        const deadline = parseDeadline(rest);
        if (!deadline || deadline <= Date.now()) return send(group, `Give a future date. ${DEADLINE_HELP}`);
        t.deadline = deadline; t.closed = false; t.sent = []; save();
        await announce(tGroup(), `🔄 *${t.name}* deadline changed to *${fmtTime(deadline)}*.`);
        return confirmElsewhere(group, tGroup(), 'tournament');
      }
      if (sub === 'end' || sub === 'cancel') {
        if (!admin) return adminOnly();
        if (!t) return send(group, `No tournament to end.`);
        const tg = tGroup();
        db.tournament = null; save();
        await announce(tg, sub === 'cancel' ? `❌ *${t.name}* has been cancelled.` : `🏁 *${t.name}* has ended. Thanks to everyone who took part!`);
        return confirmElsewhere(group, tg, 'tournament');
      }
      if (!t) return send(group, `No tournament right now.${admin ? `\nCreate one: ${P}tournament new <name> | <deadline>` : ''}`);
      return post(group, tournamentCard(t), t.posterImage);
    }

    case 'round': {
      if (!admin) return adminOnly();
      const [rname, rdl] = raw.split('|').map((x) => x?.trim());
      const usage = `Usage (as the caption of the fixtures picture):\n${P}round Semi-final | 9pm\nOr with text fixtures:\n${P}round Final | tomorrow 6pm\nTeam A vs Team B\n\n${DEADLINE_HELP}`;
      if (!rname || !rdl) return send(group, usage);
      const firstLine = rdl.split('\n')[0].trim();
      const textFixtures = rdl.split('\n').slice(1).join('\n').trim() || null;
      const deadline = parseDeadline(firstLine);
      if (!deadline) return send(group, `I couldn't read that deadline.\n${DEADLINE_HELP}`);
      if (!db.tournament) {
        db.tournament = { name: 'Tournament', ongoing: true, entries: [], fixtures: null, fixturesImage: null, rules: null, rulesImage: null,
          result: null, resultImage: null, posterImage: null, homeGroup: group };
      }
      const tt = db.tournament;
      const img = await saveImage(msg, ctx, 'fixtures');
      tt.ongoing = true; tt.round = rname; tt.deadline = deadline; tt.closed = false; tt.sent = [];
      tt.fixturesImage = img || null; tt.fixtures = textFixtures; tt.unplayed = null;
      save();
      const tg = tGroup();
      await announce(tg,
        `📅 *${tt.name !== 'Tournament' ? tt.name + ' — ' : ''}${rname.toUpperCase()} FIXTURES*\n` +
        (textFixtures ? `\n${textFixtures}\n` : '') +
        `\n⏰ *Deadline: ${fmtTime(deadline)}* (${fmtLeft(deadline - Date.now())} from now)\nPlay your matches before the deadline. Good luck! ⚽`, img);
      return confirmElsewhere(group, tg, 'tournament');
    }

    case 'unplayed': case 'pending': {
      if (!raw) {
        if (!t?.unplayed) return send(group, `No unplayed matches listed.`);
        return send(group, `⚠️ *${t.round || t.name} — NOT YET PLAYED*\n${t.unplayed.text}` +
          (t.deadline && !t.closed ? `\n\n⏰ Deadline: ${fmtTime(t.deadline)} (${fmtLeft(t.deadline - Date.now())} left)` : ''), t.unplayed.mentions);
      }
      if (!admin) return adminOnly();
      if (!t) return send(group, `Create a tournament first.`);
      if (/^(clear|none|done)$/i.test(raw)) { t.unplayed = null; save(); return send(group, `✅ Unplayed list cleared — all matches played.`); }
      t.unplayed = { text: raw, mentions: ctx.mentionedJid || [] };
      save();
      const tg = tGroup() || group;
      await announce(tg, `⚠️ *${(t.round || t.name).toUpperCase()} — MATCHES NOT YET PLAYED*\n\n${raw}\n` +
        (t.deadline && !t.closed ? `\n⏰ Deadline: *${fmtTime(t.deadline)}* (${fmtLeft(t.deadline - Date.now())} left)\n` : '') +
        `Please play your match before the deadline! ⚽`, null, t.unplayed.mentions);
      return confirmElsewhere(group, tg, 'tournament');
    }

    case 'score': case 'submit': {
      const img = await saveImage(msg, ctx, 'score');
      if (!raw) return send(group, `To submit your match result, send the screenshot with this caption:\n${P}score Nelson 2-1 Tobi\n(or type it without a picture)`);
      db.scores ??= [];
      const entry = { id: Date.now(), text: raw, image: img, by: sender, round: t?.round || null, at: Date.now(), mentions: ctx.mentionedJid || [] };
      db.scores.push(entry);
      if (db.scores.length > 500) db.scores.shift();
      save();
      const rg = rGroup() || group;
      await post(rg, `📥 *RESULT SUBMITTED*${entry.round ? ` — ${entry.round}` : ''}\n⚽ ${raw}\nBy: ${tag(sender)}\n\nSearch results anytime: *${P}find <name>*`, img, [sender, ...entry.mentions]);
      if (rg !== group) await send(group, `✅ ${tag(sender)} your result was saved and posted in the results group.`, [sender]);
      return;
    }
    case 'find': case 'search': {
      const scores = db.scores || [];
      if (!raw && !ctx.mentionedJid?.length) return send(group, `Usage: ${P}find <player name or round>\nExamples: ${P}find Nelson · ${P}find Matchday 11 · ${P}find @person`);
      const q = raw.replace(/@\d+/g, '').trim().toLowerCase();
      const who = (ctx.mentionedJid || []).map(norm);
      const hits = scores.filter((s) =>
        (q && (s.text.toLowerCase().includes(q) || (s.round || '').toLowerCase().includes(q))) ||
        (who.length && (who.includes(s.by) || s.mentions?.map(norm).some((m) => who.includes(m))))).slice(-10).reverse();
      if (!hits.length) return send(group, `🔍 No results found for "${raw}".`);
      const list = hits.map((h, i) => `${i + 1}. ${h.round ? `[${h.round}] ` : ''}${h.text}${h.image ? ' 🖼️' : ''}\n    _${fmtTime(h.at)} · by ${tag(h.by)}_`).join('\n');
      await send(group, `🔍 *RESULTS FOR "${raw}"* (${hits.length})\n\n${list}`, hits.map((h) => h.by));
      for (const h of hits.filter((x) => x.image).slice(0, 3)) await post(group, `🖼️ ${h.round ? `[${h.round}] ` : ''}${h.text}`, h.image);
      return;
    }
    case 'delscore': {
      if (!admin) return adminOnly();
      const scores = db.scores || [];
      const last = scores.slice(-10).reverse();
      const i = parseInt(raw) - 1;
      if (!raw) return send(group, last.length ? `🗂️ *LATEST SUBMISSIONS*\n${last.map((h, j) => `${j + 1}. ${h.text} (by ${tag(h.by)})`).join('\n')}\n\nDelete one: ${P}delscore <number>` : 'No submissions.', last.map((h) => h.by));
      if (!last[i]) return send(group, `Usage: ${P}delscore <number>`);
      db.scores = scores.filter((x) => x.id !== last[i].id); save();
      return send(group, `🗑️ Deleted: ${last[i].text}`);
    }

    // ----- keyword triggers (e.g. BO3 -> image) -----
    case 'addtrigger': case 'settrigger': {
      if (!admin) return adminOnly();
      const [wordRaw, ...restT] = raw.split('|');
      const word = (wordRaw || '').trim().toLowerCase();
      const replyText = restT.join('|').trim() || null;
      const img = await saveImage(msg, ctx, 'trigger');
      if (!word || (!img && !replyText)) return send(group, `Send a picture with this caption:\n${P}addtrigger bo3\n\nOr reply to a picture with ${P}addtrigger bo3\nOr text only: ${P}addtrigger bo3 | Best of 3! 🔥`);
      db.triggers ??= {};
      db.triggers[word] = { image: img, text: replyText, by: sender, at: Date.now() };
      save();
      return post(group, `✅ Trigger saved: whenever someone says *${word.toUpperCase()}*, I'll post this.${replyText ? '\n\n' + replyText : ''}`, img);
    }
    case 'deltrigger': case 'removetrigger': {
      if (!admin) return adminOnly();
      const word = raw.trim().toLowerCase();
      if (!word || !db.triggers?.[word]) return send(group, `Usage: ${P}deltrigger <word>  (see ${P}triggers)`);
      delete db.triggers[word]; save();
      return send(group, `🗑️ Trigger *${word.toUpperCase()}* removed.`);
    }
    case 'triggers': {
      const list = Object.keys(db.triggers || {});
      return send(group, list.length ? `⚡ *KEYWORD TRIGGERS*\n${list.map((w) => `• ${w.toUpperCase()}`).join('\n')}` : 'No triggers set.');
    }

    // ----- invite links -----
    case 'link': case 'invite': {
      if (!(await botIsAdmin(group))) return send(group, `I need to be a group admin to get the invite link.`);
      try {
        const meta = await getMeta(group);
        const code = await sock.groupInviteCode(group);
        return send(group, `🔗 *${meta.subject || 'Group'} — INVITE LINK*\nhttps://chat.whatsapp.com/${code}`);
      } catch (e) { return send(group, `❌ Couldn't get the invite link (${e.message}).`); }
    }
    case 'resetlink': case 'revokelink': {
      if (!admin) return adminOnly();
      if (!(await botIsAdmin(group))) return send(group, `I need to be a group admin to reset the link.`);
      try {
        const code = await sock.groupRevokeInvite(group);
        return send(group, `♻️ Invite link reset. The old link no longer works.\n🔗 New link: https://chat.whatsapp.com/${code}`);
      } catch (e) { return send(group, `❌ Couldn't reset the link (${e.message}).`); }
    }

    case 'tagall': case 'everyone': case 'all': {
      if (!admin) return adminOnly();
      if (!raw) return send(group, `Usage: ${P}tagall <message>\nExample: ${P}tagall Matchday 11 deadline is 9pm tonight! ⚽`);
      return send(group, `📢 *ANNOUNCEMENT*\n${raw}\n\n@everyone`, await everyone(group));
    }

    case 'remind': {
      if (!admin) return adminOnly();
      const [when, ...restR] = raw.split('|');
      const text = restR.join('|').trim();
      const at = when && parseDeadline(when.trim());
      if (!at || !text) return send(group, `Usage: ${P}remind <time> | <message>\nExample: ${P}remind 6pm | Playoff matches must be played before 9pm! ⚽\n${DEADLINE_HELP}`);
      if (at <= Date.now()) return send(group, `That time has already passed.`);
      db.reminders ??= [];
      const target = tGroup() || group;
      db.reminders.push({ id: Date.now(), at, text, group: target, mentions: ctx.mentionedJid || [], tagAll: TAG_ALL });
      save();
      return send(group, `⏰ Reminder set for *${fmtTime(at)}* (in ${fmtLeft(at - Date.now())}), in the ${target === group ? 'this' : 'tournament'} group:\n"${text}"`);
    }
    case 'reminders': {
      if (!admin) return adminOnly();
      const list = (db.reminders || []).map((r, i) => `${i + 1}. ${fmtTime(r.at)} – ${r.text.slice(0, 60)}`).join('\n');
      return send(group, list ? `⏰ *SCHEDULED REMINDERS*\n${list}\n\nCancel one: ${P}cancelreminder <number>` : 'No reminders scheduled.');
    }
    case 'cancelreminder': {
      if (!admin) return adminOnly();
      const i = parseInt(raw) - 1;
      if (!db.reminders?.[i]) return send(group, `Usage: ${P}cancelreminder <number> (see ${P}reminders)`);
      const [r] = db.reminders.splice(i, 1); save();
      return send(group, `🗑️ Cancelled reminder: "${r.text.slice(0, 60)}"`);
    }

    case 'table': case 'standings': {
      const lt = db.leagueTable;
      if (!lt || (!lt.text && !lt.image)) return send(group, `No table posted yet.`);
      return post(group, `📊 *LEAGUE TABLE*${lt.text ? '\n' + lt.text : ''}\n\n_Updated: ${fmtTime(lt.at)}_`, lt.image);
    }
    case 'settable': {
      if (!admin) return adminOnly();
      const img = await saveImage(msg, ctx, 'table');
      if (!raw && !img) return send(group, `Send the table picture with *${P}settable* as the caption, or reply to the picture with *${P}settable*.\nOr type the table as text after ${P}settable`);
      db.leagueTable = { text: raw || null, image: img || null, at: Date.now() };
      save();
      const tg = tGroup() || group;
      await announce(tg, `📊 *LEAGUE TABLE UPDATED*${raw ? '\n' + raw : ''}\n\nType *${P}table* anytime to see it.`, img);
      return confirmElsewhere(group, tg, 'tournament');
    }

    case 'fixtures':
      if (!t || (!t.fixtures && !t.fixturesImage)) return send(group, `No fixtures posted yet.`);
      return post(group, `📅 *${t.name} — FIXTURES*${t.fixtures ? '\n' + t.fixtures : ''}`, t.fixturesImage);
    case 'setfixtures': {
      if (!admin) return adminOnly();
      if (!t) return send(group, `Create a tournament first: ${P}tournament new <name> | <deadline>`);
      const img = await saveImage(msg, ctx, 'fixtures');
      if (!raw && !img) return send(group, `Send the fixtures picture with *${P}setfixtures* as the caption, or reply to the picture with *${P}setfixtures*.\nOr type:\n${P}setfixtures\nTeam A vs Team B – Sat 4pm`);
      if (img) t.fixturesImage = img;
      if (raw) t.fixtures = raw; else if (img) t.fixtures = null;
      save();
      await announce(tGroup(), `📅 *${t.name} — FIXTURES*${t.fixtures ? '\n' + t.fixtures : ''}`, t.fixturesImage);
      return confirmElsewhere(group, tGroup(), 'tournament');
    }
    case 'trules':
      if (!t || (!t.rules && !t.rulesImage)) return send(group, `No tournament rules posted yet.`);
      return post(group, `📜 *${t.name} — TOURNAMENT RULES*${t.rules ? '\n' + t.rules : ''}`, t.rulesImage);
    case 'settrules': {
      if (!admin) return adminOnly();
      if (!t) return send(group, `Create a tournament first.`);
      const img = await saveImage(msg, ctx, 'rules');
      if (!raw && !img) return send(group, `Send the rules picture with *${P}settrules* as the caption, or type ${P}settrules <rules text>`);
      if (img) t.rulesImage = img;
      if (raw) t.rules = raw; else if (img) t.rules = null;
      save();
      return post(group, `✅ Tournament rules saved. They'll be announced in the tournament group when the deadline passes.${t.rules ? '\n\n📜 ' + t.rules : ''}`, t.rulesImage);
    }

    case 'join': {
      if (!t) return send(group, `No tournament open right now.`);
      if (t.ongoing) return send(group, `*${t.name}* is already in progress — registration is closed.`);
      if (t.closed || Date.now() >= t.deadline) return send(group, `❌ Registration for *${t.name}* is closed.`);
      if (t.entries.includes(sender)) return send(group, `${tag(sender)} you're already registered ✅`, [sender]);
      t.entries.push(sender); save();
      return send(group, `✅ ${tag(sender)} registered for *${t.name}*! (${t.entries.length} so far)`, [sender]);
    }
    case 'unjoin': case 'leave': {
      if (!t || t.closed) return send(group, `You can't withdraw now.`);
      t.entries = t.entries.filter((e) => e !== sender); save();
      return send(group, `${tag(sender)} has withdrawn from *${t.name}*.`, [sender]);
    }
    case 'entries': case 'players': {
      if (!t) return send(group, `No tournament right now.`);
      const list = t.entries.map((e, i) => `${i + 1}. ${tag(e)}`).join('\n') || 'No one yet.';
      return send(group, `👥 *${t.name} — REGISTERED (${t.entries.length})*\n${list}`, t.entries);
    }
    case 'result': case 'results': {
      const withImage = hasImage(msg, ctx);
      if (!raw && !withImage) {
        if (!t || (!t.result && !t.resultImage)) return send(group, `No results posted yet.`);
        return post(group, `🏆 *${t.name} — RESULTS*${t.result ? '\n' + t.result : ''}`, t.resultImage);
      }
      if (!admin) return adminOnly();
      const name = t?.name || 'TOURNAMENT';
      const img = await saveImage(msg, ctx, 'result');
      if (t) { t.result = raw || null; t.resultImage = img; save(); }
      const rg = rGroup() || group;
      await announce(rg, `🏆🏆 *${name.toUpperCase()} — RESULTS* 🏆🏆${raw ? '\n\n' + raw : ''}\n\nCongratulations to the winners! 🎉`, img, ctx.mentionedJid || []);
      return confirmElsewhere(group, rg, 'results');
    }
  }
}

// =============== message handler ===============
async function onMessage(msg) {
  const group = msg.key.remoteJid;
  if (!group?.endsWith('@g.us') || msg.key.fromMe || !msg.message) return;
  if (cfg.ONLY_GROUPS.length && !cfg.ONLY_GROUPS.includes(group)) return;

  const sender = norm(msg.key.participant);
  if (!sender) return;
  const text = getText(msg);

  if (isMuted(group, sender) && !(await isAdmin(group, sender))) {
    if (await botIsAdmin(group)) { try { await sock.sendMessage(group, { delete: msg.key }); } catch {} }
    return;
  }

  if (text.startsWith(P)) return handleCommand(msg, group, sender, text);

  if (cfg.AUTO_ANSWER_RULES_QUESTION && RULES_Q.test(text) && text.length < 120) {
    const last = rulesCooldown.get(group) || 0;
    if (Date.now() - last > 2 * 60_000) {
      rulesCooldown.set(group, Date.now());
      await send(group, rulesOf(group));
    }
  }

  const trig = findTrigger(text);
  if (trig) {
    const key = `${group}|${trig.word}`;
    if (Date.now() - (triggerCooldown.get(key) || 0) > 60_000) {
      triggerCooldown.set(key, Date.now());
      await post(group, trig.t.text || `*${trig.word.toUpperCase()}* 🔥`, trig.t.image).catch(() => {});
    }
  }

  if (await isAdmin(group, sender)) return; // admins are exempt
  const violation = findViolation(msg, group, sender, text);
  if (!violation) return;
  if (await botIsAdmin(group)) {
    try { await sock.sendMessage(group, { delete: msg.key }); } catch {}
  }
  await strike(group, sender, violation);
}

// =============== timers (probation + tournaments) ===============
async function tick() {
  if (!sock?.user) return;
  const now = Date.now();
  for (const [group, g] of Object.entries(db.groups)) {
    for (const [user, r] of Object.entries(g.members)) {
      if (r.probationUntil && now >= r.probationUntil && !r.endAnnounced) {
        r.endAnnounced = true; r.probationUntil = 0; r.probationReporters = []; save();
        if (cfg.ANNOUNCE_PROBATION_END) await send(group, `✅ ${tag(user)} has completed probation. Clean slate — keep it respectful!`, [user]).catch(() => {});
      }
    }
    for (const [user, m] of Object.entries(g.mutes || {})) {
      if (now >= m.until) {
        delete g.mutes[user]; save();
        await send(group, `🔊 ${tag(user)} is no longer muted. Please follow the rules.`, [user]).catch(() => {});
      }
    }
  }
  for (const r of [...(db.reminders || [])]) {
    if (now >= r.at) {
      db.reminders = db.reminders.filter((x) => x.id !== r.id); save();
      if (now - r.at < 60 * 60_000) {
        const tagList = r.tagAll ? await everyone(r.group) : r.mentions;
        await send(r.group, `⏰ *REMINDER*\n${r.text}${r.tagAll ? '\n\n📢 @everyone' : ''}`, tagList).catch(() => {});
      }
    }
  }
  await checkTournaments();
}
setInterval(() => tick().catch((e) => console.error('tick error:', e.message)), 30_000);

// =============== connection ===============
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth'));
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }), browser: ['GroupBot', 'Chrome', '1.0'] });
  sock.ev.on('creds.update', saveCreds);

  if (cfg.USE_PAIRING_CODE && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(cfg.PHONE_NUMBER.replace(/\D/g, ''));
        console.log(`\n🔑 PAIRING CODE: ${code}\nWhatsApp → Linked devices → Link a device → Link with phone number instead → enter this code.\n`);
      } catch (e) { console.log('Could not get pairing code:', e.message); }
    }, 3000);
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && !cfg.USE_PAIRING_CODE) { console.log('Scan this QR (WhatsApp → Linked devices):'); qrcode.generate(qr, { small: true }); }
    if (connection === 'open') console.log('✅ Bot connected and running.');
    if (connection === 'close') {
      if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) {
        console.log('❌ Logged out. Delete the "auth" folder and run again to re-link.');
      } else { console.log('Connection closed, reconnecting...'); setTimeout(start, 3000); }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try { await onMessage(msg); } catch (e) { console.error('Error:', e.message); }
    }
  });

  sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
    metaCache.delete(id);
    if (action !== 'add') return;
    if (cfg.ONLY_GROUPS.length && !cfg.ONLY_GROUPS.includes(id)) return;
    const welcome = [];
    for (const p of participants) {
      const jid = typeof p === 'string' ? p : p.id;
      if (isBot(jid)) continue;
      if (isBanned(id, p)) {
        await send(id, `🚷 ${tag(jid)} is banned from this group and has been removed.`, [jid]).catch(() => {});
        if (await botIsAdmin(id)) await sock.groupParticipantsUpdate(id, [jid], 'remove').catch(() => {});
      } else welcome.push(jid);
    }
    if (welcome.length && cfg.WELCOME_NEW_MEMBERS) {
      await send(id, `👋 Welcome ${welcome.map(tag).join(' ')}!\n\n${rulesOf(id)}`, welcome).catch(() => {});
    }
  });

  sock.ev.on('groups.update', (u) => u.forEach((x) => metaCache.delete(x.id)));
}

start();
