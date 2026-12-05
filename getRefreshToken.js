require("dotenv").config();
const readline = require("readline");
const { google } = require("googleapis");

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI || "http://localhost",
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent",
  scope: ["https://www.googleapis.com/auth/gmail.readonly"],
});

console.log("\n=== NEXA Mail Otp Bot - Google OAuth Setup ===\n");
console.log("নিচের লিংকটি ব্রাউজারে ওপেন করে আপনার Gmail দিয়ে Allow করুন:\n");
console.log(authUrl, "\n");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

rl.question(
  'ব্রাউজারে রিডাইরেক্ট হওয়ার পর URL থেকে "code=" এর পরের অংশটি পেস্ট করুন: ',
  async (input) => {
    try {
      let code = input.trim();
      const codeMatch = code.match(/[?&]code=([^&]+)/);
      if (codeMatch && codeMatch[1]) {
        code = codeMatch[1];
      }
      code = decodeURIComponent(code);

      const { tokens } = await oauth2Client.getToken(code);
      console.log(
        "\n✅ সফল হয়েছে! নিচের Refresh Tokenটি .env ফাইলের GOOGLE_REFRESH_TOKEN-এ বসান:\n",
      );
      console.log(
        tokens.refresh_token ||
          "(নতুন refresh_token আসেনি, Google Account permissions থেকে অ্যাপ রিমুভ করে আবার চেষ্টা করুন)",
      );
      console.log("\n");
    } catch (err) {
      console.error("❌ Token আনতে সমস্যা হয়েছে:", err.message);
    } finally {
      rl.close();
    }
  },
);
