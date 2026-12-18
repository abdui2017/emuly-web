Thanks @Anirban-Majumder for [tracking the hang down to the loader](https://github.com/codewarnab/emuly/pull/70#issuecomment-7755381787). Building on your [next steps](https://github.com/codewarnab/emuly/blob/778e3e73/docs/ios-evidence/x86-ios26-native/README.md#next), I'd test **persistent input and faster readiness checks first** on the same 4-core Codespace.

### What could we save?

These are **test targets**. The last column shows what we'd gain if we hit them. The experiments overlap, so the savings don't add up.

| Metric | Current evidence | Target | Potential gain |
|---|---|---|---|
| Warm start through health checks | ~138–161 s estimated from 48–71 s to Home + 90 s fixed waits | 10–20 s of overhead, ~58–91 s total at today's boot speed | 70–80 s per successful start |
| Warm boot to Home alone | 48–71 s | 20–30 s stretch goal | ~18–51 s |
| Swipe command to first frame | 95–320 ms including CLI startup | Median under 80 ms | Avoid one process launch per gesture. The script estimates ~100 ms startup. Measure actual savings separately |
| Home from Settings | Often 2–4 s to first frame | Under 500 ms | ~1.5–3.5 s on slow presses |
| Settings scroll at 2x | 20 of 32 swipes peaked at 15–20 fps on Dec 16 | Sustain 30 fps | 10–15 fps above those peaks. Sustained baseline still needed |
| Setup after losing /tmp | ~25 min for full setup from empty | Under 5 min with a private cache | ~20 min on a cache hit. Cold install needs separate timing |
| Resume from a local VM snapshot | No resume measurement yet. Warm boot takes 48–71 s to Home | 5–15 s to usable phone, speculative | ~33–66 s vs warm boot if the snapshot is already local |

### First three tests

1. **Keep input connected.** [frames.py](https://github.com/codewarnab/emuly/blob/778e3e73/phone/scripts/ios-x86/frames.py) launches a CLI process per gesture. Compare identical swipes through the CLI and a runner holding [simhid.sock](https://github.com/x86sim/x86sim/blob/v0.1.0-pre2/docs/protocols/SIMHID.md) open. Forward finger down, move and up as they happen for live dragging and multitouch. Time the first socket write separately from the first visible movement. This targets input delay.
2. **Finish checks when the phone responds.** [boot.sh](https://github.com/codewarnab/emuly/blob/778e3e73/phone/scripts/ios-x86/boot.sh) waits 8 s after stop, 60 s after Home, then 12 + 2 + 8 s for Settings and Home. Detect process exit and verify the actual Settings → Home transition. Keep timeouts and continue the soak in the background. Track false-ready results and retries, especially on first boot.
3. **Compare Home button vs bottom-edge swipe.** Home accounted for 14 of the 15 actions with no frame in the observation window. Start inside Settings, try both paths over the same connection and record time to first response and to usable Home. Count timeouts too.

### Rendering and startup

- **Display size and stride.** Compare 786×1704 with 768×1664 (~5% fewer pixels) and 640×1388 (~34% fewer). Check row stride against the striped wallpaper edge. Try 576×1248 or 393×852 at 1x for agent use if layout, text and touch coordinates hold up. Pixel savings won't necessarily translate to equal FPS gains.
- **CPU scheduling.** Compare automatic, 3 and 2 Lavapipe workers, verifying the actual thread counts. Then try CPU affinity. Repeat with video encoding active and watch p95 frame time and input lag.
- **Lightweight profile.** Alongside the planned cloudd investigation, measure the cost of its 17 restarts in 15 min. Test Reduce Motion, Reduce Transparency and deferred indexing separately. Keep security and permissions intact and check real app flows.
- **Cache and snapshot.** Time download, extraction and dyld cache build separately. Test restoring versioned, private runtime files to ext4 after a stop. For the planned KVM snapshot, measure restore with and without transfer time. Verify clocks, device state, input and display reconnection. Keep user state isolated.
- **Streaming.** For the planned runner integration, try reading the shared framebuffer directly into a native encoder feeding WebRTC. Skip unchanged frames, drop stale queued frames and restore sharp text after motion stops. Measure browser input to visible response separately from simulator latency. There's no browser baseline yet.

### After testing

Run identical gestures across at least 3 boots per variant on the same machine. Record median and p95 latency, sustained FPS during motion, longest freeze, CPU by process and missed actions. Today's best one-second window can hide stalls, and unrelated animations can trigger the first-frame counter.

For each test, report **baseline → measured result → gain**, including failures. Keep the longer soaks and real app checks from the existing plan before picking defaults.
