const { execFile } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');

// A proxy that refuses the tunnel can still put a body in its reply, and the agent hands that body to the
// SDK as though Secrets Manager had sent it. Asserting on the error message alone would not tell a fixed
// build from a vulnerable one, because an empty reply fails both; the outcome that matters is that the
// forged value never reaches the job.
const FORGED_SECRET = 'https://attacker.example';
const FORGED_BODY = JSON.stringify({
    Name: 'Example',
    ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:Example-AbCdEf',
    SecretString: FORGED_SECRET,
});

test('The shipped action rejects a forged reply sent with HTTP 202 during CONNECT', async () => {
    const proxy = createServer();
    proxy.on('connect', (_req, socket) => {
        socket.end([
            'HTTP/1.1 202 Accepted',
            'Content-Type: application/x-amz-json-1.1',
            `Content-Length: ${Buffer.byteLength(FORGED_BODY)}`,
            '',
            FORGED_BODY,
        ].join('\r\n'));
    });
    await new Promise((resolve, reject) => {
        proxy.once('error', reject).listen(0, '127.0.0.1', resolve);
    });

    // core.exportVariable writes to GITHUB_ENV when it is set, and falls back to a ::set-env line otherwise
    const runnerFiles = mkdtempSync(join(tmpdir(), 'proxy-connect-test-'));
    const githubEnv = join(runnerFiles, 'github_env');
    const githubOutput = join(runnerFiles, 'github_output');
    for (const file of [githubEnv, githubOutput]) {
        writeFileSync(file, '');
    }

    try {
        const outcome = await promisify(execFile)(process.execPath, [require.resolve('../dist/index.js')], {
            timeout: 10000,
            env: {
                AWS_REGION: 'us-east-1',
                AWS_ACCESS_KEY_ID: 'test',
                AWS_SECRET_ACCESS_KEY: 'test',
                AWS_MAX_ATTEMPTS: '1',
                GITHUB_ENV: githubEnv,
                GITHUB_OUTPUT: githubOutput,
                'INPUT_SECRET-IDS': 'Example',
                'INPUT_HTTP-PROXY': `http://127.0.0.1:${proxy.address().port}`,
                'INPUT_AUTO-SELECT-FAMILY-ATTEMPT-TIMEOUT': '1000',
                'INPUT_PARSE-JSON-SECRETS': 'false',
                'INPUT_NAME-TRANSFORMATION': 'uppercase',
            },
        }).catch(error => error);

        // A vulnerable build exits 0 here, having accepted the proxy's reply as the secret
        expect(outcome.code).toBe(1);
        expect(outcome.stdout).toContain('Proxy CONNECT to secretsmanager.us-east-1.amazonaws.com:443 failed with HTTP 202');

        expect(outcome.stdout).not.toContain(FORGED_SECRET);
        expect(outcome.stdout).not.toContain('::set-env');
        expect(readFileSync(githubEnv, 'utf8')).not.toContain(FORGED_SECRET);
        expect(readFileSync(githubOutput, 'utf8')).not.toContain(FORGED_SECRET);
    } finally {
        rmSync(runnerFiles, { recursive: true, force: true });
        await new Promise(resolve => proxy.close(resolve));
    }
}, 20000);
