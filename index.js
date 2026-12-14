const { Client, GatewayIntentBits, Partials, PermissionFlagsBits, AuditLogEvent } = require('discord.js');
const express = require('express');
const store = require('./store');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent
  ],
  // Old messages are not in memory. Without these the bot never hears about
  // an edit of a message that was posted before it started.
  partials: [Partials.Message, Partials.Channel]
});

const BYPASS_ROLE_ID = '1575638761294004276';

// Role that may use the commands, together with every role above it
const MODERATOR_ROLE_ID = '1531097387605430422';

// Message commands work with this prefix as well as the slash commands
const PREFIX = '.';

// How long a user may keep the bypass role without posting an invite
const EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// A successful command answer is public, then removed after this time
const SUCCESS_DELETE_MS = 10 * 60 * 1000; // 10 minutes

// The "Thanks, your Invite was posted" notice is removed after this time
const NOTICE_DELETE_MS = 3 * 60 * 1000; // 3 minutes

// When Discord refuses to take the expired role away, the bot tries again:
// 5 minutes later, then 10, 20, 40 minutes, up to 6 hours between tries.
// The member stays on the list until the role is really gone.
const ROLE_RETRY_MS = 5 * 60 * 1000;
const ROLE_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

// Every invite link Discord accepts, in any letter case:
// discord.gg, dsc.gg, discord.me, discord.io, invite.gg,
// discord.com/invite and discordapp.com/invite. A code after the slash is required.
const INVITE_PATTERN = /(?<![\w.-])(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|dsc\.gg|discord\.me|discord\.io|invite\.gg|discord\.com\/invite|discordapp\.com\/invite)\/\S*/i;

function hasInvite(text) {
  return typeof text === 'string' && INVITE_PATTERN.test(text);
}

// Discord user that gets a DM when something breaks
const ERROR_DM_USER_ID = process.env.ERROR_DM_USER_ID || '713348706375827486';

// "/health" waits this long after a deploy or a reconnect before it complains,
// so a short reconnect does not raise an alert
const HEALTH_GRACE_MS = 2 * 60 * 1000;
const STARTED_AT = Date.now();
let lastReadyAt = null;

// Pending expiries: "guildId:userId" -> timestamp when the role is taken away.
// The list lives in Upstash Redis, so it survives a restart or redeploy on Render.
const expiries = new Map();
const timers = new Map();
const dmSentAt = new Map();

// Members whose expired role could not be removed yet:
// "guildId:userId" -> number of failed tries
const roleRetries = new Map();

// Messages the bot must delete later (success answers, the thanks notice):
// "channelId:messageId" -> timestamp. Also in Upstash, so a restart does not
// leave those messages in the channel forever.
const pendingDeletes = new Map();
const deleteTimers = new Map();

// Users whose invite is being handled right now. Two invites at the same time
// must not send two "Thanks" notices.
const completing = new Set();

// Users whose role the bot is adding right now. The role change event of the
// bot itself must not look like a role added by hand.
const expectedAdds = new Set();

const expiryKey = (guildId, userId) => `${guildId}:${userId}`;
const deleteKey = (channelId, messageId) => `${channelId}:${messageId}`;

store.setErrorHandler((what, error) => reportError(`Storage: ${what}`, error));

// Writes to the Render log and sends a DM to ERROR_DM_USER_ID.
// The same problem is not DM'd twice inside the cooldown, so a broken
// store cannot fill the DM inbox.
async function reportError(context, error, cooldownMs = 10 * 60 * 1000) {
  const detail = error && error.message ? error.message : String(error);
  console.log(`[Error] ${context}: ${detail}`);

  if (!client.isReady()) return;

  const signature = `${context} | ${detail}`.slice(0, 300);
  const now = Date.now();
  const last = dmSentAt.get(signature) || 0;
  if (now - last < cooldownMs) return;

  if (dmSentAt.size > 200) dmSentAt.clear();
  dmSentAt.set(signature, now);

  try {
    const user =
      client.users.cache.get(ERROR_DM_USER_ID) ??
      (await client.users.fetch(ERROR_DM_USER_ID));

    await user.send({
      content: `⚠️ **Bot error**\n**Where:** ${context}\n\`\`\`\n${detail.slice(0, 1200)}\n\`\`\``,
      allowedMentions: { parse: [] }
    });
  } catch (e) {
    console.log('Could not send the error DM:', e.message);
  }
}

