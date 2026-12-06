function sendDeveloperInfo(chatId) {
  const devText =
    `⚡✨ <b>ARCHITECT &amp; DEVELOPER SHOWCASE</b> ✨⚡\n` +
    `🟣 <i>${escapeHtml(botName)} · Official Creator Card</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<code>╔═══════════════════════════════╗</code>\n` +
    `<code>║  🧑‍💻 JONY ISLAM               ║</code>\n` +
    `<code>║  🚀 LEAD CREATOR · TEAM NEXA  ║</code>\n` +
    `<code>╚═══════════════════════════════╝</code>\n\n` +
    `🔵 <b>Builder Identity</b>\n` +
    `  ├ 🪪 <b>Name:</b> <b>Jony Islam</b>\n` +
    `  ├ 🏢 <b>Studio:</b> <b>Team Nexa</b> <i>(Creative &amp; Tech)</i>\n` +
    `  └ ⚙️ <b>Craft:</b> <i>Automation · Bots · Web Systems</i>\n\n` +
    `🟢 <b>Official Connect Channels</b>\n` +
    `  ├ 🔵 <b>Facebook:</b> <a href="https://www.facebook.com/jonycmt">facebook.com/jonycmt</a>\n` +
    `  ├ 🩵 <b>Telegram:</b> <a href="https://t.me/team_passivpay_nexa">@team_passivpay_nexa</a>\n` +
    `  └ 🟢 <b>WhatsApp:</b> <code>admin_jony_nexa</code>\n\n` +
    `🟠 <b>Support &amp; Custom Builds</b>\n` +
    `  └ 💡 <i>বট কাস্টমাইজেশন, অটোমেশন বা প্রজেক্ট সাপোর্টের জন্য সরাসরি যোগাযোগ করুন।</i>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🟡 <i>Built with precision by <b>Jony Islam</b></i>`;

  return bot.sendMessage(chatId, devText, {
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}
