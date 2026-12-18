---
title: "I let Claude Code test my Android app by itself: install, tap and screenshot"
description: "How I give Claude Code, Cursor or Codex its own Android phone in the cloud, so it installs my APK, taps through the app and sends me screenshots. MCP support is coming soon."
tags: [ai-agents, claude-code, android, mcp]
canonical: TODO (the URL where you publish this first)
---

# I let Claude Code test my Android app by itself: install, tap and screenshot

Coding agents are good at writing Android code, but they couldn't see the app run. I still had to build it, open the emulator, tap through every screen and paste screenshots back into the chat.

Now the agent does that part itself, because it has its own Android phone in the cloud. In my runs, Claude Code starts the phone, installs the app and tests the login in about 3 minutes.

## What the agent does

1. Starts an Android 16 emulator in my own GitHub Codespace.
2. Waits for Android to be ready.
3. Builds my app and installs the APK.
4. Reads the screen as a list of buttons and labels, then taps and types.
5. Takes a screenshot of anything that's wrong and sends it to me.
6. Records an MP4 with a caption for each step, which I can put in the pull request.
7. Stops the phone so it stops using hours.

The only thing I do is approve the GitHub sign-in the first time.

## Setup

Open [emuly.xyz](https://emuly.xyz) and click **Copy prompt**. Paste it into Claude Code, Cursor, Codex or Gemini CLI, and sign in to GitHub when the agent asks.

The agent then installs a small skill that explains how to use the Emuly API and CLI from the shell it already has. There's no config file to edit.

## An example prompt

> Build the debug APK, install it on an Emuly phone, sign up with a test email, and check that the home screen shows the user's name. Send me a screenshot of each step and stop the phone when you're done.

## What happens under the hood

The agent just makes HTTP calls. You can make the same calls yourself with `curl`:

```sh
base=https://emuly.xyz
auth="Authorization: Bearer $EMULY_KEY"

# Create a phone that stops after 30 idle minutes
curl -X POST "$base/v1/phones" -H "$auth" \
  -H "Content-Type: application/json" -d '{"idle_timeout_min":30}'

# Wait until Android is ready
curl "$base/v1/phones/$id?wait_for=ready&timeout_s=60" -H "$auth"

# Read the screen: each element with its text and where to tap
curl "$base/v1/phones/$id/ui" -H "$auth"

# Save a screenshot
curl "$base/v1/phones/$id/screenshot" -H "$auth" -o screen.png

# Stop the phone
curl -X POST "$base/v1/phones/$id/stop" -H "$auth"
```

`GET /v1` lists every route, and the OpenAPI file is at `/v1/openapi.json`.

## MCP is coming soon

An Emuly MCP server is coming soon. Until then, you can already use MCP with an Emuly phone.

Most Android MCP servers, like [mobile-mcp](https://github.com/mobile-next/mobile-mcp), talk to the device through adb. So if you connect your local `adb` to the Emuly phone, the MCP server treats it like a local emulator:

```sh
# Forward the phone's adb port to your computer. Keep this terminal open.
gh codespace ports forward 15555:5555 -c <codespace-name>

# In a second terminal
adb connect localhost:15555
adb devices   # the MCP server can now see this phone
```

Your computer doesn't need an Android system image, VT-x or much RAM, because the phone runs in the codespace.

For now, though, the skill is the easier option. It also keeps the agent's context small: the agent only sees the skill's name and a one-line description until it actually needs a phone.

## Cost

The phone runs in your own GitHub Codespace. GitHub Free gives about 30 hours of a 4-core codespace a month, and Pro gives about 45. When the hours run out, GitHub stops the codespace and you aren't billed. You don't need a card.

## Limits

It's Android only. It's an emulator, not a real phone, so check on a real device before a release. A new phone takes about 2 minutes to start.

Emuly is open source (MIT): [emuly.xyz](https://emuly.xyz). What would you want your agent to test? Let me know in the comments.