async function loadExpiries() {
  if (!store.enabled()) {
    console.log(
      'WARNING: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set. ' +
      'Pending expiries stay in memory and are lost on restart.'
    );
    return;
  }

  try {
    const saved = await store.all();
    for (const [key, expiresAt] of saved) expiries.set(key, expiresAt);
  } catch (e) {
    await reportError('Could not load expiries from Upstash', e);
  }
}

async function loadPendingDeletes() {
  if (!store.enabled()) return;

  try {
    const saved = await store.all(store.deleteHash);
    for (const [key, deleteAt] of saved) pendingDeletes.set(key, deleteAt);
  } catch (e) {
    await reportError('Could not load message deletions from Upstash', e);
  }
}

// Checks the two things Discord needs before the bot may hand out the role:
// 1. the bot has "Manage Roles"
// 2. the bot's highest role sits ABOVE the bypass role
async function checkSetup(guild) {
  const botMember = guild.members.me ?? (await guild.members.fetchMe());

  const bypassRole =
    guild.roles.cache.get(BYPASS_ROLE_ID) ??
    (await guild.roles.fetch(BYPASS_ROLE_ID).catch(() => null));

  if (!bypassRole) {
    return {
      ok: false,
      reason:
        `I can't find a role with the ID \`${BYPASS_ROLE_ID}\` in **${guild.name}**.\n` +
        '`BYPASS_ROLE_ID` in my code must be a role ID from THIS server ' +
        '(Server Settings → Roles → right-click the role → Copy Role ID).'
    };
  }

  if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return {
      ok: false,
      reason:
        'I am missing the **Manage Roles** permission.\n' +
        `Give it to my role (**${botMember.roles.highest.name}**) in Server Settings → Roles.`
    };
  }

  if (botMember.roles.highest.position <= bypassRole.position) {
    return {
      ok: false,
      reason:
        'My role is too low in the role list, so Discord refuses to give out the bypass role.\n\n' +
        `• My highest role: **${botMember.roles.highest.name}** (position ${botMember.roles.highest.position})\n` +
        `• Bypass role: **${bypassRole.name}** (position ${bypassRole.position})\n\n` +
        `Fix: Server Settings → Roles, drag **${botMember.roles.highest.name}** ABOVE **${bypassRole.name}**, then save.`
    };
  }

  if (bypassRole.managed) {
    return {
      ok: false,
      reason: `**${bypassRole.name}** is managed by an integration and can't be handed out manually.`
    };
  }

  return { ok: true, botMember, bypassRole };
}

// Discord also refuses to touch a member whose highest role is not below the bot's.
// The server owner can never be edited by a bot, no matter the role order.
async function checkTarget(botMember, targetMember) {
  if (targetMember.id === targetMember.guild.ownerId) {
    return {
      ok: false,
      reason: 'That user is the **server owner**. Discord does not let bots change the roles of the server owner.'
    };
  }

  if (targetMember.roles.highest.position >= botMember.roles.highest.position) {
    return {
      ok: false,
      reason:
        'That member is ranked too high for me to edit.\n\n' +
        `• Their highest role: **${targetMember.roles.highest.name}** (position ${targetMember.roles.highest.position})\n` +
        `• My highest role: **${botMember.roles.highest.name}** (position ${botMember.roles.highest.position})\n\n` +
        `Fix: drag **${botMember.roles.highest.name}** above their highest role, or pick a member with a lower role.`
    };
  }

  return { ok: true };
}

// Admins, members with Manage Roles, and every member whose highest role is
// the Moderator role or above may change the role
function canUseBypass(member) {
  if (!member) return false;

  if (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageRoles)
  ) {
    return true;
  }

  const moderatorRole = member.guild?.roles?.cache?.get(MODERATOR_ROLE_ID);
  if (!moderatorRole) return false;

  const highest = member.roles?.highest;
  return Boolean(highest) && highest.position >= moderatorRole.position;
}

