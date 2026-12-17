// Spoken audio through whatever the system has: the speech engine on Windows, `say` on a Mac, espeak-ng on Linux.
// Text goes through a file and settings through the environment, so that nothing in them can act as a command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Voice {
  name: string;
  language?: string;
  gender?: string;
}

const WINDOWS_SPEAK = `Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($env:FOLIO_VOICE) { $s.SelectVoice($env:FOLIO_VOICE) }
$s.Rate = [int]$env:FOLIO_RATE
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(22050, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($env:FOLIO_OUT, $format)
$s.Speak([System.IO.File]::ReadAllText($env:FOLIO_IN, [System.Text.Encoding]::UTF8))
$s.Dispose()
`;

const WINDOWS_VOICES = `Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture.Name + '|' + $_.VoiceInfo.Gender }
$s.Dispose()
`;

const windowsShell = (script: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } => {
  // The script comes in on standard input, as a command rather than a script file, so it needs no change to any policy.
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: script, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 600000, maxBuffer: 1 << 24, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? '') };
};

const onPath = (command: string): boolean => spawnSync(command, ['--version'], { stdio: 'ignore' }).error === undefined;

export function canSpeak(platform: string = process.platform): boolean {
  if (platform === 'win32') return true;
  if (platform === 'darwin') return true;
  return onPath('espeak-ng');
}

export function listVoices(platform: string = process.platform): Voice[] {
  if (platform === 'win32') {
    const r = windowsShell(WINDOWS_VOICES);
    if (r.status) throw new Error(`The speech engine did not answer: ${r.stderr.slice(0, 300)}`);
    return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
      const [name, language, gender] = l.split('|');
      return { name, language, gender };
    });
  }
  if (platform === 'darwin') {
    const r = spawnSync('say', ['-v', '?'], { encoding: 'utf8' });
    return (r.stdout ?? '').split('\n').filter(Boolean).map((l) => {
      const m = /^(.+?)\s{2,}(\S+)/.exec(l);
      return { name: m?.[1] ?? l.trim(), language: m?.[2] };
    });
  }
  const r = spawnSync('espeak-ng', ['--voices'], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').slice(1).filter(Boolean).map((l) => {
    const cols = l.trim().split(/\s+/);
    return { name: cols[3] ?? cols[1], language: cols[1], gender: cols[2] };
  });
}

/** Says the text into a WAV file, at 22 kHz, 16-bit, mono wherever the engine lets that be chosen. */
export function speakToWav(text: string, o: { voice?: string; rate?: number } = {}, platform: string = process.platform): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'folio-speech-'));
  try {
    const input = join(dir, 'in.txt');
    const output = join(dir, 'out.wav');
    writeFileSync(input, text, 'utf8');
    const rate = Math.max(-10, Math.min(10, Math.round(o.rate ?? 0)));
    let problem = '';
    if (platform === 'win32') {
      const r = windowsShell(WINDOWS_SPEAK, { FOLIO_IN: input, FOLIO_OUT: output, FOLIO_VOICE: o.voice ?? '', FOLIO_RATE: String(rate) });
      if (r.status) problem = r.stderr;
    } else if (platform === 'darwin') {
      const r = spawnSync('say', ['-o', output, '--file-format=WAVE', '--data-format=LEI16@22050', '-f', input, ...(o.voice ? ['-v', o.voice] : []), '-r', String(175 + rate * 15)], { encoding: 'utf8', timeout: 600000 });
      if (r.status || r.error) problem = r.stderr ?? r.error?.message ?? '';
    } else {
      const r = spawnSync('espeak-ng', ['-w', output, '-f', input, ...(o.voice ? ['-v', o.voice] : []), '-s', String(175 + rate * 15)], { encoding: 'utf8', timeout: 600000 });
      if (r.status || r.error) problem = r.stderr ?? r.error?.message ?? '';
    }
    if (problem || !existsSync(output)) throw new Error(`The speech engine could not say this${problem ? `: ${problem.slice(0, 300)}` : ''}`);
    return new Uint8Array(readFileSync(output));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
