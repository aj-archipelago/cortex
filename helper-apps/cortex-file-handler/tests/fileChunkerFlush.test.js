import test from 'ava';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { processChunk } from '../src/fileChunker.js';

test.serial('chunk success waits for destination flush and propagates late write failure', async t => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chunk-flush-'));
  const input = path.join(folder, 'source.wav');
  const original = fs.createWriteStream;
  try {
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', input]);
    for (const fail of [false, true]) {
      let finishWrite;
      let bytes = 0;
      let enteredFinal;
      const finalStarted = new Promise(resolve => { enteredFinal = resolve; });
      fs.createWriteStream = () => new Writable({
        write(chunk, _encoding, done) { bytes += chunk.length; done(); },
        final(done) { finishWrite = done; enteredFinal(); },
      });
      let settled = false;
      const pending = processChunk(input, path.join(folder, 'output.mp3'), 0, 0.2)
        .then(value => { settled = true; return value; }, error => { settled = true; throw error; });
      const outcome = pending.catch(error => error);
      await finalStarted;
      await new Promise(resolve => setTimeout(resolve, 100));
      t.false(settled, 'ffmpeg end must not publish a chunk before flush');
      t.true(bytes > 0);
      finishWrite(fail ? new Error('disk write failed') : undefined);
      if (fail) t.regex((await outcome).message, /disk write failed/);
      else t.is(await outcome, path.join(folder, 'output.mp3'));
    }
  } finally { fs.createWriteStream = original; await fs.promises.rm(folder, { recursive: true, force: true }); }
});
