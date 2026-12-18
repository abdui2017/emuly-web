# Handoff: make iOS phones fast in a GitHub Codespace (x86, no GPU)

Written 14 Dec 2026 for the next agent. Read this first, then
[ios-evidence/x86-ios26-native/README.md](ios-evidence/x86-ios26-native/README.md) (fixes, logs, scripts) and
[ios-x86-speed-plan.md](ios-x86-speed-plan.md) (the 6-step plan with estimates).

## Goal

Emuly runs Android phones in each user's GitHub Codespace. We want iOS phones the same way, and the interaction
(touch to screen change, app open, scroll) must feel as close to native as possible. iOS 26 or 27 does not
matter: pick whichever is faster. Constraints:

- Codespace only: x86_64, 4 cores (8 or 16 possible on bigger machines), 16 GB RAM, **no GPU**, no KVM-based macOS.
  ARM machines are not available.
- No Apple ID. The user has none. Never ask for one or enter one.
- Emuly product rules (AGENTS.md): security first, minimal user effort, then speed. Measure before and after.
- Licences: x86sim is GPL-3.0 (a fork stays open source). simbox (anshpay/simbox) is non-commercial: do not use its
  code. Apple's simulator runtime may go in the shared prebuild (user decision, 24 Nov 2026).

## The stack

- **x86sim** (github.com/x86sim/x86sim, formerly x86code / designgears): Darling (macOS syscall layer on Linux) +
  launchd_sim + Apple's iOS simulator runtime + its own host helpers (simhost, SimFramebuffer "simfb",
  SimulatorHID, iosurfaced, metalhostd/mtlvk for Metal on Vulkan).
- Current x86sim (0.12.x) runs only **iOS 27 arm64** runtimes, translated with libarm64jit (dynarmic, AOT cache).
- Release **v0.1.0-pre2** (tag bd478994, 9 Nov 2026) still had the **native x86_64 path for iOS 26.5**. Commit
  32c0e84 removed it. AppImage:
  https://github.com/x86sim/x86sim/releases/download/v0.1.0-pre2/x86code-0.1.0-pre2-x86_64.AppImage
  Its payload has every x86_64 helper, Darling (expects `/opt/x86code/darling`), `ipsw`, `7z`, and the CLI
  (`cli/x86sim`, `cli/libexec/*.sh|py`).
- The pre2 README measured on a machine **with a GPU**: boot to home 27 s, app open 0.4–0.9 s, 60 fps scroll,
  touch-to-frame p50 about 24 ms. Touch uses its own SimulatorHID: no Apple ID, no Xcode.
- Runtimes: Apple's catalogue (`index2.dvtdownloadableindex`, gdmf.apple.com) serves iOS 26.x **universal**
  runtimes (x86_64 + arm64), for example 26.5 23F77 and RC 23F73, 10.6 GB each, no login. In the gdmf answer pick
  the asset whose `Architectures` holds `x86_64`. Every iOS 27 runtime is arm64 only.

## Attempt 1: iOS 27.2 arm64 on x86sim 0.12.8 (translated) — failed

- Codespace 4 cores / 16 GB. Install 21 s. Runtime download + AOT build about 22 min.
- About 60 iOS processes start. **The home screen never showed.** CI "prepare" failed: no home screen in 900 s.
- SpringBoard restarted about every 20 s (47 times in 30 min), with no crash report and no abort.
- **The launchd log stopped writing early.** One `darlingserver -111` error.
- Each process loads a 2.4 GB translated-code cache (about 7.6 s). RAM peak 14.4 GB of 16 GB.
- Ruled out: OOM (oom_kill 0), code cache size (257 MB free).
- Host fixes it needed: move the fake `/usr/local/bin/systemctl` away; remove the default ACL on `/tmp`
  (`setfacl -R -b -k`) and `chmod go-w`, or LaunchDaemons become world-writable and launchd refuses them.
- `x86sim start --wait` returns at once; use `x86sim --phone NAME wait home S`.
- **Likely real cause (found later, see attempt 2 fix 5): the syslog socket deadlock.** The log stopping early is the
  same sign. Retest iOS 27 with the sysctl fix before you write it off.

## Attempt 2: iOS 26.5 x86_64 native with the pre2 release — boots, screen almost frozen

Codespace `expert-guacamole-5g79vw69vjxwhpv4x` on account **asmitapramanick**, repo `asmitapramanick/iossim-test`,
devcontainer `"privileged": true` (Darling needs CAP_SYS_ADMIN; without it root CapEff is a88425fb). Now
**stopped**; `/tmp` survives a stop but not a rebuild. Switch gh back to `codewarnab` after you use that account.

Setup: `x86setup.sh` (AppImage extract, patch `runtime-fetch.py` for 26.x + x86_64 asset, install Darling to
`/opt/x86code/darling`, fetch 23F73). Fetch 70 s at about 148 MB/s; unpack about 9.5 min; 24 GB unpacked.

Fixes, in order (details and logs in the evidence README):

1. Darling permissions: `/opt/x86code` 755, tree owned by the user, `bin/darling` root 4755.
2. `apt install python3-dnspython` (mdnsresponder).
3. Darling prefix on ext4: `DPREFIX=X86SIM_DPREFIX=/tmp/dprefix` (`~` is overlayfs; overlay-on-overlay fails:
   "Cannot mount overlay: Invalid argument").
4. dyld shared cache: `X86SIM_SCRATCH=/tmp/scratch X86SIM_CACHE_PREFIX=/tmp/cache-prefix x86sim cache build`
   (108 s, 4.4 GB). Without it every process loads each framework one by one.
