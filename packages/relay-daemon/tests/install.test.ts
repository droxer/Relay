import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInstallArgs, serviceDefinition } from '../src/install.js';
import { brandForBackend, RELAY_BRAND, RELAY_DEV_BRAND, serviceArguments } from '../src/control.js';

const args = ['--backend-url', 'https://relay.example.com', '--sandbox-id', 'node-1', '--user-id', 'alice', '--workspace', '/tmp/a project'];
test('installer requires scoped settings and rejects unsupported origins and identifiers', () => {
  assert.equal(parseInstallArgs(args).workspace, '/tmp/a project');
  assert.equal(parseInstallArgs(args).verbose, false);
  assert.equal(parseInstallArgs([...args, '--verbose']).verbose, true);
  assert.throws(() => parseInstallArgs(args.slice(0, -2)), /workspace/);
  assert.throws(() => parseInstallArgs([...args, '--token', 'secret']), /Unknown/);
  assert.throws(() => parseInstallArgs(args.map(x => x === 'node-1' ? '../bad' : x)), /sandbox-id/);
  assert.throws(() => parseInstallArgs(args.map(x => x === 'https://relay.example.com' ? 'http://public.example.com' : x)), /HTTPS/);
  assert.equal(parseInstallArgs(args.map(x => x === '--user-id' ? '--employee-id' : x)).userId, parseInstallArgs(args).userId);
});
test('services preserve argv boundaries and never contain node credentials', () => {
  const command = ['/a path/node', '/a path/cli.js', '--workspace', '/tmp/" & % $(touch x)'];
  const mac = serviceDefinition('darwin', 'node-1', command, '/a & b/log', '/usr/bin:/a path');
  assert.match(mac.content, /&amp;/);
  assert.match(mac.content, /&quot;/);
  assert.match(mac.content, /<key>RunAtLoad<\/key><true\/>/);
  const linux = serviceDefinition('linux', 'node-1', command, '/tmp/log', '/usr/bin');
  assert.match(linux.content, /%%/);
  assert.match(linux.content, /\$\$\(touch x\)/);
  assert.doesNotMatch(mac.content + linux.content, /TOKEN/);
});

test('a computer installed against a loopback backend is branded Relay Dev', () => {
  for (const url of ['http://localhost:8790', 'http://127.0.0.1:8790', 'http://[::1]:8790']) {
    assert.equal(brandForBackend(url), RELAY_DEV_BRAND);
  }
  assert.equal(brandForBackend('https://api.get-relay.cc'), RELAY_BRAND);
  const linux = serviceDefinition('linux', 'node-1', ['/usr/bin/node'], '/tmp/log', '/usr/bin', RELAY_DEV_BRAND);
  assert.match(linux.content, /^Description=Relay Dev personal computer node-1$/m);
});

