import { spawn, ChildProcess, execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Records the microphone with a tool the computer already has. VS Code webviews can't open
// the microphone, so recording happens here and the WAV goes to the server for transcription.
//   Linux:   arecord (ALSA, also works on PipeWire/PulseAudio), else sox, else ffmpeg
//   Windows: the built-in Windows audio recorder (winmm via PowerShell), no install needed
//   macOS:   sox, else ffmpeg (neither ships with macOS)

export const MAX_SECONDS = 180;

type Kind = 'arecord' | 'sox' | 'ffmpeg-pulse' | 'ffmpeg-avf' | 'winmm';

function has(cmd: string): Promise<boolean> {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => execFile(probe, [cmd], (err) => resolve(!err)));
}

async function pick(): Promise<Kind | null> {
  if (process.platform === 'win32') return 'winmm';
  if (process.platform === 'linux') {
    if (await has('arecord')) return 'arecord';
    if (await has('sox')) return 'sox';
    if (await has('ffmpeg')) return 'ffmpeg-pulse';
    return null;
  }
  if (process.platform === 'darwin') {
    if (await has('sox')) return 'sox';
    if (await has('ffmpeg')) return 'ffmpeg-avf';
  }
  return null;
}

const WINMM = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace DM -Name Mci -MemberDefinition '[DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int len, System.IntPtr cb);'
function M($c) { $r = [DM.Mci]::mciSendString($c, $null, 0, [IntPtr]::Zero); if ($r -ne 0) { throw "mci error $r on: $c" } }
M 'open new type waveaudio alias dmrec'
M 'set dmrec bitspersample 16 samplespersec 16000 channels 1'
M 'record dmrec'
[Console]::Out.WriteLine('recording')
$line = [Console]::In.ReadLine()
if ($line -eq 'stop') { M ('save dmrec "' + $env:DM_OUT + '"') }
M 'close dmrec'
`;

export class Recorder {
  private proc: ChildProcess | null = null;
  private file = '';
  private kind: Kind | null = null;
  private startedAt = 0;
  private timer: NodeJS.Timeout | null = null;

  get recording() { return !!this.proc; }

  /** Starts recording. Resolves once the recorder is running; rejects with a plain message if it can't. */
  async start(onAutoStop: () => void): Promise<void> {
    if (this.proc) return;
    this.kind = await pick();
    if (!this.kind) throw new NoRecorderError();
    this.file = path.join(os.tmpdir(), `devmind-voice-${Date.now()}.wav`);
    const f = this.file;
    let cmd: string; let args: string[]; let env = process.env;
    switch (this.kind) {
      case 'arecord': cmd = 'arecord'; args = ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', f]; break;
      case 'sox': cmd = 'sox'; args = ['-q', '-d', '-r', '16000', '-c', '1', '-b', '16', f]; break;
      case 'ffmpeg-pulse': cmd = 'ffmpeg'; args = ['-loglevel', 'error', '-f', 'pulse', '-i', 'default', '-ac', '1', '-ar', '16000', '-y', f]; break;
      case 'ffmpeg-avf': cmd = 'ffmpeg'; args = ['-loglevel', 'error', '-f', 'avfoundation', '-i', ':0', '-ac', '1', '-ar', '16000', '-y', f]; break;
      default: cmd = 'powershell.exe'; args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINMM]; env = { ...process.env, DM_OUT: f };
    }
    const proc = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    let errText = '';
    proc.stderr?.on('data', (d) => { errText += String(d); });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ok = () => { if (!settled) { settled = true; resolve(); } };
      const fail = (msg: string) => { if (!settled) { settled = true; this.proc = null; reject(new Error(msg)); } };
      proc.on('error', (e) => fail(`Couldn't start the recorder: ${e.message}`));
      proc.on('exit', (code) => fail(`The recorder stopped straight away${code ? ` (exit ${code})` : ''}. ${micHint(errText)}`));
      if (this.kind === 'winmm') proc.stdout?.on('data', (d) => { if (String(d).includes('recording')) ok(); });
      else setTimeout(ok, 450); // still running after a moment means the mic opened
    });

    this.startedAt = Date.now();
    this.timer = setTimeout(onAutoStop, MAX_SECONDS * 1000);
  }

  /** Stops and returns the recording as WAV, or null if nothing was captured. */
  async stop(): Promise<{ wav: Buffer; seconds: number } | null> {
    return this.finish(true);
  }

  async cancel(): Promise<void> { await this.finish(false); }

  private async finish(keep: boolean): Promise<{ wav: Buffer; seconds: number } | null> {
    const proc = this.proc;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!proc) return null;
    this.proc = null;
    const exited = new Promise<void>((r) => { proc.once('exit', () => r()); setTimeout(r, 4000); });
    if (this.kind === 'winmm') proc.stdin?.write(keep ? 'stop\n' : 'cancel\n');
    else if (this.kind?.startsWith('ffmpeg')) proc.stdin?.write('q');
    else proc.kill('SIGINT');
    await exited;
    if (proc.exitCode === null) proc.kill();
    const seconds = Math.round((Date.now() - this.startedAt) / 1000);
    try {
      if (!keep) return null;
      const wav = fs.readFileSync(this.file);
      return wav.length > 1000 ? { wav, seconds } : null;
    } catch {
      return null;
    } finally {
      fs.promises.unlink(this.file).catch(() => undefined);
    }
  }
}

export class NoRecorderError extends Error {
  constructor() {
    super(process.platform === 'darwin'
      ? 'Recording needs sox or ffmpeg on macOS (for example: brew install sox).'
      : 'No audio recorder was found. Install alsa-utils (arecord), sox or ffmpeg.');
  }
}

function micHint(err: string): string {
  const e = err.toLowerCase();
  if (e.includes('no such') || e.includes('cannot find card') || e.includes('no device')) return 'No microphone was found.';
  if (e.includes('busy')) return 'The microphone is busy in another app.';
  if (e.includes('permission') || e.includes('denied')) return 'The microphone permission was denied.';
  return err.trim().split('\n').pop()?.slice(0, 160) || 'Check that a microphone is connected.';
}
