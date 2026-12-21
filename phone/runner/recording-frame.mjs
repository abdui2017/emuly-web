import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
let extracting = false;
function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

// The muxer writes video in presentation order. Seeking straight to the requested
// time would skip the displayed frame during a long still interval.
export async function extractFrame(path, seconds, signal) {
  if (extracting) throw failure(429, "frame_busy", "Another frame is being decoded.");
  extracting = true;
  const options = { timeout: 12000, killSignal: "SIGKILL", signal, maxBuffer: 8 * 1024 * 1024 };
  try {
    const { stdout } = await run("ffprobe", ["-v","error","-select_streams","v:0","-show_entries","packet=pts_time",
      "-of","csv=p=0",path], options);
    const at = stdout.trim().split("\n").map(Number).findLast(time => time >= 0 && time <= seconds);
    if (!Number.isFinite(at)) throw new Error();
    const { stdout: jpeg, stderr } = await run("ffmpeg", ["-nostdin","-hide_banner","-copyts","-ss",String(Math.max(0, at - 0.000002)),
      "-i",path,"-an","-vf","showinfo","-frames:v","1","-fps_mode","passthrough","-f","image2pipe","-c:v","mjpeg","pipe:1"],
      { ...options, encoding: "buffer" });
    const pts = Number(/\bpts:\s*(\d+)/.exec(stderr.toString())?.[1]);
    if (!jpeg.length || Math.abs(pts / 90000 - at) > 0.00001 || !Number.isFinite(pts)) throw new Error();
    return { jpeg, time: Math.round(pts / 90) };
  } catch (error) {
    if (error.killed) throw failure(504, "frame_timeout", "Frame decoding timed out.");
    throw failure(503, "frame_unavailable", "Could not decode this video frame.");
  } finally { extracting = false; }
}
