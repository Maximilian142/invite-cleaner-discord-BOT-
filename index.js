const { Client, GatewayIntentBits, PermissionFlagsBits } = require('discord.js');
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.get('/', (req, res) => res.send('Bot is running!'));
app.listen(process.env.PORT || 3000, () => console.log('Webserver is running'));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent
  ]
});

const BYPASS_ROLE_ID = '1575638761294004276';

// Message commands work with this prefix as well as the /slash command
const PREFIX = '.';

// How long a user may keep the bypass role without posting an invite
const EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// Pending expiries: "guildId:userId" -> timestamp when the role is taken away.
// Saved to disk so the timer survives a restart/redeploy on Render.
const EXPIRY_FILE = path.join(__dirname, 'bypass-expiry.json');
const expiries = new Map();
const timers = new Map();

const expiryKey = (guildId, userId) => `${guildId}:${userId}`;

function saveExpiries() {
  try {
    fs.writeFileSync(EXPIRY_FILE, JSON.stringify(Object.fromEntries(expiries), null, 2));
  } catch (e) {
    console.log('Could not save bypass expiries:', e.message);
  }
}

function loadExpiries() {
  try {
    const raw = JSON.parse(fs.readFileSync(EXPIRY_FILE, 'utf8'));
    for (const [key, expiresAt] of Object.entries(raw)) {
      if (typeof expiresAt === 'number') expiries.set(key, expiresAt);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.log('Could not load bypass expiries:', e.message);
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

// ONLY ADMINS + MODS may hand out the role
function canUseBypass(member) {
  return (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageRoles)
  );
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

  await targetMember.roles.add(setup.bypassRole);
  scheduleExpiry(guild.id, targetMember.id, Date.now() + EXPIRY_MS);

  return {
    ok: true,
    text: `<@${targetMember.id}> has been given the Bypass-Role! ✅ They can now post invites once. The role is removed automatically after 24 hours if they don't.`
  };
}

// Takes the role away when the time is up (or as soon as the bot comes back after a restart)
async function removeExpiredRole(guildId, userId) {
  const key = expiryKey(guildId, userId);
  clearTimeout(timers.get(key));
  timers.delete(key);
  expiries.delete(key);
  saveExpiries();

  try {
    const guild =
      client.guilds.cache.get(guildId) ??
      (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return;

    const member =
      guild.members.cache.get(userId) ??
      (await guild.members.fetch(userId).catch(() => null));
    if (!member) return;

    if (!member.roles.cache.has(BYPASS_ROLE_ID)) return;

    await member.roles.remove(BYPASS_ROLE_ID);
    console.log(`Bypass role expired for ${member.user.tag} in "${guild.name}".`);
  } catch (e) {
    console.log('Error while removing expired bypass role:', e);
  }
}

function scheduleExpiry(guildId, userId, expiresAt) {
  const key = expiryKey(guildId, userId);
  expiries.set(key, expiresAt);
  saveExpiries();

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
  saveExpiries();
}

function rescheduleAll() {
  for (const [key, expiresAt] of expiries) {
    const [guildId, userId] = key.split(':');
    scheduleExpiry(guildId, userId, expiresAt);
  }
  if (expiries.size) {
    console.log(`Re-scheduled ${expiries.size} pending bypass expiry(ies).`);
  }
}

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}!`);

  // Restore timers for users who got the role before the last restart
  loadExpiries();
  rescheduleAll();

  // Register Slash-Command
  try {
    await client.application.commands.create({
      name: 'bypass',
      description: 'Give the Inivte-bypass-Role to a user',
      options: [
        {
          name: 'user',
          description: 'The user who should get the Bypass-Role',
          type: 6, // USER type
          required: true
        }
      ]
    });
    console.log('Slash-Command /bypass registered!');

    // Warn in the console at startup if the setup is broken
    for (const guild of client.guilds.cache.values()) {
      const result = await checkSetup(guild);
      if (!result.ok) {
        console.log(`[Setup problem in "${guild.name}"] ${result.reason.replace(/\*\*/g, '')}`);
      } else {
        console.log(`[Setup OK in "${guild.name}"]`);
      }
    }
  } catch (e) {
    console.log('Error while registering:', e);
  }
});

// When someone uses /bypass
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'bypass') return;

  if (!canUseBypass(interaction.member)) {
    return interaction.reply({ content: 'You do not have permission to use this command! Only Admins and Moderators can use it. ❌', ephemeral: true });
  }

  try {
    const targetMember = interaction.options.getMember('user');

    if (!targetMember) {
      return interaction.reply({ content: 'That user is not a member of this server.', ephemeral: true });
    }

    const result = await grantBypass(interaction.guild, targetMember);
    await interaction.reply({ content: result.text, ephemeral: true });
  } catch (e) {
    console.log('Error while adding role:', e);
    await interaction.reply({
      content: `⚠️ Discord rejected the role change.\n\n\`${e.message}\`${e.code ? ` (code ${e.code})` : ''}`,
      ephemeral: true
    });
  }
});

// .bypass @user / .bypass <user id>
async function handlePrefixCommand(message) {
  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || '').toLowerCase();

  if (command !== 'bypass') return;

  if (!canUseBypass(message.member)) {
    return message.reply('You do not have permission to use this command! Only Admins and Moderators can use it. ❌');
  }

  const raw = args[0];
  const id = raw && (raw.match(/^<@!?(\d+)>$/) || raw.match(/^(\d{15,25})$/));

  if (!id) {
    return message.reply(`Usage: \`${PREFIX}bypass @user\``);
  }

  try {
    const targetMember = await message.guild.members.fetch(id[1]).catch(() => null);

    if (!targetMember) {
      return message.reply('That user is not a member of this server.');
    }

    const result = await grantBypass(message.guild, targetMember);
    await message.reply(result.text);
  } catch (e) {
    console.log('Error while adding role:', e);
    await message.reply(`⚠️ Discord rejected the role change.\n\n\`${e.message}\`${e.code ? ` (code ${e.code})` : ''}`);
  }
}

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.guild || !message.member) return;

  if (message.content.startsWith(PREFIX)) {
    return handlePrefixCommand(message);
  }

  const hasRole = message.member.roles.cache.has(BYPASS_ROLE_ID);
  const hasInvite = message.content.includes('discord.gg/') ||
                    message.content.includes('discord.com/invite/');

  if (hasRole && hasInvite) {
    try {
      await message.member.roles.remove(BYPASS_ROLE_ID);
      cancelExpiry(message.guild.id, message.author.id);

      const notice = await message.channel.send(`Thanks <@${message.author.id}>, your Invite was posted. Your Bypass-Role was removed automatically.`);

      // Remove the confirmation after 3 minutes
      setTimeout(() => {
        notice.delete().catch(() => {});
      }, 3 * 60 * 1000);
    } catch (e) {
      console.log('Error while removing bypass role:', e);
    }
  }
});

client.login(process.env.TOKEN);