// Shared by /bypass and .bypass, returns a message to send back
async function grantBypass(guild, targetMember) {
  if (targetMember.roles.cache.has(BYPASS_ROLE_ID)) {
    return { ok: false, text: `<@${targetMember.id}> already has the Bypass-Role! ✅` };
  }

  const setup = await checkSetup(guild);
  if (!setup.ok) {
    return { ok: false, text: `⚠️ I can't hand out the role.\n\n${setup.reason}` };
  }

  const targetCheck = await checkTarget(setup.botMember, targetMember);
  if (!targetCheck.ok) {
    return { ok: false, text: `⚠️ I can't give <@${targetMember.id}> the role.\n\n${targetCheck.reason}` };
  }

  const key = expiryKey(guild.id, targetMember.id);
  expectedAdds.add(key);
  scheduleExpiry(guild.id, targetMember.id, Date.now() + EXPIRY_MS);

  try {
    await targetMember.roles.add(setup.bypassRole);
  } catch (e) {
    cancelExpiry(guild.id, targetMember.id);
    throw e;
  } finally {
    // A late role event must not count as a role added by hand either
    setTimeout(() => expectedAdds.delete(key), 60 * 1000);
  }

  return {
    ok: true,
    text: `<@${targetMember.id}> has been given the Bypass-Role! ✅ They can now post invites once. The role is removed automatically after 24 hours if they don't.`
  };
}

// Shared by /unbypass and .unbypass
async function revokeBypass(guild, targetMember) {
  if (!targetMember.roles.cache.has(BYPASS_ROLE_ID)) {
    return { ok: false, text: `<@${targetMember.id}> does not have the Bypass-Role.` };
  }

  const setup = await checkSetup(guild);
  if (!setup.ok) {
    return { ok: false, text: `⚠️ I can't change the role.\n\n${setup.reason}` };
  }

  const targetCheck = await checkTarget(setup.botMember, targetMember);
  if (!targetCheck.ok) {
    return { ok: false, text: `⚠️ I can't change the roles of <@${targetMember.id}>.\n\n${targetCheck.reason}` };
  }

  await targetMember.roles.remove(setup.bypassRole);
  cancelExpiry(guild.id, targetMember.id);

  return { ok: true, text: `The Bypass-Role was removed from <@${targetMember.id}>. ✅` };
}

// Shared by /bypasslist and .bypasslist
function listBypasses(guild) {
  const rows = [...expiries.entries()]
    .filter(([key]) => key.startsWith(`${guild.id}:`))
    .map(([key, expiresAt]) => ({
      key,
      userId: key.split(':')[1],
      expiresAt,
      retrying: roleRetries.has(key)
    }))
    .sort((a, b) => a.expiresAt - b.expiresAt);

  if (!rows.length) {
    return 'No pending bypass expiries. Nobody holds the role right now.';
  }

  const shown = rows.slice(0, 25).map((row) => {
    const unix = Math.floor(row.expiresAt / 1000);
    const note = row.retrying ? ' — still has the role, removal will be tried again' : '';
    return `• <@${row.userId}> — <t:${unix}:R> (<t:${unix}:f>)${note}`;
  });

  const extra = rows.length > 25 ? `\n…and ${rows.length - 25} more.` : '';
  return `**Pending bypass expiries (${rows.length})**\n${shown.join('\n')}${extra}`;
}

// Discord answers 10004 (Unknown Guild) and 10007 (Unknown Member) when the
// server or the member is gone. That is not a failure: there is no role to remove.
function isGone(error) {
  const code = error?.code ?? error?.rawError?.code;
  return code === 10004 || code === 10007 || code === 10013;
}

// Forgets the member for good. Only called when the role is really gone,
// so an entry is never lost while the member can still hold the role.
async function forgetExpiry(guildId, userId) {
  const key = expiryKey(guildId, userId);
  expiries.delete(key);
  roleRetries.delete(key);
  await store.remove(key);
}

// Another try later. The member stays on the list until the role is gone.
function retryExpiry(guildId, userId) {
  const key = expiryKey(guildId, userId);
  const attempt = (roleRetries.get(key) || 0) + 1;
  roleRetries.set(key, attempt);

  const delay = Math.min(ROLE_RETRY_MS * 2 ** (attempt - 1), ROLE_RETRY_MAX_MS);
  const nextTry = Date.now() + delay;

  // Keep the new time in memory and in Upstash, so a restart tries again too
  expiries.set(key, nextTry);
  store.set(key, nextTry);

  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => removeExpiredRole(guildId, userId), delay));

  console.log(
    `Could not remove the bypass role from ${userId}. Next try in ${Math.round(delay / 60000)} minute(s).`
  );
}