test('installed services restart failures but leave deleted-node clean exits stopped', () => {
  const command = ['/usr/bin/node', '/relay/cli.js'];
  const mac = serviceDefinition('darwin', 'node-1', command, '/tmp/log', '/usr/bin');
  assert.match(mac.content, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  const linux = serviceDefinition('linux', 'node-1', command, '/tmp/log', '/usr/bin');
  assert.match(linux.content, /^Restart=on-failure$/m);
  assert.match(linux.content, /^Delegate=yes$/m);
});

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
test('installer verifies authentication and writes a service using the real packaged client', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-install-test-'));
  const home = join(root, "home with ' spaces");
  const bin = join(root, 'bin');
  const installPath = `${bin}:${join(home, '.local/bin')}:/usr/bin:/bin`;
  const workspace = join(root, 'workspace with spaces');
  for (const path of [home, bin, workspace]) mkdirSync(path, { recursive: true });
  const customHome = join(root, 'custom codex');
  mkdirSync(customHome);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nprintf "%s" "$CODEX_HOME" > "$CODEX_HOME/observed"\n', { mode: 0o755 });
  const calls = join(root, 'service-calls');
  // A different relay earlier on PATH must never receive the printed commands.
  writeFileSync(join(bin, 'relay'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  for (const name of ['launchctl', 'systemctl', 'open', 'xdg-open']) {
    const file = join(bin, name);
    writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$SERVICE_CALLS"\n');
    if (name === 'launchctl' || name === 'systemctl') {
      writeFileSync(file, readFileSync(file, 'utf8') +
        'case "$*" in\n*disable*) [ "$FAIL_SERVICE_STOP" != 1 ] || exit 1 ;;\n*print*) exit 113 ;;\n*is-active*) printf "inactive\\n"; exit 3 ;;\nesac\n');
    }
    chmodSync(file, 0o755);
  }
  const registrations: Record<string, unknown>[] = [];
  let authorizationRequests = 0;
  let deleted = false;
  let rejected = false;
  let foreground = false;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', data => { body += data; });
    request.on('end', () => {
      if (request.url === '/api/v1/daemon-node-registrations') {
        registrations.push(JSON.parse(body));
        if (foreground) {
          const serviceCalls = readFileSync(calls, 'utf8');
          assert.match(serviceCalls, /disable/);
          assert.match(serviceCalls, process.platform === 'darwin' ? /bootout/ : /is-active/);
          response.statusCode = 410;
          response.end(JSON.stringify({ detail: 'Daemon node was deleted in the control panel.' }));
          return;
        }
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/api/v1/computer-authorizations') {
        authorizationRequests++;
        assert.equal(JSON.parse(body).workspacePath, realpathSync.native(workspace));
        assert.equal(JSON.parse(body).workspaceId, readFileSync(join(home, '.relay/machine-id'), 'utf8').trim());
        // The fixture backend is loopback, so this is a local dev install.
        assert.equal(JSON.parse(body).displayName, 'Relay Dev');
        response.statusCode = 201;
        response.end(JSON.stringify({ deviceCode: 'device-fixture-secret', verificationUrl: `http://${request.headers.host}/computer?connect=browser-code` }));
        return;
      }
      if (request.url === '/api/v1/computer-authorizations/token') {
        assert.equal(request.headers.authorization, 'Device device-fixture-secret');
        response.end(JSON.stringify({ sandboxId: 'node-install-test', userId: 'alice', token: 'fixture-token', workspacePath: realpathSync.native(workspace) }));
        return;
      }
      if (rejected && request.url?.endsWith('/auth-check')) {
        // Only the installer's reuse probe is rejected; the fresh credential then authenticates.
        rejected = false;
        response.statusCode = 401;
        response.end(JSON.stringify({ detail: 'Unauthorized daemon node.' }));
        return;
      }
      response.statusCode = deleted ? 410 : 200;
      response.end(deleted ? JSON.stringify({ detail: 'Daemon node was deleted in the control panel.' }) : JSON.stringify({ sandboxId: 'node-install-test', authenticated: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const installer = resolve('packages/relay-daemon/dist/install.js');
    const backend = `http://127.0.0.1:${address.port}`;
    const setupCommand = [installer, '--backend-url', backend, '--workspace', workspace];
    await assert.rejects(exec(process.execPath, setupCommand, {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, GEMINI_API_KEY: 'fixture-gemini-key' },
      timeout: 30_000,
    }), (error: { code: number; stdout: string; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Background runtime settings require --runtime-env-file.*GEMINI_API_KEY/);
      assert.doesNotMatch(error.stdout + error.stderr, /fixture-gemini-key/);
      return true;
    });
    assert.equal(authorizationRequests, 0, 'invalid runtime configuration must fail before requesting browser approval');
    const command = [installer, '--backend-url', backend, '--sandbox-id', 'node-install-test',
      '--user-id', 'alice', '--workspace', workspace];
    const { stdout, stderr } = await exec(process.execPath, command, {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, CODEX_HOME: customHome, RELAY_DAEMON_NODE_TOKEN: 'fixture-token', RELAY_DAEMON_STATE_DIR: join(root, 'unrelated-state'), RELAY_WORKSPACE_ID: 'unrelated-shell-identity' },
      timeout: 30_000,
    });
    assert.equal(registrations.length, 0);
    assert.doesNotMatch(stdout + stderr, /fixture-token/);
    assert.match(stdout, /Connected to Relay Dev\. You can close this terminal\./);
    const verifyControlHints = async (output: string, path: string) => {
      const hints = [...output.matchAll(/^  (Stop|Start): (.+)$/gm)];
      assert.deepEqual(hints.map(hint => hint[1]), ['Stop', 'Start']);
      const name = 'build.relay.computer.node-install-test';
      for (const hint of hints) {
        writeFileSync(calls, '');
        await exec('/bin/sh', ['-c', hint[2]!], {
          env: { HOME: home, PATH: path, SERVICE_CALLS: calls }, timeout: 30_000,
        });
        const expected = process.platform === 'darwin'
          ? hint[1] === 'Stop'
            ? ['disable', `gui/${process.getuid!()}/${name}`, 'bootout', `gui/${process.getuid!()}/${name}`, 'print', `gui/${process.getuid!()}/${name}`]
            : ['enable', `gui/${process.getuid!()}/${name}`, 'bootstrap', `gui/${process.getuid!()}`, service, 'kickstart', `gui/${process.getuid!()}/${name}`]
          : ['--user', ...(hint[1] === 'Stop' ? ['disable', '--now'] : ['enable']), `${name}.service`, ...(hint[1] === 'Start' ? ['--user', 'start', `${name}.service`] : [])];
        assert.equal(readFileSync(calls, 'utf8'), expected.join('\n') + '\n');
      }
    };
    assert.match(readFileSync(join(home, '.local/bin/relay-dev'), 'utf8'), /RELAY_BRAND=dev exec .*control\.js/);
    assert.match(readFileSync(join(home, '.local/bin/relay-dev-daemon'), 'utf8'), /cli\.js/);
    // A local dev install leaves a production `relay` launcher alone.
    assert.equal(readFileSync(join(bin, 'relay'), 'utf8'), '#!/bin/sh\nexit 99\n');
    assert.equal(existsSync(join(home, '.local/bin/relay')), false);
    assert.doesNotMatch(stdout, /launchctl|systemctl|journalctl|CLI installed at|Logs:/);
    // The launcher directory is on this PATH, so there is nothing to fix.
    assert.doesNotMatch(stdout, /is not on your PATH/);
    const credential = join(home, '.relay/daemon-nodes/node-install-test/credentials/alice.token');
    assert.equal(readFileSync(credential, 'utf8').trim(), 'fixture-token');
    assert.equal(statSync(credential).mode & 0o777, 0o600);
    const service = process.platform === 'darwin'
      ? join(home, 'Library/LaunchAgents/build.relay.computer.node-install-test.plist')
      : join(home, '.config/systemd/user/build.relay.computer.node-install-test.service');
    const content = readFileSync(service, 'utf8');
    const serviceArgv = serviceArguments(process.platform, content);
    assert.equal(serviceArgv[serviceArgv.indexOf('--workspace-id') + 1], readFileSync(join(home, '.relay/machine-id'), 'utf8').trim());
    assert.doesNotMatch(content, /fixture-token|RELAY_DAEMON_NODE_TOKEN/);
    assert.match(content, /workspace with spaces/);
    assert.doesNotMatch(content, /unrelated-state/);
    assert.match(content, /RELAY_DAEMON_STATE_DIR/);
    assert.match(readFileSync(calls, 'utf8'), /bootstrap|restart/);
    await verifyControlHints(stdout, `${bin}:/usr/bin:/bin`);
    const profile = join(home, '.relay/daemon-nodes/node-install-test/runtime-profile.json');
    assert.equal(JSON.parse(readFileSync(profile, 'utf8')).environment.CODEX_HOME, customHome);
    assert.equal(readFileSync(join(customHome, 'observed'), 'utf8'), customHome);
    assert.match(content, /--runtime-profile/);
    // Launch the actual service CLI with no terminal configuration variables.
    const diagnosed = await exec(process.execPath, [resolve('packages/relay-daemon/dist/cli.js'),
      ...command.slice(1), '--sandbox', 'none', '--allow-host-agent-execution', '--runtime-profile', profile, '--doctor'], {
      env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000,
    }).catch((error: { stdout: string; stderr: string }) => error);
    assert.match(diagnosed.stdout, /OK agent:codex/);
    assert.doesNotMatch(diagnosed.stdout + diagnosed.stderr, /fixture-token/);
    // Reconnecting the same computer replaces its service instead of creating another.
    const verbose = await exec(process.execPath, [...command, '--verbose'], {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, CODEX_HOME: customHome, RELAY_DAEMON_NODE_TOKEN: 'fixture-token' },
      timeout: 30_000,
    });
    assert.match(verbose.stdout, /Logs:/);
    await verifyControlHints(verbose.stdout, installPath);
    assert.match(verbose.stdout, /CLI installed at/);
    assert.doesNotMatch(verbose.stdout + verbose.stderr, /fixture-token/);
    assert.equal(readFileSync(service, 'utf8'), content);
    assert.equal(registrations.length, 0);

    // Re-running the setup command for an installed workspace upgrades that computer in place:
    // no browser approval, and an older duplicate install for the workspace is removed.
    const stale = service.replace('node-install-test', 'node-stale');
    writeFileSync(stale, content.replaceAll('node-install-test', 'node-stale'));
    const savedProfile = readFileSync(profile, 'utf8');
    const setupProfile = join(root, 'setup-profile.json');
    writeFileSync(setupProfile, savedProfile, { mode: 0o600 });
    // Retained reports describe the old daemon, not whether a new client can install.
    const stateDir = join(home, '.relay/daemon-nodes/node-install-test');
    const diagnostics = join(stateDir, 'transport-diagnostics.json');
    const quarantined = JSON.stringify({ state: 'healthy', causes: ['quarantine'],
      observedAt: Date.now(), pending: 2, quarantined: 2 });
    writeFileSync(diagnostics, quarantined);
    const reports = join(stateDir, 'terminal-events');
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'retained.rejected'), '409');
    const upgrade = await exec(process.execPath, [...setupCommand, '--runtime-profile', setupProfile], {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls }, timeout: 30_000,
    });
    assert.match(upgrade.stdout, /transport:.*quarantined: 2/);
    assert.equal(readFileSync(diagnostics, 'utf8'), quarantined);
    assert.equal(readFileSync(join(reports, 'retained.rejected'), 'utf8'), '409');
    assert.equal(readFileSync(profile, 'utf8'), savedProfile);
    assert.equal(JSON.parse(readFileSync(profile, 'utf8')).environment.CODEX_HOME, customHome);
    assert.match(upgrade.stdout, /already installed for this workspace; upgrading it/);
    assert.doesNotMatch(upgrade.stdout, /Confirm this computer in your browser/);
    assert.match(upgrade.stdout, /Removed an older Relay Dev install for this workspace \(node-stale\)/);
    assert.doesNotMatch(upgrade.stdout + upgrade.stderr, /fixture-token/);
    assert.equal(existsSync(stale), false);
    for (const snapshot of [
      JSON.stringify({ state: 'healthy', causes: [], observedAt: 0, pending: 0, quarantined: 0 }),
      '{unreadable',
    ]) {
      writeFileSync(diagnostics, snapshot);
      const retried = await exec(process.execPath, [...setupCommand, '--runtime-profile', setupProfile], {
        env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls }, timeout: 30_000,
      });
      assert.match(retried.stdout, /transport:/);
      assert.match(retried.stdout, /Connected to Relay Dev/);
      assert.equal(readFileSync(diagnostics, 'utf8'), snapshot);
      assert.equal(readFileSync(join(reports, 'retained.rejected'), 'utf8'), '409');
    }
    // Standalone MCP diagnostics must not prevent updating the daemon itself.
    const mcpStatus = join(stateDir, 'mcp-status.json');
    const codexConfig = join(customHome, 'config.toml');
    const userConfig = '# personal MCP configuration\n[mcp_servers.personal]\ncommand = "personal-tool"\n';
    writeFileSync(codexConfig, userConfig);
    for (const snapshot of [
      JSON.stringify({ status: 'blocked', runtimes: [], checkedAt: Date.now(),
        code: 'mcp_configuration_conflict (codex): check runtime configuration and Relay MCP installation lock' }),
      JSON.stringify({ status: 'retrying', runtimes: [], checkedAt: Date.now(), code: 'mcp_setup_unavailable' }),
      JSON.stringify({ status: 'ready', runtimes: ['codex'], checkedAt: 0 }),
      '{unreadable',
    ]) {
      writeFileSync(mcpStatus, snapshot);
      const retried = await exec(process.execPath, [...setupCommand, '--runtime-profile', setupProfile], {
        env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls }, timeout: 30_000,
      });
      assert.match(retried.stdout, /relay-mcp:/);
      assert.match(retried.stdout, /Connected to Relay Dev/);
      assert.equal(readFileSync(mcpStatus, 'utf8'), snapshot);
      assert.equal(readFileSync(codexConfig, 'utf8'), userConfig);
      assert.equal(readFileSync(profile, 'utf8'), savedProfile);
      const diagnosed = await exec(process.execPath, [resolve('packages/relay-daemon/dist/cli.js'),
        ...command.slice(1), '--sandbox', 'none', '--allow-host-agent-execution', '--runtime-profile', profile, '--doctor'], {
        env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000,
      }).catch((error: { stdout: string; stderr: string; code: number }) => error);
      assert.match(diagnosed.stdout, /FAIL relay-mcp/);
    }
    // Keep the MCP failure present while checking that authentication still blocks install.
    // Doctor continues to fail on the incident, independently of installation.
    writeFileSync(diagnostics, quarantined);
    const healthCheck = await exec(process.execPath, [resolve('packages/relay-daemon/dist/cli.js'),
      ...command.slice(1), '--sandbox', 'none', '--allow-host-agent-execution', '--runtime-profile', profile, '--doctor'], {
      env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000,
    }).catch((error: { stdout: string; stderr: string; code: number }) => error);
    assert.match(healthCheck.stdout, /FAIL transport/);
    // A healthy transport snapshot does not override rejected credentials.
    writeFileSync(diagnostics, JSON.stringify({ state: 'healthy', causes: [], observedAt: Date.now(), pending: 0, quarantined: 0 }));
    const beforeRejectedInstall = readFileSync(service, 'utf8');
    deleted = true;
    await assert.rejects(exec(process.execPath, command, {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, RELAY_DAEMON_NODE_TOKEN: 'fixture-token' }, timeout: 30_000,
    }), /authentication: Node authentication failed/);
    deleted = false;
    assert.equal(readFileSync(service, 'utf8'), beforeRejectedInstall);
    rmSync(diagnostics);
    rmSync(mcpStatus);
    // Device setup names the workspace by its canonical path (macOS /var is /private/var),
    // and still recognized the services that spelled it differently as this computer.
    const canonicalContent = content.replace(`<string>${workspace}</string>`, `<string>${realpathSync.native(workspace)}</string>`);
    assert.equal(readFileSync(service, 'utf8'), canonicalContent);

    // Foreground reuse must stop the background service before registering as the same node.
    foreground = true;
    writeFileSync(calls, '');
    await assert.rejects(exec(process.execPath, [...setupCommand, '--foreground'], {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, FAIL_SERVICE_STOP: '1' }, timeout: 30_000,
    }), /Cannot stop/);
    assert.equal(registrations.length, 0);
    assert.equal(existsSync(service), true);
    writeFileSync(calls, '');
    // Without the launcher directory on PATH, the user is told how to add it for their shell.
    const foregroundRun = await exec(process.execPath, [...setupCommand, '--foreground'], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/zsh', SERVICE_CALLS: calls }, timeout: 30_000,
    });
    assert.match(foregroundRun.stdout, /\.local\/bin is not on your PATH, so `relay-dev` does not run by name yet\./);
    assert.match(foregroundRun.stdout, /echo 'export PATH="\$HOME\/\.local\/bin:\$PATH"' >> ~\/\.zshrc/);
    assert.equal(registrations.length, 1);
    assert.equal(existsSync(service), true);
    registrations.length = 0;
    foreground = false;

    // A computer the backend no longer accepts is re-authorized through browser approval;
    // neither credential appears in console output or the service definition.
    rejected = true;
    const runtimeEnvFile = join(home, 'runtime-env.json');
    writeFileSync(runtimeEnvFile, JSON.stringify({ GEMINI_API_KEY: 'fixture-gemini-key' }), { mode: 0o600 });
    const deviceSetup = await exec(process.execPath, [...setupCommand, '--runtime-env-file', runtimeEnvFile], {
      env: { HOME: home, PATH: installPath, SERVICE_CALLS: calls, GEMINI_API_KEY: 'fixture-gemini-key' }, timeout: 30_000,
    });
    assert.match(deviceSetup.stdout, /Confirm this computer in your browser/);
    assert.doesNotMatch(deviceSetup.stdout + deviceSetup.stderr, /device-fixture-secret|fixture-token|fixture-gemini-key/);
    assert.equal(registrations.length, 0);
    assert.equal(readFileSync(service, 'utf8'), canonicalContent);
    const configuredProfile = readFileSync(profile, 'utf8');
    assert.equal(JSON.parse(configuredProfile).environmentFile, runtimeEnvFile);
    assert.doesNotMatch(configuredProfile, /fixture-gemini-key/);

    // Exercise the actual CLI: 410 is an intentional shutdown (exit 0), not a crash.
    deleted = true;
    const stopped = await exec(process.execPath, [resolve('packages/relay-daemon/dist/cli.js'),
      ...command.slice(1), '--sandbox', 'none', '--allow-host-agent-execution'], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, RELAY_DAEMON_STATE_DIR: join(home, '.relay/daemon-nodes/node-install-test') },
      timeout: 30_000,
    });
    assert.match(stopped.stdout, /was deleted in the control panel/);
    assert.doesNotMatch(stopped.stdout + stopped.stderr, /fixture-token/);
    assert.equal(registrations.length, 1);

  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
