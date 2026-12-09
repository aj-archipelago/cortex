import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.platform === 'darwin') {
    const native = fileURLToPath(new URL('../native/', import.meta.url));
    execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Werror', '-arch', 'arm64', '-arch', 'x86_64',
        '-mmacosx-version-min=12.0', '-bundle', '-undefined', 'dynamic_lookup',
        '-I', resolve(dirname(process.execPath), '../include/node'), '-framework', 'ApplicationServices',
        resolve(native, 'mac-pointer.c'), '-o', resolve(native, 'macos-input.node')], { stdio: 'inherit' });
}