// Takes the role away when the time is up (or as soon as the bot comes back after a restart).
// The stored entry is removed only after the role is really gone: a failed
// removal is retried instead of being forgotten.
async function removeExpiredRole(guildId, userId) {
  const key = expiryKey(guildId, userId);
  clearTimeout(timers.get(key));
  timers.delete(key);

  try {
    const guild =
      client.guilds.cache.get(guildId) ??
      (await client.guilds.fetch(guildId));

    const member =
      guild.members.cache.get(userId) ??
      (await guild.members.fetch(userId));

    if (!member.roles.cache.has(BYPASS_ROLE_ID)) {
      // The role is gone already, so there is nothing left to do
      await forgetExpiry(guildId, userId);
      return;
    }

    await member.roles.remove(BYPASS_ROLE_ID);
    await forgetExpiry(guildId, userId);
    console.log(`Bypass role expired for ${member.user.tag} in "${guild.name}".`);
  } catch (e) {
    if (isGone(e)) {
      // The server or the member is gone, and the role went with them
      await forgetExpiry(guildId, userId);
      return;
    }

    await reportError(`Removing the expired bypass role from ${userId}`, e);
    retryExpiry(guildId, userId);
  }
}

function scheduleExpiry(guildId, userId, expiresAt, persist = true) {
  const key = expiryKey(guildId, userId);
  expiries.set(key, expiresAt);
  roleRetries.delete(key);
  if (persist) store.set(key, expiresAt);

  clearTimeout(timers.get(key));
  const delay = Math.max(0, expiresAt - Date.now());
  timers.set(
    key,
    setTimeout(() => removeExpiredRole(guildId, userId), delay)
  );
}

function cancelExpiry(guildId, userId) {
  const key = expiryKey(guildId, userId);
  clearTimeout(timers.get(key));
  timers.delete(key);
  expiries.delete(key);
  roleRetries.delete(key);
  store.remove(key);
}

function rescheduleAll() {
  for (const [key, expiresAt] of expiries) {
    const [guildId, userId] = key.split(':');
    scheduleExpiry(guildId, userId, expiresAt, false);
  }
  if (expiries.size) {
    console.log(`Re-scheduled ${expiries.size} pending bypass expiry(ies).`);
  }
}

// Deletes one of the bot's own messages when its time is up
async function removeMessage(channelId, messageId) {
  const key = deleteKey(channelId, messageId);
  clearTimeout(deleteTimers.get(key));
  deleteTimers.delete(key);
  pendingDeletes.delete(key);
  store.remove(key, store.deleteHash);

  try {
    const channel =
      client.channels.cache.get(channelId) ??
      (await client.channels.fetch(channelId).catch(() => null));
    if (!channel) return;

    // The message may be gone already: that is fine
    await channel.messages.delete(messageId).catch(() => {});
  } catch (e) {
    await reportError(`Deleting the bot message ${messageId}`, e);
  }
}

// Plans the deletion of a message the bot sent, and keeps that plan across a restart
function scheduleMessageDelete(channelId, messageId, delayMs, persist = true) {
  if (!channelId || !messageId) return;

  const key = deleteKey(channelId, messageId);
  const deleteAt = Date.now() + delayMs;
  pendingDeletes.set(key, deleteAt);
  if (persist) store.set(key, deleteAt, store.deleteHash);

  clearTimeout(deleteTimers.get(key));
  deleteTimers.set(
    key,
    setTimeout(() => removeMessage(channelId, messageId), Math.max(0, delayMs))
  );
}

function rescheduleDeletes() {
  for (const [key, deleteAt] of pendingDeletes) {
    const [channelId, messageId] = key.split(':');
    scheduleMessageDelete(channelId, messageId, deleteAt - Date.now(), false);
  }
  if (pendingDeletes.size) {
    console.log(`Re-scheduled ${pendingDeletes.size} message deletion(s).`);
  }
}

