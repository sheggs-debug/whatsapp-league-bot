// ===== EDIT THESE SETTINGS =====
export default {
  // Command prefix, e.g. !rules, !help
  PREFIX: '!',

  // Login method. true = 8-character pairing code. false = QR code (scan it from another phone).
  USE_PAIRING_CODE: false,

  // The bot's WhatsApp number: country code + number, no "+" or spaces. Use a spare number.
  PHONE_NUMBER: '2348000000000',

  TIMEZONE: 'Africa/Lagos',
  UTC_OFFSET: '+01:00', // used when admins type deadlines like "9pm"

  // ---------- Punishment ladder ----------
  // Rule break -> warning. WARNINGS_BEFORE_MUTE warnings -> mute. Reported -> mute.
  // MUTES_BEFORE_KICK mutes within 24 hours -> removed from every league group.
  WARNINGS_BEFORE_MUTE: 2,
  MUTES_BEFORE_KICK: 3,
  AUTO_MUTE_HOURS: 1,              // how long a mute lasts (admins can change with !setautomute)
  AUTO_BAN_ON_KICK: true,          // removed members are also banned (auto-removed if they rejoin)
  DELETE_REPORTED_MESSAGE: true,
  WELCOME_NEW_MEMBERS: true,
  ANNOUNCE_PROBATION_END: true,

  // ---------- Anti-spam (admins are never affected) ----------
  BLOCK_LINKS: true,
  ALLOWED_LINK_WORDS: [],                               // e.g. ['youtube.com']
  BANNED_WORDS: ['idiot', 'stupid', 'werey', 'fool'],   // starting list; admins manage it with !addword / !delword
  FLOOD: { MAX_MESSAGES: 7, WINDOW_SECONDS: 10 },       // too many messages too fast
  REPEAT: { MAX_SAME_MESSAGE: 3, WINDOW_SECONDS: 120 }, // same message pasted again and again
  MAX_MENTIONS: 5,                                      // tagging lots of people at once

  // Reply with the rules when someone asks e.g. "what are the rules?"
  AUTO_ANSWER_RULES_QUESTION: true,

  // ---------- Tournaments ----------
  TOURNAMENT_REMINDERS_HOURS: [24, 1, 0.25], // reminders before a deadline (hours)
  TAG_ALL_IN_REMINDERS: true,                // announcements and reminders tag every member

  // Leave empty to work in every group. Or list group IDs (type !groupid in a group).
  ONLY_GROUPS: [],

  // Default group rules (admins can change them from WhatsApp with !setrules)
  RULES_TEXT: `📜 *GROUP RULES*
1. Respect everyone. No insults or foul language.
2. No links or adverts without admin approval.
3. No spamming, flooding or mass-tagging.

🛡️ *Punishment*
• Rule break → warning
• 2 warnings → muted
• Reported → muted
• 3 mutes in 24 hours → removed from the league

🚨 Being harassed? Reply to the message and type: !report <reason>`,
};
