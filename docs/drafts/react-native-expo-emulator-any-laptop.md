---
title: "Test React Native and Expo apps on a real Android emulator from any laptop"
description: "Run your React Native or Expo app on an Android 16 emulator in your own GitHub Codespace, with Metro hot reload, from a laptop that can't run Android Studio."
tags: [react-native, expo, android, github]
canonical: TODO (the URL where you publish this first)
---

# Test React Native and Expo apps on a real Android emulator from any laptop

My laptop can't run Android Studio and the emulator at the same time. Metro, the IDE and the emulator all want the same RAM, and everything slows down. So I moved the emulator to a GitHub Codespace. Hot reload still works from my laptop, the same as with a phone on a cable.

This works on a 4 or 8 GB laptop, a Chromebook, or a work laptop where you can't turn on VT-x.

## How it works

The Android emulator runs in a codespace in your own GitHub account. That's a 4-core machine with 16 GB of RAM and KVM, so the emulator is fast. The phone's screen streams to your browser.

Then `emuly dev` connects your local `adb` to that phone. React Native sees it like any other device. Metro keeps running on your laptop on port 8081, and the app on the phone reaches it through `adb reverse`.

GitHub Free gives you about 30 hours of a 4-core codespace a month, or about 45 on Pro. When the hours run out, the codespace stops and you aren't billed.

## 1. Start a phone

Open [emuly.xyz](https://emuly.xyz), sign in with GitHub and create a phone. The first start takes about 2 minutes, then the phone opens in your browser.

## 2. Connect adb

You'll need Node 22 or newer, `adb` and the GitHub CLI (`gh`). Get the Emuly CLI, sign in, and connect:

```sh
curl -fsSL https://emuly.xyz/v1/cli --create-dirs -o ~/.config/emuly/emuly.mjs
node ~/.config/emuly/emuly.mjs login
node ~/.config/emuly/emuly.mjs dev <phone>
# {"ok":true,"serial":"127.0.0.1:15555", ...}
adb devices   # the phone shows up here
```

Leave `emuly dev` running in its own terminal. You don't need to forward Metro's port, because React Native and Expo run `adb reverse tcp:8081` for you. Below, `emuly` is short for `node ~/.config/emuly/emuly.mjs`.

## 3a. React Native CLI

```sh
npx react-native run-android --deviceId 127.0.0.1:15555
```

Save a file and the app reloads on the phone in your browser.

## 3b. Expo

For a development build:

```sh
npx expo run:android --device 127.0.0.1:15555
```

For Expo Go, run `npx expo start` and press `a`.

Expo Go only runs JavaScript plus the modules it ships with. If your app has its own native code, use a development build or an APK.

## 3c. Or just install an APK

If you only want to try a build, you don't need Metro at all. Build an APK:

```sh
# React Native
cd android && ./gradlew assembleRelease

# Expo (set "buildType": "apk" in the preview profile of eas.json)
eas build -p android --profile preview
```

Then drag the APK onto the phone page, or run:

```sh
emuly install <phone> app-release.apk
```

## Common problems

| Problem | Why | Fix |
|---|---|---|
| `INSTALL_FAILED_NO_MATCHING_ABIS` | The APK only has ARM native code, and the emulator is x86_64. | Don't limit `reactNativeArchitectures` to `arm64-v8a` in builds you test. Include `x86_64`. |
| Red screen: "Unable to load script" | The app can't reach Metro. | Check that `emuly dev` is still running, then reload. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | An app with the same package name but a different signing key is already on the phone. | Uninstall the old app and install again. |
| `INSTALL_FAILED_TEST_ONLY` | Android Studio marks Run builds as test-only. | Install with `-t`. |

## Let your AI agent do it

If you use Claude Code, Cursor or Codex, the agent can do all of the above. On the phone page, click **Test my app** and paste the prompt into your agent. It builds the app, installs it, taps through the main screens and sends you screenshots of anything that looks wrong.

## Limits

It's Android only, so no iOS. It's an emulator, so check on a real phone before you release. And every tap goes over the network, so there's a little lag.

Emuly is open source (MIT): [emuly.xyz](https://emuly.xyz). If you get stuck, ask in the comments.