// Who added the role by hand? The audit log records it.
async function findRoleAdder(guild, userId) {
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 10 });
    const entry = logs.entries.find(
      (item) =>
        item.target?.id === userId &&
        Date.now() - item.createdTimestamp < 60 * 1000 &&
        item.changes?.some(
          (change) =>
            change.key === 'roles' && (change.new ?? []).some((role) => role.id === BYPASS_ROLE_ID)
        )
    );
    return entry?.executor ?? null;
  } catch (e) {
    // For example: the bot has no "View Audit Log" permission
    await reportError('Reading the audit log', e, 6 * 60 * 60 * 1000);
    return null;
  }
}

// The role was added in the Discord menu, not with /bypass or .bypass.
// The role is temporary in every case: the 24 hour expiry starts now and the
// member shows up in the bypass list.
async function adoptManualGrant(member) {
  const key = expiryKey(member.guild.id, member.id);
  if (expiries.has(key) || expectedAdds.has(key)) return;

  scheduleExpiry(member.guild.id, member.id, Date.now() + EXPIRY_MS);
  console.log(`Bypass role added by hand to ${member.user.tag}; it now expires too.`);

  const adder = await findRoleAdder(member.guild, member.id);
  if (!adder || adder.bot || adder.id === member.id) return;

  try {
    await adder.send({
      content:
        `ℹ️ You gave <@${member.id}> the Bypass-Role in **${member.guild.name}** without the command.\n\n` +
        'The role is temporary: it is removed after they post one invite, ' +
        'or after 24 hours if they do not.\n' +
        'It is on the list now (`/bypasslist`).'
    });
  } catch (e) {
    console.log('Could not tell the member who added the bypass role:', e.message);
  }
}

// A member who kept the role through a restart still gets the 24 hour expiry
async function adoptExistingHolders(guild) {
  let adopted = 0;

  for (const member of guild.members.cache.values()) {
    if (member.user.bot) continue;
    if (!member.roles.cache.has(BYPASS_ROLE_ID)) continue;

    const key = expiryKey(guild.id, member.id);
    if (expiries.has(key)) continue;

    scheduleExpiry(guild.id, member.id, Date.now() + EXPIRY_MS);
    adopted++;
  }

  if (adopted) {
    console.log(`Added ${adopted} existing bypass holder(s) in "${guild.name}" to the expiry list.`);
  }
}

// One definition used for the per-guild registration
function commandDefinitions() {
  const userOption = (description) => [
    { name: 'user', description, type: 6, required: true } // USER type
  ];

  return [
    {
      name: 'bypass',
      description: 'Give the Invite-bypass-Role to a user',
      options: userOption('The user who should get the Bypass-Role')
    },
    {
      name: 'unbypass',
      description: 'Remove the Bypass-Role from a user',
      options: userOption('The user who should lose the Bypass-Role')
    },
    {
      name: 'bypasslist',
      description: 'Show who holds the Bypass-Role and when it runs out'
    }
  ];
}

client.once('ready', async () => {
  lastReadyAt = Date.now();
  console.log(`Logged in as ${client.user.tag}!`);

  // Restore timers for users who got the role before the last restart,
  // and for the bot messages that are due to be deleted
  await loadExpiries();
  rescheduleAll();
  await loadPendingDeletes();
  rescheduleDeletes();

  // Members who got the role without the command still get the 24 hour expiry
  for (const guild of client.guilds.cache.values()) {
    try {
      await adoptExistingHolders(guild);
    } catch (e) {
      await reportError(`Adding existing bypass holders of "${guild.name}" to the list`, e);
    }
  }

  // Register the commands per server instead of globally:
  // they show up at once and the same list is used every time.
  try {
    await client.application.commands.set([]); // drop the old global copies
    for (const guild of client.guilds.cache.values()) {
      await guild.commands.set(commandDefinitions());
      console.log(`Slash commands registered in "${guild.name}".`);
    }
  } catch (e) {
    await reportError('Registering the slash commands', e);
  }

  // Warn in the console at startup if the setup is broken
  for (const guild of client.guilds.cache.values()) {
    if (!guild.roles.cache.get(MODERATOR_ROLE_ID)) {
      console.log(
        `[Setup problem in "${guild.name}"] No role with the Moderator ID ${MODERATOR_ROLE_ID}. ` +
        'Only members with Manage Roles can use the commands.'
      );
    }

    const result = await checkSetup(guild);
    if (!result.ok) {
      const reason = result.reason.replace(/\*\*/g, '');
      console.log(`[Setup problem in "${guild.name}"] ${reason}`);
      await reportError(`Setup problem in "${guild.name}"`, new Error(reason), 6 * 60 * 60 * 1000);
    } else {
      console.log(`[Setup OK in "${guild.name}"]`);
    }
  }
});