5. **Deadlock (the big one).** launchd_sim writes logs to the simulator syslog socket (unix dgram,
   `.../SimDevice.<udid>/syslogsock`) before syslogd has checked in. Send-Q fills at 213504 bytes (Linux default
   wmem), launchd_sim blocks in `sendto` (`sock_alloc_send_pskb`), syslogd waits for launchd to hand it the socket,
   and every process waits on launchd. Found with `gdb -p` + `/proc/<pid>/task/*/syscall` + `ss -xp`.
   Fix: `sysctl -w net.core.wmem_default=33554432 net.core.wmem_max=33554432 net.core.rmem_default=33554432
   net.core.rmem_max=33554432 net.unix.max_dgram_qlen=100000`. Better long-term fix: start syslogd first, or make
   launchd's log writes non-blocking.
6. Frame ring: simfb's default `/Volumes/SystemRoot/dev/shm/...` does not reach the host. Patch `mksimdevice.py`
   to pass `SIMFB_RING` for x86_64 (`ringpatch.py`); `SIMFB_RING=/Volumes/SystemRoot/tmp/x86code-simfb.ring`,
   `SIMFB_RING_LINUX=/tmp/x86code-simfb.ring`.
7. `X86SIM_IO_MAX=0`: installing ffmpeg pulled in `systemd-run`, and `limited.sh` then fails
   ("Failed to connect to bus").

Also install `python3-numpy python3-pil ffmpeg gdb` (simrecord, screenshots, debugging).

### Measurements (4 cores, CPU rendering)

| Measure | Value |
|---|---|
| Boot to home screen, first good boot (cold cache) | 3 min 15 s |
| Boot to home screen, warm (boot 10) | **66 s** |
| RAM used after boot | about 3.8 GB (attempt 1: 14.4 GB peak) |
| Settings open (`x86sim app com.apple.Preferences`) | opens; first content seen after about 10 s |
| Frame rate | **about 1 frame every 25 s** (49 frames in about 4 min) |
| Touch | reaches SimulatorHID (`simhid: touch down/up` in backboardd log); no visible effect |
| Video | `demo.mp4`: 45 s, 6 frames, looks frozen |

A "Allow widgets from Maps to use your location?" alert sits on top. The software renderer draws it with no glass
background (screen looks dimmed). `seedperms` did not pre-answer it; seed that permission or dismiss it.

## The open problem: the screen redraws only every ~25 s

- No full socket, no busy process (backboardd about 12% CPU), no crash, no darlingserver error.
- simfb pacing is not the limit (`SIMFB_HZ`, default 60).
- Guess: in the software-render path, CoreAnimation's render server gets no regular vsync / display-link tick, so
  it commits only on rare timers. Check:
  1. gdb backboardd's threads, map addresses to symbols with the dyld cache (`ipsw dyld a2s` on
     `dyld_sim_shared_cache_x86_64`), find what the render thread waits on.
  2. simfb.c: the vsync / `SFBSwapchain` present path and how backboardd learns refresh timing.
  3. pre2 `docs/METAL.md` and `docs/notebook/FINDINGS.md` (software renderer notes).
  4. Metal on lavapipe (`mesa-vulkan-drivers` installed): leave `X86CODE_METAL` unset so rundev starts mtlvk on a
     CPU Vulkan device. Compare frame rate with the software renderer.

## After the screen works: the speed plan

From ios-x86-speed-plan.md, biggest gain first. Targets are estimates for 4 cores, no GPU:

1. Native x86_64 runtime (done: iOS 26.5; or iOS 27 if the deadlock fix makes translation usable).
2. Touch straight into backboardd (x86sim's SimulatorHID already does this); target under 5 ms host to iOS.
3. Snapshot a booted phone (CRIU) in the prebuild: start in 5–15 s, not 66 s.
4. Render at 2x (804x1748), not 3x: about 2.25 times fewer pixels, 2–3 times faster frames.
5. Start only needed daemons (drop Siri, Health, Maps, sharing): 30–50% less idle RAM and CPU.
6. Reuse Emuly's streaming path (WebSocket touch, H.264 ultrafast/zerolatency): 20–40 ms network + encode.

Expected end state: start 5–15 s, touch-to-frame 80–150 ms, 20–40 fps, 6–9 GB RAM. 16 ms native feel is not
possible on 4 CPU cores with no GPU.

Measure each step with `x86sim fps`, `simrecord.py capture/render/open` (it draws touches and gives open latency
from a tap time), and `framecheck.py`. Record a before/after video for each change.

## Useful commands (in the codespace)

```sh
cd /tmp/old/rt
export X86SIM_ROOT=/tmp/old/rt X86SIM_PREFIX=/opt/x86code/darling DPREFIX=/tmp/dprefix X86SIM_DPREFIX=/tmp/dprefix \
  X86SIM_SCRATCH=/tmp/scratch X86SIM_IO_MAX=0 X86CODE_METAL=0 \
  SIMFB_RING=/Volumes/SystemRoot/tmp/x86code-simfb.ring SIMFB_RING_LINUX=/tmp/x86code-simfb.ring
cli/x86sim boot                      # waits up to 300 s for the home screen; failed boots keep logs in $X86SIM_SCRATCH
cli/x86sim screenshot out.png 3      # 3 = scale divisor
cli/x86sim tap X Y                   # device pixels (1179x2556)
cli/x86sim app com.apple.Preferences
python3 cli/libexec/fbring.py        # ring status: frame number and age
python3 cli/libexec/simrecord.py capture f.frames 30 2; python3 cli/libexec/simrecord.py render f.frames out.mp4
```

Gotchas: `pkill -f <pattern>` over `gh codespace ssh` can kill the ssh shell itself (its own command line matches);
run such steps from a script with `setsid nohup`. Long sleeps in one ssh call are fine; a dropped shell returns 255.
