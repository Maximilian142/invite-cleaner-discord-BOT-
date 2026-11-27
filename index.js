const { Client, GatewayIntentBits, PermissionFlagsBits } = require('discord.js');
const express = require('express');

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

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}!`);

  // Register Slash-Command
  try {
    await client.application.commands.create({
      name: 'bypass',
      description: 'Give the Bypass-Role to a user',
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

  // ONLY ADMINS + MODS
  const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.Administrator);
  const isMod = interaction.member.permissions.has(PermissionFlagsBits.ManageRoles);

  if (!isAdmin && !isMod) {
    return interaction.reply({ content: 'You do not have permission to use this command! Only Admins and Moderators can use it. ❌', ephemeral: true });
  }

  try {
    const targetMember = interaction.options.getMember('user');

    if (!targetMember) {
      return interaction.reply({ content: 'That user is not a member of this server.', ephemeral: true });
    }

    // Does the user already have the role?
    if (targetMember.roles.cache.has(BYPASS_ROLE_ID)) {
      return interaction.reply({ content: `<@${targetMember.id}> already has the Bypass-Role! ✅`, ephemeral: true });
    }

    const setup = await checkSetup(interaction.guild);
    if (!setup.ok) {
      return interaction.reply({ content: `⚠️ I can't hand out the role.\n\n${setup.reason}`, ephemeral: true });
    }

    const targetCheck = await checkTarget(setup.botMember, targetMember);
    if (!targetCheck.ok) {
      return interaction.reply({ content: `⚠️ I can't give <@${targetMember.id}> the role.\n\n${targetCheck.reason}`, ephemeral: true });
    }

    await targetMember.roles.add(setup.bypassRole);
    await interaction.reply({ content: `<@${targetMember.id}> has been given the Bypass-Role! ✅ They can now post invites once.`, ephemeral: true });
  } catch (e) {
    console.log('Error while adding role:', e);
    await interaction.reply({
      content: `⚠️ Discord rejected the role change.\n\n\`${e.message}\`${e.code ? ` (code ${e.code})` : ''}`,
      ephemeral: true
    });
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.guild || !message.member) return;

  const hasRole = message.member.roles.cache.has(BYPASS_ROLE_ID);
  const hasInvite = message.content.includes('discord.gg/') ||
                    message.content.includes('discord.com/invite/');

  if (hasRole && hasInvite) {
    try {
      await message.member.roles.remove(BYPASS_ROLE_ID);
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