// A failure answer has two parts: the first sentence says THAT it did not work,
// the rest says WHY. Every failure text below is written in that shape.
function splitResult(text) {
  const i = text.indexOf('\n');
  if (i === -1) return { head: text.trim(), detail: '' };
  return { head: text.slice(0, i).trim(), detail: text.slice(i).trim() };
}

// Slash command failed: both parts stay private, only the executor sees them.
async function slashFailure(interaction, text) {
  const { head, detail } = splitResult(text);

  try {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: head, ephemeral: true });
    } else {
      await interaction.followUp({ content: head, ephemeral: true });
    }
    if (detail) await interaction.followUp({ content: detail, ephemeral: true });
  } catch (e) {
    await reportError('Sending a command answer to Discord', e);
  }
}

// Prefix command failed: Discord has no private replies outside slash commands,
// so both parts are public. First the sentence that it did not work, then the reason.
async function prefixFailure(message, text) {
  const { head, detail } = splitResult(text);

  await message.reply(head);
  if (detail) await message.reply(detail);
}

// Slash commands
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;
  if (!['bypass', 'unbypass', 'bypasslist'].includes(commandName)) return;

  if (!canUseBypass(interaction.member)) {
    return slashFailure(
      interaction,
      'You do not have permission to use this command! Only Admins and Moderators can use it. ❌'
    );
  }

  try {
    if (commandName === 'bypasslist') {
      // The list is information, not a success. It stays private.
      return interaction.reply({ content: listBypasses(interaction.guild), ephemeral: true });
    }

    const targetMember = interaction.options.getMember('user');

    if (!targetMember) {
      return slashFailure(interaction, 'That user is not a member of this server.');
    }

    const result =
      commandName === 'bypass'
        ? await grantBypass(interaction.guild, targetMember)
        : await revokeBypass(interaction.guild, targetMember);

    if (!result.ok) return slashFailure(interaction, result.text);

    // Success: public, then removed after 10 minutes
    const reply = await interaction.reply({ content: result.text, fetchReply: true });
    scheduleMessageDelete(reply?.channelId, reply?.id, SUCCESS_DELETE_MS);
  } catch (e) {
    await reportError(`/${commandName}`, e);
    await slashFailure(
      interaction,
      `⚠️ Discord rejected the role change.\n\n\`${e.message}\`${e.code ? ` (code ${e.code})` : ''}`
    );
  }
});

// .bypass @user / .unbypass @user / .bypasslist
async function handlePrefixCommand(message) {
  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || '').toLowerCase();

  if (!['bypass', 'unbypass', 'bypasslist'].includes(command)) return;

  if (!canUseBypass(message.member)) {
    return prefixFailure(
      message,
      'You do not have permission to use this command! Only Admins and Moderators can use it. ❌'
    );
  }

  try {
    if (command === 'bypasslist') {
      return message.reply(listBypasses(message.guild));
    }

    const raw = args[0];
    const id = raw && (raw.match(/^<@!?(\d+)>$/) || raw.match(/^(\d{15,25})$/));

    if (!id) {
      return prefixFailure(message, `Usage: \`${PREFIX}${command} @user\``);
    }

    const targetMember = await message.guild.members.fetch(id[1]).catch(() => null);

    if (!targetMember) {
      return prefixFailure(message, 'That user is not a member of this server.');
    }

    const result =
      command === 'bypass'
        ? await grantBypass(message.guild, targetMember)
        : await revokeBypass(message.guild, targetMember);

    if (!result.ok) return prefixFailure(message, result.text);

    // Success: public, then removed after 10 minutes
    const reply = await message.reply(result.text);
    scheduleMessageDelete(reply?.channelId, reply?.id, SUCCESS_DELETE_MS);
  } catch (e) {
    await reportError(`.${command}`, e);
    await prefixFailure(
      message,
      `⚠️ Discord rejected the role change.\n\n\`${e.message}\`${e.code ? ` (code ${e.code})` : ''}`
    );
  }
}

