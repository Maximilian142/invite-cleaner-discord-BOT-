const { Client, GatewayIntentBits } = require('discord.js');
const express = require('express');

const app = express();
app.get('/', (req, res) => res.send('Bot is running!'));
app.listen(3000, () => console.log('Webserver is running'));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent
  ]
});

const BYPASS_ROLE_ID = 1575638761294004276;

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
  } catch (e) {
    console.log('Error while registering:', e);
  }
});

// When someone uses /bypass
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'bypass') return;

  // ONLY ADMINS + MODS
  const isAdmin = interaction.member.permissions.has('Administrator');
  const isMod = interaction.member.permissions.has('ManageRoles');

  if (!isAdmin && !isMod) {
    return interaction.reply({ content: 'You do not have permission to use this command! Only Admins and Moderators can use it. ❌', ephemeral: true });
  }

  try {
    const targetMember = interaction.options.getMember('user');

    if (!targetMember) {
      return interaction.reply({ content: 'User not found!', ephemeral: true });
    }

    // Does the user already have the role?
    if (targetMember.roles.cache.has(BYPASS_ROLE_ID)) {
      return interaction.reply({ content: `<@${targetMember.id}> already has the Bypass-Role! ✅`, ephemeral: true });
    }

    await targetMember.roles.add(BYPASS_ROLE_ID);
    await interaction.reply({ content: `<@${targetMember.id}> has been given the Bypass-Role! ✅ They can now post invites again.`, ephemeral: true });
  } catch (e) {
    console.log(e);
    await interaction.reply({ content: 'Error: My Bot-Role must be higher than the Bypass-Role! Check Server Settings > Roles.', ephemeral: true });
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;

  const hasRole = message.member.roles.cache.has(BYPASS_ROLE_ID);
  const hasInvite = message.content.includes('discord.gg/') || 
                    message.content.includes('discord.com/invite/');

  if (hasRole && hasInvite) {
    try {
      await message.member.roles.remove(BYPASS_ROLE_ID);
      await message.channel.send(`Thanks <@${message.author.id}>, your Invite was posted. Your Bypass-Role was removed automatically.`);
    } catch (e) {
      console.log('Error: Bot-Role is not higher than the Invite-Bypass Role!');
    }
  }
});

client.login(process.env.TOKEN);
