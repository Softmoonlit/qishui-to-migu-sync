import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SHUTDOWN_GRACE_MS } from '../../src/shutdown.js';

describe('deploy/qishui-migu-sync.service systemd unit template', () => {
  it('aligns with spec section 7.2 directives and TimeoutStopSec > 15s grace period', async () => {
    const unitPath = path.resolve(process.cwd(), 'deploy/qishui-migu-sync.service');
    const content = await fs.readFile(unitPath, 'utf8');

    expect(content).toContain('[Unit]');
    expect(content).toContain('After=network-online.target');
    expect(content).toContain('Wants=network-online.target');

    expect(content).toContain('[Service]');
    expect(content).toContain('Type=simple');
    expect(content).toContain('EnvironmentFile=');
    expect(content).toContain('ExecStartPre=');
    expect(content).toContain('scripts/check-deps.mjs');
    expect(content).toContain('ExecStart=');
    expect(content).toContain('dist/index.js');
    expect(content).toContain('Restart=on-failure');
    expect(content).toContain('RestartSec=5');
    expect(content).toContain('TimeoutStopSec=20');
    expect(content).toContain('KillSignal=SIGTERM');
    expect(content).toContain('StandardOutput=journal');
    expect(content).toContain('StandardError=journal');

    expect(content).toContain('[Install]');
    expect(content).toContain('WantedBy=multi-user.target');

    const timeoutMatch = content.match(/^TimeoutStopSec=(\d+)$/m);
    expect(timeoutMatch).not.toBeNull();
    const timeoutStopSec = Number(timeoutMatch?.[1]);
    expect(timeoutStopSec * 1000).toBeGreaterThan(DEFAULT_SHUTDOWN_GRACE_MS);
  });
});