// Used for a new message and for an edited one: does this message contain an
// invite, and does its author still hold the role? Then the role goes away.
async function completeBypass(message) {
  if (!hasInvite(message.content)) return;

  // Two invites posted together must not send two thanks notices
  const key = expiryKey(message.guild.id, message.author.id);
  if (completing.has(key)) return;
  completing.add(key);

  try {
    const member =
      message.member ??
      (await message.guild.members.fetch(message.author.id).catch(() => null));
    if (!member) return;
    if (!member.roles.cache.has(BYPASS_ROLE_ID)) return;

    await member.roles.remove(BYPASS_ROLE_ID);
    cancelExpiry(message.guild.id, message.author.id);

    const notice = await message.channel.send(`Thanks <@${message.author.id}>, your Invite was posted. Your Bypass-Role was removed automatically.`);

    // Remove the confirmation after 3 minutes, also after a restart
    scheduleMessageDelete(notice?.channelId, notice?.id, NOTICE_DELETE_MS);
  } catch (e) {
    await reportError(`Removing the bypass role of ${message.author.id}`, e);
  } finally {
    completing.delete(key);
  }
}

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.guild || !message.member) return;

  if (message.content.startsWith(PREFIX)) {
    return handlePrefixCommand(message);
  }

  await completeBypass(message);
});

// An old message that is edited to add an invite counts as well
client.on('messageUpdate', async (_oldMessage, newMessage) => {
  try {
    // A message the bot did not see before is a "partial" object with no text
    const message = newMessage.partial
      ? await newMessage.fetch().catch(() => null)
      : newMessage;

    if (!message || !message.guild || !message.author) return;
    if (message.author.bot) return;

    await completeBypass(message);
  } catch (e) {
    await reportError('Checking an edited message', e);
  }
});

// The role was added in the Discord menu, not with a command
client.on('guildMemberUpdate', async (oldMember, newMember) => {
  try {
    const member = newMember.partial
      ? await newMember.fetch().catch(() => null)
      : newMember;

    if (!member || member.user.bot) return;
    if (!member.roles.cache.has(BYPASS_ROLE_ID)) return;
    if (oldMember?.roles?.cache?.has(BYPASS_ROLE_ID)) return;

    await adoptManualGrant(member);
  } catch (e) {
    await reportError('Checking a role change made by hand', e);
  }
});

// Anything the bot did not plan for still reaches the owner by DM
client.on('error', (error) => reportError('Discord client error', error));
process.on('unhandledRejection', (reason) => reportError('Unhandled promise rejection', reason));
process.on('uncaughtException', (error) => reportError('Uncaught exception', error));

// Health page for UptimeRobot and for a quick look in the browser
function healthInfo() {
  const ready = client.isReady();
  if (ready) lastReadyAt = Date.now();

  const since = lastReadyAt === null ? STARTED_AT : lastReadyAt;
  const withinGrace = Date.now() - since <= HEALTH_GRACE_MS;

  return {
    ok: ready,
    healthy: ready || withinGrace,
    user: client.user ? client.user.tag : null,
    uptimeSeconds: Math.round(process.uptime()),
    guilds: client.guilds.cache.size,
    pendingExpiries: expiries.size,
    expiryStore: store.enabled() ? 'upstash' : 'memory-only (not durable)'
  };
}

const app = express();

// "/" always answers 200: UptimeRobot uses it to see that the process is alive
app.get('/', (req, res) => res.json(healthInfo()));

// "/health" answers 503 once Discord is not logged in and the grace time is over,
// so the monitor can alert on a broken login but not on a short reconnect
app.get('/health', (req, res) => {
  const info = healthInfo();
  res.status(info.healthy ? 200 : 503).json(info);
});
app.listen(process.env.PORT || 3000, () => console.log('Webserver is running'));

client.login(process.env.TOKEN);
