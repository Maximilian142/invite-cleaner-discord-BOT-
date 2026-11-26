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

const BYPASS_ROLE_ID = @&1575638761294004276;

client.once('ready', () => {
  console.log(`Eingeloggt als ${client.user.tag}!`);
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
      await message.channel.send(`Thanks <@${message.author.id}>, your Invite was posted. Your Bypass-Role was removed automaticaly.`);
    } catch (e) {
      console.log('Error: Bot-Role is not higher than the Invite-Bypass Role!');
    }
  }
});

client.login(process.env.TOKEN);
