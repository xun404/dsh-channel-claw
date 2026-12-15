# Weixin channel

Adds the Weixin platform to the IM connector of DeepSeek Harness. Bots are created at run time on the **Bots** page:
scan a QR code with Weixin to sign a bot in, or enter an existing bot id and token. Each bot runs its own long-poll
connection and answers through an agent session (preset, model and working directory are chosen on the Bots page).

## Use it

1. Open **Bots** in the sidebar and choose **Add bot**.
2. Pick **Weixin**, name the bot and choose the agent that answers.
3. Scan the QR code with Weixin and confirm on the phone.
4. Send the bot a message in Weixin. The agent answers by calling `im_reply` / `im_send` / `im_send_file`.

## Behaviour and limits

- One long-poll connection per bot; the token is stored in the profile's credential store and never shown in the
  browser.
- Inbound text, pictures, files, voice and video are stored with the chat history; pictures and files can be read by
  the agent with `im_read_image` / `im_read_file`.
- Answers are sent as plain text plus one message per media item. Weixin does not support editing a sent message, so an
  answer arrives as a finished message rather than a live stream.
- The bot's session is a normal Harness session: `/stop`, `/new`, `/clear`, `/status` and `/help` work in the chat.
- When Weixin reports the bot token expired, the bot stops and **Check setup** asks for a new sign-in (**Replace
  secret** or a new bot).
